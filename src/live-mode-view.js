// Live Mode: the whole window for one spoken conversation with AgentDeck. On the left the circular wave of the two
// voices, the state, the clock, mute and End, and the last lines said; on the right a fixed strip the app fills (all
// sessions with their states, what the assistant is doing) and the stage of cards the assistant picks
// (live-mode-stage.js). The conversation itself lives in main (src/live-mode/): this view only draws what
// `livemode:event` tells it and what state() holds, so a reloaded page (a language change) picks the conversation up
// where it is. With no answer from main it says "not connected" and nothing else happens.
// Two more things live here: the compact form the view steps aside into when something is shown in the window's
// normal interface (setCompact), and the page's half of the bridge over which Live Mode's tools drive that interface
// by name (COMMANDS, at the end; live-mode/ui-bridge.js is main's half).
// Classic script loaded after renderer.js and live-mode-stage.js; kept in a function scope, as the page's scripts
// share one global scope. Uses $, esc, icon, ICONS, t from common.js and getWorkspaceKey from workspace-ui.js.
(() => {
Object.assign(ICONS, {
  wave: '<path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4"/>',
  micOff: '<path d="M9 9v2a3 3 0 0 0 5 2.2M15 9.3V6a3 3 0 0 0-5.6-1.5"/><path d="M5 11a7 7 0 0 0 11.6 5.3M19 11a7 7 0 0 1-.5 2.6"/><path d="M12 18v3"/><path d="m3 3 18 18"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  lmSmall: '<rect x="3" y="4" width="18" height="16" rx="2"/><rect x="12" y="12" width="6.5" height="5" rx="1" fill="currentColor" stroke="none"/>'
});
const api = window.liveMode || null;
const { el, glyph, sessionRow, createStage } = window.liveModeStage;
const view = $("liveModeView"), entry = $("liveModeBtn");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const LINES_KEPT = 40, LINES_SHOWN = 8, ACTIVITY_KEPT = 40;
const SPEAKING_LEVEL = 0.05, SPEAKING_HOLD_MS = 600;
const START_WAIT_MS = 20_000; // no answer and no event from main for this long: not connected
// What the state under the wave says, and the mark in the wave's middle.
const MARKS = { connecting: "refresh", reconnecting: "refresh", listening: "mic", speaking: "speaker", working: "bolt", standby: "moon", muted: "micOff", error: "alert", unavailable: "alert", off: "mic" };

const fresh = () => ({ state: "off", muted: false, error: "", startedAt: 0, seconds: 0, reconnecting: false, lines: [], activity: [], sessions: [], speakUntil: 0, heard: false });
const lm = { open: false, compact: false, built: false, seq: 0, shown: "", ...fresh() };
let stage = null, clockTimer = 0;

entry.innerHTML = icon("wave");

// ---------- the wave ----------
// Two rings of fine bars around one centre: the assistant's voice inside, the user's outside, each in its own
// colour. A ring follows its voice (the bands when main sends them, otherwise the level alone), quick to rise and
// slow to fall; a silent ring rests as a circle of dots that breathes. Drawn from animation frames, not from the ~30
// level events a second; the canvas is sized by a ResizeObserver, so a frame does no layout work. The loop runs only
// while the view is on screen. With reduced motion the rings still follow the voices, without the idle decoration.
const wave = (() => {
  const ring = (n, phase) => ({ n, phase, disp: new Float32Array(n), bands: null, level: 0, target: 0, color: "#888" });
  const user = ring(96, 0), voice = ring(72, 2.1);
  let cv = null, ctx = null, w = 0, h = 0, dpr = 1, raf = 0, last = 0, clock = 0, levelAt = 0;
  let mode = "still"; // live | working | connecting | standby | muted | still

  // Peak 0..1, shaped so normal speech fills the bars without clipping (as the dictation panel's wave does).
  const shape = l => Math.min(1, Math.pow(Math.max(0, (Number(l) || 0) - 0.003) * 3.2, 0.7));
  const usable = b => (Array.isArray(b) && b.length > 1 ? b : null);

  function attach(canvas) {
    cv = canvas; ctx = cv.getContext("2d");
    new ResizeObserver(entries => {
      const r = entries[0].contentRect;
      w = r.width; h = r.height; dpr = window.devicePixelRatio || 1;
      cv.width = Math.max(1, Math.round(w * dpr)); cv.height = Math.max(1, Math.round(h * dpr));
      draw();
    }).observe(cv);
    // The rings take their colours from the theme, read when it changes rather than on every frame.
    new MutationObserver(colours).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    colours();
  }
  function colours() {
    if (!cv) return;
    user.color = getComputedStyle(cv.parentElement.querySelector(".lm-probe.user")).color;
    voice.color = getComputedStyle(cv.parentElement.querySelector(".lm-probe.assistant")).color;
    draw();
  }

  // How far bar i of a ring reaches, 0..1. The bars mirror left and right of the top, so the wave is symmetrical.
  function goal(r, i, silent) {
    const m = i <= r.n / 2 ? i : r.n - i, u = m / (r.n / 2);
    let v = 0;
    if (!silent && r.level > 0.004) {
      if (r.bands) {
        const at = u * (r.bands.length - 1), a = Math.floor(at), b = Math.min(r.bands.length - 1, a + 1);
        const band = (Number(r.bands[a]) || 0) + ((Number(r.bands[b]) || 0) - (Number(r.bands[a]) || 0)) * (at - a);
        v = Math.pow(Math.min(1, Math.max(0, band)), 0.8) * (0.3 + 0.7 * Math.min(1, r.level * 2.5));
      } else {
        v = r.level * (0.62 + 0.38 * Math.sin(u * 9.4 + clock / 190 + r.phase) * Math.sin(u * 4.3 - clock / 310));
      }
    }
    // Reduced motion keeps the bars that follow a voice (they say who is talking) but drops the decoration: no
    // breathing at rest and no light going round.
    const quiet = mode === "live" || mode === "working" ? 0.055 : mode === "still" ? 0 : 0.03;
    v = Math.max(v, reduced.matches ? quiet * 0.6 : quiet * (0.5 + 0.5 * Math.sin(clock / 1100 + u * 5 + r.phase)));
    // Working (the assistant's ring) and connecting (both): a light going round.
    if (!reduced.matches && ((mode === "working" && r === voice) || mode === "connecting")) {
      const turn = ((clock / 1500) * Math.PI * 2 + r.phase) % (Math.PI * 2);
      let d = Math.abs((i / r.n) * Math.PI * 2 - turn);
      if (d > Math.PI) d = Math.PI * 2 - d;
      v += 0.3 * Math.exp(-((d / 0.6) ** 2));
    }
    return Math.min(1, v);
  }
  function step(r, dt, silent) {
    const rate = r.target > r.level ? 50 : 200; // quick attack, slow release: calm rather than twitchy
    r.level += (r.target - r.level) * (1 - Math.exp(-dt / rate));
    const k = 1 - Math.exp(-dt / 70);
    for (let i = 0; i < r.n; i++) r.disp[i] += (goal(r, i, silent) - r.disp[i]) * k;
  }
  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(64, now - (last || now));
    last = now; clock += dt;
    // No level for a while (a slow IPC, a page that went away): settle rather than freeze mid-bar.
    if (now - levelAt > 250) user.target = voice.target = 0;
    step(user, dt, mode === "muted" || mode === "still" || mode === "connecting");
    step(voice, dt, mode === "still" || mode === "connecting");
    draw();
  }

  function drawRing(r, base, reach, width, dim) {
    ctx.strokeStyle = r.color;
    ctx.lineWidth = 1;
    ctx.globalAlpha = dim ? 0.1 : 0.18;
    ctx.beginPath(); ctx.arc(0, 0, base - width * 1.6, 0, Math.PI * 2); ctx.stroke();
    ctx.lineWidth = width;
    ctx.globalAlpha = dim ? 0.28 : 0.5 + 0.5 * Math.min(1, r.level * 2.2);
    ctx.beginPath();
    for (let i = 0; i < r.n; i++) {
      const a = -Math.PI / 2 + (i / r.n) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
      const to = base + 0.01 + r.disp[i] * reach;
      ctx.moveTo(c * base, s * base); ctx.lineTo(c * to, s * to);
    }
    ctx.stroke();
  }
  function draw() {
    if (!ctx || !w || !h) return;
    const size = Math.min(w, h);
    ctx.setTransform(dpr, 0, 0, dpr, (w / 2) * dpr, (h / 2) * dpr);
    ctx.clearRect(-w / 2, -h / 2, w, h);
    ctx.lineCap = "round";
    const dim = mode === "still" || mode === "standby";
    // The middle: the assistant's colour, fuller while it speaks; the user's voice as a thin halo around it.
    ctx.fillStyle = voice.color;
    ctx.globalAlpha = (dim ? 0.05 : 0.09) + 0.2 * voice.level;
    ctx.beginPath(); ctx.arc(0, 0, size * (0.17 + 0.02 * voice.level), 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = user.color; ctx.lineWidth = Math.max(1, size * 0.004);
    ctx.globalAlpha = 0.5 * user.level;
    ctx.beginPath(); ctx.arc(0, 0, size * 0.205, 0, Math.PI * 2); ctx.stroke();
    drawRing(voice, size * 0.255, size * 0.085, Math.max(1.5, size * 0.0075), dim);
    drawRing(user, size * 0.375, size * 0.105, Math.max(1.5, size * 0.0075), dim || mode === "muted");
    ctx.globalAlpha = 1;
  }
  // The rings as they rest in this state, drawn once (the view is hidden, or nothing is live).
  function still() {
    for (const r of [user, voice]) { r.level = r.target = 0; r.disp.fill(mode === "still" ? 0 : 0.04); }
    draw();
  }
  function run(on) {
    if (on && !document.hidden) { if (!raf) { last = 0; raf = requestAnimationFrame(frame); } }
    else { cancelAnimationFrame(raf); raf = 0; if (on) still(); }
  }

  return {
    attach, run, colours,
    setMode(next) { mode = next; if (!raf) still(); },
    setLevels(ev) {
      levelAt = performance.now();
      user.target = shape(ev.mic); voice.target = shape(ev.out);
      user.bands = usable(ev.micBands); voice.bands = usable(ev.outBands);
    },
    get running() { return Boolean(raf); }
  };
})();

// ---------- the view's frame ----------
// Built once, from the app's own strings; everything said or written by a session or the model is put in later
// through textContent (the lines, the strip) or by the stage.
function build() {
  if (lm.built) return;
  lm.built = true;
  const s = key => esc(t(key));
  view.innerHTML = `<div class="lm-talk">
    <header class="lm-top"><span class="lm-brand">${icon("wave")}<b>${s("liveMode.title")}</b></span><span class="grow"></span>
      <span class="lm-clock" id="lmClock" title="${s("liveMode.clock")}" hidden></span>
      <button id="lmCompact" class="icon-btn" type="button" title="${s("liveMode.compact")}" aria-label="${s("liveMode.compact")}">${icon("lmSmall")}</button></header>
    <div class="lm-orb"><canvas id="lmWave" aria-hidden="true"></canvas><span class="lm-orb-mark" id="lmMark" aria-hidden="true"></span>
      <i class="lm-probe user"></i><i class="lm-probe assistant"></i></div>
    <div class="lm-status" role="status" aria-live="polite"><div class="lm-state" id="lmState"></div><div class="lm-hint" id="lmHint"></div></div>
    <div class="lm-legend" aria-hidden="true"><span class="lm-key user">${s("liveMode.who.user")}</span><span class="lm-key assistant">${s("liveMode.who.assistant")}</span></div>
    <div class="lm-controls">
      <button id="lmMute" class="lm-round" type="button" aria-pressed="false"></button>
      <button id="lmExpand" class="lm-round lm-expand" type="button" title="${s("liveMode.expand")}" aria-label="${s("liveMode.expand")}">${icon("maximize")}</button>
      <button id="lmRetry" class="btn" type="button" hidden>${icon("refresh")}${s("liveMode.retry")}</button>
      <button id="lmEnd" class="btn danger-solid lm-end" type="button" title="${s("liveMode.endTitle")}">${icon("power")}${s("liveMode.end")}<kbd>Esc</kbd></button>
    </div>
    <section class="lm-transcript" aria-label="${s("liveMode.transcript")}">
      <div class="lm-lines" id="lmLines"></div>
      <form class="lm-type" id="lmType"><input id="lmText" class="input" type="text" maxlength="2000" autocomplete="off" spellcheck="false" placeholder="${s("liveMode.type.placeholder")}" aria-label="${s("liveMode.type.placeholder")}">
        <button class="icon-btn" type="submit" title="${s("liveMode.type.send")}" aria-label="${s("liveMode.type.send")}">${icon("right")}</button></form>
      <p class="lm-type-error" id="lmTypeError" role="alert" hidden></p>
    </section>
  </div>
  <aside class="lm-strip">
    <section class="lm-sec lm-sessions"><div class="side-sec-head"><h2>${s("liveMode.sessions")}</h2><span class="count" id="lmSessCount">0</span></div><div class="lm-list" id="lmSessions"></div></section>
    <section class="lm-sec lm-activity"><div class="side-sec-head"><h2>${s("liveMode.activity")}</h2></div><div class="lm-list" id="lmActivity" aria-live="polite"></div></section>
  </aside>
  <section class="lm-stage" aria-label="${s("liveMode.stage")}">
    <div class="side-sec-head"><h2>${s("liveMode.stage")}</h2></div>
    <div class="lm-cards" id="lmCards"></div>
    <div class="lm-stage-empty" id="lmStageEmpty"><span class="empty-ico">${icon("layers")}</span><h3>${s("liveMode.stage.empty")}</h3><p>${s("liveMode.stage.emptyBody")}</p></div>
  </section>`;
  wave.attach($("lmWave"));
  stage = createStage($("lmCards"), { onAction: send, onChange: n => { $("lmStageEmpty").hidden = n > 0; } });
  $("lmMute").addEventListener("click", toggleMute);
  $("lmEnd").addEventListener("click", () => openLiveMode(false));
  $("lmRetry").addEventListener("click", start);
  $("lmCompact").addEventListener("click", () => setCompact(true));
  $("lmExpand").addEventListener("click", () => setCompact(false));
  // The compact panel itself (not its buttons) brings the whole view back.
  view.addEventListener("click", e => { if (lm.compact && !e.target.closest("button, input")) setCompact(false); });
  // The typed text stays in the field until the engine took it: a refusal keeps the draft and says why; once taken,
  // only what was sent goes - whatever was typed after it meanwhile stays.
  $("lmType").addEventListener("submit", async e => {
    e.preventDefault();
    const field = $("lmText"), sent = field.value, value = sent.trim();
    if (!value || lm.sending) return;
    lm.sending = true;
    showTypeError("");
    let r = null;
    try { r = await ask("text", value); } finally { lm.sending = false; }
    if (r?.ok === true) {
      const now = field.value;
      if (now.startsWith(sent)) field.value = now.slice(sent.length).trimStart();
      else if (now.trim() === value) field.value = "";
    } else showTypeError(errorText(typeof r?.error === "string" ? r.error : "") || t("liveMode.type.failed"));
  });
  $("lmText").addEventListener("input", () => showTypeError(""));
  $("lmSessions").addEventListener("click", e => {
    const row = e.target.closest("[data-key]");
    if (row) send({ viewId: "sessions", action: "focus", value: row.dataset.key });
  });
}

// ---------- main ----------
// Every call answers or resolves to null: a main with no Live Mode yet (or a page with no bridge) is "not connected",
// never an exception.
async function ask(name, ...args) {
  if (!api || typeof api[name] !== "function") return null;
  try { return (await api[name](...args)) ?? null; }
  catch { return null; }
}
// A click on the stage or the strip: main's answer ({ ok, handled, error }) goes back to the stage, which waits for it
// before it shows an option chosen or a confirmation answered (live-mode-stage.js request()).
const send = payload => ask("action", payload);
// Why the typed text was not sent, under the field; nothing when "".
function showTypeError(message) {
  const box = $("lmTypeError");
  if (!box) return;
  box.textContent = message;
  box.hidden = !message;
}

// ---------- opening, starting, ending ----------
// Open starts the conversation (resume: it already runs in main, the page only joins it); closing ends it - End,
// Esc and the key all mean that, and nothing is asked.
function openLiveMode(open = !lm.open, { resume = false } = {}) {
  if (open === lm.open) return;
  if (open && document.body.classList.contains("usage-open")) $("usage").click(); // one full-window view at a time
  lm.open = open;
  document.body.classList.toggle("live-mode-open", open);
  view.hidden = !open;
  entry.classList.toggle("on", open);
  entry.setAttribute("aria-pressed", String(open));
  if (open) {
    build();
    renderAll();
    wave.run(true);
    clockTimer = setInterval(tick, 1000);
    view.focus({ preventScroll: true });
    if (!resume) start();
  } else {
    lm.seq++;
    lm.compact = false;
    document.body.classList.remove("live-mode-compact");
    view.classList.remove("compact");
    wave.run(false);
    clearInterval(clockTimer);
    ask("stop");
    Object.assign(lm, fresh());
    stage.clear();
    if (typeof hideTip === "function") hideTip();
  }
}
// ---------- the compact form ----------
// Live Mode covers the whole window, so whatever the assistant shows in the normal interface (a terminal, the Git
// panel, Usage) would come up unseen behind it. The view then steps aside: a small floating panel - the wave, the
// state, mute and End - over the interface, which works as always meanwhile (its keys too: Esc and M are the
// window's again). The conversation goes on untouched. Back to the whole view: a click on the panel, its button,
// Live Mode's own key or button (which end the conversation only from the whole view), Ctrl+Shift+M, or by voice.
// A question that needs the user's eyes (a confirm card) and an error bring it back by themselves.
function setCompact(on) {
  on = Boolean(on) && lm.open;
  if (on === lm.compact) return on;
  lm.compact = on;
  document.body.classList.toggle("live-mode-compact", on);
  view.classList.toggle("compact", on);
  if (typeof hideTip === "function") hideTip();
  if (on) {
    // The keyboard goes where it would be without Live Mode: the focused pane's terminal, when one is shown.
    if (view.contains(document.activeElement)) document.activeElement.blur();
    requestAnimationFrame(() => { if (lm.compact && document.activeElement === document.body) termViews.get(getShownTab()?.focus)?.term.focus(); });
  } else view.focus({ preventScroll: true });
  renderState(true);
  return on;
}

async function start() {
  const seq = ++lm.seq;
  Object.assign(lm, fresh(), { state: api ? "connecting" : "unavailable" });
  stage.clear();
  renderAll();
  if (!api) return;
  const guard = setTimeout(() => { if (seq === lm.seq && lm.open && !lm.heard) setState({ state: "unavailable" }); }, START_WAIT_MS);
  let answer = null, failed = false;
  try { answer = await api.start(); } catch { failed = true; }
  if (seq !== lm.seq || !lm.open) return clearTimeout(guard);
  if (failed || !answer) { clearTimeout(guard); return setState({ state: "unavailable" }); }
  lm.heard = true;
  clearTimeout(guard);
  if (answer.ok === false) return setState({ state: "error", error: answer.error || "" });
  // Whatever happened before this page listened is in the snapshot.
  const snap = await ask("state");
  if (seq === lm.seq && lm.open && snap) restore(snap);
}

// The snapshot of state(): { state: { state, muted, error, startedAt, seconds } (or those fields at the top),
// transcript: [{ who, id, text, final }], activity: [...], sessions: [...], views: [...] }.
const stateOf = snap => (snap && typeof snap.state === "object" && snap.state ? snap.state : snap) || {};
function restore(snap) {
  lm.lines = []; lm.activity = [];
  for (const line of Array.isArray(snap.transcript) ? snap.transcript : []) onTranscript({ ...line, delta: line.text ?? line.delta, quiet: true });
  for (const a of Array.isArray(snap.activity) ? snap.activity : []) onActivity(a, true);
  lm.sessions = Array.isArray(snap.sessions) ? snap.sessions : (snap.sessions?.items || []);
  stage.reset(snap.views);
  setState(stateOf(snap));
  renderAll();
}

// ---------- state ----------
const KNOWN_STATES = ["off", "connecting", "live", "standby", "error", "unavailable"];
function setState(s) {
  if (KNOWN_STATES.includes(s.state)) lm.state = s.state;
  if ("muted" in s) lm.muted = Boolean(s.muted);
  // "off" may carry why the application ended it (engine.js endNote: the computer went to sleep, a forgotten standby).
  lm.error = lm.state === "error" ? String(s.error || lm.error || "") : lm.state === "off" ? String(s.error || "") : "";
  if (Number(s.startedAt) > 0) lm.startedAt = Number(s.startedAt);
  if (Number.isFinite(Number(s.seconds))) lm.seconds = Number(s.seconds);
  if ("reconnecting" in s || "state" in s) lm.reconnecting = s.reconnecting === true;
  if (lm.state !== "live" && lm.state !== "standby") lm.startedAt = 0;
  renderState();
}
const speaking = () => performance.now() < lm.speakUntil;
function shownState() {
  if (lm.state !== "live" && lm.state !== "standby") return lm.state;
  if (lm.reconnecting) return "reconnecting";
  if (speaking()) return "speaking";
  if (lm.muted) return "muted";
  if (lm.state === "standby") return "standby";
  return lm.activity.some(a => a.status === "running") ? "working" : "listening";
}
// Main sends the sentence itself, in the user's language (engine.js: `error`, with the code beside it in
// `errorCode`): shown as it came. Only a bare code ("noKey", "mic", ...) is looked up as a string of its own.
function errorText(error) {
  if (!error) return "";
  if (!/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error)) return String(error).slice(0, 300);
  const key = `liveMode.error.${error}`, known = t(key);
  return known !== key ? known : String(error).slice(0, 300);
}
function renderState(force = false) {
  if (!lm.built) return;
  const shown = shownState(), text = shown === "error" || shown === "off" ? errorText(lm.error) : "";
  // What went wrong is said in the whole view, not in a panel with no room for it.
  if (lm.compact && (shown === "error" || shown === "unavailable")) return void setCompact(false);
  const key = `${shown}|${text}|${lm.muted}`;
  if (!force && key === lm.shown) return;
  lm.shown = key;
  view.dataset.state = shown;
  $("lmState").textContent = t(`liveMode.state.${shown}`);
  $("lmHint").textContent = text || t(`liveMode.hint.${shown}`);
  $("lmMark").replaceChildren(glyph(MARKS[shown]));
  const talking = lm.state === "live" || lm.state === "standby";
  const mute = $("lmMute");
  mute.replaceChildren(glyph(lm.muted ? "micOff" : "mic"));
  mute.disabled = !talking;
  mute.classList.toggle("on", lm.muted);
  mute.setAttribute("aria-pressed", String(lm.muted));
  mute.title = t(lm.muted ? "liveMode.unmute" : "liveMode.mute");
  mute.setAttribute("aria-label", mute.title);
  delete mute.dataset.tip;
  $("lmRetry").hidden = shown !== "error" && shown !== "unavailable";
  $("lmText").disabled = !talking;
  wave.setMode({ listening: "live", speaking: "live", working: "working", connecting: "connecting", reconnecting: "connecting", standby: "standby", muted: "muted" }[shown] || "still");
  tick();
}
const clockText = s => {
  s = Math.max(0, Math.floor(s));
  const m = Math.floor(s / 60) % 60, h = Math.floor(s / 3600), ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};
function tick() {
  if (!lm.built) return;
  const clock = $("lmClock"), on = lm.state === "live" || lm.state === "standby";
  clock.hidden = !on;
  if (on) {
    const text = clockText(lm.startedAt ? (Date.now() - lm.startedAt) / 1000 : lm.seconds);
    if (clock.textContent !== text) clock.textContent = text;
  }
  renderState(); // the assistant stopped speaking while no level came
}
async function toggleMute() {
  if (lm.state !== "live" && lm.state !== "standby") return;
  const on = !lm.muted;
  lm.muted = on;
  renderState();
  await ask("mute", on);
}

// ---------- the last lines said ----------
function onTranscript(ev) {
  const who = ev.who === "user" ? "user" : "assistant";
  const delta = typeof ev.delta === "string" ? ev.delta : "";
  let line = ev.id != null && ev.id !== "" ? lm.lines.find(l => l.id === ev.id && l.who === who) : lm.lines.findLast(l => l.who === who && !l.final);
  if (!line) {
    if (!delta) return;
    line = { id: ev.id ?? "", who, text: "", final: false, el: null };
    lm.lines.push(line);
    if (lm.lines.length > LINES_KEPT) lm.lines.shift().el?.remove();
  }
  // A final event may carry the whole sentence instead of its last piece.
  line.text = ev.final && typeof ev.text === "string" ? ev.text : line.text + delta;
  line.final = Boolean(ev.final);
  if (!ev.quiet) renderLine(line);
}
function renderLine(line) {
  const box = $("lmLines");
  if (!line.el) {
    line.el = el("div", `lm-line ${line.who}`);
    line.el.append(el("span", "lm-who", t(`liveMode.who.${line.who}`)), el("span", "lm-text"));
    box.append(line.el);
    while (box.children.length > LINES_SHOWN) box.firstChild.remove();
  }
  line.el.lastChild.textContent = line.text;
  line.el.classList.toggle("open", !line.final);
}
function renderLines() {
  const box = $("lmLines");
  box.replaceChildren();
  for (const line of lm.lines) line.el = null;
  for (const line of lm.lines.slice(-LINES_SHOWN)) renderLine(line);
  if (!lm.lines.length) box.append(el("p", "lm-none", t("liveMode.transcript.empty")));
}

// ---------- the strip: sessions and activity ----------
const RANK = { waiting: 0, busy: 2, idle: 3 };
function renderSessions() {
  const items = lm.sessions.filter(s => s && typeof s === "object" && typeof s.key === "string")
    .map(s => ({ key: s.key.slice(0, 120), title: String(s.title || ""), project: String(s.project || ""), computer: "", detail: "",
      status: s.status === "busy" || s.status === "waiting" ? s.status : "idle", waitingFor: String(s.waitingFor || ""), unheard: s.unheard === true }))
    .sort((a, b) => (a.unheard && a.status !== "waiting" ? 1 : RANK[a.status]) - (b.unheard && b.status !== "waiting" ? 1 : RANK[b.status]));
  $("lmSessCount").textContent = I18N.formatNumber(items.length);
  const box = $("lmSessions");
  box.replaceChildren(...items.map(s => sessionRow(s, { tag: "button" })));
  if (!items.length) box.append(el("p", "lm-none", t("liveMode.sessions.empty")));
}
const ACTIVITY = { running: "running", done: "done", failed: "failed", "needs-confirm": "needsConfirm" };
function onActivity(ev, quiet = false) {
  if (!ev || ev.id == null || !Object.hasOwn(ACTIVITY, ev.status)) return;
  const item = { id: ev.id, at: Number(ev.at) || Date.now(), kind: ["tool", "session", "notice"].includes(ev.kind) ? ev.kind : "tool", status: ev.status,
    title: String(ev.title || "").slice(0, 160), detail: String(ev.detail || "").slice(0, 240) };
  const i = lm.activity.findIndex(a => a.id === ev.id);
  if (i >= 0) lm.activity[i] = { ...item, at: lm.activity[i].at };
  else { lm.activity.unshift(item); lm.activity.length = Math.min(lm.activity.length, ACTIVITY_KEPT); }
  if (!quiet) { renderActivity(); renderState(); }
}
function renderActivity() {
  const box = $("lmActivity");
  box.replaceChildren(...lm.activity.map(a => {
    const row = el("div", `lm-act ${a.status} ${a.kind}`);
    row.append(a.status === "running" ? el("span", "spinner") : glyph({ done: "check", failed: "x", "needs-confirm": "alert" }[a.status]));
    const body = el("span", "lm-act-body");
    body.append(el("span", "lm-act-title", a.title), el("span", "lm-act-sub", [t(`liveMode.activity.${ACTIVITY[a.status]}`), a.detail].filter(Boolean).join(" · ")));
    row.append(body, el("time", "lm-act-at", I18N.formatTime(a.at)));
    return row;
  }));
  if (!lm.activity.length) box.append(el("p", "lm-none", t("liveMode.activity.empty")));
}
function renderAll() {
  renderState(true);
  renderLines();
  renderSessions();
  renderActivity();
  $("lmStageEmpty").hidden = stage.size > 0;
}

// ---------- events from main ----------
function onEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  // A conversation started elsewhere (or one this page reloaded under) brings the view up.
  if (!lm.open) {
    if (ev.type !== "state" || !["connecting", "live", "standby"].includes(ev.state)) return;
    openLiveMode(true, { resume: true });
    ask("state").then(snap => { if (lm.open && snap) restore(snap); });
  }
  const before = lm.heard;
  lm.heard = true;
  if (ev.type === "levels") {
    wave.setLevels(ev);
    if (Number(ev.out) > SPEAKING_LEVEL) lm.speakUntil = performance.now() + SPEAKING_HOLD_MS;
    renderState();
  } else if (ev.type === "state") {
    // Ended from main's side (said aloud, the time limit): with a reason it stays to say so, without one the view goes.
    if (ev.state === "off" && before) return ev.error ? setState({ state: "error", error: ev.error }) : openLiveMode(false);
    setState(ev);
  } else if (ev.type === "transcript") onTranscript(ev);
  else if (ev.type === "activity") onActivity(ev);
  else if (ev.type === "sessions") { lm.sessions = Array.isArray(ev.items) ? ev.items : []; renderSessions(); }
  else if (ev.type === "view") {
    stage.apply(ev);
    // A question the application waits on is asked where it can be seen.
    if (lm.compact && ev.op !== "dismiss" && ev.view?.view === "confirm" && (ev.view.data?.state ?? "pending") === "pending") setCompact(false);
  }
}
if (api && typeof api.onEvent === "function") api.onEvent(ev => { try { onEvent(ev); } catch (e) { console.error(e); } });

// ---------- keys and the entry ----------
// From the compact form the entry (and so Ctrl+Shift+L) brings the whole view back; it ends only from there.
entry.addEventListener("click", () => (lm.open && lm.compact ? setCompact(false) : openLiveMode()));
const overlaid = () => !$("keysPanel").hidden || !$("palette").hidden || Boolean(document.querySelector("dialog[open]"));
// While Live Mode is open the window's other keys rest (they would act on what is hidden behind it): Esc ends, M
// mutes, 1-6 answer the open question, and only the keys popup, Settings, History and Live Mode's own key go through.
window.addEventListener("keydown", e => {
  if (!lm.open || overlaid()) return;
  // Ctrl+Shift+M: the whole view or the compact form, from either.
  if (e.ctrlKey && e.shiftKey && !e.altKey && e.code === "KeyM") { e.preventDefault(); e.stopImmediatePropagation(); setCompact(!lm.compact); return; }
  // The compact form leaves the window to the interface under it, keys and all.
  if (lm.compact) return;
  const typing = e.target.matches?.("input, textarea, select");
  if (e.key === "Escape") {
    e.preventDefault(); e.stopImmediatePropagation();
    if (typing) { e.target.value = ""; view.focus({ preventScroll: true }); } else openLiveMode(false);
    return;
  }
  const key = getWorkspaceKey(e);
  if (key) {
    const [cmd, args] = key;
    // Live Mode's own key ends it from the typing field too (the window's keys do not act in a field).
    if (cmd === "window" && args.button === "liveModeBtn" && typing) { e.preventDefault(); e.stopImmediatePropagation(); return openLiveMode(false); }
    if (cmd === "keys" || (cmd === "window" && args.button !== "usage")) return;
    e.preventDefault(); e.stopImmediatePropagation();
    return;
  }
  if (e.ctrlKey && !e.altKey && !e.shiftKey && e.code === "KeyK") { e.preventDefault(); e.stopImmediatePropagation(); return; }
  if (typing) return;
  if (e.key === "F5" || e.key === "/") { e.preventDefault(); e.stopImmediatePropagation(); return; }
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.code === "KeyM") { e.preventDefault(); toggleMute(); return; }
  const digit = /^(?:Digit|Numpad)([1-6])$/.exec(e.code);
  if (digit && stage.pick(Number(digit[1]))) e.preventDefault();
}, true);
document.addEventListener("visibilitychange", () => { if (lm.open) wave.run(!document.hidden); });
reduced.addEventListener("change", () => { if (lm.open) wave.run(true); });

// ---------- a conversation with a phone ----------
// It runs in main without this view (live-mode/remote.js). The window says that it is on, for as long as it is, who
// has it and whether the phone is reachable now, and can end it.
const phoneBox = $("liveModePhone");
function renderPhone(s) {
  if (!phoneBox) return;
  phoneBox.hidden = !s?.on;
  if (!s?.on) return void phoneBox.replaceChildren();
  const what = s.away ? "away" : s.state === "connecting" ? "connecting" : s.state === "standby" ? "standby" : "on";
  const end = el("button", "btn", t("liveMode.end"));
  end.type = "button";
  end.title = t("liveMode.phone.endTitle");
  end.addEventListener("click", () => { end.disabled = true; ask("endPhone"); });
  phoneBox.replaceChildren(glyph("mic"), el("span", "lm-phone-text", t(`liveMode.phone.${what}`, { name: String(s.name || "").slice(0, 60) || "?" })), end);
}
if (api && typeof api.onPhone === "function") {
  let told = false;
  api.onPhone(s => { told = true; renderPhone(s); });
  ask("phone").then(s => { if (!told) renderPhone(s); });
}

// A reloaded page (a language change) under a running conversation: the view comes back as it was.
ask("state").then(snap => {
  if (!snap || lm.open || !["connecting", "live", "standby"].includes(stateOf(snap).state)) return;
  openLiveMode(true, { resume: true });
  restore(snap);
});

// ---------- the interface by name (live-mode/ui-bridge.js, tools/layout.js) ----------
// Main asks for what only this page can do: { id, command, args }. A command is one of the names below and nothing
// else - no name is ever evaluated, and an unknown one is refused. Each calls the interface's own functions (the
// modules' hooks: gitPanel, usageView, searchPalette, agentSetupUi, sessionItemsUi, shortcutsHelp; renderer.js's and
// workspace-ui.js's functions by name) with arguments checked here. A command that changes what the interface shows
// (`show`) makes Live Mode step aside once it is done, so that it is seen.
const PAGE = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const TEXT_MAX = 8000, TEXT_LINES = 200, RESULTS = 8, TEXT_SEARCH_MS = 450;
const isObj = v => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const str = (v, max = 400) => (typeof v === "string" ? v.slice(0, max) : "");
const refuse = message => { throw new Error(message); };
const need = (hook, what) => hook || refuse(`${what} is not available in this window.`);
const projectAt = (node, path) => data.projects.find(p => (p.node || "") === node && normPath(p.path) === normPath(path)) || refuse("That project is not in the window's list.");
const computerName = node => (node ? nodeNameOf(node) : "");
const deviceLabel = id => (id === LOCAL_DEVICE ? "this computer" : computerName(id));
const paneOf = id => { const x = getTerminal(id); return { terminal: id, title: getTermTitle(x) || "", agent: x?.agent || "", folder: x?.cwd || "", computer: computerName(x?.node), focused: getShownTab()?.focus === id }; };

// What the window shows now, in a few words for the model.
function describeScreen() {
  const space = getShownSpace(), tab = getShownTab(), project = data.projects.find(p => p.n === ws.activeSpace);
  const dv = deviceViewState(deviceView, listDevices(data.projects, nodes));
  const dialog = document.querySelector("dialog[open]");
  return {
    liveMode: !lm.open ? "off" : lm.compact ? "compact" : "full",
    interfaceVisible: !lm.open || lm.compact,
    sidebarTab: window.gitPanel?.getView?.().tab || "projects",
    project: ws.activeSpace === CENTRE ? "command centre" : project?.name || "", computer: computerName(project?.node),
    centre: tab ? "terminals" : project ? "the project's sessions list" : "nothing chosen",
    tabs: space.tabs.length,
    tab: tab ? { name: tab.name || getTermTitle(getTerminal(tab.focus)) || "", zoomed: Boolean(tab.zoom), panes: getPanesOf(tab.zoom ? { term: tab.zoom } : tab.root).slice(0, 12).map(paneOf) } : null,
    usage: window.usageView?.state() || { open: false },
    rightPanel: { open: Boolean(window.agentSetupUi?.isOpen?.()), ...(window.sessionItemsUi?.state() || {}) },
    search: { open: Boolean(window.searchPalette?.isOpen()), query: window.searchPalette?.isOpen() ? window.searchPalette.query() : "" },
    shortcutsOpen: Boolean(window.shortcutsHelp?.isOpen?.()),
    filesDialogOpen: typeof filesShown === "function" && filesShown(),
    dialog: dialog ? str(dialog.querySelector("h2")?.textContent?.trim() || dialog.id || "a dialog", 120) : "",
    git: window.gitPanel?.getView?.() || null,
    projectsByComputer: dv.grouped, onlyComputers: dv.filter.map(deviceLabel),
    foldedGroups: (raw.registry?.groups || []).filter(g => isCollapsed(g.id)).map(g => g.name), foldedComputers: deviceView.collapsed.map(deviceLabel)
  };
}
// The last lines of a terminal as xterm drew them (not the raw scrollback main keeps): a line the terminal wrapped is
// one line, the newest last, cut from the top at `max` characters.
function terminalText(id, wanted, max) {
  const tv = termViews.get(id) || refuse("That terminal has no pane in the window, so there is nothing drawn to read. show_terminal opens one.");
  const buf = tv.term.buffer.active, lines = [];
  let end = buf.length - 1, size = 0, cut = false;
  while (end >= 0 && !buf.getLine(end)?.translateToString(true)) end--;
  for (let r = end; r >= 0 && lines.length < wanted; r--) {
    let text = buf.getLine(r).translateToString(true);
    while (r > 0 && buf.getLine(r).isWrapped) { r--; text = buf.getLine(r).translateToString(false) + text; }
    text = text.trimEnd();
    if (size + text.length + 1 > max) { cut = true; if (!lines.length) lines.unshift(text.slice(-max)); break; }
    size += text.length + 1;
    lines.unshift(text);
  }
  return { ...paneOf(id), lines: lines.length, text: lines.join("\n"), truncated: cut || undefined, alternateScreen: buf.type === "alternate" || undefined };
}
// What stands unsent on the prompt line of the agent in a terminal (shared/prompt-line.js), or null: not to be told.
function promptLine(id) {
  const tv = termViews.get(id) || refuse("That terminal has no pane in the window.");
  const buf = tv.term.buffer.active, rows = [];
  for (let r = Math.max(0, buf.length - 260); r < buf.length; r++) {
    const line = buf.getLine(r), cells = [];
    for (let x = 0; x < (line?.length || 0); x++) {
      const c = line.getCell(x);
      if (c.getWidth()) cells.push({ ch: c.getChars(), dim: Boolean(c.isDim()), inverse: Boolean(c.isInverse()) });
    }
    rows.push({ cells });
  }
  return readPromptLine(rows);
}
const resultOf = item => (item.p
  ? { kind: "project", name: item.p.name, path: item.p.path, computer: computerName(item.p.node) || undefined }
  : { kind: "session", title: str(item.s.title, 160), sessionId: item.s.id, agent: item.s.agent, project: ownerProject(data.projects, item.s.cwdN)?.name || "", computer: computerName(item.s.node) || undefined, running: Boolean(liveOf(item.s)) || undefined });

const COMMANDS = {
  screen: { run: describeScreen },
  "terminal.text": { run: a => terminalText(str(a.term, 64), Math.min(TEXT_LINES, Math.max(1, Number(a.lines) || 40)), Math.min(TEXT_MAX, Math.max(200, Number(a.max) || TEXT_MAX))) },
  "terminal.prompt": { run: a => promptLine(str(a.term, 64)) },
  "live.compact": { run: a => ({ liveMode: !lm.open ? "off" : setCompact(a.on !== false) ? "compact" : "full" }) },
  "sidebar.tab": { show: true, run(a) {
    const tab = a.tab === "git" ? "git" : "projects";
    need(window.gitPanel?.select, "The sidebar")(tab);
    return { tab };
  } },
  usage: { show: true, run(a) {
    const usageView = need(window.usageView, "The Usage view");
    usageView.set({ period: str(a.period, 12), metric: str(a.metric, 12) });
    usageView.open(a.open !== false);
    return usageView.state();
  } },
  panel: { show: true, run(a) {
    const panel = need(window.agentSetupUi?.setOpen && window.agentSetupUi, "The panel on the right"), items = window.sessionItemsUi;
    if ((a.part || a.tab) && !items) refuse("The Session part is not available in this window.");
    if (a.part) items.setPart(a.part === "setup" ? "setup" : "session");
    if (a.tab) items.setTab(str(a.tab, 12));
    panel.setOpen(a.open !== false);
    return { open: panel.isOpen(), ...(items?.state() || {}) };
  } },
  search: { show: true, async run(a) {
    const search = need(window.searchPalette, "The search");
    if (a.close === true) { search.close(); return { open: false }; }
    const query = str(a.query, 200);
    search.open(query);
    // The text of the conversations is searched in main and arrives a moment later.
    if (query.split(/\s+/).some(w => [...w].length >= 3)) await new Promise(resolve => setTimeout(resolve, TEXT_SEARCH_MS));
    const found = search.isOpen() ? search.items() : [];
    return { open: search.isOpen(), query, results: found.slice(0, RESULTS).map(resultOf), more: Math.max(0, found.length - RESULTS) || undefined };
  } },
  fold: { show: true, run(a) {
    const folded = a.folded !== false, id = str(a.id, 80);
    if (a.kind === "computer") {
      if (!listDevices(data.projects, nodes).some(d => d.id === id)) refuse("That computer is not in the list.");
      if (!byDevice()) refuse("The projects are not listed by computer now. Turn that on first (set_device_filter with by_computer: true).");
      if (deviceView.collapsed.includes(id) !== folded) toggleDeviceFold(id);
    } else {
      if (!(raw.registry?.groups || []).some(g => g.id === id)) refuse("There is no such group of projects.");
      if (isCollapsed(id) !== folded) toggleCollapsed(id);
    }
    return { folded };
  } },
  devices: { show: true, run(a) {
    const known = new Set(listDevices(data.projects, nodes).map(d => d.id)), change = {};
    if (Array.isArray(a.ids)) change.filter = a.ids.filter(id => typeof id === "string" && known.has(id)).slice(0, 50);
    if (typeof a.byComputer === "boolean") change.mode = a.byComputer ? "device" : "none";
    setDeviceView(change);
    const dv = deviceViewState(deviceView, listDevices(data.projects, nodes));
    return { byComputer: dv.grouped, only: dv.filter.map(deviceLabel) };
  } },
  // The filters of a project's sessions list, which comes up for it (they are that view's own).
  "sessions.filter": { show: true, run(a) {
    const p = projectAt(str(a.node, 64), str(a.path, 4096));
    if (a.days !== undefined) {
      const days = Math.min(3650, Math.max(0, Math.floor(Number(a.days) || 0)));
      if (AGE_PRESETS.includes(days)) customAgeIn.delete(p.n); else customAgeIn.add(p.n);
      setSessionAge(p.n, days);
    }
    if (typeof a.showHidden === "boolean") { if (a.showHidden) hiddenShownIn.add(p.n); else hiddenShownIn.delete(p.n); }
    selectProject(p.n);
    return { project: p.name, days: getSessionAge(p.n), showHidden: hiddenShownIn.has(p.n) };
  } },
  "session.hidden": { show: true, run(a) {
    const agent = str(a.agent, 24), id = str(a.id, 200);
    if (!agent || !id) refuse("Which session?");
    setSessionHidden(sessionKey({ node: str(a.node, 64), agent, id }), a.hidden !== false);
    return { hidden: a.hidden !== false };
  } },
  "git.view": { show: true, run(a) {
    const panel = need(window.gitPanel?.getView && window.gitPanel, "The Git panel");
    panel.select("git");
    if (typeof a.byProject === "boolean") panel.setByProject(a.byProject);
    if (["path", "name", "status"].includes(a.sort)) panel.setSort(a.sort);
    if (typeof a.filter === "string") panel.setFilter(str(a.filter, 200));
    if (a.showAllProjects === true) panel.showAllProjects();
    return panel.getView();
  } },
  // The Git panel, on a project's repository when one is named, and on a file's diff.
  "git.open": { show: true, run(a) {
    const panel = need(window.gitPanel?.reveal && window.gitPanel, "The Git panel"), node = str(a.node, 64), path = str(a.path, 4096), file = str(a.file, 2000).replace(/\\/g, "/");
    panel.select("git");
    if (!path) return { shown: true };
    // The repository the folder lies in (the innermost), else the first one inside the folder.
    const at = normPath(path).replace(/\/$/, ""), rootOf = r => normPath(r.repo.root).replace(/\/$/, ""), here = panel.getRepos().filter(r => (r.node || "") === node);
    const hit = here.filter(r => at === rootOf(r) || at.startsWith(`${rootOf(r)}/`)).sort((x, y) => rootOf(y).length - rootOf(x).length)[0] || here.find(r => rootOf(r).startsWith(`${at}/`));
    if (!hit) return { shown: true, listed: false, scope: panel.getView().scope };
    if (file && panel.getView().filter) panel.setFilter("");
    panel.reveal(hit.key);
    if (!file) return { shown: true, listed: true, repository: hit.repo.root };
    const button = [...$("gitRepositories").querySelectorAll("[data-diff-file]")].find(b => b.dataset.diffRoot === hit.repo.root && b.dataset.diffNode === hit.node && b.dataset.diffFile === file);
    if (button && !button.disabled) button.click();
    return { shown: true, listed: true, repository: hit.repo.root, diff: Boolean(button && !button.disabled) };
  } },
  "files.open": { show: true, async run(a) {
    const x = getTerminal(str(a.term, 64)) || refuse("There is no such terminal.");
    if (!x.node) refuse("Only a terminal of another computer has the Files dialog (this computer's files and that one's side by side).");
    if (filesShown()) closeFilesDialog();
    await openFilesDialog(x.id);
    return { open: filesShown(), computer: computerName(x.node) };
  } },
  "meeting.open": { show: true, run(a) {
    const project = str(a.project, 4096), id = str(a.id, 200);
    if (typeof meetingsView === "undefined" || !project || !id) refuse("That meeting cannot be opened here.");
    meetingsView.open(project, id);
    return { open: true };
  } },
  shortcuts: { show: true, run(a) {
    const help = need(window.shortcutsHelp?.isOpen && window.shortcutsHelp, "The shortcuts list");
    if (help.isOpen() !== (a.open !== false)) help.toggle();
    return { open: help.isOpen() };
  } },
  // Whatever lies over the window: the search, the shortcuts, a menu, the Files dialog, a dialog (given up, not confirmed).
  "overlays.close": { run() {
    const closed = [];
    if (window.searchPalette?.isOpen()) { window.searchPalette.close(); closed.push("search"); }
    if (window.shortcutsHelp?.isOpen?.()) { window.shortcutsHelp.toggle(); closed.push("shortcuts"); }
    if (groupMenu) { closeGroupMenu(); closed.push("menu"); }
    if (typeof filesShown === "function" && filesShown()) { closeFilesDialog(); closed.push("files"); }
    for (const d of document.querySelectorAll("dialog[open]")) { d.close("cancel"); closed.push("dialog"); }
    return { closed };
  } }
};
async function onCommand(msg) {
  if (!isObj(msg) || typeof msg.id !== "string") return;
  const entry = typeof msg.command === "string" && Object.hasOwn(COMMANDS, msg.command) ? COMMANDS[msg.command] : null;
  let answer;
  if (!entry) answer = { ok: false, code: "unknown", error: "The window has no such command." };
  else {
    try {
      answer = { ok: true, result: (await entry.run(isObj(msg.args) ? msg.args : {})) ?? null };
      if (entry.show && lm.open) setCompact(true);
    } catch (e) { answer = { ok: false, error: String(e?.message || e).split("\n")[0].slice(0, 300) }; }
  }
  ask("answer", { id: msg.id, page: PAGE, ...answer });
}
if (api && typeof api.onCommand === "function") {
  api.onCommand(msg => { onCommand(msg).catch(e => console.error(e)); });
  // This load of the page is there; when it goes (a reload, the window closed) what main still waits for fails at once.
  ask("page", { page: PAGE, state: "ready" });
  window.addEventListener("pagehide", () => { ask("page", { page: PAGE, state: "gone" }); });
}

window.liveModeView = { open: () => openLiveMode(true), close: () => openLiveMode(false), isOpen: () => lm.open, isCompact: () => lm.compact, setCompact, commands: () => Object.keys(COMMANDS) };
})();
