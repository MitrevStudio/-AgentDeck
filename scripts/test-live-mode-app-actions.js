// Live Mode's second wiring: the desktop's actions the tool areas were written against (live-mode/app-actions.js mesh,
// files, git, settings, window.hide, window.stopAllAndQuit) over main.js's functions - here over fakes with the same
// names. For each newly wired tool: it no longer answers "not available", and the right function of main is called
// with the right arguments. Then what cannot be run in plain Node, read from the source: that main.js hands
// createAppActions() every part the table reads, that every `deps.<name>` of a tool area is given by someone, and
// that every Live Mode string a file under src/ names is there in English and in Bulgarian - with no {variable} in a
// confirmation's words that the tool asking does not pass.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createAppActions } = require("../src/live-mode/app-actions");
const { createToolbox } = require("../src/live-mode/tools");

const SRC = path.join(__dirname, "..", "src");
const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
const SECRET = "PAIR-CODE-NEVER-SAID";
const NOT_AVAILABLE = /not available|is required for this/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- main.js, as fakes: every function the new actions call, by the name app-actions.js reads ----------
function rig({ running = 2, stopAnswer = true, meetingsAnswer = true, meshOn = true, windowOpen = true } = {}) {
  let at = 1_000_000;
  const calls = [];
  const note = (name, answer) => (...args) => { calls.push([name, ...args]); return typeof answer === "function" ? answer(...args) : answer; };
  const row = (kind, name) => ({ id: `row-${kind}-0001`, kind, name, state: "queued", bytes: 0, total: 0, files: 0, count: 0, from: { node: "", name: "desk" }, to: { node: "n1", name: "Studio" } });
  const rows = [{ ...row("send", "big.bin"), id: "row-live-0001", state: "running", bytes: 50, total: 200 }, { ...row("copy", "old.txt"), id: "row-done-0002", state: "done" }];
  const net = { mode: "system", pacUrl: "", proxy: "", bypass: "", username: "", terminals: false, hasPassword: false };
  const terms = Array.from({ length: running }, (_, i) => ({ id: `term-${i}`, node: "", title: `T${i}`, cwd: "/work/orchard", exited: false }));
  const live = { voice: "marin", backendModel: "gpt-6-luna", idleTimeoutS: 30, vadThreshold: 0.5, maxMinutes: 60, languageCode: "" };
  const liveState = () => ({ settings: { ...live }, voices: ["cedar", "marin"], languages: [["bg", "Български"], ["en", "English"]], idle: { min: 5, max: 60 }, hasKey: true });
  const text = (v, max = 4096) => { if (typeof v !== "string" || !v || v.length > max) throw new Error("errors.invalidData"); return v; };
  // A window's own states, with the names Electron's BrowserWindow has.
  const win = {
    open: windowOpen, visible: true, minimized: false, maximized: false, full: false, focused: true,
    isVisible: () => win.visible, isMinimized: () => win.minimized, isMaximized: () => win.maximized, isFullScreen: () => win.full, isFocused: () => win.focused,
    minimize: note("win.minimize", () => { win.minimized = true; }), restore: note("win.restore", () => { win.minimized = false; }),
    show: note("win.show", () => { win.visible = true; }),
    maximize: note("win.maximize", () => { win.maximized = true; }), unmaximize: note("win.unmaximize", () => { win.maximized = false; }),
    setFullScreen: note("win.setFullScreen", on => { win.full = on; })
  };
  const m = {
    text, t, isDir: () => true, readRegistry: () => ({ projects: [], groups: [] }), saveRegistry: d => d,
    // pairing: the Settings page's functions, whose answers carry this computer's code
    mesh: {
      pair: note("mesh.pair", async () => ({ ok: true, node: { id: "n9", name: "Loft", code: SECRET } })),
      forget: note("mesh.forget", () => ({ self: { name: "desk", code: SECRET }, nodes: [] })),
      forgetPhone: note("mesh.forgetPhone", async () => ({ still: ["Studio"], state: { self: { code: SECRET } } }))
    },
    meshError: () => (meshOn ? "" : "the port 47600 is taken"),
    // files
    sendFiles: note("sendFiles", (from, to) => row("send", from.path.split("/").pop())),
    copyFiles: note("copyFiles", (node, from) => ({ ...row("copy", from.split("/").pop()), to: { node: "", name: "desk" } })),
    offerFile: note("offerFile", (node, file) => ({ ...row("offer", file.split("/").pop()), to: { node, name: "Pocket" } })),
    transfers: { list: note("transfers.list", () => rows), stop: note("transfers.stop", true), clear: note("transfers.clear", () => rows.filter(r => r.state !== "done")) },
    openChangedFile: note("openChangedFile", async () => true),
    // settings
    autostart: note("autostart", on => ({ supported: true, enabled: on === true })),
    network: { state: note("network.state", () => ({ ...net })), save: note("network.save", async p => { Object.assign(net, p); return { ok: true, state: { ...net }, warnings: {} }; }) },
    scratchpads: { scan: note("scratchpads.scan", async () => ({ supported: true, dir: "/x", total: { bytes: 3 * 1048576, folders: 3 }, finished: { bytes: 2 * 1048576, folders: 2 }, running: { bytes: 1048576, folders: 1 } })),
      clear: note("scratchpads.clear", async () => ({ removed: 2, bytes: 2 * 1048576, failed: 0 })) },
    shortcuts: note("shortcuts", () => ({ menu: "Alt + `", dictate: "Ctrl + Space", readAloud: "Ctrl + Shift + Space", editSelection: "", ask: "", commandHold: true })),
    setShortcut: note("setShortcut", (name, keys) => ({ ok: true, value: keys, warning: "" })),
    liveModeSettings: note("liveModeSettings", () => liveState()),
    setLiveModeSettings: note("setLiveModeSettings", async p => { Object.assign(live, p); return { ok: true, ...liveState(), warning: "" }; }),
    // the window, and "stop all and quit" in its parts
    hideManager: note("hideManager", true),
    // the manager window as main hands it: null while closed, opened by showManager()
    managerWindow: () => (win.open ? win : null),
    showManager: note("showManager", () => { win.open = true; win.visible = true; win.minimized = false; }),
    countRunningTerminals: () => running,
    askStopAll: note("askStopAll", () => stopAnswer),
    confirmMeetingsQuit: note("confirmMeetingsQuit", async () => meetingsAnswer),
    stopAllNow: note("stopAllNow", async () => {}),
    quit: note("quit"),
    // what the areas need beside
    prefs: { get: () => ({ language: "en", theme: "dark" }), set: async p => p },
    getWorkspaceView: () => ({ terminals: terms, tabs: {} }),
    nodesView: () => [{ id: "n1", name: "Studio", status: "online", info: { home: "/home/u", trash: 1 } }],
    openSettings: note("openSettings", true),
    updater: { state: () => ({ supported: false }) },
    isOwnFolder: () => false
  };
  const app = createAppActions(m);

  const registry = { projects: [{ name: "Orchard", path: "/work/orchard" }], groups: [] };
  const stat = p => ({ path: p, name: p.split("/").pop(), dir: !/\.[a-z]+$/.test(p), size: 12, mtime: at });
  const host = {
    sessions: { norm: p => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(), data: async () => ({ sessions: [], registry }) },
    liveSessions: async () => [],
    git: {
      get: () => ({ dirs: { "/work/orchard": "/work/orchard" }, repos: { "/work/orchard": { root: "/work/orchard" } } }),
      query: async () => ({ status: { branch: "main", files: [{ path: "src/app.js", status: ".M" }] }, operation: "" })
    }
  };
  const nodes = [{ id: "n1", name: "Studio", kind: "desktop", status: "online" }, { id: "p1", name: "Pocket", kind: "mobile", status: "online" }];
  const links = {
    nodes: () => nodes, self: () => (meshOn ? { id: "self", name: "desk", port: 47600, code: SECRET } : null), online: () => true, discovered: () => [],
    call: async (node, method, params) => { calls.push(["links.call", node, method]); if (method === "files.stat") return stat(params.path.replace(/^~/, "/home/u")); throw new Error(`no ${method}`); }
  };
  const served = { api: async (method, params) => { if (method === "files.stat") return stat(params.path); throw new Error(`no ${method}`); }, files: { hasTrash: true } };
  const day = { reportAsync: async a => { calls.push(["day.report", a.date]); return { date: a.date, minutes: 5, groups: [] }; } };
  const readAgentSetup = async (dir, o) => { calls.push(["agentSetup", dir, o.home]); return { agents: [] }; };
  const toolbox = createToolbox({ host, served, links, app, t, now: () => at, day, readAgentSetup, home: "/home/nobody", timing: { quitMs: 0 } },
    { areas: ["core", "files", "git", "mesh", "settings", "usage", "layout"] });
  const turn = () => { at += 1000; return at; };
  // A tool that runs at once: never "not available".
  const ok = async (name, args = {}) => {
    const r = await toolbox.call(name, args);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r.result;
  };
  // A tool that asks first: the question, then the user's yes on a later turn.
  // (Only a critical tool asks - the policy of 2026-12-04; any other runs at once and is taken as it is.)
  const confirmed = async (name, args = {}) => {
    const asked = await toolbox.call(name, args);
    if (toolbox.meta(name).risk !== "confirm" && !toolbox.meta(name).conditional) {
      assert.equal(asked.ok, true, `${name} runs at once: ${JSON.stringify(asked)}`);
      return { asked: "", result: asked.result };
    }
    assert.ok(asked.needs_confirmation, `${name} asks first: ${JSON.stringify(asked)}`);
    // The user's yes: the Yes button of that confirmation's own card (a later turn by itself is nobody's yes).
    turn();
    assert.equal(toolbox.confirmations.clickYes(asked.needs_confirmation.id), true);
    const done = await toolbox.call("confirm_action", { id: asked.needs_confirmation.id });
    assert.equal(done.ok, true, `${name}: ${JSON.stringify(done)}`);
    return { asked: asked.needs_confirmation.text, result: done.result };
  };
  const made = name => calls.filter(c => c[0] === name).map(c => c.slice(1));
  return { app, m, toolbox, calls, made, ok, confirmed, net, live, win };
}
const noSecret = (value, what) => assert.ok(!JSON.stringify(value).includes(SECRET), `${what} carries no pairing code`);

// ---------- the table ----------
test("the table has the new groups, each action a function", () => {
  const { app } = rig();
  const want = { mesh: ["error", "pair", "forget", "forgetPhone"], files: ["send", "copy", "offer", "transfers", "stop", "clear"], git: ["openFile"],
    settings: ["autostart", "network", "saveNetwork", "scanScratchpads", "clearScratchpads", "shortcuts", "setShortcut", "liveMode", "setLiveMode"],
    window: ["hide", "stopAllAndQuit", "minimize", "maximize", "restore", "fullScreen", "state"] };
  for (const [group, names] of Object.entries(want)) for (const name of names) assert.equal(typeof app[group]?.[name], "function", `app.${group}.${name}`);
  // No way to open the "Add a phone" dialog from outside the Settings page: the tool opens the tab instead.
  assert.equal(app.mesh.showPhoneInvite, undefined);
});

test("pairing actions pass on only what may be said: never the page's state with this computer's code", async () => {
  const { app, made } = rig();
  const paired = await app.mesh.pair("192.0.2.7:47600", "ABCD-1234");
  assert.deepEqual(paired, { ok: true, node: { id: "n9", name: "Loft", already: false } });
  assert.equal(app.mesh.forget("n1"), true);
  assert.deepEqual(await app.mesh.forgetPhone("p1"), { still: ["Studio"] });
  assert.equal(app.mesh.error(), "");
  assert.deepEqual([made("mesh.pair"), made("mesh.forget"), made("mesh.forgetPhone")], [[["192.0.2.7:47600", "ABCD-1234"]], [["n1"]], [["p1"]]]);
  assert.throws(() => app.mesh.forget(""), /invalidData/);
});

test("stop all and quit: the system's question unless the user already said yes; a recording meeting asks either way", async () => {
  // Confirmed (Live Mode's own yes): no dialog, the terminals stop.
  let r = rig();
  assert.equal(await r.app.window.stopAllAndQuit({ confirmed: true }), true);
  assert.deepEqual(r.calls.map(c => c[0]), ["confirmMeetingsQuit", "stopAllNow"]);
  // As before (the tray): asked with how many run, and a yes stops them.
  r = rig();
  assert.equal(await r.app.window.stopAllAndQuit(), true);
  assert.deepEqual(r.calls, [["askStopAll", 2], ["confirmMeetingsQuit"], ["stopAllNow"]]);
  // A no: nothing stops, the meeting is not even asked.
  r = rig({ stopAnswer: false });
  assert.equal(await r.app.window.stopAllAndQuit({}), false);
  assert.deepEqual(r.calls, [["askStopAll", 2]]);
  // Anything but true is not a confirmation.
  r = rig({ stopAnswer: false });
  assert.equal(await r.app.window.stopAllAndQuit({ confirmed: "yes" }), false);
  assert.deepEqual(r.made("stopAllNow"), []);
  // Nothing runs: nothing to ask about.
  r = rig({ running: 0 });
  assert.equal(await r.app.window.stopAllAndQuit(), true);
  assert.deepEqual(r.calls.map(c => c[0]), ["confirmMeetingsQuit", "stopAllNow"]);
  // The meeting's question answered no stops it, confirmed or not.
  r = rig({ meetingsAnswer: false });
  assert.equal(await r.app.window.stopAllAndQuit({ confirmed: true }), false);
  assert.deepEqual(r.made("stopAllNow"), []);
});

test("the window's states: minimised, maximised, full screen and back, on the manager window main hands in", async () => {
  const r = rig();
  const w = r.app.window, ops = () => r.calls.filter(c => /^(win\.|showManager)/.test(c[0])).map(c => c.slice(0, 2).join(" ").trim());
  assert.deepEqual(w.state(), { open: true, visible: true, minimized: false, maximized: false, fullScreen: false, focused: true });
  assert.equal(w.minimize(), true);
  assert.equal(w.state().minimized, true);
  // Maximised from the taskbar: restored first; and out of full screen first when it is in it.
  assert.equal(w.maximize(), true);
  assert.deepEqual(ops(), ["win.minimize", "win.restore", "win.maximize"]);
  assert.equal(w.fullScreen(true), true);
  assert.equal(w.state().fullScreen, true);
  w.maximize();
  assert.deepEqual(ops().slice(3), ["win.setFullScreen true", "win.setFullScreen false", "win.maximize"]);
  // Back to normal: out of maximised; leaving a full screen it is not in touches nothing.
  r.calls.length = 0;
  assert.equal(w.restore(), true);
  assert.equal(w.fullScreen(false), true);
  assert.deepEqual(ops(), ["win.unmaximize"]);
  assert.deepEqual(w.state(), { open: true, visible: true, minimized: false, maximized: false, fullScreen: false, focused: true });
  // Hidden to the tray: shown again by anything but minimise.
  r.win.visible = false;
  r.calls.length = 0;
  w.restore();
  assert.deepEqual(ops(), ["win.show"]);

  // The tool, through the table: no longer "not available here yet".
  const viaTool = rig();
  for (const state of ["minimized", "maximized", "fullscreen", "normal"]) assert.deepEqual(await viaTool.ok("set_window_state", { state }), { window: state });
  assert.equal(viaTool.win.minimized || viaTool.win.maximized || viaTool.win.full, false, "back to its normal size");
  assert.equal(viaTool.app.window.state().open, true);

  // No window: nothing to minimise, said in words; the others open it; its state says it is closed.
  const closed = rig({ windowOpen: false });
  assert.deepEqual(closed.app.window.state(), { open: false });
  assert.throws(() => closed.app.window.minimize(), /closed/);
  assert.equal(closed.app.window.fullScreen(false), true);
  assert.equal(closed.made("showManager").length, 0);
  const said = await closed.toolbox.call("set_window_state", { state: "minimized" });
  assert.equal(said.ok, false);
  assert.match(said.error, /closed/);
  assert.equal(closed.app.window.maximize(), true);
  assert.equal(closed.made("showManager").length, 1);
  assert.equal(closed.win.maximized, true);
});

// ---------- the tools over the table ----------
test("mesh tools reach main's pairing functions", async () => {
  const { ok, confirmed, made, calls } = rig();
  const all = [];
  all.push(await confirmed("forget_computer", { computer: "Studio" }));
  assert.deepEqual(all[0], { asked: 'liveMode.confirm.forgetComputer {"name":"Studio"}', result: { forgotten: "Studio" } });
  assert.deepEqual(made("mesh.forget"), [["n1"]]);
  all.push(await confirmed("pair_computer", { computer: "192.0.2.7:47600", code: " ABCD-1234 " }));
  assert.deepEqual(all[1].result, { paired: "Loft" });
  assert.deepEqual(made("mesh.pair"), [["192.0.2.7:47600", "ABCD-1234"]]);
  all.push(await confirmed("forget_phone", { phone: "Pocket" }));
  assert.deepEqual(all[2].result, { forgotten: "Pocket", stillPairedOn: ["Studio"] });
  assert.deepEqual(made("mesh.forgetPhone"), [["p1"]]);
  // No dialog to open from outside: the invite lands on Settings -> Computers.
  all.push(await confirmed("invite_phone"));
  assert.deepEqual(made("openSettings"), [["nodes"]]);
  all.push(await ok("list_computers"));
  noSecret([all, calls.filter(c => c[0] !== "mesh.pair")], "what the mesh tools answer");
  // The mesh that could not start says why.
  const off = rig({ meshOn: false });
  const list = await off.ok("list_computers");
  assert.deepEqual([list.mesh, list.reason], ["off", "the port 47600 is taken"]);
  assert.match((await off.toolbox.call("show_pairing_code", {})).error, /not running on this computer: the port 47600 is taken/);
});

test("file tools put their rows in the window's queue", async () => {
  const { ok, made, confirmed } = rig();
  const copy = await ok("copy_file", { path: "/work/orchard/notes.txt", name: "notes-2.txt" });
  assert.equal(copy.transfer, "row-copy-0001");
  assert.deepEqual(made("copyFiles"), [["", "/work/orchard/notes.txt", "/work/orchard/notes-2.txt", false]]);
  // What leaves this computer runs at once (the policy of 2026-12-04), on the whole path and where it goes.
  const { result: sent } = await confirmed("send_file", { path: "notes.txt", project: "Orchard", toComputer: "Studio", toFolder: "~/inbox" });
  assert.equal(sent.sending, "/work/orchard/notes.txt");
  assert.deepEqual(made("sendFiles"), [[{ node: "", path: "/work/orchard/notes.txt" }, { node: "n1", folder: "/home/u/inbox" }]]);
  const { result: offered } = await confirmed("send_file_to_phone", { path: "/work/orchard/notes.txt" });
  assert.equal(offered.phone, "Pocket");
  assert.deepEqual(made("offerFile"), [["p1", "/work/orchard/notes.txt"]]);
  const list = await ok("list_transfers");
  assert.deepEqual([list.total, list.underWay, list.transfers[0].transfer, list.transfers[0].percent], [2, 1, "row-live-0001", 25]);
  assert.deepEqual(await ok("stop_transfer", {}), { stopping: "big.bin", transfer: "row-live-0001" });
  assert.deepEqual(made("transfers.stop"), [["row-live-0001"]]);
  assert.deepEqual(await ok("clear_transfers"), { cleared: true, left: 1 });
  assert.equal(made("transfers.clear").length, 1);
});

test("a changed file opens in the editor through main's own check", async () => {
  const { ok, made, confirmed } = rig();
  assert.deepEqual(await ok("open_changed_file", { project: "Orchard", file: "app" }), { opened: "src/app.js", project: "Orchard" });
  // Always this computer's ("" for the node), the repository's root and the path in it.
  assert.deepEqual(made("openChangedFile"), [["", "/work/orchard", "src/app.js"]]);
});

test("settings tools reach autostart, the proxy, the scratchpads, the shortcuts, Live Mode's settings and the window", async () => {
  const { ok, confirmed, made, toolbox, net, live } = rig();
  assert.equal((await ok("get_setting", { setting: "start with windows" })).value, false);
  assert.equal((await ok("set_setting", { setting: "autostart", value: true })).value, true);
  assert.deepEqual(made("autostart"), [[undefined], [undefined], [true]]);
  assert.equal((await ok("get_setting", { setting: "proxy" })).value, "system");
  const proxy = await confirmed("set_setting", { setting: "proxy", value: "direct" });
  assert.equal(proxy.result.value, "direct");
  assert.deepEqual(made("network.save"), [[{ mode: "direct", pacUrl: "", proxy: "", bypass: "", username: "", terminals: false }]]);
  assert.equal(net.mode, "direct");
  assert.deepEqual(await ok("get_scratchpads"), { supported: true, total: { megabytes: 3, folders: 3 }, finished: { megabytes: 2, folders: 2 }, running: { megabytes: 1, folders: 1 } });
  assert.deepEqual((await confirmed("clear_scratchpads")).result, { removed: 2, megabytes: 2, failed: 0 });
  assert.equal(made("scratchpads.clear").length, 1);
  assert.deepEqual(await ok("get_shortcuts"), { menu: "Alt + `", dictate: "Ctrl + Space", readAloud: "Ctrl + Shift + Space", editSelection: null, ask: null, voiceCommandByHolding: true });
  assert.deepEqual(await ok("set_shortcut", { shortcut: "dictate", keys: " Control+Alt+D " }), { shortcut: "dictate", keys: "Control+Alt+D" });
  assert.deepEqual(made("setShortcut"), [["dictate", "Control+Alt+D"]]);
  assert.equal((await ok("set_setting", { setting: "assistant voice", value: "cedar" })).value, "cedar");
  assert.equal((await ok("set_setting", { setting: "standby after", value: "15 seconds" })).value, 15);
  assert.deepEqual(made("setLiveModeSettings"), [[{ voice: "cedar" }], [{ idleTimeoutS: 15 }]]);
  assert.deepEqual([live.voice, live.idleTimeoutS], ["cedar", 15]);
  assert.deepEqual(await ok("hide_window"), { hidden: true });
  assert.equal(made("hideManager").length, 1);
  // The whole list reads: nothing of it is "unavailable" any more.
  const list = await ok("list_settings");
  assert.deepEqual(list.filter(x => x.unavailable).map(x => x.key), []);
  // Stop everything: asked here, in words; the app's own dialog is not shown again.
  const stop = await confirmed("stop_all_and_quit");
  assert.equal(stop.asked, 'liveMode.confirm.stopAllQuit {"count":2}');
  await sleep(20);
  assert.deepEqual([made("askStopAll").length, made("confirmMeetingsQuit").length, made("stopAllNow").length], [0, 1, 1]);
  for (const name of ["get_shortcuts", "get_scratchpads", "hide_window"]) assert.doesNotMatch(JSON.stringify(await toolbox.call(name, {})), NOT_AVAILABLE);
});

test("usage tools take the day's report and the agents' setup from what main hands in", async () => {
  const { ok, made, confirmed } = rig();
  assert.equal((await ok("get_day_report", { date: "2026-05-20" })).minutes, 5);
  assert.deepEqual(made("day.report"), [["2026-05-20"]]);
  await ok("get_agent_setup", { project: "Orchard" });
  assert.deepEqual(made("agentSetup"), [["/work/orchard", "/home/nobody"]]);
});

// ---------- the Settings window's own functions, as main.js calls them for the table (voice/windows.js) ----------
test("a shortcut, Live Mode's settings and autostart go through the Settings window's own checks and saves", async () => {
  const Module = require("node:module"), load = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return { ipcMain: { handle() {} }, BrowserWindow: class {}, screen: {} };
    return load.call(this, request, parent, isMain);
  };
  let windows;
  try { windows = require("../src/voice/windows"); } finally { Module._load = load; }

  // Before the voice windows are made there is nothing to set a shortcut on.
  assert.equal((await windows.setShortcut("dictate", "Control+Alt+D")).ok, false);
  const saved = { hotkeys: { dictate: "Control+Space", readAloud: "Control+Shift+Space", editSelection: "Control+Alt+Space", ask: "Control+Shift+/", meetingScreenshot: "Control+Alt+S" } };
  const told = [];
  const settings = { PROVIDERS: [], hasApiKey: () => true, load: () => saved, save: async patch => { saved.hotkeys = { ...saved.hotkeys, ...patch.hotkeys }; return saved; } };
  const made = windows.createVoiceWindows({ settings, store: {}, queue: { on() {} }, general: { hotkey: () => ({ current: "Alt+`" }) },
    onSettingsChanged: s => { told.push({ ...s.hotkeys }); return s.hotkeys.dictate === "Control+Alt+T" ? { hotkeyErrors: { dictate: "taken by another program" } } : undefined; } });
  assert.equal(typeof made.setShortcut, "function");
  // Written as it was said, saved in the page's own form, and whoever registers the hotkeys is told.
  assert.deepEqual(await windows.setShortcut("dictate", "ctrl + alt + d"), { ok: true, value: "Control+Alt+D", warning: "" });
  assert.equal(saved.hotkeys.dictate, "Control+Alt+D");
  assert.equal(told.at(-1).dictate, "Control+Alt+D");
  assert.equal(saved.hotkeys.ask, "Control+Shift+/", "the ones the page does not set stay");
  // Saved, but the system did not give it: said, not hidden.
  assert.deepEqual(await windows.setShortcut("dictate", "Control+Alt+T"), { ok: true, value: "Control+Alt+T", warning: "taken by another program" });
  // The page's refusals: no modifier, the same as the other one, a key in use, a shortcut that is not the page's.
  const before = JSON.stringify(saved), calls = told.length;
  for (const [name, keys] of [["dictate", "D"], ["readAloud", "Control+Alt+T"], ["meetingScreenshot", "Control+Alt+Space"], ["meetingScreenshot", "Alt+`"], ["ask", "Control+Alt+Q"], ["dictate", ""]]) {
    const r = await windows.setShortcut(name, keys);
    assert.equal(r.ok, false, `${name} = ${keys}`);
    assert.ok(typeof r.error === "string" && r.error.length > 3, `${name} = ${keys}: says why`);
  }
  assert.equal(JSON.stringify(saved), before);
  assert.equal(told.length, calls);
  assert.equal((await windows.setShortcut("meetingScreenshot", "Control+Alt+9")).value, "Control+Alt+9");

  // Live Mode's settings: the tab's check before the save; what comes back never holds a key.
  const live = { voice: "marin", backendModel: "gpt-6-luna", idleTimeoutS: 30, vadThreshold: 0.5, maxMinutes: 60, languageCode: "" };
  const liveSettings = { hasApiKey: () => true, getLiveMode: () => ({ ...live, apiKey: SECRET }), setLiveMode: async p => { Object.assign(live, p); } };
  const state = windows.liveModeState(liveSettings);
  assert.deepEqual([state.settings.voice, state.settings.idleTimeoutS, state.hasKey, state.idle], ["marin", 30, true, { min: 5, max: 60 }]);
  noSecret(state, "Live Mode's settings");
  const set = await windows.saveLiveMode(liveSettings, { idleTimeoutS: 15, voice: "cedar" });
  assert.deepEqual([set.ok, set.settings.idleTimeoutS, set.settings.voice, set.warning], [true, 15, "cedar", ""]);
  for (const patch of [{ idleTimeoutS: 300 }, { idleTimeoutS: "15" }, { vadThreshold: 2 }, { voice: "" }, { language: "klingon" }, null]) {
    const r = await windows.saveLiveMode(liveSettings, patch);
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.ok(r.error);
  }
  assert.equal(live.idleTimeoutS, 15);

  // Start with Windows: a switch sets it, anything else asks; without the part, not supported.
  const asked = [];
  const autostart = { set: on => { asked.push(on); return { supported: true, enabled: on }; }, state: () => ({ supported: true, enabled: false }) };
  assert.deepEqual(windows.autostartAnswer(autostart, true), { supported: true, enabled: true });
  assert.deepEqual(windows.autostartAnswer(autostart, undefined), { supported: true, enabled: false });
  assert.deepEqual(windows.autostartAnswer(autostart, "yes"), { supported: true, enabled: false });
  assert.deepEqual(windows.autostartAnswer(null, true), { supported: false, enabled: false });
  assert.deepEqual(asked, [true]);
});

// ---------- read from the source ----------
const read = file => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
// The same without its comments (a line of its own, or after code and a space): what is parsed below is code only.
const code = file => read(file).replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/\s.*$/gm, "");
const filesUnder = (dir, out = []) => {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) filesUnder(p, out);
    else if (/\.(js|html)$/.test(f.name)) out.push(p);
  }
  return out;
};
// The index after the string, template or bracketed group that opens at `i` (a quote or an opening bracket).
function skip(src, i) {
  const c = src[i];
  if (c === '"' || c === "'") { for (let j = i + 1; j < src.length; j++) { if (src[j] === "\\") j++; else if (src[j] === c) return j + 1; } return src.length; }
  if (c === "`") {
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === "`") return j + 1;
      else if (src[j] === "$" && src[j + 1] === "{") j = skip(src, j + 1) - 1;
    }
    return src.length;
  }
  const close = { "(": ")", "[": "]", "{": "}" }[c];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === close) return j + 1;
    if ("\"'`([{".includes(src[j])) j = skip(src, j) - 1;
  }
  return src.length;
}
// The parts of a bracketed list that opens at `open`, cut at its own commas.
function partsOf(src, open) {
  const end = skip(src, open) - 1, parts = [];
  let from = open + 1;
  for (let j = open + 1; j < end; j++) {
    if ("\"'`([{".includes(src[j])) j = skip(src, j) - 1;
    else if (src[j] === ",") { parts.push(src.slice(from, j)); from = j + 1; }
  }
  parts.push(src.slice(from, end));
  return parts.map(p => p.trim()).filter(Boolean);
}
// The keys of an object literal's text ("{ a, b: 1, ...c }") -> { keys, open: it spreads something in }.
function keysOf(literal) {
  const parts = partsOf(literal, 0);
  return { keys: parts.filter(p => !p.startsWith("...")).map(p => /^["']?([\w$]+)["']?\s*(?::|$)/.exec(p)?.[1]).filter(Boolean), open: parts.some(p => p.startsWith("...")) };
}

test("main.js hands the table every part it reads, and Live Mode what the tool areas look for", () => {
  const main = code(path.join(SRC, "main.js")), table = code(path.join(SRC, "live-mode", "app-actions.js"));
  const at = main.indexOf("createAppActions({");
  assert.ok(at > 0, "main.js builds the table");
  const given = new Set(keysOf(main.slice(main.indexOf("{", at), skip(main, main.indexOf("{", at)))).keys);
  const read_ = new Set([...table.matchAll(/\bm\.([A-Za-z]\w*)/g)].map(x => x[1]));
  for (const name of ["readRegistry", "saveRegistry", "text", "t"]) read_.add(name); // destructured at the top
  assert.deepEqual([...read_].filter(name => !given.has(name)).sort(), [], "every m.<name> of app-actions.js is given by main.js");
  assert.deepEqual([...given].filter(name => !read_.has(name)).sort(), [], "and main.js gives nothing the table does not read");

  // deps.<name> of the tool areas: from live-mode/index.js (its own and main's `toolDeps`), or made by tools/index.js.
  const index = code(path.join(SRC, "live-mode", "index.js"));
  // One list for both toolboxes, the window's and a phone's.
  const box = index.indexOf("const toolDeps = {");
  assert.equal(index.split(/createToolbox\(\{ stage: door\.stage, \.\.\.(?:shared\.)?toolDeps/).length - 1, 2, "both toolboxes get it");
  const fromIndex = keysOf(index.slice(index.indexOf("{", box), skip(index, index.indexOf("{", box))));
  assert.ok(fromIndex.open, "index.js passes main's toolDeps on");
  const extra = /toolDeps: (\{[^}]*\})/.exec(main);
  assert.ok(extra, "main.js hands toolDeps to initLiveMode");
  // And what only a phone's gets, by name in its own call (audioOnly, caller, awaiting, standBy, canRest).
  const own = index.indexOf("{", index.indexOf("createToolbox({ stage: door.stage, ...shared.toolDeps"));
  const have = new Set([...fromIndex.keys, ...keysOf(index.slice(own, skip(index, own))).keys, "stage", ...keysOf(extra[1]).keys, "gate", "toolbox", "find", "centre", "t", "now", "log", "budget"]);
  for (const name of ["day", "readAgentSetup", "home", "voiceSettings", "served", "meetings", "voice"]) assert.ok(have.has(name), `deps.${name} is given`);
  const dir = path.join(SRC, "live-mode", "tools"), lacking = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".js") && f !== "index.js")) {
    const src = code(path.join(dir, f));
    const names = new Set([...src.matchAll(/\bdeps\??\.([A-Za-z]\w*)/g)].map(x => x[1]));
    for (const d of src.matchAll(/const \{([^}]*)\} = deps;/g)) for (const k of d[1].split(",")) names.add(k.trim().split(":")[0].trim());
    // timing: a test's way to shorten the waits; each area has its own defaults.
    for (const name of names) if (name && name !== "timing" && !have.has(name)) lacking.push(`${f}: deps.${name}`);
  }
  assert.deepEqual(lacking, [], "every deps.<name> a tool area reads is given");
  assert.match(index, /meetings: m\.meetings\?\.api \|\| null/);
  assert.match(index, /voice: \(\) => m\.getVoice\?\.\(\)\?\.api \|\| null/);
  assert.match(main, /initLiveMode\(\{[^}]*\bserved\b[^}]*\bmeetings\b/);
});

test("every Live Mode string named under src/ is there in English and in Bulgarian", () => {
  const i18n = read(path.join(SRC, "i18n.js")), cut = i18n.indexOf("\n    bg: {");
  assert.ok(cut > 0);
  const table = half => new Map([...half.matchAll(/^\s+("(?:[^"\\]|\\.)+"): ("(?:[^"\\]|\\.)*"),?$/gm)].map(x => [JSON.parse(x[1]), JSON.parse(x[2])]));
  const en = table(i18n.slice(0, cut)), bg = table(i18n.slice(cut));
  const ours = k => k.startsWith("liveMode.") || k === "voice.notice.liveModeOn";
  assert.deepEqual([...en.keys()].filter(k => ours(k) && !bg.has(k)), [], "in English only");
  assert.deepEqual([...bg.keys()].filter(k => ours(k) && !en.has(k)), [], "in Bulgarian only");
  const varsOf = s => [...new Set([...String(s).matchAll(/\{(\w+)\}/g)].map(x => x[1]))].sort();
  for (const [k, v] of en) if (ours(k)) assert.deepEqual(varsOf(bg.get(k)), varsOf(v), `${k}: the same {variables} in both languages`);
  assert.equal(en.get("liveMode.title"), "Live Mode");
  assert.equal(bg.get("liveMode.title"), "Режим на живо");
  assert.ok([...bg].filter(([k]) => ours(k)).every(([k, v]) => /[а-яА-Я]/.test(v) || /^[\W\d]*$/.test(v)), "the Bulgarian ones are Bulgarian");

  // The names in the code: a whole key (or a counted one: .one / .other), or the beginning of several ("liveMode.state." + x).
  const missing = [];
  let seen = 0;
  for (const file of filesUnder(SRC).filter(f => path.basename(f) !== "i18n.js")) {
    for (const x of read(file).matchAll(/["'`]((?:liveMode\.[\w.]+)|voice\.notice\.liveModeOn)(["'`]|\$\{)/g)) {
      const key = x[1], prefix = key.endsWith(".") || x[2] === "${";
      seen++;
      for (const [lang, strings] of [["en", en], ["bg", bg]]) {
        const there = prefix ? [...strings.keys()].some(k => k.startsWith(key)) : strings.has(key) || (strings.has(`${key}.one`) && strings.has(`${key}.other`));
        if (!there) missing.push(`${lang}: ${key} (${path.relative(SRC, file)})`);
      }
    }
  }
  assert.ok(seen > 150, `the names were found (${seen})`);
  assert.deepEqual([...new Set(missing)], []);
  assert.equal([...en.keys()].filter(k => k.startsWith("liveMode.settings.")).length, 32);
});

test("a confirmation's words use only the {variables} its tool passes", () => {
  const i18n = read(path.join(SRC, "i18n.js")), cut = i18n.indexOf("\n    bg: {");
  const table = half => new Map([...half.matchAll(/^\s+("liveMode\.confirm\.[\w.]+"): ("(?:[^"\\]|\\.)*"),?$/gm)].map(x => [JSON.parse(x[1]), JSON.parse(x[2])]));
  const langs = { en: table(i18n.slice(0, cut)), bg: table(i18n.slice(cut)) };
  const KEY = /["'](liveMode\.confirm\.\w+)["']/g;
  const wrong = [], checked = new Set(), named = new Set();
  for (const file of filesUnder(path.join(SRC, "live-mode")).filter(f => f.endsWith(".js"))) {
    const src = code(file);
    for (const x of src.matchAll(KEY)) named.add(x[1]);
    const check = (keys, passed) => {
      for (const key of keys) {
        checked.add(key);
        for (const [lang, strings] of Object.entries(langs)) {
          assert.ok(strings.has(key), `${lang}: ${key}`);
          for (const v of strings.get(key).matchAll(/\{(\w+)\}/g)) if (!passed.includes(v[1])) wrong.push(`${lang}: ${key} uses {${v[1]}}, ${path.basename(file)} passes ${passed.join(", ") || "nothing"}`);
        }
      }
    };
    const keysIn = text => [...text.matchAll(KEY)].map(x => x[1]);
    for (const call of src.matchAll(/(?<![\w.$])t\(/g)) {
      const args = partsOf(src, call.index + 1);
      if (!args.length) continue;
      const passed = args[1]?.startsWith("{") ? keysOf(args[1]) : { keys: [], open: false };
      // The key itself, or one of several.
      if (keysIn(args[0]).length) {
        assert.ok(!passed.open, `${path.basename(file)}: a t() with its key spreads nothing in`);
        check(keysIn(args[0]), passed.keys);
        continue;
      }
      if (!/^[\w$]+$/.test(args[0])) continue;
      const before = src.slice(Math.max(0, call.index - 600), call.index);
      // A name set just before from several keys ("const key = a ? … : …").
      const set = before.lastIndexOf(`const ${args[0]} = `);
      if (set >= 0) { check(keysIn(before.slice(set, before.indexOf(";", set) + 1 || undefined)), passed.keys); continue; }
      // A helper that takes the key first and adds its own variables to the caller's last argument
      // ("const confirmOf = async (key, …, more = {}) => … t(key, { title, project, ...more })").
      const helper = [...before.matchAll(new RegExp(`const (\\w+) = (?:async )?\\(${args[0]}\\b`, "g"))].pop()?.[1];
      if (!helper) continue;
      for (const use of src.matchAll(new RegExp(`(?<![\\w.$])${helper}\\(`, "g"))) {
        const given = partsOf(src, use.index + helper.length);
        const more = passed.open && given.at(-1)?.startsWith("{") ? keysOf(given.at(-1)).keys : [];
        check(keysIn(given[0] || ""), [...passed.keys, ...more]);
      }
    }
  }
  assert.deepEqual(wrong, []);
  // Every confirmation named in a tool was found at its t(…) call (so the check above looked at all of them).
  assert.deepEqual([...named].filter(k => !checked.has(k)).sort(), []);
  // Only the few critical tools ask now (the policy of 2026-12-04).
  assert.ok(checked.size >= 20, `the confirmations were found (${checked.size})`);
  // The reworded ones say what is about to happen, with the tool's own figures.
  for (const [key, vars] of [["push", ["branch", "count", "project", "upstream"]], ["deletePath", ["path"]]]) {
    for (const strings of Object.values(langs)) assert.deepEqual([...new Set([...strings.get(`liveMode.confirm.${key}`).matchAll(/\{(\w+)\}/g)].map(x => x[1]))].sort(), vars, key);
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack || e}`); }
  }
  console.log(`\n${cases.length - failed}/${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
