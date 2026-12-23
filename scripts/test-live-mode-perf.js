// Live Mode's latency pass, after OpenAI's own advice (delegation guide "Reduce backend latency", latency
// optimization, prompt caching, deployment checklist): what the session is created with, what stays the same from
// turn to turn and from session to session (the cacheable prefix), and that the backend's tool list changes only by
// appending, and only when it has to. The real engine and toolbox, against fakes of the service; no network.
// Run: node scripts/test-live-mode-perf.js
const assert = require("node:assert/strict");
const { createEngine } = require("../src/live-mode/engine");
const { createToolbox, obj, TOOLS_BUDGET_BYTES } = require("../src/live-mode/tools");
const P = require("../src/live-mode/protocol");
const prompt = require("../src/live-mode/prompt");

// ---------- fakes ----------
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
function fakeNet() {
  const requests = [], sockets = [];
  let n = 0;
  async function fetch(url, init) {
    requests.push({ url, body: JSON.parse(init.body) });
    n++;
    return { ok: true, status: 201, json: async () => ({ session: { id: `live_test${n}` }, transport: { type: "webrtc", sdp: `answer-${n}` } }) };
  }
  class WebSocket {
    constructor(url) { this.url = url; this.sent = []; this.readyState = 0; this.handlers = {}; sockets.push(this); }
    on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
    fire(type, ...args) { for (const fn of this.handlers[type] || []) fn(...args); }
    send(text) { if (this.readyState !== 1) throw new Error("not open"); this.sent.push(JSON.parse(text)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close"); }
    terminate() { this.close(); }
    open() { this.readyState = 1; this.fire("open"); }
    push(event) { this.fire("message", Buffer.from(JSON.stringify(event)), false); }
    of(type) { return this.sent.filter(e => e.type === type); }
  }
  return { fetch, WebSocket, requests, sockets, last: () => sockets[sockets.length - 1] };
}
const fakePage = () => ({
  async offer() { return "offer-sdp"; }, async answer() {}, async mute() {}, async duck() {}, async stop() {},
  onLevels: () => () => {}, onState: () => () => {}
});

// The real core tools and made-up areas; "git" comes before "files" in the toolbox's own order.
function area(name, tools) {
  const make = () => tools.map(x => ({ description: `${x.name}: a tool of ${name}.`, parameters: obj({}), risk: "read", run: () => ({ ran: x.name }), ...x }));
  make.area = name;
  return make;
}
function makeToolbox(clock) {
  const areas = ["core",
    area("sessions", [{ name: "list_sessions" }, { name: "read_session" }, { name: "start_session", risk: "act" }]),
    area("git", [{ name: "git_status" }, { name: "git_log" }]),
    area("files", [{ name: "list_folder" }, { name: "file_info" }]),
    area("usage", [{ name: "get_usage" }])
  ];
  return createToolbox({ now: clock.now, t: k => k }, { areas });
}

function harness({ settings = {} } = {}) {
  const clock = fakeClock(), net = fakeNet();
  const toolbox = makeToolbox(clock);
  const events = [], logs = [];
  const engine = createEngine({
    fetch: net.fetch, WebSocket: net.WebSocket, getApiKey: async () => "sk-test-not-a-real-key", toolbox, page: fakePage(),
    watcher: { snapshot: () => [] }, answers: { last: async () => null },
    emit: e => events.push(e), settings: () => ({ idleTimeoutS: 0, ...settings }),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: m => logs.push(m)
  });
  async function up() {
    await engine.start();
    await settle();
    const ws = net.last();
    ws.open();
    ws.push({ type: "session.started", event_id: `started_${net.sockets.length}`, session: { id: "live_test", model: "gpt-live-1.1", status: "active" } });
    await settle();
    return ws;
  }
  const down = async () => { const stopped = engine.stop(); await clock.advance(3100); return stopped; };
  return { clock, net, toolbox, engine, events, logs, up, down };
}

let eid = 0;
const envelope = (event, d = "item_d1") => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: d, event });
const created = d => envelope({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }, d);
const completed = (d, usage) => envelope({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [], ...(usage ? { usage } : {}) } }, d);
const call = (callId, name, args, d) => envelope({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args || {}), status: "completed" } }, d);
const updated = id => ({ type: "session.updated", event_id: `upd_${++eid}`, client_event_id: id, session: { id: "live_test", model: "gpt-live-1.1" } });
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta, start_ms: 0, end_ms: 100 });
async function round(ws, callId, name, args, d = "item_d1") {
  ws.push(created(d)); ws.push(call(callId, name, args, d)); ws.push(completed(d));
  await settle(); await settle();
}
const updates = ws => ws.of("session.update");
const toolsOf = update => update.session.delegation.responses.tools.map(x => x.name);
async function open(ws, id, name) {
  await round(ws, id, "open_tools", { area: name });
  const u = updates(ws).at(-1);
  if (u) ws.push(updated(u.event_id));
  await settle(); await settle();
}

// ---------- tests ----------
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("the create body carries the documented latency settings, and only fields the Live API documents", async () => {
  const h = harness();
  await h.up();
  const responses = h.net.requests[0].body.session.delegation.responses;
  assert.equal(responses.parallel_tool_calls, true, "independent calls in one response");
  assert.deepEqual(responses.reasoning, { effort: "low" }, "lower effort, as the delegation guide advises when it does the task");
  assert.deepEqual(responses.text, { verbosity: "low" }, "a spoken result of one to three sentences");
  // ResponsesDelegationConfig (POST /v1/live/sessions reference): model, instructions, max_output_tokens,
  // parallel_tool_calls, reasoning, service_tier, text, tool_choice, tools. No prompt_cache_key there: Live keeps the
  // backend connection and its cache routing itself.
  const documented = ["model", "instructions", "max_output_tokens", "parallel_tool_calls", "reasoning", "service_tier", "text", "tool_choice", "tools"];
  for (const key of Object.keys(responses)) assert.ok(documented.includes(key), `${key} is a documented field`);
  assert.equal("service_tier" in responses, false, "no priority tier: it is billed at twice the rate");
  await h.down();
});

test("effort and verbosity: \"default\" sends nothing; the settings are passed through", async () => {
  for (const [settings, reasoning, text] of [
    [{ backendEffort: "default", backendVerbosity: "default" }, undefined, undefined],
    [{ backendEffort: "medium", backendVerbosity: "high" }, { effort: "medium" }, { verbosity: "high" }],
    [{ backendEffort: "none" }, { effort: "none" }, { verbosity: "low" }],
    [{ backendEffort: "minimal" }, { effort: "low" }, { verbosity: "low" }]
  ]) {
    const h = harness({ settings });
    await h.up();
    const responses = h.net.requests[0].body.session.delegation.responses;
    assert.deepEqual(responses.reasoning, reasoning, JSON.stringify(settings));
    assert.deepEqual(responses.text, text, JSON.stringify(settings));
    await h.down();
  }
});

test("instructions are the same from session to session, and do not depend on what is open, the time, or the turn", async () => {
  const a = harness(), b = harness();
  await a.up();
  // Another conversation, later, with areas opened and closed before it.
  await b.clock.advance(3_600_000);
  b.toolbox.exposure.reset("areas"); b.toolbox.exposure.open("git");
  await b.up();
  const [ra, rb] = [a.net.requests[0].body.session, b.net.requests[0].body.session];
  assert.equal(rb.delegation.responses.instructions, ra.delegation.responses.instructions, "backend instructions: one static prefix");
  assert.equal(rb.instructions, ra.instructions, "voice instructions: the same");
  // The prompt functions themselves: what is open does not change a word.
  const x = a.toolbox.exposure;
  const before = prompt.backendInstructions(P.normalizeSettings({}), { tools: x.tools(), areas: x.areas() });
  x.open("files");
  assert.equal(prompt.backendInstructions(P.normalizeSettings({}), { tools: x.tools(), areas: x.areas() }), before);
  // A tools update carries the tools only - never instructions, so nothing earlier in the prefix moves.
  const ws = a.net.last();
  await open(ws, "o1", "usage");
  for (const u of updates(ws)) assert.deepEqual(Object.keys(u.session.delegation.responses), ["tools"]);
  await a.down(); await b.down();
});

test("parallel calls: the backend is told to send independent calls (and a card) together; not when they are off", () => {
  const tools = [{ name: "show" }, { name: "read_session" }];
  const on = prompt.backendInstructions(P.normalizeSettings({}), { tools });
  const off = prompt.backendInstructions(P.normalizeSettings({ parallelToolCalls: false }), { tools });
  assert.match(on, /Calls that do not depend on each other's results go out together, in the same turn\./);
  assert.match(on, /call show alongside the tool that reads what the card is about, not after it/);
  assert.doesNotMatch(off, /go out together/);
  assert.doesNotMatch(prompt.backendInstructions(P.normalizeSettings({}), { tools: [] }), /call show alongside/, "no show tool, no talk of it");
});

test("two calls in one backend response both run and are answered before a single response.create", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(created("item_d1"));
  ws.push(call("p1", "list_sessions", {}, "item_d1"));
  ws.push(call("p2", "show", { view: "notice", props: { text: "Working" } }, "item_d1"));
  ws.push(completed("item_d1"));
  await settle(); await settle(); await settle();
  const outputs = ws.of("response.item.create").map(e => e.item.call_id).sort();
  assert.deepEqual(outputs, ["p1", "p2"]);
  assert.equal(ws.of("response.create").length, 1, "one continuation for both");
  await h.down();
});

test("the tool list changes only by appending, and only when it changes", async () => {
  const h = harness();
  const ws = await h.up();
  const first = h.net.requests[0].body.session.delegation.responses.tools.map(x => x.name);
  // files first, then git (which comes before files in the toolbox's order): git goes at the end.
  await open(ws, "o1", "files");
  const afterFiles = toolsOf(updates(ws).at(-1));
  assert.deepEqual(afterFiles.slice(0, first.length), first, "the core set stays the head of the list");
  await open(ws, "o2", "git");
  const afterGit = toolsOf(updates(ws).at(-1));
  assert.deepEqual(afterGit.slice(0, afterFiles.length), afterFiles, "opening an area appends: what was there keeps its place");
  assert.deepEqual(afterGit.slice(afterFiles.length), ["git_status", "git_log"]);
  // Nothing new: no update at all - not for an open area again, not for other calls, not for a card.
  const count = updates(ws).length;
  await open(ws, "o3", "files");
  await round(ws, "c1", "list_sessions", {});
  await round(ws, "c2", "list_folder", {});
  await round(ws, "c3", "show", { view: "notice", props: { text: "Done" } });
  await h.clock.advance(1000);
  assert.equal(updates(ws).length, count, "no session.update when the list did not change");
  assert.equal(h.engine.stats().toolUpdates, 2);
  await h.down();
});

test("the default budget keeps the areas a conversation uses open (fewer re-opens, fewer prefix changes)", () => {
  assert.ok(TOOLS_BUDGET_BYTES >= 64 * 1024, `budget ${TOOLS_BUDGET_BYTES}`);
});

test("the log tells where the time goes: the hand-off, each backend response and its cached input", async () => {
  const h = harness();
  const ws = await h.up();
  ws.push(userSaid("show me the sessions"));
  await h.clock.advance(700);
  ws.push({ type: "session.delegation.created", event_id: `dc_${++eid}`, delegation: { id: "item_d1", target: "responses", response_id: "resp_1" } });
  ws.push(created("item_d1"));
  await h.clock.advance(900);
  ws.push(completed("item_d1", { input_tokens: 5400, input_tokens_details: { cached_tokens: 5120 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 12 } }));
  await settle();
  assert.ok(h.logs.some(l => /^live-mode: delegation 700 ms after the user's last words$/.test(l)), h.logs.join("\n"));
  assert.ok(h.logs.some(l => l === "live-mode: backend response completed in 900 ms; input 5400 tokens (5120 cached), output 40 (12 reasoning)"), h.logs.join("\n"));
  // The parser: usage only on the end of a response.
  const ev = P.parseEvent(JSON.stringify(completed("x", { input_tokens: 10, output_tokens: 2 })));
  assert.deepEqual(ev.usage, { input: 10, cached: null, output: 2, reasoning: null });
  assert.equal("usage" in P.parseEvent(JSON.stringify(created("x"))), false);
  await h.down();
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}`); console.log(e); }
  }
  console.log(`live-mode perf: ${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
