// Live Mode, fix round 2 (engine): regression tests that drive the real engine (src/live-mode/engine.js) with the real
// toolbox (src/live-mode/tools/index.js) and, where the bug crossed it, the real wiring (src/live-mode/index.js) -
// against fakes of the clock, the service (POST + sideband WebSocket) and the hidden audio page. No network.
//
//   #2  a tool call never ends the user's turn: a reply still being spoken counts once the turn ends by itself; one
//       that ended counts at once (2026-12-04 policy: the words are the voice model's to judge, not the app's)
//   #5  End is a boundary: no tool runs, nothing but the close is sent, the Yes button does nothing
//   #7  session creation is cancellable and bounded; End releases a stalled start
//   #8  a proxied network fails early with a clear error
//   #9  an audio failure during set-up ends the conversation with an audio error
//   #10 the replacement budget counts sessions created; a failed first attach tries the same session again
//   #12 tool outputs are kept, re-sent on *_outputs_required, never dropped by a full queue or a failed write
//   #13 a sideband gap longer than the replay window with work in flight replaces the session; the watchdog
//   #14 nothing of one conversation reaches the next: a slow card, the activity, the transcript
const assert = require("node:assert/strict");
const path = require("node:path");
const { createEngine } = require("../src/live-mode/engine");
const { createToolbox, obj } = require("../src/live-mode/tools");
const { initLiveMode } = require("../src/live-mode");

const settle = () => new Promise(resolve => setImmediate(resolve));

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

// The service. hang(): the next POSTs never answer by themselves (release() answers them later, as a server would
// after the client gave up: the fake ignores the signal on purpose, so the engine's own bound is what is tested).
function fakeNet(opts = {}) {
  const requests = [], sockets = [], held = [];
  let n = 0, hanging = false;
  const answer = () => { n++; return { ok: true, status: 201, json: async () => ({ session: { id: `live_t${n}` }, transport: { type: "webrtc", sdp: `answer-${n}` } }) }; };
  async function fetch(url, init) {
    requests.push({ url, body: JSON.parse(init.body), signal: init.signal });
    if (hanging) return new Promise(resolve => held.push(() => resolve(answer())));
    return answer();
  }
  class WebSocket {
    constructor(url, options) {
      this.url = url; this.options = options; this.sent = []; this.readyState = 0; this.handlers = {}; this.failSend = null;
      this.session = url.split("/").at(-2);
      sockets.push(this);
      if (opts.onSocket) Promise.resolve().then(() => opts.onSocket(this));
    }
    on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
    fire(type, ...args) { for (const fn of this.handlers[type] || []) fn(...args); }
    send(text) {
      if (this.readyState !== 1) throw new Error("not open");
      const ev = JSON.parse(text);
      if (this.failSend && this.failSend(ev)) { this.failSend = null; throw Object.assign(new Error("write failed"), { code: "EPIPE" }); }
      this.sent.push(ev);
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close"); }
    terminate() { this.close(); }
    open() { this.readyState = 1; this.fire("open"); }
    start() { this.push({ type: "session.started", event_id: `st_${this.session}_${sockets.indexOf(this)}`, session: { id: this.session, status: "active" } }); }
    push(event) { this.fire("message", Buffer.from(JSON.stringify(event)), false); }
    refuse(status) { this.fire("unexpected-response", {}, { statusCode: status }); this.close(); }
    of(type) { return this.sent.filter(e => e.type === type); }
  }
  return { fetch, WebSocket, requests, sockets, held, last: () => sockets[sockets.length - 1], hang(on = true) { hanging = on; }, created: () => n };
}

function fakePage() {
  const calls = [], states = new Set(), levels = new Set();
  return {
    calls,
    async offer(o) { calls.push(["offer", o]); return "offer-sdp"; },
    async answer(sdp) { calls.push(["answer", sdp]); },
    async mute(on) { calls.push(["mute", on]); },
    async duck(on) { calls.push(["duck", on]); },
    async stop() { calls.push(["stop"]); },
    onLevels(fn) { levels.add(fn); return () => levels.delete(fn); },
    onState(fn) { states.add(fn); return () => states.delete(fn); },
    emitState(s) { for (const fn of states) fn(s); },
    emitLevels(l) { for (const fn of levels) fn(l); }
  };
}

// The real toolbox with one area of made-up tools: a confirm tool and a plain act tool.
function realToolbox(clock, ran, gates = {}) {
  const run = name => async args => { ran.push([name, args]); if (gates[name]) await gates[name]; return { ran: name }; };
  const make = () => [
    { name: "delete_thing", description: "Delete a thing.", parameters: obj({ name: { type: "string" } }, ["name"]), risk: "confirm",
      confirmText: ({ name }) => `Delete ${name}?`, run: run("delete_thing") },
    { name: "do_thing", description: "Do a thing.", parameters: obj({}), risk: "act", run: run("do_thing") }
  ];
  make.area = "things";
  return createToolbox({ now: clock.now, t: k => k }, { areas: ["core", make], toolExposure: "all" });
}

function harness({ net, settings = {}, answers, watcher, proxied, gates } = {}) {
  const clock = fakeClock();
  net ||= fakeNet();
  const page = fakePage();
  const ran = [], events = [], logs = [];
  const toolbox = realToolbox(clock, ran, gates);
  const engine = createEngine({
    fetch: net.fetch, WebSocket: net.WebSocket, getApiKey: async () => "sk-test-not-a-real-key", toolbox, page,
    watcher: watcher || { snapshot: () => [] }, answers: answers || { last: async () => null }, proxied,
    emit: e => events.push(e), settings: () => ({ idleTimeoutS: 0, toolExposure: "all", maxMinutes: 0, ...settings }),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: m => logs.push(m)
  });
  async function up() {
    const result = await engine.start();
    await settle();
    const ws = net.last();
    ws.open(); ws.start();
    await settle();
    return { result, ws };
  }
  return { clock, net, page, toolbox, engine, events, logs, ran, up, of: type => events.filter(e => e.type === type) };
}

let eid = 0;
const envelope = (event, d = "item_d1") => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: d, event });
const created = (d = "item_d1") => envelope({ type: "response.created", response: { id: `resp_${eid}`, status: "in_progress", output: [] } }, d);
const completed = (d = "item_d1") => envelope({ type: "response.completed", response: { id: `resp_${eid}`, status: "completed", output: [] } }, d);
const call = (callId, name, args, d = "item_d1") => envelope({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args || {}), status: "completed" } }, d);
const delegation = (d = "item_d1") => ({ type: "session.delegation.created", event_id: `dl_${++eid}`, delegation: { id: d, type: "delegation", target: "responses", response_id: `resp_${eid}` } });
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const assistantSaid = delta => ({ type: "session.output_transcript.delta", event_id: `out_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const outputOf = (ws, callId) => { const e = ws.of("response.item.create").find(x => x.item?.call_id === callId); return e ? JSON.parse(e.item.output) : undefined; };
const outputsFor = (ws, callId) => ws.of("response.item.create").filter(x => x.item?.call_id === callId).length;

// A confirmation asked aloud and the user about to answer it: -> { h, ws, id }.
async function asked() {
  const h = harness();
  const { ws } = await h.up();
  ws.push(created()); ws.push(call("c1", "delete_thing", { name: "report.txt" })); ws.push(completed());
  await h.clock.advance(50);
  const id = outputOf(ws, "c1").needs_confirmation.id;
  ws.push(assistantSaid("Delete report.txt?"));
  await h.clock.advance(1300);
  await h.clock.advance(1100);
  return { h, ws, id };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------- #2 ----------
test("#2 'Потвърждавам' -> confirm_action -> ' да спреш сесията': held while the turn is open, then it runs on any words", async () => {
  const { h, ws, id } = await asked();
  ws.push(userSaid("Потвърждавам"));
  await h.clock.advance(300);
  ws.push(created("item_d2")); ws.push(call("c2", "confirm_action", { id }, "item_d2"));
  await h.clock.advance(20);
  assert.equal(outputOf(ws, "c2"), undefined, "confirm_action holds its result while the turn is open");
  ws.push(userSaid(" да спреш сесията"));
  await h.clock.advance(3000);
  assert.deepEqual(h.ran.map(r => r[0]), ["delete_thing"], "the whole turn was the user's answer; the app does not judge its words");
  assert.deepEqual(outputOf(ws, "c2"), { ran: "delete_thing" });
  assert.deepEqual(h.engine.state().transcript.filter(x => x.who === "user").map(x => [x.text, x.final]), [["Потвърждавам да спреш сесията", true]], "one turn, ended by itself");
});

test("#2 a plain 'Yes' followed by silence runs once the turn has ended by itself", async () => {
  const { h, ws, id } = await asked();
  ws.push(userSaid("Yes"));
  await h.clock.advance(300);
  ws.push(created("item_d2")); ws.push(call("c2", "confirm_action", { id }, "item_d2"));
  await h.clock.advance(500);
  assert.deepEqual(h.ran, [], "not before the turn ended");
  await h.clock.advance(1000);
  assert.deepEqual(h.ran.map(r => r[0]), ["delete_thing"]);
  assert.deepEqual(outputOf(ws, "c2"), { ran: "delete_thing" });
});

test("#2 a reply that has ended counts at once: confirm_action does not wait on the microphone", async () => {
  const { h, ws, id } = await asked();
  ws.push(userSaid("Yes"));
  await h.clock.advance(1300); // the transcript says the turn ended ...
  h.page.emitLevels({ mic: 0.4, out: 0 }); // ... and the user is speaking again, not transcribed yet
  await h.clock.advance(100);
  ws.push(created("item_d2")); ws.push(call("c2", "confirm_action", { id }, "item_d2"));
  await h.clock.advance(20);
  assert.deepEqual(outputOf(ws, "c2"), { ran: "delete_thing" }, "no wait: the user already answered");
});

test("#2 no reply at all: confirm_action waits only for a turn under way (bounded), then nothing runs", async () => {
  const { h, ws, id } = await asked();
  ws.push(created("item_d2")); ws.push(call("c2", "confirm_action", { id }, "item_d2"));
  await h.clock.advance(20);
  assert.deepEqual(h.ran, []);
  assert.match(outputOf(ws, "c2").error, /has not answered yet/, "nobody speaks: refused at once");
  // The microphone shows speech but nothing ends: past the bound, still refused.
  ws.push(created("item_d3")); ws.push(call("c3", "confirm_action", { id }, "item_d3"));
  for (let i = 0; i < 70; i++) { h.page.emitLevels({ mic: 0.4, out: 0 }); await h.clock.advance(100); }
  assert.deepEqual(h.ran, []);
  assert.match(outputOf(ws, "c3").error, /has not answered yet/);
  assert.ok(h.toolbox.confirmations.get(id), "the confirmation still waits: a later answer can take it");
});

test("#2 the Yes button and a typed yes act at once, even while a spoken turn is open", async () => {
  let { h, ws, id } = await asked();
  ws.push(userSaid("hmm let me"));
  const viewId = h.of("view").find(e => e.view.view === "confirm").view.id;
  const r = await h.engine.action({ viewId, action: "yes", value: id });
  assert.equal(r.ok, true);
  assert.deepEqual(h.ran.map(x => x[0]), ["delete_thing"], "the click needs no wait");

  ({ h, ws, id } = await asked());
  h.engine.text("yes");
  ws.push(userSaid("and"));
  ws.push(created("item_d2")); ws.push(call("c2", "confirm_action", { id }, "item_d2"));
  await settle(); await settle();
  assert.deepEqual(outputOf(ws, "c2"), { ran: "delete_thing" }, "a typed yes is given whole");
});

test("#2 a 'yes' cut off by the loss of the session (mid-turn) answers nothing", async () => {
  const { h, ws, id } = await asked();
  ws.push(userSaid("yes"));
  await h.clock.advance(200);
  // The session drops while the user is still speaking: a reconnect, seeded with the conversation.
  ws.push({ type: "session.closed", event_id: "lost1", reason: "connection_lost", usage: { seconds: 5 } });
  await h.clock.advance(700);
  assert.equal(h.net.requests.length, 2);
  const ws2 = h.net.last();
  ws2.open(); ws2.start();
  await settle();
  assert.ok(h.engine.state().transcript.some(x => x.who === "user" && x.text === "yes"), "the words stay in the transcript");
  assert.equal(h.toolbox.confirmations.get(id)?.answered, false, "the cut-off turn is no yes");
  ws2.push(created("item_d2")); ws2.push(call("c2", "confirm_action", { id }, "item_d2"));
  await h.clock.advance(300);
  assert.deepEqual(h.ran, [], "nothing ran");
  assert.match(outputOf(ws2, "c2").error, /has not answered yet/);
  // At End too: the cut-off yes is no yes, and the confirmation is cancelled.
  const k = await asked();
  k.ws.push(userSaid("yes"));
  await k.h.clock.advance(200);
  const stopping = k.h.engine.stop();
  await k.h.clock.advance(3100); await stopping;
  assert.deepEqual(k.h.ran, []);
});

test("#10 which first-attach failures attach again: 5xx and a socket error do; 401/403/404 and a hung handshake do not", async () => {
  const sessionsOf = (h, id) => h.net.sockets.filter(s => s.session === id).length;
  for (const [how, again] of [[s => s.refuse(503), true], [s => { s.fire("error", Object.assign(new Error("x"), { code: "ECONNRESET" })); s.close(); }, true],
    [s => s.refuse(401), false], [s => s.refuse(403), false], [s => s.refuse(404), false], [null, false]]) {
    const h = harness();
    await h.engine.start(); await settle();
    const s = h.net.last();
    if (how) { how(s); await h.clock.advance(450); }
    else await h.clock.advance(10_050); // a handshake that hangs: given up after OPEN_WAIT_MS
    // A second socket to the same session that is not the close-attach (which sends only session.close on open).
    const socks = h.net.sockets.filter(x => x.session === "live_t1" && x !== s);
    const reattached = socks.length > 0 && !h.page.calls.slice(-3).some(c => c[0] === "stop");
    assert.equal(reattached, again, `${how ? how.toString().slice(0, 40) : "timeout"}: attached again = ${again}`);
    assert.equal(h.net.requests.length, 1, "no new session yet");
  }
});

// ---------- #5 ----------
test("#5 a function call after End (before session.closed) is not run and nothing is answered; the Yes button is dead", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push(created()); ws.push(call("c1", "delete_thing", { name: "a" })); ws.push(completed());
  await h.clock.advance(50);
  const id = outputOf(ws, "c1").needs_confirmation.id;
  const viewId = h.of("view").find(e => e.view.view === "confirm").view.id;
  const stopping = h.engine.stop();
  assert.equal(ws.of("session.close").length, 1);
  assert.equal(h.toolbox.confirmations.get(id), null, "the waiting confirmation is cancelled at End");
  assert.equal((await h.engine.action({ viewId, action: "yes", value: id })).ok, false, "the Yes button does nothing after End");
  ws.push(created("item_d2")); ws.push(call("late", "do_thing", {}, "item_d2")); ws.push(completed("item_d2"));
  await h.clock.advance(50);
  assert.deepEqual(h.ran, [], "no tool ran after End");
  const after = ws.sent.slice(ws.sent.findIndex(e => e.type === "session.close") + 1);
  assert.deepEqual(after, [], "nothing was sent after the close");
  ws.push({ type: "session.closed", event_id: "cl1", reason: "close_requested", usage: { seconds: 42 }, session: { id: "live_t1", status: "closed" } });
  await h.clock.advance(10);
  await stopping;
  assert.equal(h.engine.state().state, "off");
  assert.equal(h.engine.state().seconds, 42, "the final usage is still taken");
});

test("#5 a tool running at End is aborted and its result is not sent", async () => {
  let release; const gate = new Promise(r => { release = r; });
  const h = harness({ gates: { do_thing: gate } });
  const { ws } = await h.up();
  ws.push(created()); ws.push(call("c1", "do_thing", {}));
  await settle();
  const stopping = h.engine.stop();
  release();
  await h.clock.advance(100);
  assert.equal(outputsFor(ws, "c1"), 0);
  await h.clock.advance(3100);
  await stopping;
});

// ---------- #7 ----------
test("#7 the create request carries a signal and gives up after 20 s", async () => {
  const net = fakeNet();
  net.hang();
  const h = harness({ net });
  const starting = h.engine.start();
  await settle(); await settle();
  assert.ok(net.requests[0].signal instanceof AbortSignal, "fetch is given a signal");
  await h.clock.advance(20_100);
  const r = await starting;
  assert.equal(r.ok, false);
  assert.equal(h.engine.state().errorCode, "network");
  assert.ok(net.requests[0].signal.aborted);
});

test("#7 index.js: a stalled create, End, Start: a new create is sent and the conversation comes up; the late answer is closed", async () => {
  const clock = fakeClock(), net = fakeNet(), page = fakePage();
  net.hang();
  const handlers = {};
  const host = { sessions: { norm: p => p, data: async () => ({}), get: () => ({ registry: { projects: [] }, sessions: [] }) },
    liveSessions: async () => [], terminals: { getTabs: () => [] }, git: { get: () => ({ repos: {} }) } };
  initLiveMode({
    handle: (ch, fn) => { handlers[ch] = fn; }, send: () => {}, host, served: {},
    links: { self: () => ({ id: "x", name: "x" }), nodes: () => [], online: () => false, on() {}, call: async () => { throw new Error("offline"); } },
    terminals: host.terminals, app: () => ({}), prefs: { get: () => ({}), set: () => ({}) }, remoteLive: () => [], remoteData: () => null,
    settings: { getApiKey: async () => "sk-test-not-a-real-key", getLiveMode: () => ({ idleTimeoutS: 0, maxMinutes: 0 }) },
    getVoice: () => null, meetings: null, fetch: net.fetch, WebSocket: net.WebSocket, page, t: k => k, log: () => {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, pollTimer: () => () => {}
  });
  const lm = (name, ...a) => handlers[`livemode:${name}`](...a);
  const first = lm("start");
  for (let i = 0; i < 5; i++) await settle();
  assert.equal(net.requests.length, 1);
  await lm("stop");
  assert.equal((await lm("state")).state, "off");
  assert.equal(net.requests[0].signal.aborted, true, "End aborts the create");
  net.hang(false);
  const again = lm("start");
  assert.notEqual(again, first, "a new start, not the stalled one");
  assert.deepEqual(await again, { ok: true });
  assert.equal(net.requests.length, 2, "a new create was sent");
  const ws = net.last();
  ws.open(); ws.start();
  await settle();
  assert.equal((await lm("state")).state, "live");
  assert.equal((await first).ok, false, "the old start ended too");
  // The server answers the old request after all: the session it names is told to close.
  net.held.shift()();
  for (let i = 0; i < 5; i++) await settle();
  const orphan = net.sockets.find(s => s.session === "live_t2");
  assert.ok(orphan, "an attach to the late session");
  orphan.open();
  assert.equal(orphan.of("session.close").length, 1);
  assert.equal((await lm("state")).state, "live", "the conversation in use is untouched");
});

// ---------- #8 ----------
test("#8 a proxied network: a clear error before anything is made", async () => {
  const h = harness({ proxied: async () => true });
  const r = await h.engine.start();
  assert.equal(r.ok, false);
  assert.match(r.error, /needs a direct internet connection/);
  assert.equal(h.engine.state().errorCode, "proxy");
  assert.equal(h.net.requests.length, 0);
  assert.equal(h.page.calls.some(c => c[0] === "offer"), false);
  const direct = harness({ proxied: async () => false });
  assert.deepEqual((await direct.up()).result, { ok: true });
});

// ---------- #9 ----------
test("#9 ICE that fails while being set up (before the sideband opens): an audio error, no replacement", async () => {
  const h = harness();
  await h.engine.start();
  await settle();
  h.page.emitState({ ice: "new" }); h.page.emitState({ ice: "checking" }); h.page.emitState({ ice: "failed" });
  const ws = h.net.last();
  ws.open(); ws.start();
  await h.clock.advance(15_000);
  const s = h.engine.state();
  assert.equal(s.state, "error");
  assert.equal(s.errorCode, "audio");
  assert.equal(h.net.requests.length, 1, "no new session for an audio failure");
});

test("#9 a failed peer connection with healthy ICE after the sideband opened: an audio error, not a dropped connection", async () => {
  const h = harness();
  const { ws } = await h.up();
  h.page.emitState({ ice: "checking", connection: "connecting" });
  h.page.emitState({ ice: "connected", connection: "connecting" });
  h.page.emitState({ ice: "connected", connection: "failed" });
  await h.clock.advance(15_000);
  assert.equal(h.engine.state().errorCode, "audio");
  assert.equal(h.net.requests.length, 1);
  assert.equal(ws.of("session.close").length, 1, "the session is ended");
  // Once audio had connected, a later failure is a lost connection as before: replaced.
  const k = harness();
  await k.up();
  k.page.emitState({ ice: "connected", connection: "connected" });
  k.page.emitState({ ice: "failed", connection: "failed" });
  await k.clock.advance(700);
  assert.equal(k.net.requests.length, 2);
});

// ---------- #10 ----------
test("#10 a failed first attach is tried again on the same session, and the budget counts sessions created", async () => {
  // The replacements take turns: an even-numbered session's sideband is refused (503) on every attach; an odd one
  // opens, lives 31 s (long enough to count as stable) and is then lost for good (404).
  const net = fakeNet();
  const h = harness({ net });
  const { ws } = await h.up();
  ws.refuse(404);
  for (let i = 0; i < 2000 && h.engine.state().state !== "error"; i++) {
    await h.clock.advance(250);
    for (const s of net.sockets) {
      if (s.readyState !== 0 || s.handled) continue;
      s.handled = true;
      const n = Number(s.session.slice(6));
      if (n % 2 === 0) { s.refuse(503); continue; }
      if (net.sockets.filter(x => x.session === s.session).length > 1) { s.open(); continue; } // a close-attach
      s.open(); s.start(); s.liveUntil = h.clock.now() + 31_000;
    }
    for (const s of net.sockets) if (s.liveUntil && h.clock.now() >= s.liveUntil && s.readyState === 1) { s.liveUntil = 0; s.refuse(404); }
  }
  // (The close-attach is refused here too, so it is tried again for a while: engine.js hangUp.)
  const attaches = net.sockets.filter(s => s.session === "live_t2").length;
  assert.ok(attaches >= 3 && attaches <= 8, `attached, attached again, then the close-attach and its bounded retries (${attaches})`);
  assert.equal(h.engine.state().state, "error");
  assert.equal(h.engine.state().errorCode, "unstable");
  assert.equal(net.requests.length - 1, 3, "three replacement sessions created in the window, not more");
});

// ---------- #12 ----------
test("#12 an output whose write failed goes out on the next socket; outputs_required sends the kept output again", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.failSend = ev => ev.item?.type === "function_call_output";
  ws.push(created()); ws.push(call("b1", "do_thing", {})); ws.push(completed());
  await h.clock.advance(50);
  assert.equal(outputsFor(ws, "b1"), 0, "the write failed");
  ws.close();
  await h.clock.advance(500);
  const ws2 = h.net.last();
  ws2.open();
  await settle();
  assert.equal(outputsFor(ws2, "b1"), 1, "sent on the new socket");
  assert.deepEqual(h.ran.map(r => r[0]), ["do_thing"]);
  // The service says a result is owed for the response.create: the kept output goes again (no tool is run again).
  const cont = [...ws.of("response.create"), ...ws2.of("response.create")].at(-1);
  ws2.push({ type: "error", event_id: "e1", error: { code: "function_call_outputs_required", message: "x", client_event_id: cont?.event_id } });
  await h.clock.advance(1000);
  assert.equal(outputsFor(ws2, "b1"), 2, "re-sent");
  assert.ok(ws2.of("response.create").length >= 1, "and the backend is asked to go on");
  assert.equal(h.ran.length, 1, "the tool did not run again");
  // A new backend response: the output is no longer kept.
  ws2.push(created());
  const last = ws2.of("response.create").at(-1);
  ws2.push({ type: "error", event_id: "e2", error: { code: "function_call_outputs_required", message: "x", client_event_id: last.event_id } });
  await h.clock.advance(1000);
  assert.equal(outputsFor(ws2, "b1"), 2);
});

test("#12 a full queue never drops a tool output", async () => {
  const h = harness();
  await h.engine.start(); await settle();
  const ws = h.net.last();
  ws.open(); await settle(); // open, no session.started yet: everything queues
  for (let i = 0; i < 205; i++) h.engine.mute(i % 2 === 0);
  ws.push(created()); ws.push(call("q1", "do_thing", {})); ws.push(completed());
  await h.clock.advance(3100);
  assert.equal(outputsFor(ws, "q1"), 1, "the output went out");
  assert.ok(ws.of("session.input_audio.mute").length + ws.of("session.input_audio.unmute").length <= 200, "other events stay bounded");
});

// ---------- #13 ----------
test("#13 a sideband gap longer than the replay window with a function call open: the session is replaced and the user told", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push(userSaid("push the shop project")); await h.clock.advance(1300);
  ws.push(delegation()); ws.push(created());
  await settle();
  ws.close();
  await h.clock.advance(500);           // attached again after 400 ms ...
  const ws2 = h.net.last();
  assert.equal(ws2.session, "live_t1");
  await h.clock.advance(4000);          // ... which takes 4 s to open
  ws2.open(); ws2.start();
  await settle();
  assert.equal(ws2.of("session.close").length, 1, "the session that lost events is ended");
  await h.clock.advance(700);
  assert.equal(h.net.requests.length, 2, "a replacement session");
  const input = h.net.requests[1].body.session.input;
  assert.ok(input.some(m => m.content?.[0]?.text === "push the shop project"), "seeded with the conversation");
  const ws3 = h.net.last();
  ws3.open(); ws3.start();
  await settle();
  assert.match(ws3.of("session.commentary.append").map(e => e.content).join(" "), /say that again if I missed it/);
  assert.ok(h.of("activity").some(a => a.kind === "notice" && /say that again/.test(a.title)));
  // A short gap (inside the replay) is just attached again.
  const k = harness();
  const { ws: kws } = await k.up();
  kws.push(delegation()); kws.push(created()); await settle();
  kws.close();
  await k.clock.advance(500);
  k.net.last().open(); k.net.last().start(); await settle();
  assert.equal(k.net.requests.length, 1);
});

test("#13 the watchdog gives up a delegation that went silent", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push(delegation("item_quiet")); ws.push(created("item_quiet"));
  await h.clock.advance(60_000);
  assert.equal(h.of("activity").filter(a => a.kind === "notice").length, 0);
  await h.clock.advance(60_000);
  assert.ok(h.of("activity").some(a => a.kind === "notice" && a.title === "A background task stopped answering and was given up."));
  assert.ok(ws.of("session.commentary.append").some(e => /has not answered for a long time/.test(e.content)));
});

// ---------- #14 ----------
test("#14 two conversations: a slow card of the first is dropped in the second; nothing of the first carries over", async () => {
  let release; const slow = new Promise(r => { release = r; });
  const answers = { last: async key => { await slow; return { markdown: `the answer of ${key}`, at: 1 }; } };
  const h = harness({ answers, watcher: { snapshot: () => [{ key: "|claude:s1", title: "One", status: "idle" }] } });
  const { ws } = await h.up();
  ws.push(userSaid("read me the checkout answer"));
  await h.clock.advance(1300);
  ws.push(created()); ws.push(call("c1", "do_thing", {})); ws.push(completed());
  await h.clock.advance(50);
  const showing = h.engine.stage.show({ id: "answer-1", view: "answer_card", props: { sessionKey: "|claude:s1" }, mode: "add" });
  await settle();
  const stopping = h.engine.stop(); await settle();
  ws.push({ type: "session.closed", event_id: "cl1", reason: "close_requested", usage: { seconds: 10 }, session: { id: "live_t1", status: "closed" } });
  await h.clock.advance(100); await stopping;
  const ended = h.engine.state();
  assert.equal(ended.transcript.length, 0, "the transcript is not kept after End");
  assert.equal(ended.activity.length, 0);
  assert.equal(ended.seconds, 10, "the final usage is");
  const { ws: ws2 } = await h.up();
  assert.equal(h.engine.state().activity.length, 0, "conversation 2 starts without conversation 1's activity");
  release();
  await assert.rejects(showing, /ended/);
  await h.clock.advance(1000);
  assert.deepEqual(h.engine.state().views, [], "the late card is not shown in conversation 2");
  assert.equal(h.of("view").filter(e => e.view.id === "answer-1").length, 0);
  assert.equal(ws2.of("session.thinking.append").filter(e => /answer/.test(e.content)).length, 0, "nor told to its model");
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}\n`, e); }
  }
  console.log(`live-mode fix (engine): ${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
