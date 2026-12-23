// The end of a forgotten Live Mode (standbyEndMinutes): standby is billed too ($0.02/min), so a session left in
// standby that long is ended as End ends it (session.close, the page stopped, "off" with the reason "idle"). The real
// engine (src/live-mode/engine.js) against the fakes of the resilience tests and a fake clock; with no standby
// (idleTimeoutS 0) the same rule holds for plain inactivity. Plus the setting's range (protocol.js) and the Settings
// window's check of it (voice/windows.js). No Electron, no network, no microphone; invented names only.
// Run: node scripts/test-live-mode-standby-end.js
const assert = require("node:assert/strict");
const Module = require("node:module");

const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") return { app: { getPath: () => { throw new Error("the test must not reach the real userData"); } } };
  return load.call(this, request, parent, isMain);
};

const { createEngine } = require("../src/live-mode/engine");
const P = require("../src/live-mode/protocol");
const { validateLiveMode } = require("../src/voice/windows");
const i18n = require("../src/i18n");

const settle = () => new Promise(resolve => setImmediate(resolve));
const MIN = 60_000;

// ---------- fakes (as in test-live-mode-resilience.js) ----------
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
function gate() { let open; const promise = new Promise(r => { open = r; }); return { promise, open }; }

function fakeNet() {
  const requests = [], sockets = [];
  let n = 0;
  async function fetch(url, init) {
    requests.push({ url, body: JSON.parse(init.body) });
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
    of(type) { return this.sent.filter(e => e.type === type); }
    get session() { return this.url.split("/").at(-2); }
  }
  return { fetch, WebSocket, requests, sockets, last: () => sockets.at(-1) };
}

function fakePage() {
  const calls = [];
  return {
    calls,
    async offer(options) { calls.push(["offer", options]); return "offer-1"; },
    async answer(sdp) { calls.push(["answer", sdp]); },
    async mute(on) { calls.push(["mute", on]); },
    async duck(on) { calls.push(["duck", on]); },
    async stop() { calls.push(["stop"]); },
    onLevels() { return () => {}; },
    onState() { return () => {}; },
    names: () => calls.map(c => c[0])
  };
}

// A slow tool the test lets finish, and a confirmation that waits until the test lets it go.
function fakeToolbox(clock) {
  const held = new Set();
  let slow = null;
  return {
    list: () => [{ name: "list_sessions", area: "sessions", risk: "read", description: "List." }],
    meta: name => (name === "slow_job" ? { name, timeoutMs: 3_600_000 } : { name }),
    conversation: { reset() {}, userTurn: () => ({ counted: true }) },
    confirmations: {
      get: id => (held.has(id) ? { id, tool: "delete_session", expiresAt: clock.now() + 3_600_000 } : null),
      list: () => [...held].map(id => ({ id })),
      cancel: id => held.delete(id),
      clickYes: () => false
    },
    holdSlow() { slow = gate(); return slow; },
    release(id) { held.delete(id); },
    async call(name) {
      if (name === "slow_job") { await slow.promise; return { ok: true, result: { done: true } }; }
      if (name === "delete_session") { const id = `cf_${held.size + 1}`; held.add(id); return { ok: false, needs_confirmation: { id, text: "Delete the session “Demo task”?" } }; }
      return { ok: true, result: [] };
    }
  };
}

function harness(settings = {}) {
  const clock = fakeClock(), net = fakeNet(), page = fakePage(), toolbox = fakeToolbox(clock), events = [], logs = [];
  const engine = createEngine({
    fetch: net.fetch, WebSocket: net.WebSocket, getApiKey: async () => "sk-test-not-a-real-key",
    toolbox, watcher: null, answers: { last: async () => null }, page,
    emit: e => events.push(e), settings: () => ({ idleTimeoutS: 30, maxMinutes: 0, toolExposure: "all", ...settings }),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: m => logs.push(m)
  });
  async function up() {
    await engine.start();
    await settle();
    const ws = net.last();
    ws.open();
    ws.push({ type: "session.started", event_id: "started_1", session: { id: ws.session } });
    await settle();
    return ws;
  }
  return { clock, net, page, toolbox, engine, events, logs, up };
}

let eid = 0;
const envelope = (event, d = "item_d1") => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: d, event });
const created = d => envelope({ type: "response.created", response: { id: `resp_${d}`, status: "in_progress", output: [] } }, d);
const completed = d => envelope({ type: "response.completed", response: { id: `resp_${d}`, status: "completed", output: [] } }, d);
const toolCall = (callId, name, d) => envelope({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: "{}", status: "completed" } }, d);
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const assistantSaid = delta => ({ type: "session.output_transcript.delta", event_id: `out_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const paused = () => ({ type: "session.paused", event_id: `p_${++eid}` });
const resumed = () => ({ type: "session.resumed", event_id: `r_${++eid}` });

// Ended as End ends it: session.close sent, the page (peer connection, microphone) stopped, "off" with the reason.
async function assertEnded(h, ws, minutes = 5) {
  assert.ok(ws.of("session.close").length >= 1, "session.close sent");
  await h.clock.advance(3_100); // stop() waits for session.closed, then gives up
  const s = h.engine.state();
  assert.equal(s.state, "off");
  assert.equal(s.errorCode, "idle");
  assert.equal(s.error, `Live Mode ended after ${minutes} min without talking, so it does not keep billing. Ctrl+Shift+L starts it again.`);
  assert.ok(h.page.names().includes("stop"), "the page was stopped");
  assert.ok(h.page.calls.some(c => c[0] === "mute" && c[1] === true), "the microphone was muted at once");
}
const notEnded = (h, ws) => { assert.equal(ws.of("session.close").length, 0, "no session.close"); assert.notEqual(h.engine.state().state, "off"); };

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("paused for 5 min: session.close, the page stopped, off with the reason idle; one log line without content", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(resumed());
  ws.push(userSaid("hello there"));
  await h.clock.advance(2_000);
  ws.push(paused());
  assert.equal(h.engine.state().state, "standby");
  await h.clock.advance(5 * MIN - 1_000);
  notEnded(h, ws);
  await h.clock.advance(1_000);
  await assertEnded(h, ws);
  const lines = h.logs.filter(l => /ended after/.test(l));
  assert.deepEqual(lines, ["live-mode: ended after 5 min in standby"]);
  assert.equal(h.logs.some(l => l.includes("hello there")), false, "no user content in the log");
  // A later start works as usual and carries no reason.
  await h.engine.start();
  assert.equal(h.engine.state().errorCode, undefined);
});

test("the standby at the start of a session counts too (a wake policy starts in standby)", async () => {
  const h = harness({ standbyEndMinutes: 2 });
  const ws = await h.up();
  assert.equal(h.engine.state().state, "standby");
  await h.clock.advance(2 * MIN + 10);
  await assertEnded(h, ws, 2);
});

test("resumed at 4 min: no end; standby again starts the time over", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(resumed());
  ws.push(paused());
  await h.clock.advance(4 * MIN);
  ws.push(resumed());
  assert.equal(h.engine.state().state, "live");
  await h.clock.advance(20 * MIN);
  notEnded(h, ws);
  ws.push(paused());
  await h.clock.advance(4 * MIN);
  notEnded(h, ws);
  await h.clock.advance(MIN + 10);
  await assertEnded(h, ws);
});

test("a transcript, a typed message, mute or a card during standby resets the time", async () => {
  for (const poke of [
    (h, ws) => ws.push(userSaid("one more thing")),
    (h, ws) => ws.push(assistantSaid("Sure.")),
    h => h.engine.text("a typed line"),
    h => h.engine.mute(true),
    h => h.engine.hush()
  ]) {
    const h = harness();
    const ws = await h.up();
    ws.push(resumed());
    ws.push(paused());
    await h.clock.advance(4 * MIN);
    poke(h, ws);
    await h.clock.advance(3_000);
    if (h.engine.state().state !== "standby") ws.push(paused()); // speech woke it: the service pauses it again
    await h.clock.advance(4 * MIN);
    notEnded(h, ws);
    await h.clock.advance(MIN + 10);
    await assertEnded(h, ws);
  }
});

test("a pending confirmation postpones the end until it is settled", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(resumed());
  ws.push(created("d1"));
  ws.push(toolCall("call_1", "delete_session", "d1"));
  await h.clock.advance(10);
  ws.push(completed("d1"));
  ws.push(paused());
  await h.clock.advance(8 * MIN);
  notEnded(h, ws);
  h.toolbox.release("cf_1"); // it expired in the toolbox
  await h.clock.advance(15_000);
  await assertEnded(h, ws);
});

test("a running tool postpones the end; it ends once the tool is done and the time has passed again", async () => {
  const h = harness();
  const ws = await h.up();
  const slow = h.toolbox.holdSlow();
  ws.push(resumed());
  ws.push(created("d2"));
  ws.push(toolCall("call_2", "slow_job", "d2"));
  await h.clock.advance(10);
  ws.push(paused());
  await h.clock.advance(12 * MIN);
  notEnded(h, ws);
  slow.open();
  await h.clock.advance(10);
  ws.push(completed("d2"));
  await h.clock.advance(4 * MIN);
  notEnded(h, ws);
  await h.clock.advance(MIN + 15_000);
  await assertEnded(h, ws);
});

test("an arrival held for a paused session does not keep it billing (it waits for speech that does not come)", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(resumed());
  ws.push(paused());
  h.engine.notify({ type: "finished", key: "|claude:s1", title: "Demo task", project: "demo", at: 111 });
  await h.clock.advance(5 * MIN + 10);
  assert.equal(ws.of("session.commentary.append").length, 0, "nothing appended into a paused session");
  await assertEnded(h, ws);
});

test("standbyEndMinutes 0: never ended", async () => {
  const h = harness({ standbyEndMinutes: 0 });
  const ws = await h.up();
  ws.push(resumed());
  ws.push(paused());
  await h.clock.advance(90 * MIN);
  notEnded(h, ws);
  assert.equal(h.engine.state().state, "standby");
  h.engine.stop(); await h.clock.advance(3_100);
});

test("End, an error or a reconnect clears the timer: nothing fires afterwards", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(resumed());
  ws.push(paused());
  await h.clock.advance(2 * MIN);
  h.engine.stop();
  await h.clock.advance(3_100);
  assert.equal(h.engine.state().state, "off");
  assert.equal(h.engine.state().errorCode, undefined, "End by the user carries no reason");
  await h.clock.advance(10 * MIN);
  assert.equal(h.logs.some(l => /ended after/.test(l)), false);

  // A reconnect: the lost session's time does not carry over; the new session's standby starts it again.
  const r = harness();
  const ws1 = await r.up();
  ws1.push(resumed());
  ws1.push(paused());
  await r.clock.advance(4 * MIN);
  ws1.push({ type: "session.closed", event_id: "c1", reason: "connection_lost", usage: { seconds: 240 } });
  await r.clock.advance(600);
  const ws2 = r.net.last();
  assert.notEqual(ws2, ws1, "a new session");
  ws2.open();
  ws2.push({ type: "session.started", event_id: "started_2", session: { id: ws2.session } });
  await r.clock.advance(10);
  assert.equal(r.engine.state().state, "standby");
  await r.clock.advance(4 * MIN);
  notEnded(r, ws2);
  await r.clock.advance(MIN + 10);
  await assertEnded(r, ws2);
});

test("idleTimeoutS 0 (no standby): plain inactivity for standbyEndMinutes ends it; activity resets", async () => {
  const h = harness({ idleTimeoutS: 0, standbyEndMinutes: 5 });
  const ws = await h.up();
  assert.equal(h.engine.state().state, "live");
  await h.clock.advance(4 * MIN);
  ws.push(userSaid("still here"));
  await h.clock.advance(4 * MIN);
  notEnded(h, ws);
  h.engine.text("typed");
  await h.clock.advance(4 * MIN);
  notEnded(h, ws);
  await h.clock.advance(MIN + 10);
  await assertEnded(h, ws);
  assert.ok(h.logs.includes("live-mode: ended after 5 min without activity"));
});

test("idleTimeoutS 0: a running tool postpones the end", async () => {
  const h = harness({ idleTimeoutS: 0, standbyEndMinutes: 2 });
  const ws = await h.up();
  const slow = h.toolbox.holdSlow();
  ws.push(created("d3"));
  ws.push(toolCall("call_3", "slow_job", "d3"));
  await h.clock.advance(10 * MIN);
  notEnded(h, ws);
  slow.open();
  await h.clock.advance(10);
  ws.push(completed("d3"));
  await h.clock.advance(2 * MIN + 15_000);
  await assertEnded(h, ws, 2);
});

test("the setting: default 5, 0 = never, 1..60, whole minutes; the Settings window accepts only what is kept", () => {
  assert.equal(P.DEFAULTS.standbyEndMinutes, 5);
  const n = v => P.normalizeSettings({ standbyEndMinutes: v }).standbyEndMinutes;
  assert.equal(P.normalizeSettings({}).standbyEndMinutes, 5);
  for (const [v, want] of [[0, 0], [-3, 0], [1, 1], [10, 10], [60, 60], [61, 60], [999, 60], [12.6, 13], [0.4, 0], ["abc", 5], [null, 5], ["", 5], [undefined, 5], [NaN, 5], ["7", 7]]) {
    assert.equal(n(v), want, `${JSON.stringify(v)} -> ${want}`);
  }
  for (const ok of [0, 2, 5, 10, 15, 30, 60]) assert.deepEqual(validateLiveMode({ standbyEndMinutes: ok }), { patch: { standbyEndMinutes: ok } });
  for (const bad of [-1, 61, 2.5, "5", null, NaN]) assert.ok(validateLiveMode({ standbyEndMinutes: bad }).error, JSON.stringify(bad));
});

test("the strings exist in both languages", () => {
  const seen = {};
  for (const lang of ["en", "bg"]) {
    i18n.setLanguage(lang);
    for (const key of ["liveMode.notice.idle", "liveMode.settings.standbyEnd", "liveMode.settings.standbyEnd.never", "liveMode.settings.standbyEndHint"]) {
      const text = i18n.t(key, { minutes: 5, key: "Ctrl+Shift+L" });
      assert.ok(text && text !== key && !/\{\w+\}/.test(text), `${lang} ${key}`);
      seen[`${lang}:${key}`] = text;
    }
  }
  assert.notEqual(seen["en:liveMode.notice.idle"], seen["bg:liveMode.notice.idle"], "Bulgarian is its own");
  // The engine's own English is the same sentence as i18n.js's.
  i18n.setLanguage("en");
  assert.equal(i18n.t("liveMode.notice.idle"), require("../src/live-mode/engine").EN["liveMode.notice.idle"]);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAILED - ${name}\n${e.stack || e}`); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
