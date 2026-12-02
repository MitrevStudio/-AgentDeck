// What each agent will load in a project (docs/AGENT-SETUP.md): its skills, commands (custom prompts), subagents,
// hooks and MCP servers, from the project's own files and from the user's (global) ones. Read only: nothing here ever
// writes to an agent's configuration. The same on this computer and, over the mesh, on the one that owns the project
// (mesh/serve.js "agentSetup.get").
//
// Only the folders and files each agent is known to read are looked at - no tree is walked: a folder of skills is
// listed one level deep, a folder of commands two, at most MAX_ENTRIES entries each, and a file is read only up to
// MAX_FILE bytes (a Markdown file only its first FRONT_BYTES, for its front matter; Claude's .claude.json, which
// grows with every project it has seen, up to MAX_STATE_FILE). A file that is missing is
// nothing; one that cannot be read or parsed is an error item of its group, never a throw.
//
// Secrets never leave: an MCP server's env and headers go out as their names alone, its arguments, URL and command
// with anything that looks like a secret replaced by REDACTED, and so a hook's command.
//
// readAgentSetup(dir, { home, env, platform }) -> { dir, at, agents: [{ agent, project: [item], global: [item] }] }
// item: { kind: "skill" | "command" | "agent" | "hook" | "mcp" | "plugin" | "error", name, description, level, file,
//   ... } - level says where it comes from (project, local, user, managed, plugin:<name>, admin, system); a name found
//   at more than one level is listed once, where it wins, with the others in `overrides` ([{ level, file }]).
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { parseJsonc, parseToml, parseFrontMatter } = require("./config-text");

const fsp = fs.promises;
const MAX_ENTRIES = 300;
const MAX_FILE = 1024 * 1024;
const MAX_STATE_FILE = 16 * 1024 * 1024;
const FRONT_BYTES = 16 * 1024;
const DESCRIPTION_MAX = 300;
const PARENTS_MAX = 40; // folders looked at above the project, at most
const REDACTED = "REDACTED";

// ---------- secrets ----------
const SECRET_NAME = /(?:^|[_-])(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|key|auth|authorization|bearer|credential|credentials|cookie|session|private)(?:$|[_-])/i;
// Values that look like a key whatever they are named: known prefixes, JWTs, and long runs of letters and digits.
const SECRET_VALUE = /^(?:sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|ya29\.|eyJ)[\w.-]+$|^(?=[A-Za-z0-9_\-+/=.]{32,}$)(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_\-+/=.]+$/;
const looksSecret = v => SECRET_VALUE.test(String(v));
// One word of a command line: NAME=value with a secret-like name or value, --token=value, or a secret-looking value.
function redactWord(word) {
  const w = String(word);
  const eq = /^(-{0,2}[A-Za-z0-9_.-]+)([=:])(.+)$/.exec(w);
  if (eq && !/^[a-z]+:\/\//i.test(w)) {
    if (SECRET_NAME.test(eq[1].replace(/^-+/, "")) || looksSecret(eq[3])) return `${eq[1]}${eq[2]}${REDACTED}`;
    return w;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) return redactUrl(w);
  return looksSecret(w) ? REDACTED : w;
}
// Arguments: each word as above, and the word after a flag whose name says it holds a secret (--api-key VALUE).
function redactArgs(args) {
  const out = [];
  for (let n = 0; n < args.length; n++) {
    const a = String(args[n]);
    if (/^-{1,2}[A-Za-z0-9_.-]+$/.test(a) && SECRET_NAME.test(a.replace(/^-+/, "")) && n + 1 < args.length) {
      out.push(a, REDACTED);
      n++;
      continue;
    }
    out.push(redactWord(a));
  }
  return out;
}
// A command line as one string: split on blanks (quotes kept with their word), each word as above.
const redactCommand = cmd => redactArgs(String(cmd).match(/"[^"]*"|'[^']*'|\S+/g) || []).join(" ");
// A URL: the user and password go, and the value of every query parameter whose name or value looks secret.
function redactUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return looksSecret(url) ? REDACTED : String(url); }
  if (u.username || u.password) { u.username = REDACTED; u.password = ""; }
  for (const [k, v] of [...u.searchParams]) if (SECRET_NAME.test(k) || looksSecret(v)) u.searchParams.set(k, REDACTED);
  return u.toString();
}
const keysOf = o => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o).slice(0, 50) : []);

// ---------- reading ----------
const clip = (s, max = DESCRIPTION_MAX) => { const v = String(s ?? "").replace(/\s+/g, " ").trim(); return v.length > max ? v.slice(0, max - 1) + "…" : v; };
const errorItem = (file, e, level) => ({ kind: "error", name: path.basename(file), description: clip(e?.message || String(e), 200), level, file });

// The text of a file, or null when it is not there; at most `max` bytes (a longer one is cut there when `cut`, else
// refused).
async function readText(file, { max = MAX_FILE, cut = false } = {}) {
  let fh;
  try { fh = await fsp.open(file, "r"); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; }
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) return null;
    if (stat.size > max && !cut) throw new Error(`Larger than ${Math.round(max / 1024)} KB: not read`);
    const size = Math.min(stat.size, max);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally { await fh.close(); }
}
async function readJson(file, { jsonc = false, max = MAX_FILE } = {}) {
  const raw = await readText(file, { max });
  if (raw === null) return null;
  const text = raw.replace(/^\uFEFF/, "");
  try { return jsonc ? parseJsonc(text) : JSON.parse(text); } catch (e) { throw e instanceof SyntaxError ? new SyntaxError(jsonErrorText(e, text)) : e; }
}
// What is wrong with a JSON file and where, in words of this file alone. The engine's own message quotes the text
// around the place - which may be a key or a token - and an error item is shown in the panel and sent to other
// computers, so only the kind of the error is taken from it, and the line and column are counted here.
function jsonErrorText(e, text) {
  const msg = String(e?.message || "");
  const kind = /^Unexpected token/.test(msg) ? "Unexpected token"
    : (/^Expected [A-Za-z ,'\]}:-]*?(?= in JSON)|^[A-Za-z][A-Za-z -]*/.exec(msg)?.[0] || "").replace(/ in JSON.*$/, "").trim() || "Not valid JSON";
  let pos = -1;
  const at = /at position (\d+)/.exec(msg);
  if (at) pos = Number(at[1]);
  else {
    // No position, only up to ten characters on each side of it: found in the text when they are there once.
    const m = /^Unexpected token '([\s\S]+?)', (\.\.\.)?"([\s\S]*)"(\.\.\.)? is not valid JSON$/.exec(msg);
    const from = m && (m[2] || m[4]) ? text.indexOf(m[3]) : -1;
    if (from >= 0 && from === text.lastIndexOf(m[3])) {
      const guess = m[2] ? from + 10 : m[3].length - 10;
      if (text.startsWith(m[1], guess)) pos = guess;
    }
  }
  if (pos < 0 || pos > text.length) return kind;
  const before = text.slice(0, pos), line = before.split("\n").length;
  return `${kind} (line ${line} column ${pos - before.lastIndexOf("\n")})`;
}
// The entries of a folder, at most MAX_ENTRIES, sorted by name; [] when it is not there.
async function listDir(dir) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { if (["ENOENT", "ENOTDIR"].includes(e.code)) return []; throw e; }
  return entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_ENTRIES);
}
const isDir = async p => { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } };
// A folder entry that is a folder, a link to one included.
const entryIsDir = async (dir, e) => e.isDirectory() || (e.isSymbolicLink() && (await isDir(path.join(dir, e.name))));

// The front matter's name and description of a Markdown file (only its start is read).
async function frontOf(file) {
  const text = await readText(file, { max: FRONT_BYTES, cut: true });
  if (text === null) return null;
  return parseFrontMatter(text) || {};
}

// Skills: <dir>/<name>/SKILL.md, one level deep. Names from the front matter, else the folder.
async function readSkills(dir, level, out) {
  for (const e of await listDir(dir).catch(err => { out.push(errorItem(dir, err, level)); return []; })) {
    if (e.name.startsWith(".") || !(await entryIsDir(dir, e))) continue;
    const file = path.join(dir, e.name, "SKILL.md");
    try {
      const fm = await frontOf(file);
      if (!fm) continue;
      out.push({ kind: "skill", name: clip(fm.name || e.name, 120), description: clip(fm.description), level, file });
    } catch (err) { out.push(errorItem(file, err, level)); }
  }
}
// Commands and subagents: <dir>/*.md, and one level of subfolders (a namespace: "sub:name" for Claude's commands).
async function readMarkdown(dir, kind, level, out, { depth = 1, sep = ":", nameFrom = "file" } = {}) {
  async function walk(at, prefix, left) {
    for (const e of await listDir(at).catch(err => { out.push(errorItem(at, err, level)); return []; })) {
      if (e.name.startsWith(".")) continue;
      const file = path.join(at, e.name);
      if (await entryIsDir(at, e)) {
        if (left > 0) await walk(file, prefix + e.name + sep, left - 1);
        continue;
      }
      if (!/\.md$/i.test(e.name)) continue;
      try {
        const fm = await frontOf(file);
        if (!fm) continue;
        const base = e.name.replace(/\.md$/i, "");
        const name = nameFrom === "front" && fm.name ? fm.name : prefix + base;
        out.push({ kind, name: clip(name, 120), description: clip(fm.description), level, file });
      } catch (err) { out.push(errorItem(file, err, level)); }
    }
  }
  await walk(dir, "", depth);
}

// One MCP server as the panel shows it: never a value of env or headers.
function mcpItem(name, cfg, level, file) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const cmd = Array.isArray(c.command) ? c.command : c.command ? [c.command] : [];
  const args = Array.isArray(c.args) ? c.args : [];
  const words = redactArgs([...cmd, ...args].map(String));
  const url = typeof c.url === "string" ? redactUrl(c.url) : typeof c.serverUrl === "string" ? redactUrl(c.serverUrl) : "";
  const transport = String(c.type || c.transport || (url ? "http" : words.length ? "stdio" : "")).toLowerCase();
  const env = [...keysOf(c.env), ...keysOf(c.environment), ...keysOf(c.env_vars && Object.fromEntries([].concat(c.env_vars).map(k => [k, 1])))];
  const headers = [...keysOf(c.headers), ...keysOf(c.http_headers), ...keysOf(c.env_http_headers)];
  if (c.bearer_token_env_var) headers.push("Authorization");
  const target = url || words.join(" ");
  return {
    kind: "mcp", name: clip(name, 120), description: clip(target, 400), level, file, transport,
    command: words.join(" "), url, envKeys: [...new Set(env)], headerKeys: [...new Set(headers)],
    disabled: c.enabled === false || c.disabled === true
  };
}
function mcpItems(servers, level, file, out) {
  if (!servers || typeof servers !== "object") return;
  for (const [name, cfg] of Object.entries(servers).slice(0, MAX_ENTRIES)) out.push(mcpItem(name, cfg, level, file));
}

// Claude Code's hooks ({ Event: [{ matcher, hooks: [{ type, command }] }] }), one item a command.
function claudeHooks(hooks, level, file, out) {
  if (!hooks || typeof hooks !== "object") return;
  for (const [event, groups] of Object.entries(hooks)) {
    for (const g of Array.isArray(groups) ? groups.slice(0, MAX_ENTRIES) : []) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks.slice(0, 50) : []) {
        const what = h?.type === "command" || h?.command ? [redactCommand(h.command || ""), ...redactArgs(Array.isArray(h.args) ? h.args.map(String) : [])].join(" ") : h?.type === "http" ? redactUrl(h.url || "") : clip(h?.prompt || h?.type || "", 200);
        out.push({ kind: "hook", name: event, event, matcher: typeof g.matcher === "string" ? g.matcher : "", hookType: String(h?.type || "command"), description: clip(what, 400), level, file });
      }
    }
  }
}

// The folders from dir up to the root (or up to `stop`, included), nearest first.
function upFrom(dir, stop = null) {
  const out = [];
  for (let at = path.resolve(dir), n = 0; n < PARENTS_MAX; n++) {
    out.push(at);
    if (stop && samePath(at, stop)) break;
    const up = path.dirname(at);
    if (up === at) break;
    at = up;
  }
  return out;
}
const samePath = (a, b) => (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
// The project's folders without the one whose `sub` is the user's own folder (the home, when it is the project, the
// repository's root or above the root): what is in there is the user's, read as such, and is not listed twice.
const notOf = (dirs, sub, users) => dirs.filter(d => !samePath(path.join(d, sub), users));
// The repository a folder is in (the nearest folder above with .git), or null.
async function gitRoot(dir) {
  for (const at of upFrom(dir)) if (fs.existsSync(path.join(at, ".git"))) return at;
  return null;
}

// Keeps one item a (kind, name): the one whose level comes first in `order` (an array of levels or a function of the
// level giving a rank, lower wins); the others become its `overrides`. Hooks, errors and plugins all stay.
// invocable: a skill and a command share their names (Claude Code: both are /name, the skill wins at one level).
function dedupe(items, order, { invocable = false } = {}) {
  const rank = typeof order === "function" ? order : l => { const n = order.indexOf(l); return n < 0 ? order.length : n; };
  const byKey = new Map(), out = [];
  for (const it of items) {
    if (!["skill", "command", "agent", "mcp"].includes(it.kind)) { out.push(it); continue; }
    const key = `${invocable && (it.kind === "command" || it.kind === "skill") ? "invocable" : it.kind}:${it.name.toLowerCase()}`;
    const was = byKey.get(key);
    if (!was) { byKey.set(key, it); out.push(it); continue; }
    const [win, lose] = rank(it.level) < rank(was.level) || (rank(it.level) === rank(was.level) && it.kind === "skill" && was.kind === "command") ? [it, was] : [was, it];
    win.overrides = [...(win.overrides || []), { level: lose.level, file: lose.file }, ...(lose.overrides || [])];
    delete lose.overrides;
    if (win !== was) { out[out.indexOf(was)] = win; byKey.set(key, win); }
  }
  return out;
}

// ---------- Claude Code ----------
function managedDir(platform, env) {
  if (platform === "win32") return path.join(env.ProgramFiles || "C:\\Program Files", "ClaudeCode");
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  return "/etc/claude-code";
}
async function readClaude(dir, { home, env, platform }) {
  const config = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  // ~/.claude.json sits beside the config folder's default place; with CLAUDE_CONFIG_DIR it moves into that folder.
  const stateFile = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json");
  const items = [];
  const settings = []; // [{ level, file, data }] in the order Claude merges them (later wins)
  const managed = managedDir(platform, env);
  const tryRead = async (file, level, fn) => {
    try { return await fn(); } catch (e) { items.push(errorItem(file, e, level)); return null; }
  };
  // managed-settings.json and then managed-settings.d/*.json in name order.
  const managedFiles = [path.join(managed, "managed-settings.json"),
    ...(await listDir(path.join(managed, "managed-settings.d")).catch(() => [])).filter(e => /\.json$/i.test(e.name)).map(e => path.join(managed, "managed-settings.d", e.name))];
  // The home folder opened as a project: its .claude is the user's, whose settings.json is read once, as the user's.
  const own = samePath(path.join(dir, ".claude"), config) ? [] : [["project", path.join(dir, ".claude", "settings.json")]];
  for (const [level, file] of [["user", path.join(config, "settings.json")], ...own,
    ["local", path.join(dir, ".claude", "settings.local.json")], ...managedFiles.map(f => ["managed", f])]) {
    const data = await tryRead(file, level, () => readJson(file));
    if (data && typeof data === "object") settings.push({ level, file, data });
  }
  const allHooksOff = settings.some(s => s.data.disableAllHooks === true);
  for (const s of settings) claudeHooks(s.data.hooks, s.level, s.file, items);

  // Skills, commands, subagents: the project's (.claude of the folder and of each folder above it up to the
  // repository's root, nearest first), the user's, and the managed ones.
  const repo = await gitRoot(dir);
  const projectDirs = notOf(repo ? upFrom(dir, repo) : [path.resolve(dir)], ".claude", config);
  for (const d of projectDirs) {
    const base = path.join(d, ".claude");
    if (!(await isDir(base))) continue;
    await readSkills(path.join(base, "skills"), "project", items);
    await readMarkdown(path.join(base, "commands"), "command", "project", items, { depth: 2 });
    await readMarkdown(path.join(base, "agents"), "agent", "project", items, { depth: 1, nameFrom: "front" });
  }
  await readSkills(path.join(config, "skills"), "user", items);
  await readMarkdown(path.join(config, "commands"), "command", "user", items, { depth: 2 });
  await readMarkdown(path.join(config, "agents"), "agent", "user", items, { depth: 1, nameFrom: "front" });
  await readSkills(path.join(managed, ".claude", "skills"), "managed", items);
  await readMarkdown(path.join(managed, ".claude", "agents"), "agent", "managed", items, { depth: 1, nameFrom: "front" });

  // MCP: the user's and this project's entries of .claude.json, the project's .mcp.json, managed-mcp.json - which,
  // where it is, is the only one Claude loads.
  const state = await tryRead(stateFile, "user", () => readJson(stateFile, { max: MAX_STATE_FILE }));
  if (state) {
    mcpItems(state.mcpServers, "user", stateFile, items);
    const key = Object.keys(state.projects || {}).find(k => samePath(k, dir));
    if (key) mcpItems(state.projects[key]?.mcpServers, "local", stateFile, items);
  }
  const mcpFile = path.join(dir, ".mcp.json");
  const projectMcp = await tryRead(mcpFile, "project", () => readJson(mcpFile));
  if (projectMcp) mcpItems(projectMcp.mcpServers, "project", mcpFile, items);
  const managedMcp = path.join(managed, "managed-mcp.json");
  const mm = await tryRead(managedMcp, "managed", () => readJson(managedMcp));
  if (mm) {
    for (const it of items) if (it.kind === "mcp") { it.disabled = true; it.blockedBy = managedMcp; }
    mcpItems(mm.mcpServers, "managed", managedMcp, items);
  }

  await readClaudePlugins({ dir, config, env, settings, items, tryRead });
  // Plugin MCP servers stop too under managed-mcp.json.
  if (mm) for (const it of items) if (it.kind === "mcp" && it.level !== "managed") { it.disabled = true; it.blockedBy = managedMcp; }

  if (allHooksOff) for (const it of items) if (it.kind === "hook") it.disabled = true;
  return rankClaude(items);
}
// Skills and commands: managed, then the user's, then the project's (the docs: enterprise > personal > project);
// plugin items have names of their own (plugin:name) and never clash. Subagents: managed, project, user. MCP: local,
// project, user (managed-mcp.json takes over all of them where it is).
function rankClaude(items) {
  const skillRank = ["managed", "user", "project"], agentRank = ["managed", "project", "user"], mcpRank = ["managed", "local", "project", "user"];
  const ranked = (list, kinds, order) => dedupe(list.filter(i => kinds.includes(i.kind)), order, { invocable: true });
  const rest = items.filter(i => !["skill", "command", "agent", "mcp"].includes(i.kind));
  return [...ranked(items, ["skill", "command"], skillRank), ...ranked(items, ["agent"], agentRank), ...ranked(items, ["mcp"], mcpRank), ...rest];
}

// Installed plugins (~/.claude/plugins/installed_plugins.json) that are switched on in the settings (enabledPlugins,
// the later settings file winning): their skills, commands, subagents, hooks and MCP servers, named plugin:item.
async function readClaudePlugins({ dir, config, env, settings, items, tryRead }) {
  const file = path.join(env.CLAUDE_CODE_PLUGIN_CACHE_DIR || path.join(config, "plugins"), "installed_plugins.json");
  const installed = await tryRead(file, "user", () => readJson(file));
  if (!installed?.plugins || typeof installed.plugins !== "object") return;
  // Without a parent of its own: a plugin named "__proto__" in a settings file is one more name there, and
  // "constructor" is not found in what every object has.
  const enabled = Object.create(null);
  for (const s of settings) if (s.data.enabledPlugins && typeof s.data.enabledPlugins === "object") Object.assign(enabled, s.data.enabledPlugins);
  for (const [id, installs] of Object.entries(installed.plugins).slice(0, MAX_ENTRIES)) {
    if (enabled[id] !== true) continue;
    const list = Array.isArray(installs) ? installs : [installs];
    // The install for this project (local or project scope), else the user's.
    const mine = list.find(x => x && x.scope !== "user" && x.projectPath && samePath(x.projectPath, dir)) || list.find(x => x?.scope === "user");
    if (!mine?.installPath) continue;
    const group = mine.scope === "user" ? "user" : mine.scope === "local" ? "local" : "project";
    const name = id.split("@")[0];
    const level = `plugin:${name}`;
    const root = mine.installPath;
    const found = [];
    const manifestFile = path.join(root, ".claude-plugin", "plugin.json");
    const manifest = await tryRead(manifestFile, level, () => readJson(manifestFile)) || {};
    await readSkills(path.join(root, "skills"), level, found);
    await readMarkdown(path.join(root, "commands"), "command", level, found, { depth: 1 });
    await readMarkdown(path.join(root, "agents"), "agent", level, found, { depth: 1, nameFrom: "front" });
    const hooksFile = path.join(root, "hooks", "hooks.json");
    const hooks = await tryRead(hooksFile, level, () => readJson(hooksFile));
    if (hooks) claudeHooks(hooks.hooks, level, hooksFile, found);
    const mcpFile = path.join(root, ".mcp.json");
    const mcp = await tryRead(mcpFile, level, () => readJson(mcpFile));
    if (mcp) mcpItems(mcp.mcpServers || mcp, level, mcpFile, found);
    if (manifest.mcpServers && typeof manifest.mcpServers === "object") mcpItems(manifest.mcpServers, level, manifestFile, found);
    items.push({ kind: "plugin", name: id, description: clip(manifest.description || ""), level: group, file: root, version: String(mine.version || manifest.version || "") });
    for (const it of found) {
      if (it.kind !== "hook" && it.kind !== "error") it.name = `${name}:${it.name}`;
      it.pluginScope = group;
      items.push(it);
    }
  }
}

// ---------- Codex ----------
async function readCodex(dir, { home, env, platform }) {
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  const items = [];
  const tryRead = async (file, level, fn) => {
    try { return await fn(); } catch (e) { items.push(errorItem(file, e, level)); return null; }
  };
  const readToml = async file => { const t = await readText(file); return t === null ? null : parseToml(t); };
  const repo = await gitRoot(dir);
  // The project's folders from the project up to the repository's root, nearest first (the nearest config wins).
  const allDirs = repo ? upFrom(dir, repo) : [path.resolve(dir)];
  const projectDirs = notOf(allDirs, ".codex", codexHome);
  const userConfigFile = path.join(codexHome, "config.toml");
  const userConfig = await tryRead(userConfigFile, "user", () => readToml(userConfigFile));
  const trusted = trustOf(userConfig, dir, repo);
  const systemDir = platform === "win32" ? null : "/etc/codex";

  // Config layers, the winning one first: the project's .codex/config.toml (nearest first; read by Codex only for a
  // trusted project), the user's, the system's.
  const layers = [];
  for (const d of projectDirs) {
    const file = path.join(d, ".codex", "config.toml");
    const data = await tryRead(file, "project", () => readToml(file));
    if (data) layers.push(["project", file, data]);
  }
  if (userConfig) layers.push(["user", userConfigFile, userConfig]);
  if (systemDir) {
    const file = path.join(systemDir, "config.toml");
    const data = await tryRead(file, "admin", () => readToml(file));
    if (data) layers.push(["admin", file, data]);
  }
  for (const [level, file, data] of layers) {
    mcpItems(data.mcp_servers, level, file, items);
    claudeHooks(data.hooks, level, file, items);
    // notify: not taken from a project's config.
    if (level !== "project" && Array.isArray(data.notify) && data.notify.length) {
      items.push({ kind: "hook", name: "notify", event: "notify", matcher: "", hookType: "command", description: clip(redactArgs(data.notify.map(String)).join(" "), 400), level, file });
    }
  }
  // hooks.json beside the config layers (all of them run).
  const hookFiles = [...projectDirs.map(d => ["project", path.join(d, ".codex", "hooks.json")]), ["user", path.join(codexHome, "hooks.json")]];
  if (systemDir) hookFiles.push(["admin", path.join(systemDir, "hooks.json")]);
  if (platform === "win32") hookFiles.push(["admin", path.join(env.ProgramData || "C:\\ProgramData", "OpenAI", "Codex", "hooks.json")]);
  for (const [level, file] of hookFiles) {
    const data = await tryRead(file, level, () => readJson(file));
    if (data && typeof data === "object") claudeHooks(data.hooks || data, level, file, items);
  }

  // Subagents: one TOML file each, in .codex/agents of the project and of CODEX_HOME.
  for (const [level, base] of [...projectDirs.map(d => ["project", path.join(d, ".codex", "agents")]), ["user", path.join(codexHome, "agents")]]) {
    for (const e of await listDir(base).catch(err => { items.push(errorItem(base, err, level)); return []; })) {
      if (!/\.toml$/i.test(e.name)) continue;
      const file = path.join(base, e.name);
      const data = await tryRead(file, level, () => readToml(file));
      if (data) items.push({ kind: "agent", name: clip(data.name || e.name.replace(/\.toml$/i, ""), 120), description: clip(data.description || ""), level, file });
    }
  }

  // Skills: .agents/skills from the project up to the repository's root, the user's ~/.agents/skills (and
  // CODEX_HOME/skills, the older place), the admin's /etc/codex/skills. Codex lists skills of the same name side by
  // side, so they are not folded into one.
  const skills = [];
  for (const d of notOf(allDirs, ".agents", path.join(home, ".agents"))) await readSkills(path.join(d, ".agents", "skills"), "project", skills);
  await readSkills(path.join(home, ".agents", "skills"), "user", skills);
  await readSkills(path.join(codexHome, "skills"), "user", skills);
  if (systemDir) await readSkills(path.join(systemDir, "skills"), "admin", skills);
  // Custom prompts (deprecated by Codex in favour of skills): CODEX_HOME/prompts/*.md, as /prompts:name.
  const prompts = [];
  await readMarkdown(path.join(codexHome, "prompts"), "command", "user", prompts, { depth: 0 });
  for (const it of prompts) { it.name = `prompts:${it.name}`; it.deprecated = true; }

  const all = [...dedupe(items, ["project", "user", "admin"]), ...skills, ...prompts];
  // Codex reads a project's .codex only when the project is trusted; its .agents/skills always.
  if (!trusted) for (const it of all) if (it.level === "project" && it.kind !== "skill") it.untrusted = true;
  return all;
}
// Whether the project is trusted in config.toml ([projects."<path>"] trust_level = "trusted"), by its folder or its
// repository's.
function trustOf(config, dir, repo) {
  const projects = config?.projects && typeof config.projects === "object" ? config.projects : {};
  return Object.entries(projects).some(([p, v]) => v?.trust_level === "trusted" && (samePath(p, dir) || (repo && samePath(p, repo))));
}

// ---------- OpenCode ----------
// The MCP servers of a config: OpenCode 2's mcp.servers, 1's mcp.<name>.
function openCodeMcp(mcp) {
  if (!mcp || typeof mcp !== "object") return null;
  if (mcp.servers && typeof mcp.servers === "object") return mcp.servers;
  return mcp;
}
async function readOpenCode(dir, { home, env, platform }) {
  const global = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const system = platform === "win32" ? path.join(env.ProgramData || "C:\\ProgramData", "opencode")
    : platform === "darwin" ? "/Library/Application Support/opencode" : "/etc/opencode";
  const items = [];
  const tryRead = async (file, level, fn) => {
    try { return await fn(); } catch (e) { items.push(errorItem(file, e, level)); return null; }
  };
  // OpenCode 2 looks from the project up to the root of the disk, nearest first. Here the walk stops below the home
  // when the project is in it: the home's .claude and .agents are the user's (read below as such), and the folders
  // above a home hold no one's project.
  const inHome = !path.relative(home, dir).startsWith("..") && !path.isAbsolute(path.relative(home, dir));
  const projectDirs = inHome ? upFrom(dir, home).filter(d => !samePath(d, home)) : upFrom(dir);

  // Config files, the winning one first: managed (the system's), OPENCODE_CONFIG_DIR's, the project's .opencode ones
  // (nearest first) over its direct opencode.json ones (nearest first), OPENCODE_CONFIG, the global one.
  const files = [];
  const both = (level, base) => ["opencode.jsonc", "opencode.json"].map(n => [level, path.join(base, n)]);
  files.push(...both("managed", system));
  if (env.OPENCODE_CONFIG_DIR) files.push(...both("project", env.OPENCODE_CONFIG_DIR));
  for (const d of projectDirs) files.push(...both("project", path.join(d, ".opencode")));
  for (const d of projectDirs) files.push(...both("project", d));
  if (env.OPENCODE_CONFIG) files.push(["user", env.OPENCODE_CONFIG]);
  files.push(...both("user", global), ["user", path.join(global, "config.json")]);
  const each = (o, fn) => Object.entries(o && typeof o === "object" && !Array.isArray(o) ? o : {}).slice(0, MAX_ENTRIES).forEach(([k, v]) => v && typeof v === "object" && fn(k, v));
  for (const [level, file] of files) {
    const data = await tryRead(file, level, () => readJson(file, { jsonc: true }));
    if (!data || typeof data !== "object") continue;
    mcpItems(openCodeMcp(data.mcp), level, file, items);
    for (const key of ["agents", "agent", "mode"]) {
      each(data[key], (name, a) => items.push({ kind: "agent", name: clip(name, 120), description: clip(a.description || ""), level, file, disabled: a.disable === true || a.disabled === true }));
    }
    for (const key of ["commands", "command"]) each(data[key], (name, c) => items.push({ kind: "command", name: clip(name, 120), description: clip(c.description || ""), level, file }));
    for (const key of ["plugins", "plugin"]) {
      for (const p of Array.isArray(data[key]) ? data[key].slice(0, 50) : []) {
        const id = typeof p === "string" ? p : p && typeof p === "object" ? p.id || p.name || p.path || "" : "";
        if (id) items.push({ kind: "plugin", name: clip(redactWord(String(id)), 200), description: "", level, file });
      }
    }
  }

  // The folders (plural names first, the singular ones still read), nearest first: managed, OPENCODE_CONFIG_DIR,
  // each .opencode of the project (with the .claude/skills and .agents/skills beside it), the global folder.
  const bases = [["managed", system]];
  if (env.OPENCODE_CONFIG_DIR) bases.push(["project", env.OPENCODE_CONFIG_DIR]);
  bases.push(...projectDirs.map(d => ["project", path.join(d, ".opencode")]), ["user", global]);
  for (const [level, base] of bases) {
    if (level === "project" && base !== env.OPENCODE_CONFIG_DIR) {
      const d = path.dirname(base);
      await readSkills(path.join(d, ".claude", "skills"), "project", items);
      await readSkills(path.join(d, ".agents", "skills"), "project", items);
    }
    if (!(await isDir(base))) continue;
    for (const sub of ["agents", "agent", "modes", "mode"]) await readMarkdown(path.join(base, sub), "agent", level, items, { depth: 1, sep: "/" });
    for (const sub of ["commands", "command"]) await readMarkdown(path.join(base, sub), "command", level, items, { depth: 1, sep: "/" });
    for (const sub of ["skills", "skill"]) await readSkills(path.join(base, sub), level, items);
    for (const sub of ["plugins", "plugin"]) {
      for (const e of await listDir(path.join(base, sub)).catch(() => [])) {
        if (/\.(m?js|ts)$/i.test(e.name)) items.push({ kind: "plugin", name: e.name, description: "", level, file: path.join(base, sub, e.name) });
      }
    }
  }
  await readSkills(path.join(home, ".claude", "skills"), "user", items);
  await readSkills(path.join(home, ".agents", "skills"), "user", items);
  // Managed over the project over the global; within a level the first found (the nearest) wins.
  return dedupe(items, ["managed", "project", "user"]);
}

// ---------- all of it ----------
const GLOBAL_LEVELS = new Set(["user", "managed", "admin"]);
const groupOf = it => {
  if (it.kind === "plugin") return GLOBAL_LEVELS.has(it.level) ? "global" : "project";
  if (it.pluginScope) return it.pluginScope === "user" ? "global" : "project";
  return GLOBAL_LEVELS.has(it.level) ? "global" : "project";
};
const READERS = { Claude: readClaude, Codex: readCodex, OpenCode: readOpenCode };
const KIND_ORDER = ["skill", "command", "agent", "hook", "mcp", "plugin", "error"];

async function readAgentSetup(dir, { home = os.homedir(), env = process.env, platform = process.platform, agents = Object.keys(READERS) } = {}) {
  const at = Date.now();
  const result = await Promise.all(agents.filter(a => READERS[a]).map(async agent => {
    let items;
    try { items = await READERS[agent](path.resolve(dir), { home, env, platform }); } catch (e) { items = [errorItem(dir, e, "project")]; }
    const sorted = items.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || String(a.name).localeCompare(String(b.name)));
    return { agent, project: sorted.filter(i => groupOf(i) === "project"), global: sorted.filter(i => groupOf(i) === "global") };
  }));
  return { dir: path.resolve(dir), at, agents: result };
}

module.exports = { readAgentSetup, redactArgs, redactUrl, redactCommand, REDACTED };
