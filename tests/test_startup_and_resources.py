"""Unit tests for startup speed, lazy loading, idle unload, and low-RAM vector storage."""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "brain") not in sys.path:
    sys.path.insert(0, str(ROOT / "brain"))
if str(ROOT / "vision") not in sys.path:
    sys.path.insert(0, str(ROOT / "vision"))

import launch  # noqa: E402
import f_method  # noqa: E402
import f_memory  # noqa: E402
import methods  # noqa: E402
import vlm_service  # noqa: E402


def test_launch_http_json_closed_loopback_port_is_fast():
    t0 = time.perf_counter()
    res = launch.http_json("http://127.0.0.1:59993/health", timeout=2.0)
    dt = time.perf_counter() - t0
    assert res is None
    assert dt < 0.5, f"expected fast closed-port fail (<0.5s), got {dt:.3f}s"


def test_launch_passes_lazy_and_idle_unload_settings():
    cfg = {
        "brain_python": sys.executable,
        "speech_python": sys.executable,
        "brain_port": 5202,
        "chat_port": 53000,
        "messengers_port": 5215,
        "local_model_url": "http://127.0.0.1:11434/v1/chat/completions",
        "speech_device": "cuda:0",
        "speech_idle_unload_s": 420,
        "tts_url": "http://127.0.0.1:8002",
        "tts_character": "MekaHime_Amika",
        "services": {
            "tts": {
                "enabled": True,
                "command": ["vendor\\tts-engine\\.venv\\Scripts\\python.exe", "main.py", "--port", "8002"],
                "cwd": "vendor\\tts-engine",
                "health": "http://127.0.0.1:8002/ping",
            }
        },
    }
    vis = {"python": sys.executable, "port": 8014, "model": "qwen3-vl-2b", "idle_unload_s": 180}
    cores = {s.name: s for s in launch.core_services(cfg, None, vis)}
    assert cores["speech"].env["AMIKA_SPEECH_IDLE_UNLOAD_S"] == "420"
    assert "--lazy" in cores["vision"].cmd
    assert "--idle-unload-s" in cores["vision"].cmd
    idx = cores["vision"].cmd.index("--idle-unload-s")
    assert cores["vision"].cmd[idx + 1] == "180"

    svcs = {s.name: s for s in launch.configured_services(cfg)}
    assert "--idle-unload-s" in svcs["tts"].cmd
    t_idx = svcs["tts"].cmd.index("--idle-unload-s")
    assert svcs["tts"].cmd[t_idx + 1] == "420"
    assert "--batch-size" in svcs["tts"].cmd
    b_idx = svcs["tts"].cmd.index("--batch-size")
    assert svcs["tts"].cmd[b_idx + 1] == "1"


def test_lazy_vector_mapping_and_float32_vector_index(tmp_path):
    dims = 16
    ev = {"id": "e1", "timestamp": "2026-10-01T10:00:00+00:00", "speaker": "user", "text": "hello world", "type": "conversation"}
    vec = [1.0] + [0.0] * (dims - 1)
    model = f_method.CandidateF([ev], {"facts": []}, {"documents": {"e1": vec}, "queries": {}})
    state_path = tmp_path / "state.json"
    model.persist(state_path)

    reloaded = f_method.CandidateF.reload(state_path)
    docs = reloaded.vectors["documents"]
    assert isinstance(docs, f_method.LazyVectorMapping)
    assert len(docs) == 1
    assert "e1" in docs
    assert abs(docs["e1"][0] - 1.0) < 1e-6

    if methods._np is not None:
        idx = methods.VectorIndex(dims, capacity=4)
        idx.append_rows(["e1"], [vec])
        assert idx.matrix.dtype == methods._np.float32
        assert idx.norms.dtype == methods._np.float32
        scores = idx.scores(vec)
        assert scores is not None and abs(scores[0] - 1.0) < 1e-5


def test_query_cache_startup_does_not_read_existing_files(tmp_path, monkeypatch):
    qc = tmp_path / "query_cache"
    qc.mkdir(parents=True)
    for i in range(5):
        (qc / f"k{i}.json").write_text(json.dumps({"state": "complete", "vector": [1.0, 0.0]}), encoding="utf-8")

    read_calls = []
    orig_read = f_memory._read

    def spy_read(path):
        if Path(path).parent == qc:
            read_calls.append(path)
        return orig_read(path)

    monkeypatch.setattr(f_memory, "_read", spy_read)
    f_memory.MemoryRuntime(tmp_path, lambda evs, cid: [], lambda texts, task: [[1.0] + [0.0] * (f_memory.DIMENSIONS - 1) for _ in texts])
    assert read_calls == [], f"startup should not read query_cache files, read {len(read_calls)}"


def test_small_vlm_idle_unload_lifecycle():
    vlm = vlm_service.SmallVLM("qwen3-vl-2b", device="cpu", max_tokens=16, idle_unload_s=10)
    vlm._model = object()
    vlm._processor = object()
    vlm._last_used = time.monotonic() - 20.0
    assert vlm.is_loaded is True
    assert vlm.maybe_unload_if_idle() is True
    assert vlm.is_loaded is False

    # idle_unload_s=0 disables automatic unload
    vlm.idle_unload_s = 0
    vlm._model = object()
    vlm._processor = object()
    vlm._last_used = time.monotonic() - 9999.0
    assert vlm.maybe_unload_if_idle() is False
    assert vlm.is_loaded is True


def test_feed_pcm_releases_bytearray_buffer_export():
    """Regression test: feed_pcm must not raise BufferError when trimming self._leftover."""
    import ast
    import asyncio
    import numpy as np

    src = (ROOT / "speech" / "api.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    feed_src = None
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and node.name == "DialogSession":
            for item in node.body:
                if isinstance(item, ast.AsyncFunctionDef) and item.name == "feed_pcm":
                    feed_src = ast.get_source_segment(src, item)
    assert feed_src is not None
    # Dedent method body and bind onto a dummy session
    import textwrap
    ns = {"np": np}
    exec(textwrap.dedent(feed_src), ns)
    feed_pcm = ns["feed_pcm"]

    class Dummy:
        FRAME_SAMPLES = 512
        FRAME_BYTES = 1024

        def __init__(self):
            self._leftover = bytearray()
            self.seen = []

        async def _on_frame(self, frame):
            self.seen.append(frame)

    d = Dummy()
    # 2 full frames + 100 leftover bytes, then 924 bytes to complete a 3rd frame
    chunk1 = (np.arange(1024, dtype="<i2")).tobytes() + b"\x00" * 100
    chunk2 = b"\x00" * 924
    asyncio.run(feed_pcm(d, chunk1))
    assert len(d.seen) == 2 and len(d._leftover) == 100
    asyncio.run(feed_pcm(d, chunk2))
    assert len(d.seen) == 3 and len(d._leftover) == 0
    assert all(f.shape == (512,) and f.dtype == np.float32 for f in d.seen)
