// A message by voice into a session that is open already goes into that session (src/live-mode/input.js,
// tools/sessions.js, host/typed.js, host/terminals.js, keep-warm.js):
//   * AgentDeck started again (an update): what the lines of the running terminals hold is still known, so an empty
//     one takes the message and one with the user's text does not. On Windows with a real DockPty (a plain cmd runs
//     in it, no agent);
//   * an Enter of the user's settles the draft of every agent's session, not only of Claude Code's;
//   * a line that is seen to be empty (shared/prompt-line.js) takes the message without a question, a text AgentDeck
//     left there itself goes by itself, and one of the user's is named and handed back when it is thrown away;
//   * a refusal says how to go on, the user's word empties the line, and no new session is started in its place unless
//     the user asks for one.
// Nothing here starts an agent. Only processes this test started are stopped, on a failure too.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInput } = require("../src/live-mode/input");
const { createToolbox } = require("../src/live-mode/tools");
const { createSendText } = require("../src/host/send-text");
const { createTyped } = require("../src/host/typed");
const { createKeepWarm } = require("../src/keep-warm");
const { readPromptLine } = require("../src/shared/prompt-line");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-existing-session-"));
const waitFor = async (test, what, ms = 15000) => {
  for (let t = 0; t < ms; t += 50) { if (await test()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error(`timed out: ${what}`);
};
const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test("only a change of the draft is told, not every key", () => {
  const x = {}, told = [];
  const typed = createTyped(() => x, y => told.push(y.draft));
  for (const c of "hello") typed.note("t", c);
  assert.deepEqual(told, [true]);
  typed.note("t", "\r");
  assert.deepEqual(told, [true], "an Enter alone ends no draft");
  typed.settleEnter("t", typed.getEnterAt("t"), true);
  typed.setDraft("t");
  typed.setDraft("t");
  typed.note("t", "\x15");
  assert.deepEqual(told, [true, false, true, false]);
});

const windows = process.platform === "win32";
test(`a restart of AgentDeck keeps what is known of a line${windows ? "" : " (skipped: Windows only)"}`, async () => {
  if (!windows) return;
  const { createTerminals } = require("../src/host/terminals");
  const make = () => createTerminals({ userDataDir: tmp, onData() {}, onExit() {}, onChange() {} });
  let terminals = make();
  const entryOf = id => { try { return JSON.parse(fs.readFileSync(path.join(tmp, "terminals", `${id}.json`), "utf8")); } catch { return {}; } };
  try {
    const open = sessionId => terminals.open({ cwd: tmp, commandLine: "cmd.exe /q /k rem", title: sessionId, agent: "Claude", sessionId, agentOnly: true });
    const [empty, half, old] = [await open("s-empty"), await open("s-half"), await open("s-old")];
    terminals.input(half, "half a thought");
    // Typed and thrown away again: empty too.
    terminals.input(empty, "never mind");
    terminals.input(empty, "\x03");
    await waitFor(() => entryOf(half).draft === true && entryOf(empty).draft === false && entryOf(old).draft === false, "the entries say it");
    terminals.detachAll();
    // An entry as an earlier version wrote it does not say.
    const file = path.join(tmp, "terminals", `${old}.json`), entry = entryOf(old);
    delete entry.draft;
    fs.writeFileSync(file, JSON.stringify(entry));

    terminals = make();
    await waitFor(async () => (await terminals.restore(), terminals.getTabs().length === 3), "all three attached again");
    assert.deepEqual([empty, half, old].map(id => terminals.hasDraft(id)), [false, true, true]);

    const live = ["s-empty", "s-half", "s-old"].map((id, i) => ({ agent: "Claude", id, status: "idle", statusAt: 1, subagents: [], term: [empty, half, old][i] }));
    const host = { liveSessions: async () => live, terminals };
    host.sendText = createSendText({ terminals, liveSessions: host.liveSessions });
    const input = createInput({ host, terminals });
    assert.equal((await input.send("|Claude:s-empty", "rem go on")).status, "delivered", "an idle session with an empty line takes the message after a restart");
    assert.equal((await input.send("|Claude:s-half", "rem go on")).reason, "draft", "the user's own text is still kept safe");
    assert.equal((await input.send("|Claude:s-old", "rem go on")).reason, "draft", "not known: not typed onto");
    input.dispose();
  } finally { terminals.stopAll(); }
});

test("an Enter of the user's settles the draft of every agent's session", async () => {
  for (const agent of ["Claude", "Codex", "OpenCode"]) {
    const x = {}, now = Date.now();
    const { note, ...typed } = createTyped(() => x);
    const l = { agent, id: "s1", status: "idle", statusAt: now - 60000, subagents: [] };
    const keep = createKeepWarm({
      terminals: { getTabs: () => [{ id: "t1", agent, sessionId: "s1", exited: false }], type() {}, setNote() {}, ...typed },
      liveSessions: async () => [l], getContext: () => null, t: k => k
    });
    note("t1", "run the tests");
    await keep.poll();
    note("t1", "\r");
    Object.assign(l, { status: "busy", statusAt: Date.now() + 5 });
    await keep.poll();
    assert.equal(typed.hasDraft("t1"), false, agent);
  }
});

// The incident: an idle session open in a terminal, whose line counts as holding something.
function world({ readLine = null, live: patch = {}, tab = {}, locked = () => true, stopped = false } = {}) {
  const shop = path.join(tmp, "shop"), other = path.join(tmp, "other");
  for (const d of [shop, other]) fs.mkdirSync(d, { recursive: true });
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const x = { draft: true }, typed = [], started = [];
  const { note, ...marks } = createTyped(() => x);
  const tabs = [{ id: "term-1111-aaaa", node: "", cwd: shop, title: "Product pages", agent: "Claude", sessionId: "s-existing-1", agentOnly: true, exited: false, paned: true, viewers: [], ...tab }];
  const terminals = { getTabs: () => tabs, type: (id, d) => typed.push(d), input: (id, d) => { note(id, d); typed.push(d); }, close() {}, ...marks };
  const live = [{ agent: "Claude", id: "s-existing-1", cwd: shop, status: "idle", statusAt: 1, subagents: [], term: "term-1111-aaaa", ...patch }];
  if (stopped) { live.length = 0; tabs.length = 0; }
  const registry = { projects: [{ name: "Shop", path: shop }, { name: "Other", path: other }], groups: [], removed: [], order: "activity" };
  const host = {
    terminals, liveSessions: async () => live,
    sessions: { norm, data: async () => ({ registry, agents: ["Claude"], sessions: [{ agent: "Claude", id: "s-existing-1", cwd: shop, title: "Product pages", prompt: "make the pages", updatedAt: 3 }] }) }
  };
  host.sendText = createSendText({ terminals, liveSessions: host.liveSessions });
  const links = { self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [], online: () => false, call: async () => null };
  const app = {
    terminals: { list: () => tabs, view: () => ({ tabs: {}, terminals: tabs }) }, projects: { list: () => registry.projects },
    sessions: { startOnPrompt: async (...a) => { started.push(a); return "term-new"; }, startEmpty: async (...a) => { started.push(a); return "term-new"; } },
    layout: { view: () => ({ tabs: {}, terminals: tabs }) }
  };
  const input = createInput({ host, terminals, keyDelayMs: 1, readLine });
  const toolbox = createToolbox({ host, links, app, input, t: k => k, now: Date.now, audioOnly: true, locked, timing: { unlockMs: 300 } }, {});
  return { toolbox, typed, started, terminals, live, input, send: (more = {}) => toolbox.call("send_to_session", { session: "Product pages", text: "add the prices", ...more }) };
}

test("a refusal says how to go on; the user's word empties the line, on a locked phone too", async () => {
  const w = world();
  const r = await w.toolbox.call("send_to_session", { session: "Product pages", text: "add the prices" });
  assert.equal(r.ok, false);
  assert.match(r.error, /may be unsent text.*discard_unsent: true.*Do not start a new session/s);
  assert.deepEqual(w.typed, []);
  const again = await w.toolbox.call("send_to_session", { session: "Product pages", text: "add the prices", discard_unsent: true });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.result.sessionId, "s-existing-1");
  assert.deepEqual(w.typed.slice(-3), ["\x15", "add the prices", "\r"]);
  assert.equal(w.terminals.hasDraft("term-1111-aaaa"), false);
  assert.deepEqual(w.started, []);
});

test("no new session in place of the one that did not take the message", async () => {
  const w = world();
  await w.toolbox.call("send_to_session", { session: "Product pages", text: "add the prices" });
  const r = await w.toolbox.call("start_session", { project: "Shop", prompt: "add the prices" });
  assert.equal(r.ok, false);
  assert.match(r.error, /meant for the session/);
  assert.equal((await w.toolbox.call("start_session", { project: "Shop" })).ok, false, "nor an empty one");
  assert.deepEqual(w.started, []);
  assert.equal((await w.toolbox.call("start_session", { project: "Other", prompt: "something else" })).ok, true, "another project is another matter");
  await w.toolbox.call("send_to_session", { session: "Product pages", text: "add the prices" });
  assert.equal((await w.toolbox.call("start_session", { project: "Shop", prompt: "add the prices", user_asked_for_new: true })).ok, true, "the user's own wish");
  assert.equal(w.started.length, 2);
  // Taken after all: a new one may be started as always.
  await w.toolbox.call("send_to_session", { session: "Product pages", text: "x" });
  await w.toolbox.call("send_to_session", { session: "Product pages", text: "x", discard_unsent: true });
  assert.equal((await w.toolbox.call("start_session", { project: "Shop", prompt: "a new matter" })).ok, true);
});

// A screen as xterm hands it over: "~x~" is faint, "[x]" the cursor.
function screen(...lines) {
  return lines.map(l => {
    const cells = [];
    let dim = false;
    for (let i = 0; i < l.length; i++) {
      if (l[i] === "~") dim = !dim;
      else if (l[i] === "[" && l[i + 2] === "]") { cells.push({ ch: l[i + 1], dim: false, inverse: true }); i += 2; }
      else cells.push({ ch: l[i], dim, inverse: false });
    }
    return { cells };
  });
}
const RULE = "─".repeat(40);
test("the prompt line as it is drawn: empty, a suggestion, a text, and what is not known for sure", () => {
  const read = (...l) => readPromptLine(screen(...l));
  assert.deepEqual(read("● Done.", "", RULE, "❯ ", RULE, "  ? for shortcuts", ""), { empty: true });
  assert.deepEqual(read(RULE, "❯\u00a0[ ]", RULE), { empty: true }, "only the cursor");
  assert.deepEqual(read(RULE, '❯ [T]~ry "fix the tests"~', RULE, "  ~hint~"), { empty: true }, "a suggestion is not text");
  assert.deepEqual(read(RULE, "❯ half a thought[ ]", RULE), { text: "half a thought" });
  assert.deepEqual(read(RULE, "❯ [h]alf a thought", RULE), { text: "half a thought" }, "the cursor gone back over a text");
  assert.deepEqual(read(RULE, "❯ x[ ]", RULE), { text: "x" });
  assert.deepEqual(read(RULE, "❯ ", "  second row", RULE), { text: "second row" }, "an empty first row is no empty line");
  for (const [why, ...l] of [
    ["a question", "Do you want to proceed?", "❯ 1. Yes", "  2. No"], ["no line below", RULE, "❯ "], ["no line above", "❯ ", RULE], ["a shell", "$ "], ["nothing", ""],
    ["shell mode", RULE, "! ls", RULE], ["an earlier prompt, far above", RULE, "❯ ", RULE, ...Array(20).fill("output")], ["a table", RULE, "a  b", RULE]
  ]) assert.equal(read(...l), null, why);
});

test("a line that is seen to be empty takes the message at once; one that holds a text names it", async () => {
  let looked = 0;
  let w = world({ readLine: async () => { looked++; return { empty: true }; } });
  assert.equal((await w.send()).ok, true, "no question for a draft that is not there");
  assert.deepEqual(w.typed, ["add the prices", "\r"], "and nothing is pressed to empty it");
  assert.equal(looked, 1);

  // The screen follows the keys: the text goes a moment after Ctrl+U.
  let shows = 3;
  w = world({ readLine: async () => (w.typed.includes("\x15") && !--shows ? { empty: true } : { text: "half a thought" }) });
  const r = await w.send();
  assert.match(r.error, /On the line stands: half a thought\..*discard_unsent/s);
  const again = await w.send({ discard_unsent: true });
  assert.equal(again.result.thrownAway, "half a thought", "what was thrown away is handed back");

  // It would not go: nothing is sent together with what is left.
  w = world({ readLine: async () => ({ text: "the end of a long text" }) });
  assert.match((await w.send({ discard_unsent: true })).error, /the end of a long text/);
  assert.ok(!w.typed.includes("add the prices"));
  assert.equal(w.terminals.hasDraft("term-1111-aaaa"), true);

  // Not to be told, or nobody to ask: as before.
  for (const readLine of [async () => null, async () => { throw new Error("no window"); }, null]) {
    w = world({ readLine });
    assert.match((await w.send()).error, /may be unsent text/);
    assert.deepEqual(w.typed, []);
  }
  // The screen is behind the keys: somebody types now, or typed while it was looked at.
  w = world({ readLine: async () => ({ empty: true }) });
  w.terminals.input("term-1111-aaaa", "h");
  assert.equal((await w.send()).ok, false, "typed a moment ago");
  w = world({ readLine: async () => { w.terminals.input("term-1111-aaaa", "h"); return { empty: true }; } });
  assert.equal((await w.send()).ok, false, "typed meanwhile");
});

test("AgentDeck's own text, left without its Enter, goes without a question - the user's beside it does not", async () => {
  const id = "term-1111-aaaa";
  let w = world();
  w.terminals.setEmpty(id);
  const type = w.terminals.type;
  // The agent is not ready between the text and its Enter.
  w.terminals.type = (t, d) => { type(t, d); if (d === "add the prices") w.live[0].status = "starting"; };
  const r = await w.send();
  assert.match(r.error, /left on its line.*send the message again/s);
  assert.deepEqual([w.terminals.hasDraft(id), w.terminals.hasOwnDraft(id)], [true, true]);
  w.terminals.type = type;
  w.live[0].status = "idle";
  assert.equal((await w.send()).ok, true);
  assert.deepEqual(w.typed.slice(-3), ["\x15", "add the prices", "\r"], "emptied first");

  w.terminals.setDraft(id, { own: true });
  w.terminals.input(id, "and");
  assert.equal(w.terminals.hasOwnDraft(id), false);
  assert.equal((await w.send()).ok, false, "the user typed on: theirs");
});

test("every refusal says how to go on, and none of them leads to a new session", async () => {
  const { REASONS } = require("../src/live-mode/input");
  for (const reason of Object.keys(REASONS)) {
    const w = world();
    w.input.send = async () => ({ ok: false, status: "refused", reason, message: REASONS[reason] });
    const r = await w.send();
    assert.equal(r.ok, false);
    assert.ok(r.error.length > REASONS[reason].length + 20, `${reason}: ${r.error}`);
    assert.equal((await w.toolbox.call("start_session", { project: "Shop", prompt: "add the prices" })).ok, false, reason);
    assert.deepEqual(w.started, [], reason);
  }
  // Stopped, or open outside AgentDeck: found before input.js is asked.
  for (const [w, how] of [[world({ stopped: true }), /stopped.*resume_session/s], [world({ live: { term: "" }, tab: { sessionId: "", agent: "" } }), /move_session_here/]]) {
    assert.match((await w.send()).error, how);
    assert.equal((await w.toolbox.call("start_session", { project: "Shop", prompt: "add the prices" })).ok, false);
    assert.deepEqual(w.started, []);
  }
});

test("an unlock that is still on its way is waited for a moment; a locked phone stays locked", async () => {
  let locked = true;
  const call = w => w.toolbox.call("type_in_terminal", { terminal: "no-such", text: "ls" });
  setTimeout(() => { locked = false; }, 100);
  assert.doesNotMatch((await call(world({ locked: () => locked }))).error, /locked/);
  assert.match((await call(world())).error, /is locked.*unlocked already.*start it again/s);
});

(async () => {
  let failed = 0;
  const alive = setInterval(() => {}, 1000); // input.js's own waits keep no process running
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n${e.stack}`); }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  clearInterval(alive);
  process.exit(failed ? 1 : 0);
})();
