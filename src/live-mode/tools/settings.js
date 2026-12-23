// Live Mode tools: the app's settings, its updates and the app itself (quit, the window, the command centre).
//
// The preferences are one table (PREFS): each key with the names it is spoken by in English and Bulgarian, its kind
// (a switch, one of a list, a text), where it is kept and whether changing it is asked about first. get_setting /
// set_setting go by that table alone: a name that is not in it is refused, a value is checked against what the app
// offers before anything is set, and what the app then holds is read back - a value it did not take is an error.
// Nothing else of the settings is ever read: no API key, token, password or pairing code is in the table, so none
// can come out of a tool.
//
// Kept in: "prefs" - deps.app.prefs (prefs.js get()/set(patch), which also lists the allowed values);
// "autostart" - deps.app.settings.autostart(on?) -> { supported, enabled };
// "network" - deps.app.settings.network() / saveNetwork(payload) (network.js state()/save(): the app's own check);
// "liveMode" - Live Mode's own settings, deps.app.settings.liveMode() / setLiveMode(patch): what its Settings tab
// reads and saves (voice/windows.js liveModeState / saveLiveMode), so a value is checked by the tab's own check and is
// in effect from the next conversation.
// An action the app's table (live-mode/app-actions.js) does not have yet is called by its name and guarded (need()).
//
// Asked first (risk "confirm"; confirmIf for set_setting): the proxy keys, clearing the scratchpads, installing an update, quitting, stopping
// everything and quitting. Clearing the dictation history is the voice area's (tools/voice.js clear_voice_history).
const { obj } = require("./index");
const themes = require("../../shared/themes");
const liveProtocol = require("../protocol");

const LANGUAGES = (() => { try { return Object.keys(require("../../i18n").LANGUAGES); } catch { return ["en", "bg"]; } })();
const PROXY_MODES = ["system", "direct", "manual", "pac"];
const ON = ["on", "yes", "true", "enable", "enabled", "show", "shown", "вкл", "включи", "включено", "включен", "включена", "да", "пусни", "покажи"];
const OFF = ["off", "no", "false", "disable", "disabled", "hide", "hidden", "изкл", "изключи", "изключено", "изключен", "изключена", "не", "спри", "скрий"];
// The Settings window's tabs by the names the tool takes -> the page's own (voice/ui/settings.html data-value).
const TABS = { general: "general", terminal: "paneTerminal", git: "paneGit", network: "network", computers: "nodes", models: "models",
  dictation: "dictation", dictionary: "dictionary", readaloud: "readaloud", meetings: "meetings", commands: "commands", livemode: "liveMode" };
const SHORTCUTS = ["dictate", "readAloud", "meetingScreenshot"];

const SESSION = { type: "string", minLength: 1, maxLength: 200, description: "A sessionId from list_sessions (or the session's title)" };
const words = s => String(s ?? "").toLowerCase().replace(/[_\-./]+/g, " ").replace(/[^\p{L}\p{N} ]+/gu, "").replace(/\s+/g, " ").trim();
const squash = s => words(s).replace(/ /g, "");
const iso = ms => (ms ? new Date(ms).toISOString() : null);

// ---------- the table ----------
// type: "boolean" | "enum" | "text" | "number". values(snapshot, live) - what the app accepts now (enum; live: Live
// Mode's settings as the app tells them, or null). says: spoken forms of a value -> the value. store: where it is
// kept. risk: "act" | "confirm". For the store "liveMode": field - the key that is saved, shown - the key it is read
// by (default field), toApp / fromApp - the value as the app has it.
const bool = (key, en, bg, more = {}) => ({ key, en, bg, type: "boolean", store: "prefs", risk: "act", ...more });
const oneOf = (key, en, bg, values, says = {}, more = {}) => ({ key, en, bg, type: "enum", values, says, store: "prefs", risk: "act", ...more });
const NEXT_TALK = "In effect from the next Live Mode conversation.";
const live = (key, en, bg, field, more) => ({ key, en, bg, store: "liveMode", field, risk: "act", ...more });
const PREFS = [
  oneOf("language", ["language", "interface language", "ui language"], ["език", "език на интерфейса"], () => LANGUAGES,
    { english: "en", английски: "en", bulgarian: "bg", български: "bg" }),
  oneOf("theme", ["theme", "colour theme", "color theme", "colours", "colors"], ["тема", "цветова тема", "цветове"],
    p => (Array.isArray(p?.themes) && p.themes.length ? p.themes.map(x => x.id) : themes.THEMES),
    { тъмна: "dark", тъмно: "dark", светла: "light", светло: "light", черна: "black", черно: "black", системна: "system", "като системата": "system", auto: "system", automatic: "system" }),
  bool("edgeHandle", ["edge handle", "edge menu handle", "handle"], ["дръжка", "дръжка на менюто", "дръжка на ръба"]),
  bool("autoUpdate", ["automatic updates", "auto update", "update automatically"], ["автоматични обновления", "автоматично обновяване"]),
  bool("autostart", ["start with windows", "autostart", "start at login", "launch at startup"], ["стартиране с windows", "автоматично стартиране", "стартирай с windows"], { store: "autostart" }),
  oneOf("sessionsIn", ["sessions open in", "where sessions open", "open sessions in"], ["къде се отварят сесиите", "сесиите се отварят в", "отваряне на сесии"],
    () => ["tabs", "windows"],
    { agentdeck: "tabs", "agentdeck terminals": "tabs", tab: "tabs", табове: "tabs", раздели: "tabs", "windows terminal": "windows", terminal: "windows", "уиндоус терминал": "windows" },
    { note: "tabs: AgentDeck's own terminals; windows: Windows Terminal" }),
  bool("newWindow", ["new window for each session", "new terminal window"], ["нов прозорец за всяка сесия", "нов прозорец"], { note: "In Windows Terminal: a window of its own, or a tab of the last one" }),
  bool("autoCompact", ["auto compact", "automatic compaction", "autopilot"], ["автоматично компактиране", "автопилот", "автоматично уплътняване"]),
  oneOf("autoCompactTokens", ["auto compact threshold", "compact at", "compaction size", "autopilot threshold"], ["праг за компактиране", "компактиране при"],
    p => p?.autoCompactSizes || [100000, 150000, 200000, 300000, 500000], {}, { number: "thousands" }),
  oneOf("terminalFontSize", ["terminal font size", "font size", "text size"], ["размер на шрифта", "шрифт на терминала", "размер на текста"],
    p => p?.terminalFontSizes || [11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24], {}, { number: "plain" }),
  oneOf("uiScale", ["interface scale", "ui scale", "window scale", "zoom"], ["мащаб", "мащаб на интерфейса", "увеличение"],
    p => p?.uiScales || [0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5], {}, { number: "percent" }),
  oneOf("editor", ["editor", "code editor"], ["редактор", "редактор на код"], p => p?.editors || ["vscode", "idea"],
    { "vs code": "vscode", "visual studio code": "vscode", code: "vscode", intellij: "idea", "intellij idea": "idea" }),
  oneOf("gitScope", ["git repositories", "git scope", "git panel shows"], ["git хранилища", "обхват на git", "хранилища в git панела"], p => p?.gitScopes || ["open", "all"],
    { "open terminals": "open", отворени: "open", "all projects": "all", всички: "all" }),
  oneOf("linksIn", ["links open in", "open links in", "where links open"], ["връзките се отварят в", "отваряне на връзки"], p => p?.linkTargets || ["system", "app"],
    { browser: "system", "system browser": "system", браузър: "system", браузъра: "system", agentdeck: "app", приложението: "app" }),
  bool("notify", ["notifications", "notify"], ["известия", "нотификации", "уведомления"]),
  bool("taskbarMonitor", ["taskbar strip", "taskbar monitor", "taskbar"], ["лента в лентата със задачи", "монитор в лентата със задачи", "лентата със задачи"]),
  bool("taskbarNet", ["taskbar network", "taskbar traffic"], ["мрежа в лентата", "трафик в лентата"]),
  bool("taskbarCpu", ["taskbar cpu", "taskbar processor"], ["процесор в лентата"]),
  bool("taskbarMemory", ["taskbar memory", "taskbar ram"], ["памет в лентата"]),
  bool("agentLoad", ["agent load", "session cpu and memory", "cpu and memory of sessions"], ["натоварване на агентите", "процесор и памет на сесиите"]),
  bool("dayView", ["day view", "my day", "day report"], ["дневен изглед", "моят ден", "изглед на деня"]),
  oneOf("proxyMode", ["proxy", "proxy mode", "network proxy"], ["прокси", "режим на проксито", "мрежово прокси"], () => PROXY_MODES,
    { none: "direct", "no proxy": "direct", "без прокси": "direct", директно: "direct", системно: "system", системното: "system", ръчно: "manual", script: "pac", скрипт: "pac" },
    { store: "network", field: "mode", risk: "confirm" }),
  { key: "proxyAddress", en: ["proxy address", "proxy server"], bg: ["адрес на проксито", "прокси сървър"], type: "text", store: "network", field: "proxy", risk: "confirm", sets: { mode: "manual" } },
  { key: "proxyPacUrl", en: ["proxy script", "pac url", "pac script"], bg: ["прокси скрипт", "pac адрес"], type: "text", store: "network", field: "pacUrl", risk: "confirm", sets: { mode: "pac" } },
  { key: "proxyBypass", en: ["proxy bypass", "no proxy for", "proxy exceptions"], bg: ["изключения за проксито", "без прокси за"], type: "text", store: "network", field: "bypass", risk: "confirm" },
  bool("proxyForTerminals", ["proxy for terminals", "terminals use the proxy"], ["прокси за терминалите", "терминалите ползват проксито"], { store: "network", field: "terminals", risk: "confirm" }),
  // Live Mode's own: the voice it speaks with, the language it starts in, standby, the end of a forgotten standby, the
  // time limit, the model behind it.
  live("liveVoice", ["assistant voice", "assistant's voice", "live mode voice", "voice of the assistant"], ["глас на асистента", "гласът на асистента", "глас на режима на живо"], "voice",
    { type: "enum", values: (_p, now) => now?.voices || [...liveProtocol.VOICES], says: {}, note: NEXT_TALK }),
  live("liveLanguage", ["assistant language", "reply language", "live mode language"], ["език на асистента", "език на отговорите", "език на режима на живо"], "language",
    { type: "enum", shown: "languageCode", values: (_p, now) => ["auto", ...(now?.languages || [["en"], ["bg"]]).map(x => x[0])],
      says: { automatic: "auto", "the one i speak": "auto", "follow me": "auto", автоматично: "auto", "този на който говоря": "auto", english: "en", английски: "en", bulgarian: "bg", български: "bg",
        spanish: "es", испански: "es", french: "fr", френски: "fr", german: "de", немски: "de", italian: "it", италиански: "it", portuguese: "pt", португалски: "pt", russian: "ru", руски: "ru",
        japanese: "ja", японски: "ja", chinese: "zh", китайски: "zh", turkish: "tr", турски: "tr" },
      toApp: v => (v === "auto" ? "" : v), fromApp: v => v || "auto", note: `auto: the language the user speaks. ${NEXT_TALK}` }),
  live("liveStandbySeconds", ["standby after", "standby", "standby timeout", "silence before standby"], ["готовност след", "готовност", "тишина преди готовност"], "idleTimeoutS",
    { type: "number", says: { never: 0, off: 0, no: 0, никога: 0, изключено: 0, не: 0 },
      note: `Seconds of silence before standby: ${liveProtocol.LIMITS.idleMin} to ${liveProtocol.LIMITS.idleMax}, or 0 for never. ${NEXT_TALK}` }),
  live("liveWakeSensitivity", ["wake sensitivity", "wake threshold", "speech threshold"], ["чувствителност", "чувствителност на събуждане", "праг за говор"], "vadThreshold",
    { type: "number", says: { high: 0.3, висока: 0.3, normal: 0.5, нормална: 0.5, low: 0.7, ниска: 0.7 },
      note: `0 to 1 - how sure the service must be that it hears speech to wake from standby: lower wakes on quieter speech, higher ignores more noise. ${NEXT_TALK}` }),
  live("liveTimeLimitMinutes", ["time limit", "live mode time limit", "conversation time limit"], ["ограничение по време", "времево ограничение", "лимит на разговора"], "maxMinutes",
    { type: "number", says: { none: 0, "no limit": 0, off: 0, never: 0, "без ограничение": 0, няма: 0, никога: 0 }, note: `Minutes after which Live Mode ends by itself; 0 for no limit. ${NEXT_TALK}` }),
  live("liveStandbyEndMinutes", ["end after standby", "standby end", "end standby after", "close after standby"], ["край след готовност", "край на готовността", "спиране след готовност"], "standbyEndMinutes",
    { type: "number", says: { never: 0, off: 0, no: 0, никога: 0, изключено: 0, не: 0 },
      note: `Minutes in standby (with standby off: without any activity) after which Live Mode ends, since standby is billed too: 1 to 60, or 0 for never. ${NEXT_TALK}` }),
  live("liveBackendModel", ["backend model", "live mode backend", "working model"], ["работен модел", "модел на асистента"], "backendModel",
    { type: "text", note: `The model that runs the tools, by its id (such as ${liveProtocol.DEFAULTS.backendModel}). ${NEXT_TALK}` })
];

// A preference by what was said: its key, or one of its names in either language; then a part of one, when only one
// fits. Anything else is refused with the keys there are.
function findPref(said) {
  const q = squash(said);
  if (!q) throw new Error("setting is required: a key from list_settings, or its name as the user said it.");
  const names = p => [p.key, ...p.en, ...p.bg].map(squash);
  const exact = PREFS.filter(p => names(p).includes(q));
  if (exact.length === 1) return exact[0];
  // Whole words only: "системата" must not find "тема".
  const w = ` ${words(said)} `, within = (a, b) => a.trim().length > 3 && b.includes(a);
  const part = PREFS.filter(p => [...p.en, ...p.bg].map(n => ` ${words(n)} `).some(n => within(w, n) || within(n, w)));
  if (part.length === 1) return part[0];
  if (part.length > 1) throw new Error(`Several settings match "${String(said).slice(0, 80)}": ${part.map(p => p.key).join(", ")}. Ask the user which one.`);
  throw new Error(`There is no setting "${String(said).slice(0, 80)}". The settings: ${PREFS.map(p => p.key).join(", ")}.`);
}

// What was said as a value of `pref`, checked against what the app accepts (`allowed`, for an enum) - or an Error.
function valueOf(pref, said, allowed) {
  const refuse = () => new Error(`${pref.key} cannot be ${JSON.stringify(typeof said === "string" ? said.slice(0, 80) : said)}. ` +
    (pref.type === "boolean" ? "It is on or off." : `Allowed: ${allowed.join(", ")}.`));
  if (pref.type === "boolean") {
    if (typeof said === "boolean") return said;
    const w = words(said);
    if (ON.includes(w)) return true;
    if (OFF.includes(w)) return false;
    throw refuse();
  }
  if (pref.type === "text") {
    if (typeof said !== "string" || !said.trim() || said.length > 2048) throw new Error(`${pref.key} takes a text.`);
    return said.trim();
  }
  if (pref.type === "number") {
    // A number as it was said ("15", "15 seconds", "0,4"), or a word the table knows ("never"). Its range is the
    // app's to check.
    if (typeof said === "number" && Number.isFinite(said)) return said;
    const w = words(said), named = Object.entries(pref.says || {}).find(([name]) => words(name) === w);
    if (named) return named[1];
    const n = typeof said === "string" ? parseFloat(said.trim().replace(",", ".")) : NaN;
    if (!Number.isFinite(n)) throw new Error(`${pref.key} takes a number.`);
    return n;
  }
  if (pref.number) {
    // "150", "150k", "150 thousand", "150 хиляди" for a size in tokens; "110", "110%" or 1.1 for a scale.
    const text = String(said).trim().toLowerCase().replace(",", ".");
    let n = typeof said === "number" ? said : parseFloat(text);
    if (!Number.isFinite(n)) throw refuse();
    if (pref.number === "thousands" && (n < 1000 || /k\b|thousand|хиляди|хил/.test(text))) n = n < 1000 ? n * 1000 : n;
    if (pref.number === "percent" && n > 10) n = Math.round(n) / 100;
    if (!allowed.includes(n)) throw refuse();
    return n;
  }
  if (typeof said !== "string") throw refuse();
  const w = words(said), q = squash(said);
  const hit = allowed.find(v => v === said) ?? allowed.find(v => squash(v) === q)
    ?? Object.entries(pref.says || {}).find(([name]) => squash(name) === q)?.[1]
    ?? Object.entries(pref.says || {}).find(([name]) => w.split(" ").includes(words(name)))?.[1];
  if (hit === undefined || !allowed.includes(hit)) throw refuse();
  return hit;
}

module.exports = deps => {
  const { app, t, find } = deps;
  const timing = { quitMs: deps.audioOnly ? deps.timing?.goodbyeMs ?? 8000 : 1500, ...(deps.timing || {}) };
  // From a phone (audioOnly) nobody is at the computer: AgentDeck is not started again from there, and the question a
  // meeting's recording asks before a quit would wait in a dialog nobody answers - so such a quit is refused, when it
  // is asked for and again after the yes. The goodbye comes first (quitMs).
  const GOODBYE = "AgentDeck closes in a few seconds and ends this conversation: say goodbye in one short sentence now, and call nothing else.";
  const byPhone = key => (deps.audioOnly ? `${key}Phone` : key);
  async function noRecording() {
    if (!deps.audioOnly || typeof deps.meetings?.state !== "function") return;
    const s = await deps.meetings.state().catch(() => null);
    if (["starting", "recording"].includes(s?.status?.phase)) throw new Error("A meeting is being recorded on the computer, and AgentDeck would ask there, where nobody is, before it closes. End the recording first (stop_meeting_recording saves it), then ask again. Nothing was done.");
  }
  const prefs = app?.prefs || deps.prefs;
  // An action of the app's table that may not be there yet (see the report of this area: where each one lives).
  const need = (group, fn) => {
    const f = app?.[group]?.[fn];
    if (typeof f !== "function") throw new Error(`That is not available here yet (app.${group}.${fn}).`);
    return f;
  };
  const snapshot = () => { if (!prefs?.get) throw new Error("The preferences are not available."); return prefs.get() || {}; };

  // What a preference is now. The proxy's: only what the table names - never the user name or the password.
  async function read(pref, cache = {}) {
    if (pref.store === "prefs") {
      const p = cache.prefs ??= snapshot();
      // notify: null until first saved, which counts as on (main.js isEnabled).
      return pref.key === "notify" ? p.notify !== false : p[pref.key];
    }
    if (pref.store === "autostart") {
      const s = cache.autostart ??= await need("settings", "autostart")();
      return s?.supported ? Boolean(s.enabled) : null;
    }
    if (pref.store === "liveMode") {
      const s = cache.liveMode ??= await need("settings", "liveMode")();
      if (!s?.settings) throw new Error("Live Mode's settings are not available.");
      return shownOf(pref, s.settings);
    }
    const n = cache.network ??= (await need("settings", "network")()) || {};
    return n[pref.field] ?? null;
  }
  // Live Mode's settings as the app tells them now, for the lists a value is checked against (null when it cannot).
  const liveNow = () => { try { const s = app?.settings?.liveMode?.(); return s && typeof s.then !== "function" ? s : null; } catch { return null; } };
  const shownOf = (pref, settings) => { const v = settings?.[pref.shown || pref.field]; return pref.fromApp ? pref.fromApp(v) : v ?? null; };
  const allowedOf = (pref, p) => (pref.type === "enum" ? pref.values(p, pref.store === "liveMode" ? liveNow() : null) : pref.type === "boolean" ? [true, false] : undefined);
  const describe = async (pref, cache) => {
    let value = null, unavailable;
    try { value = await read(pref, cache); } catch { unavailable = true; }
    return { key: pref.key, name: pref.en[0], value, allowed: pref.type === "enum" ? allowedOf(pref, cache.prefs) : undefined, kind: pref.type === "enum" ? undefined : pref.type,
      asksFirst: pref.risk === "confirm" || undefined, note: pref.note, unavailable };
  };
  // The checked value of a set_setting call (throws for an unknown key or a value the app does not take).
  const checked = (setting, value) => {
    const pref = findPref(setting);
    return { pref, value: valueOf(pref, value, pref.type === "enum" ? allowedOf(pref, pref.store === "prefs" ? snapshot() : null) : []) };
  };

  async function write(pref, value) {
    if (pref.store === "prefs") {
      const after = await prefs.set({ [pref.key]: value });
      const now = pref.key === "notify" ? after?.notify !== false : after?.[pref.key];
      if (now !== value) throw new Error(`The app did not take ${pref.key} = ${value} (it is ${now}). It may not be available on this system.`);
      return now;
    }
    if (pref.store === "autostart") {
      const s = await need("settings", "autostart")(value);
      if (!s?.supported) throw new Error("Starting with Windows can be set only in the installed app on Windows.");
      if (Boolean(s.enabled) !== value) throw new Error("The system did not take the change.");
      return Boolean(s.enabled);
    }
    if (pref.store === "liveMode") {
      // One key of Live Mode's settings, through the check its Settings tab has (a value out of range is refused there).
      const r = await need("settings", "setLiveMode")({ [pref.field]: pref.toApp ? pref.toApp(value) : value });
      if (!r?.ok) throw new Error(`${pref.key} cannot be ${JSON.stringify(value)}${r?.error ? `: ${String(r.error).slice(0, 300)}` : "."}${pref.note ? ` ${pref.note}` : ""}`);
      return r.settings ? shownOf(pref, r.settings) : value;
    }
    // The proxy: the saved settings with the one field changed, checked by the app's own validation (network.js
    // save). No password goes in: absent, the saved one is kept.
    const cur = (await need("settings", "network")()) || {};
    const payload = { mode: cur.mode, pacUrl: cur.pacUrl || "", proxy: cur.proxy || "", bypass: cur.bypass || "", username: cur.username || "", terminals: cur.terminals === true,
      ...(pref.sets || {}), [pref.field]: value };
    const r = await need("settings", "saveNetwork")(payload);
    if (!r?.ok) throw new Error(Object.values(r?.errors || {}).map(String).join(" ").slice(0, 400) || "The proxy settings were not saved.");
    return r.state?.[pref.field] ?? value;
  }

  // ---------- updates ----------
  const updateOf = s => (!s ? { supported: false } : {
    version: s.version, supported: s.supported !== false, automatic: s.auto, status: s.status, newVersion: s.next || null,
    downloadedPercent: s.status === "downloading" ? Math.round(s.percent || 0) : undefined, lastChecked: iso(s.checkedAt),
    error: s.error ? { during: s.error.during, reason: s.error.reason } : undefined
  });
  const updateState = async () => {
    const s = await app.updates.state();
    if (!s || s.supported === false) throw new Error(`Updates are not available in this build${s?.version ? ` (version ${s.version})` : ""}.`);
    return s;
  };
  const runningTerminals = () => { try { return find.terminals().filter(x => !x.node && !x.exited).length; } catch { return 0; } };

  return [
    // ---------- settings ----------
    { name: "list_settings", area: "settings", risk: "read", returnsUntrusted: false,
      description: "The app's settings the user can hear and change by voice: each key with its value now and, where it is one of a list, the allowed values. Use it when the user asks what can be set or how something is set and the key is not obvious. API keys, passwords and pairing codes are not here and cannot be read.",
      parameters: obj({}),
      async run() {
        const cache = {};
        try { cache.prefs = snapshot(); } catch {}
        return Promise.all(PREFS.map(p => describe(p, cache)));
      } },
    { name: "get_setting", area: "settings", risk: "read", returnsUntrusted: false,
      description: "How one setting is set now, by its key or by the name the user said, in English or Bulgarian (\"theme\", \"тема\", \"notifications\", \"известия\", \"where sessions open\", \"proxy\").",
      parameters: obj({ setting: { type: "string", minLength: 1, maxLength: 120, description: "A key from list_settings, or the setting's name as the user said it" } }, ["setting"]),
      async run({ setting }) {
        const cache = {}, d = await describe(findPref(setting), cache);
        if (d.unavailable) throw new Error(`${d.key} cannot be read here.`);
        return d;
      } },
    { name: "set_setting", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Changes one setting, at once: theme, language, start with Windows, where sessions open, notifications, automatic compaction (autopilot) and its threshold, font size, scale, editor, the taskbar strip, the day view, Live Mode's own (the assistant's voice and language, standby after so many seconds of silence, the time limit; in effect from the next conversation) and the rest of list_settings. The value is checked against what the app accepts; an unknown setting or value is refused. Proxy settings are asked about first. API keys and passwords cannot be set by voice: open_settings shows the window for them.",
      parameters: obj({
        setting: { type: "string", minLength: 1, maxLength: 120, description: "A key from list_settings, or the setting's name as the user said it" },
        value: { type: ["string", "number", "boolean"], description: "The new value: true/false (or on/off) for a switch, one of the allowed values otherwise" }
      }, ["setting", "value"]),
      confirmIf: ({ setting }) => findPref(setting).risk === "confirm",
      // The setting by its key and the value as the app would take it: what the user is asked about is what is set.
      resolve({ setting, value }) {
        const c = checked(setting, value);
        // Nothing is asked about what could not be done anyway.
        if (c.pref.store === "network") { need("settings", "network"); need("settings", "saveNetwork"); }
        return { key: c.pref.key, name: c.pref.en[0], value: c.value, asks: c.pref.risk === "confirm" };
      },
      confirmText: (_args, _deps, r) => t("liveMode.confirm.setProxy", { setting: r.name, value: String(r.value) }),
      async run({ setting, value }, ctx, r) {
        const c = r ? { pref: PREFS.find(p => p.key === r.key), value: r.value } : checked(setting, value);
        if (!c.pref) throw new Error("That setting is not known.");
        if (c.pref.risk === "confirm" && ctx?.confirmed !== true) throw new Error("That setting needs the user's yes. Call set_setting again so they are asked first.");
        const was = await read(c.pref).catch(() => null);
        const now = await write(c.pref, c.value);
        return { setting: c.pref.key, value: now, was, changed: was !== now,
          note: c.pref.key === "language" ? "The windows reload in the new language." : c.pref.store === "liveMode" ? NEXT_TALK : undefined };
      } },
    { name: "open_settings", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Opens the Settings window, on a tab when one is named: general, terminal, git, network, computers (pairing, phones), models (voice models and API keys), dictation, dictionary, readaloud, meetings, commands, livemode (Live Mode's own settings). For what cannot be set by voice (API keys, passwords, pairing).",
      parameters: obj({ tab: { type: "string", enum: Object.keys(TABS) } }),
      async run({ tab }) {
        if (await app.window.openSettings(tab ? TABS[tab] : "") === false) throw new Error("The Settings window is not available on this system.");
        return { opened: true, tab: tab || null };
      } },
    { name: "get_shortcuts", area: "settings", risk: "read", returnsUntrusted: false,
      description: "The keyboard shortcuts as set now: the edge menu's, dictation, read aloud, edit the selection, ask a question.",
      parameters: obj({}),
      async run() {
        const s = (await need("settings", "shortcuts")()) || {};
        return { menu: s.menu || null, dictate: s.dictate || null, readAloud: s.readAloud || null, editSelection: s.editSelection || null, ask: s.ask || null,
          voiceCommandByHolding: s.commandHold === true || undefined };
      } },
    { name: "set_shortcut", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Sets the keyboard shortcut of dictation, read aloud or the meeting screenshot, as keys joined with + (\"Control+Shift+Space\"). The app checks it: a modifier is needed, and a combination already in use is refused. Say the combination back to the user.",
      parameters: obj({ shortcut: { type: "string", enum: SHORTCUTS }, keys: { type: "string", minLength: 1, maxLength: 60, description: "Such as Control+Alt+D" } }, ["shortcut", "keys"]),
      async run({ shortcut, keys }) {
        const r = await need("settings", "setShortcut")(shortcut, keys.trim());
        if (r && r.ok === false) throw new Error(String(r.error || "The shortcut was not taken.").slice(0, 300));
        // warning: saved, but the system did not give the combination (another program holds it).
        return { shortcut, keys: (r && typeof r.value === "string" && r.value) || keys.trim(), note: (r && typeof r.warning === "string" && r.warning.slice(0, 300)) || undefined };
      } },
    { name: "set_keep_warm", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Switches \"Keep the cache warm\" on or off for a Claude session shown in a pane of AgentDeck on this computer. On, a short message is sent into the session shortly before its prompt cache would expire - each one is a real turn that counts towards the limits.",
      parameters: obj({ session: SESSION, on: { type: "boolean" } }, ["session", "on"]),
      async run({ session, on }) {
        const s = await find.session(session, "");
        if (s.agent !== "Claude") throw new Error("Only a Claude session's cache can be kept warm.");
        if (!s.term) throw new Error("That session is not open in an AgentDeck terminal. show_session brings it in.");
        await app.terminals.keepWarm(s.term, on);
        return { sessionId: s.id, keepWarm: on };
      } },
    { name: "get_scratchpads", area: "settings", risk: "read", returnsUntrusted: false,
      description: "How much disk space Claude Code's scratchpad folders take on this computer, and how much of it belongs to finished sessions (what clear_scratchpads would free).",
      parameters: obj({}),
      async run() {
        const r = await need("settings", "scanScratchpads")();
        if (!r?.supported) return { supported: false };
        const part = x => ({ megabytes: Math.round((x?.bytes || 0) / 1048576), folders: x?.folders || 0 });
        return { supported: true, total: part(r.total), finished: part(r.finished), running: part(r.running) };
      } },
    { name: "clear_scratchpads", area: "settings", risk: "confirm", returnsUntrusted: false,
      description: "Deletes the scratchpad folders of finished Claude sessions on this computer, for good. Those of running sessions are kept.",
      parameters: obj({}),
      async resolve() {
        const r = await need("settings", "scanScratchpads")();
        if (!r?.supported) throw new Error("There are no scratchpad folders on this computer.");
        if (!r.finished?.folders) throw new Error("There is nothing to clear: no finished session has a scratchpad folder.");
        return { count: r.finished.folders, megabytes: Math.round((r.finished.bytes || 0) / 1048576) };
      },
      confirmText: (_args, _deps, r) => t("liveMode.confirm.clearScratchpads", { count: r.count, megabytes: r.megabytes }),
      async run() {
        const r = (await need("settings", "clearScratchpads")()) || {};
        return { removed: r.removed || 0, megabytes: Math.round((r.bytes || 0) / 1048576), failed: r.failed || 0 };
      } },

    // ---------- updates ----------
    { name: "get_update_status", area: "settings", risk: "read", returnsUntrusted: false,
      description: "AgentDeck's version, and whether a newer one is available, downloading or ready to install (as of the last check).",
      parameters: obj({}),
      async run() { return updateOf(await app.updates.state()); } },
    { name: "check_for_update", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Asks now whether a newer version of AgentDeck is out. With automatic updates on, a new version starts downloading by itself.",
      parameters: obj({}),
      async run() {
        await updateState();
        return updateOf(await app.updates.check());
      } },
    { name: "download_update", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Downloads the newer version that a check found. It goes on in the background; get_update_status tells how far it is. Installing is install_update.",
      parameters: obj({}),
      async run() {
        const s = await updateState();
        if (s.status === "ready") return { ...updateOf(s), note: "It is downloaded already; install_update installs it." };
        if (!s.next) throw new Error("No newer version is known. check_for_update looks for one.");
        return updateOf(await app.updates.download());
      } },
    { name: "install_update", area: "settings", risk: "confirm", returnsUntrusted: false,
      description: "Installs the downloaded update: AgentDeck closes and starts again in the new version, which ends this conversation. AgentDeck's terminals keep running.",
      parameters: obj({}),
      async resolve() {
        await noRecording();
        const s = await updateState();
        if (s.status !== "ready") throw new Error(s.next ? `Version ${s.next} is not downloaded yet. download_update fetches it.` : "No update is waiting to be installed. check_for_update looks for one.");
        return { version: s.next || "" };
      },
      confirmText: (_args, _deps, r) => t(byPhone("liveMode.confirm.installUpdate"), { version: r.version }),
      async run(_args, _ctx, r) {
        await noRecording();
        const s = await updateState();
        if (s.status !== "ready") throw new Error("No update is waiting to be installed.");
        // The version the user said yes to, not one that came meanwhile.
        if (r && (s.next || "") !== r.version) throw new Error(`The update that waits is version ${s.next || "?"} now, not ${r.version || "?"} as when the user was asked. Ask anew.`);
        if (deps.audioOnly) {
          setTimeout(() => { Promise.resolve().then(() => app.updates.install()).catch(() => {}); }, timing.quitMs);
          return { installing: true, version: s.next || null, note: GOODBYE };
        }
        if (await app.updates.install() === false) throw new Error("The update could not be installed now.");
        return { installing: true, version: s.next || null, note: "AgentDeck restarts now." };
      } },

    // ---------- the app ----------
    { name: "quit_app", area: "settings", risk: "confirm", returnsUntrusted: false,
      description: "Quits AgentDeck. The terminals and sessions in it keep running and are there at the next start; this conversation ends.",
      parameters: obj({}),
      async resolve() { await noRecording(); return {}; },
      confirmText: () => t(byPhone("liveMode.confirm.quit")),
      async run() {
        await noRecording();
        // A moment later: the answer goes back first, so the goodbye can be said.
        setTimeout(() => { try { Promise.resolve(app.window.quit()).catch(() => {}); } catch {} }, timing.quitMs);
        return { quitting: true, ...(deps.audioOnly ? { note: GOODBYE } : {}) };
      } },
    { name: "stop_all_and_quit", area: "settings", risk: "confirm", returnsUntrusted: false,
      description: "Stops every terminal and session running in AgentDeck on this computer - for every device that has them open, turns in progress are lost - and quits AgentDeck. Only when the user asks to stop everything.",
      parameters: obj({}),
      async resolve() { await noRecording(); return { count: runningTerminals() }; },
      confirmText: (_args, _deps, r) => t(byPhone("liveMode.confirm.stopAllQuit"), { count: r.count }),
      async run() {
        await noRecording();
        const stopping = runningTerminals();
        // confirmed: the user said yes here, so the app's own system dialog is not shown again.
        setTimeout(() => { try { Promise.resolve(app.window.stopAllAndQuit({ confirmed: true })).catch(() => {}); } catch {} }, timing.quitMs);
        return { quitting: true, stopping, ...(deps.audioOnly ? { note: GOODBYE } : {}) };
      } },
    { name: "hide_window", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Hides AgentDeck's window; the app stays in the tray and the conversation goes on. show_window brings it back.",
      parameters: obj({}),
      async run() {
        await need("window", "hide")();
        return { hidden: true };
      } },
    { name: "open_command_centre", area: "settings", risk: "act", returnsUntrusted: false,
      description: "Opens the command centre - the Claude session that manages the other sessions - in a tab of AgentDeck's window.",
      parameters: obj({}),
      async run() {
        await app.centre.open();
        return { opened: true };
      } }
  ];
};
module.exports.PREFS = PREFS;
module.exports.findPref = findPref;
module.exports.valueOf = valueOf;
module.exports.TABS = TABS;
