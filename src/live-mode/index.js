// Live Mode in the main process: the parts put together. One spoken conversation with the whole of AgentDeck -
// the watcher (what the sessions do), answers and input (reading a session and talking back to it), the toolbox
// (everything the voice model's backend may call), the hidden audio page and the engine that holds the session
// with the service - and the IPC channels the manager window's view talks over (live-mode-view.js): the view's six,
// and the two of the bridge the other way (ui-bridge.js), over which a tool asks the page for what only it can do.
//
// Nothing here requires Electron: main.js hands in what is its own (`m`), a test hands in fakes
// (scripts/test-live-mode-wiring.js):
//   handle(channel, fn)        registers an IPC handler (main.js handle(): only the app's own windows, errors in words)
//   send(channel, payload)     to the manager window (nothing when it is closed)
//   host, served, links        host/index.js, mesh/serve.js, mesh/links.js
//   terminals                  the host's terminals (default host.terminals)
//   app                        the desktop's action table (app-actions.js), or a function that returns it
//   remoteLive()               [[node id, live list]] of the paired computers that are online (their "live" push)
//   remoteData(node)           { sessions, registry } as that computer last told
//   settings                   voice/settings.js (getApiKey, getLiveMode / load)
//   getVoice()                 the voice controller once it runs (setLiveMode, api), else null
//   meetings, prefs            meetings/app.js (api), prefs.js
//   fetch, WebSocket           network.fetch and the `ws` package's class
//   proxied()                  -> true when the network settings send api.openai.com through a proxy (Live Mode's
//                              WebRTC audio cannot use one: it fails early with a clear error)
//   BrowserWindow, resolveDevice   for the hidden page (page.js); or `page`, a ready one
//   t, log, now, setTimer, clearTimer; pollTimer(fn, ms) -> stop: the watcher's and the input queue's timer
//   powerMonitor               Electron's: the computer going to sleep ends a conversation (it is not resumed)
//   toolDeps                   more for the tool areas, as they are (deps of tools/index.js)
//
// The parts are built on the first start, not with the application: an area file that does not load stops Live
// Mode's start with its reason and nothing else. They live until the application quits; what belongs to one
// conversation ends with it - the watcher looks only while a conversation is on, the page's window and the socket
// are the engine's to close, confirmations still open are dropped, and dictation, voice commands and reading aloud
// are held off for as long (voice/controller.js setLiveMode).
//
// The other place a conversation can run is a paired phone (`phone`: remote.js, reached over the mesh). It shares the
// watcher, the answers and the input queue with the window's and nothing else - an engine, a toolbox and a page of its
// own - and there is one conversation at a time between the two: the window's start is refused while a phone's is on
// (the window says so and can end it), a phone's start while the window's is on needs its `takeover`. A phone's does
// not hold off dictation (its microphone is not here) and goes on when the window closes.
const { createWatcher, toRef } = require("./watcher");
const { createAnswers } = require("./answers");
const { createInput } = require("./input");
const { createToolbox } = require("./tools");
const { createEngine } = require("./engine");
const { createPage } = require("./page");
const { createRemote } = require("./remote");
const { countNews } = require("./watch");
const { createUiBridge, CHANNELS: BRIDGE_CHANNELS } = require("./ui-bridge");

const VIEW_CHANNELS = ["livemode:start", "livemode:stop", "livemode:mute", "livemode:state", "livemode:action", "livemode:text"];
// The window's notice of a conversation with a phone: what it is now, and its End.
const PHONE_CHANNELS = ["livemode:phone", "livemode:phone-end"];
const CHANNELS = [...VIEW_CHANNELS, ...PHONE_CHANNELS, ...BRIDGE_CHANNELS];
// The tools of the other areas whose point is to show something in the window's normal interface: Live Mode's view
// steps aside for them, as it does for the layout tools (tools/layout.js, which say so themselves).
const SHOWING = new Set(["show_terminal", "show_session", "show_project", "open_terminal", "open_command_centre"]);
const READING_MS = 3 * 60 * 1000;   // a card says "Stop reading" this long at most: nothing tells when the voice is done
const COUNT_FILES = 12, COUNT_MS = 1500;
// A diff card's numbers (git diff per file) are read again at most this often, never two readings at once, and
// only for a card that is on the stage: the cards follow every change of every session.
const COUNT_AGAIN_MS = 30_000;
const ON = ["connecting", "live", "standby"];
const isObject = v => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const off = () => ({ type: "state", state: "off", muted: false, startedAt: 0, seconds: 0, sessions: [], views: [], activity: [], transcript: [] });

function initLiveMode(m = {}) {
  const now = m.now || Date.now;
  const t = typeof m.t === "function" ? m.t : key => key;
  // One line of what happened, never what was said: the parts log names, codes and times only.
  const log = line => { try { m.log?.(String(line)); } catch {} };
  let parts = null, starting = null, on = false, disposed = false;
  let shared = null, ending = null;  // what both kinds of conversation use; the window's stop() under way
  const lookers = new Set();         // who needs the watcher now: "window", "phone"
  const reading = new Map(); // an answer card being read aloud: its view id -> the timer that ends the mark
  const counted = new Map(); // a diff card's view id -> { root, at, counts: Map(path -> { added, removed }), running }
  const setTimer = m.setTimer || setTimeout, clearTimer = m.clearTimer || clearTimeout;

  // ---------- the window's interface by name ----------
  // There from the start (the page says "ready" as it loads, long before a conversation). isOpen: main's word on
  // whether the window exists, when it gives one (m.windowOpen).
  const bridge = m.ui || createUiBridge({ handle: m.handle, send: m.send, isOpen: typeof m.windowOpen === "function" ? m.windowOpen : null, setTimer: m.setTimer, clearTimer: m.clearTimer, log });
  // Live Mode's view steps aside into its compact form, so what was just shown in the window is seen. Never an
  // error: with no page there is nothing to step aside from.
  const stepAside = async () => {
    if (!bridge.available()) return false;
    try { await bridge.call("live.compact", { on: true }); return true; } catch { return false; }
  };
  const ui = { call: (command, args, opts) => bridge.call(command, args, opts), available: () => bridge.available(), stepAside };

  // ---------- what follows the conversation's state ----------
  function setVoice(live) {
    try { m.getVoice?.()?.setLiveMode?.(live); } catch (e) { log(`live-mode: the voice controller did not follow (${e?.name || "Error"})`); }
  }
  function look(who, needed) {
    if (needed === lookers.has(who)) return;
    if (needed) lookers.add(who); else lookers.delete(who);
    if (!shared) return;
    if (lookers.size) shared.watcher.start(); else shared.watcher.stop();
  }
  function follow(state) {
    const live = ON.includes(state);
    if (live === on) return;
    on = live;
    setVoice(live);
    if (!parts) return;
    look("window", live);
    if (live) return;
    for (const timer of reading.values()) clearTimer(timer);
    reading.clear();
    counted.clear();
    // A question nobody answered does not outlive the conversation it was asked in.
    for (const c of parts.toolbox.confirmations.list()) parts.toolbox.confirmations.cancel(c.id);
  }
  function emit(event) {
    if (event?.type === "state") follow(event.state);
    try { m.send?.("livemode:event", event); } catch {}
  }

  // ---------- the settings ----------
  // voice/settings.js getLiveMode(): the keys of protocol.js DEFAULTS with the recorder's microphone. Without it
  // (an older settings module) the `liveMode` object as saved; without that, the defaults.
  function readSettings() {
    try {
      const s = m.settings;
      if (typeof s?.getLiveMode === "function") return s.getLiveMode();
      const v = s?.load?.() || {};
      return { ...(isObject(v.liveMode) ? v.liveMode : {}), microphoneDeviceId: v.microphoneDeviceId, microphoneName: v.microphoneName };
    } catch { return {}; }
  }
  async function getApiKey() {
    try { return await m.settings.getApiKey("OpenAI"); } catch { return ""; }
  }

  // ---------- the parts ----------
  // What the window's conversation and a phone's have in common, and what their toolboxes are made of.
  function buildShared() {
    const { host, links } = m;
    const terminals = m.terminals || host.terminals;
    const app = typeof m.app === "function" ? m.app() : m.app;
    const sessionsData = node => (node ? m.remoteData?.(node) : host.sessions?.get?.()) || null;
    const timer = typeof m.pollTimer === "function" ? { setTimer: m.pollTimer } : {};
    const watcher = createWatcher({ liveSessions: () => host.liveSessions(), remoteLive: () => m.remoteLive?.() || null, sessionsData, now, ...timer });
    const answers = createAnswers({ host, links });
    const input = createInput({ host, links, terminals, watcher, now, ...timer,
      // What the prompt line of an agent holds, as the window drew it; nobody to ask while the window is closed.
      readLine: term => (ui?.available?.() ? ui.call("terminal.prompt", { term }, { timeout: 1500 }) : null) });
    const toolDeps = {
      host, served: m.served, links, app, prefs: m.prefs, meetings: m.meetings?.api || null, ui,
      // Not there until voice has started, and never where voice does not run: asked for when a tool needs it.
      voice: () => m.getVoice?.()?.api || null,
      input, answers, watcher, t, now, log, ...(isObject(m.toolDeps) ? m.toolDeps : {})
    };
    return { host, app, sessionsData, watcher, answers, input, toolDeps };
  }
  // The stage a toolbox shows its cards on is its engine's, which is made after it: handed over as a door that opens
  // once the engine is there.
  function stageDoor() {
    const door = { engine: null };
    door.stage = { show: view => door.engine.stage.show(view), dismiss: view => door.engine.stage.dismiss(view), list: () => door.engine.stage.list() };
    return door;
  }
  function build() {
    shared ||= buildShared();
    const { host, app, sessionsData, watcher, answers, input, toolDeps } = shared;
    const page = m.page || createPage({ BrowserWindow: m.BrowserWindow, resolveDevice: m.resolveDevice, t, log });
    const door = stageDoor();
    const tools = createToolbox({ stage: door.stage, ...toolDeps });
    // The same toolbox, with one thing after a tool that shows something in the window: the view steps aside.
    const toolbox = Object.assign(Object.create(tools), {
      async call(name, args, ctx) {
        const r = await tools.call(name, args, ctx);
        if (r?.ok && SHOWING.has(name)) await stepAside();
        return r;
      }
    });
    const engine = door.engine = createEngine({
      fetch: m.fetch, WebSocket: m.WebSocket, getApiKey, toolbox, watcher, answers, page, emit, settings: readSettings, proxied: m.proxied,
      now, setTimer: m.setTimer, clearTimer: m.clearTimer, log, t, fillView: view => fillView(view, { host, app, sessionsData })
    });
    for (const name of toolbox.missing()) log(`live-mode: no tools for ${name} yet`);
    return { watcher, answers, input, toolbox, engine, page, app, host };
  }

  // The folder a diff card is about: its session's (this computer's or, as that computer last told, another's), or
  // its project's by name. -> { node, dir, name } | null.
  function folderOf(view, { app, sessionsData }) {
    const ref = view.props.sessionKey ? toRef(view.props.sessionKey) : null;
    if (ref) {
      const dir = sessionsData(ref.node)?.sessions?.find(s => s.agent === ref.agent && s.id === ref.id)?.cwd || "";
      return dir ? { node: ref.node || "", dir, name: view.props.project || "" } : null;
    }
    const name = String(view.props.project || "").toLowerCase();
    const p = name ? (app?.projects?.list?.()?.projects || []).find(x => !x.node && String(x.name).toLowerCase() === name) : null;
    return p ? { node: "", dir: p.path, name: p.name } : null;
  }
  // The lines a patch adds and removes.
  function countLines(patch) {
    let added = 0, removed = 0;
    for (const line of String(patch || "").split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    }
    return { added, removed };
  }
  // What the engine cannot fill by itself. A diff card: the changes of a project's or a session's folder, as the Git
  // panel has them (host/git-status.js: the list is what was last read, so a repository never looked at stays
  // "loading"), with the lines added and removed of the first few files where git gives them in time (each file's
  // own diff, as the Git panel reads it - a card must not wait long for its numbers). An answer card: whether it is
  // being read aloud.
  async function fillView(view, { host, app, sessionsData }) {
    if (view.view === "answer_card") return { reading: reading.has(view.id) };
    if (view.view !== "diff_summary") return null;
    const git = host.git?.get?.();
    if (!isObject(git?.repos)) return null;
    const norm = p => (host.git.norm || host.sessions.norm)(p);
    const where = folderOf(view, { app, sessionsData });
    if (!where || where.node) return null;
    const name = where.name || view.props.project || "";
    const at = norm(where.dir);
    const root = Object.keys(git.repos).filter(r => at === r || at.startsWith(r.replace(/\/$/, "") + "/")).sort((a, b) => b.length - a.length)[0];
    const repo = root ? git.repos[root] : null;
    if (!repo || !Array.isArray(repo.files)) return null;
    // The card's scope: "staged" lists what the next commit takes (and counts only its staged lines); "working" (the
    // default) what is not staged yet - changed, untracked and conflicted files, with their unstaged lines.
    const staged = view.props.scope === "staged";
    const raw = s => String(s || "");
    const conflict = s => /U/.test(s) || s === "AA" || s === "DD";
    const inScope = s => (staged ? s !== "??" && s[0] !== "." && !conflict(s) : s === "??" || s[1] !== "." || conflict(s));
    const files = repo.files.filter(f => inScope(raw(f.status))).slice(0, 200).map(f => ({ path: String(f.path || ""), status: raw(f.status).replace(/\./g, "").trim() }));
    if (typeof host.git.diff === "function") {
      // Cards that left the stage take their numbers with them.
      const onStage = new Set((parts?.engine.stage.list() || []).map(v => v.id));
      for (const id of counted.keys()) if (id !== view.id && !onStage.has(id)) counted.delete(id);
      let memo = counted.get(view.id);
      if (!memo || memo.root !== root || memo.staged !== staged) { memo = { root, staged, at: 0, counts: new Map(), running: null }; counted.set(view.id, memo); }
      if (!memo.running && now() - memo.at >= COUNT_AGAIN_MS) {
        const counts = new Map(), first = memo.at === 0;
        memo.at = now();
        memo.running = (async () => {
          const until = Date.now() + COUNT_MS;
          for (const f of files.slice(0, COUNT_FILES)) {
            if (Date.now() > until) break;
            try {
              const d = await host.git.diff({ root: repo.root || root, file: f.path });
              counts.set(f.path, countLines((staged ? [d?.staged] : [d?.unstaged, d?.untracked]).filter(Boolean).join("\n")));
            } catch { break; }
          }
          memo.counts = counts;
        })().finally(() => { memo.running = null; });
        // The first reading of a card is waited for (it has no numbers yet); a later one is not.
        if (first) await memo.running.catch(() => {});
      }
      for (const f of files) if (memo.counts.has(f.path)) Object.assign(f, memo.counts.get(f.path));
    }
    return { project: name, branch: String(repo.branch || ""), files };
  }

  // ---------- a conversation with a phone ----------
  const phoneChanged = () => { try { m.send?.("livemode:phone", phone.state()); } catch {} };
  const phone = typeof m.links?.on !== "function" ? null : createRemote({
    links: m.links, getApiKey, proxied: () => m.proxied?.(), looking: needed => look("phone", needed), onChange: () => phoneChanged(),
    // The window's own is over the moment its End is asked: its session is closed beside the phone's new one, and its
    // voice is silent meanwhile.
    window: {
      holds: () => Boolean(starting) || (on && !ending),
      end(name) {
        Promise.resolve().then(() => parts?.page.duck?.(true)).catch(() => {});
        stop({ reason: "phone", name }).catch(() => {});
      }
    },
    prepare() {
      shared ||= buildShared();
      const door = stageDoor();
      // caller: the phone it is for, chain: what the user gave work to by voice (watch.js), rest: whether that phone
      // can wait - all known once one asks (makeEngine).
      const awaiting = Object.fromEntries(["give", "isOpen", "hear", "prompt", "forgetPrompt"].map(k => [k, (...a) => door.chain?.[k](...a)]));
      const standBy = scope => {
        if (!door.engine.standBy()) throw new Error("This conversation cannot rest now.");
        if (scope) door.chain.scope = scope;
        return door.chain.awaited();
      };
      return { door, toolbox: createToolbox({ stage: door.stage, ...shared.toolDeps, audioOnly: true, caller: () => door.caller || "", locked: () => door.locked?.() === true, awaiting, standBy, canRest: () => Boolean(door.rest) }) };
    },
    makeEngine: ({ door, toolbox }, { page, emit, getApiKey: key, proxied, language, log: say, caller, locked, chain, rest }) => (Object.assign(door, { caller, locked, chain, rest }), door.engine = createEngine({
      fetch: m.fetch, WebSocket: m.WebSocket, getApiKey: key, toolbox, watcher: shared.watcher, answers: shared.answers, page, emit, proxied, audioOnly: true, mine: chain, rest,
      settings: () => {
        const s = readSettings();
        // Every change of the tools in the middle of a talk throws the backend's prompt cache away: a phone's session
        // keeps one list from beginning to end, unless the user chose otherwise. With a phone that can wait there is no
        // standby of the service's, and the engine itself ends what is quiet. The language to start in is the one
        // chosen here, for every conversation with this computer; the phone's own only when none is.
        return { ...s, ...(s.toolExposureChosen ? {} : { toolExposure: "dispatch" }), ...(rest ? { idleTimeoutS: 0, standbyEndMinutes: 0 } : {}), ...(language && !s.language ? { language } : {}) };
      },
      now, setTimer: m.setTimer, clearTimer: m.clearTimer, log: line => say(String(line).replace(/^live-mode: /, "")), t
    })),
    watcher: () => shared?.watcher || null, answers: () => shared?.answers || null,
    // For the sentence at the start of a conversation: what finished since then, and what waits, on every computer.
    async counts(since) {
      const { host, sessionsData } = shared;
      const remote = m.remoteLive?.() || [];
      return countNews([["", await host.liveSessions()], ...remote], sessionsData, since);
    },
    now, setTimer: m.setTimer, clearTimer: m.clearTimer, log, times: m.phoneTimes
  });
  const phoneState = () => phone?.state() || { on: false };
  function phoneEnd() { phone?.end("window"); return { ok: true }; }

  // ---------- the six calls ----------
  // Never twice: a start that is under way is the one start there is, and the engine itself answers ok at once
  // while a conversation is on.
  function start() {
    if (disposed) return Promise.resolve({ ok: false, error: "" });
    if (starting) return starting;
    // One conversation at a time: the phone's is not cut off by a key pressed here - the window says who has it, and
    // its notice ends it (phoneEnd).
    if (phone?.holds()) return Promise.resolve({ ok: false, error: t("liveMode.error.phone", { name: phone.state().name || "?" }) });
    const mine = starting = (async () => {
      try { parts ||= build(); }
      catch (e) {
        // A tool area that does not load: the programmer's words, with nothing of the user's in them.
        const why = String(e?.message || e).split("\n")[0].slice(0, 300);
        log(`live-mode: could not be set up: ${why}`);
        emit({ type: "state", state: "error", muted: false, startedAt: 0, seconds: 0, error: why, errorCode: "setup" });
        return { ok: false, error: why };
      }
      const r = await parts.engine.start();
      return r?.ok ? { ok: true } : { ok: false, error: String(r?.error || "") };
    })().finally(() => { if (starting === mine) starting = null; });
    return mine;
  }
  // why: engine.js stop(), for an end that is not the user's.
  async function stop(why) {
    // End lets go of a start under way (one whose session is still being made, or stalled): the next Start makes a
    // new conversation instead of waiting on it. The engine cancels that start itself.
    starting = null;
    if (!parts) { follow("off"); return { ok: true }; }
    const mine = ending = parts.engine.stop(why?.reason ? why : undefined);
    try { await mine; } finally { if (ending === mine) ending = null; }
    if (!starting) follow("off");
    return { ok: true };
  }
  const mute = value => (parts ? parts.engine.mute(value === true) : { ok: false, muted: false });
  const state = () => (parts ? parts.engine.state() : off());
  const text = value => (parts && typeof value === "string" ? parts.engine.text(value) : { ok: false, error: "" });

  // ---------- what the user did on the screen ----------
  const keyOf = value => (typeof value === "string" ? toRef(value.slice(0, 300))?.key || "" : "");
  // A session's answer on the stage, beside what is there.
  async function showAnswer(key) {
    if (!on || !key || !parts.watcher.get(key)) return { ok: false, error: "" };
    await parts.engine.stage.show({ id: `answer-${key}`.replace(/[^\w.:|-]/g, "_").slice(0, 120), view: "answer_card", props: { sessionKey: key }, mode: "add" });
    return { ok: true, handled: true };
  }
  // Its terminal comes up in the window and Live Mode's view steps aside for it (the conversation goes on in its
  // compact form). A session that runs outside AgentDeck comes up in its own window, which needs no stepping aside.
  async function openSession(key) {
    const ref = toRef(key), s = parts.watcher.get(key);
    if (!ref) throw new Error(t("errors.invalidSession"));
    if (s?.term) { await parts.app.terminals.show(s.term); await stepAside(); }
    else if (!ref.node) await parts.app.sessions.focus(ref.agent, ref.id);
    else throw new Error(t("errors.invalidSession"));
  }
  // The Git panel on the repository of a diff card's folder, Live Mode's view aside. With no page to show it in
  // (or one that does not know the command) the project's space comes up, as before.
  async function openGitPanel(view) {
    const where = folderOf(view, { app: parts.app, sessionsData: node => (node ? m.remoteData?.(node) : parts.host.sessions?.get?.()) || null });
    if (where && bridge.available()) {
      try { await bridge.call("git.open", { node: where.node, path: where.dir }); return true; } catch {}
    }
    if (view.props.sessionKey) { await openSession(view.props.sessionKey); return true; }
    if (!where) return false;
    await parts.app.projects.show(parts.app.projects.spaceFor(where.dir));
    await stepAside();
    return true;
  }
  // "Read aloud" on an answer card: asked of the assistant as a typed message is (the engine's text()), so it reads
  // the answer in the conversation's own voice; the card offers "Stop reading" meanwhile. Nothing tells when the
  // voice is done, so the card goes back by itself after a while.
  async function redraw(id) {
    const view = parts?.engine.stage.list().find(v => v.id === id);
    if (!view || !on) return;
    try { await parts.engine.stage.show({ id: view.id, view: view.view, props: view.props, mode: "add" }); } catch {}
  }
  async function markReading(view, is) {
    clearTimer(reading.get(view.id));
    reading.delete(view.id);
    if (is) reading.set(view.id, setTimer(() => { reading.delete(view.id); redraw(view.id); }, READING_MS));
    await redraw(view.id);
  }
  async function readAloud(view) {
    const key = view.props.sessionKey, ref = toRef(key);
    if (!ref || !/^[A-Za-z]{1,20}$/.test(ref.agent) || !/^[\w.:-]{1,120}$/.test(ref.id)) throw new Error(t("errors.invalidSession"));
    // The application's own words with the session's key and nothing else: its title is whatever the session wrote,
    // so the tool looks it up; it is never part of a message. And it is a button, not a turn of the user
    // (engine.request): it answers no confirmation.
    const r = parts.engine.request(`The user pressed "Read aloud" on the answer card of the session with sessionKey ${ref.key}. Call read_aloud with session set to exactly that sessionKey and read its answer out to the user.`);
    if (!r?.ok) throw new Error(r?.error || t("liveMode.error.notConnected"));
    await markReading(view, true);
    return true;
  }
  // The clicks the engine leaves to the application (handled: false). -> whether something was done.
  async function carryOut(view, what, value) {
    const key = keyOf(value);
    if (what === "focus" && view.view === "session_list") return (await showAnswer(key)).ok;
    if (what === "open" && (view.view === "answer_card" || view.view === "summary_card")) { await openSession(key); return true; }
    if (what === "open" && view.view === "diff_summary") return openGitPanel(view);
    if (what === "read" && view.view === "answer_card") return readAloud(view);
    // Silent at once (the page's playback is ducked) and the model told to stop.
    if (what === "stop-reading") { parts.engine.hush(); if (view.view === "answer_card") await markReading(view, false); return true; }
    // An option of the question a session asks, clicked on its answer card: the key that picks it goes into the
    // session - only for a question with options of its own (never an approval: those have none here), and only
    // while the session still asks what the card shows (input.js `expect`). The question, its options and its
    // identity are the card's own, as it was filled for the page - never the session's question of now, which may be
    // another one with the same keys.
    if (what === "choose" && view.view === "answer_card") {
      const q = view.data?.question;
      const option = q?.kind === "question" && Array.isArray(q.options) ? q.options.find(o => String(o?.id) === String(value)) : null;
      if (!option || !isObject(q.expect)) return false;
      const r = await parts.input.choose(view.props.sessionKey, option.id, { expect: q.expect });
      if (!r.ok) throw new Error(r.message);
      return true;
    }
    // "Stop" beside a working session of a progress card: Esc into its turn, as interrupt_session does.
    if (what === "cancel" && view.view === "task_progress" && (view.props.sessionKeys || []).includes(key)) {
      const r = await parts.input.interrupt(key);
      if (!r.ok) throw new Error(r.message);
      return true;
    }
    return false;
  }
  async function action(payload) {
    if (!parts || !isObject(payload)) return { ok: false, error: "" };
    const viewId = typeof payload.viewId === "string" ? payload.viewId : "", what = typeof payload.action === "string" ? payload.action : "";
    try {
      // The sessions strip is no card of the stage: a click there puts that session's answer on it.
      if (viewId === "sessions") return what === "focus" ? await showAnswer(keyOf(payload.value)) : { ok: false, error: "" };
      const view = parts.engine.stage.list().find(v => v.id === viewId);
      const r = await parts.engine.action(payload);
      if (!r || r.handled !== false || !view) return r;
      return { ok: true, handled: await carryOut(view, what, payload.value) };
    } catch (e) {
      log(`live-mode: the action ${what.replace(/[^\w-]/g, "").slice(0, 40)} failed (${typeof e?.code === "string" ? e.code : e?.name || "Error"})`);
      return { ok: false, handled: true, error: String(e?.message || "").split("\n")[0].slice(0, 300) };
    }
  }

  // The computer goes to sleep: the conversation ends here and now, cleanly (on waking its peer connection would fail
  // and a new session - billed, the microphone open - would be made by itself). Waking starts nothing; one still on
  // then (a sleep that was not reported) is ended the same way. The view says why it ended.
  function asleep() {
    phone?.end("sleep");
    if (!parts || !on) return;
    log("live-mode: the computer is going to sleep; the conversation ends");
    Promise.resolve().then(() => parts.engine.stop({ reason: "sleep" })).then(() => follow("off")).catch(() => {});
  }
  const power = m.powerMonitor;
  if (typeof power?.on === "function") { power.on("suspend", asleep); power.on("resume", asleep); }

  const calls = { "livemode:start": start, "livemode:stop": () => stop(), "livemode:mute": mute, "livemode:state": state, "livemode:action": action, "livemode:text": text, "livemode:phone": phoneState, "livemode:phone-end": phoneEnd };
  for (const channel of [...VIEW_CHANNELS, ...PHONE_CHANNELS]) m.handle?.(channel, calls[channel]);

  // The application quits: the conversation ends, the page's window goes, nothing is left listening.
  async function dispose() {
    if (disposed) return;
    disposed = true;
    const p = parts, both = [phone?.dispose()];
    if (p) both.push(p.engine.destroy());
    await Promise.allSettled(both);
    if (shared) {
      shared.watcher.stop();
      shared.input.cancel();
      shared.input.dispose();
    }
    try { p?.page.destroy?.(); } catch {}
    bridge.dispose?.();
    if (typeof power?.removeListener === "function") { power.removeListener("suspend", asleep); power.removeListener("resume", asleep); }
    follow("off");
  }

  return {
    start, stop, mute, state, action, text, dispose,
    isOn: () => on,
    // Conversations with phones, for the mesh (serve.js voice.*); null where there is no mesh.
    phone,
    // The window's interface by name (ui-bridge.js): { call, available, stepAside }.
    ui,
    // The parts once they are built (a test's, and a second wiring pass's, way in).
    parts: () => parts
  };
}

module.exports = { initLiveMode, CHANNELS };
