// AgentDeck's MCP server (orchestrator.js) among the servers of the user's own Claude Code sessions: an entry
// "agentdeck" in Claude Code's user configuration (~/.claude.json mcpServers), so every session started on this
// computer - in AgentDeck or outside it - has the command centre's tools. Looked at on every start of the app: the
// port can change (taken at a start), and an entry left pointing at the old one would only fail.
//
// The file is Claude Code's, and its sessions write it all the time: it is only read here. What changes it is Claude
// Code itself (`claude mcp remove`, `claude mcp add-json`), the entry given on stdin - the token is in no command line.
// An entry of that name that is not one of AgentDeck's (anything but an http server on this computer's loopback with
// a token of the shape AgentDeck makes) is the user's own and stays as it is. Switched off in Settings (prefs.js
// claudeTools), AgentDeck's entry is taken out again.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const NAME = "agentdeck";
const TIMEOUT_MS = 30000;

const configFile = (env = process.env) => path.join(env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
const isOurs = e => e?.type === "http" && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(String(e.url || "")) && /^Bearer [0-9a-f]{48}$/.test(String(e.headers?.Authorization || ""));
const same = (a, b) => a?.type === b.type && a.url === b.url && a.headers?.Authorization === b.headers.Authorization;

function run(claude, args, input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(claude.file, [...claude.pre, ...args], { windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("timeout")); }, TIMEOUT_MS);
    child.stdout.resume();
    child.stderr.setEncoding("utf8").on("data", d => { err += d; });
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(err.trim().slice(0, 300) || `exit ${code}`)); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// server: { type: "http", url, headers: { Authorization } } as orchestrator/mcp.json has it; claude: day.js
// findClaude()'s answer (null: no Claude Code here). -> "current" (nothing to do), "added", "foreign" (the user's own
// entry of that name), "noClaude". Throws what Claude Code said when it refused.
async function register({ server, claude, env = process.env }) {
  if (!claude) return "noClaude";
  let have = null;
  try { have = JSON.parse(fs.readFileSync(configFile(env), "utf8"))?.mcpServers?.[NAME] ?? null; } catch {}
  if (have && !isOurs(have)) return "foreign";
  if (have && same(have, server)) return "current";
  if (have) await run(claude, ["mcp", "remove", "--scope", "user", NAME], "", env);
  await run(claude, ["mcp", "add-json", "--scope", "user", NAME, "-"], JSON.stringify(server), env);
  return "added";
}

// -> "absent" (none of AgentDeck's there), "removed", "noClaude".
async function unregister({ claude, env = process.env }) {
  let have = null;
  try { have = JSON.parse(fs.readFileSync(configFile(env), "utf8"))?.mcpServers?.[NAME] ?? null; } catch {}
  if (!have || !isOurs(have)) return "absent";
  if (!claude) return "noClaude";
  await run(claude, ["mcp", "remove", "--scope", "user", NAME], "", env);
  return "removed";
}

module.exports = { register, unregister, configFile, NAME };
