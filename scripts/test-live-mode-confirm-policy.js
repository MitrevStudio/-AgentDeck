// Live Mode's confirmation policy (the user's decision of 2026-12-04): only a few critical actions ask, the voice
// model judges the user's answer as a person would, and the application checks one structural thing - confirm_action
// goes through when the confirmation is live and a turn of the user (finished speech, a typed message, or the Yes of
// that very card) came after it was created. Everything else runs at once.
//   (a) every tool's risk is the list below: a new critical tool must be added to it deliberately;
//   (b) a critical tool: no turn of the user, refused; any words after the question, through; Yes at once; No cancels;
//   (c) stop_session, type_in_terminal with enter into a shell, send_to_session into a permission prompt, git_commit
//       and rename_file run at once;
//   (d) the target is bound: a target that changed between the question and the yes is refused.
// The real engine and toolbox (tools/index.js and its areas) over fakes of the service, the clock, the host and the
// window. No network. Run: node scripts/test-live-mode-confirm-policy.js
"use strict";
const assert = require("node:assert/strict");
const { createEngine } = require("../src/live-mode/engine");
const { createToolbox } = require("../src/live-mode/tools");
const { normPath } = require("../src/shared/util");

// ---------- (a) the list ----------
// Always asked (risk "confirm"). Nothing else asks - but set_setting, for the proxy settings only (confirmIf).
const CONFIRM = [
  "delete_session", "delete_file", "git_push", "git_abort", "git_remove_worktree", "forget_computer", "forget_phone", "new_pairing_code",
  "pair_computer", "set_mesh_proxy", "clear_voice_history", "delete_voice_history_entry", "discard_meeting_recording", "remove_meeting",
  "remove_meeting_audio", "discard_recoverable_recording", "clear_scratchpads", "quit_app", "stop_all_and_quit", "install_update"
];
const CONDITIONAL = ["set_setting"];

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const settle = () => new Promise(r => setImmediate(r));
const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);

function allTools() {
  const any = () => new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : k === Symbol.toPrimitive ? () => "" : any()), apply: () => any() });
  const deps = { host: any(), served: any(), links: any(), app: any(), prefs: any(), voice: any(), meetings: any(), stage: any(), input: any(), answers: any(), watcher: any(), ui: any(), find: any(), centre: any() };
  return createToolbox({ ...deps, t: k => k, now: Date.now, log: () => {} });
}

test("(a) every tool's risk is the policy's: the listed ones ask, everything else runs at once", async () => {
  const box = allTools();
  assert.deepEqual(box.missing(), []);
  const all = box.describe();
  const names = new Set(all.map(x => x.name));
  for (const name of [...CONFIRM, ...CONDITIONAL]) assert.ok(names.has(name), `${name} is a tool`);
  assert.deepEqual(all.filter(x => x.risk === "confirm").map(x => x.name).sort(), [...CONFIRM].sort(), "the tools that always ask");
  assert.deepEqual(all.filter(x => x.conditional).map(x => x.name).sort(), CONDITIONAL, "the only tool that asks sometimes");
  for (const name of ["stop_session", "close_terminal", "move_session_here", "git_commit", "git_pull", "git_switch_branch", "git_continue", "move_file", "rename_file",
    "send_file", "send_file_to_phone", "start_meeting_recording", "set_dictation_instructions", "add_dictionary_entry", "fix_computer_setup", "set_mesh_settings",
    "show_pairing_code", "invite_phone", "type_in_terminal", "send_to_session", "choose_option", "transcribe_meeting", "summarize_meeting", "summarize_day"]) {
    assert.equal(box.meta(name).risk, "act", `${name} runs at once`);
    assert.equal(box.meta(name).conditional, false, `${name} never asks`);
  }
  // set_setting asks for the proxy settings, and for nothing else.
  const proxy = await box.call("set_setting", { setting: "proxyAddress", value: "http://192.0.2.50:3128" });
  assert.equal(proxy.needs_confirmation?.reason, "conditional", JSON.stringify(proxy));
  const theme = await box.call("set_setting", { setting: "theme", value: "dark" });
  assert.equal(theme.needs_confirmation, undefined, "any other setting runs at once (here the fake app refuses it)");
});

// ---------- (b) the gate, through the real engine ----------
function fakeClock() {
  let now = 1_700_000_000_000, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms), fn, id }); return id; },
    clearTimer(id) { timers.delete(id); },
    async advance(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const due = [...timers.values()].filter(x => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers.delete(due.id); now = Math.max(now, due.at); due.fn(); await settle();
      }
      now = end; await settle();
    }
  };
}
function fakeNet() {
  const sockets = [];
  let n = 0;
  async function fetch() { n++; return { ok: true, status: 201, json: async () => ({ session: { id: `live_test${n}` }, transport: { type: "webrtc", sdp: "answer" } }) }; }
  class WebSocket {
    constructor() { this.sent = []; this.readyState = 0; this.h = {}; sockets.push(this); }
    on(type, f) { (this.h[type] ||= []).push(f); return this; }
    fire(type, ...a) { for (const f of this.h[type] || []) f(...a); }
    send(x) { this.sent.push(JSON.parse(x)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire("close"); }
    terminate() { this.close(); }
    open() { this.readyState = 1; this.fire("open"); }
    push(e) { this.fire("message", Buffer.from(JSON.stringify(e)), false); }
  }
  return { fetch, WebSocket, last: () => sockets.at(-1) };
}
const fakePage = () => ({ async offer() { return "offer"; }, async answer() {}, async mute() {}, async duck() {}, async stop() {}, onLevels: () => () => {}, onState: () => () => {} });

// One stopped session the user may delete (delete_session: a critical tool of the real "sessions" area).
function engineWorld() {
  const clock = fakeClock(), net = fakeNet(), done = [];
  const sessions = [{ agent: "Claude", id: "aaaaaaaa-1111", cwd: "/w/a", title: "Old notes cleanup", updatedAt: 1 }];
  const host = { sessions: { norm: p => String(p).toLowerCase(), data: async () => ({ sessions, registry: { projects: [], groups: [] } }) }, liveSessions: async () => [], findTranscript: () => "", preview: async () => ({}), sendText: {} };
  const links = { nodes: () => [], self: () => ({ name: "Desk", id: "self" }), online: () => false };
  const app = { projects: { isOwnFolder: () => false }, sessions: { remove: async (agent, id) => { done.push(["removed", id]); } }, terminals: { view: () => ({ terminals: [], tabs: {} }) } };
  let engine = null;
  const stage = { show: v => engine.stage.show(v), dismiss: v => engine.stage.dismiss(v), list: () => engine.stage.list() };
  const toolbox = createToolbox({ host, links, app, stage, now: clock.now, t }, { areas: ["core", "sessions"] });
  engine = createEngine({ fetch: net.fetch, WebSocket: net.WebSocket, getApiKey: async () => "sk-test-not-a-real-key", toolbox, page: fakePage(),
    watcher: { snapshot: () => [] }, answers: { last: async () => null }, emit: () => {}, settings: () => ({ idleTimeoutS: 0, toolExposure: "all", announceQuietMs: 1000 }),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, log: () => {} });
  return { clock, net, engine, toolbox, done, sessions };
}
let eid = 0;
const env = event => ({ type: "response.event", event_id: `re_${++eid}`, delegation_id: "d1", event });
const call = (callId, name, args) => env({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args || {}), status: "completed" } });
const userSaid = delta => ({ type: "session.input_transcript.delta", event_id: `in_${++eid}`, delta });
const assistantSaid = delta => ({ type: "session.output_transcript.delta", event_id: `out_${++eid}`, delta });
const out = (ws, callId) => { const e = ws.sent.find(x => x.type === "response.item.create" && x.item.call_id === callId); return e ? JSON.parse(e.item.output) : undefined; };
const created = () => env({ type: "response.created", response: { id: `resp_${eid}`, status: "in_progress", output: [] } });
const completed = () => env({ type: "response.completed", response: { id: `resp_${eid}`, status: "completed", output: [] } });
async function up(w) {
  await w.engine.start(); await settle();
  const ws = w.net.last(); ws.open();
  ws.push({ type: "session.started", event_id: `s${++eid}`, session: { id: "x" } }); await settle();
  return ws;
}
async function backend(w, ws, name, args) {
  const id = `c${++eid}`;
  ws.push(created()); ws.push(call(id, name, args)); ws.push(completed());
  for (let i = 0; i < 10 && !out(ws, id); i++) await settle();
  ws.push(created()); ws.push(completed()); await settle();
  return out(ws, id);
}
// delete_session asked about, and the assistant asking it aloud.
async function asked(w, ws) {
  const r = await backend(w, ws, "delete_session", { session: "aaaaaaaa-1111" });
  assert.ok(r.needs_confirmation, JSON.stringify(r));
  ws.push(assistantSaid("Delete the session Old notes cleanup?")); await settle();
  await w.clock.advance(1300);
  return r.needs_confirmation.id;
}
const removed = w => w.done.filter(d => d[0] === "removed");

test("(b) a critical tool: confirm_action with no turn of the user after the question is refused", async () => {
  const w = engineWorld(), ws = await up(w);
  const id = await asked(w, ws);
  const r = await backend(w, ws, "confirm_action", { id });
  assert.match(r.error, /has not answered yet/);
  assert.deepEqual(removed(w), []);
  assert.ok(w.toolbox.confirmations.get(id), "it still waits for the user");
});

test("(b) after a spoken turn with ANY words, confirm_action goes through - the voice model judged them", async () => {
  for (const words of ["Потвърждавам", "Потвърждавам да спреш сесията", "yes stop it", "давай"]) {
    const w = engineWorld(), ws = await up(w);
    const id = await asked(w, ws);
    ws.push(userSaid(words)); await settle();
    await w.clock.advance(1300); // the turn ends when the user goes quiet
    const r = await backend(w, ws, "confirm_action", { id });
    assert.deepEqual(r, { deleted: true, sessionId: "aaaaaaaa-1111" }, words);
    assert.deepEqual(removed(w), [["removed", "aaaaaaaa-1111"]], words);
  }
});

test("(b) the Yes of the card confirms at once; No cancels", async () => {
  let w = engineWorld(), ws = await up(w);
  let id = await asked(w, ws);
  const yes = await w.engine.action({ viewId: `confirm-${id}`, action: "yes", value: id });
  assert.equal(yes.ok, true, JSON.stringify(yes));
  assert.deepEqual(removed(w), [["removed", "aaaaaaaa-1111"]], "no wait, no spoken word needed");

  w = engineWorld(); ws = await up(w);
  id = await asked(w, ws);
  assert.equal((await w.engine.action({ viewId: `confirm-${id}`, action: "no" })).ok, true);
  assert.equal(w.toolbox.confirmations.get(id), null, "cancelled");
  ws.push(userSaid("yes")); await settle(); await w.clock.advance(1300);
  assert.match((await backend(w, ws, "confirm_action", { id })).error, /cancelled/);
  assert.deepEqual(removed(w), []);
  // The card shows the outcome for a moment, then leaves the stage.
  assert.ok(w.engine.stage.list().some(v => v.view === "confirm"), "still there right after");
  await w.clock.advance(3100);
  assert.equal(w.engine.stage.list().some(v => v.view === "confirm"), false, "gone after ~3 s");
});

// ---------- (c) what runs at once ----------
function hostWorld({ status = "idle", waitingFor = "", ask = null } = {}) {
  const done = [];
  const sessions = [{ agent: "Claude", id: "s-local-1", cwd: "/w/orchard", title: "Sort the crates", updatedAt: 2 }];
  const live = () => [{ agent: "Claude", id: "s-local-1", term: "term-a1", status, waitingFor, statusAt: 5, cwd: "/w/orchard" }];
  const terminals = [
    { id: "term-a1", node: "", title: "Sort the crates", cwd: "/w/orchard", agent: "Claude", sessionId: "s-local-1", paned: true },
    { id: "term-sh1", node: "", title: "pwsh", cwd: "/w/orchard", agent: "", sessionId: "", paned: true }
  ];
  const tree = new Map([["/w/orchard/notes.md", { dir: false, size: 10, mtime: 1 }], ["/w/orchard/README.md", { dir: false, size: 20, mtime: 1 }]]);
  const stat = p => { const x = tree.get(p); if (!x) { const e = new Error("fileMissing"); e.code = "fileMissing"; throw e; } return { path: p, name: p.split("/").pop(), ...x }; };
  const list = dir => ({ path: dir, entries: [...tree.keys()].filter(k => k.startsWith(dir + "/") && !k.slice(dir.length + 1).includes("/")).map(k => ({ name: k.slice(dir.length + 1), ...tree.get(k) })) });
  const gitFiles = [{ path: "src/app.js", status: "M." }];
  const projects = [{ name: "Orchard", path: "/w/orchard" }];
  const host = {
    sessions: { norm: p => String(p).toLowerCase(), data: async () => ({ sessions, registry: { projects, groups: [] } }) },
    liveSessions: async () => live(), findTranscript: () => "", preview: async () => ({}), sendText: {},
    git: {
      get: () => ({ dirs: { [normPath("/w/orchard")]: "/w/orchard" }, repos: { "/w/orchard": { root: "/w/orchard" } } }),
      refresh: async () => host.git.get(),
      query: async ({ kind }) => (kind === "details" ? { status: { branch: "main", files: gitFiles.map(f => ({ ...f })), conflicts: 0, staged: 1 }, remotes: ["origin"], branches: ["main"] } : { token: "tok-1" }),
      execute: async x => { done.push(["git", x.action, x.message]); return { output: "" }; }
    }
  };
  const links = { nodes: () => [], self: () => ({ name: "Desk", id: "self" }), online: () => true, call: async () => { throw new Error("offline"); } };
  const app = {
    projects: { isOwnFolder: () => false },
    sessions: { stop: async () => { done.push(["stopSession"]); } },
    terminals: { view: () => ({ terminals, tabs: {} }), input: async (id, data) => { done.push(["typed", id, data]); }, show: async () => {}, stop: async id => { done.push(["stopTerm", id]); } }
  };
  const served = {
    files: { hasTrash: true },
    api: async (method, params) => {
      if (method === "files.stat") return stat(params.path);
      if (method === "files.list") return list(params.path);
      if (method === "files.rename") { done.push(["renamed", params.from, params.to]); tree.set(params.to, tree.get(params.from)); tree.delete(params.from); return { path: params.to }; }
      throw new Error(`no ${method}`);
    }
  };
  const input = { send: async (ref, text, o) => { done.push(["send_to_session", ref.id, text, Boolean(o?.whileWaiting)]); return { ok: true, status: "delivered" }; } };
  const answers = { last: async () => ({ markdown: "Allow Bash?", ask }) };
  const toolbox = createToolbox({ host, links, app, served, input, answers, t, now: () => 10_000 }, { areas: ["core", "sessions", "terminals", "files", "git"] });
  return { toolbox, done, tree };
}

test("(c) stop_session, enter into a shell, an answer to a permission prompt, git_commit and rename_file run at once", async () => {
  const w = hostWorld();
  const ran = async (name, args) => {
    const r = await w.toolbox.call(name, args);
    assert.equal(r.needs_confirmation, undefined, `${name} asks nothing`);
    assert.equal(r.ok, true, `${name}: ${r.error}`);
    return r.result;
  };
  await ran("stop_session", { session: "s-local-1" });
  assert.deepEqual(w.done.at(-1), ["stopTerm", "term-a1"]);
  await ran("type_in_terminal", { terminal: "pwsh", text: "npm test", keys: ["enter"] });
  assert.deepEqual(w.done.slice(-2), [["typed", "term-sh1", "npm test"], ["typed", "term-sh1", "\r"]]);
  await ran("git_commit", { project: "Orchard", message: "Tidy up" });
  assert.deepEqual(w.done.at(-1), ["git", "commit", "Tidy up"]);
  await ran("rename_file", { path: "/w/orchard/notes.md", name: "ideas.md" });
  assert.deepEqual(w.done.at(-1), ["renamed", "/w/orchard/notes.md", "/w/orchard/ideas.md"]);
  // A session waiting on a permission prompt: the user's spoken answer is relayed into that prompt.
  const p = hostWorld({ status: "waiting", waitingFor: "approve Bash", ask: { kind: "permission", tool: "Bash", detail: "rm -rf build" } });
  const r = await p.toolbox.call("send_to_session", { session: "s-local-1", text: "1" });
  assert.equal(r.needs_confirmation, undefined);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(p.done, [["send_to_session", "s-local-1", "1", true]]);
});

// ---------- (d) the target is bound ----------
test("(d) a target that changed between the question and the yes is refused", async () => {
  // A session that took the spoken name meanwhile is not the one deleted.
  const w = engineWorld(), ws = await up(w);
  const r = await backend(w, ws, "delete_session", { session: "notes" });
  assert.match(r.needs_confirmation.text, /Old notes cleanup/);
  w.sessions.push({ agent: "Claude", id: "bbbbbbbb-2222", cwd: "/w/b", title: "notes", updatedAt: 2 });
  await w.engine.action({ viewId: `confirm-${r.needs_confirmation.id}`, action: "yes", value: r.needs_confirmation.id }); await settle();
  assert.deepEqual(w.done, [["removed", "aaaaaaaa-1111"]]);
  // The one asked about is gone meanwhile: nothing is done.
  const w2 = engineWorld(), ws2 = await up(w2);
  const r2 = await backend(w2, ws2, "delete_session", { session: "notes" });
  w2.sessions.length = 0;
  const after = await w2.engine.action({ viewId: `confirm-${r2.needs_confirmation.id}`, action: "yes", value: r2.needs_confirmation.id });
  assert.equal(after.ok, false);
  assert.match(after.error, /not there any more/);
  assert.deepEqual(w2.done, []);
  // A file where the file asked about was turned into a folder: refused.
  const h = hostWorld();
  const asked2 = await h.toolbox.call("delete_file", { path: "/w/orchard/README.md" });
  assert.ok(asked2.needs_confirmation);
  h.tree.set("/w/orchard/README.md", { dir: true });
  assert.equal(h.toolbox.confirmations.clickYes(asked2.needs_confirmation.id), true);
  const done = await h.toolbox.call("confirm_action", { id: asked2.needs_confirmation.id });
  assert.equal(done.ok, false);
  assert.match(done.error, /not what it was/);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (e) { failed++; console.log(`FAIL ${name}`); console.log(e); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `live-mode confirm policy: ${tests.length}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
