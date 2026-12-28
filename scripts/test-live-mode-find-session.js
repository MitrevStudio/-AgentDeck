// A session is found by what the user calls it - its project, its folder, its title, on whichever computer it is
// (src/live-mode/spoken.js, tools/index.js find.session / find.project, tools/sessions.js, tools/projects.js).
// Reading takes the newest of several; whatever types or stops takes one that is certain, or asks. No agent is started.
const assert = require("node:assert/strict");
const path = require("node:path");
const { createToolbox } = require("../src/live-mode/tools");
const { fold, nameLevel, isNear, EXACT, PART } = require("../src/live-mode/spoken");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const LAPTOP = "a".repeat(64), OFFICE = "b".repeat(64);

function world({ hang = false, here = [], there = [], live = [], liveThere = [] } = {}) {
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const session = (id, cwd, title, updatedAt, more = {}) => ({ agent: "Claude", id, cwd, title, prompt: "", updatedAt, ...more });
  const sessions = [
    // A folder that is in no list of projects.
    session("klm-old-0001", "/work/KLM", "Import the clients", 100), session("klm-new-0002", "/work/KLM/web", "Fix the invoices", 900),
    session("tips-0003", "/work/garden-tips-v2", "Landing page", 500), session("note-0004", "/work/notes", "Compare with shop front", 950), ...here];
  const remote = [session("cam-0005", "C:\\code\\camera-hub", "Night mode", 300), ...there];
  const running = [{ agent: "Claude", id: "tips-0003", cwd: "/work/garden-tips-v2", status: "idle", statusAt: 1, term: "term-tips" }, ...live];
  const registry = { groups: [], projects: [{ name: "Garden", path: "/work/garden-tips-v2" }, { name: "Notes", path: "/work/notes" },
    { node: LAPTOP, name: "Camera hub", path: "C:\\code\\camera-hub" }, { node: OFFICE, name: "Payroll", path: "/srv/payroll" }] };
  const sent = [], read = [];
  const host = { liveSessions: async () => running, sessions: { norm, data: async () => ({ registry, sessions, agents: ["Claude"] }) }, sendText: {} };
  const links = {
    self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [{ id: LAPTOP, name: "Laptop", kind: "host" }, { id: OFFICE, name: "Office", kind: "host" }],
    online: id => id === LAPTOP, call: async (_n, method) => (hang ? new Promise(() => {}) : method === "sessions.list" ? { sessions: remote } : liveThere)
  };
  const app = { terminals: { view: () => ({ tabs: {}, terminals: [] }), stop: async id => { sent.push(["stop", id]); } }, projects: {}, sessions: {} };
  const input = { send: async (ref, text) => { sent.push([ref.id, ref.node, text]); return { ok: true, status: "delivered" }; } };
  const answers = { last: async ref => { read.push(ref.id); return { markdown: "Done." }; } };
  const toolbox = createToolbox({ host, links, app, input, answers, t: k => k, now: Date.now }, {});
  const list = async args => { const r = await toolbox.call("list_sessions", args); assert.equal(r.ok, true, r.error); return r.result; };
  return { sent, read, list, ids: async args => (await list(args)).items.map(s => s.sessionId), call: (name, args) => toolbox.call(name, args),
    readOf: async (said, more = {}) => { const r = await toolbox.call("read_session", { session: said, ...more }); assert.equal(r.ok, true, r.error); return r.result; } };
}

test("a name as it sounds is the name as it is written", () => {
  assert.equal(fold("Garden-Tips v2"), "gardentipsv2");
  assert.equal(nameLevel("клм", ["KLM"]), EXACT);
  assert.equal(nameLevel("проекта K.L.M.", ["klm"]), EXACT);
  assert.equal(nameLevel("project", ["project"]), EXACT, "a project may be called that");
  assert.equal(nameLevel("garden tips", ["garden-tips-v2"]), PART);
  assert.equal(nameLevel("e", ["demo"]), 0);
  assert.equal(nameLevel("…", ["demo"]), 0);
  assert.equal(isNear("camra hub", ["camera-hub"]), true);
  assert.equal(isNear("klt", ["klm"]), false, "a short name is not guessed");
});

test("what happened with a project: its folder is enough, in the list of projects or not, and the newest is read", async () => {
  const w = world();
  for (const said of ["klm", "KLM", "клм", "проект klm", "/work/klm"]) {
    const r = await w.readOf(said);
    assert.deepEqual([r.sessionId, r.otherSessionsThere, r.computer], ["klm-new-0002", 1, null], said);
  }
  assert.deepEqual((await w.ids({ project: "klm" })).sort(), ["klm-new-0002", "klm-old-0001"]);
  assert.equal((await w.readOf("garden tips")).sessionId, "tips-0003");
});

test("another computer is looked through without being named, and only it when it is named", async () => {
  const w = world();
  const r = await w.readOf("camera hub");
  assert.deepEqual([r.sessionId, r.computer, r.project], ["cam-0005", "Laptop", "Camera hub"]);
  assert.equal((await w.readOf("camra hub")).sessionId, "cam-0005", "a slip of the ear, for reading");
  for (const computer of ["laptop", "Лаптоп"]) assert.deepEqual(await w.ids({ computer }), ["cam-0005"], computer);
  assert.ok((await w.ids({})).includes("cam-0005"));
  assert.equal((await w.call("read_session", { session: "klm", computer: "Laptop" })).ok, false);
});

test("the same folder on two computers: reading takes the newest and says where, writing asks", async () => {
  const there = [{ agent: "Claude", id: "klm-lap-0009", cwd: "D:\\KLM", title: "Reports", prompt: "", updatedAt: 2000 }];
  const w = world({ there });
  const r = await w.readOf("klm");
  assert.deepEqual([r.sessionId, r.computer, r.otherSessionsThere], ["klm-lap-0009", "Laptop", 2]);
  const no = await w.call("send_to_session", { session: "klm", text: "go on" });
  assert.match(no.error, /^Several sessions match "klm".*Laptop.*this computer|^Several sessions match "klm".*this computer.*Laptop/);
  assert.deepEqual(w.sent, []);
  // Only one of them runs: that one is meant.
  const x = world({ there, liveThere: [{ agent: "Claude", id: "klm-lap-0009", cwd: "D:\\KLM", status: "idle", statusAt: 1, term: "term-lap" }] });
  assert.equal((await x.call("send_to_session", { session: "klm", text: "go on" })).ok, true);
  assert.deepEqual(x.sent, [["klm-lap-0009", LAPTOP, "go on"]]);
});

test("a project's name goes before a title that happens to hold it; a title still finds its session", async () => {
  const here = [{ agent: "Claude", id: "shop-0010", cwd: "/work/shop-front", title: "Prices", prompt: "", updatedAt: 10 }];
  const w = world({ here });
  assert.equal((await w.readOf("shop front")).sessionId, "shop-0010");
  assert.equal((await w.readOf("landing")).sessionId, "tips-0003");
  assert.equal((await w.readOf("note-0004")).sessionId, "note-0004");
});

test("a guess is good for reading only: nothing is typed or stopped on it", async () => {
  const w = world({ liveThere: [{ agent: "Claude", id: "cam-0005", cwd: "C:\\code\\camera-hub", status: "idle", statusAt: 1, term: "term-cam" }] });
  for (const [tool, args] of [["send_to_session", { text: "go on" }], ["stop_session", {}]]) {
    const r = await w.call(tool, { session: "camra hub", ...args });
    assert.match(r.error, /No session matches "camra hub"\. The closest: Night mode/, tool);
  }
  assert.deepEqual(w.sent, []);
});

test("nothing fits: the answer names what there is and which computer is not connected", async () => {
  const w = world();
  for (const r of [await w.call("read_session", { session: "zzz" }), await w.call("list_sessions", { project: "zzz" })]) {
    assert.match(r.error, /most recent first: Notes \(this computer\), web \(this computer\), Garden \(this computer\), Camera hub \(Laptop\), KLM \(this computer\)/);
    assert.match(r.error, /Not connected now: Office/);
  }
  assert.match((await w.call("read_session", { session: "payroll" })).error, /A project of that name is on Office, not connected now/);
  assert.match((await w.call("list_sessions", { project: "payroll", status: "running" })).error, /on Office, not connected now/);
});

test("projects are found the same way, and one of another computer is pointed to", async () => {
  const w = world();
  const r = await w.call("list_projects", { name: "camera" });
  assert.deepEqual(r.result.items.map(p => [p.name, p.computer]), [["Camera hub", "Laptop"]]);
  assert.match((await w.call("start_session", { project: "camera hub" })).error, /there is one on: Laptop\. Call again with that computer/);
});

test("a computer that hangs keeps nobody waiting for long, and is named", async () => {
  const w = world({ hang: true }), from = Date.now();
  const r = await w.list({ project: "klm" });
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.noAnswerFrom, ["Laptop"]);
  assert.ok(Date.now() - from < 6000);
});

test("thousands of sessions are looked through at once", async () => {
  const here = Array.from({ length: 5000 }, (_, i) => ({ agent: "Claude", id: `many-${i}`, cwd: `/work/app-number-${i % 60}/src`, title: `Task ${i} of the long list`, prompt: "please do this ".repeat(20), updatedAt: i }));
  const w = world({ here }), from = Date.now();
  await w.readOf("camra hub");
  const ms = Date.now() - from;
  console.log(`     ${ms} ms over 5000 sessions`);
  assert.ok(ms < 2000);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n${e.stack}`); }
  }
  process.exit(failed ? 1 : 0);
})();
