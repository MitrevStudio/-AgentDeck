// "Move here" (host/launch.js takeOverSession): whether the session is gone decides, not the exit code of the script
// that stops it - one that failed after the session had ended is no failure, or the user hears of an error and the
// session is left closed and not resumed. The script is a stand-in here, the session a node process.
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const { test } = require("node:test");

let script = () => {};
cp.execFile = (_file, _args, _opts, cb) => script(cb); // before launch.js takes it
const { createLaunch } = require("../src/host/launch");
const failed = code => Object.assign(new Error("failed"), { code });

async function world(run) {
  const child = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise(resolve => child.once("spawn", resolve));
  const logged = [];
  const launch = createLaunch({
    dataDir: __dirname, terminals: { getTabs: () => [] }, sessions: {}, findTranscript: () => __filename, log: (...a) => logged.push(a.join(" ")),
    liveSessions: async () => [{ agent: "Claude", id: "sess-1111", pid: child.pid, procStart: "", cwd: __dirname, status: "idle" }]
  });
  try { await run({ launch, child, logged }); } finally { child.kill(); }
}

test("a script that failed after the session ended: moved", () => world(async ({ launch, child, logged }) => {
  script = cb => { child.once("exit", () => cb(failed(1))); child.kill(); };
  assert.equal((await launch.takeOverSession("Claude", "sess-1111")).id, "sess-1111");
  assert.match(logged.join("\n"), /code 1.*gone/);
}));
test("a session that still runs: refused", () => world(async ({ launch }) => {
  script = cb => cb(failed(1));
  await assert.rejects(launch.takeOverSession("Claude", "sess-1111"), e => e.code === "moveStopFailed");
}));
test("AgentDeck inside the session: refused as that", () => world(async ({ launch }) => {
  script = cb => cb(failed(4));
  await assert.rejects(launch.takeOverSession("Claude", "sess-1111"), e => e.code === "moveHostsAgentDeck");
}));
