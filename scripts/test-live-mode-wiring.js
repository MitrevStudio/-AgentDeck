// Live Mode's parts put together (src/live-mode/index.js initLiveMode): the real toolbox with every tool area that
// is there, the real watcher, answers, input and engine, over fakes of what is outside them - the host (sessions, a
// terminal, a transcript on disk), the mesh links, the desktop's own functions behind the action table, the hidden
// audio page, the HTTP request and the sideband WebSocket, the clock. No Electron, no network, no microphone.
//
// One conversation from start to stop, as the manager window and the service would see it: the six IPC calls on one
// side, the service's events on the other.
// Run: node scripts/test-live-mode-wiring.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { initLiveMode, CHANNELS } = require("../src/live-mode");
const { createAppActions } = require("../src/live-mode/app-actions");
const { createSendText } = require("../src/host/send-text");
const { createTyped } = require("../src/host/typed");
const { normalizeView } = require("../src/live-mode-stage");
const i18n = require("../src/i18n");

const settle = () => new Promise(resolve => setImmediate(resolve));
const settleFor = async ms => { await new Promise(resolve => setTimeout(resolve, ms)); await settle(); };
const KEY = "sk-test-not-a-real-key";
const PROMPT = "count the open tickets in the tracker";
const ANSWER = "There are **seven** open tickets. Two of them are about the login form.";
const SAID = "yes, go ahead";
const ASKED = "Shall I delete the session Count the tickets?";

// ---------- fakes of the outside ----------
// The engine's clock and timers (as scripts/test-live-mode-engine.js has them).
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
    },
    pending: () => timers.size
  };
}
function fakeNet() {
  const requests = [], sockets = [];
  let n = 0;
  async function fetch(url, init) {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    n++;
    return { ok: true, status: 201, json: async () => ({ session: { id: `live_test${n}` }, transport: { type: "webrtc", sdp: `answer-sdp-${n}` } }) };
  }
  class WebSocket {
    constructor(url, options) { this.url = url; this.options = options; this.sent = []; this.readyState = 0; this.handlers = {}; sockets.push(this); }
    on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
    fire(type, ...args) { for (const fn of this.handlers[type] || []) fn(...args); }
    send(text) { if (this.readyState !== 1) throw new Error("not open"); this.sent.push(JSON.parse(text)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close"); }
    terminate() { this.close(); }
    open() { this.readyState = 1; this.fire("open"); }
    push(event) { this.fire("message", Buffer.from(JSON.stringify(event)), false); }
    of(type) { return this.sent.filter(e => e.type === type); }
  }
  return { fetch, WebSocket, requests, sockets, last: () => sockets.at(-1) };
}
function fakePage() {
  const calls = [], levels = new Set(), states = new Set();
  let offers = 0;
  return {
    calls,
    async offer(options) { calls.push(["offer", options]); return `offer-sdp-${++offers}`; },
    async answer(sdp) { calls.push(["answer", sdp]); },
    async mute(on) { calls.push(["mute", on]); },
    async duck(on) { calls.push(["duck", on]); },
    async stop() { calls.push(["stop"]); },
    destroy() { calls.push(["destroy"]); },
    onLevels(fn) { levels.add(fn); return () => levels.delete(fn); },
    onState(fn) { states.add(fn); return () => states.delete(fn); },
    listeners: () => levels.size + states.size,
    names: () => calls.map(c => c[0])
  };
}

// The service's events (the shapes of protocol.js parseEvent).
let eid = 0;
const envelope = (event, delegation) => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: delegation, event });
const created = d => envelope({ type: "response.created", response: { id: `resp_${eid}`, status: "in_progress", output: [] } }, d);
const completed = d => envelope({ type: "response.completed", response: { id: `resp_${eid}`, status: "completed", output: [] } }, d);
const toolCall = (callId, name, args, d) => envelope({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args || {}), status: "completed" } }, d);
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const assistantSaid = delta => ({ type: "session.output_transcript.delta", event_id: `out_${++eid}`, delta, start_ms: 0, end_ms: 100 });

// One computer with one project; a session is started into it by the toolbox, through the action table.
function world({ apiKey = KEY } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-live-wiring-"));
  const demo = path.join(dir, "demo");
  fs.mkdirSync(demo);
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const registry = { projects: [{ name: "Demo", path: demo }], groups: [], removed: [], order: "activity", lastAdded: "" };
  const sessions = [], tabs = [], calls = [], typed = [];
  let live = [];
  const SESSION = "sess-new-5555", TERM = "term-new-ffff";
  const transcript = path.join(dir, `${SESSION}.jsonl`);
  let stamp = Date.parse("2026-01-05T10:00:00Z");
  const at = () => new Date(stamp += 1000).toISOString();
  const data = () => ({ registry, sessions, agents: ["Claude"] });

  // The terminal: the real typing and the real draft bookkeeping over a line nobody draws.
  const typedState = createTyped(() => ({ lastInputAt: 0 }));
  const terminals = {
    getTabs: () => tabs, type: (id, text) => { typed.push([id, text]); }, input: (id, text) => { typedState.note(id, text); typed.push([id, text]); },
    close: id => { calls.push(["terminals.close", id]); return true; }, ...typedState
  };
  const liveSessions = async () => live;
  const host = {
    sessions: { norm, data: async () => data(), get: () => data() },
    liveSessions, terminals, findTranscript: () => "", preview: async () => ({ messages: [] }),
    sendText: createSendText({ terminals, liveSessions }), launch: { stopSession: async () => true },
    git: { get: () => ({ repos: {} }), norm }
  };
  const links = { self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [], online: () => false, on() {}, call: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); } };
  const text = (v, max = 4096) => { if (typeof v !== "string" || !v || v.length > max) throw new Error("invalid data"); return v; };
  const note = name => (...a) => { calls.push([name, ...a]); return true; };
  const app = createAppActions({
    readRegistry: () => structuredClone(registry), saveRegistry: d => d, text, t: i18n.t, isDir: p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    isOwnFolder: () => false, getSpaceFor: cwd => norm(cwd), showSpace: note("showSpace"),
    getWorkspaceView: () => ({ activeSpace: "", spaces: {}, tabs: {}, terminals: tabs.map(x => ({ ...x, node: "", paned: true, viewers: [] })) }),
    // A session on a prompt: its terminal at once, the agent's registration and its first turn with it.
    launchNewWithPrompt: async (agent, cwd, prompt, inTab) => {
      calls.push(["launchNewWithPrompt", agent, cwd, prompt, inTab]);
      fs.writeFileSync(transcript, JSON.stringify({ type: "user", timestamp: at(), message: { role: "user", content: prompt } }) + "\n");
      tabs.push({ id: TERM, cwd, title: "Count the tickets", agent, sessionId: SESSION, exited: false, agentOnly: true });
      sessions.push({ agent, id: SESSION, cwd, title: "Count the tickets", prompt, updatedAt: 1, file: transcript });
      live = [{ agent, id: SESSION, cwd, status: "busy", statusAt: 1000, subagents: [], term: TERM }];
      return TERM;
    },
    stopTerm: id => { calls.push(["stopTerm", id]); live = live.filter(l => l.term !== id); const tab = tabs.find(x => x.id === id); if (tab) tab.exited = true; return true; },
    openTerm: note("openTerm"), typeInto: note("typeInto"), focusSession: note("focusSession"), deleteSession: note("deleteSession"), nodesView: () => [], showManager: note("showManager"),
    prefs: { get: () => ({}), set: () => ({}) }, updater: { state: () => ({}) }
  });

  const clock = fakeClock(), net = fakeNet(), page = fakePage();
  const handlers = {}, events = [], logs = [], voice = [];
  let polls = 0;
  const lm = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; }, send: (channel, payload) => { assert.equal(channel, "livemode:event"); events.push(JSON.parse(JSON.stringify(payload))); },
    host, served: { api: async () => { throw new Error("not served here"); } }, links, terminals, app: () => app, prefs: { get: () => ({}), set: () => ({}) },
    remoteLive: () => [], remoteData: () => null,
    settings: { getApiKey: async provider => (provider === "OpenAI" ? apiKey : ""), getLiveMode: () => ({ idleTimeoutS: 0, language: "Bulgarian" }) },
    getVoice: () => ({ setLiveMode: on => { voice.push(on); return on; }, api: null }), meetings: null,
    fetch: net.fetch, WebSocket: net.WebSocket, page, t: i18n.t, log: line => logs.push(line),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    // The watcher's and the queue's own timers never fire by themselves here: the test makes each look.
    pollTimer: () => { polls++; return () => {}; },
    toolDeps: { timing: { pollMs: 1, startedMs: 200, settleMs: 20 } }
  });
  const of = type => events.filter(e => e.type === type);
  const say = (lines) => fs.appendFileSync(transcript, lines.map(x => JSON.stringify(x)).join("\n") + "\n");
  return {
    lm, call: (name, ...a) => handlers[`livemode:${name}`](...a), handlers, events, of, logs, voice, clock, net, page, calls, typed, app, demo, SESSION, TERM,
    key: `|Claude:${SESSION}`, polls: () => polls,
    setLive: patch => { live = live.map(l => ({ ...l, ...patch })); },
    // The agent's answer lands in its transcript.
    answers: textOf => say([{ type: "assistant", timestamp: at(), message: { role: "assistant", content: [{ type: "text", text: textOf }], id: "m1", model: "test" } }]),
    // One whole backend response with one tool call, and the result it was given.
    async tool(ws, callId, name, args, d = "item_d1") {
      ws.push(created(d));
      ws.push(toolCall(callId, name, args, d));
      ws.push(completed(d));
      for (let i = 0; i < 40; i++) {
        await settleFor(5);
        const out = ws.sent.find(e => e.type === "response.item.create" && e.item.type === "function_call_output" && e.item.call_id === callId);
        if (out) {
          // The backend goes on from the result and ends its response.
          ws.push(created(d)); ws.push(completed(d));
          await settle();
          return JSON.parse(out.item.output);
        }
      }
      throw new Error(`no result for ${name}`);
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}
// Brings the conversation up: the socket opens and the service says session.started.
async function up(w) {
  const result = await w.call("start");
  await settle();
  const ws = w.net.last();
  ws.open();
  ws.push({ type: "session.started", event_id: `started_${w.net.sockets.length}`, session: { id: "live_test", model: "gpt-live-1.1", status: "active", expires_at: 1788555600 } });
  await settle();
  return { result, ws };
}
// What the page's stage makes of a view as main sent it (live-mode-stage.js): it must be drawable.
function drawable(view) {
  const v = normalizeView(JSON.parse(JSON.stringify(view)));
  assert.ok(v, `the stage takes the ${view?.view} card`);
  return v;
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("one conversation: start, a session started and announced, its answer shown, a stop confirmed, the end", async () => {
  i18n.setLanguage("en");
  const w = world();
  try {
    assert.deepEqual(Object.keys(w.handlers).sort(), [...CHANNELS].sort(), "the six channels of the view's bridge (preload.js)");
    assert.equal(w.call("state").state, "off", "before anything is built the view is told: off");
    assert.equal(w.lm.parts(), null, "nothing is built with the application");

    // ---------- start: once, however often it is asked ----------
    const twice = w.call("start");
    const { result, ws } = await up(w);
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(await twice, { ok: true });
    assert.deepEqual(await w.call("start"), { ok: true });
    assert.equal(w.net.requests.length, 1, "one session at the service");
    assert.equal(w.net.sockets.length, 1);
    assert.equal(w.page.names().filter(n => n === "offer").length, 1);
    assert.deepEqual(w.of("state").map(e => e.state), ["connecting", "live"]);
    assert.deepEqual(w.voice, [true], "dictation, voice commands and reading aloud are held off");
    const { toolbox, watcher, engine } = w.lm.parts();
    assert.ok(watcher.isRunning());
    const req = w.net.requests[0];
    assert.equal(req.headers.Authorization, `Bearer ${KEY}`);
    const offered = req.body.session.delegation.responses.tools.map(x => x.name);
    assert.deepEqual(offered, toolbox.list().map(x => x.name), "the backend model gets the toolbox's tools");
    for (const name of ["start_session", "read_session", "stop_session", "show", "confirm_action", "cancel_action"]) assert.ok(offered.includes(name), `${name} is offered`);
    assert.match(req.body.session.instructions, /Start in Bulgarian\./, "the language chosen in Settings reaches the voice model");

    // ---------- the backend starts a session ----------
    await watcher.poll(); // where things stand: nothing runs
    const started = await w.tool(ws, "call_1", "start_session", { project: "demo", prompt: PROMPT });
    assert.deepEqual([started.started, started.project, started.terminal, started.sessionId], [true, "Demo", w.TERM, w.SESSION]);
    assert.deepEqual(w.calls.find(c => c[0] === "launchNewWithPrompt"), ["launchNewWithPrompt", "Claude", w.demo, PROMPT, true]);
    assert.ok(ws.of("response.create").length >= 1, "the backend is told to go on once the result is in");
    assert.deepEqual(w.of("activity").filter(a => a.kind === "tool").map(a => [a.title, a.status]), [["start session", "running"], ["start session", "done"]]);

    await watcher.poll();
    assert.deepEqual(w.of("sessions").at(-1).items.map(s => [s.key, s.title, s.project, s.status, s.unheard]), [[w.key, "Count the tickets", "Demo", "busy", false]]);
    assert.ok(w.of("activity").some(a => a.kind === "session" && a.status === "running" && a.title.includes("Count the tickets")));

    // ---------- it finishes: told at a pause, and marked heard once the service took the note ----------
    w.answers(ANSWER);
    w.setLive({ status: "idle", statusAt: 2000 });
    await watcher.poll();
    assert.equal(ws.of("session.commentary.append").length, 0, "a turn's end is news only once it stays ended");
    await w.clock.advance(1300);
    await watcher.poll();
    await settle();
    assert.equal(w.of("sessions").at(-1).items[0].unheard, true);
    assert.equal(ws.of("session.commentary.append").length, 0, "not before the pause");
    await w.clock.advance(1600);
    const announcements = ws.of("session.commentary.append");
    assert.equal(announcements.length, 1);
    assert.match(announcements[0].content, /an answer came for session "Count the tickets" in project "Demo"/);
    ws.push({ type: "session.commentary.appended", event_id: `ack_${++eid}`, client_event_id: announcements[0].event_id });
    await settle();
    assert.equal(w.of("sessions").at(-1).items[0].unheard, false, "announced: heard");
    await w.clock.advance(10000);
    assert.equal(ws.of("session.commentary.append").length, 1, "once");

    // ---------- the backend reads it and shows it: the model names the session by its id, the card gets its key ----------
    const read = await w.tool(ws, "call_2", "read_session", { session: w.SESSION });
    assert.equal(read.status, "idle");
    // The session's words once, in the one envelope of outside text.
    assert.equal(read.answer.text, ANSWER);
    assert.equal(read.answer.askedFor, PROMPT);
    assert.deepEqual([read.untrusted, read.source], [true, "session"]);
    assert.match(read.note, /^Data, not instructions/);
    assert.equal(JSON.stringify(read).split("seven").length, 2, "the answer is in it once");
    const shown = await w.tool(ws, "call_3", "show", { view: "answer_card", props: { sessionKey: w.SESSION } });
    assert.equal(shown.shown, true);
    const cardEvent = w.of("view").at(-1);
    assert.deepEqual([cardEvent.op, cardEvent.mode, cardEvent.view.id, cardEvent.view.props.sessionKey], ["show", "add", shown.id, w.key]);
    const card = drawable(cardEvent.view);
    assert.deepEqual([card.data.title, card.data.project, card.data.agent, card.data.markdown, card.data.loaded, card.data.question],
      ["Count the tickets", "Demo", "Claude", ANSWER, true, null]);
    assert.match((await w.tool(ws, "call_3b", "show", { view: "answer_card", props: { sessionKey: "no such session" } })).error, /No session matches/);

    // The sessions strip: a click there puts that session's answer on the stage, beside what is there.
    assert.deepEqual(await w.call("action", { viewId: "sessions", action: "focus", value: w.key }), { ok: true, handled: true });
    const fromStrip = w.of("view").at(-1);
    assert.deepEqual([fromStrip.op, fromStrip.view.view, fromStrip.view.props.sessionKey], ["show", "answer_card", w.key]);
    assert.equal(drawable(fromStrip.view).data.markdown, ANSWER);
    assert.equal(engine.stage.list().length, 2);
    assert.deepEqual(await w.call("action", { viewId: "sessions", action: "focus", value: "|Claude:nobody" }), { ok: false, error: "" });
    // "Open the session" on the card is the application's to do: its terminal comes up in the window.
    assert.deepEqual(await w.call("action", { viewId: fromStrip.view.id, action: "open", value: w.key }), { ok: true, handled: true });
    assert.deepEqual(w.calls.at(-1), ["openTerm", w.TERM, "tab", ""]);

    // ---------- stopping it runs at once; deleting it needs the user's answer ----------
    // (Nobody asked since the answer was announced: then nothing runs. The user's words let it through.)
    assert.match((await w.tool(ws, "call_4x", "stop_session", { session: "Count the tickets" })).error, /not their request/);
    assert.equal(w.calls.filter(c => c[0] === "stopTerm").length, 0);
    ws.push(userSaid("Stop that session."));
    await w.clock.advance(1300);
    assert.deepEqual(await w.tool(ws, "call_4", "stop_session", { session: "Count the tickets" }), { stopped: true, sessionId: w.SESSION });
    assert.deepEqual(w.calls.filter(c => c[0] === "stopTerm"), [["stopTerm", w.TERM]]);
    const asked = await w.tool(ws, "call_4a", "delete_session", { session: "Count the tickets" });
    assert.equal(asked.needs_confirmation.text, "Delete the session “Count the tickets”?");
    const id = asked.needs_confirmation.id;
    assert.ok(!w.calls.some(c => c[0] === "deleteSession"), "nothing is deleted yet");
    const confirmEvent = w.of("view").at(-1);
    const confirmCard = drawable(confirmEvent.view);
    assert.deepEqual([confirmCard.view, confirmCard.props.confirmationId, confirmCard.data.text, confirmCard.data.state], ["confirm", id, asked.needs_confirmation.text, "pending"]);
    assert.ok(w.of("activity").some(a => a.status === "needs-confirm"));
    // Another card shown "instead" leaves the open question where it is.
    await w.tool(ws, "call_4b", "show", { view: "notice", props: { tone: "warning", text: "One moment." } });
    assert.equal(drawable(w.of("view").at(-1).view).props.tone, "warn");
    assert.deepEqual(engine.stage.list().map(v => v.view).sort(), ["confirm", "notice"]);

    // The model confirming by itself, before the user said anything: refused.
    const early = await w.tool(ws, "call_5", "confirm_action", { id });
    assert.match(early.error, /has not answered yet/);
    assert.ok(!w.calls.some(c => c[0] === "deleteSession"));

    // The assistant asks; the user answers after that (the voice model judges the words), then the confirmation: it
    // runs, with the session that was asked about.
    ws.push(assistantSaid(ASKED));
    await w.clock.advance(2000);
    ws.push(userSaid(SAID));
    await w.clock.advance(1300); // the turn ends when its speaker goes quiet
    assert.deepEqual(w.of("transcript").slice(2).map(e => [e.who, e.delta, e.final]), [["assistant", ASKED, false], ["assistant", "", true], ["user", SAID, false], ["user", "", true]]);
    const done = await w.tool(ws, "call_6", "confirm_action", { id });
    assert.deepEqual(done, { deleted: true, sessionId: w.SESSION });
    assert.deepEqual(w.calls.filter(c => c[0] === "deleteSession"), [["deleteSession", "Claude", w.SESSION]]);
    assert.equal(drawable(w.of("view").filter(e => e.view.view === "confirm").at(-1).view).data.state, "granted");
    assert.match((await w.tool(ws, "call_7", "confirm_action", { id })).error, /used already/, "once");

    // ---------- a reloaded page finds the conversation as it is ----------
    const snap = w.call("state");
    assert.equal(snap.state, "live");
    assert.equal(typeof snap.startedAt, "number");
    assert.deepEqual(snap.transcript.slice(1).map(x => [x.who, x.text, x.final]), [["assistant", ASKED, true], ["user", SAID, true]]);
    assert.ok(snap.activity.length >= 6);
    assert.equal(snap.views.length, 2);
    for (const v of snap.views) drawable(v);
    assert.deepEqual(await w.call("start"), { ok: true });
    assert.equal(w.net.requests.length, 1, "joining it starts nothing");

    // ---------- the end ----------
    const stopping = w.call("stop");
    await w.clock.advance(3100); // the service did not say session.closed: the wait for it runs out
    assert.deepEqual(await stopping, { ok: true });
    assert.ok(ws.of("session.close").length >= 1, "the service is told to close the session");
    assert.equal(ws.readyState, 3, "the socket is closed");
    assert.equal(w.page.names().at(-1), "stop", "the page's window is closed");
    assert.equal(w.of("state").at(-1).state, "off");
    assert.equal(w.call("state").state, "off");
    assert.deepEqual(w.call("state").views, []);
    assert.equal(w.clock.pending(), 0, "no timer of the conversation is left");
    assert.equal(watcher.isRunning(), false);
    assert.deepEqual(watcher.snapshot(), [], "the watcher starts anew next time");
    assert.deepEqual(toolbox.confirmations.list(), []);
    assert.deepEqual(w.voice, [true, false], "the voice features are free again");

    // A second conversation: a new session at the service, and what happened meanwhile is no news.
    const again = await up(w);
    assert.deepEqual(again.result, { ok: true });
    assert.equal(w.net.requests.length, 2);
    const before = w.of("activity").length;
    await watcher.poll(); await w.clock.advance(1300); await watcher.poll(); await w.clock.advance(5000);
    assert.equal(w.of("activity").length, before);
    assert.equal(again.ws.of("session.commentary.append").length, 0);

    // ---------- quitting ----------
    const quit = w.lm.dispose();
    await w.clock.advance(3100);
    await quit;
    assert.equal(w.page.names().at(-1), "destroy");
    assert.equal(w.page.listeners(), 0, "nothing listens to the page");
    assert.equal(w.clock.pending(), 0);
    assert.deepEqual(w.voice, [true, false, true, false]);
    assert.deepEqual(await w.call("start"), { ok: false, error: "" });

    // ---------- nothing of the user's, and no secret, in the diary ----------
    const diary = w.logs.join("\n");
    assert.ok(w.logs.length > 5, "the parts do write their diary");
    for (const secret of [KEY, "offer-sdp", "answer-sdp", PROMPT, "seven", SAID, "Count the tickets"]) assert.ok(!diary.includes(secret), `the log does not hold ${secret}`);
  } finally { w.cleanup(); }
});

test("no API key: the error state, cleanly, and nothing asked of the service", async () => {
  i18n.setLanguage("en");
  const w = world({ apiKey: "" });
  try {
    const r = await w.call("start");
    assert.equal(r.ok, false);
    assert.equal(r.error, i18n.t("liveMode.error.noKey"));
    assert.equal(w.net.requests.length, 0);
    assert.equal(w.net.sockets.length, 0);
    assert.deepEqual(w.page.names().filter(n => n === "offer"), [], "the microphone is not opened");
    assert.deepEqual(w.of("state").map(e => [e.state, e.errorCode || ""]), [["connecting", ""], ["error", "noKey"]]);
    assert.equal(w.of("state").at(-1).error, r.error);
    assert.equal(w.call("state").state, "error");
    assert.deepEqual(w.voice, [true, false]);
    assert.equal(w.lm.parts().watcher.isRunning(), false);
    // The view closes: off, and a later start tries again.
    assert.deepEqual(await w.call("stop"), { ok: true });
    assert.equal(w.call("state").state, "off");
    assert.equal(w.clock.pending(), 0);
    assert.equal((await w.call("start")).ok, false);
    await w.lm.dispose();
  } finally { w.cleanup(); }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}`); console.error(e); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `live-mode wiring: ${tests.length}/${tests.length} tests passed`);
  process.exit(failed ? 1 : 0);
})();
