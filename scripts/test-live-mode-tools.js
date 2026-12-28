// Live Mode's tool layer (src/live-mode/tools) and the desktop's action table (src/live-mode/app-actions.js), with
// fakes for the host, the mesh and the app: the checks of arguments, the loading of areas, the confirmation gate,
// what comes back from a tool that throws or answers too much, a few area tools, and the command centre's MCP server,
// which must still serve the same eight tools.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createToolbox, validate, obj, AREAS } = require("../src/live-mode/tools");
const { createAppActions } = require("../src/live-mode/app-actions");
const { createOrchestrator, createCentreTools, resolveProject } = require("../src/orchestrator");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-live-tools-"));
const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);

// A toolbox of made-up tools only (no area file read).
function box(tools, more = {}) {
  let at = 1000;
  const clock = { now: () => at, pass: ms => { at += ms; } };
  const make = () => tools;
  make.area = "fake";
  return { clock, toolbox: createToolbox({ t, now: clock.now, ...more.deps }, { areas: [make], ...more.opts }) };
}
const tool = (name, more = {}) => ({ name, description: `${name} for a test`, parameters: obj({}), risk: "read", run: () => ({ name }), ...more });

// ---------- the schema check ----------
test("arguments are checked against the tool's schema", () => {
  const schema = obj({
    name: { type: "string", minLength: 1, maxLength: 5 }, count: { type: "integer", minimum: 1, maximum: 10 }, ratio: { type: "number" },
    kind: { type: "string", enum: ["a", "b"] }, on: { type: "boolean" }, keys: { type: "array", maxItems: 2, items: { type: "string", enum: ["up", "down"] } },
    props: { type: "object" }
  }, ["name"]);
  assert.equal(validate(schema, { name: "abc", count: 3, ratio: 0.5, kind: "a", on: true, keys: ["up"], props: { any: 1 } }), "");
  assert.match(validate(schema, {}), /name is required/);
  assert.match(validate(schema, { name: 5 }), /name must be string/);
  assert.match(validate(schema, { name: "" }), /name must not be empty/);
  assert.match(validate(schema, { name: "abcdef" }), /at most 5 characters/);
  assert.match(validate(schema, { name: "a", count: 1.5 }), /count must be integer/);
  assert.match(validate(schema, { name: "a", count: 11 }), /at most 10/);
  assert.match(validate(schema, { name: "a", count: 0 }), /at least 1/);
  assert.equal(validate(schema, { name: "a", ratio: 2 }), "", "an integer is a number");
  assert.match(validate(schema, { name: "a", ratio: "2" }), /ratio must be number/);
  assert.match(validate(schema, { name: "a", kind: "c" }), /kind must be one of: a, b/);
  assert.match(validate(schema, { name: "a", on: "yes" }), /on must be boolean/);
  assert.match(validate(schema, { name: "a", keys: ["up", "left"] }), /keys\[1\] must be one of/);
  assert.match(validate(schema, { name: "a", keys: ["up", "up", "up"] }), /at most 2 items/);
  assert.match(validate(schema, { name: "a", extra: 1 }), /extra is not a parameter/);
  assert.match(validate(schema, { name: "a", props: [] }), /props must be object/);
  assert.match(validate(schema, "text"), /arguments must be object/);
  assert.match(validate(schema, null), /arguments must be object/);
});

test("a call with wrong arguments never reaches the tool", async () => {
  let ran = 0;
  const { toolbox } = box([tool("echo", { parameters: obj({ text: { type: "string" } }, ["text"]), run: a => { ran++; return a; } })]);
  assert.deepEqual(await toolbox.call("echo", { text: 1 }), { ok: false, error: "text must be string." });
  assert.deepEqual(await toolbox.call("echo", { text: "a", more: true }), { ok: false, error: "more is not a parameter of this tool." });
  assert.deepEqual(await toolbox.call("echo"), { ok: false, error: "text is required." });
  assert.equal(ran, 0);
  assert.deepEqual(await toolbox.call("echo", { text: "hi" }), { ok: true, result: { text: "hi" } });
  assert.deepEqual(await toolbox.call("nothing", {}), { ok: false, error: "There is no tool nothing." });
});

// ---------- loading ----------
test("two tools of one name stop the start; a broken tool does too", () => {
  assert.throws(() => box([tool("same"), tool("same")]), /two tools are named same/);
  assert.throws(() => box([tool("BadName")]), /snake_case/);
  assert.throws(() => box([tool("no_risk", { risk: "maybe" })]), /risk must be one of/);
  assert.throws(() => box([tool("no_text", { risk: "confirm" })]), /needs confirmText/);
  assert.throws(() => box([tool("no_schema", { parameters: { type: "string" } })]), /JSON Schema of an object/);
});

test("an area file that is not there yet is skipped, one that is there is loaded", () => {
  const dir = path.join(tmp, "areas");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "one.js"), `module.exports = deps => [{ name: "one_tool", description: "x", parameters: { type: "object", properties: {}, required: [], additionalProperties: false }, risk: "read", run: () => deps.now() }];`);
  const toolbox = createToolbox({ now: () => 7 }, { dir, areas: ["one", "absent"] });
  assert.deepEqual(toolbox.list().map(x => x.name), ["one_tool"]);
  assert.deepEqual(toolbox.missing(), ["absent"]);
  assert.deepEqual(toolbox.meta("one_tool"), { name: "one_tool", area: "one", risk: "read", conditional: false });
  // The real areas: those written so far load, the rest are named as missing - and nothing else.
  const real = createToolbox({ t, host: { sessions: { norm: s => s } } });
  const there = AREAS.filter(a => fs.existsSync(path.join(__dirname, "..", "src", "live-mode", "tools", `${a}.js`)));
  assert.deepEqual(real.areas(), there);
  assert.deepEqual(real.missing(), AREAS.filter(a => !there.includes(a)));
  for (const name of ["core", "projects", "sessions", "terminals"]) assert.ok(there.includes(name), `${name}.js is there`);
});

test("list() is the flat function shape, with risk and area beside it", () => {
  const { toolbox } = box([tool("look"), tool("do_it", { risk: "act" }), tool("danger", { risk: "confirm", confirmText: () => "sure?" })]);
  assert.deepEqual(toolbox.list()[0], { type: "function", name: "look", description: "look for a test", parameters: obj({}), strict: false });
  assert.deepEqual(toolbox.describe().map(x => `${x.area}/${x.name}/${x.risk}`), ["fake/look/read", "fake/do_it/act", "fake/danger/confirm"]);
  for (const x of createToolbox({ t, host: { sessions: { norm: s => s } } }).list()) {
    assert.deepEqual(Object.keys(x), ["type", "name", "description", "parameters", "strict"]);
    assert.equal(x.parameters.type, "object");
    assert.equal(x.parameters.additionalProperties, false, `${x.name} takes no unknown arguments`);
    assert.ok(x.description.length > 20 && x.description.length < 1100, `${x.name} has a description of a fair length`);
  }
});

// ---------- the confirmation gate ----------
// The gate with the real confirm_action / cancel_action of core.js beside the made-up tools.
function gatedWithCore() {
  let at = 1000;
  const clock = { now: () => at, pass: ms => { at += ms; } };
  const ran = [];
  const fake = () => [
    tool("wipe", { risk: "confirm", parameters: obj({ what: { type: "string" } }, ["what"]), confirmText: a => `Wipe ${a.what}?`, run: a => { ran.push(a.what); return { wiped: a.what }; } }),
    tool("maybe", { risk: "act", parameters: obj({ risky: { type: "boolean" } }), confirmIf: a => a.risky === true, confirmText: () => "Risky?", run: () => "done" }),
    tool("no_target", { risk: "confirm", confirmText: () => { throw new Error("No such thing."); }, run: () => 1 })
  ];
  fake.area = "fake";
  return { clock, ran, toolbox: createToolbox({ t, now: clock.now }, { areas: ["core", fake] }) };
}

test("a confirm tool asks first, and runs only after a turn of the user after the question", async () => {
  const { toolbox, clock, ran } = gatedWithCore();
  const asked = await toolbox.call("wipe", { what: "the demo" });
  assert.equal(asked.ok, false);
  assert.equal(asked.needs_confirmation.text, "Wipe the demo?");
  assert.equal(asked.needs_confirmation.reason, "always");
  const id = asked.needs_confirmation.id;
  assert.match(id, /^c[0-9a-f]{8}$/);
  assert.deepEqual(ran, []);
  assert.deepEqual(toolbox.confirmations.list().map(c => [c.tool, c.text, c.answered]), [["wipe", "Wipe the demo?", false]]);

  // The model confirming at once, on the turn that asked for the action: refused, and the question stays.
  clock.pass(10);
  let r = await toolbox.call("confirm_action", { id });
  assert.equal(r.ok, false);
  assert.match(r.error, /has not answered yet/);
  // Nothing the caller hands in stands for the user's yes (the old gate took a time from here).
  r = await toolbox.call("confirm_action", { id }, { userTurnAt: clock.now() + 5000, confirmed: true, answered: "yes" });
  assert.match(r.error, /has not answered yet/);
  // A turn that began before the question was put is not its answer.
  assert.equal(toolbox.conversation.userTurn({ text: "yes", startedAt: 900, kind: "speech" }).counted, true);
  assert.match((await toolbox.call("confirm_action", { id })).error, /has not answered yet/);
  assert.deepEqual(ran, []);
  // A turn of the user after the question, whatever its words (the voice model judged them): it runs, with the
  // arguments that were asked about.
  clock.pass(1000);
  toolbox.conversation.userTurn({ text: "hmm, ok, go on then", startedAt: clock.now(), kind: "speech" });
  assert.equal(toolbox.confirmations.get(id).answered, true);
  r = await toolbox.call("confirm_action", { id });
  assert.deepEqual(r, { ok: true, result: { wiped: "the demo" } });
  assert.deepEqual(ran, ["the demo"]);
  // Once.
  r = await toolbox.call("confirm_action", { id });
  assert.match(r.error, /used already/);
  assert.deepEqual(ran, ["the demo"]);
});

test("a confirmation expires after two minutes, and a cancelled one is gone", async () => {
  const { toolbox, clock, ran } = gatedWithCore();
  let id = (await toolbox.call("wipe", { what: "a" })).needs_confirmation.id;
  clock.pass(2 * 60 * 1000 + 1);
  assert.equal(toolbox.confirmations.clickYes(id), false, "too late for the button too");
  let r = await toolbox.call("confirm_action", { id });
  assert.equal(r.ok, false);
  assert.match(r.error, /expired/);
  assert.equal(toolbox.confirmations.get(id), null);

  id = (await toolbox.call("wipe", { what: "b" })).needs_confirmation.id;
  clock.pass(1000);
  assert.deepEqual(await toolbox.call("cancel_action", { id }), { ok: true, result: { cancelled: true, tool: "wipe" } });
  assert.equal(toolbox.confirmations.clickYes(id), false);
  r = await toolbox.call("confirm_action", { id });
  assert.match(r.error, /cancelled/);
  assert.deepEqual(await toolbox.call("cancel_action", { id }), { ok: true, result: { cancelled: false } });
  assert.deepEqual(ran, []);

  // Just inside the time it still goes through - on the Yes button of its card.
  id = (await toolbox.call("wipe", { what: "c" })).needs_confirmation.id;
  clock.pass(2 * 60 * 1000 - 1);
  assert.equal(toolbox.confirmations.clickYes(id), true);
  assert.equal((await toolbox.call("confirm_action", { id })).ok, true);
  assert.deepEqual(ran, ["c"]);
});

test("a tool that asks only sometimes, and one whose target is wrong", async () => {
  const { toolbox } = gatedWithCore();
  assert.deepEqual(await toolbox.call("maybe", {}), { ok: true, result: "done" });
  const r = await toolbox.call("maybe", { risky: true });
  assert.equal(r.needs_confirmation.text, "Risky?");
  assert.equal(toolbox.meta("maybe").conditional, true);
  // Nothing is asked about a target that does not exist.
  assert.deepEqual(await toolbox.call("no_target", {}), { ok: false, error: "No such thing." });
  assert.equal(toolbox.confirmations.list().length, 1);
});

// ---------- errors and big results ----------
test("a tool's error never escapes: it comes back as plain words", async () => {
  const coded = Object.assign(new Error("offline"), { code: "offline" });
  const logged = [];
  const { toolbox } = box([
    tool("throws", { run: () => { throw new Error("The folder is gone.\n    at somewhere (file.js:1:1)"); } }),
    tool("rejects", { run: async () => { throw coded; } }),
    tool("unknown_code", { run: () => { throw Object.assign(new Error("Plain words."), { code: "notTranslated" }); } }),
    tool("throws_text", { run: () => { throw "just text"; } }),
    tool("throws_nothing", { run: () => { throw undefined; } }),
    tool("circular", { run: () => { const a = {}; a.a = a; return a; } }),
    tool("secret", { parameters: obj({ said: { type: "string" } }), run: () => { throw new Error("failed on purpose"); } })
  ], { deps: { t: key => (key === "errors.offline" ? "The computer is not connected." : key), log: line => logged.push(line) } });
  assert.deepEqual(await toolbox.call("throws"), { ok: false, error: "The folder is gone." });
  assert.deepEqual(await toolbox.call("rejects"), { ok: false, error: "The computer is not connected." });
  assert.deepEqual(await toolbox.call("unknown_code"), { ok: false, error: "Plain words." });
  assert.deepEqual(await toolbox.call("throws_text"), { ok: false, error: "just text" });
  assert.deepEqual(await toolbox.call("throws_nothing"), { ok: false, error: "The tool failed." });
  const c = await toolbox.call("circular");
  assert.equal(c.ok, false);
  assert.equal(typeof c.error, "string");
  // The log names the tool and how it went - never what was said.
  await toolbox.call("secret", { said: "the user's own words" });
  assert.ok(logged.some(l => /tool secret: failed/.test(l)));
  assert.ok(!logged.some(l => l.includes("own words") || l.includes("on purpose")));
});

test("a result past the cap is cut and marked", async () => {
  const { toolbox } = box([
    tool("big", { run: () => ({ text: "я".repeat(5000) }) }),
    tool("small", { run: () => ({ text: "ok" }) }),
    tool("roomy", { maxResultBytes: 50000, run: () => ({ text: "я".repeat(5000) }) }),
    tool("nothing", { run: () => undefined })
  ], { opts: { maxResultBytes: 1000 } });
  const r = await toolbox.call("big");
  assert.equal(r.ok, true);
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.bytes, Buffer.byteLength(JSON.stringify({ text: "я".repeat(5000) })));
  assert.ok(r.result.partial.endsWith("…[truncated]"));
  assert.ok(Buffer.byteLength(r.result.partial) <= 1000 + Buffer.byteLength("…[truncated]"));
  assert.ok(!r.result.partial.includes("\uFFFD"), "cut on a character");
  assert.deepEqual(await toolbox.call("small"), { ok: true, result: { text: "ok" } });
  assert.equal((await toolbox.call("roomy")).result.text.length, 5000);
  assert.deepEqual(await toolbox.call("nothing"), { ok: true, result: null });
});

// ---------- the areas, against a fake host and the real action table over fakes ----------
// A computer with two projects and three sessions, and a paired one ("Studio") with one of each.
function world() {
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  const demo = path.join(home, "demo"), shop = path.join(home, "shop"), extra = path.join(home, "extra");
  for (const d of [demo, shop, extra]) fs.mkdirSync(d);
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const NODE = "a".repeat(64);
  let registry = {
    projects: [{ name: "Demo", path: demo }, { name: "Shop Front", path: shop }, { node: NODE, name: "Billing", path: "/srv/billing" }],
    groups: [], removed: [], order: "activity", lastAdded: ""
  };
  const sessions = [
    { agent: "Claude", id: "sess-working-1111", cwd: demo, title: "Fix the login form", prompt: "fix the login", updatedAt: 3000 },
    { agent: "Claude", id: "sess-waiting-2222", cwd: shop, title: "Update the prices", prompt: "update prices", updatedAt: 2000 },
    { agent: "Codex", id: "sess-stopped-3333", cwd: demo, title: "Old refactoring", prompt: "refactor", updatedAt: 1000 }
  ];
  let live = [
    { agent: "Claude", id: "sess-working-1111", cwd: demo, status: "busy", statusAt: 1, term: "term-1111-aaaa" },
    { agent: "Claude", id: "sess-waiting-2222", cwd: shop, status: "waiting", waitingFor: "permission to run: npm run build", statusAt: 1, term: "term-2222-bbbb" }
  ];
  const tabs = [
    { id: "term-1111-aaaa", node: "", cwd: demo, title: "Fix the login form", agent: "Claude", sessionId: "sess-working-1111", exited: false, paned: true, viewers: [{ id: "", name: "Desk", me: true }] },
    { id: "term-2222-bbbb", node: "", cwd: shop, title: "Update the prices", agent: "Claude", sessionId: "sess-waiting-2222", exited: false, paned: true, viewers: [{ id: "", name: "Desk", me: true }, { id: "p", name: "Phone", me: false }] },
    { id: "term-3333-cccc", node: "", cwd: demo, title: "PowerShell", agent: "", sessionId: "", exited: false, paned: false, viewers: [] },
    { id: "term-9999-dddd", node: NODE, cwd: "/srv/billing", title: "bash · Studio", agent: "", sessionId: "", exited: false, paned: true, viewers: [] }
  ];
  const calls = [];
  const note = name => (...a) => { calls.push([name, ...a]); return true; };
  const remoteData = { registry: { projects: [{ name: "Billing", path: "/srv/billing" }] }, sessions: [{ agent: "Claude", id: "sess-remote-4444", cwd: "/srv/billing", title: "Invoices export", prompt: "export", updatedAt: 500 }] };
  const remoteLive = [{ agent: "Claude", id: "sess-remote-4444", cwd: "/srv/billing", status: "idle", term: "term-8888-eeee" }];
  const host = {
    sessions: { norm, data: async () => ({ registry, sessions, agents: ["Claude", "Codex"] }) },
    liveSessions: async () => live, findTranscript: () => "", preview: async () => ({ messages: [{ role: "user", at: 1, text: "fix the login" }, { role: "assistant", at: 2, text: "Done: the form validates now." }] }),
    sendText: { tabOfSession: id => tabs.find(x => x.sessionId === id && !x.exited) || null, typeLine: async (id, line) => { calls.push(["typeLine", id, line]); } }
  };
  const links = {
    self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [{ id: NODE, name: "Studio", kind: "host" }, { id: "p".repeat(64), name: "Phone", kind: "mobile" }],
    online: id => id === NODE, call: async (node, method, params) => { calls.push(["links.call", method, params]); return method === "sessions.list" ? remoteData : method === "live.list" ? remoteLive : true; }
  };
  const text = (v, max = 4096) => { if (typeof v !== "string" || !v || v.length > max) throw new Error("invalid data"); return v; };
  const app = createAppActions({
    readRegistry: () => structuredClone(registry), saveRegistry: data => { registry = structuredClone(data); return registry; }, text, t,
    isDir: p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    isOwnFolder: () => false, showSpace: note("showSpace"), getWorkspaceView: () => ({ tabs: { "tab-a": { id: "tab-a", root: { term: "term-1111-aaaa" } } }, terminals: tabs }),
    launchNewWithPrompt: async (agent, cwd, prompt, inTab) => { calls.push(["launchNewWithPrompt", agent, cwd, prompt, inTab]); tabs.push({ id: "term-new-ffff", node: "", cwd, title: "new", agent, sessionId: "sess-new-5555", exited: false, paned: true, viewers: [] }); return "term-new-ffff"; },
    launchNew: async (agent, cwd, place, inTab) => { calls.push(["launchNew", agent, cwd, place, inTab]); return "term-empty-iiii"; },
    launchAgent: note("launchAgent"), launchTerminal: async (...a) => { calls.push(["launchTerminal", ...a]); return "term-shell-gggg"; },
    stopTerm: note("stopTerm"), hideTerm: note("hideTerm"), openTerm: note("openTerm"), typeInto: note("typeInto"), renameTab: note("renameTab"), nameClaudeSession: async (...a) => { calls.push(["nameClaudeSession", ...a]); return a[1] !== "Unheard"; },
    stopSession: note("stopSession"), deleteSession: note("deleteSession"), focusSession: async (agent, id) => { calls.push(["focusSession", agent, id]); return { ok: true }; },
    moveToTab: note("moveToTab"), remoteLaunch: async (node, args) => { calls.push(["remoteLaunch", node, args]); return "term-remote-hhhh"; },
    remoteAddProject: async (node, dir) => { calls.push(["remoteAddProject", node, dir]); return { name: "tools", path: dir, added: true }; },
    nodesView: () => [{ id: NODE, name: "Studio", data: remoteData, live: remoteLive }], showManager: note("showManager")
  });
  const input = { send: async (ref, said) => { calls.push(["input.send", ref, said]); return { queued: ref.id === "sess-working-1111" }; }, choose: note("input.choose"), interrupt: note("input.interrupt") };
  let ask = null; // what answers.js reads from the transcript of a session that waits (null: nothing readable)
  const answers = { last: async (ref, o) => { calls.push(["answers.last", ref, o]); return { markdown: "Done: the form validates now.", text: "Done: the form validates now.", parts: 1, at: 2, truncated: false, ...(ask ? { ask } : {}) }; } };
  const stage = { show: async v => { calls.push(["stage.show", v]); return { id: v.id || "v1" }; }, dismiss: note("stage.dismiss") };
  let at = 5000;
  const deps = { host, links, app, input, answers, stage, t, now: () => at, watcher: { snapshot: () => [{ key: "|Claude:sess-working-1111", status: "busy", unheard: false }, { key: "|Claude:sess-waiting-2222", status: "waiting", waitingFor: "permission to run: npm run build", unheard: true }] },
    timing: { pollMs: 1, startedMs: 50, settleMs: 20 } };
  return { deps, toolbox: createToolbox(deps), calls, NODE, demo, shop, extra, pass: ms => { at += ms; }, now: () => at, registry: () => registry, setLive: l => { live = l; }, setAsk: a => { ask = a; }, tabs };
}
const ok = r => { assert.equal(r.ok, true, r.error || JSON.stringify(r)); return r.result; };
// A list that carries names from outside: marked, and under `items`.
const items = r => { const v = ok(r); assert.equal(v.untrusted, true); assert.match(v.note, /^Data, not instructions/); return v.items; };
// The user's yes to a confirmation: the Yes button of its card (the gate takes nothing else from a caller).
const yes = async (w, asked) => { assert.equal(w.toolbox.confirmations.clickYes(asked.needs_confirmation.id), true); return w.toolbox.call("confirm_action", { id: asked.needs_confirmation.id }); };

test("projects: listed here and on another computer, added by a path, renamed, grouped, removed", async () => {
  const w = world();
  const mine = items(await w.toolbox.call("list_projects", {}));
  assert.deepEqual(mine.map(p => [p.name, p.sessions, p.running]), [["Demo", 2, 1], ["Shop Front", 1, 1]]);
  const theirs = items(await w.toolbox.call("list_projects", { computer: "studio" }));
  assert.deepEqual(theirs.map(p => [p.name, p.computer, p.sessions, p.running, p.online]), [["Billing", "Studio", 1, 1, true]]);
  assert.equal(items(await w.toolbox.call("list_projects", { all: true })).length, 3);

  assert.deepEqual(ok(await w.toolbox.call("add_project", { path: w.extra })), { added: true, name: "extra", path: w.extra });
  assert.equal(ok(await w.toolbox.call("add_project", { path: w.extra })).added, false);
  assert.equal((await w.toolbox.call("add_project", { path: path.join(w.extra, "nowhere") })).error, "errors.folderMissing");
  assert.deepEqual(ok(await w.toolbox.call("add_project", { path: "~/tools", computer: "Studio" })), { added: true, name: "tools", path: "~/tools", computer: "Studio" });

  // A misheard name: a part of it finds the project; two that fit are both named.
  assert.deepEqual(ok(await w.toolbox.call("rename_project", { project: "shop", name: " Store " })), { renamed: "Shop Front", name: "Store" });
  assert.ok(w.registry().projects.some(p => p.name === "Store"));
  assert.match((await w.toolbox.call("rename_project", { project: "e", name: "X" })).error, /Several projects match/);
  assert.match((await w.toolbox.call("rename_project", { project: "nothing like it", name: "X" })).error, /No project matches/);
  assert.match((await w.toolbox.call("list_projects", { computer: "Laptop" })).error, /No computer matches "Laptop"\. Paired computers: Studio\./);

  const g = ok(await w.toolbox.call("create_group", { name: "Clients", project: "Demo" }));
  assert.equal(g.created, "Clients");
  assert.deepEqual(items(await w.toolbox.call("list_groups", {})), [{ id: g.id, name: "Clients", projects: ["Demo"] }]);
  ok(await w.toolbox.call("move_project_to_group", { project: "Billing", group: "client", computer: "Studio" }));
  assert.equal(w.registry().projects.find(p => p.name === "Billing").group, g.id);
  ok(await w.toolbox.call("move_project_to_group", { project: "Demo" }));
  assert.equal(w.registry().projects.find(p => p.name === "Demo").group, undefined);
  ok(await w.toolbox.call("delete_group", { group: "Clients" }));
  assert.equal(w.registry().groups.length, 0);

  assert.deepEqual(ok(await w.toolbox.call("remove_project", { project: "extra" })), { removed: "extra", path: w.extra });
  assert.ok(!w.registry().projects.some(p => p.name === "extra"));
  assert.equal(w.registry().removed.length, 1);
  assert.deepEqual(ok(await w.toolbox.call("show_project", { project: "Demo" })), { shown: "Demo" });
  assert.deepEqual(w.calls.at(-1), ["showSpace", w.deps.host.sessions.norm(w.demo)]);
  ok(await w.toolbox.call("set_project_order", { order: "custom" }));
  assert.equal(w.registry().order, "custom");
});

test("sessions: listed with their status, started, typed into, read", async () => {
  const w = world();
  assert.ok(items(await w.toolbox.call("list_sessions", {})).some(s => s.computer === "Studio"), "every connected computer's");
  const all = items(await w.toolbox.call("list_sessions", { computer: "this computer" }));
  assert.deepEqual(all.map(s => [s.sessionId, s.status, s.project, s.inAgentDeckTab]), [
    ["sess-working-1111", "working", "Demo", true], ["sess-waiting-2222", "waiting", "Shop Front", true], ["sess-stopped-3333", "stopped", "Demo", false]]);
  assert.equal(all[1].waitingFor, "permission to run: npm run build");
  assert.equal(all[1].unheard, true);
  assert.deepEqual(items(await w.toolbox.call("list_sessions", { status: "running", project: "demo" })).map(s => s.sessionId), ["sess-working-1111"]);
  assert.deepEqual(items(await w.toolbox.call("list_sessions", { computer: "Studio" })).map(s => [s.sessionId, s.computer, s.status]), [["sess-remote-4444", "Studio", "idle"]]);
  assert.equal(items(await w.toolbox.call("list_sessions", { limit: 50 })).length, 4);

  // Started in an AgentDeck terminal whatever the setting, and the terminal's session comes back as the handle.
  const started = ok(await w.toolbox.call("start_session", { project: "Demo", prompt: " count the open tickets " }));
  assert.deepEqual([started.started, started.project, started.terminal, started.sessionId], [true, "Demo", "term-new-ffff", "sess-new-5555"]);
  assert.deepEqual(w.calls.find(c => c[0] === "launchNewWithPrompt"), ["launchNewWithPrompt", "Claude", w.demo, "count the open tickets", true]);
  const there = ok(await w.toolbox.call("start_session", { project: "billing", prompt: "export the invoices", computer: "Studio", agent: "Codex" }));
  assert.equal(there.terminal, "term-remote-hhhh");
  assert.deepEqual(w.calls.find(c => c[0] === "remoteLaunch"), ["remoteLaunch", w.NODE, { cwd: "/srv/billing", kind: "prompt", agent: "Codex", prompt: "export the invoices" }]);
  assert.match((await w.toolbox.call("start_session", { project: "Demo", prompt: "x", agent: "Other" })).error, /agent must be one of/);

  // "Open a new session" with nothing to do: an empty session in an AgentDeck terminal - no prompt is typed into it.
  const before = w.calls.filter(c => c[0] === "launchNewWithPrompt").length;
  const empty = ok(await w.toolbox.call("start_session", { project: "Demo" }));
  assert.deepEqual([empty.started, empty.withPrompt, empty.terminal], [true, false, "term-empty-iiii"]);
  assert.deepEqual(w.calls.find(c => c[0] === "launchNew"), ["launchNew", "Claude", w.demo, "tab", true]);
  assert.equal(w.calls.filter(c => c[0] === "launchNewWithPrompt").length, before, "no prompt goes in");
  ok(await w.toolbox.call("start_session", { project: "billing", computer: "Studio" }));
  assert.deepEqual(w.calls.filter(c => c[0] === "remoteLaunch").pop(), ["remoteLaunch", w.NODE, { cwd: "/srv/billing", kind: "new", agent: "Claude" }]);
  assert.match(w.toolbox.list({ all: true }).find(x => x.name === "start_session").description, /WITHOUT a prompt/);

  // It answers once the terminal is open, not after the agent registered: a terminal that never shows a session id
  // does not hold the call (it used to wait up to 15 s).
  const quick = Date.now();
  const unregistered = ok(await w.toolbox.call("start_session", { project: "billing", prompt: "later", computer: "Studio" }));
  assert.equal(unregistered.sessionId, null);
  assert.ok(Date.now() - quick < 1000, `answered in ${Date.now() - quick} ms`);

  // By its id, the first characters of it, or its title.
  const sent = ok(await w.toolbox.call("send_to_session", { session: "sess-working", text: "also check the tests" }));
  assert.deepEqual(sent, { sent: true, sessionId: "sess-working-1111", queued: true });
  assert.deepEqual(w.calls.find(c => c[0] === "input.send"), ["input.send", { node: "", agent: "Claude", id: "sess-working-1111", term: "term-1111-aaaa" }, "also check the tests"]);
  assert.match((await w.toolbox.call("send_to_session", { session: "Old refactoring", text: "hello" })).error, /is stopped/);
  assert.match((await w.toolbox.call("send_to_session", { session: "no such", text: "hello" })).error, /No session matches/);

  const read = ok(await w.toolbox.call("read_session", { session: "login form", max: 500 }));
  assert.deepEqual([read.sessionId, read.status, read.answer.text], ["sess-working-1111", "working", "Done: the form validates now."]);
  // The answer is there once, marked as outside text - not three times under three names.
  assert.deepEqual([read.untrusted, read.source], [true, "session"]);
  assert.deepEqual(Object.keys(read.answer).filter(k => read.answer[k] !== undefined).sort(), ["at", "parts", "text"]);
  assert.equal(JSON.stringify(read).split("Done: the form validates now.").length - 1, 1);
  assert.deepEqual(w.calls.find(c => c[0] === "answers.last").slice(1), [{ node: "", agent: "Claude", id: "sess-working-1111", term: "term-1111-aaaa" }, { max: 500 }]);
  const waited = ok(await w.toolbox.call("wait_for_session", { session: "sess-waiting-2222" }));
  assert.deepEqual([waited.status, waited.waitingFor], ["waiting", "permission to run: npm run build"]);

  ok(await w.toolbox.call("interrupt_session", { session: "sess-working-1111" }));
  assert.equal(w.calls.at(-1)[0], "input.interrupt");
  // An answer was just read: nothing asks because of it (there is no taint any more).
  ok(await w.toolbox.call("rename_session", { session: "sess-working-1111", name: "Login" }));
  assert.deepEqual(w.calls.at(-1), ["renameTab", "tab-a", "Login"]);
  // In no tab of its own: a Claude session of this computer is named all the same, any other is not.
  ok(await w.toolbox.call("rename_session", { session: "sess-waiting-2222", name: " Prices " }));
  assert.deepEqual(w.calls.at(-1), ["nameClaudeSession", "sess-waiting-2222", "Prices"]);
  assert.match((await w.toolbox.call("rename_session", { session: "sess-waiting-2222", name: "Unheard" })).error, /Nothing was said/);
  assert.match((await w.toolbox.call("rename_session", { session: "sess-stopped-3333", name: "Prices" })).error, /tab of its own/);
  ok(await w.toolbox.call("show_session", { session: "sess-waiting-2222" }));
  assert.deepEqual(w.calls.at(-1), ["openTerm", "term-2222-bbbb", "tab", ""]);
  ok(await w.toolbox.call("resume_session", { session: "sess-stopped-3333" }));
  assert.deepEqual(w.calls.at(-1), ["launchAgent", "Codex", "sess-stopped-3333", w.demo, true, "tab"]);
});

test("sessions: a resumed Claude session is told ready once it can be typed into", async () => {
  const w = world();
  w.setLive([]);
  w.deps.app.sessions.resume = async (agent, id) => {
    setTimeout(() => w.setLive([{ agent, id, cwd: w.demo, status: "idle", term: "" }]), 5); // registered, its terminal not linked yet
    setTimeout(() => w.setLive([{ agent, id, cwd: w.demo, status: "idle", term: "term-1111-aaaa" }]), 20);
  };
  assert.equal(ok(await w.toolbox.call("resume_session", { session: "sess-working-1111" })).ready, true);
  ok(await w.toolbox.call("send_to_session", { session: "sess-working-1111", text: "go on" }));
  assert.equal(w.calls.at(-1)[1].term, "term-1111-aaaa");

  // One that does not come up in time (it asks something first, say): said so, with what not to do.
  w.setLive([]);
  w.deps.app.sessions.resume = async () => {};
  const slow = ok(await w.toolbox.call("resume_session", { session: "sess-working-1111" }));
  assert.equal(slow.ready, false);
  assert.match(slow.note, /do not start a new session/);
});

test("sessions: an answer that came before the wait began is given at once", async () => {
  const w = world();
  w.deps.timing.settleMs = 5000;
  const { watcher, ...rest } = w.deps;
  const toolbox = createToolbox(rest);
  const idle = statusAt => w.setLive([{ agent: "Claude", id: "sess-working-1111", cwd: w.demo, status: "idle", statusAt, term: "term-1111-aaaa" }]);
  w.deps.input.send = async () => ({ queued: false });
  const wait = async () => { const from = Date.now(); const r = ok(await toolbox.call("wait_for_session", { session: "sess-working-1111" })); return [r.status, Date.now() - from < 1000]; };
  idle(10);
  ok(await toolbox.call("send_to_session", { session: "sess-working-1111", text: "hi" }));
  idle(20); // worked and finished before anyone looked
  assert.deepEqual(await wait(), ["idle", true]);

  // Sent, but not taken up yet: that idle is the one from before, and is not the answer.
  ok(await toolbox.call("send_to_session", { session: "sess-working-1111", text: "again" }));
  setTimeout(() => idle(30), 1200);
  assert.deepEqual(await wait(), ["idle", false]);
});

test("sessions: without input.js and answers.js this computer falls back to the command centre's tools", async () => {
  const w = world();
  const { input, answers, watcher, ...rest } = w.deps;
  const toolbox = createToolbox(rest);
  w.setLive([{ agent: "Claude", id: "sess-working-1111", cwd: w.demo, status: "idle", statusAt: 1, term: "term-1111-aaaa" }]);
  ok(await toolbox.call("send_to_session", { session: "sess-working-1111", text: "one\ntwo" }));
  assert.deepEqual(w.calls.find(c => c[0] === "typeLine"), ["typeLine", "term-1111-aaaa", "one two"]);
  const read = ok(await toolbox.call("read_session", { session: "sess-working-1111" }));
  assert.equal(read.answer.messages.at(-1).text, "Done: the form validates now.");
  assert.deepEqual(ok(await toolbox.call("show_session", { session: "sess-stopped-3333" })), { shown: true });
  assert.deepEqual(w.calls.at(-1), ["focusSession", "Codex", "sess-stopped-3333"]);
});

test("sessions: stopping runs at once; deleting asks first, in the app's words about the real target", async () => {
  const w = world();
  // Stop: at once, on the session that was named.
  assert.deepEqual(ok(await w.toolbox.call("stop_session", { session: "sess-working" })), { stopped: true, sessionId: "sess-working-1111" });
  assert.deepEqual(w.calls.at(-1), ["stopTerm", "term-1111-aaaa"]);

  // A target that does not fit is refused before anything is asked.
  assert.match((await w.toolbox.call("stop_session", { session: "sess-stopped-3333" })).error, /not running/);
  assert.match((await w.toolbox.call("delete_session", { session: "sess-working-1111" })).error, /Stop it first/);
  let r = await w.toolbox.call("delete_session", { session: "Old refactoring" });
  assert.equal(r.needs_confirmation.text, `liveMode.confirm.deleteSession {"title":"Old refactoring","project":"Demo"}`);
  w.pass(10);
  ok(await yes(w, r));
  assert.deepEqual(w.calls.at(-1), ["deleteSession", "Codex", "sess-stopped-3333"]);

  // A session that waits on a permission prompt: the user's answer is relayed at once, by text or by option.
  ok(await w.toolbox.call("send_to_session", { session: "sess-waiting-2222", text: "yes" }));
  assert.equal(w.calls.at(-1)[0], "input.send");
  ok(await w.toolbox.call("choose_option", { session: "sess-waiting-2222", option: "1" }));
  assert.deepEqual(w.calls.at(-1).slice(0, 3), ["input.choose", { node: "", agent: "Claude", id: "sess-waiting-2222", term: "term-2222-bbbb" }, "1"]);
  w.setAsk({ kind: "question", tool: "AskUserQuestion" });
  ok(await w.toolbox.call("choose_option", { session: "sess-waiting-2222", option: "Blue" }));
  assert.equal(w.toolbox.meta("stop_session").risk, "act");
  assert.equal(w.toolbox.meta("delete_session").risk, "confirm");
  assert.equal(w.toolbox.meta("start_session").risk, "act");
  assert.equal(w.toolbox.meta("list_sessions").risk, "read");
});

test("terminals: listed, opened, typed into, hidden, stopped - all at once", async () => {
  const w = world();
  const list = items(await w.toolbox.call("list_terminals", {}));
  assert.deepEqual(list.map(x => [x.id, x.kind, x.project, x.computer, x.shown]), [
    ["term-1111-aaaa", "agent", "Demo", null, true], ["term-2222-bbbb", "agent", "Shop Front", null, true],
    ["term-3333-cccc", "shell", "Demo", null, false], ["term-9999-dddd", "shell", "Billing", "Studio", true]]);
  assert.deepEqual(list[1].openOn, ["Phone"]);
  assert.deepEqual(items(await w.toolbox.call("list_terminals", { computer: "Studio" })).map(x => x.id), ["term-9999-dddd"]);

  assert.deepEqual(ok(await w.toolbox.call("open_terminal", { project: "Demo" })), { opened: true, terminal: "term-shell-gggg", project: "Demo", computer: null });
  assert.deepEqual(w.calls.at(-1), ["launchTerminal", w.demo, null, {}, true, "tab"]);
  assert.match((await w.toolbox.call("open_terminal", {})).error, /project is required/);

  // Into a shell: typed at once, Enter included - the command runs as the user asked.
  ok(await w.toolbox.call("type_in_terminal", { terminal: "PowerShell", text: "npm te" }));
  assert.deepEqual(w.calls.at(-1), ["typeInto", "term-3333-cccc", "npm te"]);
  ok(await w.toolbox.call("type_in_terminal", { terminal: "PowerShell", text: "npm test", keys: ["enter"] }));
  assert.deepEqual(w.calls.slice(-2), [["typeInto", "term-3333-cccc", "npm test"], ["typeInto", "term-3333-cccc", "\r"]]);
  assert.match((await w.toolbox.call("type_in_terminal", { terminal: "PowerShell", keys: ["f13"] })).error, /keys\[0\] must be one of/);
  assert.match((await w.toolbox.call("type_in_terminal", { terminal: "PowerShell" })).error, /Nothing to type/);
  // The agent in that terminal waits for an approval: Enter there gives it, at once.
  ok(await w.toolbox.call("type_in_terminal", { terminal: "term-2222", keys: ["enter"] }));
  assert.deepEqual(w.calls.at(-1), ["typeInto", "term-2222-bbbb", "\r"]);
  ok(await w.toolbox.call("interrupt_terminal", { terminal: "term-3333-cccc" }));
  assert.deepEqual(w.calls.at(-1), ["typeInto", "term-3333-cccc", "\x03"]);
  ok(await w.toolbox.call("hide_terminal", { terminal: "term-3333-cccc" }));
  assert.deepEqual(w.calls.at(-1), ["hideTerm", "term-3333-cccc"]);

  assert.deepEqual(ok(await w.toolbox.call("close_terminal", { terminal: "Update the prices" })), { closed: true, terminal: "term-2222-bbbb" });
  assert.deepEqual(w.calls.at(-1), ["stopTerm", "term-2222-bbbb"]);
  assert.match((await w.toolbox.call("close_terminal", { terminal: "nothing" })).error, /No terminal matches/);
});

test("the stage: show and dismiss pass on what fits the catalogue", async () => {
  const w = world();
  assert.deepEqual(ok(await w.toolbox.call("show", { view: "answer_card", props: { sessionKey: "|Claude:sess-working-1111" } })), { shown: true, id: "v1", view: "answer_card" });
  assert.deepEqual(w.calls.at(-1), ["stage.show", { view: "answer_card", props: { sessionKey: "|Claude:sess-working-1111" }, mode: "replace" }]);
  assert.match((await w.toolbox.call("show", { view: "web_page", props: {} })).error, /view must be one of/);
  assert.match((await w.toolbox.call("show", { view: "notice", props: { text: "hi" } })).error, /needs props\.tone/);
  assert.match((await w.toolbox.call("show", { view: "notice", props: { tone: "info", text: "hi" }, mode: "over" })).error, /mode must be one of/);
  assert.match((await w.toolbox.call("show", { view: "confirm", props: { confirmationId: "c00000000" } })).error, /no such confirmation/);
  const asked = await w.toolbox.call("delete_session", { session: "sess-stopped-3333" });
  ok(await w.toolbox.call("show", { view: "confirm", props: { confirmationId: asked.needs_confirmation.id }, mode: "add" }));
  assert.deepEqual(ok(await w.toolbox.call("dismiss", { id: "v1" })), { dismissed: true, id: "v1" });
  const { stage, ...rest } = w.deps;
  assert.deepEqual(await createToolbox(rest).call("dismiss", { id: "v1" }), { ok: false, error: "The stage is not available." });
  // open_tools names an area's tools with what each does to the user's things (scripts/test-live-mode-exposure.js
  // has the rest: what the session is given, and when).
  assert.ok(w.toolbox.exposure.areas().some(a => a.area === "sessions" && a.tools > 5));
  assert.ok(ok(await w.toolbox.call("open_tools", { area: "terminals" })).tools.some(x => x.name === "close_terminal" && x.risk === "act"));
  assert.match((await w.toolbox.call("open_tools", { area: "nowhere" })).error, /No area nowhere. Areas: /);
  assert.equal(w.toolbox.has("list_tools_by_area"), false);
});

// ---------- the command centre ----------
const CENTRE_TOOLS = ["list_projects", "list_sessions", "start_session", "send_to_session", "wait_for_session", "read_session", "show_project", "show_session"];
test("resolveProject is the command centre's, and takes another computer's projects when told to", () => {
  const data = { registry: { projects: [{ name: "Demo", path: "/w/demo" }, { name: "Demo two", path: "/w/second" }, { node: "n1", name: "Demo", path: "C:\\Work\\Demo" }, { name: "Own", path: "/own" }] } };
  const opts = { norm: s => s, isOwn: p => p === "/own" };
  assert.equal(resolveProject(data, "demo", opts).path, "/w/demo");
  assert.equal(resolveProject(data, "/w/second", opts).name, "Demo two");
  assert.equal(resolveProject(data, "seco", opts).name, "Demo two");
  assert.throws(() => resolveProject(data, "dem", opts), /Several projects match "dem": Demo \(\/w\/demo\), Demo two \(\/w\/second\)\. Pass the path\./);
  assert.throws(() => resolveProject(data, "own", opts), /No project matches "own"/);
  assert.throws(() => resolveProject(data, "", opts), /project is required/);
  assert.equal(resolveProject(data, "c:/work/demo", { ...opts, node: "n1" }).node, "n1");
  assert.throws(() => resolveProject(data, "second", { ...opts, node: "n1" }), /No project matches/);
  assert.deepEqual(createCentreTools({ norm: s => s, sendText: {} }).tools.map(x => x.name), CENTRE_TOOLS);
});

test("the MCP server still serves the same eight tools", async () => {
  const userData = fs.mkdtempSync(path.join(tmp, "centre-"));
  const shown = [];
  const centre = createOrchestrator({
    userData, version: "0.0.0", norm: s => String(s).replace(/\\/g, "/"), t: s => s, terminals: { getTabs: () => [] }, workspace: { addTab() {} },
    liveSessions: async () => [], findTranscript: () => "", preview: async () => ({ messages: [] }),
    data: async () => ({ registry: { projects: [{ name: "Demo", path: "/w/demo" }] }, sessions: [{ agent: "Claude", id: "s1", cwd: "/w/demo", title: "One", prompt: "p", updatedAt: 1000 }] }),
    showSpace: key => shown.push(key), focusSession: async () => ({ ok: true })
  });
  await centre.start();
  try {
    const mcp = JSON.parse(fs.readFileSync(path.join(userData, "orchestrator", "mcp.json"), "utf8")).mcpServers.agentdeck;
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
      const req = http.request(mcp.url, { method: "POST", headers: { ...mcp.headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, res => {
        const chunks = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
      });
      req.on("error", reject);
      req.end(body);
    });
    const listed = (await rpc("tools/list")).result.tools;
    assert.deepEqual(listed.map(x => x.name), CENTRE_TOOLS);
    for (const x of listed) assert.deepEqual(Object.keys(x), ["name", "description", "inputSchema"]);
    assert.deepEqual(listed.find(x => x.name === "start_session").inputSchema, { type: "object", properties: {
      project: { type: "string", description: "A project name or path from list_projects" }, prompt: { type: "string", description: "What the session should do, in the user's language" },
      agent: { type: "string", enum: ["Claude", "Codex", "OpenCode"], description: "Claude unless the user names another" } }, required: ["project", "prompt"], additionalProperties: false });
    // And they run as before: the answer is the tool's result as indented JSON text; an error is isError with its words.
    const projects = await rpc("tools/call", { name: "list_projects", arguments: {} });
    assert.equal(projects.result.content[0].text, JSON.stringify([{ name: "Demo", path: "/w/demo", sessions: 1, lastActivity: new Date(1000).toISOString(), running: 0 }], null, 1));
    const sessions = JSON.parse((await rpc("tools/call", { name: "list_sessions", arguments: { project: "demo" } })).result.content[0].text);
    assert.deepEqual(sessions.map(s => [s.sessionId, s.project, s.status, s.inAgentDeckTab]), [["s1", "Demo", "stopped", false]]);
    assert.deepEqual(JSON.parse((await rpc("tools/call", { name: "show_project", arguments: { project: "Demo" } })).result.content[0].text), { shown: "Demo" });
    assert.deepEqual(shown, ["/w/demo"]);
    const failed = await rpc("tools/call", { name: "show_project", arguments: { project: "nothing" } });
    assert.equal(failed.result.isError, true);
    assert.match(failed.result.content[0].text, /^No project matches "nothing"\. Use list_projects/);
    assert.equal((await rpc("tools/call", { name: "stop_session", arguments: {} })).error.code, -32602, "Live Mode's tools are not served over MCP");
  } finally {
    centre.stop();
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${name}\n${e?.stack || e}`);
    }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  console.log(failed ? `${failed} of ${cases.length} failed` : `all ${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
