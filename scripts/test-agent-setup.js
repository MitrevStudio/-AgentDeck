// What each agent loads in a project (src/host/agent-setup.js, docs/AGENT-SETUP.md) on fixture folders: which of two
// same names wins, broken and missing files, secrets that must never leave, the readers of TOML / JSONC / front
// matter, and the mesh method that answers the same for a peer. All names and values are invented.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { readAgentSetup, redactArgs, redactUrl, REDACTED } = require("../src/host/agent-setup");
const { parseToml, parseJsonc, parseFrontMatter } = require("../src/host/config-text");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-agent-setup-"));
const home = path.join(temp, "home"), repo = path.join(home, "work", "sample-repo"), project = path.join(repo, "app");
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text, null, 2)); };
const md = (name, description, body = "Body.") => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const SECRET = "sk-test-0000aaaa1111bbbb2222cccc3333dddd";
const TOKEN = "ghp_EXAMPLEexample0123456789abcdefABCDEF";
// Nothing the host does may depend on the real machine's managed folders.
const env = { ProgramFiles: path.join(temp, "pf"), ProgramData: path.join(temp, "pd") };
const read = (dir = project, extra = {}) => readAgentSetup(dir, { home, env: { ...env, ...extra }, platform: "win32" });
const agentOf = (r, name) => r.agents.find(a => a.agent === name);
const find = (list, kind, name) => list.find(i => i.kind === kind && i.name === name);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------- fixtures ----------
fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
// Claude: user level.
write(path.join(home, ".claude", "skills", "deploy", "SKILL.md"), md("deploy", "User deploy skill"));
write(path.join(home, ".claude", "skills", "only-user", "SKILL.md"), md("only-user", '"Quoted: user only"'));
write(path.join(home, ".claude", "commands", "review.md"), md("review", "User review command"));
write(path.join(home, ".claude", "commands", "team", "lint.md"), "---\ndescription: >\n  Folded\n  description\n---\nx\n");
write(path.join(home, ".claude", "agents", "helper.md"), md("helper", "User helper agent"));
write(path.join(home, ".claude", "settings.json"), { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `notify-tool --token ${TOKEN} --verbose` }] }] }, enabledPlugins: { "sample@market": true, "off@market": false } });
write(path.join(home, ".claude.json"), {
  mcpServers: {
    shared: { command: "node", args: ["server.js"], env: { SAMPLE_API_KEY: SECRET } },
    remote: { type: "http", url: `https://mcp.example.test/v1?api_key=${SECRET}&region=eu`, headers: { Authorization: `Bearer ${TOKEN}` } }
  },
  projects: { [project]: { mcpServers: { shared: { command: "local-shared" } } } }
});
// Claude: project level, in the project and in the repository's root above it.
write(path.join(project, ".claude", "skills", "deploy", "SKILL.md"), md("deploy", "Project deploy skill"));
write(path.join(project, ".claude", "skills", "build", "SKILL.md"), md("build", "Project build skill"));
write(path.join(repo, ".claude", "skills", "root-skill", "SKILL.md"), md("root-skill", "From the repository root"));
write(path.join(project, ".claude", "agents", "helper.md"), md("helper", "Project helper agent"));
write(path.join(project, ".claude", "settings.json"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
write(path.join(project, ".claude", "settings.local.json"), "{ broken json");
write(path.join(project, ".mcp.json"), { mcpServers: { shared: { command: "project-shared" }, tool: { command: "tool-server", args: ["--api-key", SECRET, "--port", "7000", `TOKEN=${TOKEN}`] } } });
// A plugin switched on and one switched off.
const pluginRoot = path.join(home, ".claude", "plugins", "cache", "market", "sample", "1.0.0");
write(path.join(pluginRoot, ".claude-plugin", "plugin.json"), { name: "sample", description: "Sample plugin", version: "1.0.0" });
write(path.join(pluginRoot, "skills", "deploy", "SKILL.md"), md("deploy", "Plugin deploy skill"));
write(path.join(pluginRoot, "hooks", "hooks.json"), { hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/start.mjs"] }] }] } });
const offRoot = path.join(home, ".claude", "plugins", "cache", "market", "off", "1.0.0");
write(path.join(offRoot, "skills", "hidden", "SKILL.md"), md("hidden", "Must not show"));
write(path.join(home, ".claude", "plugins", "installed_plugins.json"), { version: 2, plugins: { "sample@market": [{ scope: "user", installPath: pluginRoot, version: "1.0.0" }], "off@market": [{ scope: "user", installPath: offRoot }] } });
// Codex.
write(path.join(home, ".codex", "config.toml"), [
  'notify = ["notifier", "--secret", "' + SECRET + '"]',
  "",
  "[mcp_servers.docs]",
  'command = "docs-mcp"',
  'args = ["--stdio"]',
  `env = { DOCS_TOKEN = "${TOKEN}" }`,
  "",
  "[mcp_servers.web]",
  'url = "https://mcp.example.test/web"',
  'bearer_token_env_var = "WEB_TOKEN"',
  "[mcp_servers.web.http_headers]",
  `"X-Api-Key" = "${SECRET}"`,
  "",
  `[projects.'${repo}']`,
  'trust_level = "untrusted"'
].join("\n"));
write(path.join(home, ".codex", "prompts", "draft.md"), "---\ndescription: Draft a note\n---\nWrite $1\n");
write(path.join(home, ".agents", "skills", "deploy", "SKILL.md"), md("deploy", "Codex user deploy"));
write(path.join(repo, ".agents", "skills", "deploy", "SKILL.md"), md("deploy", "Codex project deploy"));
write(path.join(repo, ".codex", "config.toml"), '[mcp_servers.docs]\ncommand = "project-docs"\n');
write(path.join(project, ".codex", "agents", "reviewer.toml"), 'name = "reviewer"\ndescription = "Reviews changes"\ndeveloper_instructions = """\nBe brief.\n"""\n');
write(path.join(project, ".codex", "hooks.json"), "not json at all");
// OpenCode.
write(path.join(home, ".config", "opencode", "opencode.jsonc"), `{
  // the global config
  "mcp": { "search": { "type": "remote", "url": "https://mcp.example.test/search", "headers": { "Authorization": "Bearer ${TOKEN}" }, }, },
  "agent": { "planner": { "description": "Global planner" } },
}`);
write(path.join(project, "opencode.json"), { mcp: { servers: { search: { type: "local", command: ["search-local", "--key", SECRET], environment: { SEARCH_KEY: SECRET } } } } });
write(path.join(project, ".opencode", "agents", "planner.md"), md("planner", "Project planner"));
write(path.join(project, ".opencode", "command", "ship.md"), "---\ndescription: Ship it\n---\nShip\n");

// ---------- tests ----------
test("Claude: precedence, levels, plugins, hooks and a broken file", async () => {
  const c = agentOf(await read(), "Claude");
  const all = [...c.project, ...c.global];
  // Skills: personal over project; one row, the other in overrides.
  const deploys = all.filter(i => i.kind === "skill" && i.name === "deploy");
  assert.equal(deploys.length, 1);
  assert.equal(deploys[0].level, "user");
  assert.ok(c.global.includes(deploys[0]));
  assert.deepEqual(deploys[0].overrides.map(o => o.level), ["project"]);
  assert.ok(find(c.project, "skill", "build"));
  assert.ok(find(c.project, "skill", "root-skill"), "the repository root's .claude/skills is read");
  assert.equal(find(c.global, "skill", "only-user").description, "Quoted: user only");
  assert.equal(find(c.global, "command", "team:lint").description, "Folded description");
  // Subagents: the project's over the user's.
  const helper = all.filter(i => i.kind === "agent" && i.name === "helper");
  assert.equal(helper.length, 1);
  assert.equal(helper[0].level, "project");
  assert.equal(helper[0].description, "Project helper agent");
  // MCP: local over project over user.
  const shared = all.filter(i => i.kind === "mcp" && i.name === "shared");
  assert.equal(shared.length, 1);
  assert.equal(shared[0].level, "local");
  assert.deepEqual(shared[0].overrides.map(o => o.level).sort(), ["project", "user"]);
  // Plugin: on is listed with its namespaced items, off is not.
  assert.ok(find(c.global, "plugin", "sample@market"));
  assert.ok(find(c.global, "skill", "sample:deploy"));
  assert.ok(!all.some(i => i.name.includes("hidden") || i.name.startsWith("off")));
  const start = all.find(i => i.kind === "hook" && i.event === "SessionStart");
  assert.equal(start.description, "node ${CLAUDE_PLUGIN_ROOT}/start.mjs");
  assert.equal(start.matcher, "startup");
  // Hooks of every level, all kept.
  assert.ok(c.global.some(i => i.kind === "hook" && i.event === "PreToolUse" && i.matcher === "Bash"));
  assert.ok(c.project.some(i => i.kind === "hook" && i.event === "Stop" && i.level === "project"));
  // settings.local.json is broken: an error item, the rest still read.
  const err = c.project.find(i => i.kind === "error");
  assert.equal(err.level, "local");
  assert.ok(err.file.endsWith("settings.local.json"));
});

test("Claude: CLAUDE_CONFIG_DIR moves the folder and .claude.json", async () => {
  const other = path.join(temp, "other-config");
  write(path.join(other, "skills", "moved", "SKILL.md"), md("moved", "From the moved folder"));
  write(path.join(other, ".claude.json"), { mcpServers: { moved: { command: "moved-server" } } });
  const c = agentOf(await read(project, { CLAUDE_CONFIG_DIR: other }), "Claude");
  assert.ok(find(c.global, "skill", "moved"));
  assert.ok(find(c.global, "mcp", "moved"));
  assert.ok(!find(c.global, "skill", "only-user"));
});

test("Claude: managed-mcp.json takes over the other servers", async () => {
  write(path.join(env.ProgramFiles, "ClaudeCode", "managed-mcp.json"), { mcpServers: { company: { type: "http", url: "https://mcp.example.test/company" } } });
  try {
    const c = agentOf(await read(), "Claude");
    const all = [...c.project, ...c.global];
    assert.equal(find(c.global, "mcp", "company").level, "managed");
    assert.ok(all.filter(i => i.kind === "mcp" && i.level !== "managed").every(i => i.disabled));
  } finally { fs.rmSync(path.join(env.ProgramFiles, "ClaudeCode"), { recursive: true, force: true }); }
});

test("No secret value leaves: env and headers as names, arguments and URLs redacted", async () => {
  const r = await read();
  const text = JSON.stringify(r);
  for (const s of [SECRET, TOKEN]) assert.ok(!text.includes(s), `a secret leaked: ${s.slice(0, 6)}...`);
  const c = agentOf(r, "Claude"), all = [...c.project, ...c.global];
  const remote = find(all, "mcp", "remote");
  assert.deepEqual(remote.headerKeys, ["Authorization"]);
  assert.match(remote.url, /api_key=REDACTED/);
  assert.match(remote.url, /region=eu/);
  const tool = find(all, "mcp", "tool");
  assert.equal(tool.command, `tool-server --api-key ${REDACTED} --port 7000 TOKEN=${REDACTED}`);
  const user = find(all, "mcp", "shared").overrides; // the user's env is gone with it, and was names only anyway
  assert.ok(user);
  const codex = agentOf(r, "Codex"), cAll = [...codex.project, ...codex.global];
  const web = cAll.find(i => i.kind === "mcp" && i.name === "web");
  assert.deepEqual(web.headerKeys.sort(), ["Authorization", "X-Api-Key"]);
  const o = agentOf(r, "OpenCode"), search = [...o.project, ...o.global].find(i => i.kind === "mcp" && i.name === "search");
  assert.deepEqual(search.envKeys, ["SEARCH_KEY"]);
  assert.ok(!search.command.includes(SECRET));
  // The helpers on their own.
  assert.deepEqual(redactArgs(["--password", "hunter2", "--name", "box"]), ["--password", REDACTED, "--name", "box"]);
  assert.deepEqual(redactArgs(["API_KEY=abc", "PATH=/usr/bin", "--auth=xyz"]), [`API_KEY=${REDACTED}`, "PATH=/usr/bin", `--auth=${REDACTED}`]);
  assert.equal(redactUrl("https://user:pass@mcp.example.test/x?token=abc&q=1"), `https://${REDACTED}@mcp.example.test/x?token=${REDACTED}&q=1`);
  assert.equal(redactArgs(["eyJhbGciOiJIUzI1NiJ9.e30.abc"])[0], REDACTED);
  assert.equal(redactArgs(["@scope/package-name"])[0], "@scope/package-name");
});

test("Codex: layers, untrusted project, skills side by side, prompts, subagents, broken hooks.json", async () => {
  const c = agentOf(await read(), "Codex"), all = [...c.project, ...c.global];
  const docs = all.filter(i => i.kind === "mcp" && i.name === "docs");
  assert.equal(docs.length, 1);
  assert.equal(docs[0].level, "project");
  assert.equal(docs[0].untrusted, true, "the project is not trusted in config.toml");
  assert.deepEqual(docs[0].overrides.map(o => o.level), ["user"]);
  assert.equal(all.filter(i => i.kind === "skill" && i.name === "deploy").length, 2, "Codex lists both");
  const prompt = find(c.global, "command", "prompts:draft");
  assert.equal(prompt.description, "Draft a note");
  assert.equal(find(c.project, "agent", "reviewer").description, "Reviews changes");
  assert.ok(c.global.some(i => i.kind === "hook" && i.event === "notify" && i.description.includes(REDACTED)));
  assert.ok(c.project.some(i => i.kind === "error" && i.file.endsWith("hooks.json")));
});

test("Codex: a trusted project is not marked", async () => {
  const cfg = path.join(home, ".codex", "config.toml");
  const was = fs.readFileSync(cfg, "utf8");
  fs.writeFileSync(cfg, was.replace('"untrusted"', '"trusted"'));
  try {
    const c = agentOf(await read(), "Codex");
    assert.ok(!c.project.some(i => i.untrusted));
  } finally { fs.writeFileSync(cfg, was); }
});

test("OpenCode: JSONC, V1 and V2 MCP shapes, project over global, Claude skills", async () => {
  const o = agentOf(await read(), "OpenCode"), all = [...o.project, ...o.global];
  const search = all.filter(i => i.kind === "mcp" && i.name === "search");
  assert.equal(search.length, 1);
  assert.equal(search[0].level, "project");
  assert.equal(search[0].transport, "local");
  assert.deepEqual(search[0].overrides.map(x => x.level), ["user"]);
  const planner = all.filter(i => i.kind === "agent" && i.name === "planner");
  assert.equal(planner.length, 1);
  assert.equal(planner[0].description, "Project planner");
  assert.ok(find(o.project, "command", "ship"), "the singular command/ folder is read");
  assert.equal(find(all, "skill", "deploy").level, "project", "the project's .claude/skills beats ~/.claude/skills");
  assert.ok(find(o.project, "skill", "root-skill"));
});

test("Missing folders and an empty home: nothing, no error", async () => {
  const empty = path.join(temp, "empty-home"), folder = path.join(empty, "empty-project");
  fs.mkdirSync(empty, { recursive: true });
  fs.mkdirSync(folder, { recursive: true });
  const r = await readAgentSetup(folder, { home: empty, env, platform: "win32" });
  assert.deepEqual(r.agents.map(a => a.agent), ["Claude", "Codex", "OpenCode"]);
  for (const a of r.agents) assert.deepEqual([a.project.length, a.global.length], [0, 0], a.agent);
});

test("The readers: TOML, JSONC, front matter", () => {
  const t = parseToml(`# c\ntitle = "a \\"b\\""\n[a.b]\nx = 1_000\ny = [1, 2,\n  3,]\nz = { k = 'v', n.m = true }\n[[arr]]\nn = 1\n[[arr]]\nn = 2\ns = """\nline\n"""\nd = 2026-01-01\n`);
  assert.deepEqual(t, { title: 'a "b"', a: { b: { x: 1000, y: [1, 2, 3], z: { k: "v", n: { m: true } } } }, arr: [{ n: 1 }, { n: 2, s: "line\n", d: "2026-01-01" }] });
  assert.throws(() => parseToml("a = \n"), SyntaxError);
  assert.throws(() => parseToml("a = 1\na = 2\n"), SyntaxError);
  assert.deepEqual(parseJsonc('{ "a": "x // not a comment", /* c */ "b": [1, 2,], }'), { a: "x // not a comment", b: [1, 2] });
  assert.deepEqual(parseFrontMatter("---\nname: x\ndescription: |\n  one\n  two\nother: 'it''s'\n---\nbody"), { name: "x", description: "one two", other: "it's" });
  assert.equal(parseFrontMatter("no front matter"), null);
});

test("A key named __proto__, constructor or toString is a plain key of its table", async () => {
  const before = Reflect.ownKeys(Object.prototype).length;
  const clean = () => {
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).error, undefined);
    assert.equal(Reflect.ownKeys(Object.prototype).length, before, "Object.prototype has no new member");
  };
  const header = parseToml('[__proto__]\npolluted = "yes"\nerror = "x"\n');
  assert.equal(Object.getOwnPropertyDescriptor(header, "__proto__").value.polluted, "yes");
  assert.equal(Object.getPrototypeOf(header), Object.prototype);
  clean();
  const dotted = parseToml('__proto__.polluted = "yes"\na.__proto__.polluted = "yes"\n');
  assert.equal(Object.getOwnPropertyDescriptor(dotted, "__proto__").value.polluted, "yes");
  assert.equal(Object.getOwnPropertyDescriptor(dotted.a, "__proto__").value.polluted, "yes");
  clean();
  const inline = parseToml('t = { __proto__ = { polluted = "yes" }, __proto__.error = "x" }\nu = { __proto__.polluted = "yes" }\n[[__proto__.list]]\npolluted = "yes"\n');
  assert.deepEqual(Object.keys(inline.t), ["__proto__"]);
  assert.equal(Object.getOwnPropertyDescriptor(inline.t, "__proto__").value.error, "x");
  assert.equal(Object.getPrototypeOf(inline.t), Object.prototype);
  assert.equal(inline.t.polluted, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(inline.u, "__proto__").value.polluted, "yes");
  assert.equal(Object.getOwnPropertyDescriptor(inline, "__proto__").value.list[0].polluted, "yes");
  clean();
  // Names every object inherits are keys too, as a value and as a table.
  const names = parseToml('constructor = 1\ntoString = "text"\n[hasOwnProperty]\nx = 1\n[valueOf.inner]\ny = 2\n[[isPrototypeOf]]\nz = 3\n');
  assert.deepEqual(Object.keys(names), ["constructor", "toString", "hasOwnProperty", "valueOf", "isPrototypeOf"]);
  assert.deepEqual([names.constructor, names.toString, names.hasOwnProperty.x, names.valueOf.inner.y, names.isPrototypeOf[0].z], [1, "text", 1, 2, 3]);
  assert.throws(() => parseToml("constructor = 1\nconstructor = 2\n"), SyntaxError);
  clean();
  const fm = parseFrontMatter("---\n__proto__: kept\nconstructor: also\n---\n");
  assert.deepEqual(Object.keys(fm), ["__proto__", "constructor"]);
  assert.equal(Object.getOwnPropertyDescriptor(fm, "__proto__").value, "kept");
  assert.equal(Object.getOwnPropertyDescriptor(parseJsonc('{ "__proto__": { "polluted": "yes" }, }'), "__proto__").value.polluted, "yes");
  clean();

  // A project whose files use such names is read like any other.
  const odd = path.join(temp, "odd-home"), folder = path.join(odd, "odd-project");
  write(path.join(folder, ".codex", "config.toml"), '[__proto__]\nerror = "x"\npolluted = "yes"\n\n[mcp_servers.__proto__]\ncommand = "proto-server"\n\n[mcp_servers.constructor]\ncommand = "ctor-server"\n\n[hooks.__proto__]\npolluted = "yes"\n');
  write(path.join(folder, ".claude", "settings.json"), '{ "enabledPlugins": { "__proto__": { "odd@market": true }, "constructor": true } }');
  write(path.join(odd, ".claude", "plugins", "installed_plugins.json"), { version: 2, plugins: { "odd@market": [{ scope: "user", installPath: path.join(odd, "nowhere") }], constructor: [{ scope: "user", installPath: path.join(odd, "nowhere") }] } });
  const r = await readAgentSetup(folder, { home: odd, env, platform: "win32" });
  clean();
  const codex = agentOf(r, "Codex"), cAll = [...codex.project, ...codex.global];
  assert.deepEqual(cAll.filter(i => i.kind === "error"), []);
  assert.equal(find(cAll, "mcp", "__proto__").command, "proto-server");
  assert.equal(find(cAll, "mcp", "constructor").command, "ctor-server");
  const claude = agentOf(r, "Claude"), plugins = [...claude.project, ...claude.global].filter(i => i.kind === "plugin");
  assert.deepEqual(plugins.map(i => i.name), ["constructor"], "a plugin is on only where a settings file names it");
});

test("Mesh: agentSetup.get answers for a folder of the host, and refuses a relative one", async () => {
  const { createServed } = require("../src/mesh/serve");
  const host = Object.assign(new EventEmitter(), { home, sessions: {}, terminals: {}, launch: {}, git: {}, setup: {} });
  const served = createServed({ host });
  const r = await served.api("agentSetup.get", { dir: project }, { id: "peer" });
  assert.equal(r.agents.length, 3);
  assert.ok(find(agentOf(r, "Claude").project, "skill", "build"));
  assert.throws(() => served.api("agentSetup.get", { dir: "relative/folder" }, { id: "peer" }), e => e.code === "folderNotAbsolute");
  assert.throws(() => served.api("agentSetup.get", { dir: path.join(temp, "nope") }, { id: "peer" }), e => e.code === "folderMissing");
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n${e.stack}`); }
  }
  fs.rmSync(temp, { recursive: true, force: true });
  console.log(`${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
