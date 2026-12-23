// Live Mode, fix round 2 (consent): the regressions of findings 1, 3, 4 and 11, as the confirmation policy now has
// them (2026-12-04: the voice model judges the user's answer; the app checks only that the user had a turn).
//   1  the gate does not judge words: any reply of the user after the question lets confirm_action through, none
//      leaves it refused (the real gate);
//   3  choose_option and a click on an answer card answer the question the user was told of or shown - never the
//      one the session asks by now (real index.js + engine + toolbox + input.js + answers.js over a fake terminal);
//   4  an answer to a prompt is never queued: typed now into that very prompt, or not at all - an ordinary message
//      queued before it still goes, in order (input.js, and send_to_session through the same wiring);
//  11  paid calls are not capped any more: overlapping paid calls all run at once (tools/index.js).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createToolbox, obj } = require("../src/live-mode/tools");
const { createInput } = require("../src/live-mode/input");
const { initLiveMode } = require("../src/live-mode");
const { createAppActions } = require("../src/live-mode/app-actions");
const { createSendText } = require("../src/host/send-text");
const { createTyped } = require("../src/host/typed");
const i18n = require("../src/i18n");

const settle = () => new Promise(resolve => setImmediate(resolve));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------- 1. the user's answer ----------
// Replies the old word rules took for "unclear" or "no", and plain yeses: the gate no longer reads them. Whether the
// user agreed is the voice model's to judge; it calls confirm_action only when they did.
const REPLIES = ["Okay, leave it alone", "Yes to the other one", "Ok thanks", "Okay", "Yes, but", "Okay, never mind",
  "Добре, чакай малко", "Да, другото", "Потвърждавам", "Потвърждавам да спреш сесията", "да", "давай", "yes, stop it", "go ahead"];

// Through the real gate: a confirm tool, the user's turn (or none), confirm_action.
async function gate(words) {
  let t0 = 1_000_000;
  const ran = [];
  const extra = () => [{ name: "wipe", area: "extra", risk: "confirm", description: "x", parameters: obj({}), confirmText: () => "Wipe it?", run: () => { ran.push(1); return { ok: 1 }; } }];
  extra.area = "extra";
  const tb = createToolbox({ now: () => t0 }, { areas: ["core", extra] });
  const { id } = (await tb.call("wipe", {})).needs_confirmation;
  t0 += 3000;
  if (words !== null) tb.conversation.userTurn({ text: words, startedAt: t0 - 500, kind: "speech" });
  const r = await tb.call("confirm_action", { id });
  return { ran: ran.length > 0, r };
}
test("1: the gate does not judge words: any reply after the question lets confirm_action through; no reply, nothing runs", async () => {
  for (const words of REPLIES) assert.equal((await gate(words)).ran, true, words);
  const none = await gate(null);
  assert.equal(none.ran, false);
  assert.match(none.r.error, /has not answered yet/);
});

// ---------- 4. input.js: an answer is never queued ----------
const KEY = "|Claude:s1";
function rig() {
  const r = { tab: { id: "t1", agent: "Claude", sessionId: "s1", exited: false, agentOnly: true },
    live: { agent: "Claude", id: "s1", status: "busy", statusAt: 1000, subagents: [], term: "t1" }, typed: [], term: { lastInputAt: 0 }, timers: [], clock: 5_000_000, told: [] };
  const { note, ...typed } = createTyped(() => r.term);
  r.terminals = { getTabs: () => [r.tab], type: (id, d) => r.typed.push(d), input: (id, d) => { note(id, d); r.typed.push(d); }, close: () => true, ...typed };
  r.input = d => note("t1", d);
  const liveSessions = async () => [r.live];
  r.host = { liveSessions, terminals: r.terminals, sendText: createSendText({ terminals: r.terminals, liveSessions }) };
  const setTimer = (fn, ms) => { if (ms <= 1) { setImmediate(fn); return () => {}; } const t = { fn, off: false }; r.timers.push(t); return () => { t.off = true; }; };
  r.inp = createInput({ host: r.host, terminals: r.terminals, watcher: { on(fn) { r.say = fn; } }, now: () => r.clock, setTimer, keyDelayMs: 1 });
  r.inp.on(e => r.told.push(`${e.type} ${e.id}${e.reason ? " " + e.reason : ""}`));
  r.tick = async (after = 5000) => { r.clock += after; const t = r.timers.filter(x => !x.off).pop(); r.timers.length = 0; t?.fn(); await pause(480); };
  r.reports = (status, more = {}) => { r.live = { ...r.live, status, statusAt: r.live.statusAt + 100, ...more }; };
  r.expect = () => ({ waitingFor: r.live.waitingFor, statusAt: r.live.statusAt });
  return r;
}
const A = "Which database? 1 Postgres 2 SQLite", B = "Allow Bash: rm -rf build? 1 Yes 2 Yes, always 3 No";

test("4: an answer for prompt A with a message queued: never queued; B or idle later get nothing of it", async () => {
  for (const later of ["other prompt", "idle"]) {
    const r = rig();
    assert.equal((await r.inp.send(KEY, "and then update the docs")).status, "queued");
    r.reports("waiting", { waitingFor: A });
    const heard = r.expect();
    // The prompt changed before the answer went: nothing typed, nothing kept, and the reason said.
    r.reports("waiting", { waitingFor: later === "idle" ? A : B });
    const out = await r.inp.send(KEY, "2", { whileWaiting: true, expect: heard });
    assert.deepEqual([out.ok, out.status, out.reason], [false, "refused", "promptChanged"], later);
    assert.match(out.message, /asks something else/);
    assert.deepEqual(r.inp.pending().map(q => q.text), ["and then update the docs"], "the answer is not in the queue");
    if (later === "idle") r.reports("idle");
    await r.tick();
    r.reports("idle"); r.say({ key: KEY, type: "finished" }); await pause(500); await r.tick();
    assert.deepEqual(r.typed, ["and then update the docs", "\r"], `${later}: the follow-up went, the "2" never`);
    assert.deepEqual(r.told, ["delivered q1"]);
  }
});

test("4: an answer while its prompt still shows goes at once, past the queue; refusals never queue it", async () => {
  const r = rig();
  await r.inp.send(KEY, "and then update the docs");
  r.reports("waiting", { waitingFor: A });
  const out = await r.inp.send(KEY, "2", { whileWaiting: true, expect: r.expect() });
  assert.deepEqual([out.status, r.typed], ["delivered", ["2", "\r"]], "into A, now");
  assert.deepEqual(r.inp.pending().map(q => q.text), ["and then update the docs"]);
  // The session no longer waits; a draft on the line; no prompt named: refused, never kept.
  r.reports("busy");
  assert.equal((await r.inp.send(KEY, "3", { whileWaiting: true, expect: r.expect() })).reason, "notWaiting");
  r.reports("waiting", { waitingFor: B });
  r.input("half a thought");
  assert.equal((await r.inp.send(KEY, "3", { whileWaiting: true, expect: r.expect(), draft: "queue" })).reason, "draft");
  assert.equal((await r.inp.send(KEY, "3", { whileWaiting: true })).reason, "expectRequired");
  assert.equal(r.inp.pending().length, 1);
  // The ordinary message still goes once the session is free.
  r.input("\x15");
  r.reports("idle"); r.clock += 5000; r.say({ key: KEY, type: "finished" }); await pause(600);
  assert.deepEqual(r.typed.filter(x => x !== "\x15" && x !== "half a thought"), ["2", "\r", "and then update the docs", "\r"]);
});

// ---------- 3 + 4 through the production wiring ----------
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
        timers.delete(due.id); t = Math.max(t, due.at); due.fn(); await settle();
      }
      t = end; await settle();
    }
  };
}
function fakeNet() {
  const sockets = [];
  async function fetch() { return { ok: true, status: 201, json: async () => ({ session: { id: "live_test" }, transport: { type: "webrtc", sdp: "answer-sdp" } }) }; }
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
function fakePage() {
  return { async offer() { return "offer-sdp"; }, async answer() {}, async mute() {}, async duck() {}, async stop() {}, destroy() {},
    onLevels() { return () => {}; }, onState() { return () => {}; } };
}
let stamp = Date.parse("2026-01-05T10:00:00Z");
const at = () => new Date(stamp += 1000).toISOString();
const prompt = text => ({ type: "user", timestamp: at(), message: { role: "user", content: text } });
const says = (id, text) => ({ type: "assistant", timestamp: at(), message: { role: "assistant", content: [{ type: "text", text }], id, model: "test" } });
const asks = (id, toolId, question, labels) => ({ type: "assistant", timestamp: at(), message: { role: "assistant", id, model: "test", stop_reason: "tool_use",
  content: [{ type: "tool_use", id: toolId, name: "AskUserQuestion", input: { questions: [{ question, header: "Q", multiSelect: false, options: labels.map(label => ({ label })) }] } }] } });
const answered = (toolId, text) => ({ type: "user", timestamp: at(), message: { role: "user", content: [{ type: "tool_result", content: text, tool_use_id: toolId }] } });

// One project, one Claude session in an AgentDeck terminal; the real Live Mode (index.js) over it.
async function world() {
  i18n.setLanguage("en");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-live-consent-"));
  const demo = path.join(dir, "demo"); fs.mkdirSync(demo);
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const SESSION = "sess-q-1234", TERM = "term-q-abcd";
  const file = path.join(dir, `${SESSION}.jsonl`);
  fs.writeFileSync(file, [prompt("set up the demo"), says("m0", "Starting.")].map(x => JSON.stringify(x)).join("\n") + "\n");
  const registry = { projects: [{ name: "Demo", path: demo }], groups: [], removed: [], order: "activity", lastAdded: "" };
  const sessions = [{ agent: "Claude", id: SESSION, cwd: demo, title: "Pick a database", prompt: "set up the demo", updatedAt: 1, file }];
  const tabs = [{ id: TERM, cwd: demo, title: "Pick a database", agent: "Claude", sessionId: SESSION, exited: false, agentOnly: true }];
  const typed = [];
  let live = [{ agent: "Claude", id: SESSION, cwd: demo, status: "busy", statusAt: 1000, subagents: [], term: TERM }];
  const typedState = createTyped(() => ({ lastInputAt: 0 }));
  const terminals = { getTabs: () => tabs, type: (id, text) => typed.push(text), input: (id, text) => { typedState.note(id, text); typed.push(text); }, close: () => true, ...typedState };
  const liveSessions = async () => live;
  const data = () => ({ registry, sessions, agents: ["Claude"] });
  const host = { sessions: { norm, data: async () => data(), get: () => data() }, liveSessions, terminals, findTranscript: () => file,
    preview: async () => ({ messages: [] }), sendText: createSendText({ terminals, liveSessions }), launch: { stopSession: async () => true }, git: { get: () => ({ repos: {} }), norm } };
  const links = { self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [], online: () => false, on() {}, call: async () => { throw Object.assign(new Error("offline"), { code: "offline" }); } };
  const note = () => () => true;
  const app = createAppActions({
    readRegistry: () => structuredClone(registry), saveRegistry: d => d, text: v => v, t: i18n.t, isDir: () => true, isOwnFolder: () => false, getSpaceFor: cwd => norm(cwd),
    showSpace: note(), getWorkspaceView: () => ({ activeSpace: "", spaces: {}, tabs: {}, terminals: tabs.map(x => ({ ...x, node: "", paned: true, viewers: [] })) }),
    launchNewWithPrompt: note(), stopTerm: note(), openTerm: note(), typeInto: note(), focusSession: note(), nodesView: () => [], showManager: note(),
    prefs: { get: () => ({}), set: () => ({}) }, updater: { state: () => ({}) }
  });
  const clock = fakeClock(), net = fakeNet(), handlers = {};
  const lm = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; }, send: () => {}, host, served: { api: async () => { throw new Error("no"); } }, links, terminals, app: () => app,
    prefs: { get: () => ({}), set: () => ({}) }, remoteLive: () => [], remoteData: () => null,
    settings: { getApiKey: async () => "sk-test-not-a-real-key", getLiveMode: () => ({ idleTimeoutS: 0 }) },
    getVoice: () => ({ setLiveMode: on => on, api: null }), meetings: null, fetch: net.fetch, WebSocket: net.WebSocket, page: fakePage(), t: i18n.t, log: () => {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, pollTimer: () => () => {}, toolDeps: { timing: { pollMs: 1, startedMs: 200, settleMs: 20 } }
  });
  await handlers["livemode:start"]();
  await settle();
  const ws = net.last();
  ws.open();
  ws.push({ type: "session.started", event_id: "started_1", session: { id: "live_test", model: "gpt-live-1.1", status: "active", expires_at: 1788555600 } });
  await settle();
  const { toolbox, input } = lm.parts();
  let n = 0;
  const w = {
    key: `|Claude:${SESSION}`, SESSION, typed, toolbox, input, clock, handlers, lm,
    // The session asks a question (AskUserQuestion), as Claude Code shows it: its own prompt, a new statusAt.
    asks(question, labels) {
      const id = `ask${++n}`;
      if (n > 1) fs.appendFileSync(file, JSON.stringify(answered(`ask${n - 1}`, "answered")) + "\n");
      fs.appendFileSync(file, JSON.stringify(asks(`m${n}`, id, question, labels)) + "\n");
      live = live.map(l => ({ ...l, status: "waiting", waitingFor: "answer to a question", statusAt: l.statusAt + 100 }));
    },
    setLive: patch => { live = live.map(l => ({ ...l, ...patch, statusAt: l.statusAt + 100 })); },
    // The user said something (a turn of theirs, as speaking is).
    userSpoke: text => toolbox.conversation.userTurn({ text, startedAt: clock.now() + 1, kind: "speech" }),
    action: payload => handlers["livemode:action"](payload),
    // The stop runs on the fake clock: it is let go on, not waited for.
    cleanup: async () => { Promise.resolve().then(() => handlers["livemode:stop"]()).catch(() => {}); await clock.advance(10000); lm.dispose?.(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
  return w;
}

test("3: choose_option answers the question read out, not the one that came after it (both have option 1)", async () => {
  const w = await world();
  try {
    w.asks("Which database?", ["Postgres", "SQLite"]);
    const read = await w.toolbox.call("read_session", { session: w.SESSION });
    assert.equal(read.ok, true);
    w.userSpoke("pick postgres");
    w.asks("Delete the old migrations?", ["Yes", "No"]); // B: the terminal moved on
    const r = await w.toolbox.call("choose_option", { session: w.SESSION, option: "1" });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(r.error, /asks something else than what was read out/);
    assert.deepEqual(w.typed, [], "no key reached the terminal");
    // Read out anew, B is answered.
    await w.toolbox.call("read_session", { session: w.SESSION });
    w.userSpoke("yes delete them");
    const ok = await w.toolbox.call("choose_option", { session: w.SESSION, option: "1" });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(w.typed, ["1"]);
  } finally { await w.cleanup(); }
});

test("3: a click on an option of an answer card answers the question the card shows, or nothing", async () => {
  const w = await world();
  try {
    w.asks("Which database?", ["Postgres", "SQLite"]);
    const shown = await w.toolbox.call("show", { view: "answer_card", props: { sessionKey: w.key } });
    assert.equal(shown.ok, true, JSON.stringify(shown));
    const card = w.lm.parts().engine.stage.list().find(v => v.id === shown.result.id);
    assert.equal(card.data.question.prompt, "Which database?");
    w.asks("Delete the old migrations?", ["Yes", "No"]); // B, before the card was filled again
    const r = await w.action({ viewId: shown.result.id, action: "choose", value: "1" });
    assert.deepEqual([r.ok, w.typed], [false, []], `no key reached the terminal: ${JSON.stringify(r)}`);
    assert.match(r.error, /asks something else than what was read out/);
    assert.ok(card.data.question.expect, "the card carries the identity of the prompt it shows");
    assert.deepEqual(w.typed, [], "no key reached the terminal");
    // The card filled again shows B: a click there answers B.
    const again = await w.toolbox.call("show", { id: shown.result.id, view: "answer_card", props: { sessionKey: w.key } });
    assert.equal(again.ok, true);
    assert.deepEqual(await w.action({ viewId: shown.result.id, action: "choose", value: "1" }), { ok: true, handled: true });
    assert.deepEqual(w.typed, ["1"]);
  } finally { await w.cleanup(); }
});

test("4: send_to_session: the answer to the question heard is never queued behind a follow-up, nor typed into the next one", async () => {
  const w = await world();
  try {
    // A follow-up while the agent works: queued.
    const queued = await w.toolbox.call("send_to_session", { session: w.SESSION, text: "and then update the docs" });
    assert.equal(queued.result.status, "queued");
    w.asks("Which database?", ["Postgres", "SQLite"]);
    await w.toolbox.call("read_session", { session: w.SESSION });
    w.userSpoke("say sqlite");
    w.asks("Delete the old migrations?", ["Yes", "No"]);
    const r = await w.toolbox.call("send_to_session", { session: w.SESSION, text: "2" });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.match(r.error, /asks something else than what was read out/);
    assert.deepEqual(w.input.pending().map(q => q.text), ["and then update the docs"], "the answer is not queued");
    // The session ends its turn: the follow-up goes, the "2" never does.
    w.setLive({ status: "idle", waitingFor: "" });
    await w.clock.advance(5000);
    await w.input.flush();
    await pause(600);
    assert.deepEqual(w.typed, ["and then update the docs", "\r"]);
    // While the question heard still shows, the answer goes at once, ahead of a queued follow-up.
    w.setLive({ status: "busy" });
    await w.toolbox.call("send_to_session", { session: w.SESSION, text: "and run the tests" });
    w.asks("Which port?", ["3000", "8080"]);
    await w.toolbox.call("read_session", { session: w.SESSION });
    w.userSpoke("eight thousand eighty");
    const now = await w.toolbox.call("send_to_session", { session: w.SESSION, text: "2" });
    assert.equal(now.result.status, "delivered", JSON.stringify(now));
    await pause(600);
    assert.deepEqual(w.typed.slice(2), ["2", "\r"]);
    assert.deepEqual(w.input.pending().map(q => q.text), ["and run the tests"]);
  } finally { await w.cleanup(); }
});

// ---------- 11. paid calls ----------
test("11: five overlapping paid calls: all five run at once, nothing is asked", async () => {
  let started = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  const extra = () => [
    { name: "pricey", area: "extra", risk: "act", paid: true, returnsUntrusted: false, description: "paid", parameters: obj({}),
      run: async () => { started++; await held; return { done: true }; } }];
  extra.area = "extra";
  const tb = createToolbox({ now: () => 1000 }, { areas: ["core", extra] });
  const calls = [1, 2, 3, 4, 5].map(() => tb.call("pricey", {}));
  await settle(); await settle();
  assert.equal(started, 5, "all five started");
  release();
  const res = await Promise.all(calls);
  assert.deepEqual(res.map(r => (r.ok ? "ran" : "asked")), ["ran", "ran", "ran", "ran", "ran"]);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}`); console.log(e); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
