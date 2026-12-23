// What the buttons of Live Mode's cards do in main (src/live-mode/index.js), with the real toolbox, watcher, answers,
// input and engine over fakes of what is outside them (as scripts/test-live-mode-wiring.js has them) and a fake of
// the window's page behind the bridge:
//   - "Open the session" on an answer card: the session's terminal comes up and Live Mode's view steps aside for it;
//   - "Open in the Git panel" on a diff card: the Git panel on that project's repository (not the project's space),
//     and the card's files with the lines added and removed;
//   - "Read aloud" on an answer card: asked of the assistant in the application's own words (the session's key, not
//     its title; not a turn of the user), the card then offers "Stop
//     reading", and that silences it (the page's playback ducked, the model told to stop);
//   - a tool of another area whose point is to show something (show_terminal) makes the view step aside too.
// Run: node scripts/test-live-mode-cards.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { initLiveMode } = require("../src/live-mode");
const { createAppActions } = require("../src/live-mode/app-actions");
const { createSendText } = require("../src/host/send-text");
const { createTyped } = require("../src/host/typed");
const { normalizeView } = require("../src/live-mode-stage");
const i18n = require("../src/i18n");

const settle = () => new Promise(resolve => setImmediate(resolve));
const settleFor = async ms => { await new Promise(resolve => setTimeout(resolve, ms)); await settle(); };
const ANSWER = "There are **seven** open tickets. Two of them are about the login form.";
const PATCH = "@@ -1,3 +1,4 @@\n context\n+one more line\n+and another\n-a line that went\n";

// ---------- fakes of the outside (scripts/test-live-mode-wiring.js) ----------
function fakeClock() {
  let t = 1_700_000_000_000, seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: t + Math.max(0, ms), fn, id }); return id; },
    clearTimer(id) { timers.delete(id); },
    async advance(ms) {
      const end = t + ms;
      await settle();
      for (;;) {
        const due = [...timers.values()].filter(x => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id);
        t = Math.max(t, due.at);
        due.fn();
        await settle();
      }
      t = end;
      await settle();
    }
  };
}
function fakeNet() {
  const sockets = [];
  let n = 0;
  async function fetch() { n++; return { ok: true, status: 201, json: async () => ({ session: { id: `live_test${n}` }, transport: { type: "webrtc", sdp: `answer-sdp-${n}` } }) }; }
  class WebSocket {
    constructor() { this.sent = []; this.readyState = 0; this.handlers = {}; sockets.push(this); }
    on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
    fire(type, ...args) { for (const fn of this.handlers[type] || []) fn(...args); }
    send(text) { if (this.readyState !== 1) throw new Error("not open"); this.sent.push(JSON.parse(text)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close"); }
    terminate() { this.close(); }
    open() { this.readyState = 1; this.fire("open"); }
    push(event) { this.fire("message", Buffer.from(JSON.stringify(event)), false); }
  }
  return { fetch, WebSocket, last: () => sockets.at(-1) };
}
function fakeAudioPage() {
  const calls = [];
  return {
    calls,
    async offer() { return "offer-sdp"; }, async answer() {}, async mute() {}, async duck(on) { calls.push(["duck", on]); }, async stop() {}, destroy() {},
    onLevels: () => () => {}, onState: () => () => {}
  };
}

// One computer, one project with a repository, one session running in an AgentDeck terminal that has answered.
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-live-cards-"));
  const demo = path.join(dir, "demo");
  fs.mkdirSync(demo);
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const SESSION = "sess-new-5555", TERM = "term-new-ffff", key = `|Claude:${SESSION}`;
  const transcript = path.join(dir, `${SESSION}.jsonl`);
  fs.writeFileSync(transcript, [
    { type: "user", timestamp: "2026-01-05T10:00:01Z", message: { role: "user", content: "count the open tickets" } },
    { type: "assistant", timestamp: "2026-01-05T10:00:05Z", message: { role: "assistant", content: [{ type: "text", text: ANSWER }], id: "m1", model: "test" } }
  ].map(x => JSON.stringify(x)).join("\n") + "\n");
  const registry = { projects: [{ name: "Demo", path: demo }], groups: [], removed: [], order: "activity", lastAdded: "" };
  const sessions = [{ agent: "Claude", id: SESSION, cwd: demo, title: "Count the tickets", prompt: "count the open tickets", updatedAt: 1, file: transcript }];
  const tabs = [{ id: TERM, cwd: demo, title: "Count the tickets", agent: "Claude", sessionId: SESSION, exited: false }];
  const live = [{ agent: "Claude", id: SESSION, cwd: demo, status: "idle", statusAt: 1000, subagents: [], term: TERM }];
  const calls = [], diffs = [];
  const data = () => ({ registry, sessions, agents: ["Claude"] });
  const typedState = createTyped(() => ({ lastInputAt: 0 }));
  const terminals = { getTabs: () => tabs, type() {}, input() {}, close: () => true, ...typedState };
  const liveSessions = async () => live;
  const host = {
    sessions: { norm, data: async () => data(), get: () => data() },
    liveSessions, terminals, findTranscript: () => "", preview: async () => ({ messages: [] }),
    sendText: createSendText({ terminals, liveSessions }), launch: { stopSession: async () => true },
    git: {
      norm,
      get: () => ({ repos: { [norm(demo)]: { root: demo, branch: "feat/tickets", files: [{ path: "src/tickets.js", status: ".M" }, { path: "notes/new.md", status: "??" }, { path: "logo.png", status: ".M" }] } } }),
      // As git-status.js diff(): the patch of each part; a binary file has none.
      diff: async ({ root, file }) => { diffs.push([root, file]); return file === "logo.png" ? { binary: true } : file === "notes/new.md" ? { untracked: "@@ -0,0 +1,2 @@\n+first\n+second\n" } : { staged: "", unstaged: PATCH }; }
    }
  };
  const links = { self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [], online: () => false, on() {}, call: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); } };
  const text = (v, max = 4096) => { if (typeof v !== "string" || !v || v.length > max) throw new Error("invalid data"); return v; };
  const note = name => (...a) => { calls.push([name, ...a]); return true; };
  const app = createAppActions({
    readRegistry: () => structuredClone(registry), saveRegistry: d => d, text, t: i18n.t, isDir: () => true,
    isOwnFolder: () => false, getSpaceFor: cwd => norm(cwd), showSpace: note("showSpace"),
    getWorkspaceView: () => ({ activeSpace: "", spaces: {}, tabs: {}, terminals: tabs.map(x => ({ ...x, node: "", paned: true, viewers: [] })) }),
    openTerm: note("openTerm"), typeInto: note("typeInto"), focusSession: note("focusSession"), nodesView: () => [], showManager: note("showManager"),
    prefs: { get: () => ({}), set: () => ({}) }, updater: { state: () => ({}) }
  });
  // The window's page behind the bridge: there or not, and what it was asked.
  const ui = { there: true, asked: [], refuses: false, available: () => ui.there, dispose() {},
    async call(command, args) { ui.asked.push([command, args]); if (ui.refuses) throw new Error("The window has no such command."); return { ok: true }; } };
  const clock = fakeClock(), net = fakeNet(), page = fakeAudioPage();
  const handlers = {}, events = [];
  const lm = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; }, send: (_channel, payload) => { events.push(JSON.parse(JSON.stringify(payload))); },
    host, served: { api: async () => { throw new Error("not served here"); } }, links, terminals, app: () => app, prefs: { get: () => ({}), set: () => ({}) },
    remoteLive: () => [], remoteData: () => null, ui,
    settings: { getApiKey: async () => "sk-test-not-a-real-key", getLiveMode: () => ({ idleTimeoutS: 0 }) },
    getVoice: () => null, meetings: null, fetch: net.fetch, WebSocket: net.WebSocket, page, t: i18n.t, log() {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, pollTimer: () => () => {}
  });
  const views = () => events.filter(e => e.type === "view");
  return {
    lm, ui, calls, diffs, events, views, clock, net, page, demo, norm, key, SESSION, TERM,
    call: (name, ...a) => handlers[`livemode:${name}`](...a),
    // The card as the page's stage draws it, from the last word main had about it.
    card(id) { const last = views().filter(e => e.view.id === id).at(-1); return last && last.op !== "dismiss" ? normalizeView(JSON.parse(JSON.stringify(last.view))) : null; },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}
async function up(w) {
  const result = await w.call("start");
  await settle();
  const ws = w.net.last();
  ws.open();
  ws.push({ type: "session.started", event_id: "started_1", session: { id: "live_test", model: "gpt-live-1.1", status: "active", expires_at: 1788555600 } });
  await settle();
  assert.deepEqual(result, { ok: true });
  await w.lm.parts().watcher.poll();
  await settle();
  return ws;
}
// The end: the service does not say session.closed here, so the wait for it runs out on the test's clock.
async function end(w) {
  const stopping = w.call("stop");
  await w.clock.advance(3100);
  assert.deepEqual(await stopping, { ok: true });
}
// The session's answer card, put on the stage from the sessions strip.
async function answerCard(w) {
  assert.deepEqual(await w.call("action", { viewId: "sessions", action: "focus", value: w.key }), { ok: true, handled: true });
  const id = w.views().at(-1).view.id;
  assert.equal(w.card(id).data.markdown, ANSWER);
  return id;
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("\"Open the session\": the terminal comes up and Live Mode's view steps aside for it", async () => {
  i18n.setLanguage("en");
  const w = world();
  try {
    await up(w);
    assert.deepEqual(Object.keys(w.lm.ui).sort(), ["available", "call", "stepAside"]);
    const id = await answerCard(w);
    assert.deepEqual(await w.call("action", { viewId: id, action: "open", value: w.key }), { ok: true, handled: true });
    assert.deepEqual(w.calls.at(-1), ["openTerm", w.TERM, "tab", ""]);
    assert.deepEqual(w.ui.asked, [["live.compact", { on: true }]], "the view is asked to step aside, after the terminal is shown");
    assert.equal(w.lm.isOn(), true, "the conversation goes on");
    // With no window to step aside in, the terminal is still shown and nothing fails.
    w.ui.there = false;
    assert.deepEqual(await w.call("action", { viewId: id, action: "open", value: w.key }), { ok: true, handled: true });
    assert.equal(w.calls.filter(c => c[0] === "openTerm").length, 2);
    assert.equal(w.ui.asked.length, 1);
    // A page that refuses the command is no reason for the click to fail either.
    w.ui.there = true; w.ui.refuses = true;
    assert.deepEqual(await w.call("action", { viewId: id, action: "open", value: w.key }), { ok: true, handled: true });
    w.ui.refuses = false;

    // A tool of another area that shows something in the window: the same stepping aside, once it has run.
    w.ui.asked.length = 0;
    const { toolbox } = w.lm.parts();
    assert.equal((await toolbox.call("show_terminal", { terminal: w.TERM })).ok, true);
    assert.deepEqual(w.ui.asked, [["live.compact", { on: true }]]);
    assert.equal((await toolbox.call("list_terminals", {})).ok, true);
    assert.equal((await toolbox.call("show_terminal", { terminal: "no such terminal" })).ok, false);
    assert.equal(w.ui.asked.length, 1, "a tool that only reads, or one that failed, moves nothing");
    assert.ok(toolbox.has("show_git_panel") && toolbox.confirmations && typeof toolbox.list === "function", "it is the toolbox it wraps in everything else");
    await end(w);
  } finally { w.cleanup(); }
});

test("a diff card: its files with the lines counted, and its button opens the Git panel on that project", async () => {
  i18n.setLanguage("en");
  const w = world();
  try {
    await up(w);
    const { engine } = w.lm.parts();
    const { id } = await engine.stage.show({ view: "diff_summary", props: { project: "demo" }, mode: "add" });
    const card = w.card(id);
    assert.deepEqual([card.data.project, card.data.branch, card.data.loaded], ["Demo", "feat/tickets", true]);
    assert.deepEqual(card.data.files, [{ path: "src/tickets.js", added: 2, removed: 1, status: "M" }, { path: "notes/new.md", added: 2, removed: 0, status: "??" }, { path: "logo.png", added: 0, removed: 0, status: "M" }]);
    assert.deepEqual([card.data.added, card.data.removed], [4, 1], "the lines of every file the card lists");
    assert.deepEqual(w.diffs, [[w.demo, "src/tickets.js"], [w.demo, "notes/new.md"], [w.demo, "logo.png"]]);

    assert.deepEqual(await w.call("action", { viewId: id, action: "open", value: "demo" }), { ok: true, handled: true });
    assert.deepEqual(w.ui.asked, [["git.open", { node: "", path: w.demo }]], "the Git panel, on the project's folder");
    assert.equal(w.calls.some(c => c[0] === "showSpace"), false, "not the project's space");
    // A card about a session's folder opens the panel on that folder.
    const bySession = (await engine.stage.show({ view: "diff_summary", props: { sessionKey: w.key }, mode: "add" })).id;
    assert.equal(w.card(bySession).data.files.length, 3);
    await w.call("action", { viewId: bySession, action: "open", value: w.key });
    assert.deepEqual(w.ui.asked.at(-1), ["git.open", { node: "", path: w.demo }]);
    // No window to show the panel in: the project's space, as before.
    w.ui.there = false;
    assert.deepEqual(await w.call("action", { viewId: id, action: "open", value: "demo" }), { ok: true, handled: true });
    assert.deepEqual(w.calls.at(-1), ["showSpace", w.norm(w.demo)]);
    // A project nobody knows: nothing to open, said as not handled.
    const lost = (await engine.stage.show({ view: "diff_summary", props: { project: "nowhere" }, mode: "add" })).id;
    assert.deepEqual(await w.call("action", { viewId: lost, action: "open", value: "nowhere" }), { ok: true, handled: false });
    await end(w);
  } finally { w.cleanup(); }
});

test("\"Read aloud\" asks the assistant to read that answer, and \"Stop reading\" silences it", async () => {
  i18n.setLanguage("en");
  const w = world();
  try {
    const ws = await up(w);
    const id = await answerCard(w);
    assert.equal(w.card(id).data.reading, false);
    const before = ws.sent.length;
    assert.deepEqual(await w.call("action", { viewId: id, action: "read", value: w.key }), { ok: true, handled: true });
    // The application's own words with the session's key only - never the session's title (its own words), and not
    // a turn of the user: nothing of it is in the transcript as theirs, and it answers no confirmation.
    assert.equal(w.events.filter(e => e.type === "transcript" && e.who === "user").length, 0, "not the user's words");
    const sent = ws.sent.slice(before);
    const request = sent.find(e => JSON.stringify(e).includes("pressed \\\"Read aloud\\\""));
    assert.ok(request, "the backend gets the request");
    assert.ok(JSON.stringify(request).includes(w.key), "by the session's key");
    assert.ok(!JSON.stringify(request).includes("Count the tickets"), "and without its title");
    assert.ok(sent.some(e => e.type === "response.create"), "and is told to act on it");
    assert.equal(w.card(id).data.reading, true, "the card now offers \"Stop reading\"");
    assert.equal(w.card(id).data.markdown, ANSWER, "with its answer as it was");

    assert.deepEqual(await w.call("action", { viewId: id, action: "stop-reading", value: w.key }), { ok: true, handled: true });
    await settle();
    assert.deepEqual(w.page.calls.at(-1), ["duck", true], "the page's playback is silent at once");
    assert.ok(ws.sent.some(e => JSON.stringify(e).includes("Stop speaking now")), "and the model is told to stop");
    assert.equal(w.card(id).data.reading, false);

    // Nothing tells when the voice is done: the card goes back by itself after a while.
    await w.call("action", { viewId: id, action: "read", value: w.key });
    assert.equal(w.card(id).data.reading, true);
    await w.clock.advance(3 * 60 * 1000 + 10);
    for (let i = 0; i < 400 && w.card(id).data.reading; i++) await settleFor(5); // the card is filled from the disk again
    assert.equal(w.card(id).data.reading, false);
    // The conversation over: nothing is asked of anybody, and the click says so.
    await w.call("action", { viewId: id, action: "read", value: w.key });
    await end(w);
    assert.equal(w.lm.isOn(), false);
    const quiet = ws.sent.length;
    const late = await w.call("action", { viewId: id, action: "read", value: w.key });
    assert.equal(late.ok, false);
    assert.equal(ws.sent.length, quiet);
  } finally { w.cleanup(); }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}`); console.log(e); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `live-mode cards: ${tests.length}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
