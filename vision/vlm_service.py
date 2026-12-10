"""OpenAmika vision service — small local VLM describing the camera feed in real time.

Headless port of the Amika_Streaming_VLM program (same pipeline, no Gradio, no Ollama):
it subscribes to the speech gateway's /ws/vlm_feed relay (binary JPEG frames +
{"type":"prompt_update"} JSON), runs a pipelined describe loop, and serves the result:

    GET /api/latest  -> {"description": str, "fps": float, "ok": true}
    GET /api/health  -> {"ok": bool, "model": str, "model_loaded": bool, "running": bool}

Ships with small transformers-native models only (the original defaulted to a 30B via
Ollama; these run on one consumer GPU next to the rest of the stack):

    qwen3-vl-2b     Qwen/Qwen3-VL-2B-Instruct        (~4.3 GB bf16, zh/en/ja — default:
                    newest small Qwen, ~0.7 s/description on an RTX 5090)
    qwen3-vl-4b     Qwen/Qwen3-VL-4B-Instruct        (~9 GB bf16; sharper, but decoded
                    ~6 tok/s on torch 2.10+cu128 here — try on your own stack)
    qwen2.5-vl-3b   Qwen/Qwen2.5-VL-3B-Instruct      (~7.6 GB bf16, the previous default)
    smolvlm2-2.2b   HuggingFaceTB/SmolVLM2-2.2B-Instruct        (~5 GB bf16, EN-centric)
    smolvlm2-500m   HuggingFaceTB/SmolVLM2-500M-Video-Instruct  (~1.2 GB bf16, tiny)

Launch (normally done by launch.py from the `vision` block in settings.json):
    python vlm_service.py --port 8014 --feed-url ws://127.0.0.1:53000/ws/vlm_feed
    python vlm_service.py --download --model qwen3-vl-2b     # fetch the weights now (scripts/setup_core.py)
"""
from __future__ import annotations

import argparse
import gc
import json
import queue
import threading
import time
from collections import deque
from typing import Any, Optional

# Heavy imports happen in main()/load() so --check stays fast.

DEFAULT_PROMPT_ZH = (
    "请用一到两句简洁的话描述这张图片中的内容。"
    "请聚焦主要主体、其动作以及环境。只输出描述本身，不要开场白。"
)

MODELS = {
    "qwen3-vl-4b": ("Qwen/Qwen3-VL-4B-Instruct", "qwen"),
    "qwen3-vl-2b": ("Qwen/Qwen3-VL-2B-Instruct", "qwen"),
    "qwen2.5-vl-3b": ("Qwen/Qwen2.5-VL-3B-Instruct", "qwen"),
    "smolvlm2-2.2b": ("HuggingFaceTB/SmolVLM2-2.2B-Instruct", "smol"),
    "smolvlm2-500m": ("HuggingFaceTB/SmolVLM2-500M-Video-Instruct", "smol"),
}


# ---------------------------------------------------------------------------
# Model backend (one class covers all three repos via Auto* APIs)
# ---------------------------------------------------------------------------

class SmallVLM:
    def __init__(self, key: str, device: str = "cuda", max_tokens: int = 60, idle_unload_s: int = 300):
        self.key = key
        self.repo, self.family = MODELS[key]
        self.device = device
        self.max_tokens = max_tokens
        self.idle_unload_s = max(0, int(idle_unload_s))
        self._model = None
        self._processor = None
        self._cached_prompt: Optional[str] = None
        self._cached_text: Optional[str] = None
        self._loading = False
        self._last_used = 0.0
        self._load_lock = threading.Lock()
        self._preprocess_lock = threading.Lock()
        self.inference_lock = threading.RLock()

    @staticmethod
    def _cached_snapshot(repo: str) -> bool:
        """Is a snapshot of `repo` in the local Hugging Face cache? A plain filesystem check, made before the
        Hub libraries are imported (their offline switch is read at import time)."""
        import os
        from pathlib import Path
        hub = os.environ.get("HF_HUB_CACHE") or str(Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface") / "hub")
        snapshots = Path(hub) / ("models--" + repo.replace("/", "--")) / "snapshots"
        return any((p / "config.json").is_file() for p in snapshots.glob("*")) if snapshots.is_dir() else False

    def _pick_dtype(self, torch):
        if str(self.device).startswith("cuda") and torch.cuda.is_available():
            try:
                dev_idx = torch.device(self.device).index or 0
                major, _ = torch.cuda.get_device_capability(dev_idx)
                return torch.bfloat16 if major >= 8 else torch.float16
            except Exception:
                return torch.bfloat16
        return torch.bfloat16 if self.device != "cpu" else torch.float32

    def load(self):
        import os
        import torch

        cached = self._cached_snapshot(self.repo)
        if cached:
            # The model is in the local cache: never ask the Hub. `local_files_only` alone was not enough —
            # transformers still sent a HEAD for processor_config.json, one reset connection closed the Hub
            # client, and the RuntimeError that followed killed the service (2026-10-31, 2026-11-02).
            os.environ.setdefault("HF_HUB_OFFLINE", "1")
            os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        from transformers import AutoProcessor, AutoModelForImageTextToText

        dtype = self._pick_dtype(torch)
        kwargs = {}
        if self.family == "qwen":
            # same small pixel budget as the original service — keeps latency low
            kwargs = {"min_pixels": 28 * 28 * 4, "max_pixels": 28 * 28 * 128}
        elif self.family == "smol":
            kwargs = {"size": {"longest_edge": 1024}}

        def _load_model(local_only: bool):
            # Direct-to-device streaming load avoids a 4.3–9 GB CPU RAM / Windows commit spike.
            model_kwargs = {"dtype": dtype, "low_cpu_mem_usage": True}
            if local_only:
                model_kwargs["local_files_only"] = True
            if str(self.device).startswith("cuda") and torch.cuda.is_available():
                try:
                    return AutoModelForImageTextToText.from_pretrained(
                        self.repo, device_map={"": self.device}, **model_kwargs
                    )
                except Exception:
                    pass
            m = AutoModelForImageTextToText.from_pretrained(self.repo, **model_kwargs)
            return m.to(self.device)

        try:
            self._processor = AutoProcessor.from_pretrained(self.repo, local_files_only=cached, **kwargs)
            self._model = _load_model(local_only=cached)
        except Exception as error:
            if not cached:
                raise
            # the cache turned out incomplete: go online once (flip the switch the libraries read at import)
            print(f"[vlm] {self.repo} could not load from the local cache ({type(error).__name__}: {str(error)[:120]}); downloading", flush=True)
            for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"):
                os.environ.pop(key, None)
            try:
                import huggingface_hub.constants as hub_constants
                hub_constants.HF_HUB_OFFLINE = False
            except Exception:
                pass
            self._processor = AutoProcessor.from_pretrained(self.repo, **kwargs)
            self._model = _load_model(local_only=False)
        self._model.eval()
        self._last_used = time.monotonic()
        gc.collect()
        if str(self.device).startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()
        self._trim_working_set()

    @staticmethod
    def _trim_working_set():
        import os
        if os.name == "nt":
            try:
                import ctypes
                k32 = ctypes.windll.kernel32
                k32.GetCurrentProcess.restype = ctypes.c_void_p
                psapi = ctypes.windll.psapi
                psapi.EmptyWorkingSet.argtypes = [ctypes.c_void_p]
                psapi.EmptyWorkingSet.restype = ctypes.c_bool
                psapi.EmptyWorkingSet(k32.GetCurrentProcess())
            except Exception:
                pass

    def ensure_loaded(self):
        if self._model is not None:
            self._last_used = time.monotonic()
            return
        with self._load_lock:
            if self._model is not None:
                self._last_used = time.monotonic()
                return
            self._loading = True
            t0 = time.perf_counter()
            print(f"[vlm] lazy-loading {self.repo} …", flush=True)
            try:
                self.load()
                print(f"[vlm] model ready in {time.perf_counter() - t0:.1f}s", flush=True)
            finally:
                self._loading = False

    def unload(self) -> bool:
        with self._load_lock:
            if self._model is None:
                return False
            with self.inference_lock, self._preprocess_lock:
                self._model = None
                self._processor = None
                self._cached_prompt = None
                self._cached_text = None
                gc.collect()
                try:
                    import torch
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                except Exception:
                    pass
                self._trim_working_set()
                print("[vlm] unloaded from GPU/RAM after idle", flush=True)
                return True

    def maybe_unload_if_idle(self) -> bool:
        timeout = self.idle_unload_s
        if timeout <= 0 or self._model is None or self._loading:
            return False
        if self._last_used and (time.monotonic() - self._last_used) >= timeout:
            return self.unload()
        return False

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    @property
    def is_loading(self) -> bool:
        return self._loading

    def _template(self, prompt: str) -> str:
        if self._cached_prompt != prompt:
            messages = [{
                "role": "user",
                "content": [{"type": "image"}, {"type": "text", "text": prompt}],
            }]
            self._cached_text = self._processor.apply_chat_template(
                messages, tokenize=False, add_generation_prompt=True
            )
            self._cached_prompt = prompt
        return self._cached_text

    def preprocess(self, image, prompt: str) -> Any:
        self.ensure_loaded()
        with self._preprocess_lock:
            if self._processor is None:
                raise RuntimeError("Vision processor unloaded")
            return self._processor(
                text=[self._template(prompt)], images=[image], return_tensors="pt"
            )

    def generate(self, inputs: Any) -> str:
        import torch
        self.ensure_loaded()
        self._last_used = time.monotonic()
        gpu_inputs = inputs.to(self.device)
        out = None
        try:
            input_len = gpu_inputs.input_ids.shape[1]
            with torch.inference_mode():
                out = self._model.generate(
                    **gpu_inputs, max_new_tokens=self.max_tokens, do_sample=False
                )
            text = self._processor.decode(out[0, input_len:], skip_special_tokens=True).strip()
            if "Assistant:" in text:                       # SmolVLM chat-template artifact
                text = text.split("Assistant:")[-1].strip()
            self._last_used = time.monotonic()
            return text
        finally:
            del gpu_inputs
            if out is not None:
                del out


# ---------------------------------------------------------------------------
# Shared state + feed subscriber + inference loop (ported, trimmed)
# ---------------------------------------------------------------------------

class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.description = ""
        self.fps = 0.0
        self.running = False
        self._timestamps: deque = deque(maxlen=120)
        self.prompt: Optional[str] = None            # live prompt from the gateway
        self.feed_connected = False
        self.frames_seen = 0

    def push(self, description: str):
        now = time.perf_counter()
        with self.lock:
            self.description = description
            self._timestamps.append(now)
            cutoff = now - 3.0
            while self._timestamps and self._timestamps[0] < cutoff:
                self._timestamps.popleft()
            elapsed = now - self._timestamps[0] if len(self._timestamps) > 1 else 0.0
            self.fps = (len(self._timestamps) - 1) / elapsed if elapsed > 0 else 0.0

    def get_prompt(self, fallback: str) -> str:
        with self.lock:
            return self.prompt if self.prompt else fallback

    def set_prompt(self, prompt: str):
        with self.lock:
            self.prompt = prompt


class FeedSubscriber:
    """JPEG frames from the gateway relay WebSocket; reconnects forever."""

    def __init__(self, state: State, ws_url: str, width: int = 640, height: int = 480):
        self._state = state
        self._ws_url = ws_url
        self._width, self._height = width, height
        self._running = False
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._latest_rgb = None
        self._frame_seq = 0

    def start(self):
        self._running = True
        self._thread = threading.Thread(target=self._main, daemon=True)
        self._thread.start()

    def stop(self):
        self._running = False
        with self._cond:
            self._cond.notify_all()

    def get_frame_np(self):
        with self._lock:
            return self._latest_rgb

    def wait_frame(self, last_seq: int, timeout: float = 1.0):
        """Block with 0% CPU until a newer frame arrives (or timeout)."""
        with self._cond:
            if self._frame_seq == last_seq and self._running:
                self._cond.wait(timeout=timeout)
            return self._latest_rgb, self._frame_seq

    def _main(self):
        import cv2
        import numpy as np
        import websocket

        delay = 0.5
        while self._running:
            ws = None
            try:
                ws = websocket.create_connection(self._ws_url, timeout=5)
            except Exception:
                self._state.feed_connected = False
                time.sleep(delay)
                delay = min(delay * 1.5, 5.0)
                continue
            delay = 0.5
            self._state.feed_connected = True
            print(f"[feed] connected to {self._ws_url}", flush=True)
            try:
                ws.settimeout(2.0)
                while self._running:
                    try:
                        raw = ws.recv()
                    except websocket.WebSocketTimeoutException:
                        continue
                    except Exception:
                        break
                    if isinstance(raw, str):
                        try:
                            msg = json.loads(raw)
                        except ValueError:
                            continue
                        if msg.get("type") == "prompt_update" and msg.get("prompt"):
                            self._state.set_prompt(msg["prompt"])
                        continue
                    if not raw:
                        continue
                    buf = np.frombuffer(raw, dtype=np.uint8)
                    bgr = cv2.imdecode(buf, cv2.IMREAD_COLOR)
                    if bgr is None:
                        continue
                    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
                    h, w = rgb.shape[:2]
                    if w > self._width or h > self._height:
                        scale = min(self._width / w, self._height / h)
                        rgb = cv2.resize(rgb, (max(1, int(w * scale)), max(1, int(h * scale))),
                                         interpolation=cv2.INTER_AREA)
                    with self._cond:
                        self._latest_rgb = rgb
                        self._frame_seq += 1
                        self._cond.notify_all()
                    self._state.frames_seen += 1
            finally:
                self._state.feed_connected = False
                with self._cond:
                    self._latest_rgb = None
                    self._cond.notify_all()
                try:
                    ws.close()
                except Exception:
                    pass
            if self._running:
                time.sleep(0.5)


class InferenceLoop:
    """Preprocess (CPU) and generate (GPU) run in parallel; stale frames are dropped.
    A small grayscale diff gates inference so a static scene costs nothing."""

    def __init__(self, model: SmallVLM, feed: FeedSubscriber, state: State,
                 prompt: str, max_dps: float, change_threshold: float):
        self._model = model
        self._feed = feed
        self._state = state
        self._prompt = prompt
        self.max_dps = max_dps
        self.change_threshold = change_threshold
        self._queue: queue.Queue = queue.Queue(maxsize=1)
        self._last_sig = None

    def start(self):
        self._state.running = True
        threading.Thread(target=self._preprocess_loop, daemon=True).start()
        threading.Thread(target=self._generate_loop, daemon=True).start()
        threading.Thread(target=self._idle_watchdog_loop, daemon=True).start()

    def _idle_watchdog_loop(self):
        while self._state.running:
            time.sleep(10.0)
            try:
                self._model.maybe_unload_if_idle()
            except Exception as exc:
                print(f"[vlm] idle unload error: {exc}", flush=True)

    def _signature(self, rgb):
        import cv2
        small = cv2.resize(rgb, (64, 48), interpolation=cv2.INTER_AREA)
        return cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)

    def _frame_new(self, sig) -> bool:
        import numpy as np
        if self._last_sig is None:
            return True
        mad = float(np.mean(np.abs(sig.astype("int16") - self._last_sig.astype("int16"))))
        return mad >= self.change_threshold

    def _preprocess_loop(self):
        from PIL import Image
        last_seq = 0
        next_allowed = 0.0
        while self._state.running:
            rgb, seq = self._feed.wait_frame(last_seq, timeout=1.0)
            if rgb is None or seq == last_seq:
                continue
            last_seq = seq
            if self.max_dps > 0:
                now = time.perf_counter()
                if next_allowed > now:
                    time.sleep(min(next_allowed - now, 1.0))
                    # Re-grab freshest frame after pacing wait so we never process a stale one
                    rgb = self._feed.get_frame_np()
                    if rgb is None:
                        continue
            sig = self._signature(rgb)
            if not self._frame_new(sig):
                continue
            prompt = self._state.get_prompt(self._prompt)
            try:
                inputs = self._model.preprocess(Image.fromarray(rgb), prompt)
            except Exception as exc:
                print(f"[vlm] preprocess failed: {exc}", flush=True)
                time.sleep(0.5)
                continue
            self._last_sig = sig.copy()
            if self.max_dps > 0:
                next_allowed = time.perf_counter() + (1.0 / self.max_dps)
            if self._queue.full():
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    pass
            self._queue.put(inputs)

    def _generate_loop(self):
        while self._state.running:
            try:
                inputs = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                with self._model.inference_lock:
                    description = self._model.generate(inputs)
                self._state.push(description)
            except Exception as exc:
                print(f"[vlm] generate failed: {exc}", flush=True)


# ---------------------------------------------------------------------------

def download(key: str) -> int:
    """Put a model into the Hugging Face cache now (scripts/setup_core.py), so the first start does not wait for it:
    the repository's files (no ONNX / GGUF variants), then its processor is loaded once from the cache as a check."""
    repo = MODELS[key][0]
    t0 = time.time()
    try:
        from huggingface_hub import snapshot_download
        path = snapshot_download(repo, ignore_patterns=["onnx/*", "*.onnx", "*.onnx_data", "*.gguf", "*.msgpack", "*.h5",
                                                        "*.ot", "*.tflite"])
        from transformers import AutoProcessor
        AutoProcessor.from_pretrained(path)
    except Exception as error:  # noqa: BLE001  (reported in one line for the setup summary)
        print(f"[vlm] download failed: {type(error).__name__}: {str(error)[:300]}", flush=True)
        return 1
    print(f"[vlm] {repo} is in the Hugging Face cache ({path}, {time.time() - t0:.0f} s)", flush=True)
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8014)
    parser.add_argument("--model", default="qwen3-vl-2b", choices=sorted(MODELS))
    parser.add_argument("--feed-url", default="ws://127.0.0.1:53000/ws/vlm_feed")
    parser.add_argument("--max-tokens", type=int, default=60)
    parser.add_argument("--max-dps", type=float, default=1.0,
                        help="max descriptions per second (GPU duty-cycle cap)")
    parser.add_argument("--change-threshold", type=float, default=5.0,
                        help="mean abs diff on a 64x48 gray signature; below = skip")
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--lazy", action=argparse.BooleanOptionalAction, default=True,
                        help="defer loading VLM weights until first camera frame or /api/analyze (default: true)")
    parser.add_argument("--idle-unload-s", type=int, default=300,
                        help="unload VLM from GPU/RAM after N idle seconds (0 disables; default: 300)")
    parser.add_argument("--check", action="store_true", help="verify imports only")
    parser.add_argument("--download", action="store_true",
                        help="download the model into the Hugging Face cache and check that its processor loads, then exit")
    args = parser.parse_args()

    if args.download:
        raise SystemExit(download(args.model))

    if args.check:
        import importlib.util
        names = ("torch", "transformers", "cv2", "PIL", "numpy", "fastapi", "uvicorn", "websocket")
        missing = [n for n in names if importlib.util.find_spec(n) is None]
        if missing:
            print(f"vision check: missing modules: {', '.join(missing)}")
            raise SystemExit(1)
        print(f"vision check: all importable ({', '.join(names)})")
        return

    import uvicorn
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    state = State()
    model = SmallVLM(args.model, device=args.device, max_tokens=args.max_tokens,
                     idle_unload_s=args.idle_unload_s)
    if not args.lazy:
        print(f"[vlm] loading {model.repo} …", flush=True)
        t0 = time.time()
        model.load()
        print(f"[vlm] model ready in {time.time() - t0:.1f}s", flush=True)
    else:
        print(f"[vlm] ready (lazy mode: {model.repo} loads on first camera frame or /api/analyze; "
              f"idle unload {model.idle_unload_s}s)", flush=True)

    feed = FeedSubscriber(state, args.feed_url)
    feed.start()
    InferenceLoop(model, feed, state, DEFAULT_PROMPT_ZH,
                  args.max_dps, args.change_threshold).start()

    app = FastAPI(title="OpenAmika Vision")
    from image_analysis import install_image_analysis
    install_image_analysis(app, model)

    @app.get("/api/latest")
    def api_latest():
        with state.lock:
            return JSONResponse({"description": state.description, "fps": state.fps, "ok": True})

    @app.get("/api/health")
    def api_health():
        if model.is_loaded:
            st = "ok"
        elif model.is_loading:
            st = "loading"
        elif args.lazy:
            st = "idle"
        else:
            st = "loading"
        return JSONResponse({
            "ok": bool(model.is_loaded or args.lazy),
            "status": st,
            "model": args.model,
            "model_loaded": model.is_loaded,
            "lazy": bool(args.lazy),
            "idle_unload_s": model.idle_unload_s,
            "running": state.running,
            "feed_connected": state.feed_connected,
            "frames_seen": state.frames_seen,
        })

    @app.post("/api/config")
    async def api_config(request: Request):
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"ok": False, "error": "invalid JSON"}, status_code=400)
        if isinstance(body, dict) and "idle_unload_s" in body:
            try:
                model.idle_unload_s = max(0, int(body["idle_unload_s"]))
            except (TypeError, ValueError):
                return JSONResponse({"ok": False, "error": "idle_unload_s must be an integer"}, status_code=400)
        return JSONResponse({"ok": True, "idle_unload_s": model.idle_unload_s, "model_loaded": model.is_loaded})

    @app.post("/api/unload")
    def api_unload():
        unloaded = model.unload()
        return JSONResponse({"ok": True, "unloaded": unloaded, "model_loaded": model.is_loaded})

    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
