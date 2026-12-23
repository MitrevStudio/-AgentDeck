// Live Mode tools: Git, as the Git panel has it (host/git-status.js, host/git-actions.js) - a project's status, its
// changed files, what changed in them, the log, a commit, the branches and the worktrees; staging, committing with a
// spoken message, push, pull, fetch, switching and making a branch, continuing or aborting an operation, adding and
// removing a worktree, and the project cloned on another computer. On this computer the calls are the host's own
// (deps.host.git.query / execute / diff), on a paired one the same over its link ("git.query", "git.execute",
// "git.diff", "git.shown", "git.status").
//
// A repository is named by its project (find.project): the status tells which repository the project's folder is in.
// A file and a branch are named as they were said: a part of the name will do, and a name said without its "/" and
// "-" is still found.
//
// Asked first (risk "confirm"), in words made here from the repository as it is now: push, aborting an operation,
// removing a worktree. Commit, pull, switching the branch and continuing run at once. The app has no "discard
// changes", so neither has this file.
//
// What a tool acts on is read once (resolve) and kept: the repository's root, the branch and its upstream,
// the very files a commit takes (with a digest of the list, and for staged files the host's token of the staged
// patch), the exact branch or worktree. The tool acts on that record and first reads the repository
// again: a branch that changed, a list of files that is not the one shown, new commits to push - and nothing is done.
const crypto = require("node:crypto");
const { obj } = require("./index");
const { normPath } = require("../../shared/util");

const COMPUTER = { type: "string", maxLength: 80, description: "The name of a paired computer; omit for this computer" };
const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "A project's name (a part of it will do) or its path, from list_projects" };
const FILE = { type: "string", minLength: 1, maxLength: 4096, description: "A changed file: its path in the repository, its name, or a part of it" };
const BRANCH = { type: "string", minLength: 1, maxLength: 200, description: "A branch's name, or a part of it, from git_branches" };
const AGENTS = ["Claude", "Codex", "OpenCode"];
const GIT_TIMEOUT = { timeout: 130000 }; // as the window's own git:query / git:execute (main.js)
const COUNTED = 10;                      // files whose lines are counted in a summary of everything: each is three gits

const clip = (s, n) => { const f = String(s ?? "").trim(); return f.length > n ? f.slice(0, n - 1) + "…" : f; };
const clampInt = (v, min, max, fallback) => (Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
const squash = s => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const baseOf = p => String(p).split(/[\\/]/).filter(Boolean).pop() || String(p);
// A changed file's two letters (git status --porcelain=v2) in a word.
function stateOf(xy) {
  if (xy === "??") return "untracked";
  if (/U/.test(xy) || xy === "AA" || xy === "DD") return "conflict";
  const staged = xy[0] !== ".", changed = xy[1] !== ".";
  return staged && changed ? "staged, changed again" : staged ? "staged" : "changed";
}
const isStaged = f => f.status !== "??" && f.status[0] !== "." && stateOf(f.status) !== "conflict";
const isUnstaged = f => f.status === "??" || f.status[1] !== "." || stateOf(f.status) === "conflict";
// The lines a patch adds and removes.
function countLines(patch) {
  let added = 0, removed = 0;
  for (const line of String(patch || "").split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}
// The files of a patch of several, each with its lines.
function filesOfPatch(patch) {
  const out = [];
  for (const part of String(patch || "").split(/^diff --git /m).slice(1)) {
    const name = /^a\/(.*?) b\/(.*)$/m.exec(part.split("\n")[0]);
    out.push({ file: name ? name[2] : part.split("\n")[0], ...countLines(part.slice(part.indexOf("\n") + 1)) });
  }
  return out;
}
// One of `names` by what was said: the name itself, then whatever the tests allow. Several -> an error that lists them.
function pickName(names, said, what, tests) {
  for (const fits of tests) {
    const hits = names.filter(fits);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`Several ${what}s match "${said}": ${hits.slice(0, 8).join(", ")}. Ask the user which one.`);
  }
  return null;
}

module.exports = deps => {
  const { find, app, t } = deps;
  const nodeOf = computer => (computer === undefined ? "" : find.computer(computer));
  const call = (r, method, params) => {
    if (r.node) return deps.links.call(r.node, `git.${method}`, params, GIT_TIMEOUT);
    const fn = deps.host.git?.[method];
    if (!fn) throw new Error("Git is not available.");
    return fn(params);
  };
  // What the computer knows of its repositories: { dirs: folder -> repository, repos, unchecked, missing }.
  async function snapshot(node, shown) {
    if (!node) return shown ? deps.host.git.refresh({ reason: "page", shown: [shown] }) : deps.host.git.get();
    if (shown) await deps.links.call(node, "git.shown", { dirs: [shown] });
    else {
      const known = app?.remote?.nodes?.().find(n => n.id === node)?.git;
      if (known?.repos) return known;
    }
    return deps.links.call(node, "git.status");
  }
  // The repository a project is in: { node, p (the project), root, name (as it is said to the user) }. One whose
  // status was never asked for (git-status.js "unchecked") is asked about first: an action takes only a known one.
  async function repoOf(project, computer) {
    const node = nodeOf(computer);
    const p = await find.project(project, node);
    const at = snap => { const key = snap?.dirs?.[normPath(p.path)]; return key ? snap.repos?.[key] : null; };
    let snap = await snapshot(node), repo = at(snap);
    if (!repo) { snap = await snapshot(node, p.path); repo = at(snap); }
    if (snap?.missing) throw new Error("Git is not installed on that computer.");
    if (!repo) throw new Error(`${p.name} is not a Git repository.`);
    if (repo.error) throw new Error(`Git failed in ${p.name}: ${clip(repo.error, 200)}`);
    return { node, p, root: repo.root, name: node ? `${p.name} (${find.nodeName(node)})` : p.name };
  }
  const details = r => call(r, "query", { root: r.root, kind: "details" });
  const execute = (r, action, more = {}) => call(r, "execute", { root: r.root, action, ...more });
  const said = out => clip(out?.output || out?.messages || "", 300) || undefined;
  const branchOf = st => (st.detached ? `detached at ${String(st.oid || "").slice(0, 7)}` : st.branch || "(no branch)");
  // A changed file by what was said -> its entry of the status.
  function fileOf(st, name) {
    const q = String(name).trim().replace(/\\/g, "/"), low = q.toLowerCase(), sq = squash(q);
    const paths = st.files.map(f => f.path);
    const hit = pickName(paths, name, "changed file", [x => x === q, x => x.toLowerCase() === low, x => baseOf(x).toLowerCase() === low,
      x => baseOf(x).toLowerCase().replace(/\.[^.]+$/, "") === low, x => x.toLowerCase().includes(low), x => sq.length > 2 && squash(x).includes(sq)]);
    if (!hit) throw new Error(`No changed file matches "${name}". git_changes lists them.`);
    return st.files.find(f => f.path === hit);
  }
  // A branch by what was said: a local one first, then a remote one. -> { name, remote }.
  function branchIn(d, name) {
    const q = String(name).trim(), low = q.toLowerCase(), sq = squash(q);
    const isRemote = b => (d.remotes || []).some(r => b === r || b.startsWith(r + "/"));
    const tests = [x => x === q, x => x.toLowerCase() === low, x => squash(x) === sq, x => sq.length > 2 && squash(x).includes(sq)];
    const local = (d.branches || []).filter(b => !isRemote(b)), far = (d.branches || []).filter(b => isRemote(b) && !(d.remotes || []).includes(b));
    const hit = pickName(local, name, "branch", tests);
    if (hit) return { name: hit, remote: false };
    const other = pickName(far, name, "branch", tests);
    if (other) return { name: other, remote: true };
    throw new Error(`No branch matches "${name}". Branches: ${local.slice(0, 20).join(", ") || "none"}.`);
  }
  // A linked worktree by its branch, its folder or a part of either.
  function worktreeIn(d, name) {
    const trees = (d.worktrees || []).slice(1), q = String(name).trim(), sq = squash(q);
    const by = fits => trees.filter(fits);
    for (const fits of [w => w.path === q || normPath(w.path) === normPath(q), w => w.branch === q, w => squash(w.branch) === sq || squash(baseOf(w.path)) === sq,
      w => sq.length > 2 && (squash(w.branch).includes(sq) || squash(baseOf(w.path)).includes(sq))]) {
      const hits = by(fits);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`Several worktrees match "${name}": ${hits.map(w => w.branch || w.path).join(", ")}. Ask the user which one.`);
    }
    throw new Error(`No linked worktree matches "${name}". git_worktrees lists them.`);
  }
  const mustBeClean = d => { if (d.status.files.length || d.operation) throw new Error("There are uncommitted changes or an unfinished Git operation there. Commit them or finish the operation first."); };
  // The remote a push goes to when the branch has no upstream yet.
  function remoteFor(d, remote) {
    const list = d.remotes || [];
    if (remote !== undefined) {
      const hit = list.find(r => r === remote) || list.find(r => r.toLowerCase() === String(remote).toLowerCase());
      if (!hit) throw new Error(`There is no remote "${remote}". Remotes: ${list.join(", ") || "none"}.`);
      return hit;
    }
    if (list.length === 1) return list[0];
    if (!list.length) throw new Error("That repository has no remote to push to.");
    throw new Error(`The branch has no upstream yet. Ask the user which remote to publish it to: ${list.join(", ")}.`);
  }
  const pushable = d => { if (d.status.detached || d.status.initial) throw new Error("There is no branch with commits to push."); };
  const operationOf = d => { if (!d.operation) throw new Error("No Git operation is in progress there."); return d.operation; };
  // ---------- what a confirmation keeps, and that it is still so ----------
  // The repository of a confirmation: by its root on its computer, never by the project's spoken name again.
  const repoRecord = r => ({ node: r.node, root: r.root, project: r.p.name, name: r.name });
  function repoFrom(rec) {
    if (!rec || typeof rec.root !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
    return { node: rec.node, root: rec.root, p: { name: rec.project }, name: rec.name };
  }
  // The files a commit takes (every changed one with stageAll, else the staged ones), and a short digest of that list.
  const commitFiles = (st, stageAll) => (stageAll ? st.files : st.files.filter(isStaged));
  const digestOf = files => crypto.createHash("sha256").update(files.map(f => `${f.path}\0${f.status}`).sort().join("\n")).digest("hex").slice(0, 12);
  const changed = what => new Error(`${what} Nothing was done: tell the user what changed and ask anew.`);
  // The repository read again right before acting: on the branch the user was asked about.
  async function again(rec) {
    const r = repoFrom(rec), d = await details(r);
    if (rec.branch !== undefined && branchOf(d.status) !== rec.branch) throw changed(`${rec.project} is on ${branchOf(d.status)} now, not on ${rec.branch} as when the user was asked.`);
    return { r, d };
  }

  return [
    { name: "git_status", area: "git", risk: "read", returnsUntrusted: "names", source: "git",
      description: "The Git state of a project: its branch, how many commits it is ahead of and behind its upstream (as of the last fetch), how many files are staged, changed, untracked and in conflict, and an operation in progress (merge, rebase, cherry-pick, revert).",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async run({ project, computer }) {
        const r = await repoOf(project, computer), d = await details(r), st = d.status;
        return { project: r.p.name, computer: r.node ? find.nodeName(r.node) : null, branch: branchOf(st), upstream: st.upstream || null, ahead: st.ahead, behind: st.behind,
          changedFiles: st.fileCount ?? st.files.length, staged: st.staged, unstaged: st.unstaged, untracked: st.untracked, conflicts: st.conflicts,
          operation: d.operation || null, clean: !st.files.length && !d.operation };
      } },
    { name: "git_changes", area: "git", risk: "read", returnsUntrusted: true, source: "git",
      description: "The changed files of a project, each with its state: staged, changed, staged and changed again, untracked or conflict.",
      parameters: obj({ project: PROJECT, computer: COMPUTER, limit: { type: "integer", minimum: 1, maximum: 200, description: "At most this many files (default 30)" } }, ["project"]),
      async run({ project, computer, limit }) {
        const r = await repoOf(project, computer), st = (await details(r)).status, n = clampInt(limit, 1, 200, 30);
        return { project: r.p.name, branch: branchOf(st), total: st.fileCount ?? st.files.length,
          files: st.files.slice(0, n).map(f => ({ file: f.path, state: stateOf(f.status), renamedFrom: f.original || undefined })), more: st.files.length > n || undefined };
      } },
    { name: "git_diff", area: "git", risk: "read", returnsUntrusted: true, source: "git",
      description: "What changed: for one changed file, or for all of them, the names with the lines added and removed - a summary to tell the user, not the diff. The diff's text comes only with max (that many characters at most), when the user asks to hear or see the changes themselves.",
      parameters: obj({ project: PROJECT, file: FILE, max: { type: "integer", minimum: 200, maximum: 16000, description: "Include the diff's text, at most this many characters" }, computer: COMPUTER }, ["project"]),
      maxResultBytes: 72 * 1024,
      async run({ project, file, max, computer }) {
        const r = await repoOf(project, computer), st = (await details(r)).status;
        const one = async f => {
          const d = await call(r, "diff", { root: r.root, file: f.path });
          const text = [d.staged, d.unstaged, d.untracked].filter(Boolean).join("\n");
          return { row: { file: f.path, state: stateOf(f.status), ...countLines(text), binary: d.binary || undefined, tooLarge: d.tooLarge || undefined }, text };
        };
        if (file !== undefined) {
          const { row, text } = await one(fileOf(st, file));
          return max ? { ...row, diff: clip(text, max) } : row;
        }
        const files = [];
        let text = "";
        for (const f of st.files.slice(0, COUNTED)) {
          const x = await one(f);
          files.push(x.row);
          if (max && text.length < max) text += `--- ${f.path}\n${x.text}\n`;
        }
        const rest = st.files.slice(COUNTED, COUNTED + 40).map(f => ({ file: f.path, state: stateOf(f.status) }));
        return { project: r.p.name, total: st.fileCount ?? st.files.length, added: files.reduce((n, x) => n + x.added, 0), removed: files.reduce((n, x) => n + x.removed, 0),
          files, notCounted: rest.length ? rest : undefined, note: st.files.length > COUNTED ? `The lines are counted for the first ${COUNTED} files only; ask about one file for the others.` : undefined,
          diff: max ? clip(text, max) : undefined };
      } },
    { name: "git_log", area: "git", risk: "read", returnsUntrusted: true, source: "git",
      description: "The last commits of a project's current branch: short id, author, date and subject.",
      parameters: obj({ project: PROJECT, computer: COMPUTER, limit: { type: "integer", minimum: 1, maximum: 50, description: "At most this many commits (default 10)" }, skip: { type: "integer", minimum: 0, maximum: 100000, description: "Leave out this many of the newest" } }, ["project"]),
      async run({ project, computer, limit, skip }) {
        const r = await repoOf(project, computer);
        const h = await call(r, "query", { root: r.root, kind: "history", skip: skip || 0 });
        return { project: r.p.name, commits: (h.commits || []).slice(0, clampInt(limit, 1, 50, 10)).map(c => ({ commit: c.oid.slice(0, 10), author: c.author, date: c.date, subject: clip(c.subject, 160) })) };
      } },
    { name: "git_show_commit", area: "git", risk: "read", returnsUntrusted: true, source: "git",
      description: "One commit of a project: the files it changed with the lines added and removed. commit: its id from git_log (the first characters will do) or a part of its subject. The patch's text comes only with max.",
      parameters: obj({ project: PROJECT, commit: { type: "string", minLength: 1, maxLength: 200 }, max: { type: "integer", minimum: 200, maximum: 16000, description: "Include the patch's text, at most this many characters" }, computer: COMPUTER }, ["project", "commit"]),
      maxResultBytes: 72 * 1024,
      async run({ project, commit, max, computer }) {
        const r = await repoOf(project, computer), q = commit.trim().toLowerCase();
        let c = /^[a-f0-9]{40,64}$/.test(q) ? { oid: q } : null;
        if (!c) {
          const list = (await call(r, "query", { root: r.root, kind: "history", skip: 0 })).commits || [];
          const hits = /^[a-f0-9]{4,}$/.test(q) ? list.filter(x => x.oid.startsWith(q)) : list.filter(x => x.subject.toLowerCase().includes(q));
          if (hits.length > 1) throw new Error(`Several commits match "${commit}": ${hits.slice(0, 6).map(x => `${x.oid.slice(0, 10)} ${clip(x.subject, 60)}`).join("; ")}. Ask the user which one.`);
          if (!hits.length) throw new Error(`No commit among the last 50 matches "${commit}". git_log lists them.`);
          c = hits[0];
        }
        const { patch } = await call(r, "query", { root: r.root, kind: "commit", oid: c.oid });
        const files = filesOfPatch(patch);
        return { commit: c.oid.slice(0, 10), subject: c.subject ? clip(c.subject, 160) : undefined, author: c.author, date: c.date, total: files.length, files: files.slice(0, 40),
          patch: max ? clip(patch, max) : undefined };
      } },
    { name: "git_compare", area: "git", risk: "read", returnsUntrusted: true, source: "git",
      description: "What the project's current branch changed since it left another branch (its base, such as main): the files, with the lines added and removed in all.",
      parameters: obj({ project: PROJECT, base: BRANCH, computer: COMPUTER }, ["project", "base"]),
      async run({ project, base, computer }) {
        const r = await repoOf(project, computer), d = await details(r), b = branchIn(d, base);
        const c = await call(r, "query", { root: r.root, kind: "compare", base: b.name });
        return { project: r.p.name, branch: branchOf(d.status), base: b.name, total: (c.files || []).length, ...countLines(c.patch), files: (c.files || []).slice(0, 40) };
      } },
    { name: "git_branches", area: "git", risk: "read", returnsUntrusted: "names", source: "git",
      description: "The branches of a project: the current one, the local ones, those of its remotes, and the remotes.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async run({ project, computer }) {
        const r = await repoOf(project, computer), d = await details(r);
        const isRemote = b => (d.remotes || []).some(x => b === x || b.startsWith(x + "/"));
        const local = d.branches.filter(b => !isRemote(b)), far = d.branches.filter(b => isRemote(b) && !d.remotes.includes(b));
        return { project: r.p.name, current: branchOf(d.status), local: local.slice(0, 60), remote: far.slice(0, 60), remotes: d.remotes, more: local.length > 60 || far.length > 60 || undefined };
      } },
    { name: "git_worktrees", area: "git", risk: "read", returnsUntrusted: "names", source: "git",
      description: "The worktrees of a project's repository: each one's folder and branch, and how many sessions and terminals are in it. The first is the main checkout.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async run({ project, computer }) {
        const r = await repoOf(project, computer), d = await details(r);
        return { project: r.p.name, worktrees: (d.worktrees || []).map((w, i) => ({ path: w.path, branch: w.branch || (w.detached ? "(detached)" : null), main: i === 0 || undefined,
          locked: w.locked || undefined, sessions: (w.sessions || []).length, running: (w.active || []).length })) };
      } },
    { name: "git_refresh", area: "git", risk: "act", returnsUntrusted: false,
      description: "Asks Git anew about every listed repository of a computer (the Git panel's Refresh). The other git_ tools read a project's state fresh by themselves; this is for the user's own \"refresh\".",
      parameters: obj({ computer: COMPUTER }),
      async run({ computer }) {
        const node = nodeOf(computer);
        const snap = node ? await deps.links.call(node, "git.refresh") : await deps.host.git.refresh({ force: true });
        return { refreshed: true, repositories: Object.keys(snap?.repos || {}).length };
      } },
    { name: "git_stage", area: "git", risk: "act", returnsUntrusted: false,
      description: "Stages changed files of a project for the next commit: the named ones, or all of them (all: true).",
      parameters: obj({ project: PROJECT, files: { type: "array", minItems: 1, maxItems: 200, items: FILE }, all: { type: "boolean", description: "Every changed file" }, computer: COMPUTER }, ["project"]),
      async run({ project, files, all, computer }) {
        const r = await repoOf(project, computer), st = (await details(r)).status;
        if (all && st.filesTruncated) throw new Error(`There are ${st.fileCount ?? "too many"} changed files there, too many to list safely, so they cannot all be staged from here. Use the Git panel or a terminal.`);
        const list = all ? st.files.filter(isUnstaged).map(f => f.path) : (files || []).map(f => fileOf(st, f).path);
        if (!list.length) throw new Error(all ? "There is nothing to stage there." : "Name the files to stage, or pass all: true.");
        await execute(r, "stage", { files: [...new Set(list)] });
        return { staged: list.length, files: list.slice(0, 20), project: r.p.name };
      } },
    { name: "git_unstage", area: "git", risk: "act", returnsUntrusted: false,
      description: "Takes files out of the next commit (the changes stay in the files): the named ones, or all the staged ones (all: true).",
      parameters: obj({ project: PROJECT, files: { type: "array", minItems: 1, maxItems: 200, items: FILE }, all: { type: "boolean", description: "Every staged file" }, computer: COMPUTER }, ["project"]),
      async run({ project, files, all, computer }) {
        const r = await repoOf(project, computer), st = (await details(r)).status;
        const list = all ? st.files.filter(isStaged).map(f => f.path) : (files || []).map(f => fileOf(st, f).path);
        if (!list.length) throw new Error(all ? "Nothing is staged there." : "Name the files to unstage, or pass all: true.");
        await execute(r, "unstage", { files: [...new Set(list)] });
        return { unstaged: list.length, files: list.slice(0, 20), project: r.p.name };
      } },
    { name: "git_commit", area: "git", risk: "act", returnsUntrusted: true, source: "git",
      description: "Commits the staged changes of a project with the message the user gave (in their words; write it as a commit subject). stageAll: true stages every changed file first. Only what is staged is committed.",
      parameters: obj({ project: PROJECT, message: { type: "string", minLength: 1, maxLength: 5000, description: "The commit message" }, stageAll: { type: "boolean", description: "Stage every changed file first" }, computer: COMPUTER }, ["project", "message"]),
      async resolve({ project, message, stageAll, computer }) {
        const r = await repoOf(project, computer), st = (await details(r)).status;
        if (!message.trim()) throw new Error("message must not be empty.");
        if (st.conflicts) throw new Error("There are conflicts there. They must be resolved before a commit.");
        // The host lists at most a few thousand files (filesTruncated past that): "every changed file" would then be
        // only the listed ones, so it is not offered - the user stages them in the Git panel or a terminal.
        if (stageAll === true && st.filesTruncated) throw new Error(`There are ${st.fileCount ?? "too many"} changed files there, too many to list safely, so they cannot all be staged from here. Use the Git panel or a terminal to stage them first, then commit what is staged.`);
        const files = commitFiles(st, stageAll === true);
        if (!files.length && !(st.filesTruncated && st.staged > 0)) throw new Error(stageAll ? "There is nothing to commit there." : "Nothing is staged there. git_stage stages files, or pass stageAll: true.");
        // The staged patch as the user is asked about it: the host commits only that very patch (its token), which
        // is the complete staged set even when the list is cut short - so the count is the host's full counter and
        // the token is checked again before the commit. With stageAll nothing is staged yet, so the list (complete:
        // a cut list is refused above) is what is kept.
        const token = stageAll ? "" : (await call(r, "query", { root: r.root, kind: "preview" }))?.token || "";
        const count = !stageAll && st.filesTruncated ? Math.max(st.staged || 0, files.length) : files.length;
        return { ...repoRecord(r), branch: branchOf(st), stageAll: stageAll === true, files: files.map(f => f.path), count, digest: digestOf(files), token };
      },
      async run({ message }, _ctx, rec) {
        const { r, d } = await again(rec), now = commitFiles(d.status, rec.stageAll);
        if (digestOf(now) !== rec.digest || (rec.stageAll && d.status.filesTruncated)) throw changed(`The changes in ${rec.project} are not the ones the user was asked about (${rec.count} files then, ${now.length} now, or other files).`);
        let token = rec.token;
        // The whole staged patch, past the listed files too: the same token as when the user was asked.
        if (!rec.stageAll && (await call(r, "query", { root: r.root, kind: "preview" }))?.token !== rec.token) throw changed(`The staged changes in ${rec.project} are not the ones the user was asked about.`);
        if (rec.stageAll) {
          // The files that were shown, and no others.
          const open = d.status.files.filter(isUnstaged).map(f => f.path);
          if (open.length) await execute(r, "stage", { files: open });
          token = (await call(r, "query", { root: r.root, kind: "preview" }))?.token;
        }
        // The commit is of the staged patch the token names: one that changed meanwhile is refused by the host.
        const out = await execute(r, "commit", { message: message.trim(), token });
        return { committed: true, project: r.p.name, files: rec.count, output: said(out) };
      } },
    { name: "git_push", area: "git", risk: "confirm", returnsUntrusted: true, source: "git",
      description: "Pushes the project's current branch to its upstream. A branch without an upstream is published to a remote (the only one, or the one named).",
      parameters: obj({ project: PROJECT, remote: { type: "string", minLength: 1, maxLength: 200, description: "For a branch without an upstream: the remote to publish it to" }, computer: COMPUTER }, ["project"]),
      async resolve({ project, remote, computer }) {
        const r = await repoOf(project, computer), d = await details(r), st = d.status;
        pushable(d);
        return { ...repoRecord(r), branch: branchOf(st), upstream: st.upstream || "", remote: st.upstream ? "" : remoteFor(d, remote), ahead: st.ahead, head: String(st.oid || "") };
      },
      confirmText: (_args, _deps, rec) => (rec.upstream ? t("liveMode.confirm.push", { project: rec.name, branch: rec.branch, count: rec.ahead, upstream: rec.upstream })
        : t("liveMode.confirm.publish", { project: rec.name, branch: rec.branch, remote: rec.remote })),
      async run(_args, _ctx, rec) {
        const { r, d } = await again(rec), st = d.status;
        pushable(d);
        if ((st.upstream || "") !== rec.upstream) throw changed(`The upstream of ${rec.branch} changed (it was ${rec.upstream || "none"}).`);
        // The commits the user was told of, and no others: a commit made meanwhile is not pushed unseen.
        if (String(st.oid || "") !== rec.head || st.ahead !== rec.ahead) throw changed(`${rec.project} has other commits to push than when the user was asked.`);
        if (!rec.upstream && !(d.remotes || []).includes(rec.remote)) throw changed(`The remote ${rec.remote} is not there any more.`);
        const out = await execute(r, "push", rec.upstream ? {} : { remote: rec.remote });
        return { pushed: true, project: r.p.name, branch: st.branch, output: said(out) };
      } },
    { name: "git_pull", area: "git", risk: "act", returnsUntrusted: true, source: "git",
      description: "Pulls into the project's current branch from its upstream, fast-forward only, and only when nothing is uncommitted.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async resolve({ project, computer }) {
        const r = await repoOf(project, computer), d = await details(r);
        mustBeClean(d);
        return { ...repoRecord(r), branch: branchOf(d.status), upstream: d.status.upstream || "", behind: d.status.behind };
      },
      async run(_args, _ctx, rec) {
        const { r, d } = await again(rec);
        mustBeClean(d);
        if ((d.status.upstream || "") !== rec.upstream) throw changed(`The upstream of ${rec.branch} changed (it was ${rec.upstream || "none"}).`);
        return { pulled: true, project: r.p.name, output: said(await execute(r, "pull")) };
      } },
    { name: "git_fetch", area: "git", risk: "act", returnsUntrusted: false,
      description: "Fetches from every remote of a project (nothing in its files changes) and answers with how far it then is ahead and behind.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async run({ project, computer }) {
        const r = await repoOf(project, computer);
        await execute(r, "fetch");
        const st = (await details(r)).status;
        return { fetched: true, project: r.p.name, branch: branchOf(st), ahead: st.ahead, behind: st.behind };
      } },
    { name: "git_switch_branch", area: "git", risk: "act", returnsUntrusted: false,
      description: "Switches a project to another branch that exists (a remote one is checked out as a local branch that tracks it). Only when nothing is uncommitted.",
      parameters: obj({ project: PROJECT, branch: BRANCH, computer: COMPUTER }, ["project", "branch"]),
      async resolve({ project, branch, computer }) {
        const r = await repoOf(project, computer), d = await details(r);
        mustBeClean(d);
        return { ...repoRecord(r), branch: branchOf(d.status), to: branchIn(d, branch).name };
      },
      async run(_args, _ctx, rec) {
        const { r, d } = await again(rec);
        mustBeClean(d);
        // The branch that was shown, by its exact name - not whatever the spoken name would match now.
        if (!(d.branches || []).includes(rec.to)) throw changed(`The branch ${rec.to} is not there any more.`);
        await execute(r, "switch", { branch: rec.to });
        return { switched: true, project: r.p.name, branch: rec.to };
      } },
    { name: "git_create_branch", area: "git", risk: "act", returnsUntrusted: false,
      description: "Makes a new branch in a project from where it is now and switches to it. Only when nothing is uncommitted. The name as Git takes it: no spaces (feat/login-form).",
      parameters: obj({ project: PROJECT, name: { type: "string", minLength: 1, maxLength: 200, description: "The new branch's name" }, computer: COMPUTER }, ["project", "name"]),
      async run({ project, name, computer }) {
        const r = await repoOf(project, computer);
        await execute(r, "branch", { branch: name.trim() });
        return { created: true, project: r.p.name, branch: name.trim() };
      } },
    { name: "git_continue", area: "git", risk: "act", returnsUntrusted: true, source: "git",
      description: "Continues the merge, rebase, cherry-pick or revert in progress in a project, once its conflicts are resolved and staged.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async resolve({ project, computer }) {
        const r = await repoOf(project, computer), d = await details(r), operation = operationOf(d);
        if (d.status.conflicts) throw new Error("There are still conflicts there. They must be resolved and staged first.");
        return { ...repoRecord(r), branch: branchOf(d.status), operation };
      },
      async run(_args, _ctx, rec) {
        const { r, d } = await again(rec);
        if (operationOf(d) !== rec.operation) throw changed(`Another operation is in progress in ${rec.project} now (${d.operation}).`);
        if (d.status.conflicts) throw new Error("There are still conflicts there. They must be resolved and staged first.");
        return { continued: rec.operation, project: r.p.name, output: said(await execute(r, "continue")) };
      } },
    { name: "git_abort", area: "git", risk: "confirm", returnsUntrusted: true, source: "git",
      description: "Aborts the merge, rebase, cherry-pick or revert in progress in a project: the repository goes back to where it was before it, and edits made to resolve conflicts are lost.",
      parameters: obj({ project: PROJECT, computer: COMPUTER }, ["project"]),
      async resolve({ project, computer }) {
        const r = await repoOf(project, computer), d = await details(r);
        return { ...repoRecord(r), branch: branchOf(d.status), operation: operationOf(d) };
      },
      confirmText: (_args, _deps, rec) => t("liveMode.confirm.abortOperation", { project: rec.name, operation: rec.operation, branch: rec.branch }),
      async run(_args, _ctx, rec) {
        const { r, d } = await again(rec);
        if (operationOf(d) !== rec.operation) throw changed(`Another operation is in progress in ${rec.project} now (${d.operation}).`);
        return { aborted: rec.operation, project: r.p.name, output: said(await execute(r, "abort")) };
      } },
    { name: "git_add_worktree", area: "git", risk: "act", returnsUntrusted: false,
      description: "Adds a worktree to a project's repository: a new branch (from base, else from where the project is now) checked out in a folder of its own, which joins the list of projects. Without path the folder is made beside the repository, named after it and the branch.",
      parameters: obj({ project: PROJECT, branch: { type: "string", minLength: 1, maxLength: 200, description: "The new branch's name (no spaces)" },
        path: { type: "string", minLength: 1, maxLength: 4096, description: "The new folder's whole path" }, base: BRANCH, computer: COMPUTER }, ["project", "branch"]),
      async run({ project, branch, path: dir, base, computer }) {
        const r = await repoOf(project, computer), name = branch.trim();
        const from = base === undefined ? undefined : branchIn(await details(r), base).name;
        const target = dir?.trim() || `${r.root.replace(/[\\/]+$/, "")}-${name.replace(/[^\p{L}\p{N}._-]+/gu, "-")}`;
        const out = await execute(r, "worktree-add", { branch: name, path: target, ...(from ? { base: from } : {}) });
        return { added: true, project: r.p.name, branch: name, path: out?.path || target };
      } },
    { name: "git_remove_worktree", area: "git", risk: "confirm", returnsUntrusted: false,
      description: "Removes a linked worktree of a project's repository: its folder goes, its branch and commits stay. Refused for the main checkout, and for one that has uncommitted changes, is locked, or has a session or terminal in it.",
      parameters: obj({ project: PROJECT, worktree: { type: "string", minLength: 1, maxLength: 4096, description: "The worktree's branch or folder, from git_worktrees" }, computer: COMPUTER }, ["project", "worktree"]),
      async resolve({ project, worktree, computer }) {
        const r = await repoOf(project, computer), w = worktreeIn(await details(r), worktree);
        if ((w.active || []).length) throw new Error("A session or a terminal is open in that worktree. Stop it first.");
        return { ...repoRecord(r), path: w.path, of: w.branch || "" };
      },
      confirmText: (_args, _deps, rec) => t("liveMode.confirm.removeWorktree", { project: rec.name, branch: rec.of || "(detached)", path: rec.path }),
      async run(_args, _ctx, rec) {
        const { r, d } = await again(rec);
        // The worktree that was shown, by its folder.
        const w = (d.worktrees || []).slice(1).find(x => x.path === rec.path);
        if (!w) throw changed(`The worktree at ${rec.path} is not there any more.`);
        if ((w.branch || "") !== rec.of) throw changed(`The worktree at ${rec.path} is on another branch now.`);
        if ((w.active || []).length) throw new Error("A session or a terminal is open in that worktree. Stop it first.");
        await execute(r, "worktree-remove", { path: w.path });
        return { removed: true, project: r.p.name, branch: w.branch || null, path: w.path };
      } },
    { name: "git_clone_to_computer", area: "git", risk: "act", returnsUntrusted: false,
      description: "Clones a project of this computer (from its origin) on a paired computer, in a terminal the user sees, optionally on a branch (made from base when it is not there) and with an agent started in it on a prompt. The folder there joins that computer's projects. Without folder: work/<project's name> in that computer's home.",
      parameters: obj({ project: PROJECT, computer: { ...COMPUTER, description: "The paired computer to clone on" }, folder: { type: "string", minLength: 1, maxLength: 4096, description: "The folder to clone into there: a whole path, or one from ~" },
        branch: { type: "string", minLength: 1, maxLength: 200 }, base: { type: "string", minLength: 1, maxLength: 200, description: "The branch a new branch is made from (default: this computer's current one)" },
        agent: { type: "string", enum: AGENTS }, prompt: { type: "string", minLength: 1, maxLength: 20000, description: "What the agent should do there (needs agent)" } }, ["project", "computer"]),
      async run({ project, computer, folder, branch, base, agent, prompt }) {
        const node = find.computer(computer);
        if (!node) throw new Error("Name another computer: the project is on this one already.");
        if (!app?.projects?.gitInfo || !app?.remote?.clone) throw new Error("Cloning to another computer is not available.");
        const p = await find.project(project, "");
        const info = await app.projects.gitInfo(p.path);
        if (!info?.url) throw new Error(`${p.name} has no origin remote to clone from.`);
        const home = String(app.remote.nodes?.().find(n => n.id === node)?.info?.home || "~").replace(/[\\/]+$/, ""), sep = home.includes("\\") ? "\\" : "/";
        const dir = folder?.trim() || `${home}${sep}work${sep}${baseOf(p.path)}`;
        const term = await app.remote.clone(node, { url: info.url, dir, branch: branch?.trim() || "", base: branch ? (base?.trim() || info.branch || "") : "", agent: agent || "", prompt: agent ? prompt?.trim() || "" : "" });
        return { cloning: true, project: p.name, computer: find.nodeName(node), folder: dir, terminal: typeof term === "string" ? term : null, note: "The clone runs in a terminal there; list_terminals shows it." };
      } },
    { name: "open_changed_file", area: "git", risk: "act", returnsUntrusted: false,
      description: "Opens a changed file of a project of this computer in the user's editor (VS Code or IntelliJ IDEA, as set in Settings).",
      parameters: obj({ project: PROJECT, file: FILE }, ["project", "file"]),
      async run({ project, file }) {
        const fn = app?.git?.openFile;
        if (!fn) throw new Error("Opening a file in the editor is not available.");
        const r = await repoOf(project, undefined), f = fileOf((await details(r)).status, file);
        await fn(r.root, f.path);
        return { opened: f.path, project: r.p.name };
      } }
  ];
};
