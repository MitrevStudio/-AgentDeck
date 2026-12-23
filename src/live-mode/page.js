// Live Mode's hidden audio page, seen from the main process: a sandboxed window of its own that holds the
// microphone, the peer connection and the assistant's voice (ui/page.html). Modelled on the recorder's hidden
// window (src/voice/recorder.js) and the meetings' hidden pages (src/meetings/capture/hidden-page.js).
//
// It is a window of its own, not part of the manager's page, so a conversation goes on while the manager window
// reloads (a language change) or is closed. The window lives from offer() to stop(): closing it is what lets go
// of the microphone for certain.
//
// Electron is given, not required: createPage({ BrowserWindow, ... }).
const path = require("node:path");

// The recorder's partition: the media permission stays off the application's other windows, and Chromium's salt
// for device ids is the same one, so the microphone saved in Settings (an id of that partition) matches here.
const PARTITION = "persist:voice-recorder";
const CALL_TIMEOUT_MS = 15_000;
const OFFER_TIMEOUT_MS = 30_000; // opening the device and gathering ICE candidates
const STOP_TIMEOUT_MS = 1500;

// The recorder's words for what can go wrong with a microphone (they exist in both languages).
const MIC_ERRORS = {
  NotAllowedError: "voice.errors.mic.denied", NotFoundError: "voice.errors.mic.notFound", OverconstrainedError: "voice.errors.mic.notFound",
  NotReadableError: "voice.errors.mic.busy", AbortError: "voice.errors.mic.busy", MicrophoneEnded: "voice.errors.mic.disconnected",
  PageCrashed: "voice.errors.mic.pageCrashed"
};

// BrowserWindow: Electron's. resolveDevice(devices, { deviceId, deviceName }): the recorder's (the saved id, then
// the name, then the default). t: the translator. `session` and `ipcMain` are accepted for the wiring's sake and
// not used: the window's own session and the page's own IPC (webContents.ipc) leave nothing global behind.
function createPage({ BrowserWindow, resolveDevice, t, log, partition = PARTITION,
  preloadPath = path.join(__dirname, "ui", "page-preload.js"), htmlPath = path.join(__dirname, "ui", "page.html") } = {}) {
  let win = null, ready = null, nextCall = 1, destroyed = false;
  let epoch = 0; // every stop() takes a new one: an offer begun before it opens nothing after it
  const calls = new Map();
  const levelListeners = new Set(), stateListeners = new Set();
  const say = typeof log === "function" ? log : () => {};

  const alive = () => Boolean(win && !win.isDestroyed());
  const tell = (set, value) => { for (const fn of [...set]) { try { fn(value); } catch {} } };

  function describe(error) {
    const key = MIC_ERRORS[error?.name];
    let text = "";
    try { text = key && typeof t === "function" ? t(key) : ""; } catch {}
    return Object.assign(new Error(text && text !== key ? text : error?.message || "the audio page failed"), { name: error?.name || "Error" });
  }
  function failCalls(error) {
    for (const [id, call] of calls) { clearTimeout(call.timer); calls.delete(id); call.reject(error); }
  }
  function settle(id, ok, value) {
    const call = calls.get(id);
    if (!call) return false;
    calls.delete(id);
    clearTimeout(call.timer);
    if (ok) call.resolve(value);
    else call.reject(value);
    return true;
  }

  function ensureWindow() {
    if (alive()) return ready;
    if (destroyed) return Promise.reject(new Error("the audio page was destroyed"));
    const w = new BrowserWindow({
      show: false, width: 200, height: 100, skipTaskbar: true, focusable: false, title: "Live Mode audio",
      webPreferences: {
        preload: preloadPath, partition, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false,
        // A hidden window must keep its timers (the levels), and it plays sound with no click having happened in it.
        backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required"
      }
    });
    const contents = w.webContents;
    // A session has one permission handler, and this session is the recorder's too (the partition is shared so the
    // saved microphone's id matches): whoever sets it last decides for both pages. So the handler set here tells them
    // apart. This page: the microphone and nothing else, asked by its own main frame, from the file it was loaded
    // from. Any other page of the session: the recorder's own rule, word for word (voice/recorder.js), so the
    // recorder behaves as it did whichever of the two windows opened last.
    const own = wc => wc === contents && !contents.isDestroyed?.();
    const fromPage = url => { try { return new URL(String(url || "")).protocol === "file:"; } catch { return false; } };
    contents.session.setPermissionRequestHandler((wc, permission, answer, details) => {
      const audioOnly = permission === "media" && (details?.mediaTypes || []).every(type => type === "audio");
      if (!own(wc)) return answer(audioOnly);
      answer(audioOnly && (details?.mediaTypes || []).length > 0 && details?.isMainFrame !== false && fromPage(details?.requestingUrl || wc.getURL?.()));
    });
    contents.session.setPermissionCheckHandler((wc, permission, origin, details) => {
      const audio = permission === "media" && details?.mediaType !== "video";
      if (!own(wc)) return audio;
      return audio && details?.isMainFrame !== false && fromPage(details?.requestingUrl || origin || wc?.getURL?.());
    });
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", e => e.preventDefault());

    const drop = () => {
      if (win === w) { win = null; ready = null; }
      if (!w.isDestroyed()) w.destroy();
    };
    contents.on("render-process-gone", (_e, details) => {
      const ours = win === w;
      drop();
      if (!ours) return;
      say(`live-mode: the audio page died (${details?.reason || "unknown"})`);
      failCalls(describe({ name: "PageCrashed" }));
      tell(stateListeners, { ice: "closed", error: describe({ name: "PageCrashed" }).message });
    });

    contents.ipc.on("livemode-page:offer", (_e, msg) => {
      if (win !== w || typeof msg?.sdp !== "string") return;
      if (settle(msg.id, true, msg.sdp) && typeof msg.muted === "boolean") tell(stateListeners, { ice: "new", muted: msg.muted });
    });
    contents.ipc.on("livemode-page:devices", (_e, msg) => {
      if (win === w) settle(msg?.id, true, Array.isArray(msg?.devices) ? msg.devices : []);
    });
    contents.ipc.on("livemode-page:levels", (_e, msg) => {
      if (win !== w || !msg || typeof msg !== "object") return;
      const level = v => Math.min(1, Math.max(0, Number(v) || 0));
      const bands = v => (Array.isArray(v) ? v.slice(0, 32).map(level) : []);
      tell(levelListeners, { mic: level(msg.mic), out: level(msg.out), micBands: bands(msg.micBands), outBands: bands(msg.outBands) });
    });
    // With an id: the answer to a command. Without: something happened by itself (ICE state, a lost microphone).
    contents.ipc.on("livemode-page:state", (_e, msg) => {
      if (win !== w || !msg || typeof msg !== "object") return;
      const error = msg.error ? describe(msg.error) : null;
      // The track's state, when the page gives it (every message does while a connection is open): main checks it.
      const muted = typeof msg.muted === "boolean" ? { muted: msg.muted } : {};
      if (msg.id !== undefined && settle(msg.id, !error, error || { ice: String(msg.ice || "") })) {
        if ("muted" in muted) tell(stateListeners, { ice: String(msg.ice || "").slice(0, 40), ...muted });
        return;
      }
      const state = { ice: String(msg.ice || "").slice(0, 40), ...muted };
      // The peer connection as a whole (ICE and DTLS): the engine tells a failed audio set-up by it.
      if (typeof msg.connection === "string" && msg.connection) state.connection = msg.connection.slice(0, 40);
      if (error) state.error = error.message;
      tell(stateListeners, state);
    });

    win = w;
    // A page that did not load is thrown away, so the next start gets a fresh one instead of this failure.
    ready = w.loadFile(htmlPath).catch(e => { drop(); throw e; });
    return ready;
  }

  async function call(cmd, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
    await ensureWindow();
    const w = win;
    if (!w || w.isDestroyed()) throw describe({ name: "PageCrashed" });
    const id = nextCall++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { calls.delete(id); reject(new Error(`the audio page did not answer: ${cmd}`)); }, timeoutMs);
      calls.set(id, { resolve, reject, timer });
      w.webContents.send("livemode-page:command", { ...args, cmd, id });
    });
  }

  // Opens the microphone (the saved one if it is there) and the peer connection → the SDP offer, complete with
  // its ICE candidates. Rejects with the recorder's wording when the microphone cannot be opened.
  // muted: the track starts disabled (a muted conversation's new connection). A stop() while the devices are being
  // listed ends the offer there: no window is opened again for it, no microphone.
  async function offer({ deviceId = "", deviceName = "", muted = false } = {}) {
    const mine = epoch;
    const stopped = () => Object.assign(new Error("the audio page was closed"), { name: "Stopped" });
    let pick = { deviceId: "" };
    if ((deviceId || deviceName) && typeof resolveDevice === "function") {
      try { pick = resolveDevice(await call("devices"), { deviceId, deviceName }); } catch {}
    }
    if (mine !== epoch) throw stopped();
    return call("start", { deviceId: pick.deviceId && pick.deviceId !== "default" ? pick.deviceId : "", muted: Boolean(muted) }, OFFER_TIMEOUT_MS);
  }

  const whenOpen = (cmd, args) => (alive() ? call(cmd, args).then(() => true) : Promise.resolve(false));

  // The service's SDP answer: after it the sound flows both ways. Only to the window that made the offer: with none
  // (stopped, or died) there is nothing to answer, and no new window is opened for it.
  const answer = sdp => (alive() ? call("answer", { sdp: String(sdp || "") }).then(() => true) : Promise.reject(new Error("the audio page was closed")));
  const mute = on => whenOpen("mute", { on: Boolean(on) });
  const duck = on => whenOpen("duck", { on: Boolean(on) });

  // The connection is closed and the window with it; the next offer() opens a new one.
  async function stop() {
    epoch++;
    if (!alive()) return true;
    const w = win;
    try { await call("stop", {}, STOP_TIMEOUT_MS); } catch {}
    if (win === w) { win = null; ready = null; }
    failCalls(new Error("the audio page was closed"));
    if (!w.isDestroyed()) w.destroy();
    return true;
  }

  function destroy() {
    destroyed = true;
    failCalls(new Error("the audio page was destroyed"));
    levelListeners.clear(); stateListeners.clear();
    if (alive()) win.destroy();
    win = null; ready = null;
  }

  const listen = set => fn => { set.add(fn); return () => set.delete(fn); };

  return {
    offer, answer, mute, duck, stop, destroy,
    // fn({ mic, out, micBands, outBands }) about thirty times a second while a connection is open → unsubscribe.
    onLevels: listen(levelListeners),
    // fn({ ice, error? }): the ICE state when it changes; `error` when the microphone or the page is lost.
    onState: listen(stateListeners),
    isOpen: alive
  };
}

module.exports = { createPage, PARTITION };
