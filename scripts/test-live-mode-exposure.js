// Which tools Live Mode's backend model is given (progressive exposure): the real toolbox (tools/index.js) with the
// real core tools and made-up areas, under the real engine, against fakes of the service - the HTTP request that
// creates a session, the sideband WebSocket, the hidden audio page, the clock. Nothing touches the network.
//
//   areas    - the session starts with the core set; open_tools sends session.update with the core set and the area
//   dispatch - the session never changes; open_tools answers the definitions and use_tool runs one
//   all      - every tool up front, as before
// and what happens when the service refuses a change of the tools in the middle of a session.
// Run: node scripts/test-live-mode-exposure.js
const assert = require("node:assert/strict");
const { createEngine } = require("../src/live-mode/engine");
const { createToolbox, obj, CORE_SET, EXPOSURES } = require("../src/live-mode/tools");
const P = require("../src/live-mode/protocol");
const prompt = require("../src/live-mode/prompt");

// ---------- fakes (as scripts/test-live-mode-engine.js has them) ----------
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

// ---------- a toolbox: the real core tools, and areas made up here ----------
const filler = "x".repeat(600); // every made-up tool weighs about the same, so a budget in bytes counts areas
function area(name, tools) {
  const make = () => tools.map(x => ({ description: `${x.name}: ${filler}`, parameters: obj({}), risk: "read", run: () => ({ ran: x.name }), ...x }));
  make.area = name;
  return make;
}
function makeToolbox(clock, opts = {}) {
  const ran = [];
  let release = null;
  const note = name => args => { ran.push([name, args]); return { ran: name }; };
  const areas = ["core",
    area("sessions", [
      { name: "list_sessions", run: note("list_sessions") }, { name: "start_session", risk: "act", run: note("start_session") },
      { name: "read_session", run: note("read_session") }, { name: "stop_session", risk: "confirm", confirmText: () => "Stop the session “Checkout flow”?", run: note("stop_session") },
      { name: "rename_session", risk: "act", run: note("rename_session") }
    ]),
    area("git", [
      { name: "git_status", parameters: obj({ project: { type: "string", minLength: 1 } }, ["project"]), run: note("git_status") },
      { name: "git_push", risk: "confirm", parameters: obj({ project: { type: "string", minLength: 1 }, force: { type: "boolean" } }, ["project"]),
        confirmText: ({ project }) => `Push the project ${project}?`, run: note("git_push") },
      { name: "git_slow", async run() { ran.push(["git_slow"]); await new Promise(resolve => { release = resolve; }); return { waited: true }; } }
    ]),
    area("files", [{ name: "list_folder", run: note("list_folder") }, { name: "delete_file", risk: "confirm", confirmText: () => "Delete the file notes.txt?", run: note("delete_file") }]),
    area("ports", [{ name: "list_ports", run: note("list_ports") }, { name: "forward_port", risk: "act", run: note("forward_port") }]),
    area("usage", [{ name: "get_usage", run: note("get_usage") }, { name: "get_limits", run: note("get_limits") }])
  ];
  const toolbox = createToolbox({ now: clock.now, t: k => k }, { areas, ...opts });
  return { toolbox, ran, release: () => release?.() };
}

function harness({ settings = {}, opts = {} } = {}) {
  const clock = fakeClock(), net = fakeNet();
  const { toolbox, ran, release } = makeToolbox(clock, opts);
  const events = [], logs = [];
  const engine = createEngine({
    fetch: net.fetch, WebSocket: net.WebSocket, getApiKey: async () => "sk-test-not-a-real-key", toolbox, page: fakePage(),
    watcher: { snapshot: () => [] }, answers: { last: async () => null },
    emit: e => events.push(e), settings: () => ({ idleTimeoutS: 0, ...settings }),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: m => logs.push(m)
  });
  async function up() {
    const result = await engine.start();
    await settle();
    const ws = net.last();
    ws.open();
    ws.push({ type: "session.started", event_id: `started_${net.sockets.length}`, session: { id: "live_test", model: "gpt-live-1.1", status: "active" } });
    await settle();
    return { result, ws };
  }
  // stop() waits for session.closed, which nobody sends here: its own timer ends the wait.
  const down = async () => { const stopped = engine.stop(); await clock.advance(3100); return stopped; };
  return { clock, net, toolbox, ran, release, engine, events, logs, up, down, of: type => events.filter(e => e.type === type) };
}

let eid = 0;
const envelope = (event, d = "item_d1") => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: d, event });
const created = d => envelope({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }, d);
const completed = d => envelope({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } }, d);
const call = (callId, name, args, d) => envelope({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args || {}), status: "completed" } }, d);
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta, start_ms: 0, end_ms: 100 });
// The assistant's voice asking: only a spoken answer that began after it counts.
const assistantSaid = delta => ({ type: "session.output_transcript.delta", event_id: `out_${++eid}`, delta, start_ms: 0, end_ms: 100 });
const updated = id => ({ type: "session.updated", event_id: `upd_${++eid}`, client_event_id: id, session: { id: "live_test", model: "gpt-live-1.1" } });
const refused = (code, id, message = "refused") => ({ type: "error", event_id: `err_${++eid}`, error: { type: "invalid_request_error", code, message, ...(id ? { client_event_id: id } : {}) } });

const outputOf = (ws, callId) => {
  const e = ws.sent.find(x => x.type === "response.item.create" && x.item.type === "function_call_output" && x.item.call_id === callId);
  return e ? JSON.parse(e.item.output) : undefined;
};
const updates = ws => ws.of("session.update");
const toolsOf = update => update.session.delegation.responses.tools.map(x => x.name);
// One backend response that calls one tool and ends.
async function round(ws, callId, name, args, d = "item_d1") {
  ws.push(created(d)); ws.push(call(callId, name, args, d)); ws.push(completed(d));
  await settle(); await settle();
}
const CORE_HERE = ["confirm_action", "cancel_action", "show", "dismiss", "open_tools", "use_tool", "list_sessions", "start_session", "read_session", "stop_session"];

// ---------- tests ----------
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("the setting: areas by default, one of three, anything else is the default", () => {
  assert.equal(P.DEFAULTS.toolExposure, "areas");
  assert.deepEqual([...P.TOOL_EXPOSURES].sort(), [...EXPOSURES].sort());
  for (const mode of ["areas", "all", "dispatch"]) assert.equal(P.normalizeSettings({ toolExposure: mode }).toolExposure, mode);
  for (const bad of [undefined, null, "", "ALL", "everything", 1, true, ["all"], { mode: "all" }]) assert.equal(P.normalizeSettings({ toolExposure: bad }).toolExposure, "areas");
});

test("areas: the session starts with the core set, and both models are told of every area", async () => {
  const h = harness();
  const { ws } = await h.up();
  const responses = h.net.requests[0].body.session.delegation.responses;
  assert.deepEqual(responses.tools.map(x => x.name).sort(), [...CORE_HERE].sort(), "the core set, and nothing of a closed area");
  for (const name of responses.tools.map(x => x.name)) assert.ok(CORE_SET.includes(name));
  assert.deepEqual(h.toolbox.list().map(x => x.name), responses.tools.map(x => x.name), "list() is what the session holds");
  assert.equal(h.toolbox.list({ all: true }).length, 20);
  assert.match(responses.instructions, /The toolbox:/);
  for (const name of ["git", "files", "ports", "usage", "sessions"]) assert.match(responses.instructions, new RegExp(`^- ${name} \\(\\d+ tools\\): `, "m"), `${name} has its line`);
  assert.match(responses.instructions, /Never answer that something is impossible/);
  assert.match(responses.tools.find(x => x.name === "open_tools").description, /never say that something is not possible/);
  assert.match(h.net.requests[0].body.session.instructions, /- Git: status/, "the voice model hears of an area that is closed");
  assert.equal(updates(ws).length, 0);
  assert.equal(h.engine.stats().toolExposure, "areas");
  await h.down();
});

test("areas: open_tools sends the core set and the area, the result waits for session.updated, and the turn goes on", async () => {
  const h = harness();
  const { ws } = await h.up();
  await round(ws, "c1", "open_tools", { area: "git" });
  assert.equal(updates(ws).length, 1);
  const update = updates(ws)[0];
  assert.deepEqual(Object.keys(update.session.delegation.responses), ["tools"], "only the tools change");
  assert.equal(update.session.delegation.type, "responses");
  assert.deepEqual(toolsOf(update).sort(), [...CORE_HERE, "git_status", "git_push", "git_slow"].sort());
  for (const x of update.session.delegation.responses.tools) assert.deepEqual([x.type, typeof x.description, x.parameters.type], ["function", "string", "object"]);
  assert.equal(outputOf(ws, "c1"), undefined, "the result is held until the service has the new list");
  assert.equal(ws.of("response.create").length, 0);

  ws.push(updated(update.event_id));
  await settle(); await settle();
  const out = outputOf(ws, "c1");
  assert.deepEqual([out.area, out.available, out.via], ["git", true, undefined]);
  assert.deepEqual(out.tools, [{ name: "git_status", risk: "read" }, { name: "git_push", risk: "confirm (asks the user first)" }, { name: "git_slow", risk: "read" }]);
  assert.match(out.note, /in your tool list now\. Go on with the user's request in this same turn/);
  assert.equal(ws.of("response.create").length, 1, "the backend goes on from the result: a new response, with the new tools");
  assert.ok(ws.sent.indexOf(update) < ws.sent.findIndex(e => e.type === "response.create"), "the list went before the continuation");

  // The same delegation goes on: the tool it wanted is there now, the user said nothing in between.
  await round(ws, "c2", "git_status", { project: "shop" });
  assert.deepEqual(outputOf(ws, "c2"), { ran: "git_status" });
  assert.equal(ws.of("response.create").length, 2);
  // An area that is open is not sent again; one known by a tool's name or a part of its name opens too.
  await round(ws, "c3", "open_tools", { area: "git" });
  assert.equal(outputOf(ws, "c3").area, "git");
  assert.equal(updates(ws).length, 1);
  await round(ws, "c4", "open_tools", { area: "nothing like it" });
  assert.match(outputOf(ws, "c4").error, /No area nothing like it\. Areas: sessions, git, files, ports, usage\./);
  assert.deepEqual(h.engine.stats().openAreas, ["git"]);
  assert.equal(h.of("activity").filter(a => a.kind === "notice").length, 0);
  await h.down();
});

test("areas: no answer to the update - the result goes after a short wait, and says how to call the tools either way", async () => {
  const h = harness();
  const { ws } = await h.up();
  await round(ws, "c1", "open_tools", { area: "ports" });
  assert.equal(outputOf(ws, "c1"), undefined);
  await h.clock.advance(2600);
  assert.match(outputOf(ws, "c1").note, /If a tool named here is not in your tool list, call it through use_tool/);
  assert.ok(h.logs.some(l => /no answer to a change of the tools/.test(l)));
  assert.equal(h.engine.stats().toolExposure, "areas");
  // A tool of an area the session was not given runs when it is called by name all the same.
  await round(ws, "c2", "use_tool", { name: "list_ports", args: {} });
  assert.deepEqual(outputOf(ws, "c2"), { ran: "list_ports" });
  await h.down();
});

test("areas: past the budget the area used longest ago closes - never one with a confirmation waiting or a call running", async () => {
  // The core set here and two areas of two tools fit; a third does not.
  const sizes = makeToolbox(fakeClock());
  sizes.toolbox.exposure.reset("areas");
  const core = sizes.toolbox.exposure.bytes();
  const h = harness({ opts: { toolsBudgetBytes: core + 4 * 900 } });
  const { ws } = await h.up();
  const x = h.toolbox.exposure;
  const open = async (id, name) => {
    await round(ws, id, "open_tools", { area: name });
    ws.push(updated(updates(ws).at(-1).event_id));
    await settle(); await settle();
    return outputOf(ws, id);
  };
  await open("o1", "files");
  await open("o2", "ports");
  assert.deepEqual(x.opened(), ["files", "ports"]);
  assert.ok(x.bytes() <= x.budgetBytes);
  // files was used last: ports is the one that goes.
  await round(ws, "u1", "list_folder", {});
  const third = await open("o3", "usage");
  assert.deepEqual(third.closed_areas, ["ports"]);
  assert.deepEqual(x.opened().sort(), ["files", "usage"]);
  assert.deepEqual(toolsOf(updates(ws).at(-1)).sort(), [...CORE_HERE, "list_folder", "delete_file", "get_usage", "get_limits"].sort(), "one update carries what opened and what closed");

  // A confirmation waits in files: it is the older one, and it stays; usage goes.
  await round(ws, "k1", "delete_file", {});
  const asked = outputOf(ws, "k1").needs_confirmation;
  assert.equal(asked.text, "Delete the file notes.txt?");
  await round(ws, "u2", "get_usage", {});
  await open("o4", "ports");
  assert.deepEqual(x.opened().sort(), ["files", "ports"], "the area of the waiting confirmation was not closed");
  assert.ok(toolsOf(updates(ws).at(-1)).includes("delete_file"));

  // The assistant asks, the user says yes: the action runs, nothing waits in files, and it may close again.
  ws.push(assistantSaid(asked.text));
  await h.clock.advance(1100);
  ws.push(userSaid("yes, delete it"));
  await h.clock.advance(1300); // the user's turn ends by itself: a tool call never ends it
  await round(ws, "k2", "confirm_action", { id: asked.id });
  assert.deepEqual(outputOf(ws, "k2"), { ran: "delete_file" });
  await round(ws, "u3", "list_ports", {});
  await open("o5", "usage");
  assert.deepEqual(x.opened().sort(), ["ports", "usage"]);

  // A call runs in git (opened over the budget: the area just opened always stays), and stays open while it runs.
  await open("o6", "git");
  assert.deepEqual(x.opened(), ["git"], "an area larger than what is left takes the place of the others");
  ws.push(created("item_d1")); ws.push(call("s1", "git_slow", {}, "item_d1"));
  await settle();
  await round(ws, "o7", "open_tools", { area: "files" }, "item_d2");
  ws.push(updated(updates(ws).at(-1).event_id));
  await settle(); await settle();
  await round(ws, "o8", "open_tools", { area: "ports" }, "item_d2");
  ws.push(updated(updates(ws).at(-1).event_id));
  await settle(); await settle();
  assert.ok(x.opened().includes("git"), "the area of the running call was not closed");
  assert.ok(toolsOf(updates(ws).at(-1)).includes("git_slow"));
  h.release();
  await settle(); await settle();
  assert.deepEqual(outputOf(ws, "s1"), { waited: true });
  await h.down();
});

test("a refused update (an error for the command): the rest of the run goes through use_tool, nobody is told, the request completes", async () => {
  const h = harness();
  const { ws } = await h.up();
  await round(ws, "c1", "open_tools", { area: "git" });
  const update = updates(ws)[0];
  ws.push(refused("invalid_request_error", update.event_id, "tools cannot be updated"));
  await settle(); await settle();

  assert.equal(h.engine.stats().toolExposure, "dispatch");
  assert.equal(updates(ws).length, 1, "the settings stayed as they were: nothing to put back");
  const out = outputOf(ws, "c1");
  assert.deepEqual([out.area, out.via], ["git", "use_tool"]);
  assert.deepEqual(out.tools.map(x => x.name), ["git_status", "git_push", "git_slow"]);
  assert.deepEqual(out.tools[0].parameters.required, ["project"], "the definitions come with the result");
  assert.match(out.note, /Call these through use_tool/);
  assert.equal(ws.of("response.create").length, 1, "the turn goes on");
  assert.equal(h.of("activity").filter(a => a.kind === "notice").length, 0, "the user is told nothing");
  assert.equal(h.of("state").at(-1).state, "live");
  assert.ok(h.logs.some(l => /the service refused a change of the tools \(invalid_request_error\)/.test(l)));
  assert.ok(h.net.requests[0].body.session.delegation.responses.tools.some(x => x.name === "use_tool"), "the session had use_tool from its start");

  // What the user asked for still happens, in the same delegation.
  await round(ws, "c2", "use_tool", { name: "git_status", args: { project: "shop" } });
  assert.deepEqual(outputOf(ws, "c2"), { ran: "git_status" });
  assert.deepEqual(h.ran.at(-1), ["git_status", { project: "shop" }]);
  assert.deepEqual(h.of("activity").filter(a => a.kind === "tool").at(-1).title, "git status", "the feed names the tool, not the dispatcher");
  // Another area: no update is tried again.
  await round(ws, "c3", "open_tools", { area: "files" });
  assert.equal(outputOf(ws, "c3").via, "use_tool");
  assert.equal(updates(ws).length, 1);
  assert.deepEqual(h.toolbox.list().map(x => x.name).sort(), [...CORE_HERE].sort());

  // The next start of Live Mode tries the setting again.
  await h.down();
  await h.up();
  assert.equal(h.engine.stats().toolExposure, "areas");
  await h.down();
});

test("a failed validation after session.updated: the valid list is put back; refused again, a new session starts without updates", async () => {
  const h = harness();
  const { ws } = await h.up();
  await round(ws, "c1", "open_tools", { area: "git" });
  const update = updates(ws)[0];
  ws.push(updated(update.event_id));
  await settle(); await settle();
  assert.equal(outputOf(ws, "c1").via, undefined, "the result went as the docs promise: session.updated does not wait for the validation");

  ws.push(refused("responses_validation_failed", update.event_id, "tools: too many"));
  await settle(); await settle();
  assert.equal(h.engine.stats().toolExposure, "dispatch");
  assert.equal(updates(ws).length, 2, "the settings are not rolled back by the service: the list that was valid is sent again");
  assert.deepEqual(toolsOf(updates(ws)[1]).sort(), [...CORE_HERE].sort());
  assert.equal(h.of("activity").filter(a => a.kind === "notice").length, 0, "nobody is told");
  // The backend was told the tool is in its list; it is not - by name it runs all the same, and a wrong call is
  // answered with the schema it never saw.
  await round(ws, "c2", "use_tool", { name: "git_status", args: {} });
  assert.match(outputOf(ws, "c2").error, /^project is required\. The parameters of git_status: \{"type":"object"/);
  await round(ws, "c3", "use_tool", { name: "git_status", args: { project: "shop" } });
  assert.deepEqual(outputOf(ws, "c3"), { ran: "git_status" });

  // Even the list the session began with is refused now: a new session, in the mode that needs no update.
  ws.push(refused("responses_validation_failed", updates(ws)[1].event_id));
  await settle();
  await h.clock.advance(600);
  assert.equal(h.net.requests.length, 2, "a new session");
  assert.deepEqual(h.net.requests[1].body.session.delegation.responses.tools.map(x => x.name).sort(), [...CORE_HERE].sort());
  assert.equal(h.engine.stats().toolExposure, "dispatch");
  await h.down();
});

test("a failed validation that is not about a change of the tools is told as before", async () => {
  const h = harness();
  const { ws } = await h.up();
  ws.push(refused("responses_validation_failed", "", "model: not found"));
  await settle();
  assert.equal(h.engine.stats().toolExposure, "areas");
  assert.equal(h.of("activity").filter(a => a.kind === "notice" && a.status === "failed").length, 1);
  assert.equal(updates(ws).length, 0);
  await h.down();
});

test("dispatch: the session never changes; use_tool checks the arguments and the inner tool's risk is the one that counts", async () => {
  const h = harness({ settings: { toolExposure: "dispatch" } });
  const { ws } = await h.up();
  assert.deepEqual(h.net.requests[0].body.session.delegation.responses.tools.map(x => x.name).sort(), [...CORE_HERE].sort());
  assert.match(h.net.requests[0].body.session.delegation.responses.instructions, /use_tool\(\{ name, args \}\)/);
  await round(ws, "c1", "open_tools", { area: "git" });
  const out = outputOf(ws, "c1");
  assert.equal(out.via, "use_tool");
  assert.deepEqual(out.tools.map(x => [x.name, x.risk]), [["git_status", "read"], ["git_push", "confirm (asks the user first)"], ["git_slow", "read"]]);
  assert.equal(updates(ws).length, 0);

  // Arguments: against the schema of the tool that is named.
  const bad = async (id, args) => { await round(ws, id, "use_tool", args); return outputOf(ws, id).error; };
  assert.match(await bad("b1", { name: "git_status", args: { project: 5 } }), /^project must be string\. The parameters of git_status:/);
  assert.match(await bad("b2", { name: "git_status", args: { project: "shop", extra: 1 } }), /^extra is not a parameter of this tool\./);
  assert.match(await bad("b3", { name: "git_statu" }), /There is no tool git_statu\. Call open_tools/);
  assert.match(await bad("b4", { args: {} }), /use_tool takes \{ name, args \}/);
  assert.match(await bad("b5", { name: "use_tool", args: { name: "git_status" } }), /cannot call itself/);
  assert.equal(h.ran.length, 0, "nothing ran");
  await round(ws, "b6", "use_tool", { name: "git_status", args: JSON.stringify({ project: "shop" }) });
  assert.deepEqual(outputOf(ws, "b6"), { ran: "git_status" }, "arguments written as a JSON string are taken");

  // The gate: a confirm tool asks, whatever the dispatcher's own risk is.
  assert.equal(h.toolbox.meta("use_tool").risk, "act");
  await round(ws, "g1", "use_tool", { name: "git_push", args: { project: "shop" } });
  const asked = outputOf(ws, "g1");
  assert.equal(asked.needs_confirmation.text, "Push the project shop?");
  assert.equal(h.ran.filter(r => r[0] === "git_push").length, 0, "not pushed");
  assert.deepEqual(h.of("activity").filter(a => a.kind === "tool").at(-1).status, "needs-confirm");
  assert.ok(h.engine.stage.list().some(v => v.view === "confirm" && v.props.confirmationId === asked.needs_confirmation.id), "the confirm card is up");
  assert.equal(h.toolbox.confirmations.get(asked.needs_confirmation.id).area, "git");
  // No user turn since the question: refused, directly and through the dispatcher.
  await round(ws, "g2", "confirm_action", { id: asked.needs_confirmation.id });
  assert.match(outputOf(ws, "g2").error, /The user has not answered yet/);
  await round(ws, "g3", "use_tool", { name: "confirm_action", args: { id: asked.needs_confirmation.id } });
  assert.match(outputOf(ws, "g3").error, /The user has not answered yet/);
  assert.equal(h.ran.filter(r => r[0] === "git_push").length, 0);
  // The assistant asks, the user's yes after it, then the confirmation goes through - with the arguments that were
  // asked about.
  ws.push(assistantSaid("Push the project shop?"));
  await h.clock.advance(1100);
  ws.push(userSaid("yes, push it"));
  await h.clock.advance(1300); // the user's turn ends by itself
  await round(ws, "g4", "confirm_action", { id: asked.needs_confirmation.id });
  assert.deepEqual(outputOf(ws, "g4"), { ran: "git_push" });
  assert.deepEqual(h.ran.filter(r => r[0] === "git_push"), [["git_push", { project: "shop" }]]);
  await h.down();
});

test("areas: a confirm tool of an opened area asks first, and its yes needs a later user turn", async () => {
  const h = harness();
  const { ws } = await h.up();
  await round(ws, "c1", "open_tools", { area: "git" });
  ws.push(updated(updates(ws)[0].event_id));
  await settle(); await settle();
  await round(ws, "c2", "git_push", { project: "shop" });
  const asked = outputOf(ws, "c2").needs_confirmation;
  assert.equal(asked.text, "Push the project shop?");
  await round(ws, "c3", "confirm_action", { id: asked.id });
  assert.match(outputOf(ws, "c3").error, /The user has not answered yet/);
  ws.push(assistantSaid(asked.text));
  await h.clock.advance(1100);
  ws.push(userSaid("yes"));
  await h.clock.advance(1300); // the user's turn ends by itself
  await round(ws, "c4", "confirm_action", { id: asked.id });
  assert.deepEqual(outputOf(ws, "c4"), { ran: "git_push" });
  await h.down();
});

test("all: every tool up front, as before - no open_tools, no use_tool, no update, no word of areas", async () => {
  const h = harness({ settings: { toolExposure: "all" } });
  const { ws } = await h.up();
  const responses = h.net.requests[0].body.session.delegation.responses;
  const names = responses.tools.map(x => x.name);
  assert.equal(names.length, 18);
  assert.deepEqual(names, h.toolbox.list({ all: true }).map(x => x.name).filter(n => n !== "open_tools" && n !== "use_tool"));
  assert.doesNotMatch(responses.instructions, /The toolbox:|open_tools/);
  await round(ws, "c1", "git_status", { project: "shop" });
  assert.deepEqual(outputOf(ws, "c1"), { ran: "git_status" });
  await round(ws, "c2", "git_push", { project: "shop" });
  assert.equal(outputOf(ws, "c2").needs_confirmation.text, "Push the project shop?");
  assert.equal(updates(ws).length, 0);
  assert.equal(h.engine.stats().toolExposure, "all");
  await h.down();
});

test("a toolbox by itself lists everything; one without the core tools can only give everything", () => {
  const { toolbox } = makeToolbox(fakeClock());
  assert.equal(toolbox.exposure.mode, "all");
  assert.equal(toolbox.list().length, 18);
  const make = () => [{ name: "only_one", description: "x", parameters: obj({}), risk: "read", run: () => 1 }];
  make.area = "fake";
  const bare = createToolbox({}, { areas: [make] });
  assert.equal(bare.exposure.reset("areas"), "all");
  assert.equal(bare.exposure.reset("dispatch"), "all");
  assert.deepEqual(bare.list().map(x => x.name), ["only_one"]);
});

test("the real toolbox: a small core set, every other tool one open_tools away, in a result that fits", () => {
  const any = () => new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === "then" ? undefined : any()), apply: () => any() });
  const deps = Object.fromEntries(["host", "served", "links", "app", "prefs", "voice", "meetings", "stage", "input", "answers", "watcher", "find", "centre"].map(k => [k, any()]));
  const toolbox = createToolbox({ ...deps, t: k => k, now: Date.now, log: () => {} });
  const x = toolbox.exposure;
  const everything = toolbox.list({ all: true });
  x.reset("areas");
  const core = x.tools();
  assert.deepEqual(core.map(t => t.name).sort(), [...CORE_SET].sort(), "every name of the core set is a tool that exists");
  assert.ok(core.length <= 20, "under the twenty functions the function calling guide advises to start a turn with");
  const coreBytes = Buffer.byteLength(JSON.stringify(P.toFunctionTools(core))), allBytes = Buffer.byteLength(JSON.stringify(P.toFunctionTools(everything)));
  assert.ok(coreBytes < allBytes / 5, `the session starts with ${coreBytes} bytes of tools instead of ${allBytes}`);
  assert.equal(toolbox.has("list_tools_by_area"), false, "open_tools took its place");

  const reached = new Set(core.map(t => t.name));
  for (const { area, more } of x.areas()) {
    x.reset("areas");
    const opened = x.open(area);
    assert.equal(opened.area, area);
    for (const t of x.tools()) reached.add(t.name);
    assert.ok(more === 0 || x.tools().length > core.length, `${area} adds its tools`);
    // The same area as "dispatch" answers it: within what a tool result may hold.
    x.reset("dispatch");
    const result = x.result(area);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < P.LIMITS.toolOutputChars, `${area}: the definitions fit a tool result`);
    assert.equal(result.tools.length, everything.filter(t => toolbox.meta(t.name).area === area && !["open_tools", "use_tool"].includes(t.name)).length);
  }
  assert.deepEqual([...reached].sort(), everything.map(t => t.name).sort(), "no tool is out of reach");

  // The instructions name every area that has something to open, and stay well inside the limit.
  x.reset("areas");
  const text = prompt.backendInstructions({}, { tools: x.tools(), areas: x.areas() });
  for (const { area, more } of x.areas()) if (area !== "core" && more) assert.match(text, new RegExp(`^- ${area} \\(\\d+ tools\\): `, "m"));
  assert.ok(P.estimateTokens(text) < 4000);
  x.reset("all");
});

let running = "", finished = false;
process.on("exit", code => {
  if (finished || code) return;
  console.error(`FAIL ${running}: it never finished (a promise that nothing resolves)`);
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
  console.log(`live-mode exposure: ${tests.length - failed}/${tests.length} tests passed`);
  process.exit(failed ? 1 : 0);
})();
