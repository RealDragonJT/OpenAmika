// The stage page: her Live2D model and the whole /ws/dialog session, inside a WebView.
//
// It is loaded with `baseUrl` = the PC's address, so to the WebView it *is* a page of that PC: /ui/live2d-engine.js,
// her model files, /ws/dialog and the same-origin POSTs (helper approvals) work exactly as on the Use page, and the
// microphone is allowed because the address is https. Nothing on the server changes for the app.
//
// The session logic is a trimmed port of ui/use.js (power/socket, the AudioWorklet mic, the tts_audio → avatar
// playback with tts_playing/tts_finished acks, barge-in, the stale-turn guard). The app draws all the controls; this
// page only reports what happens (window.ReactNativeWebView.postMessage) and obeys commands (window.oaCmd).
//
// Keep this file free of backticks and "${": it is one template literal.

export const STAGE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }
  #area { position: fixed; inset: 0; }
  #stage { width: 100%; height: 100%; display: block; }
</style>
</head>
<body>
<div id="area"><canvas id="stage"></canvas></div>
<script>
  // Report everything the page logs, so a failure inside the WebView shows up in the app's logs.
  (function () {
    function post(m) { try { window.ReactNativeWebView.postMessage(JSON.stringify(m)); } catch (_) {} }
    window.oaPost = post;
    ["warn", "error"].forEach(function (level) {
      var orig = console[level];
      console[level] = function () {
        try { post({ t: "log", level: level, text: Array.prototype.map.call(arguments, String).join(" ") }); } catch (_) {}
        return orig.apply(console, arguments);
      };
    });
    window.addEventListener("error", function (e) { post({ t: "log", level: "error", text: String(e.message || e) }); });
  })();
</script>
<script src="/ui/vendor/live2dcubismcore.min.js"></script>
<script src="/ui/vendor/pixi-legacy.min.js"></script>
<script src="/ui/vendor/cubism4.min.js"></script>
<script src="/ui/live2d-engine.js"></script>
<script>
(function () {
  "use strict";
  var post = window.oaPost;
  var TARGET_SR = 16000;
  var avatar = window.OpenAmikaAvatar;
  var avatarReady = false;

  // ── state the app sees: conn (offline/connecting/online), mic, phase (idle/thinking/speaking) ──
  var ws = null, wsWanted = false, reconnectTimer = null, everOpened = false, failures = 0;
  var voiceOutput = true;
  var turnOpen = false, queued = 0, playing = false;
  var ttsTurnBase = "";
  var typed = [];            // texts we sent: their commit echo is "typed", anything else was spoken
  var phase = "";

  function setPhase() {
    var p = (playing || queued > 0) ? "speaking" : turnOpen ? "thinking" : "idle";
    if (p !== phase) { phase = p; post({ t: "phase", phase: p }); }
  }
  function conn(state, detail) { post({ t: "conn", state: state, detail: detail || "" }); }

  // ── her "loading" emote, as on the Use page: only in the gap between the surface's audio and the deep's ──
  var deepPending = false, deepTimer = null;
  var emote = { deepExpected: false, surfaceClosed: false, surfaceAudioDone: false, deepStarted: false,
                queuedSurface: 0, queuedOther: 0, playingKind: null };
  function setDeepPending(on) {
    clearTimeout(deepTimer);
    deepPending = !!on;
    if (deepPending) deepTimer = setTimeout(function () { setDeepPending(false); }, 120000);
    if (avatarReady) avatar.setBusy(deepPending);
  }
  function refreshEmote() {
    setDeepPending(emote.deepExpected && emote.surfaceAudioDone && !emote.deepStarted
      && emote.playingKind === null && emote.queuedSurface + emote.queuedOther === 0);
  }
  function surfaceClosed() {
    emote.surfaceClosed = true;
    if (emote.queuedSurface === 0 && emote.playingKind !== "surface") emote.surfaceAudioDone = true;
    refreshEmote();
  }
  function noteQueued(meta) {
    if (meta.kind === "surface") emote.queuedSurface++; else emote.queuedOther++;
    if (meta.surfaceLast) emote.surfaceClosed = true;
    queued++;
    setPhase();
  }
  function resetEmote() {
    emote.deepExpected = false; emote.surfaceClosed = false; emote.surfaceAudioDone = false; emote.deepStarted = false;
    emote.queuedSurface = 0; emote.queuedOther = 0; emote.playingKind = null;
    setDeepPending(false);
  }
  function flushAudio() {
    if (avatarReady) avatar.flush();
    queued = 0; playing = false;
    resetEmote();
    setPhase();
  }
  function send(obj) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); return true; } catch (_) {} } return false; }

  // ── avatar ──
  function initAvatar() {
    if (!avatar) { post({ t: "avatar", ok: false, reason: "unreachable" }); return; }
    avatar.init({
      canvas: document.getElementById("stage"),
      area: document.getElementById("area"),
      fixed: true,                       // a phone: she fills the stage, no drag/zoom fighting the app's gestures
      onProgress: function (step) { post({ t: "avatarProgress", step: step }); },
      onChunkStart: function (meta, emotion) {
        var kind = (meta && meta.kind) || null;
        if (kind === "surface") emote.queuedSurface = Math.max(0, emote.queuedSurface - 1);
        else emote.queuedOther = Math.max(0, emote.queuedOther - 1);
        emote.playingKind = kind || "other";
        if (kind === "deep") emote.deepStarted = true;
        setDeepPending(false);
        queued = Math.max(0, queued - 1); playing = true; setPhase();
        if (meta && meta.ack) send({ type: "tts_playing", turn_id: meta.turn_id, idx: meta.idx });
        if (meta && typeof meta.text === "string" && meta.text) post({ t: "say", text: meta.text, emotion: emotion || null });
      },
      onChunkEnd: function (meta) {
        emote.playingKind = null;
        if (meta && meta.kind === "surface" && emote.surfaceClosed && emote.queuedSurface === 0) emote.surfaceAudioDone = true;
        refreshEmote();
        playing = false; setPhase();
        if (meta && meta.ack) send({ type: "tts_finished", turn_id: meta.turn_id, idx: meta.idx });
      },
      onQueueEmpty: function () { queued = 0; playing = false; setPhase(); }
    }).then(function (result) {
      avatarReady = !!(result && result.ok);
      post({ t: "avatar", ok: avatarReady, reason: (result && result.reason) || null });
    }).catch(function (error) {
      console.warn("[avatar] startup failed:", error);
      post({ t: "avatar", ok: false, reason: "load-failed" });
    });
  }

  // ── SFX (her little sounds) ──
  var sfx = { dir: "/static/sfx/", buffers: new Map() };
  fetch("/sfx_manifest", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (m) {
    sfx.dir = m.dir || sfx.dir;
    (m.files || []).forEach(function (file) {
      fetch(sfx.dir + encodeURIComponent(file)).then(function (r) { return r.ok ? r.arrayBuffer() : null; })
        .then(function (buf) { if (buf) sfx.buffers.set(file, buf); }).catch(function () {});
    });
  }).catch(function () {});

  // ── socket ──
  function wsURL() { return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws/dialog"; }
  var refusedReason = null;   // the server said no (another tab, her desktop window): do not hammer it

  function connect() {
    clearTimeout(reconnectTimer);
    wsWanted = true; refusedReason = null; everOpenedReady = false;
    conn("connecting", everOpened ? "reconnecting" : "opening");
    var socket = ws = new WebSocket(wsURL());
    socket.binaryType = "arraybuffer";
    socket.onopen = function () {
      if (ws !== socket) return;
      everOpened = true; failures = 0;
      conn("online");
      send({ type: "settings", voice_output: voiceOutput });
      if (mic.active) send({ type: "hello", sample_rate: TARGET_SR, source_rate: mic.ctx ? mic.ctx.sampleRate : TARGET_SR });
      pollTools();
    };
    socket.onclose = function () {
      if (ws !== socket) return;
      ws = null;
      flushAudio();
      turnOpen = false; setPhase();
      if (refusedReason) {
        wsWanted = false; stopMic();
        conn("offline", refusedReason);
        return;
      }
      if (wsWanted) {
        failures++;
        conn("connecting", "reconnecting");
        if (failures === 2) post({ t: "lost" });          // two misses in a row: tell the app she is out of reach
        reconnectTimer = setTimeout(connect, Math.min(10000, 1500 * failures));
      } else {
        conn("offline");
      }
    };
    socket.onerror = function () {};
    socket.onmessage = function (event) {
      if (ws !== socket || typeof event.data !== "string") return;
      var msg;
      try { msg = JSON.parse(event.data); } catch (_) { return; }
      handle(msg);
    };
  }
  function disconnect() {
    wsWanted = false;
    clearTimeout(reconnectTimer);
    stopMic();
    if (ws) { try { ws.close(); } catch (_) {} ws = null; }
    flushAudio();
    turnOpen = false; setPhase();
    conn("offline");
  }

  // ── mic: the Use page's AudioWorklet pcm-pusher, 16 kHz s16le frames of 512 samples ──
  var WORKLET = [
    "class PCMPusher extends AudioWorkletProcessor {",
    "  constructor(opt){ super(); var o=(opt&&opt.processorOptions)||{}; this.srcRate=o.sourceRate||sampleRate;",
    "    this.dstRate=o.targetRate||16000; this.frameSize=o.frameSize||512; this.ratio=this.srcRate/this.dstRate;",
    "    this._out=new Int16Array(this.frameSize); this._outOff=0; }",
    "  _pushSample(f){ var s=Math.max(-1,Math.min(1,f)); this._out[this._outOff++]=s<0?(s*0x8000)|0:(s*0x7FFF)|0;",
    "    if(this._outOff>=this.frameSize){ var buf=this._out.slice().buffer; this.port.postMessage(buf,[buf]); this._outOff=0; } }",
    "  process(inputs){ var input=inputs[0]; if(!input||!input[0]||input[0].length===0) return true; var ch=input[0];",
    "    if(Math.abs(this.ratio-1)<1e-6){ for(var i=0;i<ch.length;i++) this._pushSample(ch[i]); return true; }",
    "    var pos=0, step=this.ratio; while(pos<ch.length-1){ var j=pos|0, frac=pos-j; this._pushSample(ch[j]*(1-frac)+ch[j+1]*frac); pos+=step; }",
    "    return true; }",
    "}",
    "registerProcessor('pcm-pusher', PCMPusher);"
  ].join("\\n");
  var mic = { active: false, starting: false, request: 0, stream: null, ctx: null, src: null, node: null };

  function micState(error) { post({ t: "mic", on: mic.active, error: error || null }); }

  function startMic() {
    if (mic.active || mic.starting) return;
    var request = ++mic.request;
    mic.starting = true;
    if (!wsWanted) connect();
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } })
      .then(function (stream) {
        if (request !== mic.request) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        mic.stream = stream;
        var Ctx = window.AudioContext || window.webkitAudioContext;
        try { mic.ctx = new Ctx({ sampleRate: TARGET_SR }); } catch (_) { mic.ctx = new Ctx(); }
        var url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
        return mic.ctx.audioWorklet.addModule(url).then(function () {
          URL.revokeObjectURL(url);
          if (request !== mic.request) return;
          mic.src = mic.ctx.createMediaStreamSource(stream);
          mic.node = new AudioWorkletNode(mic.ctx, "pcm-pusher", {
            processorOptions: { sourceRate: mic.ctx.sampleRate, targetRate: TARGET_SR, frameSize: 512 }
          });
          mic.node.port.onmessage = function (ev) { if (ws && ws.readyState === 1) { try { ws.send(ev.data); } catch (_) {} } };
          mic.src.connect(mic.node);
          var silent = mic.ctx.createGain(); silent.gain.value = 0;
          mic.node.connect(silent).connect(mic.ctx.destination);
          send({ type: "hello", sample_rate: TARGET_SR, source_rate: mic.ctx.sampleRate });
          mic.active = true; mic.starting = false;
          micState();
        });
      })
      .catch(function (error) {
        if (request !== mic.request) return;
        stopMic();
        micState((error && error.name === "NotAllowedError") ? "denied" : String((error && error.message) || error));
      });
  }
  function stopMic() {
    mic.request++;
    mic.starting = false;
    if (mic.node) { try { mic.node.disconnect(); } catch (_) {} mic.node = null; }
    if (mic.src) { try { mic.src.disconnect(); } catch (_) {} mic.src = null; }
    if (mic.ctx) { try { mic.ctx.close(); } catch (_) {} mic.ctx = null; }
    if (mic.stream) { mic.stream.getTracks().forEach(function (t) { t.stop(); }); mic.stream = null; }
    var was = mic.active;
    mic.active = false;
    if (was) micState();
  }

  // ── incoming dialog events (ui/use.js handle(), minus the desktop-only parts) ──
  function handle(msg) {
    switch (msg.type) {
      case "speech_start":
        flushAudio(); ttsTurnBase = "";
        post({ t: "say", text: "" });
        post({ t: "hear", text: "…" });
        break;
      case "partial":
        post({ t: "hear", text: msg.text || "" });
        break;
      case "commit":
        if (msg.text) {
          var i = typed.indexOf(msg.text);
          var wasTyped = i >= 0;
          if (wasTyped) typed.splice(i, 1);
          post({ t: "line", who: msg.input === "inject" ? "cue" : "you", text: msg.text, voice: !wasTyped });
          ttsTurnBase = msg.turn_id || "";
          flushAudio();
          post({ t: "say", text: "" });
          turnOpen = true; setPhase();
        }
        post({ t: "hear", text: "" });
        break;
      case "cancel":
        post({ t: "hear", text: "" });
        break;
      case "ai_begin":
        if (msg.proactive && msg.turn_id) { ttsTurnBase = msg.turn_id; flushAudio(); }
        turnOpen = true; setPhase();
        if (msg.proactive) scheduleToolPoll(500);
        break;
      case "ai_surface_done": {
        var line = msg.reply || msg.speech || "";
        if (line) post({ t: "line", who: "her", text: line });
        if (msg.tone && avatarReady) avatar.surfaceEmotion(msg.tone);
        emote.deepExpected = msg.mode === "say+think" || msg.mode === "think";
        if (msg.surface_tts_done) surfaceClosed(); else refreshEmote();
        break;
      }
      case "ai_deep_done": {
        var spoken = Array.isArray(msg.segments) ? msg.segments.map(function (s) { return s.text; }).join(" ") : (msg.speech || "");
        if (spoken) post({ t: "line", who: "her", text: spoken });
        emote.deepExpected = false;
        setDeepPending(false);
        break;
      }
      case "tts_audio":
        if (ttsTurnBase && msg.turn_id && String(msg.turn_id).indexOf(ttsTurnBase) !== 0) break;
        if (!msg.audio_b64) break;
        if (!avatarReady) {             // no stage to play on: keep the server's playback accounting honest
          send({ type: "tts_playing", turn_id: msg.turn_id, idx: msg.idx });
          send({ type: "tts_finished", turn_id: msg.turn_id, idx: msg.idx });
          if (msg.text) post({ t: "say", text: msg.text, emotion: msg.emotion || null });
          break;
        }
        (function () {
          var meta = { ack: true, turn_id: msg.turn_id, idx: msg.idx, text: msg.text || "", emotion: msg.emotion,
                       kind: msg.kind || null, surfaceLast: !!msg.surface_last };
          noteQueued(meta);
          avatar.playChunk(msg.audio_b64, msg.emotion || null, msg.pause_after || 0, meta);
        })();
        break;
      case "tts_sfx": {
        if (ttsTurnBase && msg.turn_id && String(msg.turn_id).indexOf(ttsTurnBase) !== 0) break;
        var buf = sfx.buffers.get(msg.file);
        if (buf && avatarReady) {
          var meta = { ack: true, turn_id: msg.turn_id, idx: msg.idx, text: null, kind: msg.kind || null, surfaceLast: !!msg.surface_last };
          noteQueued(meta);
          avatar.playBuffer(buf.slice(0), null, msg.pause_after || 0, meta);
        } else {
          send({ type: "tts_playing", turn_id: msg.turn_id, idx: msg.idx });
          send({ type: "tts_finished", turn_id: msg.turn_id, idx: msg.idx });
          if (msg.surface_last) surfaceClosed();
        }
        break;
      }
      case "ai_end":
        turnOpen = false; resetEmote(); setPhase();
        scheduleToolPoll(1500);
        break;
      case "ai_error":
        turnOpen = false; resetEmote(); setPhase();
        if (!everOpenedReady) {
          // refused before "ready": another tab or her desktop window holds the one session
          refusedReason = msg.code === "pet_session" ? "pet" : "busy";
          post({ t: "refused", reason: refusedReason, message: msg.message || "" });
          break;
        }
        post({ t: "line", who: "sys", text: msg.message || "She hit an error." });
        break;
      case "ready":
        everOpenedReady = true;
        break;
      case "stop_audio":
        flushAudio();
        post({ t: "say", text: "" });
        break;
      case "tts_error":
        if (msg.surface_last) surfaceClosed();
        post({ t: "toast", text: "Her voice: " + (msg.error || "error") });
        break;
      default:
        break;
    }
  }
  var everOpenedReady = false;

  // ── her helpers: approvals waiting for your yes (the Use page's /api/build_f/tools poll, approvals only) ──
  var toolTimer = null, approvalsSeen = "";
  function scheduleToolPoll(ms) { clearTimeout(toolTimer); toolTimer = setTimeout(pollTools, ms); }
  function pollTools() {
    clearTimeout(toolTimer);
    fetch("/api/build_f/tools", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      var items = [];
      (Array.isArray(d.jobs) ? d.jobs : []).forEach(function (job) {
        if (job && job.pending && job.pending.kind === "approval") {
          items.push({ id: "job:" + job.server + ":" + job.job, kind: "job", server: job.server, job: job.job,
                       who: job.server, text: job.pending.text || job.task || "" });
        }
      });
      (Array.isArray(d.pending) ? d.pending : []).forEach(function (p) {
        items.push({ id: "call:" + p.id, kind: "call", callId: p.id, who: p.server,
                     text: p.quote ? "You said: \\u201c" + p.quote + "\\u201d" : (p.tool || "a tool"), tool: p.server + "__" + p.tool });
      });
      var key = JSON.stringify(items);
      if (key !== approvalsSeen) { approvalsSeen = key; post({ t: "approvals", items: items }); }
    }).catch(function () {}).then(function () {
      toolTimer = setTimeout(pollTools, wsWanted ? 2000 : 10000);
    });
  }
  function postAction(url, action, body) {
    return fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Build-F-Action": action },
                        body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (p) { if (!r.ok) throw new Error((p && (p.detail || p.reason)) || ("HTTP " + r.status)); return p; }); });
  }
  function approve(item, yes) {
    var done;
    if (item.kind === "job") done = postAction("/api/build_f/tools/approve", "tools-approve", { server: item.server, job: item.job, approved: !!yes });
    else if (yes) done = postAction("/api/build_f/tools/approve", "tools-approve", { id: item.callId });
    else done = postAction("/api/build_f/tools/dismiss", "tools-dismiss", { id: item.callId });
    done.then(function () { post({ t: "toast", text: yes ? "Approved" : "Declined" }); })
        .catch(function (e) { post({ t: "toast", text: "Couldn't answer: " + e.message, error: true }); })
        .then(function () { scheduleToolPoll(300); });
  }

  // ── commands from the app ──
  window.oaCmd = function (c) {
    switch (c && c.t) {
      case "power": if (c.on) { if (!wsWanted) connect(); } else disconnect(); break;
      case "mic": if (c.on) startMic(); else stopMic(); break;
      case "text":
        if (c.text && send({ type: "text", text: c.text })) { typed.push(c.text); if (typed.length > 20) typed.shift(); }
        else post({ t: "toast", text: "Not connected", error: true });
        break;
      case "stop": send({ type: "stop" }); flushAudio(); post({ t: "say", text: "" }); break;
      case "voice": voiceOutput = !!c.on; send({ type: "settings", voice_output: voiceOutput }); break;
      case "volume": if (avatarReady) avatar.setVolume(c.v); break;
      case "approve": approve(c.item, c.yes); break;
      default: break;
    }
  };

  initAvatar();
  pollTools();
  post({ t: "loaded" });
})();
</script>
</body>
</html>
`;
