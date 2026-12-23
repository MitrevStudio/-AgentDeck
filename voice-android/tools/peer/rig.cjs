// A hidden Electron with WebRTC pages (electron-main.cjs, page.js) as an object of this process. Its profile is a
// temporary folder that goes with it, and it ends when this process does, killed or not.
//
// startRig({ log }) -> { pid, open() -> page, stop() }
//   page.call(fn, ...args): a function of page.js's `peer`; page.kill(): the renderer dies without a word;
//   page.close(): its window goes.
// The electron is AgentDeck's own (AGENTDECK_REPO: another checkout), or ELECTRON_PATH.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = process.env.AGENTDECK_REPO || path.resolve(__dirname, "../../..");

function electronPath() {
  if (process.env.ELECTRON_PATH) return process.env.ELECTRON_PATH;
  const at = require.resolve("electron", { paths: [REPO] });
  return require(at);
}

function startRig({ log = () => {} } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-voice-peer-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronPath(), [path.join(__dirname, "electron-main.cjs"), `--user-data-dir=${profile}`], { env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const waiting = new Map();
  let id = 0, up, down;
  const ready = new Promise((resolve, reject) => { up = resolve; down = reject; });
  ready.catch(() => {});
  child.on("message", m => {
    if (m.ready) return up();
    if (m.log) return log(m.log);
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) m.error ? w.reject(new Error(m.error)) : w.resolve(m.value);
  });
  const gone = new Promise(resolve => {
    const end = why => {
      const e = new Error(`the WebRTC browser ended (${why})`);
      down(e);
      for (const w of waiting.values()) w.reject(e);
      waiting.clear();
      resolve();
    };
    child.once("error", e => end(e.message));
    child.once("exit", code => end(code));
  });
  const ask = async m => {
    await ready;
    return new Promise((resolve, reject) => {
      if (!child.connected) return reject(new Error("the WebRTC browser is gone"));
      const n = ++id;
      waiting.set(n, { resolve, reject });
      child.send({ id: n, ...m }, e => { if (e) { waiting.delete(n); reject(e); } });
    });
  };
  let stopped = null;
  return {
    pid: child.pid, ready,
    async open() {
      const window = await ask({ cmd: "open" });
      return { window, call: (fn, ...args) => ask({ cmd: "call", window, fn, args }), kill: () => ask({ cmd: "kill", window }), pid: () => ask({ cmd: "pid", window }), close: () => ask({ cmd: "close", window }) };
    },
    stop: () => (stopped ||= (async () => {
      if (child.exitCode === null && child.connected) child.send({ cmd: "quit" }, () => {});
      const timer = setTimeout(() => child.kill(), 3000); // this one's own process, by its handle
      await gone;
      clearTimeout(timer);
      // Its helper processes let go of the profile a moment later.
      for (let i = 0; i < 80; i++) { try { fs.rmSync(profile, { recursive: true, force: true }); return; } catch { await new Promise(resolve => setTimeout(resolve, 150)); } }
      log(`left behind: ${profile}`);
    })())
  };
}

module.exports = { startRig, REPO };
