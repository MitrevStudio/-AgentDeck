// Live Mode's tools for the settings, the updates and the app (tools/settings.js) and for usage, limits, the day,
// the search and the agent setup (tools/usage.js), through the real toolbox with fakes for the host and the app:
// the preference table (names in both languages, values checked, unknown ones refused), what is asked first,
// that nothing secret comes out, and that the answers are short. Invented names only.
const assert = require("node:assert/strict");
const { createToolbox, unwrapUntrusted } = require("../src/live-mode/tools");
const settingsTools = require("../src/live-mode/tools/settings");
const themes = require("../src/shared/themes");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
const SECRETS = ["sk-test-NEVER-SHOWN-1234567890", "hunter2-proxy-password", "PAIR-CODE-9999", "proxyuser"];
const NOW = new Date(2026, 4, 20, 15, 0, 0).getTime(); // a Wednesday afternoon, local time
const pad = v => String(v).padStart(2, "0");
const dayBack = n => { const d = new Date(NOW - n * 86400000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

function rig({ settings = true, win32 = true } = {}) {
  let at = NOW;
  const calls = [];
  const state = { language: "en", theme: "dark", edgeHandle: true, autoUpdate: true, newWindow: true, sessionsIn: "tabs", autoCompact: false, autoCompactTokens: 150000,
    dayView: false, notify: null, terminalFontSize: 16, uiScale: 1, editor: "vscode", gitScope: "open", linksIn: "system", taskbarMonitor: false, taskbarNet: true,
    taskbarCpu: true, taskbarMemory: true, agentLoad: true };
  // What prefs.js does: a value it does not know is ignored; the snapshot carries the lists - and, here, things a
  // tool must never pass on.
  const lists = { themes: themes.THEMES.map(id => ({ id, group: "app" })), terminalFontSizes: [11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24], uiScales: [0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5],
    autoCompactSizes: [100000, 150000, 200000, 300000, 500000], editors: ["vscode", "idea"], gitScopes: ["open", "all"], linkTargets: ["system", "app"] };
  const accepts = { language: ["en", "bg"], theme: themes.THEMES, sessionsIn: ["windows", "tabs"], autoCompactTokens: lists.autoCompactSizes, terminalFontSize: lists.terminalFontSizes,
    uiScale: lists.uiScales, editor: lists.editors, gitScope: lists.gitScopes, linksIn: lists.linkTargets };
  const prefs = {
    get: () => ({ ...state, ...lists, apiKey: SECRETS[0], pairingCode: SECRETS[2] }),
    set: async patch => {
      calls.push(["prefs.set", patch]);
      for (const [k, v] of Object.entries(patch)) {
        if (k === "taskbarMonitor" && !win32) continue;
        if (accepts[k] ? accepts[k].includes(v) : typeof v === "boolean" && k in state) state[k] = v;
      }
      return prefs.get();
    }
  };
  const net = { mode: "system", pacUrl: "", proxy: "", bypass: "<local>", username: SECRETS[3], terminals: false, hasPassword: true, password: SECRETS[1] };
  const update = { supported: true, version: "9.1.0", auto: true, status: "none", next: null, percent: 0, checkedAt: NOW - 60000, error: null };
  let autostart = false;
  const live = { voice: "marin", backendModel: "gpt-6-luna", idleTimeoutS: 30, vadThreshold: 0.5, maxMinutes: 60, languageCode: "" };
  const liveState = () => ({ settings: { ...live, activeUsdPerMinute: 0.05, standbyUsdPerMinute: 0.02 }, voices: ["alloy", "cedar", "marin"], backends: ["gpt-6-luna"],
    languages: [["bg", "Български"], ["en", "English"]], idle: { min: 5, max: 60 }, hasKey: true, shortcut: "Ctrl+Shift+L" });
  const terms =[{ id: "term-aaaa1111", node: "", title: "Build", cwd: "/work/orchard", agent: "Claude", sessionId: "s-orchard-1", exited: false },
    { id: "term-bbbb2222", node: "", title: "Shell", cwd: "/work/orchard", exited: false }, { id: "term-cccc3333", node: "", title: "Old", cwd: "/work/lantern", exited: true }];
  const app = {
    prefs,
    projects: { isOwnFolder: () => false },
    terminals: { view: () => ({ terminals: terms, tabs: {} }), keepWarm: (id, on) => { calls.push(["keepWarm", id, on]); return on; } },
    remote: { nodes: () => [] },
    window: { openSettings: pane => { calls.push(["openSettings", pane]); return true; }, quit: () => calls.push(["quit"]), stopAllAndQuit: o => calls.push(["stopAllAndQuit", o]),
      hide: () => calls.push(["hide"]) },
    updates: { state: () => ({ ...update }), check: async () => { calls.push(["check"]); return { ...update }; }, download: async () => { calls.push(["download"]); update.status = "downloading"; return { ...update }; },
      install: () => { calls.push(["install"]); return true; } },
    centre: { open: async () => { calls.push(["centre.open"]); return true; } },
    settings: !settings ? undefined : {
      autostart: on => { if (typeof on === "boolean") { calls.push(["autostart", on]); autostart = on; } return { supported: win32, enabled: autostart }; },
      network: () => ({ ...net }),
      saveNetwork: async p => {
        calls.push(["saveNetwork", p]);
        if (p.mode === "manual" && !/^[\w.-]+:\d+$/.test(p.proxy)) return { ok: false, errors: { "net.proxy": "The proxy's address is not valid." } };
        Object.assign(net, p);
        return { ok: true, state: { ...net }, warnings: {} };
      },
      shortcuts: () => ({ menu: "Alt + `", dictate: "Ctrl + Shift + Space", readAloud: "Ctrl + Shift + R", editSelection: "", ask: "", commandHold: false }),
      setShortcut: (name, keys) => { calls.push(["setShortcut", name, keys]); return /\+/.test(keys) ? { ok: true, value: keys } : { ok: false, error: "A modifier is needed." }; },
      // Live Mode's own, as voice/windows.js liveModeState / saveLiveMode answer: the tab's check refuses what is out of range.
      liveMode: () => liveState(),
      setLiveMode: async patch => {
        calls.push(["setLiveMode", patch]);
        const [[k, v]] = Object.entries(patch);
        const fits = { voice: x => typeof x === "string", backendModel: x => /^[A-Za-z0-9][\w.:-]*$/.test(x), idleTimeoutS: x => x === 0 || (Number.isInteger(x) && x >= 5 && x <= 60),
          vadThreshold: x => x >= 0 && x <= 1, maxMinutes: x => Number.isInteger(x) && x >= 0 && x <= 1440, language: x => ["", "en", "bg"].includes(x) }[k];
        if (!fits || !fits(v)) return { ok: false, error: "The value is not valid." };
        live[k === "language" ? "languageCode" : k] = v;
        return { ok: true, ...liveState(), warning: "" };
      },
      scanScratchpads: async () => ({ supported: true, dir: "/home/someone/secret-dir", total: { bytes: 300 * 1048576, folders: 9 }, finished: { bytes: 200 * 1048576, folders: 6 }, running: { bytes: 100 * 1048576, folders: 3 } }),
      clearScratchpads: async () => { calls.push(["clearScratchpads"]); return { removed: 6, bytes: 200 * 1048576, failed: 0 }; }
    }
  };

  // ---------- the host: two projects, three sessions, usage rows over ten days ----------
  const sessions = [
    { agent: "Claude", id: "s-orchard-1", cwd: "/work/orchard", title: "Sort the apple crates", prompt: "sort them", updatedAt: NOW - 1000, file: "/t/1.jsonl" },
    { agent: "Claude", id: "s-orchard-2", cwd: "/work/orchard/api", title: "Count the pears", prompt: "count", updatedAt: NOW - 5000, file: "/t/2.jsonl" },
    { agent: "Codex", id: "s-lantern-1", cwd: "/work/lantern", title: "Trim the wick", prompt: "trim", updatedAt: NOW - 9000, file: "/t/3.jsonl" }
  ];
  const registry = { projects: [{ name: "Orchard", path: "/work/orchard" }, { name: "Lantern", path: "/work/lantern" }], groups: [] };
  const rows = [];
  for (let d = 0; d < 10; d++) {
    rows.push([0, dayBack(d), 0, 1000, 500, 200, 300, 1.5, 4]);       // Orchard, Claude, model A: 2000 tokens, $1.50 a day
    rows.push([1, dayBack(d), 1, 100, 100, 0, 0, 0.25, 1]);           // Orchard, Claude, model B: 200 tokens, $0.25
    rows.push([2, dayBack(d), 2, 400, 100, 0, 0, null, 2]);           // Lantern, Codex, unpriced: 500 tokens
  }
  const usage = { models: ["model-a", "model-b", "model-c"], rows, prices: { asOf: "2026-05-01" },
    sessions: [
      { key: "Claude:s-orchard-1", cwd: "/work/orchard", title: "Sort the apple crates", context: { tokens: 120000, window: 200000, percent: null, status: "reported", model: "model-a", exact: false, at: NOW - 2000, warmUntil: NOW + 200000 } },
      { key: "Claude:s-orchard-2", cwd: "/work/orchard/api", title: "Count the pears", context: { tokens: null, window: 0, status: "pending", at: NOW } },
      { key: "Codex:s-lantern-1", cwd: "/work/lantern", title: "Trim the wick", context: null }
    ] };
  const limits = { providers: {
    claude: { installed: true, plan: "max", error: "", at: NOW, checkedAt: NOW, accessToken: SECRETS[0],
      windows: [{ key: "five_hour", util: 41.6, resetsAt: NOW + 3600000, elapsedPct: 80, fullAt: 0, runsOut: false }, { key: "seven_day", util: 88, resetsAt: NOW + 86400000, fullAt: NOW + 7200000, runsOut: true }],
      scoped: [{ name: "Big Model", util: 12, resetsAt: NOW + 86400000 }] },
    codex: { installed: false, at: 0, checkedAt: 0, error: "", windows: [] } } };
  const long = "lorem ipsum ".repeat(400);
  const host = {
    sessions: { norm: p => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(), data: async () => ({ sessions, registry }) },
    liveSessions: async () => [{ agent: "Claude", id: "s-orchard-1", cwd: "/work/orchard", status: "idle", term: "term-aaaa1111" }],
    usage: { get: () => usage, refresh: async o => { calls.push(["usage.refresh", o]); return { ...usage, at: NOW }; } },
    limits: { get: () => limits, refresh: async force => { calls.push(["limits.refresh", force]); return limits; } },
    search: { query: async q => { calls.push(["search", q]); return Array.from({ length: 30 }, (_, i) => ({ key: i % 2 ? "Codex:s-lantern-1" : "Claude:s-orchard-1", snippet: `${long} \u0002pears\u0003 ${long}` })); } }
  };
  const links = { nodes: () => [], self: () => ({ id: "self", name: "desk" }), online: () => false, call: async () => { throw new Error("no link"); } };
  const dayRep = { date: dayBack(0), minutes: 185, groups: Array.from({ length: 12 }, (_, i) => ({ key: `project:P${i}`, ticket: i === 0 ? "ORCH-12" : "", project: `P${i}`, minutes: 100 - i,
    sessions: [{ title: `${long} ${i}`, prompts: ["a prompt"], spans: [] }, { title: "", prompts: ["second prompt"], spans: [] }] })) };
  const day = {
    reportAsync: async a => { calls.push(["day.report", a.date, a.sessions.length, a.projects.length]); return { ...dayRep, date: a.date }; },
    findClaude: () => ({ file: "claude", pre: [] }),
    summarize: async (rep, o) => { calls.push(["day.summarize", rep.date, o.language]); return "Sorted the crates. ".repeat(600); }
  };
  const readAgentSetup = async (dir, o) => {
    calls.push(["agentSetup", dir, o.home]);
    const mcp = (name, level) => ({ kind: "mcp", name, description: "A server", level, file: "/x/.mcp.json", command: `run --token=${SECRETS[0]}`, env: { API_KEY: SECRETS[0] }, url: `https://example.invalid/?key=${SECRETS[0]}` });
    return { dir, at: NOW, agents: [
      { agent: "Claude", project: [{ kind: "skill", name: "prune", description: long, level: "project", file: "/x/a" }, mcp("crates", "project")],
        global: [...Array.from({ length: 50 }, (_, i) => ({ kind: "skill", name: `skill-${i}`, description: "d", level: "user", file: "/y" })), mcp("orchard-db", "user")] },
      { agent: "Codex", project: [], global: [{ kind: "command", name: "plant", description: "", level: "user" }] }
    ] };
  };
  const toolbox = createToolbox({ host, links, app, t, now: () => at, day, readAgentSetup, home: "/home/nobody", timing: { quitMs: 0 } }, { areas: ["core", "settings", "usage"] });
  const turn = () => { at += 1000; return at; };
  // A confirm tool, asked and then confirmed with the Yes button of that confirmation's own card.
  const confirmed = async (name, args) => {
    const asked = await toolbox.call(name, args);
    assert.ok(asked.needs_confirmation, `${name} asks first: ${JSON.stringify(asked)}`);
    turn();
    assert.equal(toolbox.confirmations.clickYes(asked.needs_confirmation.id), true);
    const done = await toolbox.call("confirm_action", { id: asked.needs_confirmation.id });
    return { asked: asked.needs_confirmation, done: done.ok ? { ...done, result: unwrapUntrusted(done.result) } : done };
  };
  return { toolbox, calls, state, net, update, app, live, confirmed, pass: ms => { at += ms; } };
}
const noSecrets = (value, what) => { const json = JSON.stringify(value); for (const s of SECRETS) assert.ok(!json.includes(s), `${what} holds no secret (${s.slice(0, 6)}…)`); };
// A result as the tool made it: the envelope of outside text taken off.
const ok = async (toolbox, name, args) => { const r = await toolbox.call(name, args); assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`); return unwrapUntrusted(r.result); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- loading, risks ----------
test("both areas load through createToolbox with the right risks", () => {
  const { toolbox } = rig();
  const risks = Object.fromEntries(toolbox.describe().filter(x => x.area !== "core").map(x => [x.name, x.conditional ? `${x.risk}+confirmIf` : x.risk]));
  assert.deepEqual(risks, {
    list_settings: "read", get_setting: "read", set_setting: "act+confirmIf", open_settings: "act", get_shortcuts: "read", set_shortcut: "act", set_keep_warm: "act",
    get_scratchpads: "read", clear_scratchpads: "confirm",
    get_update_status: "read", check_for_update: "act", download_update: "act", install_update: "confirm",
    quit_app: "confirm", stop_all_and_quit: "confirm", hide_window: "act", open_command_centre: "act",
    get_usage: "read", refresh_usage: "read", get_limits: "read", get_day_report: "read", summarize_day: "act", search_sessions: "read", get_agent_setup: "read", get_session_context: "read"
  });
  assert.deepEqual(toolbox.areas(), ["core", "settings", "usage"]);
  for (const x of toolbox.list()) {
    assert.equal(x.parameters.additionalProperties, false);
    assert.ok(x.description.length > 20 && x.description.length < 1100, `${x.name}: a description of a fair length`);
  }
  assert.match(toolbox.list().find(x => x.name === "summarize_day").description, /spends tokens/);
});

// ---------- the preference table ----------
test("the table: every key once, names in both languages, proxy keys asked first, themes from shared/themes.js", () => {
  const { PREFS, findPref } = settingsTools;
  assert.equal(new Set(PREFS.map(p => p.key)).size, PREFS.length);
  for (const p of PREFS) {
    assert.ok(p.en.length && p.bg.length, `${p.key} has English and Bulgarian names`);
    assert.ok(p.bg.every(n => /[а-я]/i.test(n)), `${p.key}: the Bulgarian names are Bulgarian`);
    assert.ok(["boolean", "enum", "text", "number"].includes(p.type) && ["act", "confirm"].includes(p.risk));
    // Every name leads back to its own key, in either language.
    for (const name of [p.key, ...p.en, ...p.bg]) assert.equal(findPref(name).key, p.key, `"${name}"`);
    assert.ok(!/key|token|password|secret|code/i.test(p.key.replace("autoCompactTokens", "")), `${p.key} is no secret`);
  }
  assert.deepEqual(PREFS.filter(p => p.risk === "confirm").map(p => p.key), ["proxyMode", "proxyAddress", "proxyPacUrl", "proxyBypass", "proxyForTerminals"]);
  assert.deepEqual(PREFS.find(p => p.key === "theme").values(null), themes.THEMES);
});

test("a spoken name finds its setting in English and in Bulgarian; an unknown one is refused", async () => {
  const { toolbox } = rig();
  for (const [said, key] of [["theme", "theme"], ["Тема", "theme"], ["the colour theme", "theme"], ["език", "language"], ["Language", "language"], ["известия", "notifications"],
    ["notifications", "notifications"], ["where sessions open", "sessions open in"], ["къде се отварят сесиите", "sessions open in"], ["автопилот", "auto compact"],
    ["auto-compact", "auto compact"], ["start with Windows", "start with windows"], ["автоматично стартиране", "start with windows"], ["размер на шрифта", "terminal font size"],
    ["прокси", "proxy"], ["terminalFontSize", "terminal font size"]]) {
    assert.equal((await ok(toolbox, "get_setting", { setting: said })).name, key, said);
  }
  for (const said of ["apiKey", "api key", "openai key", "pairing code", "парола", "password", "стартирай със системата нещо", "xyz"]) {
    const r = await toolbox.call("get_setting", { setting: said });
    assert.equal(r.ok, false, said);
    assert.match(r.error, /There is no setting/);
  }
  const r = await toolbox.call("set_setting", { setting: "telemetry", value: true });
  assert.match(r.error, /There is no setting "telemetry"/);
});

test("set_setting takes the values the app accepts, as said, and refuses the rest before anything is set", async () => {
  const { toolbox, calls, state } = rig();
  const set = (setting, value) => ok(toolbox, "set_setting", { setting, value });
  assert.deepEqual(await set("theme", "tokyo night"), { setting: "theme", value: "tokyo-night", was: "dark", changed: true });
  assert.equal((await set("тема", "светла")).value, "light");
  assert.equal((await set("theme", "Solarized Dark")).value, "solarized-dark");
  assert.equal((await set("език", "български")).value, "bg");
  assert.match((await set("language", "English")).note, /reload/);
  assert.equal((await set("notifications", "off")).value, false);
  assert.equal((await set("известия", "включи")).value, true);
  assert.equal((await set("dayView", true)).value, true);
  assert.equal((await set("where sessions open", "Windows Terminal")).value, "windows");
  assert.equal((await set("sessionsIn", "agentdeck")).value, "tabs");
  assert.equal((await set("autopilot", "on")).value, true);
  assert.equal((await set("auto compact threshold", "200k")).value, 200000);
  assert.equal((await set("праг за компактиране", 300)).value, 300000);
  assert.equal((await set("autoCompactTokens", 500000)).value, 500000);
  assert.equal((await set("font size", 18)).value, 18);
  assert.equal((await set("zoom", "120%")).value, 1.2);
  assert.equal((await set("uiScale", 1.1)).value, 1.1);
  assert.equal((await set("editor", "IntelliJ")).value, "idea");
  assert.equal((await set("links open in", "browser")).value, "system");
  assert.equal(state.theme, "solarized-dark");
  assert.equal(state.autoCompactTokens, 500000);

  const before = calls.length;
  for (const [setting, value, why] of [["theme", "neon-pink", /theme cannot be "neon-pink". Allowed: system, dark/], ["language", "klingon", /Allowed: /], ["font size", 19, /Allowed: 11, 12/],
    ["zoom", 3, /Allowed/], ["notifications", "maybe", /on or off/], ["autoCompactTokens", 123456, /Allowed/], ["sessionsIn", true, /Allowed: tabs, windows/], ["editor", "", /Allowed/]]) {
    const r = await toolbox.call("set_setting", { setting, value });
    assert.equal(r.ok, false, `${setting} = ${value}`);
    assert.match(r.error, why);
  }
  assert.equal(calls.length, before, "nothing reached the app");
  assert.match((await toolbox.call("set_setting", { setting: "theme", value: ["dark"] })).error, /value must be string or number or boolean/);
  assert.match((await toolbox.call("set_setting", { setting: "theme" })).error, /value is required/);
});

test("a value the app itself does not take is an error, not a quiet success", async () => {
  const { toolbox } = rig({ win32: false });
  const r = await toolbox.call("set_setting", { setting: "taskbar strip", value: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /did not take taskbarMonitor/);
  const a = await toolbox.call("set_setting", { setting: "autostart", value: true });
  assert.match(a.error, /only in the installed app on Windows/);
});

test("Live Mode's own settings: read and set as said, checked by the app, in effect from the next conversation", async () => {
  const { toolbox, calls, live } = rig();
  const set = (setting, value) => ok(toolbox, "set_setting", { setting, value });
  assert.deepEqual(await ok(toolbox, "get_setting", { setting: "assistant's voice" }),
    { key: "liveVoice", name: "assistant voice", value: "marin", allowed: ["alloy", "cedar", "marin"], note: "In effect from the next Live Mode conversation." });
  assert.deepEqual(await set("гласът на асистента", "Cedar"), { setting: "liveVoice", value: "cedar", was: "marin", changed: true, note: "In effect from the next Live Mode conversation." });
  assert.equal((await set("standby after", "15 seconds")).value, 15);
  assert.equal((await set("готовност след", 20)).value, 20);
  assert.equal((await set("standby", "never")).value, 0);
  assert.equal((await set("time limit", "no limit")).value, 0);
  assert.equal((await set("ограничение по време", 45)).value, 45);
  assert.equal((await set("wake sensitivity", "0,4")).value, 0.4);
  assert.equal((await set("чувствителност", "висока")).value, 0.3);
  assert.equal((await set("assistant language", "български")).value, "bg");
  assert.equal((await set("език на асистента", "auto")).value, "auto");
  assert.equal((await set("backend model", "gpt-6-sol")).value, "gpt-6-sol");
  assert.deepEqual(live, { voice: "cedar", backendModel: "gpt-6-sol", idleTimeoutS: 0, vadThreshold: 0.3, maxMinutes: 45, languageCode: "" });
  // The language goes to the app as its code, "" for the one the user speaks.
  assert.deepEqual(calls.filter(c => c[0] === "setLiveMode" && "language" in c[1]).map(c => c[1]), [{ language: "bg" }, { language: "" }]);

  // What the list does not have never reaches the app; what the app's own check refuses is an error with the range.
  const before = calls.length;
  assert.match((await toolbox.call("set_setting", { setting: "liveVoice", value: "robot" })).error, /liveVoice cannot be "robot". Allowed: alloy, cedar, marin/);
  assert.match((await toolbox.call("set_setting", { setting: "assistant language", value: "klingon" })).error, /Allowed: auto, bg, en/);
  assert.match((await toolbox.call("set_setting", { setting: "standby", value: "soon" })).error, /takes a number/);
  assert.equal(calls.length, before);
  assert.match((await toolbox.call("set_setting", { setting: "standby after", value: 300 })).error, /liveStandbySeconds cannot be 300: The value is not valid\. Seconds of silence before standby: 5 to 60, or 0 for never/);
  assert.equal(live.idleTimeoutS, 0);
  await ok(toolbox, "open_settings", { tab: "livemode" });
  assert.deepEqual(calls.at(-1), ["openSettings", "liveMode"]);
});

test("start with Windows goes through the app's autostart", async () => {
  const { toolbox, calls } = rig();
  assert.equal((await ok(toolbox, "get_setting", { setting: "autostart" })).value, false);
  assert.deepEqual(await ok(toolbox, "set_setting", { setting: "стартиране с Windows", value: "да" }), { setting: "autostart", value: true, was: false, changed: true });
  assert.deepEqual(calls.filter(c => c[0] === "autostart"), [["autostart", true]]);
});

test("the proxy is asked about first, checked by the app, and never tells the user name or the password", async () => {
  const { toolbox, calls, net, confirmed } = rig();
  const asked = await toolbox.call("set_setting", { setting: "proxy", value: "no proxy" });
  assert.equal(asked.ok, false);
  assert.equal(asked.needs_confirmation.text, 'liveMode.confirm.setProxy {"setting":"proxy","value":"direct"}');
  assert.equal(net.mode, "system", "nothing changed before the yes");
  // A wrong value is refused before anything is asked.
  assert.match((await toolbox.call("set_setting", { setting: "proxy", value: "tunnel" })).error, /Allowed: system, direct, manual, pac/);

  const { done } = await confirmed("set_setting", { setting: "proxy address", value: "proxy.example.invalid:8080" });
  assert.deepEqual(done, { ok: true, result: { setting: "proxyAddress", value: "proxy.example.invalid:8080", was: "", changed: true } });
  assert.equal(net.mode, "manual");
  const sent = calls.find(c => c[0] === "saveNetwork")[1];
  assert.equal(sent.password, undefined, "no password goes in: the saved one is kept");
  const bad = await confirmed("set_setting", { setting: "адрес на проксито", value: "not an address" });
  assert.deepEqual(bad.done, { ok: false, error: "The proxy's address is not valid." });
  await confirmed("set_setting", { setting: "прокси за терминалите", value: true });
  assert.equal(net.terminals, true);

  noSecrets([await ok(toolbox, "list_settings", {}), await ok(toolbox, "get_setting", { setting: "proxy" }), done, asked], "the proxy's answers");
});

test("no tool of the two areas lets a secret out", async () => {
  const { toolbox } = rig();
  const all = [];
  for (const [name, args] of [["list_settings", {}], ["get_shortcuts", {}], ["get_scratchpads", {}], ["get_update_status", {}], ["get_limits", {}], ["get_usage", { by: "session" }],
    ["get_agent_setup", { project: "Orchard" }], ["get_agent_setup", { project: "Orchard", kind: "mcp" }], ["search_sessions", { query: "pears" }]]) all.push(await ok(toolbox, name, args));
  for (const p of settingsTools.PREFS) all.push(await ok(toolbox, "get_setting", { setting: p.key }));
  noSecrets(all, "the answers");
  const list = all[0];
  assert.equal(list.length, settingsTools.PREFS.length);
  assert.deepEqual(Object.keys(list[0]).sort(), ["allowed", "key", "name", "value"]);
  assert.ok(!JSON.stringify(all).includes("secret-dir"), "nor a folder of the user's");
  assert.equal(list.find(x => x.key === "notify").value, true, "not saved yet counts as on");
});

test("an action the app does not have yet is refused by its name", async () => {
  const { toolbox, app } = rig({ settings: false });
  for (const [name, args, fn] of [["get_shortcuts", {}, "settings.shortcuts"], ["get_scratchpads", {}, "settings.scanScratchpads"], ["clear_scratchpads", {}, "settings.scanScratchpads"],
    ["set_shortcut", { shortcut: "dictate", keys: "Control+D" }, "settings.setShortcut"], ["set_setting", { setting: "autostart", value: true }, "settings.autostart"],
    ["set_setting", { setting: "proxy", value: "direct" }, "settings.network"]]) {
    const r = await toolbox.call(name, args);
    assert.equal(r.ok, false, name);
    assert.ok(r.error.includes(`app.${fn}`), `${name}: ${r.error}`);
  }
  delete app.window.hide;
  assert.match((await toolbox.call("hide_window", {})).error, /app\.window\.hide/);
  // The rest of the list still reads: what cannot be read is marked.
  const list = await ok(toolbox, "list_settings", {});
  assert.equal(list.find(x => x.key === "autostart").unavailable, true);
  assert.equal(list.find(x => x.key === "theme").value, "dark");
});

// ---------- the window, shortcuts, keep-warm, disk ----------
test("open_settings opens the tab by the page's own name", async () => {
  const { toolbox, calls } = rig();
  await ok(toolbox, "open_settings", {});
  await ok(toolbox, "open_settings", { tab: "computers" });
  await ok(toolbox, "open_settings", { tab: "terminal" });
  assert.deepEqual(calls.filter(c => c[0] === "openSettings").map(c => c[1]), ["", "nodes", "paneTerminal"]);
  assert.match((await toolbox.call("open_settings", { tab: "secrets" })).error, /tab must be one of/);
});

test("shortcuts are read, and set only when the app takes them", async () => {
  const { toolbox } = rig();
  assert.deepEqual(await ok(toolbox, "get_shortcuts", {}), { menu: "Alt + `", dictate: "Ctrl + Shift + Space", readAloud: "Ctrl + Shift + R", editSelection: null, ask: null });
  assert.deepEqual(await ok(toolbox, "set_shortcut", { shortcut: "dictate", keys: "Control+Alt+D" }), { shortcut: "dictate", keys: "Control+Alt+D" });
  assert.deepEqual(await toolbox.call("set_shortcut", { shortcut: "dictate", keys: "D" }), { ok: false, error: "A modifier is needed." });
  assert.match((await toolbox.call("set_shortcut", { shortcut: "quit", keys: "Control+Q" })).error, /shortcut must be one of/);
});

test("keep the cache warm: a Claude session in an AgentDeck terminal only", async () => {
  const { toolbox, calls } = rig();
  assert.deepEqual(await ok(toolbox, "set_keep_warm", { session: "s-orchard-1", on: true }), { sessionId: "s-orchard-1", keepWarm: true });
  assert.deepEqual(calls.find(c => c[0] === "keepWarm"), ["keepWarm", "term-aaaa1111", true]);
  assert.match((await toolbox.call("set_keep_warm", { session: "s-orchard-2", on: true })).error, /not open in an AgentDeck terminal/);
  assert.match((await toolbox.call("set_keep_warm", { session: "s-lantern-1", on: true })).error, /Only a Claude session/);
});

test("clearing the scratchpads is asked first, with the real figures", async () => {
  const { toolbox, calls, confirmed } = rig();
  assert.deepEqual(await ok(toolbox, "get_scratchpads", {}), { supported: true, total: { megabytes: 300, folders: 9 }, finished: { megabytes: 200, folders: 6 }, running: { megabytes: 100, folders: 3 } });
  const a = await confirmed("clear_scratchpads", {});
  assert.equal(a.asked.text, 'liveMode.confirm.clearScratchpads {"count":6,"megabytes":200}');
  assert.deepEqual(a.done, { ok: true, result: { removed: 6, megabytes: 200, failed: 0 } });
  assert.equal(calls.filter(c => c[0] === "clearScratchpads").length, 1);
  // A yes without a turn of the user after the question is not one.
  const b = await toolbox.call("clear_scratchpads", {});
  assert.equal((await toolbox.call("confirm_action", { id: b.needs_confirmation.id }, { userTurnAt: 0 })).ok, false);
  assert.equal(calls.filter(c => c[0] === "clearScratchpads").length, 1);
});

// ---------- updates and the app ----------
test("updates: the state, a check, a download - and an install only of what is downloaded, asked first", async () => {
  const { toolbox, calls, update, confirmed } = rig();
  assert.deepEqual(await ok(toolbox, "get_update_status", {}), { version: "9.1.0", supported: true, automatic: true, status: "none", newVersion: null, lastChecked: new Date(NOW - 60000).toISOString() });
  await ok(toolbox, "check_for_update", {});
  assert.match((await toolbox.call("download_update", {})).error, /No newer version is known/);
  assert.match((await toolbox.call("install_update", {})).error, /No update is waiting/);
  update.status = "available"; update.next = "9.2.0";
  assert.match((await toolbox.call("install_update", {})).error, /9\.2\.0 is not downloaded yet/);
  assert.equal((await ok(toolbox, "download_update", {})).status, "downloading");
  update.status = "ready";
  const { asked, done } = await confirmed("install_update", {});
  assert.equal(asked.text, 'liveMode.confirm.installUpdate {"version":"9.2.0"}');
  assert.deepEqual(done.result, { installing: true, version: "9.2.0", note: "AgentDeck restarts now." });
  assert.deepEqual(calls.filter(c => ["check", "download", "install"].includes(c[0])).map(c => c[0]), ["check", "download", "install"]);
  update.supported = false;
  assert.match((await toolbox.call("check_for_update", {})).error, /not available in this build \(version 9\.1\.0\)/);
});

test("quitting is asked first; stop-all names how many terminals run and tells the app it was confirmed", async () => {
  const { toolbox, calls, confirmed } = rig();
  const q = await toolbox.call("quit_app", {});
  assert.equal(q.needs_confirmation.text, "liveMode.confirm.quit");
  assert.equal((await ok(toolbox, "cancel_action", { id: q.needs_confirmation.id })).cancelled, true);
  await sleep(10);
  assert.equal(calls.filter(c => c[0] === "quit").length, 0);
  const a = await confirmed("quit_app", {});
  assert.deepEqual(a.done, { ok: true, result: { quitting: true } });
  const b = await confirmed("stop_all_and_quit", {});
  assert.equal(b.asked.text, 'liveMode.confirm.stopAllQuit {"count":2}');
  assert.deepEqual(b.done.result, { quitting: true, stopping: 2 });
  await sleep(10);
  assert.deepEqual(calls.filter(c => c[0] === "quit" || c[0] === "stopAllAndQuit"), [["quit"], ["stopAllAndQuit", { confirmed: true }]]);
  await ok(toolbox, "hide_window", {});
  await ok(toolbox, "open_command_centre", {});
  assert.deepEqual(calls.slice(-2), [["hide"], ["centre.open"]]);
});

// ---------- usage ----------
test("usage: totals for a period, and the top rows per day, project, model, agent and session", async () => {
  const { toolbox } = rig();
  const week = await ok(toolbox, "get_usage", {});
  assert.deepEqual(week, { from: dayBack(6), to: dayBack(0), total: { tokens: 7 * 2700, costUsd: 12.25, replies: 49 }, pricesAsOf: "2026-05-01" });
  assert.deepEqual((await ok(toolbox, "get_usage", { period: "today" })).total, { tokens: 2700, costUsd: 1.75, replies: 7 });
  const y = await ok(toolbox, "get_usage", { period: "yesterday" });
  assert.deepEqual([y.from, y.to, y.total.tokens], [dayBack(1), dayBack(1), 2700]);
  assert.equal((await ok(toolbox, "get_usage", { period: "all" })).total.tokens, 27000);
  assert.equal((await ok(toolbox, "get_usage", { period: "month" })).total.tokens, 27000);
  assert.equal((await ok(toolbox, "get_usage", { from: dayBack(2), to: dayBack(1) })).total.tokens, 5400);

  const byProject = await ok(toolbox, "get_usage", { by: "project" });
  assert.deepEqual(byProject.rows, [{ project: "Orchard", tokens: 15400, costUsd: 12.25, replies: 35 }, { project: "Lantern", tokens: 3500, costUsd: null, replies: 14 }]);
  assert.deepEqual((await ok(toolbox, "get_usage", { by: "model", period: "today" })).rows.map(r => r.model), ["model-a", "model-b", "model-c"]);
  assert.deepEqual((await ok(toolbox, "get_usage", { by: "agent", period: "today" })).rows, [{ agent: "Claude", tokens: 2200, costUsd: 1.75, replies: 5 }, { agent: "Codex", tokens: 500, costUsd: null, replies: 2 }]);
  const bySession = await ok(toolbox, "get_usage", { by: "session", period: "today", limit: 2 });
  assert.deepEqual(bySession.rows[0], { sessionId: "s-orchard-1", agent: "Claude", title: "Sort the apple crates", project: "Orchard", tokens: 2000, costUsd: 1.5, replies: 4 });
  assert.equal(bySession.rows.length, 2);
  assert.equal(bySession.more, 1);
  const byDay = await ok(toolbox, "get_usage", { by: "day", period: "all", limit: 3 });
  assert.deepEqual(byDay.rows.map(r => r.day), [dayBack(0), dayBack(1), dayBack(2)]);
  assert.equal(byDay.more, 7);
  // One project's only (a part of its name will do).
  const one = await ok(toolbox, "get_usage", { project: "lantern", period: "today" });
  assert.deepEqual([one.project, one.total.tokens, one.total.costUsd], ["Lantern", 500, null]);
  assert.match((await toolbox.call("get_usage", { from: "yesterday" })).error, /at least 10 characters/);
  assert.match((await toolbox.call("get_usage", { from: "2026-13-99x" })).error, /at most 10|YYYY-MM-DD/);
  assert.match((await toolbox.call("get_usage", { from: dayBack(0), to: dayBack(3) })).error, /from must not be after to/);
  assert.match((await toolbox.call("get_usage", { period: "decade" })).error, /period must be one of/);
});

test("limits: each window in a few words, forced only when asked", async () => {
  const { toolbox, calls } = rig();
  const l = await ok(toolbox, "get_limits", {});
  assert.deepEqual(l.codex, { installed: false });
  assert.equal(l.claude.plan, "max");
  assert.deepEqual(l.claude.windows, [
    { window: "5 hours", usedPercent: 42, resets: new Date(NOW + 3600000).toISOString() },
    { window: "week", usedPercent: 88, resets: new Date(NOW + 86400000).toISOString(), runsOutBeforeReset: true, fullAt: new Date(NOW + 7200000).toISOString() }]);
  assert.deepEqual(l.claude.models, [{ model: "Big Model", usedPercent: 12, resets: new Date(NOW + 86400000).toISOString() }]);
  await ok(toolbox, "get_limits", { refresh: true });
  assert.deepEqual(calls.filter(c => c[0] === "limits.refresh"), [["limits.refresh", false], ["limits.refresh", true]]);
});

test("the day: the report is short and free; the summary is cut and runs Claude only when asked", async () => {
  const { toolbox, calls } = rig();
  const rep = await ok(toolbox, "get_day_report", {});
  assert.equal(rep.date, dayBack(0));
  assert.equal(rep.minutes, 185);
  assert.equal(rep.groups.length, 8);
  assert.equal(rep.more, 4);
  assert.deepEqual(Object.keys(rep.groups[0]), ["ticket", "project", "minutes", "sessions", "titles"]);
  assert.ok(rep.groups[0].titles.every(x => x.length <= 70));
  assert.deepEqual(rep.groups[1].titles.length, 2);
  assert.ok(JSON.stringify(rep).length < 4000, "a short answer");
  assert.equal(calls.filter(c => c[0] === "day.summarize").length, 0);
  assert.deepEqual(calls.find(c => c[0] === "day.report"), ["day.report", dayBack(0), 3, 2]);
  assert.equal((await ok(toolbox, "get_day_report", { date: "2026-05-18", limit: 2 })).groups.length, 2);
  assert.match((await toolbox.call("get_day_report", { date: "18.05.2026" })).error, /YYYY-MM-DD/);

  const sum = await ok(toolbox, "summarize_day", { date: "2026-05-18" });
  assert.equal(sum.summary.length, 4001);
  assert.deepEqual(calls.find(c => c[0] === "day.summarize"), ["day.summarize", "2026-05-18", "en"]);
});

test("the search answers with a few short hits", async () => {
  const { toolbox, calls } = rig();
  const r = await ok(toolbox, "search_sessions", { query: "  pears " });
  assert.deepEqual(calls.find(c => c[0] === "search"), ["search", "pears"]);
  assert.equal(r.found, 30);
  assert.equal(r.hits.length, 8);
  assert.deepEqual({ ...r.hits[0], snippet: "" }, { sessionId: "s-orchard-1", agent: "Claude", title: "Sort the apple crates", project: "Orchard", lastActivity: new Date(NOW - 1000).toISOString(), snippet: "" });
  assert.equal(r.hits[1].project, "Lantern");
  for (const h of r.hits) assert.ok(h.snippet.length <= 200 && !/[\u0002\u0003]/.test(h.snippet));
  assert.ok(JSON.stringify(r).length < 4000, "a short answer");
  assert.equal((await ok(toolbox, "search_sessions", { query: "pears", limit: 20 })).hits.length, 20);
  assert.match((await toolbox.call("search_sessions", { query: "" })).error, /query must not be empty/);
  assert.match((await toolbox.call("search_sessions", { query: "x", limit: 500 })).error, /at most 20/);
});

test("the agent setup: counts, or the names of one kind - never a command line or an address", async () => {
  const { toolbox, calls } = rig();
  const counts = await ok(toolbox, "get_agent_setup", { project: "orchard" });
  assert.deepEqual(counts, { project: "Orchard", agents: [{ agent: "Claude", project: { skill: 1, mcp: 1 }, user: { skill: 50, mcp: 1 } }, { agent: "Codex", project: {}, user: { command: 1 } }] });
  assert.deepEqual(calls.find(c => c[0] === "agentSetup"), ["agentSetup", "/work/orchard", "/home/nobody"]);
  const skills = await ok(toolbox, "get_agent_setup", { project: "Orchard", agent: "Claude", kind: "skill" });
  assert.equal(skills.agents.length, 1);
  assert.equal(skills.agents[0].count, 51);
  assert.equal(skills.agents[0].items.length, 20);
  assert.equal(skills.agents[0].more, 31);
  assert.deepEqual(Object.keys(skills.agents[0].items[0]), ["name", "about", "from", "scope"]);
  assert.ok(skills.agents[0].items[0].about.length <= 90);
  assert.ok(JSON.stringify(skills).length < 4000, "a short answer");
  const mcp = await ok(toolbox, "get_agent_setup", { project: "Orchard", kind: "mcp" });
  assert.deepEqual(mcp.agents[0].items, [{ name: "crates", about: "A server", from: "project", scope: "project" }, { name: "orchard-db", about: "A server", from: "user", scope: "user" }]);
  assert.match((await toolbox.call("get_agent_setup", { project: "Nowhere" })).error, /./);
});

test("a session's context: the size and the percent, or that it is not known", async () => {
  const { toolbox } = rig();
  assert.deepEqual(await ok(toolbox, "get_session_context", { session: "Sort the apple" }), { sessionId: "s-orchard-1", agent: "Claude", title: "Sort the apple crates", project: "Orchard",
    known: true, tokens: 120000, window: 200000, usedPercent: 60, model: "model-a", cacheWarmUntil: new Date(NOW + 200000).toISOString(), measured: new Date(NOW - 2000).toISOString() });
  const pending = await ok(toolbox, "get_session_context", { session: "s-orchard-2" });
  assert.equal(pending.known, false);
  assert.match(pending.note, /compacted/);
  assert.equal((await ok(toolbox, "get_session_context", { session: "s-lantern-1" })).known, false);
  assert.match((await toolbox.call("get_session_context", { session: "no such session" })).error, /No session matches/);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.error(`FAIL ${name}\n${e.stack || e}`); }
  }
  console.log(`\n${cases.length - failed}/${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
