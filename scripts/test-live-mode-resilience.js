// Live Mode when things misbehave: the real engine (src/live-mode/engine.js), the real hidden-page driver
// (src/live-mode/page.js over a fake BrowserWindow and a fake renderer) and the real wiring (src/live-mode/index.js)
// against fakes that refuse, hang, die and race. Every path must end with nothing billed and no microphone open that
// the user does not know of. No Electron, no network, no microphone; invented names only.
// Run: node scripts/test-live-mode-resilience.js
const assert = require("node:assert/strict");
const { createEngine } = require("../src/live-mode/engine");
const { createPage } = require("../src/live-mode/page");
const { initLiveMode } = require("../src/live-mode");

const settle = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------- fakes ----------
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

// A promise the test opens when it wants.
function gate() { let open; const promise = new Promise(r => { open = r; }); return { promise, open }; }

function fakeNet() {
  const requests = [], sockets = [];
  const answers = [];
  let n = 0, hold = null;
  async function fetch(url, init) {
    requests.push({ url, body: JSON.parse(init.body) });
    if (hold) await hold.promise;
    const next = answers.shift();
    if (next) return { ok: false, status: next.status, text: async () => "{}" };
    n++;
    return { ok: true, status: 201, json: async () => ({ session: { id: `live_demo${n}` }, transport: { type: "webrtc", sdp: `answer-${n}` } }) };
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
    refuse(status) { this.fire("unexpected-response", {}, { statusCode: status }); }
    fail(code) { this.fire("error", Object.assign(new Error(code), { code })); this.close(); }
    of(type) { return this.sent.filter(e => e.type === type); }
    get session() { return this.url.split("/").at(-2); }
  }
  // The sideband of a session (not an orphan's attach that only says session.close).
  const sidebands = () => sockets.filter(s => !s.orphan);
  return { fetch, WebSocket, requests, sockets, answers, holdFetch() { hold = gate(); return hold; }, last: () => sockets.at(-1) };
}

function fakePage() {
  const calls = [], states = new Set();
  let offers = 0, offerGate = null, answerGate = null;
  return {
    calls,
    async offer(options) { calls.push(["offer", options]); if (offerGate) await offerGate.promise; return `offer-${++offers}`; },
    async answer(sdp) { calls.push(["answer", sdp]); if (answerGate) await answerGate.promise; },
    async mute(on) { calls.push(["mute", on]); },
    async duck(on) { calls.push(["duck", on]); },
    async stop() { calls.push(["stop"]); },
    onLevels() { return () => {}; },
    onState(fn) { states.add(fn); return () => states.delete(fn); },
    emitState(s) { for (const fn of states) fn(s); },
    holdOffer() { offerGate = gate(); return offerGate; },
    holdAnswer() { answerGate = gate(); return answerGate; },
    names: () => calls.map(c => c[0])
  };
}

// The toolbox's contract in small (tools/index.js): a slow tool, a confirm tool, and the gate's get() with expiresAt.
function fakeToolbox(clock) {
  const waiting = new Map(), calls = [];
  let hang = null;
  return {
    calls,
    list: () => [{ name: "list_sessions", area: "sessions", risk: "read", description: "List." }],
    meta: name => (name === "long_job" ? { name, timeoutMs: 300_000 } : { name }),
    conversation: { reset() {}, userTurn: () => ({ counted: true }) },
    confirmations: {
      get: id => { const c = waiting.get(id); return c && clock.now() - c.at <= 120_000 ? { id, tool: "delete_session", expiresAt: c.at + 120_000 } : null; },
      clickYes: () => false
    },
    hang() { hang = gate(); return hang; },
    async call(name, args, ctx) {
      calls.push({ name, signal: ctx.signal });
      if (name === "never" || name === "long_job" || name === "wait_for_session") { await new Promise(() => {}); }
      if (name === "slow") { await hang.promise; return { ok: true, result: { late: true } }; }
      if (name === "delete_session") {
        const id = `cf_${waiting.size + 1}`;
        waiting.set(id, { at: clock.now() });
        return { ok: false, needs_confirmation: { id, text: `Delete the session “${args?.key || "Demo task"}”?` } };
      }
      return { ok: true, result: [] };
    }
  };
}

function fakeWatcher() {
  const subs = new Set();
  const items = [{ key: "|claude:s1", node: "", agent: "claude", id: "s1", project: "demo", title: "Demo task", status: "busy", waitingFor: "", unheard: false }];
  return {
    on(fn) { subs.add(fn); return () => subs.delete(fn); },
    onChange() { return () => {}; },
    snapshot: () => items.map(i => ({ ...i })),
    markHeard: () => true,
    fire(type, key, at) { const item = items.find(i => i.key === key) || { key, title: key }; for (const fn of subs) fn({ type, ...item, at }); }
  };
}

function harness({ settings = {}, page = fakePage(), net = fakeNet(), clock = fakeClock(), key = "sk-test-not-a-real-key" } = {}) {
  const toolbox = fakeToolbox(clock), watcher = fakeWatcher(), events = [], logs = [];
  let keyGate = null;
  const engine = createEngine({
    fetch: net.fetch, WebSocket: net.WebSocket,
    getApiKey: async () => { if (keyGate) await keyGate.promise; return key; },
    toolbox, watcher, answers: { last: async () => null }, page,
    emit: e => events.push(e), settings: () => ({ idleTimeoutS: 0, ...settings }),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: m => logs.push(m)
  });
  const of = type => events.filter(e => e.type === type);
  // The sidebands of sessions: sockets of an orphan (a second attach that only says session.close) left out.
  const sidebands = () => net.sockets.filter(s => !(s.orphanOf));
  async function up() {
    const result = await engine.start();
    await settle();
    const ws = net.last();
    ws.open();
    ws.push({ type: "session.started", event_id: `started_${net.sockets.length}`, session: { id: ws.session } });
    await settle();
    return { result, ws };
  }
  return { clock, net, page, toolbox, watcher, engine, events, logs, of, up, sidebands, holdKey() { keyGate = gate(); return keyGate; } };
}

let eid = 0;
const envelope = (event, d = "item_d1") => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: d, event });
const created = (d, id = "resp_1") => envelope({ type: "response.created", response: { id, status: "in_progress", output: [] } }, d);
const completed = (d, id = "resp_1") => envelope({ type: "response.completed", response: { id, status: "completed", output: [] } }, d);
const toolCall = (callId, name, args, d) => envelope({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args || {}), status: "completed" } }, d);
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const assistantSaid = delta => ({ type: "session.output_transcript.delta", event_id: `out_${++eid}`, delta, start_ms: 0, end_ms: 100 });
// After the last offer: the page was stopped (the peer connection, and with it the session, ended).
const stoppedSinceLastOffer = page => page.names().slice(page.names().lastIndexOf("offer")).includes("stop");

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------- 1. a sideband that is refused, fails before it opens, or hangs ----------
test("1a. first start: a sideband refused for good (404) ends the session it was for and says so", async () => {
  const h = harness();
  assert.deepEqual(await h.engine.start(), { ok: true }, "start answers once the session is made");
  h.net.last().refuse(404);
  await h.clock.advance(60_000);
  assert.equal(h.engine.state().state, "error");
  assert.equal(h.engine.state().errorCode, "sideband404");
  assert.match(h.engine.state().error, /control connection/);
  assert.equal(h.net.requests.length, 1, "no new session for a refusal");
  assert.ok(stoppedSinceLastOffer(h.page), "the peer connection (and the session) ended");
});

test("1b. first start: a sideband that errors before it opens, or hangs, is retried with the backoff, then gives up", async () => {
  // Errors before it opens (ECONNRESET), every time.
  let h = harness();
  await h.engine.start();
  // Each session whose sideband failed otherwise than by a refusal: attached once more ("Attaching does not create a
  // session"), and when that fails too, ended, and a second attach says session.close.
  const failAndCheck = async s => {
    const made = h.net.requests.length;
    s.fail("ECONNRESET");
    await h.clock.advance(450);
    const again = h.net.last();
    assert.equal(h.net.requests.length, made, "attaching again creates no session");
    assert.ok(again !== s && again.url === s.url, "attached again to the same session before a new one is made");
    assert.equal(stoppedSinceLastOffer(h.page), false, "not ended yet");
    again.fail("ECONNRESET");
    await h.clock.advance(1);
    assert.ok(stoppedSinceLastOffer(h.page), "the session is ended at once");
    const orphan = h.net.last();
    assert.ok(orphan !== s && orphan.url === s.url, "an attach of its own to close it");
    orphan.open();
    assert.equal(orphan.of("session.close").length, 1);
    assert.equal(h.net.requests.length, made, "no new session until the backoff");
  };
  await failAndCheck(h.net.last());
  for (let i = 0; i < 3; i++) {
    await h.clock.advance(7000);
    const s = h.net.sockets.filter(x => x.url.includes(`live_demo${i + 2}`))[0];
    assert.ok(s, `a new session ${i + 2} and its sideband`);
    await failAndCheck(s);
  }
  await h.clock.advance(60_000);
  assert.equal(h.engine.state().state, "error");
  assert.equal(h.engine.state().errorCode, "lost");
  assert.equal(h.net.requests.length, 4, "the first session and three attempts");

  // Hangs: neither opens nor fails (no handshake answer). Given up after its wait, retried.
  h = harness();
  await h.engine.start();
  assert.equal(h.net.last().options.handshakeTimeout > 0, true, "the ws package is given a handshake timeout too");
  await h.clock.advance(9_000);
  assert.equal(h.engine.state().state, "connecting");
  assert.equal(stoppedSinceLastOffer(h.page), false);
  await h.clock.advance(1_100);
  assert.ok(stoppedSinceLastOffer(h.page), "after 10 s the session is ended");
  assert.equal(h.engine.state().reconnecting, true);
  await h.clock.advance(600);
  assert.equal(h.net.requests.length, 2, "and a new one is tried");
  h.net.sockets.filter(s => s.url.includes("live_demo2"))[0].open();
  assert.equal(h.engine.state().state, "live");
});

test("1c. during a reconnect: a new session whose sideband fails is ended and the reconnect goes on (not a no-op)", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push({ type: "session.closed", event_id: "c1", reason: "connection_lost", usage: { seconds: 4 } });
  await h.clock.advance(600);
  const s2 = h.net.sockets.filter(s => s.url.includes("live_demo2"))[0];
  s2.refuse(500);
  await h.clock.advance(450);
  const s2b = h.net.last();
  assert.ok(s2b !== s2 && s2b.url === s2.url, "session 2 is attached once more first");
  assert.equal(h.net.requests.length, 2, "attaching again creates no session");
  s2b.refuse(500);
  await h.clock.advance(1);
  assert.ok(stoppedSinceLastOffer(h.page), "session 2 ended");
  await h.clock.advance(2100);
  assert.equal(h.net.requests.length, 3, "a third session is tried");
  h.net.sockets.filter(s => s.url.includes("live_demo3"))[0].open();
  assert.equal(h.engine.state().state, "live");
  assert.equal(h.engine.state().reconnecting, false);
});

test("1d. a sideband that is accepted and dropped at once is not re-attached for ever", async () => {
  const h = harness({ settings: { maxMinutes: 0 } });
  const { ws } = await h.up();
  ws.close();
  for (let i = 0; i < 200 && h.engine.state().state !== "error"; i++) {
    await h.clock.advance(900);
    const s = h.net.last();
    if (s.readyState === 0) { s.open(); s.close(); }
  }
  assert.equal(h.engine.state().state, "error");
  assert.ok(h.net.sockets.length < 20, `bounded (${h.net.sockets.length} sockets)`);
  assert.ok(h.net.requests.length <= 4, "the budget of new sessions holds");
  // One that stays open for a while does start the count over.
  const g = harness();
  const { ws: first } = await g.up();
  first.close();
  await g.clock.advance(500);
  g.net.last().open();
  await g.clock.advance(11_000);
  g.net.last().close();
  await g.clock.advance(500);
  g.net.last().open();
  await g.clock.advance(11_000);
  g.net.last().close();
  await g.clock.advance(500);
  g.net.last().open();
  assert.equal(g.net.requests.length, 1, "three drops apart in time: still the same session");
});

// ---------- 2. local mute survives a new connection ----------
test("2. mute survives a reconnect and End → Start; the page's track is checked", async () => {
  const h = harness();
  const { ws } = await h.up();
  h.engine.mute(true);
  ws.push({ type: "session.closed", event_id: "c1", reason: "connection_lost", usage: { seconds: 4 } });
  await h.clock.advance(600);
  const offer = h.page.calls.filter(c => c[0] === "offer").at(-1);
  assert.equal(offer[1].muted, true, "the new track starts disabled");
  const after = h.page.calls.slice(h.page.calls.indexOf(offer));
  assert.deepEqual(after.slice(1, 3), [["answer", "answer-2"], ["mute", true]], "and is muted again right after the answer");

  // End, then Start: the second conversation is muted from its first moment too.
  await h.engine.stop();
  await h.clock.advance(4000);
  const before = h.page.calls.length;
  await h.up();
  const second = h.page.calls.slice(before);
  assert.equal(second[0][1].muted, true);
  assert.deepEqual(second.find(c => c[0] === "mute"), ["mute", true]);

  // The page says its track is live while the user muted: it is muted at once, and the view does not say "muted"
  // until the track is.
  h.page.emitState({ ice: "connected", muted: false });
  assert.equal(h.engine.state().muted, false, "the view follows the track");
  await settle();
  assert.deepEqual(h.page.calls.at(-1), ["mute", true]);
  h.page.emitState({ ice: "connected", muted: true });
  assert.equal(h.engine.state().muted, true);
});

// ---------- 3. a start racing with a stop ----------
test("3. End during each await of start leaves nothing open", async () => {
  // While the key is read.
  let h = harness();
  let g = h.holdKey();
  let starting = h.engine.start();
  await settle();
  await h.engine.stop();
  g.open();
  assert.equal((await starting).ok, false);
  assert.equal(h.page.names().includes("offer"), false);
  assert.equal(h.engine.state().state, "off");

  // While the page makes its offer (slow): once it comes, the page is stopped again.
  h = harness();
  g = h.page.holdOffer();
  starting = h.engine.start();
  await settle();
  await h.engine.stop();
  const stopsBefore = h.page.names().filter(n => n === "stop").length;
  g.open();
  await starting;
  await settle();
  assert.equal(h.net.requests.length, 0, "no session made");
  assert.equal(h.page.names().filter(n => n === "stop").length, stopsBefore + 1, "the late offer's microphone is let go");

  // While the session is created: it is told to close, the page let go.
  h = harness();
  g = h.net.holdFetch();
  starting = h.engine.start();
  await settle(); await settle();
  await h.engine.stop();
  g.open();
  await starting;
  await settle();
  assert.equal(h.page.names().at(-1), "stop");
  assert.equal(h.page.names().includes("answer"), false);
  const orphan = h.net.last();
  orphan.open();
  assert.deepEqual(orphan.of("session.close").length, 1);

  // While the answer is applied.
  h = harness();
  g = h.page.holdAnswer();
  starting = h.engine.start();
  for (let i = 0; i < 5; i++) await settle();
  await h.engine.stop();
  g.open();
  await starting;
  await settle();
  assert.equal(h.page.names().at(-1), "stop");
  assert.equal(h.engine.state().state, "off");

  // Before the sideband opened: an attach of its own says session.close, and the page is let go.
  h = harness();
  await h.engine.start();
  const ws = h.net.last();
  await h.engine.stop();
  assert.equal(ws.readyState, 3);
  h.net.last().open();
  assert.equal(h.net.last().of("session.close").length, 1);

  // End, Start, End again while the first stop is still under way: the start gives way.
  h = harness();
  await h.up();
  const s1 = h.engine.stop();
  const s2 = h.engine.start();
  h.engine.stop();
  await h.clock.advance(3100);
  await s1;
  assert.equal((await s2).ok, false);
  assert.equal(h.engine.state().state, "off");
  assert.equal(h.net.requests.length, 1);
});

// ---------- 4. arrivals on standby, during a re-attach, never twice ----------
test("4a. an arrival during standby is held and said once on session.resumed", async () => {
  // standbyEndMinutes 0: a standby this long would otherwise end the conversation (test-live-mode-standby-end.js).
  const h = harness({ settings: { idleTimeoutS: 30, standbyEndMinutes: 0 } });
  const { ws } = await h.up();
  ws.push({ type: "session.resumed", event_id: "r1" });
  ws.push(userSaid("start the tests"));
  await h.clock.advance(31_000);
  ws.push({ type: "session.paused", event_id: "p1" });
  await settle();
  assert.equal(h.engine.state().state, "standby");
  h.watcher.fire("finished", "|claude:s1", 111);
  await h.clock.advance(10 * 60_000);
  assert.equal(ws.of("session.commentary.append").length, 0, "nothing appended into a paused session");
  ws.push({ type: "session.resumed", event_id: "r2" });
  await h.clock.advance(3000);
  assert.equal(ws.of("session.commentary.append").length, 1);
  await h.clock.advance(10 * 60_000);
  assert.equal(ws.of("session.commentary.append").length, 1, "never sent twice");
});

test("4b. an announcement due during a re-attach, or before session.started, is told once it can be", async () => {
  let h = harness();
  let { ws } = await h.up();
  ws.push(assistantSaid("ok"));
  await h.clock.advance(1300);
  h.watcher.fire("finished", "|claude:s1", 111);
  ws.close();
  await h.clock.advance(500);
  const again = h.net.last();
  again.open();
  await h.clock.advance(5000);
  assert.equal(again.of("session.commentary.append").length, 1);

  // Before session.started: held until it comes.
  h = harness();
  await h.engine.start();
  ws = h.net.last();
  ws.open();
  h.watcher.fire("finished", "|claude:s1", 5);
  await h.clock.advance(2000);
  assert.equal(ws.of("session.commentary.append").length, 0);
  ws.push({ type: "session.started", event_id: "st", session: { id: ws.session } });
  await h.clock.advance(2000);
  assert.equal(ws.of("session.commentary.append").length, 1);
});

// ---------- 5. a tool that never answers ----------
test("5. a tool that never resolves is given up after its time, answered, and does not hold announcements", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push(created());
  ws.push(toolCall("call_hang", "never", {}));
  ws.push(completed());
  h.watcher.fire("finished", "|claude:s1", 5);
  await h.clock.advance(59_000);
  assert.equal(ws.of("response.item.create").length, 0, "still within its time");
  assert.equal(ws.of("session.commentary.append").length, 0, "announcements wait for the tool meanwhile");
  await h.clock.advance(2_000);
  const out = ws.of("response.item.create");
  assert.equal(out.length, 1);
  assert.match(JSON.parse(out[0].item.output).error, /did not finish within 60 seconds/);
  assert.equal(h.toolbox.calls[0].signal.aborted, true, "the tool's signal is aborted");
  assert.equal(ws.of("response.create").length, 1, "the backend goes on");
  assert.equal(h.engine.state().activity.find(a => a.kind === "tool").status, "failed");
  ws.push(created(undefined, "resp_2")); ws.push(completed(undefined, "resp_2"));
  await h.clock.advance(5000);
  assert.equal(ws.of("session.commentary.append").length, 1, "the announcement is no longer held");

  // A tool that declares its own time, and wait_for_session's own (its timeoutSeconds and a margin).
  ws.push(created("item_d2")); ws.push(toolCall("call_long", "long_job", {}, "item_d2"));
  ws.push(created("item_d3")); ws.push(toolCall("call_wait", "wait_for_session", { session: "s1", timeoutSeconds: 200 }, "item_d3"));
  await h.clock.advance(120_000);
  assert.equal(ws.of("response.item.create").length, 1, "neither is given up at 2 minutes");
  await h.clock.advance(111_000);
  assert.equal(ws.of("response.item.create").length, 2, "wait_for_session after 230 s");
  await h.clock.advance(70_000);
  assert.equal(ws.of("response.item.create").length, 3, "long_job after its 300 s");
});

// ---------- 6. confirmations expire with the toolbox's ----------
test("6. a confirmation nobody answers expires with the toolbox's: its card shows it for ~3 s, then leaves the stage and the screen note", async () => {
  const h = harness();
  const { ws } = await h.up();
  for (let i = 0; i < 3; i++) {
    ws.push(created(undefined, `r${i}`));
    ws.push(toolCall(`call_del${i}`, "delete_session", { key: `|claude:s${i + 1}` }));
    await settle();
    ws.push(completed(undefined, `r${i}`));
    await h.clock.advance(40_000);
  }
  assert.equal(h.engine.state().views.filter(v => v.view === "confirm").length, 3);
  await h.clock.advance(1_000); // the first expired at 2 min: its card says so for a moment
  assert.equal(h.engine.state().views.filter(v => v.view === "confirm").length, 3, "an answered card stays ~3 s");
  assert.equal(h.engine.state().views.find(v => v.props.confirmationId === "cf_1").data.state, "expired");
  await h.clock.advance(4_000); // the first is 2 min 5 s old, the second 1 min 25 s
  assert.equal(h.engine.state().views.filter(v => v.view === "confirm").length, 2, "the first card went at its time");
  await h.clock.advance(90_000);
  assert.equal(h.engine.state().views.length, 0, "all of them gone");
  assert.ok(h.of("view").filter(e => e.op === "dismiss").length >= 3);
  assert.match(ws.of("session.thinking.append").at(-1).content, /stage on the screen is empty/);
  assert.equal(h.engine.state().activity.filter(a => /Expired/.test(a.detail || "")).length, 3);
  assert.equal((await h.engine.action({ viewId: "confirm-cf_1", action: "yes", value: "cf_1" })).ok, false);
});

test("6b. asked again for the same action: the new card takes the old one's place, never a second one", async () => {
  const h = harness();
  const { ws } = await h.up();
  for (let i = 0; i < 2; i++) {
    ws.push(created(undefined, `r${i}`));
    ws.push(toolCall(`call_same${i}`, "delete_session", { key: "|claude:s1" }));
    await settle();
    ws.push(completed(undefined, `r${i}`));
    await h.clock.advance(1_000);
  }
  const cards = h.engine.state().views.filter(v => v.view === "confirm");
  assert.deepEqual(cards.map(v => v.props.confirmationId), ["cf_2"], "one card, the newest question");
  assert.equal(h.engine.state().activity.filter(a => a.status === "needs-confirm").length, 1, "the old entry is no longer waiting");
});

// ---------- 7. a connection that keeps dropping ----------
test("7. sessions replaced at most three times in five minutes, then an error; nothing after End", async () => {
  let h = harness({ settings: { maxMinutes: 0 } });
  await h.up();
  for (let i = 0; i < 20 && h.engine.state().state !== "error"; i++) {
    await h.clock.advance(31_000);
    h.page.emitState({ ice: "failed" });
    await h.clock.advance(700);
    const s = h.net.last();
    if (s.readyState === 0) { s.open(); s.push({ type: "session.started", event_id: `st${i}`, session: { id: s.session } }); }
  }
  assert.equal(h.engine.state().state, "error");
  assert.equal(h.engine.state().errorCode, "unstable");
  assert.match(h.engine.state().error, /keeps dropping/);
  assert.equal(h.net.requests.length, 4, "the first session and three replacements");

  // After End: a failed peer connection or a closed session makes nothing new.
  h = harness();
  const { ws } = await h.up();
  h.engine.stop();
  await h.clock.advance(3100);
  h.page.emitState({ ice: "failed" });
  ws.push({ type: "session.closed", event_id: "late", reason: "connection_lost", usage: { seconds: 1 } });
  await h.clock.advance(600_000);
  assert.equal(h.net.requests.length, 1);
});

// ---------- 9. the computer goes to sleep ----------
test("9. stop({ reason: 'sleep' }) ends the conversation and the off state says why", async () => {
  const h = harness();
  const { ws } = await h.up();
  const stopping = h.engine.stop({ reason: "sleep" });
  assert.equal(ws.of("session.close").length, 1);
  await h.clock.advance(3100);
  await stopping;
  const last = h.of("state").at(-1);
  assert.equal(last.state, "off");
  assert.equal(last.errorCode, "sleep");
  assert.match(last.error, /went to sleep/);
  h.page.emitState({ ice: "failed" });
  await h.clock.advance(600_000);
  assert.equal(h.net.requests.length, 1, "waking up starts nothing");
  // A later start of the user's own clears the note.
  await h.up();
  assert.equal(h.engine.state().errorCode, undefined);
});

// ---------- 10. the rest of the review ----------
test("10. a refused response.create of typed text does not re-run a finished delegation; a long burst keeps its instruction", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push(created("item_old")); ws.push(toolCall("call_old", "list_sessions", {}, "item_old")); await settle(); ws.push(completed("item_old")); await settle();
  const g = h.toolbox.hang();
  ws.push(created("item_new")); ws.push(toolCall("call_new", "slow", {}, "item_new")); await settle();
  h.engine.text("also list the projects");
  const run = ws.of("response.create").at(-1);
  const before = ws.of("response.create").length;
  ws.push({ type: "error", event_id: "e1", error: { type: "invalid_request_error", code: "function_call_outputs_required", message: "x", client_event_id: run.event_id } });
  await h.clock.advance(5000);
  assert.equal(ws.of("response.create").length, before, "nothing is re-run");
  g.open(); await settle(); ws.push(completed("item_new")); await h.clock.advance(3000);
  assert.equal(ws.of("response.create").length, before + 1, "the open call's result brings one, which takes the typed text too");

  // Twenty arrivals with long Cyrillic names: fewer names, never a cut instruction.
  const k = harness();
  const { ws: w } = await k.up();
  for (let i = 0; i < 20; i++) k.engine.notify({ type: i % 2 ? "waiting" : "finished", key: `|claude:b${i}`, title: `Поправка на изчислението на общата сума в количката номер ${i}`, project: "онлайн-магазин-за-части", at: 100 + i });
  await k.clock.advance(3000);
  const note = w.of("session.commentary.append")[0].content;
  assert.match(note, /Do not say anything else\.$/);
});

// ---------- 8. the diff card and 9. sleep, in the wiring ----------
function wiring({ diffs, power } = {}) {
  const clock = fakeClock(), net = fakeNet(), page = fakePage();
  page.destroy = () => {};
  const root = "c:/work/demo";
  const files = Array.from({ length: 4 }, (_v, i) => ({ path: `src/file${i}.js`, status: "M" }));
  const host = {
    liveSessions: async () => [],
    sessions: { get: () => ({ sessions: [{ agent: "Claude", id: "s1", cwd: "C:/work/demo" }], registry: { projects: [] } }), data: () => ({}), norm: p => String(p).replace(/\\/g, "/").toLowerCase() },
    git: {
      get: () => ({ repos: { [root]: { root, branch: "main", files } } }),
      norm: p => String(p).replace(/\\/g, "/").toLowerCase(),
      diff: async () => { diffs.n++; return { unstaged: "+a\n-b\n+c" }; }
    },
    terminals: { getTabs: () => [] }
  };
  const live = initLiveMode({
    host, links: null, terminals: host.terminals, app: { projects: { list: () => ({ projects: [] }) } },
    settings: { getApiKey: async () => "sk-test-not-a-real-key", getLiveMode: () => ({ idleTimeoutS: 0 }) },
    fetch: net.fetch, WebSocket: net.WebSocket, page, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    pollTimer: () => () => {}, powerMonitor: power
  });
  return { live, clock, net, page };
}

test("8. a diff card reads git at most every 30 s and only while it is on the stage", async () => {
  const diffs = { n: 0 };
  const w = wiring({ diffs });
  await w.live.start();
  await settle();
  w.net.last().open();
  const engine = w.live.parts().engine;
  await engine.stage.show({ id: "diff", view: "diff_summary", props: { sessionKey: "|Claude:s1" }, mode: "add" });
  assert.equal(diffs.n, 4, "the first reading");
  const shown = engine.stage.list().find(v => v.id === "diff");
  assert.deepEqual(shown.data.files[0], { path: "src/file0.js", status: "M", added: 2, removed: 1 });
  for (let i = 0; i < 10; i++) await engine.stage.show({ id: "diff", view: "diff_summary", props: { sessionKey: "|Claude:s1" }, mode: "add" });
  assert.equal(diffs.n, 4, "ten refreshes within 30 s read nothing again");
  assert.equal(engine.stage.list().find(v => v.id === "diff").data.files[0].added, 2, "and keep the numbers");
  await w.clock.advance(31_000);
  await engine.stage.show({ id: "diff", view: "diff_summary", props: { sessionKey: "|Claude:s1" }, mode: "add" });
  await settle(); await settle();
  assert.equal(diffs.n, 8, "read again after 30 s");
  engine.stage.dismiss({ id: "diff" });
  await engine.stage.show({ view: "notice", props: { text: "hello" }, mode: "add" });
  await w.clock.advance(31_000);
  await engine.stage.show({ view: "notice", props: { text: "again" }, mode: "add" });
  assert.equal(diffs.n, 8, "a card no longer on the stage reads nothing");
  const disposed = w.live.dispose();
  await w.clock.advance(3100);
  await disposed;
});

test("9b. the computer going to sleep ends a conversation (wiring: powerMonitor), waking starts none", async () => {
  const handlers = {};
  const power = { on: (ev, fn) => { (handlers[ev] ||= []).push(fn); }, removeListener: (ev, fn) => { handlers[ev] = (handlers[ev] || []).filter(f => f !== fn); } };
  const w = wiring({ diffs: { n: 0 }, power });
  const sent = [];
  await w.live.start();
  await settle();
  const ws = w.net.last();
  ws.open();
  assert.equal(w.live.isOn(), true);
  for (const fn of handlers.suspend) fn();
  await settle();
  assert.equal(ws.of("session.close").length, 1);
  await w.clock.advance(3100);
  await settle();
  assert.equal(w.live.isOn(), false);
  const st = w.live.state();
  assert.equal(st.state, "off");
  assert.equal(st.errorCode, "sleep");
  for (const fn of handlers.resume) fn();
  await w.clock.advance(60_000);
  assert.equal(w.net.requests.length, 1, "waking starts nothing");
  assert.equal(sent.length, 0);
  await w.live.dispose();
  assert.equal((handlers.suspend || []).length, 0, "the listeners go with dispose()");
});

// ---------- the hidden page's own lifecycle (page.js over a fake BrowserWindow) ----------
// A fake renderer: `devices` answered at once unless held, `start` answered with an offer unless held, the rest
// answered with the state (and the track's mute) as ui/page.js does.
function fakeElectron({ holdStart = false, holdDevices = false } = {}) {
  const windows = [], commands = [];
  let trackMuted = null;
  class BrowserWindow {
    constructor() {
      const w = this;
      this.destroyed = false; this.handlers = {}; this.ipc = {};
      this.webContents = {
        session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} },
        setWindowOpenHandler() {}, on(ev, fn) { (w.handlers[ev] ||= []).push(fn); },
        ipc: { on(ch, fn) { w.ipc[ch] = fn; } },
        isDestroyed: () => w.destroyed, getURL: () => "file:///page.html",
        send(_ch, msg) {
          commands.push({ w, ...msg });
          const reply = (ch, body) => setImmediate(() => { if (!w.destroyed) w.ipc[ch]?.({}, body); });
          if (msg.cmd === "devices") { if (!holdDevices) reply("livemode-page:devices", { id: msg.id, devices: [{ deviceId: "mic-a", label: "Desk microphone" }] }); }
          else if (msg.cmd === "start") { trackMuted = Boolean(msg.muted); if (!holdStart) reply("livemode-page:offer", { id: msg.id, sdp: "v=0 offer", muted: trackMuted }); }
          else if (msg.cmd === "mute") { trackMuted = Boolean(msg.on); reply("livemode-page:state", { id: msg.id, ice: "connected", muted: trackMuted }); }
          else if (msg.cmd === "stop" && holdStart) { /* queued behind the start that never ends */ }
          else reply("livemode-page:state", { id: msg.id, ice: "connected", muted: trackMuted });
        }
      };
      windows.push(this);
    }
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    crash() { for (const fn of this.handlers["render-process-gone"] || []) fn({}, { reason: "killed" }); }
    tell(msg) { this.ipc["livemode-page:state"]?.({}, msg); }
  }
  return { BrowserWindow, windows, commands, cmds: () => commands.map(c => c.cmd) };
}
const resolveDevice = (devices, { deviceId }) => devices.find(d => d.deviceId === deviceId) || { deviceId: "" };

test("page: End while the devices are listed opens no window and no microphone afterwards", async () => {
  const e = fakeElectron({ holdDevices: true });
  const page = createPage({ BrowserWindow: e.BrowserWindow, resolveDevice });
  const offer = page.offer({ deviceId: "mic-a", deviceName: "Desk microphone" });
  await settle();
  await page.stop();
  await assert.rejects(offer);
  await wait(20);
  assert.equal(e.windows.length, 1, "no second window");
  assert.equal(e.cmds().includes("start"), false, "the microphone was never asked for");
  assert.equal(e.windows[0].destroyed, true);
  await assert.rejects(page.answer("v=0 answer"), /closed/, "an answer after End opens nothing either");
  assert.equal(e.windows.length, 1);
});

test("page: End while the offer is made (start never answers): the window goes within the stop timeout", async () => {
  const e = fakeElectron({ holdStart: true });
  const page = createPage({ BrowserWindow: e.BrowserWindow, resolveDevice });
  const offer = page.offer({ muted: true });
  await settle(); await settle();
  assert.equal(e.commands.find(c => c.cmd === "start").muted, true, "a muted conversation's track starts disabled");
  const t0 = Date.now();
  await page.stop();
  assert.ok(Date.now() - t0 < 2500);
  assert.equal(e.windows[0].destroyed, true, "the window, and with it the microphone, is gone");
  await assert.rejects(offer);
});

test("page + engine: a killed renderer is noticed, the session is told to close, nothing reconnects", async () => {
  const e = fakeElectron();
  const page = createPage({ BrowserWindow: e.BrowserWindow, resolveDevice });
  const clock = fakeClock();
  const h = harness({ page, clock });
  const start = h.engine.start();
  for (let i = 0; i < 10; i++) await wait(5);
  await start;
  const ws = h.net.last();
  ws.open();
  ws.push({ type: "session.started", event_id: "st", session: { id: ws.session } });
  assert.equal(h.engine.state().state, "live");
  e.windows[0].crash();
  await settle();
  assert.equal(h.engine.state().state, "error");
  assert.equal(ws.of("session.close").length, 1);
  await h.clock.advance(600_000);
  assert.equal(h.net.requests.length, 1);
});

test("page + engine: the page's report of a live track while muted is put right", async () => {
  const e = fakeElectron();
  const page = createPage({ BrowserWindow: e.BrowserWindow, resolveDevice });
  const h = harness({ page });
  h.engine.mute(true);
  const start = h.engine.start();
  for (let i = 0; i < 10; i++) await wait(5);
  await start;
  assert.equal(e.commands.find(c => c.cmd === "start").muted, true);
  h.net.last().open();
  e.windows[0].tell({ ice: "connected", muted: false }); // the track is live, whatever the reason
  assert.equal(h.engine.state().muted, false, "the view does not claim muted while sound goes");
  await wait(20);
  assert.equal(e.commands.filter(c => c.cmd === "mute" && c.on === true).length >= 1, true, "muted again");
  assert.equal(h.engine.state().muted, true, "once the page says so");
  const stopping = h.engine.stop();
  await h.clock.advance(3100);
  await stopping;
  await wait(20);
  assert.equal(e.windows[0].destroyed, true, "End lets the page's window go");
});

let running = "", finished = false;
process.on("exit", code => {
  if (finished || code) return;
  console.error(`FAIL ${running}: it never finished`);
  process.exitCode = 1;
});
(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    running = name;
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.error(`FAIL ${name}\n`, e); }
  }
  finished = true;
  console.log(`live-mode resilience: ${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
