// The desktop's own actions as a named table: what only the app's main process can do (the registry of projects, the
// window's layout, launches into a pane, ports, preferences, the windows, updates), lifted out of the closures behind
// main.js's registerIpc() so the IPC handlers and Live Mode's tools (live-mode/tools) call the same functions.
// Nothing here knows Electron: main.js hands in its parts (`m`), and a test hands in fakes.
//
// m: readRegistry(), saveRegistry(data) -> registry; text(v, max) - the IPC's check of a string (throws); isDir(p);
// t(key, vars); and main's functions by their own names (see the table below - each is called only when its action is).
const path = require("node:path");
const { getProject, addProject, isPinned, setPin, setGroups, unpinEmptyGroups, repin, keyOf, keyify } = require("../host/registry");

const PLACES = ["tab", "right", "down"];
const placeOf = p => (PLACES.includes(p) ? p : "tab");

function createAppActions(m) {
  const { readRegistry, saveRegistry, text, t } = m;

  // ---------- the registry: projects ----------
  const projects = {
    list: () => readRegistry(),
    // A folder of this computer joins the list (the IPC's "project:add" asks the system's picker for it first).
    add(dir) {
      const p = path.resolve(text(dir));
      if (!m.isDir(p)) throw new Error(t("errors.folderMissing"));
      const data = readRegistry();
      addProject(data, p);
      data.lastAdded = p;
      return saveRegistry(data);
    },
    // remember: false when it only leaves with its last deleted session - a new session there brings it back.
    remove(p, remember) {
      text(p);
      const data = readRegistry();
      const n = keyify(p);
      data.projects = data.projects.filter(x => keyOf(x) !== n);
      if (remember !== false && !data.removed.includes(n)) data.removed.push(n);
      unpinEmptyGroups(data);
      return saveRegistry(data);
    },
    rename(p, name) {
      text(p);
      text(name, 1000);
      const data = readRegistry();
      const item = getProject(data, p);
      if (item && name.trim()) item.name = name.trim().slice(0, 80);
      return saveRegistry(data);
    },
    // The list in the user's own order (all projects, as shown); each pinned item is pinned where it now is. groupOf:
    // the group ids ("" for none) of the projects that changed groups.
    arrange(paths, groupOf) {
      if (!Array.isArray(paths) || paths.length > 10000) throw new Error(t("errors.invalidData"));
      const at = new Map(paths.map((p, i) => [keyify(text(p)), i]));
      const data = readRegistry();
      setGroups(data, groupOf, text);
      const rank = x => at.get(keyOf(x)) ?? paths.length;
      data.projects.sort((a, b) => rank(a) - rank(b));
      repin(data);
      data.order = "custom";
      return saveRegistry(data);
    },
    // Into a group (id) or out of it (""), keeping the order and the order mode as they are.
    setGroup(p, id) {
      const data = readRegistry();
      setGroups(data, { [text(p)]: id === "" ? "" : text(id, 64) }, text);
      unpinEmptyGroups(data);
      return saveRegistry(data);
    },
    // order: "custom" (the user's own) or "activity".
    setOrder(order) {
      const data = readRegistry();
      data.order = order === "activity" ? "activity" : "custom";
      return saveRegistry(data);
    },
    pin(p, slot) {
      const data = readRegistry();
      setPin(getProject(data, text(p)), slot);
      return saveRegistry(data);
    },
    gitInfo: p => (m.isDir(p) ? m.gitInfo(p) : { url: "", branch: "" }),
    // The project's space comes up in the window.
    show: key => m.showSpace(key),
    spaceFor: cwd => m.getSpaceFor(cwd),
    isOwnFolder: cwd => m.isOwnFolder(cwd)
  };

  // ---------- the registry: groups ----------
  const groups = {
    // Empty, or holding the project `p` in its place.
    create(p) {
      const data = readRegistry();
      const group = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: t("manager.projectGroup.newName") };
      data.groups.push(group);
      const item = p ? getProject(data, text(p)) : null;
      if (!item) return saveRegistry(data);
      if (isPinned(item)) group.pin = item.pin;
      delete item.pin;
      item.group = group.id;
      unpinEmptyGroups(data);
      return saveRegistry(data);
    },
    rename(id, name) {
      text(id, 64);
      text(name, 1000);
      const data = readRegistry();
      const group = data.groups.find(g => g.id === id);
      if (group && name.trim()) group.name = name.trim().slice(0, 80);
      return saveRegistry(data);
    },
    pin(id, slot) {
      text(id, 64);
      const data = readRegistry();
      setPin(data.groups.find(g => g.id === id), slot);
      return saveRegistry(data);
    },
    // Its projects stay where they are, outside any group.
    remove(id) {
      text(id, 64);
      const data = readRegistry();
      data.groups = data.groups.filter(g => g.id !== id);
      for (const x of data.projects) {
        if (x.group === id) delete x.group;
      }
      return saveRegistry(data);
    }
  };

  // ---------- sessions (this computer's; `node` where another one's can be meant) ----------
  const sessions = {
    // A new session without a prompt. place: PLACES.
    launchNew: (agent, cwd, place) => m.launchNew(text(agent), text(cwd), placeOf(place)),
    // A new session with nothing typed into it, in an AgentDeck terminal -> the terminal's id.
    startEmpty: (agent, cwd) => m.launchNew(text(agent), text(cwd), "tab", true),
    // A new session on a prompt -> the terminal's id when it opened in AgentDeck's own terminals ("" in Windows
    // Terminal). inTab: an AgentDeck terminal whatever the "sessions open in" setting - the only kind that can be
    // typed into and stopped from here.
    startOnPrompt: (agent, cwd, prompt, { inTab = false } = {}) => m.launchNewWithPrompt(text(agent), text(cwd), text(prompt, 20000), inTab),
    // Resumes a session; one that runs in a terminal of this computer already is only shown.
    resume: (agent, id, cwd, { inTab = false, place } = {}) => m.launchAgent(text(agent), text(id), text(cwd), inTab, placeOf(place)),
    continueFresh: (cwd, handoff, place) => m.launchFresh(text(cwd), text(handoff, 20000), placeOf(place)),
    // A Claude session of this computer by its id, in whatever terminal or none -> false: nothing was said in it yet.
    rename: (id, name) => m.nameClaudeSession(text(id), text(name, 200)),
    // "Move here": stopped where it runs, resumed in an AgentDeck terminal.
    moveHere: (agent, id) => m.moveToTab(text(agent), text(id)),
    // A session running without a terminal here: node "" this computer, else the computer it runs on.
    stop: (node, agent, id) => m.stopSession(node, agent, id),
    // The transcript goes to the bin (an OpenCode session is deleted by its CLI). This computer's only.
    remove: (agent, id) => m.deleteSession(agent, id),
    // Its terminal comes in front of the user -> { ok, how, reason, ms }.
    focus: (agent, id) => m.focusSession(agent, id)
  };

  // ---------- terminals and the layout ----------
  const terminals = {
    // The window's picture: { activeSpace, spaces, tabs, terminals: [...] } - this computer's and the others' terminals.
    view: () => m.getWorkspaceView(),
    // A shell in a folder of this computer -> the terminal's id (in AgentDeck's own terminals).
    openShell: (cwd, { inTab = false, place } = {}) => m.launchTerminal(text(cwd), null, {}, inTab, placeOf(place)),
    // Any terminal, of this computer or another, in a pane here (place: tab/left/right/up/down; at: beside that pane).
    show: (id, place = "tab", at = "") => m.openTerm(text(id, 64), place, at),
    // Hide: the pane goes, the terminal runs on.
    hide: id => m.hideTerm(text(id, 64)),
    // Stop: the terminal ends on its computer, for every device.
    stop: id => m.stopTerm(text(id, 64)),
    // Keystrokes as a person's typing, into a terminal of this computer or of another one with a pane here.
    input: (id, data) => m.typeInto(text(id, 64), data),
    // A tab's name ("" gives back the automatic one); a Claude session in a tab of one pane is named with it.
    renameTab: (tab, name) => m.renameTab(text(tab, 64), name === "" ? "" : text(name, 200)),
    keepWarm: (id, on) => m.setKeepWarm(text(id, 64), on === true),
    // The computer a terminal runs on: "" this one, a node id, null when unknown.
    nodeOf: id => m.nodeOfTerm(id)
  };
  const layout = {
    // The window's layout commands (main.js runWorkspaceCommand): focus, focus-dir, ratio, zoom, space, show-space,
    // tab, sessions, rename-tab, reorder-tabs, merge-tab, move-pane, detach-pane, close-pane, close-tab, open-term,
    // split.
    command: (cmd, args) => m.runWorkspaceCommand(text(cmd, 32), args && typeof args === "object" ? args : {}),
    COMMANDS: ["focus", "focus-dir", "ratio", "zoom", "space", "show-space", "tab", "sessions", "rename-tab", "reorder-tabs",
      "merge-tab", "move-pane", "detach-pane", "close-pane", "close-tab", "open-term", "split"]
  };

  // ---------- the other computers ----------
  const remote = {
    // [{ id, name, status, ..., data, live, git }] - the paired computers with what they show.
    nodes: () => m.nodesView(),
    selfName: () => m.selfName(),
    // { cwd, kind: shell | new | resume | prompt, agent, sessionId, prompt } -> the terminal's id, in a pane here.
    launch: (node, args) => m.remoteLaunch(text(node, 64), args && typeof args === "object" ? args : {}),
    clone: (node, args) => m.remoteClone(text(node, 64), args && typeof args === "object" ? args : {}),
    addProject: (node, dir) => m.remoteAddProject(text(node, 64), text(dir)),
    homeTerminal: node => m.remoteHomeTerminal(text(node, 64))
  };

  // ---------- ports (by a terminal's id: its computer is found in main) ----------
  const ports = {
    forwards: () => m.forwardsView(),
    list: id => m.listPorts(text(id, 64)),
    // Opens the port in the browser, forwarded first for a terminal of another computer -> the address.
    open: (id, port, opts) => m.openPort(text(id, 64), port, opts),
    copy: (id, port) => m.copyPort(text(id, 64), port),
    // Only the address (forwarded first), nothing opened or copied.
    address: (id, port, https) => m.portAddress(text(id, 64), port, https === true),
    close: (id, port) => m.closePort(text(id, 64), port),
    forget: (id, port) => m.forgetPort(text(id, 64), port)
  };

  // ---------- pairing (main.js meshSettings, what Settings -> Computers calls) ----------
  // The page's state that those answer with carries this computer's pairing code: none of it is passed on.
  const mesh = {
    // Why the mesh is off ("" while it runs).
    error: () => String(m.meshError() || ""),
    // address: host, host:port, or a found computer's id through a relay -> { ok, node: { id, name, already } | error }.
    async pair(address, code) {
      const r = await m.mesh.pair(text(address, 300), text(code, 80));
      return r?.ok ? { ok: true, node: { id: r.node?.id, name: r.node?.name, already: r.node?.already === true } } : { ok: false, error: String(r?.error || "") };
    },
    forget(id) { m.mesh.forget(text(id, 64)); return true; },
    // Here and on every computer and relay paired with this one -> { still: the names of those not reached now }.
    forgetPhone: async id => ({ still: (await m.mesh.forgetPhone(text(id, 64)))?.still || [] })
  };

  // ---------- files: the queue of copies and transfers (file-transfers.js; the "Files" dialog shows the same rows) ----------
  const files = {
    // from: { node, path }, to: { node, folder } (node "" this computer) -> the queue's row.
    send: ({ from, to } = {}) => m.sendFiles(from, to),
    // A copy, or a move across volumes, done on that computer -> the row.
    copy: ({ node, from, to, move } = {}) => m.copyFiles(node, from, to, move === true),
    // A file of this computer offered to a phone linked now -> the row.
    offer: (phone, file) => m.offerFile(phone, file),
    transfers: () => m.transfers.list(),
    stop: id => m.transfers.stop(text(id, 64)),
    clear: () => m.transfers.clear()
  };
  const git = {
    // A changed file of a repository of this computer, in the editor chosen in Settings.
    openFile: (root, file) => m.openChangedFile("", text(root), text(file))
  };

  // ---------- what the Settings window sets beside the preferences ----------
  const settings = {
    // Start with Windows: true/false switches it, anything else asks -> { supported, enabled }.
    autostart: on => m.autostart(on),
    // The proxy settings (network.js): the password only as "saved or not"; save() checks the payload itself.
    network: () => m.network.state(),
    saveNetwork: payload => m.network.save(payload),
    // Claude Code's scratchpad folders (host/scratchpads.js).
    scanScratchpads: () => m.scratchpads.scan(),
    clearScratchpads: () => m.scratchpads.clear(),
    // { menu, dictate, readAloud, editSelection, ask, commandHold } as labels.
    shortcuts: () => m.shortcuts(),
    // name: dictate | readAloud | meetingScreenshot -> { ok: true, value, warning? } | { ok: false, error }.
    setShortcut: (name, keys) => m.setShortcut(text(name, 40), text(keys, 60)),
    // Live Mode's own settings as its Settings tab has them -> { settings, defaults, voices, backends, languages, idle,
    // hasKey, shortcut }; setLiveMode(patch) -> { ok: true, ...the same } | { ok: false, error }.
    liveMode: () => m.liveModeSettings(),
    setLiveMode: patch => m.setLiveModeSettings(patch)
  };

  // ---------- preferences, windows, updates ----------
  const prefs = {
    get: () => m.prefs.get(),
    // Checked key by key by prefs.js; unknown keys are ignored there.
    set: patch => m.prefs.set(patch)
  };
  // The manager window itself, as main has it (null while it is closed), and the same one in sight: opened when it
  // was closed, out of the taskbar, out of the tray.
  const win = () => m.managerWindow() || null;
  function winInSight() {
    let w = win();
    if (!w) { m.showManager(); w = win(); }
    if (!w) throw new Error("AgentDeck's window could not be opened.");
    if (w.isMinimized()) w.restore();
    if (!w.isVisible()) w.show();
    return w;
  }
  const windowActions = {
    show: () => m.showManager(),
    showSpace: key => m.showSpace(key),
    showTab: id => m.showTab(id),
    inFront: () => m.managerInFront(),
    openSettings: pane => m.openSettings(pane),
    openHistory: () => m.openHistory(),
    // http and https only; where links go is the user's setting.
    openLink: url => m.openLink(text(url, 8192)),
    // Folders only.
    openFolder: p => (m.isDir(p) ? m.openPath(p) : t("errors.folderMissing")),
    // Out of sight, the app stays in the tray -> whether there was a window to hide.
    hide: () => m.hideManager(),
    // The window's own states (Live Mode's set_window_state). Minimising needs a window; the others open it first.
    minimize() {
      const w = win();
      if (!w) throw new Error("AgentDeck's window is closed, so there is nothing to minimise.");
      w.minimize();
      return true;
    },
    maximize() {
      const w = winInSight();
      if (w.isFullScreen()) w.setFullScreen(false);
      w.maximize();
      return true;
    },
    // Out of the taskbar and out of maximised; full screen is left by fullScreen(false).
    restore() {
      const w = winInSight();
      if (w.isMaximized()) w.unmaximize();
      return true;
    },
    // Leaving full screen with no window, or with one that is not in it, changes nothing.
    fullScreen(on) {
      if (on === true) winInSight().setFullScreen(true);
      else if (win()?.isFullScreen()) win().setFullScreen(false);
      return true;
    },
    // -> { open: false } or { open: true, visible, minimized, maximized, fullScreen, focused }.
    state() {
      const w = win();
      if (!w) return { open: false };
      return { open: true, visible: w.isVisible(), minimized: w.isMinimized(), maximized: w.isMaximized(), fullScreen: w.isFullScreen(), focused: w.isFocused() };
    },
    quit: () => m.quit(),
    // Every terminal of this computer stops and the app quits -> whether it went ahead. While terminals run the
    // system's own dialog asks first - unless confirmed: the user already said yes (Live Mode's confirmation), so it
    // is not asked twice. A meeting that records asks its own question either way.
    async stopAllAndQuit({ confirmed = false } = {}) {
      const running = m.countRunningTerminals();
      if (running && confirmed !== true && !(await m.askStopAll(running))) return false;
      // Asked before anything stops: the answer can be no.
      if (!(await m.confirmMeetingsQuit())) return false;
      await m.stopAllNow();
      return true;
    }
  };
  const updates = {
    state: () => m.updater.state(),
    check: () => m.updater.check(),
    download: () => m.updater.download(),
    install: () => m.updater.install()
  };
  const centre = {
    open: () => m.openCentre(),
    send: s => m.sendToCentre(text(s, 20000))
  };

  return { PLACES, projects, groups, sessions, terminals, layout, remote, ports, mesh, files, git, settings, prefs, window: windowActions, updates, centre };
}

module.exports = { createAppActions, PLACES };
