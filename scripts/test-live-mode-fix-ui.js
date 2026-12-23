// Fix round 2, the UI agent's items that main decides (plain Node):
//   #16 git_commit over more changed files than the host lists (2,000, filesTruncated): stageAll is refused rather than
//       staging only the listed files, and a commit of what is staged counts the whole staged set - neither the
//       confirmation nor the operation calls a part "all";
//   #17 a diff card's scope through the real index.js + engine: "staged" lists only staged files, "working" only what
//       is not staged (changed, untracked), and "branch" is declined by the show tool.
// Run: node scripts/test-live-mode-fix-ui.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createToolbox, unwrapUntrusted } = require("../src/live-mode/tools");
const { parseStatus } = require("../src/host/git-status");
const { initLiveMode } = require("../src/live-mode");
const { createAppActions } = require("../src/live-mode/app-actions");
const { normalizeView } = require("../src/live-mode-stage");
const i18n = require("../src/i18n");

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const settle = () => new Promise(resolve => setImmediate(resolve));

// ---------- #16: the toolbox's git area over a fake host Git ----------
function gitWorld(status) {
  const calls = [];
  const demo = "C:\\work\\demo";
  const norm = p => String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const key = norm(demo);
  const git = {
    get: () => ({ at: 1, missing: false, dirs: { [key]: key }, repos: { [key]: { root: demo, ...status } }, unchecked: {} }),
    refresh: async () => git.get(),
    diff: async () => ({ staged: "", unstaged: "", untracked: "" }),
    query: async p => {
      calls.push(["query", p.kind]);
      if (p.kind === "details") return { branches: ["main"], remotes: ["origin"], operation: "", worktrees: [{ path: demo, branch: "main", sessions: [], active: [] }], status };
      if (p.kind === "preview") return { patch: "the whole staged patch", token: "token-all-staged" };
      throw new Error("Unknown Git query");
    },
    execute: async p => { calls.push(["execute", p.action, p.files ? p.files.length : 0, p.token || ""]); return { output: `done ${p.action}`, messages: "" }; }
  };
  const registry = { projects: [{ name: "Demo", path: demo }], groups: [] };
  const host = { sessions: { norm, data: async () => ({ registry, sessions: [], agents: ["Claude"] }) }, liveSessions: async () => [], findTranscript: () => "",
    preview: async () => ({ messages: [] }), sendText: { tabOfSession: () => null, typeLine: async () => {} }, git };
  const links = { self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [], online: () => false, call: async () => { throw new Error("offline"); } };
  let at = 5000;
  const t = (k, vars) => (vars ? `${k} ${JSON.stringify(vars)}` : k);
  const toolbox = createToolbox({ host, links, app: { projects: { isOwnFolder: () => false } }, served: { api: async () => ({}) }, t, now: () => at }, { areas: ["git"] });
  // A critical tool asks first; git_commit runs at once (the policy of 2026-12-04): { ran } then.
  const confirmed = async (name, args) => {
    const asked = await toolbox.call(name, args);
    if (asked.ok) return { ran: true, text: "", result: unwrapUntrusted(asked.result) };
    if (!asked.needs_confirmation) return { refused: asked };
    at += 1000;
    assert.equal(toolbox.confirmations.clickYes(asked.needs_confirmation.id), true);
    return { text: asked.needs_confirmation.text, result: unwrapUntrusted(await toolbox.confirmations.confirm(asked.needs_confirmation.id)) };
  };
  return { toolbox, confirmed, calls };
}
// 2,001 entries as `git status --porcelain=v2 -z` writes them, through the host's own parser (it keeps 2,000).
function porcelain(n, kind) {
  const head = ["# branch.oid " + "1".repeat(40), "# branch.head main"];
  const entries = Array.from({ length: n }, (_, i) => {
    const file = `gen/f${String(i).padStart(4, "0")}.txt`;
    return kind === "untracked" ? `? ${file}` : `1 A. N... 000000 100644 100644 ${"0".repeat(40)} ${"a".repeat(40)} ${file}`;
  });
  return parseStatus([...head, ...entries, ""].join("\0"));
}

test("#16 2,001 untracked files: commit with stageAll is refused, nothing is staged or committed, and git_stage all is refused too", async () => {
  const st = porcelain(2001, "untracked");
  assert.deepEqual([st.files.length, st.filesTruncated, st.fileCount], [2000, true, 2001], "the host's list is cut");
  const w = gitWorld(st);
  const r = await w.confirmed("git_commit", { project: "demo", message: "Generated files", stageAll: true });
  assert.ok(r.refused, `no confirmation is asked about part of the files: ${JSON.stringify(r)}`);
  assert.equal(r.refused.ok, false);
  assert.match(r.refused.error, /2001 changed files.*too many to list safely.*Git panel/s);
  const staged = await w.toolbox.call("git_stage", { project: "demo", all: true });
  assert.equal(staged.ok, false);
  assert.match(staged.error, /too many to list safely/);
  assert.deepEqual(w.calls.filter(c => c[0] === "execute"), [], "nothing staged, nothing committed");
});

test("#16 2,001 staged files: the commit (at once) counts all 2,001 and is of the whole staged patch, checked again", async () => {
  const st = porcelain(2001, "staged");
  assert.deepEqual([st.files.length, st.filesTruncated, st.staged], [2000, true, 2001]);
  const w = gitWorld(st);
  const r = await w.confirmed("git_commit", { project: "demo", message: "Generated files" });
  assert.ok(!r.refused, JSON.stringify(r.refused));
  assert.equal(r.ran, true, "nothing is asked");
  assert.equal(r.result.files, 2001, "the staged set, all of it");
  assert.deepEqual(w.calls.filter(c => c[0] === "execute"), [["execute", "commit", 0, "token-all-staged"]], "the token of the whole staged patch, no stage of a part");
  assert.equal(w.calls.filter(c => c[0] === "query" && c[1] === "preview").length, 2, "the staged patch is checked again before the commit");
});

// ---------- #17: the real index.js + engine (as scripts/test-live-mode-cards.js has them) ----------
function fakeNet() {
  const sockets = [];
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
  return { fetch: async () => ({ ok: true, status: 201, json: async () => ({ session: { id: "live_test1" }, transport: { type: "webrtc", sdp: "answer-sdp" } }) }), WebSocket, last: () => sockets.at(-1) };
}
function mainWorld(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-live-fixui-"));
  const demo = path.join(dir, "demo");
  fs.mkdirSync(demo);
  const norm = p => path.resolve(p).replace(/\\/g, "/").toLowerCase();
  const registry = { projects: [{ name: "Demo", path: demo }], groups: [], removed: [], order: "activity", lastAdded: "" };
  const data = () => ({ registry, sessions: [], agents: ["Claude"] });
  const terminals = { getTabs: () => [], type() {}, input() {}, close: () => true };
  const PATCH = "@@ -1 +1,2 @@\n+one\n-two\n";
  const host = {
    sessions: { norm, data: async () => data(), get: () => data() }, liveSessions: async () => [], terminals, findTranscript: () => "", preview: async () => ({ messages: [] }),
    sendText: { tabOfSession: () => null, typeLine: async () => {} }, launch: { stopSession: async () => true },
    git: {
      norm, get: () => ({ repos: { [norm(demo)]: { root: demo, branch: "main", files } } }),
      diff: async ({ file }) => { const f = files.find(x => x.path === file); return { staged: f.status[0] !== "." && f.status !== "??" ? PATCH : "", unstaged: f.status[1] !== "." && f.status !== "??" ? PATCH : "", untracked: f.status === "??" ? "@@\n+new\n" : "" }; }
    }
  };
  const links = { self: () => ({ id: "s".repeat(64), name: "Desk" }), nodes: () => [], online: () => false, on() {}, call: async () => { throw new Error("offline"); } };
  const text = v => { if (typeof v !== "string" || !v) throw new Error("invalid data"); return v; };
  const app = createAppActions({ readRegistry: () => structuredClone(registry), saveRegistry: d => d, text, t: i18n.t, isDir: () => true, isOwnFolder: () => false, getSpaceFor: c => norm(c),
    showSpace() {}, getWorkspaceView: () => ({ activeSpace: "", spaces: {}, tabs: {}, terminals: [] }), openTerm() {}, typeInto() {}, focusSession() {}, nodesView: () => [], showManager() {},
    prefs: { get: () => ({}), set: () => ({}) }, updater: { state: () => ({}) } });
  const net = fakeNet(), handlers = {}, events = [];
  let now = 1_700_000_000_000;
  const lm = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; }, send: (_c, payload) => { events.push(JSON.parse(JSON.stringify(payload))); },
    host, served: { api: async () => { throw new Error("not served here"); } }, links, terminals, app: () => app, prefs: { get: () => ({}), set: () => ({}) },
    remoteLive: () => [], remoteData: () => null, ui: { available: () => false, call: async () => ({ ok: true }), dispose() {} },
    settings: { getApiKey: async () => "sk-test-not-a-real-key", getLiveMode: () => ({ idleTimeoutS: 0 }) }, getVoice: () => null, meetings: null,
    fetch: net.fetch, WebSocket: net.WebSocket,
    page: { async offer() { return "offer-sdp"; }, async answer() {}, async mute() {}, async duck() {}, async stop() {}, destroy() {}, onLevels: () => () => {}, onState: () => () => {} },
    t: i18n.t, log() {}, now: () => now, setTimer: () => 0, clearTimer() {}, pollTimer: () => () => {}
  });
  return {
    lm, net, events, call: (name, ...a) => handlers[`livemode:${name}`](...a),
    card(id) { const last = events.filter(e => e.type === "view" && e.view.id === id).at(-1); return last ? normalizeView(last.view) : null; },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}
async function up(w) {
  const started = w.call("start");
  await settle();
  w.net.last().open();
  w.net.last().push({ type: "session.started", event_id: "started_1", session: { id: "live_test", model: "gpt-live-1.1", status: "active", expires_at: 1788555600 } });
  assert.deepEqual(await started, { ok: true });
}

test("#17 a diff card: \"staged\" over a change that is not staged lists nothing; \"working\" lists what is not staged; \"branch\" is declined", async () => {
  i18n.setLanguage("en");
  // Entirely unstaged: a changed file and an untracked one.
  const w = mainWorld([{ path: "src/app.js", status: ".M" }, { path: "notes/new.md", status: "??" }]);
  try {
    await up(w);
    const { toolbox } = w.lm.parts();
    const staged = await toolbox.call("show", { view: "diff_summary", props: { project: "demo", scope: "staged" }, mode: "add" });
    assert.equal(staged.ok, true, JSON.stringify(staged));
    const card = w.card(staged.result.id);
    assert.deepEqual([card.props.scope, card.data.loaded, card.data.files, card.data.added, card.data.removed], ["staged", true, [], 0, 0], "nothing is staged: the card shows none");
    const working = await toolbox.call("show", { view: "diff_summary", props: { project: "demo", scope: "working" }, mode: "add" });
    assert.deepEqual(w.card(working.result.id).data.files.map(f => f.path), ["src/app.js", "notes/new.md"]);
    const branch = await toolbox.call("show", { view: "diff_summary", props: { project: "demo", scope: "branch" }, mode: "add" });
    assert.equal(branch.ok, false, "the whole branch is not a card's");
    assert.match(branch.error, /scope "working".*"staged".*git_compare/s);
    assert.equal(normalizeView({ id: "x", view: "diff_summary", props: { project: "demo", scope: "branch" }, data: {} }).props.scope, "working", "and the page draws no \"whole branch\" label");
  } finally { w.cleanup(); }
  // Staged and not: each scope its own files and its own lines.
  const m = mainWorld([{ path: "src/a.js", status: "M." }, { path: "src/b.js", status: ".M" }, { path: "src/c.js", status: "MM" }, { path: "x.txt", status: "??" }]);
  try {
    await up(m);
    const { toolbox } = m.lm.parts();
    const s = m.card((await toolbox.call("show", { view: "diff_summary", props: { project: "demo", scope: "staged" }, mode: "add" })).result.id);
    assert.deepEqual(s.data.files.map(f => [f.path, f.added, f.removed]), [["src/a.js", 1, 1], ["src/c.js", 1, 1]]);
    const wk = m.card((await toolbox.call("show", { view: "diff_summary", props: { project: "demo" }, mode: "add" })).result.id);
    assert.deepEqual(wk.data.files.map(f => [f.path, f.added, f.removed]), [["src/b.js", 1, 1], ["src/c.js", 1, 1], ["x.txt", 1, 0]], "the default is what is not staged");
  } finally { m.cleanup(); }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.log(`FAIL - ${name}\n${e.stack}`); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed` : `live mode fix (UI, main side): ${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
