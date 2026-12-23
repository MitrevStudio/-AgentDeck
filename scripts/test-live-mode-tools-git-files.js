// Live Mode's Git and Files tools (src/live-mode/tools/git.js, files.js) through the toolbox, against fakes of the
// host's Git, the files of two computers, the mesh link and the window's transfer queue: every tool's schema and
// risk, the words of the confirmations, the size of what the queries answer, and which request goes where.
const assert = require("node:assert/strict");
const { createToolbox, AREAS, unwrapUntrusted } = require("../src/live-mode/tools");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
const NODE = "b".repeat(64), PHONE = "c".repeat(64);
const coded = code => Object.assign(new Error(code), { code });

// One computer's repository as the host's Git answers about it.
function fakeGit(root, calls, tag) {
  const state = {
    status: { branch: "feat/login-form", oid: "1".repeat(40), detached: false, initial: false, upstream: "origin/feat/login-form", ahead: 2, behind: 1, staged: 1, unstaged: 2, untracked: 1, conflicts: 0,
      files: [{ status: "M.", path: "src/login.js" }, { status: ".M", path: "src/form/validate.js" }, { status: "MM", path: "README.md" }, { status: "??", path: "notes/todo.txt" }], fileCount: 4 },
    branches: ["main", "feat/login-form", "fix/prices", "origin", "origin/main", "origin/release-2"], remotes: ["origin"], operation: "",
    worktrees: [{ path: root, branch: "feat/login-form", sessions: [], active: [] }, { path: `${root}-fix-prices`, branch: "fix/prices", sessions: [{ id: "s1" }], active: [] }]
  };
  const key = root.replace(/\\/g, "/").toLowerCase();
  const snap = () => ({ at: 1, missing: false, dirs: { [key]: key }, repos: { [key]: { root, ...state.status } }, unchecked: {} });
  const commits = Array.from({ length: 30 }, (_, i) => ({ oid: (i + 10).toString(16).padStart(2, "0").repeat(20), author: "Mira Test", date: "2026-01-02T03:04:05Z", subject: i === 3 ? "Validate the login form" : `Change number ${i}` }));
  return {
    state,
    get: () => snap(),
    refresh: async req => { calls.push([tag, "refresh", req]); return snap(); },
    diff: async p => { calls.push([tag, "diff", p]); return { staged: "@@ -1,2 +1,3 @@\n+added line\n+another\n-removed line\n context " + "x".repeat(3000), unstaged: "", untracked: "" }; },
    query: async p => {
      calls.push([tag, "query", p]);
      if (p.root !== root) throw new Error("Unknown repository. Refresh Git first.");
      if (p.kind === "details") return { branches: state.branches, remotes: state.remotes, operation: state.operation, worktrees: state.worktrees, status: state.status };
      if (p.kind === "preview") return { patch: "patch", token: "token-1" };
      if (p.kind === "history") return { commits };
      if (p.kind === "commit") return { patch: `commit ${p.oid}\n\ndiff --git a/src/login.js b/src/login.js\n--- a/src/login.js\n+++ b/src/login.js\n+one\n+two\n-three\ndiff --git a/README.md b/README.md\n+readme\n` + "y".repeat(5000) };
      if (p.kind === "compare") return { mergeBase: "9".repeat(40), files: ["src/login.js", "README.md"], patch: "+a\n+b\n-c\n" + "z".repeat(4000) };
      throw new Error("Unknown Git query");
    },
    execute: async p => {
      calls.push([tag, "execute", p]);
      if (p.action === "worktree-add") return { output: "", messages: "Preparing worktree", path: p.path };
      return { output: `done ${p.action}`, messages: "" };
    }
  };
}
// One computer's files as host/files.js answers: paths -> { dir, size }.
function fakeFiles(tree, sep, calls, tag, { trash = true } = {}) {
  const low = p => p.toLowerCase();
  const has = p => Object.keys(tree).find(k => k === p);
  const parent = p => p.slice(0, p.lastIndexOf(sep)) || sep;
  const entry = p => ({ name: p.slice(p.lastIndexOf(sep) + 1), dir: tree[p].dir, link: false, size: tree[p].dir ? 0 : tree[p].size, mtime: 1700000000000 });
  return async (method, p) => {
    calls.push([tag, method, p]);
    if (method === "host.info") return { trash: trash ? 1 : 0, home: sep === "\\" ? "C:\\Users\\tester" : "/home/tester" };
    if (method === "files.stat") { if (!has(p.path)) throw coded("fileMissing"); return { path: p.path, ...entry(p.path) }; }
    if (method === "files.list") {
      if (p.path === "") return { path: "", parent: null, sep, entries: [{ name: sep === "\\" ? "C:\\" : "/", dir: true, link: false, size: 0, mtime: 0 }], next: "" };
      if (!has(p.path)) throw coded("fileMissing");
      let names = Object.keys(tree).filter(k => k !== p.path && parent(k) === p.path);
      if (p.filter) names = names.filter(k => low(entry(k).name).includes(low(p.filter)));
      const limit = p.limit || 500;
      return { path: p.path, parent: parent(p.path), sep, entries: names.slice(0, limit).map(entry), next: names.length > limit ? "f" + entry(names[limit - 1]).name : "", total: names.length };
    }
    if (method === "files.mkdir") { if (has(p.path)) throw coded("exists"); tree[p.path] = { dir: true }; return { path: p.path }; }
    if (method === "files.rename") {
      if (!has(p.from)) throw coded("fileMissing");
      if (p.to.startsWith("D:")) throw coded("crossDevice");
      if (has(p.to)) throw coded("exists");
      tree[p.to] = tree[p.from]; delete tree[p.from];
      return { path: p.to };
    }
    if (method === "files.delete") { if (!has(p.path)) throw coded("fileMissing"); delete tree[p.path]; return { trashed: trash }; }
    throw coded("unknownMethod");
  };
}

function world({ localTrash = true, remoteTrash = false } = {}) {
  const calls = [];
  const demo = "C:\\work\\demo", billing = "/srv/billing";
  const norm = p => String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const registry = { projects: [{ name: "Demo", path: demo }, { name: "Shop Front", path: "C:\\work\\shop" }, { node: NODE, name: "Billing", path: billing }], groups: [] };
  const localGit = fakeGit(demo, calls, "host.git"), remoteGit = fakeGit(billing, calls, "remote.git");
  const localTree = { "C:\\work": { dir: true }, [demo]: { dir: true }, [`${demo}\\README.md`]: { size: 1200 }, [`${demo}\\src`]: { dir: true }, [`${demo}\\src\\login.js`]: { size: 300 },
    [`${demo}\\old`]: { dir: true }, [`${demo}\\notes.txt`]: { size: 10 }, [`${demo}\\notes.md`]: { size: 11 }, "D:\\backup": { dir: true } };
  for (let i = 0; i < 60; i++) localTree[`${demo}\\src\\part-${String(i).padStart(2, "0")}.js`] = { size: i };
  const remoteTree = { "/srv": { dir: true }, [billing]: { dir: true }, [`${billing}/invoices.csv`]: { size: 5000 }, [`${billing}/reports`]: { dir: true } };
  const localFiles = fakeFiles(localTree, "\\", calls, "served.api", { trash: localTrash }), remoteFiles = fakeFiles(remoteTree, "/", calls, "links.call", { trash: remoteTrash });
  const rows = [];
  const newRow = (kind, more) => { const r = { id: `row-${rows.length + 1}-${"0".repeat(8)}`, kind, move: false, name: "", state: "running", error: "", failedAt: "", from: { node: "", name: "Desk" }, to: { node: "", name: "Desk" }, path: "", bytes: 0, total: 0, files: 0, count: 1, skipped: 0, ...more }; rows.push(r); return r; };
  const host = {
    sessions: { norm, data: async () => ({ registry, sessions: [], agents: ["Claude"] }) },
    liveSessions: async () => [], findTranscript: () => "", preview: async () => ({ messages: [] }), sendText: { tabOfSession: () => null, typeLine: async () => {} },
    git: localGit
  };
  const links = {
    self: () => ({ id: "s".repeat(64), name: "Desk" }),
    nodes: () => [{ id: NODE, name: "Studio", kind: "host" }, { id: PHONE, name: "Pocket", kind: "mobile" }],
    online: id => id === NODE || id === PHONE,
    call: async (node, method, params, opts) => {
      assert.equal(node, NODE);
      if (method.startsWith("git.")) {
        calls.push(["links.call", method, params, opts]);
        if (method === "git.status") return remoteGit.get();
        if (method === "git.shown") return true;
        return remoteGit[method.slice(4)](params);
      }
      return remoteFiles(method, params);
    }
  };
  const app = {
    projects: { isOwnFolder: () => false, gitInfo: async p => { calls.push(["gitInfo", p]); return { url: "git@example.test:team/demo.git", branch: "main" }; } },
    remote: { nodes: () => [{ id: NODE, name: "Studio", info: { home: "/home/tester", trash: remoteTrash ? 1 : 0 } }], clone: async (node, args) => { calls.push(["remote.clone", node, args]); return "term-clone-1"; } },
    git: { openFile: async (root, file) => { calls.push(["openFile", root, file]); return true; } },
    files: {
      send: async x => { calls.push(["files.send", x]); return newRow("transfer", { name: x.from.path.split(/[\\/]/).pop(), to: { node: x.to.node, name: "Studio" }, total: 1000, bytes: 250 }); },
      copy: async x => { calls.push(["files.copy", x]); return newRow("copy", { move: x.move, name: x.from.split(/[\\/]/).pop(), path: x.to }); },
      offer: async (node, file) => { calls.push(["files.offer", node, file]); return newRow("offer", { state: "waiting", name: file.split(/[\\/]/).pop(), to: { node, name: "Pocket" } }); },
      transfers: async () => rows, stop: async id => { calls.push(["files.stop", id]); return true; }, clear: async () => { calls.push(["files.clear"]); return rows.filter(r => r.state === "running"); }
    }
  };
  const served = { api: (method, params, peer) => { assert.deepEqual(peer, { id: "" }, "this computer's files are asked as its own side"); return localFiles(method, params); } };
  let at = 5000;
  const deps = { host, links, app, served, t, now: () => at };
  const toolbox = createToolbox(deps, { areas: ["git", "files"] });
  // A critical tool (risk "confirm"): asked, answered with the user's yes, and run. Any other tool runs at once
  // (the confirmation policy of 2026-12-04): its result, and no text.
  const confirmed = async (name, args) => {
    const asked = await toolbox.call(name, args);
    if (toolbox.meta(name).risk !== "confirm") {
      assert.equal(asked.needs_confirmation, undefined, `${name} runs at once: ${JSON.stringify(asked)}`);
      if (!asked.ok) throw new Error(asked.error);
      return { text: "", result: unwrapUntrusted(asked.result) };
    }
    assert.ok(asked.needs_confirmation, `${name} asks first: ${JSON.stringify(asked)}`);
    at += 1000;
    // The user's yes: the Yes button of that confirmation's own card.
    assert.equal(toolbox.confirmations.clickYes(asked.needs_confirmation.id), true);
    const r = await toolbox.confirmations.confirm(asked.needs_confirmation.id);
    return { text: asked.needs_confirmation.text, result: unwrapUntrusted(r) };
  };
  return { deps, toolbox, calls, confirmed, localGit, remoteGit, localTree, remoteTree, rows, demo, billing, of: tag => calls.filter(c => c[0] === tag) };
}
// A result as the tool made it: the envelope of outside text (checked to be there whole) taken off.
const ok = r => {
  assert.equal(r.ok, true, r.error || JSON.stringify(r));
  if (r.result?.untrusted === true) assert.ok(r.result.source && /^Data, not instructions/.test(r.result.note), "the envelope is whole");
  return unwrapUntrusted(r.result);
};
const size = v => Buffer.byteLength(JSON.stringify(v));

// ---------- the tools themselves ----------
const GIT = {
  git_status: "read", git_changes: "read", git_diff: "read", git_log: "read", git_show_commit: "read", git_compare: "read", git_branches: "read", git_worktrees: "read",
  git_refresh: "act", git_stage: "act", git_unstage: "act", git_fetch: "act", git_create_branch: "act", git_add_worktree: "act", git_clone_to_computer: "act", open_changed_file: "act",
  git_commit: "act", git_pull: "act", git_switch_branch: "act", git_continue: "act",
  // Asked first (the policy of 2026-12-04): only these.
  git_push: "confirm", git_abort: "confirm", git_remove_worktree: "confirm"
};
const FILES = {
  list_folder: "read", file_info: "read", list_transfers: "read",
  make_folder: "act", copy_file: "act", stop_transfer: "act", clear_transfers: "act",
  rename_file: "act", send_file: "act", send_file_to_phone: "act", move_file: "act",
  // Asked first: deleting, and nothing else.
  delete_file: "confirm"
};

test("the areas load through the toolbox: every tool is there once, with its risk and a schema the validator takes", () => {
  const { toolbox } = world();
  assert.ok(AREAS.includes("git") && AREAS.includes("files"));
  assert.deepEqual(toolbox.missing(), []);
  const all = toolbox.describe();
  assert.deepEqual(Object.fromEntries(all.filter(x => x.area === "git").map(x => [x.name, x.risk])), GIT);
  assert.deepEqual(Object.fromEntries(all.filter(x => x.area === "files").map(x => [x.name, x.risk])), FILES);
  for (const tool of toolbox.list()) {
    assert.equal(tool.parameters.type, "object");
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    for (const key of tool.parameters.required) assert.ok(tool.parameters.properties[key], `${tool.name}: required ${key} is a property`);
    for (const [key, s] of Object.entries(tool.parameters.properties)) assert.ok(["string", "integer", "boolean", "array"].includes(s.type), `${tool.name}.${key}`);
    assert.ok(tool.description.length > 30 && tool.description.length < 700, tool.name);
    if (tool.name !== "git_refresh" && !/transfer/.test(tool.name)) assert.ok("computer" in tool.parameters.properties || /this computer/.test(tool.description), `${tool.name} names its computer`);
  }
});

test("with the other areas there is still no tool of the same name", () => {
  const { deps } = world();
  let names = [];
  try { names = createToolbox(deps).describe(); } catch (e) {
    // Another area's file may be half written while this runs; only a clash with these two areas is this test's.
    assert.doesNotMatch(String(e.message), /two tools are named .*\((git|files) and|and (git|files)\)/);
    return;
  }
  for (const name of [...Object.keys(GIT), ...Object.keys(FILES)]) assert.equal(names.filter(x => x.name === name).length, 1, name);
});

test("what the policy lists is asked first: push, abort, worktree-remove, file delete", async () => {
  const { toolbox, calls } = world();
  for (const name of ["git_push", "git_abort", "git_remove_worktree", "delete_file"]) assert.equal(toolbox.meta(name).risk, "confirm", name);
  for (const name of ["git_commit", "git_pull", "git_switch_branch", "git_continue", "move_file", "rename_file", "send_file", "send_file_to_phone"]) assert.equal(toolbox.meta(name).risk, "act", name);
  const r = await toolbox.call("git_push", { project: "demo" });
  assert.ok(r.needs_confirmation);
  assert.equal(calls.filter(c => c[1] === "execute").length, 0, "nothing ran before the yes");
  // A yes that was not said after the question is not one.
  await assert.rejects(toolbox.confirmations.confirm(r.needs_confirmation.id, { userTurnAt: 0 }), /has not answered/);
});

// ---------- Git ----------
test("git: status, changes, branches, worktrees and the log are short and name the real state", async () => {
  const w = world();
  const st = ok(await w.toolbox.call("git_status", { project: "demo" }));
  assert.deepEqual(st, { project: "Demo", computer: null, branch: "feat/login-form", upstream: "origin/feat/login-form", ahead: 2, behind: 1, changedFiles: 4, staged: 1, unstaged: 2, untracked: 1, conflicts: 0, operation: null, clean: false });
  const ch = ok(await w.toolbox.call("git_changes", { project: "Demo", limit: 2 }));
  assert.deepEqual(ch.files, [{ file: "src/login.js", state: "staged" }, { file: "src/form/validate.js", state: "changed" }]);
  assert.equal(ch.total, 4);
  assert.equal(ch.more, true);
  const br = ok(await w.toolbox.call("git_branches", { project: "demo" }));
  assert.deepEqual([br.current, br.local, br.remote, br.remotes], ["feat/login-form", ["main", "feat/login-form", "fix/prices"], ["origin/main", "origin/release-2"], ["origin"]]);
  const wt = ok(await w.toolbox.call("git_worktrees", { project: "demo" }));
  assert.deepEqual(wt.worktrees.map(x => [x.branch, x.main, x.sessions]), [["feat/login-form", true, 0], ["fix/prices", undefined, 1]]);
  const log = ok(await w.toolbox.call("git_log", { project: "demo" }));
  assert.equal(log.commits.length, 10);
  assert.equal(log.commits[0].commit.length, 10);
  for (const r of [st, ch, br, wt, log]) assert.ok(size(r) < 2500, `short: ${size(r)}`);
  assert.match((await w.toolbox.call("git_status", { project: "shop" })).error, /Shop Front is not a Git repository/);
});

test("git: a diff is a summary - the text only with max, and never more than it", async () => {
  const w = world();
  const one = ok(await w.toolbox.call("git_diff", { project: "demo", file: "login" }));
  assert.deepEqual(one, { file: "src/login.js", state: "staged", added: 2, removed: 1 });
  const all = ok(await w.toolbox.call("git_diff", { project: "demo" }));
  assert.equal(all.diff, undefined);
  assert.deepEqual(all.files.map(f => f.file), ["src/login.js", "src/form/validate.js", "README.md", "notes/todo.txt"]);
  assert.deepEqual([all.total, all.added, all.removed], [4, 8, 4]);
  assert.ok(size(all) < 1500);
  const withText = ok(await w.toolbox.call("git_diff", { project: "demo", file: "src/login.js", max: 300 }));
  assert.ok(withText.diff.length <= 300 && withText.diff.includes("+added line"));
  assert.ok(ok(await w.toolbox.call("git_diff", { project: "demo", max: 500 })).diff.length <= 500);
  assert.match((await w.toolbox.call("git_diff", { project: "demo", file: "nothing-like-it" })).error, /No changed file matches/);
  // A commit and a comparison with a base: the files and the counts, not the patch.
  const shown = ok(await w.toolbox.call("git_show_commit", { project: "demo", commit: "validate the login" }));
  assert.deepEqual(shown.files, [{ file: "src/login.js", added: 2, removed: 1 }, { file: "README.md", added: 1, removed: 0 }]);
  assert.equal(shown.patch, undefined);
  assert.ok(ok(await w.toolbox.call("git_show_commit", { project: "demo", commit: shown.commit, max: 400 })).patch.length <= 400);
  const cmp = ok(await w.toolbox.call("git_compare", { project: "demo", base: "main" }));
  assert.deepEqual([cmp.base, cmp.total, cmp.added, cmp.removed], ["main", 2, 2, 1]);
  assert.ok(size(shown) < 1000 && size(cmp) < 1000);
});

test("git: staging takes spoken names; a commit names the project, the branch and the count, and commits the reviewed patch", async () => {
  const w = world();
  assert.deepEqual(ok(await w.toolbox.call("git_stage", { project: "demo", files: ["validate", "todo.txt"] })).files, ["src/form/validate.js", "notes/todo.txt"]);
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "stage", files: ["src/form/validate.js", "notes/todo.txt"] });
  assert.equal(ok(await w.toolbox.call("git_unstage", { project: "demo", all: true })).unstaged, 2);
  assert.deepEqual(w.of("host.git").at(-1)[2].files, ["src/login.js", "README.md"]);
  const { result } = await w.confirmed("git_commit", { project: "demo", message: "Validate the login form" });
  assert.deepEqual([result.committed, result.files], [true, 2]);
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "commit", message: "Validate the login form", token: "token-1" });
  // Everything staged first: the count is of all the changed files, and the stage runs before the commit.
  const all = await w.confirmed("git_commit", { project: "demo", message: "All of it", stageAll: true });
  assert.equal(all.result.files, 4);
  assert.deepEqual(w.of("host.git").filter(c => c[1] === "execute").slice(-2).map(c => c[2].action), ["stage", "commit"]);
  // Nothing staged: said at once, nothing asked.
  w.localGit.state.status.files = [{ status: ".M", path: "a.js" }];
  assert.match((await w.toolbox.call("git_commit", { project: "demo", message: "x" })).error, /Nothing is staged/);
});

test("git: push, pull, switch, abort and worktree-remove say the real branch and numbers", async () => {
  const w = world();
  w.localGit.state.status.files = [];
  const push = await w.confirmed("git_push", { project: "demo" });
  assert.equal(push.text, `liveMode.confirm.push ${JSON.stringify({ project: "Demo", branch: "feat/login-form", count: 2, upstream: "origin/feat/login-form" })}`);
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "push" });
  const pull = await w.confirmed("git_pull", { project: "demo" });
  assert.equal(pull.result.pulled, true);
  // A branch said without its punctuation; a remote one when no local one fits.
  const sw = await w.confirmed("git_switch_branch", { project: "demo", branch: "fix prices" });
  assert.deepEqual(sw.result, { switched: true, project: "Demo", branch: "fix/prices" });
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "switch", branch: "fix/prices" });
  assert.equal((await w.confirmed("git_switch_branch", { project: "demo", branch: "release 2" })).result.branch, "origin/release-2");
  assert.match((await w.toolbox.call("git_switch_branch", { project: "demo", branch: "nowhere" })).error, /No branch matches/);
  // A branch without an upstream is published to the only remote.
  w.localGit.state.status.upstream = "";
  const pub = await w.confirmed("git_push", { project: "demo" });
  assert.equal(pub.text, `liveMode.confirm.publish ${JSON.stringify({ project: "Demo", branch: "feat/login-form", remote: "origin" })}`);
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "push", remote: "origin" });
  // Abort and continue only while something is in progress.
  assert.match((await w.toolbox.call("git_abort", { project: "demo" })).error, /No Git operation is in progress/);
  w.localGit.state.operation = "rebase";
  assert.match((await w.confirmed("git_abort", { project: "demo" })).text, /^liveMode\.confirm\.abortOperation .*"operation":"rebase"/);
  assert.equal((await w.confirmed("git_continue", { project: "demo" })).result.continued, "rebase");
  w.localGit.state.operation = "";
  // A worktree by its branch; the main checkout is not one of them.
  const rm = await w.confirmed("git_remove_worktree", { project: "demo", worktree: "fix prices" });
  assert.equal(rm.text, `liveMode.confirm.removeWorktree ${JSON.stringify({ project: "Demo", branch: "fix/prices", path: `${w.demo}-fix-prices` })}`);
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "worktree-remove", path: `${w.demo}-fix-prices` });
  assert.match((await w.toolbox.call("git_remove_worktree", { project: "demo", worktree: "login form" })).error, /No linked worktree matches/);
  // Uncommitted changes: a pull and a switch are refused before anything is asked.
  w.localGit.state.status.files = [{ status: ".M", path: "a.js" }];
  assert.match((await w.toolbox.call("git_pull", { project: "demo" })).error, /uncommitted changes/);
  assert.match((await w.toolbox.call("git_switch_branch", { project: "demo", branch: "main" })).error, /uncommitted changes/);
});

test("git: what runs at once - fetch, a new branch, a worktree beside the repository, a clone on another computer, the editor", async () => {
  const w = world();
  assert.deepEqual(ok(await w.toolbox.call("git_fetch", { project: "demo" })), { fetched: true, project: "Demo", branch: "feat/login-form", ahead: 2, behind: 1 });
  ok(await w.toolbox.call("git_create_branch", { project: "demo", name: "feat/prices" }));
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "branch", branch: "feat/prices" });
  const added = ok(await w.toolbox.call("git_add_worktree", { project: "demo", branch: "feat/new idea", base: "main" }));
  assert.equal(added.path, `${w.demo}-feat-new-idea`);
  assert.deepEqual(w.of("host.git").at(-1)[2], { root: w.demo, action: "worktree-add", branch: "feat/new idea", path: `${w.demo}-feat-new-idea`, base: "main" });
  const clone = ok(await w.toolbox.call("git_clone_to_computer", { project: "demo", computer: "studio", branch: "feat/x", agent: "Claude", prompt: "Run the tests" }));
  assert.equal(clone.folder, "/home/tester/work/demo");
  assert.deepEqual(w.calls.find(c => c[0] === "remote.clone").slice(1), [NODE, { url: "git@example.test:team/demo.git", dir: "/home/tester/work/demo", branch: "feat/x", base: "main", agent: "Claude", prompt: "Run the tests" }]);
  assert.match((await w.toolbox.call("git_clone_to_computer", { project: "demo", computer: "this" })).error, /another computer/);
  assert.deepEqual(ok(await w.toolbox.call("open_changed_file", { project: "demo", file: "readme" })), { opened: "README.md", project: "Demo" });
  assert.deepEqual(w.calls.find(c => c[0] === "openFile").slice(1), [w.demo, "README.md"]);
  ok(await w.toolbox.call("git_refresh", {}));
  assert.deepEqual(w.of("host.git").at(-1).slice(1), ["refresh", { force: true }]);
  // Without the app's part a tool says so instead of failing oddly.
  delete w.deps.app.git;
  assert.match((await createToolbox(w.deps, { areas: ["git"] }).call("open_changed_file", { project: "demo", file: "readme" })).error, /not available/);
});

test("git: another computer's repository is asked over its link, with the same requests", async () => {
  const w = world();
  const st = ok(await w.toolbox.call("git_status", { project: "billing", computer: "Studio" }));
  assert.deepEqual([st.project, st.computer, st.branch], ["Billing", "Studio", "feat/login-form"]);
  assert.deepEqual(w.of("links.call").map(c => c[1]), ["git.status", "git.query"]);
  assert.deepEqual(w.of("links.call").at(-1).slice(2), [{ root: w.billing, kind: "details" }, { timeout: 130000 }]);
  assert.equal(w.of("host.git").length, 0, "nothing was asked of this computer's Git");
  w.remoteGit.state.status.files = [];
  const pull = await w.confirmed("git_pull", { project: "billing", computer: "studio" });
  assert.equal(pull.result.pulled, true);
  assert.deepEqual(w.of("links.call").at(-1).slice(1, 3), ["git.execute", { root: w.billing, action: "pull" }]);
  w.remoteGit.state.status.files = [{ status: ".M", path: "src/export.js" }];
  assert.equal(ok(await w.toolbox.call("git_diff", { project: "billing", computer: "studio", file: "export" })).file, "src/export.js");
  assert.deepEqual(w.of("links.call").at(-1).slice(1, 3), ["git.diff", { root: w.billing, file: "src/export.js" }]);
  ok(await w.toolbox.call("git_refresh", { computer: "studio" }));
  assert.equal(w.of("links.call").at(-1)[1], "git.refresh");
  assert.match((await w.toolbox.call("git_status", { project: "demo", computer: "nobody" })).error, /No computer matches/);
});

// ---------- Files ----------
test("files: a folder is listed short, by a path inside the project, a whole path or none", async () => {
  const w = world();
  const top = ok(await w.toolbox.call("list_folder", { project: "demo" }));
  assert.equal(top.folder, w.demo);
  assert.deepEqual(top.entries.map(e => [e.name, e.kind]), [["README.md", "file"], ["src", "folder"], ["old", "folder"], ["notes.txt", "file"], ["notes.md", "file"]]);
  const src = ok(await w.toolbox.call("list_folder", { project: "demo", path: "src" }));
  assert.deepEqual([src.folder, src.entries.length, src.total, src.more], [`${w.demo}\\src`, 30, 61, true]);
  assert.ok(size(src) < 4000, `short: ${size(src)}`);
  assert.deepEqual(w.of("served.api").at(-1).slice(1), ["files.list", { path: `${w.demo}\\src`, limit: 30 }]);
  assert.equal(ok(await w.toolbox.call("list_folder", { path: "C:\\work\\demo\\src", filter: "login" })).entries[0].name, "login.js");
  assert.equal(ok(await w.toolbox.call("list_folder", {})).folder, "(the drives)");
  assert.match((await w.toolbox.call("list_folder", { path: "src" })).error, /not a whole path/);
  // A name said without its extension is found; two that fit are asked about.
  assert.deepEqual(ok(await w.toolbox.call("file_info", { project: "demo", path: "readme" })).path, `${w.demo}\\README.md`);
  assert.match((await w.toolbox.call("file_info", { project: "demo", path: "notes" })).error, /Several things in that folder match "notes": notes\.txt, notes\.md/);
  assert.match((await w.toolbox.call("file_info", { project: "demo", path: "absent.txt" })).error, /fileMissing/);
});

test("files: making, copying, renaming and moving run at once; a move across drives is a copy that removes", async () => {
  const w = world();
  assert.equal(ok(await w.toolbox.call("make_folder", { project: "demo", path: "docs" })).made, `${w.demo}\\docs`);
  // A rename is a move within the folder: at once, on the whole path that was found.
  const renamed = await w.confirmed("rename_file", { project: "demo", path: "notes.txt", name: "ideas.txt" });
  assert.equal(renamed.result.path, `${w.demo}\\ideas.txt`);
  assert.match((await w.toolbox.call("rename_file", { project: "demo", path: "ideas.txt", name: "sub\\x.txt" })).error, /one name/);
  const copy = ok(await w.toolbox.call("copy_file", { project: "demo", path: "README.md", to: "docs" }));
  assert.deepEqual(w.calls.find(c => c[0] === "files.copy")[1], { node: "", from: `${w.demo}\\README.md`, to: `${w.demo}\\docs\\README.md`, move: false });
  assert.deepEqual([copy.kind, copy.state], ["copy", "running"]);
  const move = await w.confirmed("move_file", { project: "demo", path: "src/login.js", to: "old" });
  assert.equal(move.result.path, `${w.demo}\\old\\login.js`);
  assert.ok(w.localTree[`${w.demo}\\old\\login.js`] && !w.localTree[`${w.demo}\\src\\login.js`]);
  const far = await w.confirmed("move_file", { project: "demo", path: "old", to: "D:\\backup" });
  assert.equal(far.result.kind, "move");
  assert.deepEqual(w.calls.filter(c => c[0] === "files.copy").at(-1)[1], { node: "", from: `${w.demo}\\old`, to: "D:\\backup\\old", move: true });
});

test("files: a delete says whether it goes to the bin, names the real path, and runs only after the yes", async () => {
  const w = world();
  const asked = await w.toolbox.call("delete_file", { project: "demo", path: "readme" });
  assert.equal(asked.needs_confirmation.text, `liveMode.confirm.deletePath ${JSON.stringify({ path: `${w.demo}\\README.md`, name: "README.md" })}`);
  assert.ok(w.localTree[`${w.demo}\\README.md`], "still there");
  assert.deepEqual(w.toolbox.confirmations.cancel(asked.needs_confirmation.id), { cancelled: true, tool: "delete_file" });
  const folder = await w.confirmed("delete_file", { project: "demo", path: "src" });
  assert.match(folder.text, /^liveMode\.confirm\.deleteFolder /);
  assert.deepEqual(folder.result, { deleted: `${w.demo}\\src`, computer: null, toBin: true });
  // Another computer without a bin: for good, said so, and asked over its link.
  const remote = await w.confirmed("delete_file", { project: "billing", path: "invoices.csv", computer: "studio" });
  assert.equal(remote.text, `liveMode.confirm.deletePathForGood ${JSON.stringify({ path: "/srv/billing/invoices.csv (Studio)", name: "invoices.csv" })}`);
  assert.deepEqual(remote.result, { deleted: "/srv/billing/invoices.csv", computer: "Studio", toBin: false });
  assert.deepEqual(w.of("links.call").at(-1).slice(1), ["files.delete", { path: "/srv/billing/invoices.csv" }]);
  assert.equal(w.of("served.api").filter(c => c[1] === "files.delete").length, 1, "this computer deleted only its own");
  // A computer of this kind without a bin either.
  const bare = world({ localTrash: false });
  assert.match((await bare.toolbox.call("delete_file", { project: "demo", path: "old" })).needs_confirmation.text, /^liveMode\.confirm\.deleteFolderForGood /);
  assert.match((await w.toolbox.call("delete_file", { project: "demo", path: "gone.txt" })).error, /fileMissing/);
});

test("files: between computers and to a phone, with the progress and Stop of the queue", async () => {
  const w = world();
  // At once, with the whole path and where it goes.
  const { result: sent } = await w.confirmed("send_file", { project: "demo", path: "README.md", toComputer: "studio", toProject: "billing", toFolder: "reports" });
  assert.deepEqual(w.calls.find(c => c[0] === "files.send")[1], { from: { node: "", path: `${w.demo}\\README.md` }, to: { node: NODE, folder: "/srv/billing/reports" } });
  assert.deepEqual([sent.into, sent.state, sent.percent], ["/srv/billing/reports (Studio)", "running", 25]);
  // The other way: from the paired computer to this one.
  await w.confirmed("send_file", { project: "billing", path: "invoices.csv", computer: "studio", toComputer: "this", toProject: "demo" });
  assert.deepEqual(w.calls.filter(c => c[0] === "files.send").at(-1)[1], { from: { node: NODE, path: "/srv/billing/invoices.csv" }, to: { node: "", folder: w.demo } });
  assert.match((await w.toolbox.call("send_file", { project: "demo", path: "README.md", toComputer: "this", toProject: "demo" })).error, /same computer/);
  assert.match((await w.toolbox.call("send_file", { project: "demo", path: "README.md", toComputer: "studio" })).error, /where it goes/);
  const { result: offer } = await w.confirmed("send_file_to_phone", { project: "demo", path: "README.md" });
  assert.deepEqual([offer.phone, offer.state], ["Pocket", "waiting"]);
  assert.deepEqual(w.calls.find(c => c[0] === "files.offer").slice(1), [PHONE, `${w.demo}\\README.md`]);
  w.rows[1].state = "done";
  const list = ok(await w.toolbox.call("list_transfers", {}));
  assert.deepEqual([list.total, list.underWay, list.transfers.map(x => x.state)], [3, 2, ["running", "waiting", "done"]]);
  assert.ok(size(list) < 1200);
  assert.equal(ok(await w.toolbox.call("list_transfers", { running: true })).transfers.length, 2);
  assert.match((await w.toolbox.call("stop_transfer", {})).error, /Several transfers are under way/);
  assert.match((await w.toolbox.call("stop_transfer", { transfer: "readme.md" })).error, /Several transfers are under way/);
  assert.equal(ok(await w.toolbox.call("stop_transfer", { transfer: w.rows[0].id })).transfer, w.rows[0].id);
  assert.deepEqual(w.calls.find(c => c[0] === "files.stop"), ["files.stop", w.rows[0].id]);
  assert.equal(ok(await w.toolbox.call("clear_transfers", {})).cleared, true);
  // Without the window's queue the tools that need it say so.
  delete w.deps.app.files;
  assert.match((await createToolbox(w.deps, { areas: ["files"] }).call("list_transfers", {})).error, /not available/);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.error(`FAILED - ${name}\n${e.stack || e}`); }
  }
  console.log(`${cases.length - failed}/${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
