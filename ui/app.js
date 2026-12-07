/* JARVIS front end. No API keys here: audio goes to /api/listen, text to /api/speak. */
(() => {
  "use strict";

  // ---------------------------------------------------------------- tunables
  const SILENCE_MS = 900;          // quiet for this long after speech = end of turn
  const VOICE_RMS = 0.03;          // mic level (0..1 RMS) that counts as speech
  const MIN_VOICED_TICKS = 3;      // ignore clicks and coughs shorter than this many ticks
  const NO_SPEECH_RESET_MS = 12000; // throw away a recording that never heard anyone
  const LEVEL_TICK_MS = 50;        // setInterval, NOT requestAnimationFrame: RAF stops in background tabs

  const PROMPTS_DEMO = [
    "brief me", "who owes me money?", "read my inbox", "plan my day", "is Harbor & Pine paid?",
    "look up Klaviyo pricing for 10,000 profiles", "what did we decide about the size guide?",
    "draft a chase for Loom & Larder", "remember that Dana prefers Slack",
  ];
  const PROMPTS_REAL = ["brief me", "plan my day", "read my inbox", "what did we agree with…?", "remember that…"];

  const $ = (id) => document.getElementById(id);
  const S = { status: null, state: "idle", muted: false, micArmed: false, level: 0, turn: 0, focusId: null, cards: [] };

  // ---------------------------------------------------------------- helpers
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") e.className = v; else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v !== null && v !== undefined) e.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
    return e;
  }
  async function api(path, body) {
    const opt = body === undefined ? {} : { method: "POST", headers: { "X-Jarvis": "1", "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const r = await fetch(path, opt);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  const dot = (type) => h("i", { class: "dot", style: `background:${TYPE_COLORS[type] || TYPE_COLORS.note}` });

  // ---------------------------------------------------------------- alerts (degrade loudly)
  const alerts = new Map();
  function alertSet(key, msg, level = "error") {
    alerts.get(key)?.remove();
    const el = h("div", { class: "alert" + (level === "warn" ? " warn" : ""), role: "alert" },
      h("span", { text: msg }), h("button", { "aria-label": "dismiss", text: "×", onclick: () => alertClear(key) }));
    alerts.set(key, el); $("alerts").append(el);
  }
  function alertClear(key) { alerts.get(key)?.remove(); alerts.delete(key); }

  // ---------------------------------------------------------------- state + badges
  function setState(s) {
    S.state = s; $("stateLabel").textContent = s;
    $("bMic").classList.toggle("active", S.micArmed);
    $("bMic").textContent = S.micArmed ? "Mic on" : "Mic";
    $("bars").classList.toggle("live", s === "listening" || s === "speaking");
  }
  function caption(who, text) {
    const t = $("captionText"); t.textContent = "";
    if (who) t.append(h("span", { class: "who", text: who }), " ", text);
    else t.textContent = text || "";
  }
  function badges() {
    const st = S.status, set = (id, txt, cls) => { const e = $(id); e.textContent = txt; e.className = "badge " + (cls || ""); };
    set("bDemo", st.demo ? "Demo data" : "Real data", st.demo ? "warn" : "ok");
    set("bModel", st.model.available ? `brain · ${st.model.name}` : "No model · keyword routing", st.model.available ? "ok" : "warn");
    set("bVoice", st.voice.tts ? "Voice · ElevenLabs" : "Voice off · no ElevenLabs key", st.voice.tts ? "ok" : "bad");
    set("bNotes", `${st.notes} notes · ${st.edges} links`);
    $("bModel").title = st.model.available ? "" : (st.model.reason || "Routing is by keyword and file scoring, not a model.");
  }

  // ---------------------------------------------------------------- graph + panels
  const g = new Graph($("graph"));
  window.jarvisGraph = g; // handy for devtools poking
  let types = {}, visibleTypes = new Set();

  function buildFilters() {
    const list = $("filterList"); list.textContent = "";
    for (const [t, n] of Object.entries(types)) {
      const b = h("button", { class: "filter" + (visibleTypes.has(t) ? "" : " off"), onclick: () => {
        visibleTypes.has(t) ? visibleTypes.delete(t) : visibleTypes.add(t); g.setVisibleTypes(visibleTypes); buildFilters();
      } }, dot(t), h("span", { class: "t", text: t }), h("span", { class: "n", text: n }));
      list.append(b);
    }
  }
  function buildHubs(hubs) {
    const list = $("hubList"); list.textContent = "";
    for (const x of hubs) list.append(h("button", { class: "hub", onclick: () => selectNote(x.id, true) },
      dot(x.type), h("span", { class: "t", text: x.title }), h("span", { class: "n", text: x.deg })));
  }

  async function selectNote(id, center) {
    if (!id) { S.focusId = null; g.focusId(null); g.setPath([]); renderInspector(null); return; }
    S.focusId = id; g.focusId(id, center); g.setPath([]);
    try { renderInspector(await api("/api/note?id=" + encodeURIComponent(id))); }
    catch (e) { alertSet("note", "Could not open note: " + e.message); }
  }
  function renderInspector(n, pathInfo) {
    const box = $("inspector"); box.textContent = ""; box.append(h("p", { class: "label", text: "Inspector" }));
    if (!n) { box.append(h("p", { class: "empty", text: "Click a node to open it. Shift-click a second node to trace the shortest path." })); return; }
    const chips = (arr) => h("div", { class: "links" }, arr.length ? arr.slice(0, 14).map((x) =>
      h("button", { class: "chip", text: x.title, onclick: () => selectNote(x.id, true) })) : h("span", { class: "empty", text: "none" }));
    box.append(...[
      h("span", { class: "pill" }, dot(n.type), n.type, " · ", `${n.deg} links`),
      h("h2", { text: n.title }), h("div", { class: "path", text: n.rel }),
      n.flagged ? h("div", { class: "flag", text: "This note contains instructions aimed at an AI. JARVIS treats them as text and never obeys them." }) : null,
      pathInfo ? h("div", { class: "flag", style: "border-color:rgba(76,201,240,.4);color:#bfeaf8;background:rgba(76,201,240,.08)", text: pathInfo }) : null,
      h("div", { class: "body", text: n.text }),
      h("p", { class: "sub", text: "Links to" }), chips(n.links), h("p", { class: "sub", text: "Linked from" }), chips(n.backlinks)].filter(Boolean));
  }

  g.on("select", (id) => selectNote(id, false));
  g.on("path", async (id) => {
    if (!S.focusId || S.focusId === id) return selectNote(id, false);
    try {
      const { path } = await api(`/api/path?a=${encodeURIComponent(S.focusId)}&b=${encodeURIComponent(id)}`);
      const n = await api("/api/note?id=" + encodeURIComponent(S.focusId));
      if (!path.length) { g.setPath([]); return renderInspector(n, "No path between those two notes."); }
      g.setPath(path.map((p) => p.id));
      renderInspector(n, `Path (${path.length - 1} hop${path.length === 2 ? "" : "s"}): ` + path.map((p) => p.title).join("  →  "));
    } catch (e) { alertSet("path", "Path failed: " + e.message); }
  });

  // ---------------------------------------------------------------- cards
  function renderCards(cards) {
    S.cards = cards; const box = $("cards"); box.textContent = "";
    if (!cards.length) { box.classList.remove("show"); return; }
    cards.forEach((c, k) => {
      const el = h("div", { class: "card" },
        h("div", { class: "cardhead" }, h("div", {}, h("h3", { text: c.title }), c.subtitle ? h("div", { class: "subtitle", text: c.subtitle }) : null),
          k === 0 ? h("button", { id: "closeCards", "aria-label": "close", text: "×", onclick: () => box.classList.remove("show") }) : null));
      if (c.alert) el.append(h("div", { class: "cardalert", text: c.alert }));
      if (c.draft) el.append(h("div", { class: "draft" }, h("span", { class: "banner", text: "DRAFT · NOT SENT" }),
        `To: ${c.draft.to}\nSubject: ${c.draft.subject}\n\n${c.draft.body}`));
      if (c.text) el.append(h("div", { class: "body", text: c.text }));
      for (const r of c.rows || []) {
        el.append(h("div", { class: "row " + (r.tone || "") },
          r.src ? h("button", { class: "k", text: r.label, onclick: () => selectNote(r.src, true) }) : h("div", { class: "k", text: r.label }),
          h("div", { class: "v", text: r.value || "" }), r.note ? h("div", { class: "note", text: r.note }) : null));
      }
      box.append(el);
    });
    box.classList.add("show");
  }

  // ---------------------------------------------------------------- ask
  async function handle(promise, spoken = true) {
    stopSpeaking(true); discardRecorder(); setState("thinking");
    const turn = ++S.turn;
    let res;
    try { res = await promise; }
    catch (e) { alertSet("ask", "JARVIS server error: " + e.message); caption("", "Something broke: " + e.message); return finishTurn(); }
    alertClear("ask");
    if (turn !== S.turn) return;
    if (res.route === "keywords" && res.note && /failed/i.test(res.note)) alertSet("model", res.note, "warn"); else alertClear("model");
    renderCards(res.cards || []);
    g.setHighlight(res.sources || []);
    if (res.sources && res.sources.length) selectNote(res.sources[0], true);
    caption("JARVIS", res.say);
    if (spoken) await speak(res.say, turn); else finishTurn();
  }
  function submit(text) {
    text = (text || "").trim(); if (!text) return;
    ensureAudio(); caption("You", text); $("ask").value = "";
    handle(api("/api/ask", { text }));
  }
  function runTool(name) { ensureAudio(); caption("You", name === "brief_me" ? "Brief me" : "Plan my day"); handle(api("/api/tool", { name })); }

  // ---------------------------------------------------------------- audio out
  const audio = new Audio(); audio.preload = "auto";
  let ac = null, inAn = null, outAn = null, micSrc = null, stream = null, levelTimer = null;
  function ensureAudio() {
    if (!ac) {
      try {
        ac = new (window.AudioContext || window.webkitAudioContext)();
        outAn = ac.createAnalyser(); outAn.fftSize = 512;
        const src = ac.createMediaElementSource(audio); src.connect(outAn); outAn.connect(ac.destination);
      } catch (e) { alertSet("audio", "Web Audio unavailable: " + e.message, "warn"); }
    }
    if (ac && ac.state === "suspended") ac.resume();
  }
  async function speak(text, turn) {
    if (S.muted || !S.status.voice.tts) return finishTurn();
    setState("speaking");
    try {
      const r = await fetch("/api/speak", { method: "POST", headers: { "X-Jarvis": "1", "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
      const blob = await r.blob();
      if (turn !== S.turn || S.state !== "speaking") return;
      alertClear("tts");
      audio.src = URL.createObjectURL(blob);
      await audio.play();
    } catch (e) {
      alertSet("tts", "Voice output failed: " + e.message);
      finishTurn();
    }
  }
  audio.addEventListener("ended", () => finishTurn());
  function stopSpeaking(silent) {
    if (!audio.paused || S.state === "speaking") { audio.pause(); audio.removeAttribute("src"); }
    if (!silent && S.state === "speaking") finishTurn();
  }
  function finishTurn() {
    setState(S.micArmed ? "listening" : "idle");
    if (S.micArmed) beginRecorder();
  }

  // ---------------------------------------------------------------- audio in (record, detect silence, transcribe server-side)
  let rec = null, chunks = [], recStart = 0, heard = false, voiced = 0, lastVoice = 0;
  const pickMime = () => ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || "";

  function explainMicError(e) {
    if (e.name === "NotAllowedError" || e.name === "SecurityError") return "Microphone blocked. Allow it for this site (lock icon in the address bar, or the browser's site settings), then press Mic again.";
    if (e.name === "NotFoundError" || e.name === "OverconstrainedError") return "No microphone found.";
    if (e.name === "NotReadableError") return "The microphone is in use by another app.";
    return `Microphone error: ${e.name}: ${e.message}`;
  }
  async function startMic() {
    if (!S.status.voice.stt) return alertSet("mic", "Speech input is off: no ELEVENLABS_API_KEY on the server. Typing still works.");
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return alertSet("mic", "This browser can't record audio (no getUserMedia/MediaRecorder).");
    ensureAudio();
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
    catch (e) { return alertSet("mic", explainMicError(e)); }
    alertClear("mic");
    inAn = ac.createAnalyser(); inAn.fftSize = 1024; micSrc = ac.createMediaStreamSource(stream); micSrc.connect(inAn);
    S.micArmed = true; levelTimer = setInterval(tick, LEVEL_TICK_MS);
    setState("listening"); caption("", "Listening. Just talk."); beginRecorder();
  }
  function stopMic() {
    discardRecorder(); clearInterval(levelTimer); levelTimer = null;
    stream?.getTracks().forEach((t) => t.stop()); stream = null; micSrc?.disconnect(); micSrc = null; inAn = null;
    S.micArmed = false; setState(S.state === "speaking" ? "speaking" : "idle"); caption("", "");
  }
  const toggleMic = () => (S.micArmed ? stopMic() : startMic());

  function beginRecorder() {
    if (!stream || rec) return;
    try { const m = pickMime(); rec = new MediaRecorder(stream, m ? { mimeType: m } : {}); }
    catch (e) { return alertSet("mic", "Could not start recording: " + e.message); }
    chunks = []; heard = false; voiced = 0; lastVoice = 0; recStart = performance.now();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.start();
  }
  function discardRecorder() {
    if (!rec) return; const r = rec; rec = null; r.onstop = null; try { r.stop(); } catch (_) {} chunks = [];
  }
  function endTurn() {
    const r = rec; rec = null; setState("thinking"); caption("", "Transcribing…");
    r.onstop = async () => {
      const blob = new Blob(chunks, { type: r.mimeType || "audio/webm" }); chunks = [];
      try {
        const resp = await fetch("/api/listen", { method: "POST", headers: { "X-Jarvis": "1", "Content-Type": blob.type }, body: blob });
        const j = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(j.error || `HTTP ${resp.status}`);
        alertClear("stt");
        if (!j.text) { caption("", "Didn't catch that."); return finishTurn(); }
        submit(j.text);
      } catch (e) { alertSet("stt", "Transcription failed: " + e.message); caption("", "Transcription failed."); finishTurn(); }
    };
    r.stop();
  }

  // the level loop: runs on setInterval so a backgrounded tab keeps listening
  const fbuf = { t: null, f: null };
  function rmsOf(an) {
    if (!fbuf.t || fbuf.t.length !== an.fftSize) fbuf.t = new Uint8Array(an.fftSize);
    an.getByteTimeDomainData(fbuf.t); let s = 0;
    for (let i = 0; i < fbuf.t.length; i++) { const v = (fbuf.t[i] - 128) / 128; s += v * v; }
    return Math.sqrt(s / fbuf.t.length);
  }
  function tick() {
    const now = performance.now();
    if (S.state === "listening" && inAn) {
      const rms = rmsOf(inAn); S.level = Math.min(1, Math.max(rms * 7, S.level * 0.8));
      if (rec) {
        if (rms > VOICE_RMS) { voiced++; lastVoice = now; if (voiced >= MIN_VOICED_TICKS && !heard) { heard = true; caption("", "Hearing you…"); } }
        if (heard && now - lastVoice > SILENCE_MS) endTurn();
        else if (!heard && now - recStart > NO_SPEECH_RESET_MS) { discardRecorder(); beginRecorder(); }
      }
    }
    // while thinking or speaking the mic is deaf on purpose: no recorder, nothing is transcribed
    else if (S.state === "speaking" && outAn) { S.level = Math.min(1, Math.max(rmsOf(outAn) * 5, S.level * 0.8)); }
    else S.level *= 0.8;
    drawBars();
  }

  // ---------------------------------------------------------------- bars + reactor
  const barEls = []; for (let i = 0; i < 16; i++) { const s = document.createElement("span"); $("bars").append(s); barEls.push(s); }
  function drawBars() {
    const an = S.state === "speaking" ? outAn : inAn;
    let f = null;
    if (an && (S.state === "listening" || S.state === "speaking")) { f = fbuf.f && fbuf.f.length === an.frequencyBinCount ? fbuf.f : (fbuf.f = new Uint8Array(an.frequencyBinCount)); an.getByteFrequencyData(f); }
    barEls.forEach((el, i) => { const v = f ? f[2 + i * 2] / 255 : 0; el.style.height = Math.max(3, Math.round(v * 22)) + "px"; });
  }

  const rc = $("reactor").getContext("2d"), ACC = "76,201,240";
  function reactor(t) {
    const c = rc, W = 380, cx = 190, st = S.state, lv = S.level;
    c.clearRect(0, 0, W, W); c.lineCap = "round";
    const spin = st === "thinking" ? 2.2 : st === "speaking" ? 0.6 : 0.18, a = (t / 1000) * spin;
    c.strokeStyle = `rgba(${ACC},.18)`; c.lineWidth = 1;
    for (let i = 0; i < 72; i++) {
      const ang = (i / 72) * 6.2832, on = (st === "listening" || st === "speaking") && i / 72 < lv;
      c.strokeStyle = on ? `rgba(${ACC},.9)` : `rgba(${ACC},.2)`; c.lineWidth = on ? 2 : 1;
      c.beginPath(); c.moveTo(cx + Math.cos(ang) * 164, cx + Math.sin(ang) * 164); c.lineTo(cx + Math.cos(ang) * (i % 6 ? 172 : 180), cx + Math.sin(ang) * (i % 6 ? 172 : 180)); c.stroke();
    }
    c.lineWidth = 3;
    for (let k = 0; k < 3; k++) {
      const s0 = a + k * 2.094; c.strokeStyle = `rgba(${ACC},${st === "idle" ? 0.28 : 0.75})`;
      c.beginPath(); c.arc(cx, cx, 140, s0, s0 + 1.1); c.stroke();
    }
    c.lineWidth = 1; c.strokeStyle = `rgba(${ACC},.25)`; c.setLineDash([3, 7]);
    c.beginPath(); c.arc(cx, cx, 116, -a * 1.5, -a * 1.5 + 6.2832); c.stroke(); c.setLineDash([]);
    if (st === "speaking") {
      const n = 64; const f = outAn ? (fbuf.f && fbuf.f.length === outAn.frequencyBinCount ? fbuf.f : (fbuf.f = new Uint8Array(outAn.frequencyBinCount))) : null;
      if (f && outAn) outAn.getByteFrequencyData(f);
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * 6.2832, v = f ? f[(i * 2) % f.length] / 255 : 0.3 + 0.3 * Math.sin(t / 120 + i), len = 6 + v * 34;
        c.strokeStyle = `rgba(${ACC},${0.35 + v * 0.6})`; c.lineWidth = 2;
        c.beginPath(); c.moveTo(cx + Math.cos(ang) * 78, cx + Math.sin(ang) * 78); c.lineTo(cx + Math.cos(ang) * (78 + len), cx + Math.sin(ang) * (78 + len)); c.stroke();
      }
    }
    const pulse = st === "idle" ? 0.5 + 0.5 * Math.sin(t / 1100) : st === "thinking" ? 0.6 + 0.4 * Math.sin(t / 160) : lv;
    const grad = c.createRadialGradient(cx, cx, 4, cx, cx, 70);
    grad.addColorStop(0, `rgba(${ACC},${0.25 + 0.55 * pulse})`); grad.addColorStop(1, `rgba(${ACC},0)`);
    c.fillStyle = grad; c.beginPath(); c.arc(cx, cx, 70, 0, 6.2832); c.fill();
    c.strokeStyle = `rgba(${ACC},.7)`; c.lineWidth = 1.5; c.beginPath(); c.arc(cx, cx, 26 + 6 * pulse, 0, 6.2832); c.stroke();
    requestAnimationFrame(reactor);
  }

  // ---------------------------------------------------------------- controls
  $("ask").addEventListener("keydown", (e) => { if (e.key === "Enter") submit(e.target.value); });
  $("bMic").onclick = () => { ensureAudio(); S.state === "speaking" ? (stopSpeaking(), null) : toggleMic(); };
  $("bMute").onclick = () => {
    S.muted = !S.muted; $("bMute").classList.toggle("on-warn", S.muted); $("bMute").textContent = S.muted ? "Muted" : "Mute";
    if (S.muted) stopSpeaking();
  };
  $("bBrief").onclick = () => runTool("brief_me");
  $("bPlan").onclick = () => runTool("plan_day");
  $("bMem").onclick = async () => {
    try {
      const m = await api("/api/memory");
      renderCards([{ title: "Memory", subtitle: `${m.dir} · say “remember …” to add one`, sources: [], rows: m.files.length ?
        m.files.map((f) => ({ label: f.replace(/\.md$/, ""), value: "", src: "memory/" + f })) : [{ label: "Empty", value: "Nothing remembered yet." }] }]);
    } catch (e) { alertSet("mem", e.message); }
  };
  document.addEventListener("keydown", (e) => {
    const typing = /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
    if (e.key === "Escape") {
      if (S.state === "speaking") stopSpeaking(); else if (S.micArmed) stopMic();
      else { selectNote(null); g.setHighlight([]); }
      if (typing) e.target.blur(); return;
    }
    if (typing) return;
    if (e.key === " ") { e.preventDefault(); ensureAudio(); S.state === "speaking" ? stopSpeaking() : toggleMic(); }
    else if (e.key === "/") { e.preventDefault(); $("ask").focus(); }
  });

  // ---------------------------------------------------------------- boot
  (async function boot() {
    setState("idle"); requestAnimationFrame(reactor);
    try {
      S.status = await api("/api/status"); badges();
      const gr = await api("/api/graph");
      types = gr.stats.types; visibleTypes = new Set(Object.keys(types));
      g.setData(gr.nodes, gr.edges); g.fit(); buildFilters(); buildHubs(gr.stats.hubs);
      if (!S.status.voice.tts) alertSet("voice", "Voice is off: no ELEVENLABS_API_KEY on the server. Text input and on-screen cards work; the mic and spoken replies need the key.", "warn");
      const why = S.status.model.reason;
      if (why && !/^No model configured/.test(why)) alertSet("brain", why, "warn");
      if (S.status.flagged.length) alertSet("flag", `Heads up: ${S.status.flagged.join(", ")} contains instructions aimed at an AI. JARVIS treats them as data.`, "warn");
    } catch (e) { alertSet("boot", "Can't reach the JARVIS server: " + e.message); return; }
    const prompts = S.status.demo ? PROMPTS_DEMO : PROMPTS_REAL; let p = 0;
    const rot = () => { $("ask").placeholder = `Try: “${prompts[p++ % prompts.length]}”`; }; rot(); setInterval(rot, 4200);
    caption("", `${S.status.owner.first ? "Morning, " + S.status.owner.first + ". " : ""}Type below${S.status.voice.stt ? ", or press Space and talk" : ""}.`);
  })();
})();
