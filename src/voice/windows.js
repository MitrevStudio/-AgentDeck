// The voice History and Settings windows: ports of VoiceTray's HistoryWindow and SettingsWindow. Each page has its
// own small preload; the IPC handlers are registered once and answer only the window they belong to. Secrets never
// travel to a renderer: the Settings page learns only whether a key is saved, and sends a new key on save.
const { BrowserWindow, ipcMain, screen } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { maxRecordingMinutesFor } = require("./transcription");
const { MODELS, TASKS, VOICES, VOICE_STYLES, choices } = require("./catalog");
const { SAFE_ID, isObj, sleep } = require("../shared/util");
const { classify } = require("./errors");
const dictation = require("./dictation-options");
const { builtIn } = require("./rewrite");
const liveProtocol = require("../live-mode/protocol");
const { t } = require("../i18n");

const UI = path.join(__dirname, "ui");
const MODEL_RE = /^[A-Za-z0-9][\w.:\/-]{0,99}$/;

// Dictation languages, each named in its own language (as the UI language switch does) so it can be found whatever
// the UI language; auto-detect is the one label that is translated.
const LANGUAGES = [["auto", null], ["bg", "Български"], ["en", "English"], ["es", "Español"],
  ["fr", "Français"], ["de", "Deutsch"], ["it", "Italiano"], ["pt", "Português"], ["ru", "Русский"], ["ja", "日本語"],
  ["zh", "中文"], ["tr", "Türkçe"]];
const languageChoices = () => LANGUAGES.map(([code, name]) => [code, name ?? t("voice.catalog.language.auto")]);
// Each task with the providers that can do it and what to offer on each, the default first.
const taskChoices = () => Object.entries(TASKS).map(([id, spec]) => ({
  id, provider: spec.provider, sameModel: spec.sameModel === true,
  models: Object.fromEntries(Object.keys(spec.models).map(p => [p, choices(id, p)]))
}));
const LENGTH_PRESETS = [1, 2, 3, 5, 10, 15, 20, 30, 45, 60];
const voiceStyle = name => [VOICE_STYLES[name] || []].flat().map(id => t(`voice.catalog.style.${id}`)).join(", ");
// A prebuilt voice is a name; a cloned one of Soniox's is an id.
const VOICE_RE = /^[A-Za-z0-9_-]*$/;

// ---------- Live Mode ----------
// The backend models OpenAI's pages name for the Live API; they disagree, so the tab also takes a typed id. They are
// not in catalog.js: that describes what a request to a model may carry and feeds the Models tab's tasks, and none of
// it is known of these - Live Mode sends the id as it is.
const LIVE_BACKENDS = Object.freeze(["gpt-6-luna", "gpt-6-sol", "gpt-5.6-luna", "gpt-5.6-terra"]);
// The key of the manager window that starts and ends it (workspace-ui.js); fixed, shown read-only. Written once, in
// shared/live-mode-keys.js, for this tab and the window's list of shortcuts.
const LIVE_SHORTCUT = require("../shared/live-mode-keys").LIVE_MODE_KEYS.toggle;
// What the tab may change; the other settings of Live Mode are the file's.
const LIVE_TEXT = ["voice", "backendModel"], LIVE_NUMBERS = ["idleTimeoutS", "vadThreshold", "maxMinutes", "standbyEndMinutes"];
const liveLanguages = () => LANGUAGES.filter(([code]) => code !== "auto");

// A patch from the Live Mode tab -> { patch } or { error }. A value normalizeSettings() would change (out of range,
// not an id) is refused here, so the page is told instead of finding another value saved.
function validateLiveMode(p) {
  if (!isObj(p)) return { error: t("errors.invalidData") };
  const fail = key => ({ error: t(key === "backendModel" ? "voice.settings.err.model" : "voice.settings.err.value") });
  const kept = (key, value) => liveProtocol.normalizeSettings({ [key]: value })[key] === value;
  const patch = {};
  for (const key of LIVE_TEXT) {
    if (!Object.hasOwn(p, key)) continue;
    const value = typeof p[key] === "string" ? p[key].trim() : "";
    if (!value || !kept(key, value)) return fail(key);
    patch[key] = value;
  }
  for (const key of LIVE_NUMBERS) {
    if (!Object.hasOwn(p, key)) continue;
    if (typeof p[key] !== "number" || !kept(key, p[key])) return fail(key);
    patch[key] = p[key];
  }
  if (Object.hasOwn(p, "language")) {
    if (p.language !== "" && !liveLanguages().some(([code]) => code === p.language)) return fail("language");
    patch.language = p.language;
  }
  return { patch };
}
// What the Live Mode tab shows (settings: voice/settings.js). The page learns whether an OpenAI key is saved, never
// the key.
function liveModeState(settings) {
  const s = settings.getLiveMode();
  return {
    settings: Object.fromEntries([...LIVE_TEXT, ...LIVE_NUMBERS, "languageCode", "activeUsdPerMinute", "standbyUsdPerMinute"].map(k => [k, s[k]])),
    defaults: Object.fromEntries([...LIVE_TEXT, ...LIVE_NUMBERS].map(k => [k, liveProtocol.DEFAULTS[k]])),
    voices: [...liveProtocol.VOICES], backends: [...LIVE_BACKENDS], languages: liveLanguages(),
    idle: { min: liveProtocol.LIMITS.idleMin, max: liveProtocol.LIMITS.idleMax },
    hasKey: settings.hasApiKey("OpenAI"), shortcut: LIVE_SHORTCUT
  };
}
// A patch of the tab, or of Live Mode's own tools (app-actions.js settings.setLiveMode), checked and saved: in effect
// from the next conversation. -> { ok: true, ...liveModeState, warning } | { ok: false, error }.
async function saveLiveMode(settings, patch) {
  const checked = validateLiveMode(patch);
  if (checked.error) return { ok: false, error: checked.error };
  // In effect at once; a file that could not be written is reported, not rolled back.
  const unsaved = await settings.setLiveMode(checked.patch).then(() => null, e => e);
  return { ok: true, ...liveModeState(settings), warning: unsaved ? t("voice.settings.err.notWritten", { error: unsaved.message }) : "" };
}
// Start with Windows (../autostart.js): true/false switches it, anything else asks; answers { supported, enabled }.
const autostartAnswer = (a, on) => (!a ? { supported: false, enabled: false } : typeof on === "boolean" ? a.set(on) : a.state());

// ---------- hotkeys ----------
const MOD_NAMES = { control: "Control", ctrl: "Control", commandorcontrol: "Control", cmdorctrl: "Control",
  alt: "Alt", option: "Alt", shift: "Shift", super: "Super", meta: "Super", win: "Super" };
const MOD_ORDER = ["Control", "Alt", "Shift", "Super"];
const NAMED_KEYS = ["Space", "Tab", "Enter", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown",
  "Up", "Down", "Left", "Right", "Escape", "PrintScreen", "Plus", "num0", "num1", "num2", "num3", "num4", "num5",
  "num6", "num7", "num8", "num9", "numdec", "numadd", "numsub", "nummult", "numdiv"];
const KEY_ALIASES = { return: "Enter", esc: "Escape", del: "Delete", ins: "Insert", pgup: "PageUp", pgdn: "PageDown",
  pageup: "PageUp", pagedown: "PageDown", arrowup: "Up", arrowdown: "Down", arrowleft: "Left", arrowright: "Right" };
const PUNCT = "`-=[]\\;',./";

function canonicalKey(k) {
  if (/^[a-z0-9]$/i.test(k)) return k.toUpperCase();
  if (/^f([1-9]|1\d|2[0-4])$/i.test(k)) return k.toUpperCase();
  if (k.length === 1 && PUNCT.includes(k)) return k;
  const low = k.toLowerCase();
  return KEY_ALIASES[low] || NAMED_KEYS.find(n => n.toLowerCase() === low) || "";
}

// An Electron accelerator string in canonical form ("Control+Shift+Space"), or an error in the UI language. Escape is
// taken (it cancels a recording), and a bare key would swallow ordinary typing, so a modifier is required except
// on F1-F24. Shift alone does not count: Shift+letter is how capitals are typed.
function normalizeAccelerator(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const fail = (key, vars) => ({ error: t(`voice.settings.hotkey.err.${key}`, vars) });
  if (!raw) return fail("empty");
  if (raw.length > 60) return fail("tooLong");
  const parts = raw.replace(/\+\+$/, "+Plus").split("+").map(s => s.trim());
  if (parts.some(p => !p)) return fail("format");
  const mods = new Set();
  let key = "";
  for (const [i, p] of parts.entries()) {
    const mod = MOD_NAMES[p.toLowerCase()];
    if (mod) {
      if (mods.has(mod) || key) return fail("modifiers");
      mods.add(mod);
      continue;
    }
    if (key || i !== parts.length - 1) return fail("oneKey");
    key = canonicalKey(p);
    if (!key) return fail("unknownKey", { key: p });
  }
  if (!key) return fail("noKey");
  if (key === "Escape") return fail("escape");
  if (!/^F\d+$/.test(key) && !mods.has("Control") && !mods.has("Alt") && !mods.has("Super")) return fail("needModifier");
  return { value: [...MOD_ORDER.filter(m => mods.has(m)), key].join("+") };
}

// ---------- windows ----------
// copyText(text) -> bool puts text on the clipboard; onHotkeyCapture(on) is told while the Settings page records a
// new combination (the current ones must not fire meanwhile). The Settings window is the app's: its General section
// goes to general.set(patch) / general.hotkey(), to general.updates (../updater.js) and to general.scratchpads
// (../host/scratchpads.js), its Network section to general.network (../network.js); background() is the window colour
// of the current theme.
function createVoiceWindows({ settings, store, queue, listDevices, onReread, onSettingsChanged, onHotkeyCapture, copyText, icon,
  general, background = () => "#0d1015", projectNames = () => [], commandSettings = null } = {}) {
  if (!settings || !store || !queue) throw new Error("createVoiceWindows: settings, store and queue are required");
  let historyWin = null, settingsWin = null, changedTimer = null;
  const alive = w => Boolean(w && !w.isDestroyed());

  function makeWindow({ page, hash = "", preload, ...opts }) {
    const win = new BrowserWindow({
      ...opts, show: false, backgroundColor: background(), icon: icon || undefined,
      webPreferences: { preload: path.join(UI, preload), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
    });
    win.removeMenu(); // Alt would otherwise pop up the default menu - in the middle of capturing a hotkey, too
    win.webContents.on("will-navigate", e => e.preventDefault()); // e.g. a file dropped onto the window
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.loadFile(path.join(UI, page), hash ? { hash } : undefined);
    return win;
  }

  function focus(win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return win;
  }

  // Only the window the channel belongs to may call it.
  function handle(channel, owner, fn) {
    ipcMain.handle(channel, (e, ...args) => {
      const win = owner();
      if (!alive(win) || e.sender !== win.webContents) throw new Error(t("errors.accessDenied"));
      return fn(...args);
    });
  }

  // ---------- History ----------
  function openHistory() {
    if (alive(historyWin)) return focus(historyWin);
    historyWin = makeWindow({
      page: "history.html", preload: "history-preload.js", title: t("voice.history.windowTitle"),
      width: 1040, height: 700, minWidth: 760, minHeight: 500, center: true
    });
    historyWin.once("ready-to-show", () => alive(historyWin) && historyWin.show());
    // Retention trims audio without an event; a glance back at the window should never show a dead Play button.
    historyWin.on("focus", historyChanged);
    historyWin.on("closed", () => { historyWin = null; });
    return historyWin;
  }

  function historyChanged() {
    clearTimeout(changedTimer);
    // Coalesced: a dictation emits several events in a few milliseconds.
    changedTimer = setTimeout(() => { if (alive(historyWin)) historyWin.webContents.send("voice:history:changed"); }, 60);
  }
  queue.on("job", historyChanged);

  const row = j => ({
    Id: j.Id, Kind: j.Kind, CreatedAt: j.CreatedAt, CompletedAt: j.CompletedAt, DurationSeconds: j.DurationSeconds,
    Provider: j.Provider, Model: j.Model, Language: j.Language, Voice: j.Voice, Status: j.Status,
    AttemptCount: j.AttemptCount, LastError: j.LastError, LastErrorShort: j.LastErrorShort,
    LastStatusCode: j.LastStatusCode, ResultText: j.ResultText, HasAudio: j.HasAudio, HasText: j.HasText,
    Mode: j.Mode, RawText: j.RawText, RewriteError: j.RewriteError, Command: j.Command,
    // Always the record's own file beside its sidecar, never the stored AudioPath.
    audioUrl: j.HasAudio ? pathToFileURL(store.wavPath(j.Id)).href : ""
  });
  const findJob = id => (typeof id === "string" && SAFE_ID.test(id) ? store.get(id) : null);
  const historyOwner = () => historyWin;

  handle("voice:history:list", historyOwner, query => {
    const q = typeof query === "string" ? query.trim().slice(0, 200) : "";
    return { total: store.count(), items: store.list({ query: q }).map(row) };
  });

  handle("voice:history:copy", historyOwner, async (id, which) => {
    const job = findJob(id);
    const text = which === "raw" ? job?.RawText : job?.ResultText;
    return Boolean(text && copyText && (await copyText(text)));
  });

  // One button, two meanings: a dictation is transcribed again from its audio under the current settings, a
  // reading is spoken again from its text (which outlives the audio).
  handle("voice:history:redo", historyOwner, async id => {
    const job = findJob(id);
    if (!job) return { ok: false, reason: "missing" };
    if (job.Kind === "ReadAloud") {
      if (!job.ResultText) return { ok: false, reason: "no-text" };
      if (typeof onReread !== "function") return { ok: false, reason: "unavailable" };
      try { await onReread(job.ResultText); } catch (e) { return { ok: false, reason: "error", message: String(e?.message || e) }; }
      return { ok: true, reread: true };
    }
    return queue.retranscribe(id) ? { ok: true } : { ok: false, reason: "no-audio" };
  });

  handle("voice:history:delete", historyOwner, id => Boolean(findJob(id)) && queue.discard(id));
  handle("voice:history:clear", historyOwner, () => queue.clearHistory());

  // ---------- Settings ----------
  // pane: the tab to show ("models", "meetings"), else the one shown last.
  function openSettings(pane = "") {
    if (alive(settingsWin)) {
      if (pane) settingsWin.webContents.send("voice:settings:show", pane);
      return focus(settingsWin);
    }
    settingsWin = makeWindow({
      page: "settings.html", hash: pane, preload: "settings-preload.js", title: t("settings.title"),
      width: 840, height: 760, useContentSize: true, resizable: false, maximizable: false, minimizable: false,
      fullscreenable: false, center: true
    });
    // Sized to its content (VoiceTray: SizeToContent) once the page reports its height; shown regardless if it never does.
    const win = settingsWin;
    setTimeout(() => { if (alive(win) && !win.isVisible()) win.show(); }, 2500);
    settingsWin.on("closed", () => { settingsWin = null; onHotkeyCapture?.(false); });
    // A page (re)loaded reads the saved settings: no unsaved edit, nothing stale in it.
    pageDirty = false; staleHotkeys = {};
    settingsWin.webContents.on("did-start-loading", () => { pageDirty = false; });
    settingsWin.webContents.on("did-finish-load", () => { staleHotkeys = {}; });
    return settingsWin;
  }
  const settingsOwner = () => settingsWin;
  // What main knows of the open Settings page for a shortcut set by voice (setShortcut): whether it has unsaved edits
  // (it says so as they come and go), and the shortcuts it may still show with their old value until it took the new
  // one - name -> { from: [old values], to } - so that its Save cannot put an old one back.
  let pageDirty = false, staleHotkeys = {}, hotkeySeq = 0;
  const hotkeyTaken = new Map();
  handle("voice:settings:dirty", settingsOwner, on => { pageDirty = on === true; return true; });
  handle("voice:settings:hotkey-applied", settingsOwner, id => { hotkeyTaken.get(id)?.(); return true; });
  // The new value pushed into the open page, which writes it into the field and into what it holds as saved. -> true
  // once it said it did, false if it did not in time (an older page, or a page that hangs).
  function pushHotkey(name, value) {
    const id = ++hotkeySeq;
    return new Promise(resolve => {
      const done = took => { clearTimeout(timer); hotkeyTaken.delete(id); resolve(took); };
      const timer = setTimeout(() => done(false), HOTKEY_PUSH_MS);
      hotkeyTaken.set(id, () => done(true));
      try { settingsWin.webContents.send("voice:settings:hotkey", { id, name, value }); } catch { done(false); }
    });
  }

  async function devices() {
    if (typeof listDevices !== "function") return [];
    try {
      const list = await Promise.race([Promise.resolve().then(listDevices), sleep(3000).then(() => [])]);
      return (Array.isArray(list) ? list : [])
        .filter(d => d && typeof d.deviceId === "string")
        .map((d, i) => ({ deviceId: d.deviceId.slice(0, 512), label: String(d.label || "").slice(0, 256) || t("voice.settings.micNumbered", { n: i + 1 }) }));
    } catch { return []; }
  }

  const keyState = () => Object.fromEntries(settings.PROVIDERS.map(p => [p, settings.hasApiKey(p)]));

  handle("voice:settings:get", settingsOwner, async () => ({
    settings: settings.load(),
    hasKey: keyState(),
    providers: [...settings.PROVIDERS],
    catalog: MODELS,
    tasks: taskChoices(),
    providerMinutes: Object.fromEntries(settings.PROVIDERS.map(p => [p, maxRecordingMinutesFor(p)])),
    languages: languageChoices(),
    lengths: LENGTH_PRESETS,
    // Of each provider that reads aloud, its default first.
    voices: Object.fromEntries(Object.entries(VOICES).map(([p, names]) => [p, names.map(name => [name, voiceStyle(name)])])),
    hotkeyDefaults: { ...settings.defaults.hotkeys },
    projectNames: (() => { try { return projectNames() || []; } catch { return []; } })()
  }));
  // Apart from the rest: the first listing starts the recorder and can take seconds, and the window waits for the
  // page's first fit before it shows - with the microphones in it, it was shown unfitted (the timer above) and resized.
  handle("voice:settings:devices", settingsOwner, () => devices());
  // The built-in instruction of each rewriting mode ({clean, prompt}) as the page's choices make it, saved or not:
  // what its instructions field shows while the user has no text of their own. It lives in rewrite.js alone.
  handle("voice:settings:instructions", settingsOwner, choice => builtInFor(choice));

  handle("voice:settings:fit", settingsOwner, height => {
    const win = settingsWin;
    const h = Math.round(Number(height));
    if (Number.isFinite(h) && h > 0) {
      const area = screen.getDisplayMatching(win.getBounds()).workArea;
      win.setContentSize(win.getContentSize()[0], Math.min(h, area.height - 60));
      if (!win.isVisible()) win.center();
      else {
        // Grown by a message or by switching to the taller tab: keep the bottom (and the Save button) on screen.
        const b = win.getBounds();
        const over = b.y + b.height - (area.y + area.height);
        if (over > 0) win.setPosition(b.x, Math.max(area.y, b.y - over));
      }
    }
    if (!win.isVisible()) win.show();
    return true;
  });

  // General section: language, theme and the edge menu, applied at once.
  handle("prefs:set", settingsOwner, patch => general?.set(isObj(patch) ? patch : {}));
  handle("app:edge-hotkey", settingsOwner, () => general?.hotkey() ?? null);
  // Start with Windows: true/false switches it, anything else asks; answers {supported, enabled} (../autostart.js).
  handle("app:autostart", settingsOwner, on => autostartAnswer(general?.autostart, on));

  // Updates: the state, pushed again whenever it changes; the actions take no arguments.
  const updates = general?.updates;
  handle("updates:get", settingsOwner, () => updates?.state() ?? null);
  handle("updates:check", settingsOwner, () => updates?.check());
  handle("updates:download", settingsOwner, () => updates?.download());
  handle("updates:install", settingsOwner, () => updates?.install());
  updates?.on("changed", state => { if (alive(settingsWin)) settingsWin.webContents.send("updates:changed", state); });

  // Network: the proxy settings (the password only as "saved or not"), saved with their own Save; the test runs with
  // what is entered, saved or not, and its failure is described the way a failed dictation would be.
  const network = general?.network;
  const noNetwork = () => ({ ok: false, errors: { "net.form": t("voice.settings.notSaved") } });
  handle("network:get", settingsOwner, () => network?.state() ?? null);
  handle("network:save", settingsOwner, payload => (network ? network.save(payload) : noNetwork()));
  handle("network:test", settingsOwner, async payload => {
    if (!network) return noNetwork();
    const r = await network.test(payload);
    if (r.errors || r.reachable) return r;
    const e = classify({ error: r.error, provider: "Gemini" });
    return { reachable: false, route: r.route, short: e.shortMessage, long: e.longMessage };
  });

  // Computers (the mesh, ../mesh/links.js): this node, the paired ones and those found on the network, applied at
  // once; the whole picture is pushed again on every change.
  const mesh = general?.mesh;
  handle("mesh:get", settingsOwner, () => mesh?.state() ?? null);
  handle("mesh:set", settingsOwner, patch => mesh?.set(isObj(patch) ? patch : {}) ?? null);
  handle("mesh:new-code", settingsOwner, () => mesh?.newCode() ?? null);
  handle("mesh:pair", settingsOwner, (address, code) => mesh?.pair(String(address ?? ""), String(code ?? "")) ?? { ok: false });
  handle("mesh:forget", settingsOwner, id => mesh?.forget(String(id ?? "")) ?? null);
  // Phones (docs/MOBILE.md 4, 5): a QR code of one-time invites; forgetting one everywhere.
  handle("mesh:invite-phone", settingsOwner, args => mesh?.invitePhone(isObj(args) ? args : {}) ?? { ok: false });
  handle("mesh:forget-phone", settingsOwner, id => mesh?.forgetPhone(String(id ?? "")) ?? null);
  // A file of this computer offered to a phone linked now (docs/FILES.md 3.6); the picker is the system's.
  handle("mesh:send-file", settingsOwner, id => mesh?.sendFile?.(String(id ?? "")) ?? { ok: false });
  handle("mesh:setup", settingsOwner, id => mesh?.setup(String(id ?? "")) ?? null);
  handle("mesh:setup-action", settingsOwner, (id, action, args) => mesh?.setupAction(String(id ?? ""), String(action ?? ""), args) ?? { ok: false });
  mesh?.on(state => { if (alive(settingsWin)) settingsWin.webContents.send("mesh:changed", state); });

  // Disk space: Claude Code's scratchpad folders on this computer (../host/scratchpads.js). Measured when the page
  // asks; clear() removes those of finished sessions only, and the page asks the user first.
  const scratchpads = general?.scratchpads;
  handle("scratchpads:info", settingsOwner, () => scratchpads?.info() ?? { supported: false });
  handle("scratchpads:scan", settingsOwner, () => scratchpads?.scan() ?? { supported: false });
  handle("scratchpads:clear", settingsOwner, () => scratchpads?.clear() ?? { removed: 0, bytes: 0, failed: 0 });

  // The page is recording a new combination while one of its hotkey fields has the focus.
  handle("voice:settings:capture", settingsOwner, on => { onHotkeyCapture?.(on === true); return true; });

  // Voice commands tab: applied at once, like General (commandSettings: the controller's get() / set(patch)).
  handle("voice:commands:get", settingsOwner, () => commandSettings?.get() ?? null);
  handle("voice:commands:set", settingsOwner, patch => commandSettings?.set(patch) ?? { ok: false });

  // Live Mode tab: applied at once, like Commands; in effect from the next conversation. The page learns whether an
  // OpenAI key is saved, never the key.
  handle("voice:livemode:get", settingsOwner, () => (typeof settings.getLiveMode === "function" ? liveModeState(settings) : null));
  handle("voice:livemode:set", settingsOwner, patch => saveLiveMode(settings, patch));

  handle("voice:settings:save", settingsOwner, async payload => {
    // A shortcut set by voice that this page has not taken yet: its old value in the form is not the user's choice.
    if (isObj(payload) && isObj(payload.hotkeys)) {
      const hk = { ...payload.hotkeys };
      for (const [name, s] of Object.entries(staleHotkeys)) if (typeof hk[name] === "string" && s.from.includes(hk[name].trim())) hk[name] = s.to;
      payload = { ...payload, hotkeys: hk };
    }
    const inUse = { hotkeys: settings.load().hotkeys, edge: general?.hotkey?.()?.current };
    const { patch, keys, errors } = validateSettings(payload, settings.PROVIDERS, inUse);
    if (Object.keys(errors).length) return { ok: false, errors };
    // Keys first: if encryption is unavailable nothing is saved and the user is told why.
    for (const [provider, k] of Object.entries(keys)) {
      try { await settings.setApiKey(provider, k.clear ? "" : k.value); } catch (e) {
        return { ok: false, errors: { [`apiKey.${provider}`]: t("voice.settings.err.keyNotSaved", { error: e.message }) } };
      }
    }
    const { next, warnings } = await applySettings(patch);
    return { ok: true, settings: next, hasKey: keyState(), warnings };
  });
  // A checked patch saved and told to whoever follows the settings -> { next: the settings now, warnings }.
  async function applySettings(patch) {
    // In effect at once; a file that could not be written is reported, not rolled back.
    let unsaved = null;
    const next = await settings.save(patch).catch(e => { unsaved = e; return settings.load(); });
    // The integrator re-registers the hotkeys; a {hotkeyErrors} answer keeps the window open with the reason.
    const warnings = {};
    try {
      const r = await onSettingsChanged?.(next);
      if (isObj(r?.hotkeyErrors)) {
        for (const k of ["dictate", "readAloud"]) if (r.hotkeyErrors[k]) warnings[`hotkeys.${k}`] = String(r.hotkeyErrors[k]);
      }
    } catch (e) { warnings.form = String(e?.message || e); }
    if (unsaved) warnings.form = t("voice.settings.err.notWritten", { error: unsaved.message });
    return { next, warnings };
  }
  // One shortcut set from outside the page (Live Mode's set_shortcut): the page's own check of the three it may set
  // (validateHotkeys, with the others as they are saved) and its own save. -> { ok: true, value, warning } - warning:
  // saved, but the system did not give the combination (another program holds it) - or { ok: false, error }.
  async function setShortcut(name, keys) {
    if (!SETTABLE_HOTKEYS.includes(name)) return { ok: false, error: t("errors.invalidData") };
    const saved = settings.load().hotkeys;
    const { hotkeys, errors } = validateHotkeys({ ...Object.fromEntries(SETTABLE_HOTKEYS.map(k => [k, saved[k]])), [name]: keys }, { hotkeys: saved, edge: general?.hotkey?.()?.current });
    const error = errors[`hotkeys.${name}`] || Object.values(errors)[0];
    if (error || !hotkeys?.[name]) return { ok: false, error: error || t("errors.invalidData") };
    const { warnings } = await applySettings({ hotkeys });
    // An open Settings page still shows the old combination, and its Save would put it back. It is not reloaded (that
    // would throw away its unsaved edits, typed API keys among them): it is given the new value, which it writes into
    // the field and into what it holds as saved. Until it has, its Save cannot put the old one back (the save above).
    // A page that does not take it in time is drawn anew - only when it has no unsaved edits.
    if (alive(settingsWin)) {
      staleHotkeys[name] = { from: [...(staleHotkeys[name]?.from || []), saved[name]].filter(v => typeof v === "string" && v !== hotkeys[name]), to: hotkeys[name] };
      if (await pushHotkey(name, hotkeys[name])) delete staleHotkeys[name];
      else if (alive(settingsWin) && !pageDirty) { onHotkeyCapture?.(false); settingsWin.webContents.reload(); }
    }
    return { ok: true, value: hotkeys[name], warning: warnings[`hotkeys.${name}`] || warnings.form || "" };
  }
  current = { setShortcut };

  // A new UI language: both pages are rebuilt. A new theme: only the window colour behind them changes.
  function onPrefsChanged(keys) {
    for (const win of [historyWin, settingsWin].filter(alive)) {
      if (keys.includes("language")) {
        if (win === settingsWin) onHotkeyCapture?.(false); // a focused hotkey field gets no blur on the way out
        win.webContents.reload();
      }
      if (keys.includes("theme")) win.setBackgroundColor(background());
    }
  }

  return { openHistory, openSettings, onPrefsChanged, setShortcut };
}
// The windows of this process once they are made (the voice controller makes them): what a caller without them at
// hand reaches (main.js, for Live Mode's tools).
let current = null;
const SETTABLE_HOTKEYS = ["dictate", "readAloud", "meetingScreenshot"];
const HOTKEY_PUSH_MS = 1500; // how long the open Settings page has to take a shortcut set by voice
const setShortcut = (name, keys) => (current ? current.setShortcut(name, keys) : { ok: false, error: t("errors.invalidData") });

// The built-in rewriting instructions for the page's dictation language and prompt language (whatever else it sent).
const builtInFor = p => builtIn({
  language: typeof p?.language === "string" ? p.language.trim() : undefined,
  promptLanguage: typeof p?.promptLanguage === "string" ? p.promptLanguage : undefined
});

// The combinations the page may set: dictation and reading aloud (both, never the same one) and, when it is sent, a
// meeting's screenshot key. given: { dictate, readAloud, meetingScreenshot? }; inUse as validateSettings takes it.
// -> { hotkeys: what to save (absent when dictation's or reading's is wrong), errors: { "hotkeys.<name>": words } }.
function validateHotkeys(given, inUse = {}) {
  const errors = {};
  let hotkeys;
  const dictate = normalizeAccelerator(given?.dictate), readAloud = normalizeAccelerator(given?.readAloud);
  if (dictate.error) errors["hotkeys.dictate"] = dictate.error;
  if (readAloud.error) errors["hotkeys.readAloud"] = readAloud.error;
  if (!dictate.error && !readAloud.error) {
    if (dictate.value === readAloud.value) errors["hotkeys.readAloud"] = t("voice.settings.err.sameHotkeys");
    else hotkeys = { dictate: dictate.value, readAloud: readAloud.value };
  }

  // A meeting's screenshot key, which the recorder holds while it records (meetings/capture/shortcut.js).
  if (given?.meetingScreenshot !== undefined) {
    const shot = normalizeAccelerator(given.meetingScreenshot);
    if (shot.error) errors["hotkeys.meetingScreenshot"] = shot.error;
    else {
      const taken = [
        ["voice.settings.hotkey.dictate", dictate.value],
        ["voice.settings.hotkey.readAloud", readAloud.value],
        ["voice.task.edit", normalizeAccelerator(inUse.hotkeys?.editSelection).value],
        ["voice.task.ask", normalizeAccelerator(inUse.hotkeys?.ask).value],
        ["settings.general.hotkey", normalizeAccelerator(inUse.edge).value]
      ].find(([, value]) => value === shot.value);
      if (taken) errors["hotkeys.meetingScreenshot"] = t("voice.settings.err.hotkeyUsed", { name: t(taken[0]) });
      else hotkeys = { ...hotkeys, meetingScreenshot: shot.value };
    }
  }
  return { hotkeys, errors };
}

// Everything the Settings page sends is checked here; the page is not trusted to have offered only valid choices.
// inUse: { hotkeys: the saved ones, edge: the edge menu's as shown } - the screenshot key may be none of them.
function validateSettings(p, providers, inUse = {}) {
  const errors = {}, patch = {}, keys = {};
  if (!isObj(p)) return { patch, keys, errors: { form: t("errors.invalidData") } };
  const str = (v, max) => (typeof v === "string" && v.length <= max ? v.trim() : null);

  patch.tasks = {};
  for (const [task, spec] of Object.entries(TASKS)) {
    const own = isObj(p.tasks) ? p.tasks[task] : null, field = `tasks.${task}`;
    if (!isObj(own) || (own.provider !== spec.provider && !Object.keys(spec.models).includes(own.provider))) {
      errors[field] = t("voice.settings.err.provider");
      continue;
    }
    const models = {};
    for (const provider of Object.keys(spec.models)) {
      const m = str(own.models?.[provider] ?? "", 100); // empty = the default
      if (m === null || (m && !MODEL_RE.test(m))) errors[field] = t("voice.settings.err.model");
      else models[provider] = m;
    }
    patch.tasks[task] = { provider: own.provider, models };
  }

  const lang = str(p.language, 16);
  if (!lang || !/^(auto|[a-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/.test(lang)) errors.language = t("voice.settings.err.language");
  else patch.language = lang;

  if (typeof p.useClipboardPaste !== "boolean") errors.useClipboardPaste = t("voice.settings.err.value");
  else patch.useClipboardPaste = p.useClipboardPaste;

  const micId = str(p.microphoneDeviceId ?? "", 512), micName = str(p.microphoneName ?? "", 256);
  if (micId === null || micName === null) errors.microphone = t("voice.settings.err.mic");
  else Object.assign(patch, { microphoneDeviceId: micId, microphoneName: micName });

  const minutes = Number(p.maxRecordingMinutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) errors.maxRecordingMinutes = t("voice.settings.err.minutes", { min: 1, max: 60 });
  else patch.maxRecordingMinutes = minutes;

  // Gemini's voice, and those of the providers that came after it (settings.js); the page sends each one's.
  const voice = str(p.readAloudVoice ?? "", 40);
  if (voice === null || (voice && !/^[A-Za-z]+$/.test(voice))) errors.readAloudVoice = t("voice.settings.err.voice");
  else patch.readAloudVoice = voice || VOICES.Gemini[0];
  if (p.readAloudVoices !== undefined) {
    const others = Object.keys(VOICES).filter(name => name !== "Gemini");
    const given = isObj(p.readAloudVoices) ? others.map(name => [name, str(p.readAloudVoices[name] ?? "", 100)]) : [[null, null]];
    if (given.some(([, v]) => v === null || !VOICE_RE.test(v))) errors.readAloudVoice = t("voice.settings.err.voice");
    else patch.readAloudVoices = Object.fromEntries(given);
  }

  const keysOf = validateHotkeys(p.hotkeys, inUse);
  Object.assign(errors, keysOf.errors);
  if (keysOf.hotkeys) patch.hotkeys = keysOf.hotkeys;

  // Dictation mode, prompt language, key behaviour and dictionary (dictation-options.js).
  const dict = dictation.validate(p);
  Object.assign(patch, dict.patch);
  Object.assign(errors, dict.errors);
  // The built-in text sent back as it was shown is no text of the user's: stored empty, it follows the settings and
  // the app's later wording.
  if (patch.rewriteInstructions) {
    const shown = builtInFor(p);
    for (const [mode, text] of Object.entries(patch.rewriteInstructions)) if (text === shown[mode]) patch.rewriteInstructions[mode] = "";
  }

  // {set: "key"} replaces, {clear: true} removes; a provider that is absent keeps whatever is saved.
  for (const [provider, k] of Object.entries(isObj(p.apiKeys) ? p.apiKeys : {})) {
    if (!providers.includes(provider) || !isObj(k)) { errors.form = t("voice.settings.err.keyData"); continue; }
    if (k.clear === true) { keys[provider] = { clear: true }; continue; }
    const value = str(k.set, 512);
    if (!value) continue;
    if (!/^[\x21-\x7e]+$/.test(value)) errors[`apiKey.${provider}`] = t("voice.settings.err.keyChars");
    else keys[provider] = { value };
  }
  return { patch, keys, errors };
}

module.exports = { createVoiceWindows, normalizeAccelerator, validateSettings, validateHotkeys, validateLiveMode,
  liveModeState, saveLiveMode, autostartAnswer, setShortcut };
