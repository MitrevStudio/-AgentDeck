// Live Mode's ends in main.js, which cannot be loaded outside Electron: the two handlers are cut out of main.js's own
// text and run over fakes, so the code tested is the code shipped.
// - The manager window closed: the conversation is stopped (nothing else would show it is on), whatever its stop does.
// - Quitting: Live Mode's dispose() runs beside voice's, never in front of it - one that hangs or fails does not hold
//   up voice.dispose(), and the quit still comes after the grace period.
// And orchestrator.js resolveProject: another computer's project is found by its folder name in either path syntax.
// Run: node scripts/test-live-mode-lifecycle-main.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { resolveProject } = require("../src/orchestrator");

const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// The arrow function that starts at `head` in main.js, by matching its braces.
function cut(head) {
  const at = main.indexOf(head);
  assert.ok(at >= 0, `main.js has no ${head}`);
  const open = main.indexOf("{", at + head.length - 1);
  let depth = 0;
  for (let i = open; i < main.length; i++) {
    if (main[i] === "{") depth++;
    else if (main[i] === "}" && --depth === 0) return main.slice(at + head.indexOf("(") + 1, i + 1).replace(/^"[^"]+",\s*/, "");
  }
  throw new Error(`unbalanced: ${head}`);
}
// The handler as a function over `names`, read from the object given (as main.js's own variables would be).
function build(code, names) {
  // eslint-disable-next-line no-new-func
  return new Function("v", `let { ${names.join(", ")} } = v; return (${code});`);
}

const closedCode = cut('managerWin.on("closed", () => {');
const quitCode = cut('app.on("before-quit", e => {');
const closedNames = ["managerWin", "liveMode", "trayHintShown", "tray", "prefs", "hotkey", "balloon", "t", "hotkeyLabel", "console"];
const quitNames = ["quitReady", "quitting", "meetings", "liveMode", "voiceStarting", "voice", "host", "saveWorkspaceFinal", "transfers", "served", "QUIT_GRACE_MS", "app", "console"];

function closedWith(liveMode) {
  const logged = [];
  const handler = build(closedCode, closedNames)({
    managerWin: {}, liveMode, trayHintShown: true, tray: null, prefs: { get: () => ({}) }, hotkey: "", balloon() {}, t: k => k, hotkeyLabel: () => "",
    console: { error: (...a) => logged.push(a.join(" ")) }
  });
  return { handler, logged };
}

function quitWith(liveMode, graceMs = 60) {
  const seen = [], logged = [];
  const fakeApp = { quit: () => seen.push("app.quit") };
  const handler = build(quitCode, quitNames)({
    quitReady: false, quitting: false, liveMode, voiceStarting: Promise.resolve(), QUIT_GRACE_MS: graceMs, app: fakeApp,
    meetings: { holdsQuit: () => false, shutdown: async () => {} },
    voice: { dispose: async () => { seen.push("voice.dispose"); } },
    host: { flush: async () => {} }, saveWorkspaceFinal: async () => {}, transfers: { dispose: async () => {} }, served: { files: { dispose: async () => {} } },
    console: { error: (...a) => logged.push(a.join(" ")) }
  });
  return { run: () => handler({ preventDefault() {} }), seen, logged };
}

(async () => {
  // ---------- the manager window closed ----------
  {
    let stops = 0;
    const { handler, logged } = closedWith({ stop: async () => { stops++; return { ok: true }; }, isOn: () => true });
    handler();
    await settle();
    assert.equal(stops, 1, "closing the window stops Live Mode");
    assert.deepEqual(logged, []);
  }
  {
    // Off (or not set up at all): stop() is a no-op there, and asked all the same - a start under way is caught too.
    let stops = 0;
    const { handler } = closedWith({ stop: async () => { stops++; return { ok: true }; }, isOn: () => false });
    handler();
    await settle();
    assert.equal(stops, 1);
    assert.doesNotThrow(() => closedWith(null).handler(), "no Live Mode (voice not set up): nothing to do");
  }
  {
    // A stop that throws or rejects: the window still goes, the failure is logged, nothing is thrown out of the handler.
    const sync = closedWith({ stop() { throw new Error("boom"); } });
    assert.doesNotThrow(() => sync.handler());
    const late = closedWith({ stop: async () => { throw new Error("late"); } });
    assert.doesNotThrow(() => late.handler());
    await settle(); await settle();
    assert.equal(sync.logged.length, 1); assert.match(sync.logged[0], /boom/);
    assert.equal(late.logged.length, 1); assert.match(late.logged[0], /late/);
  }
  {
    // The real Live Mode, never started: stop() answers ok and starts nothing.
    const { initLiveMode } = require("../src/live-mode");
    const lm = initLiveMode({ handle() {}, send() {}, t: k => k });
    const { handler } = closedWith(lm);
    handler();
    await settle();
    assert.equal(lm.isOn(), false);
    assert.equal(lm.parts(), null, "closing the window does not build Live Mode's parts");
    await lm.dispose();
  }

  // ---------- quitting ----------
  {
    // dispose() that never ends: voice is disposed at once, and the quit comes once the grace period is over.
    const q = quitWith({ dispose: () => new Promise(() => {}) });
    q.run();
    await settle(); await settle();
    assert.deepEqual(q.seen, ["voice.dispose"], "voice does not wait for Live Mode");
    await wait(120);
    assert.deepEqual(q.seen, ["voice.dispose", "app.quit"]);
    assert.deepEqual(q.logged, []);
  }
  for (const dispose of [async () => { throw new Error("gone"); }, () => { throw new Error("sync"); }]) {
    // dispose() that fails: voice still disposed, the quit not held, and not logged as voice failing.
    const q = quitWith({ dispose });
    q.run();
    await wait(20);
    assert.deepEqual(q.seen, ["voice.dispose", "app.quit"]);
    assert.deepEqual(q.logged, []);
  }
  {
    // No Live Mode at all.
    const q = quitWith(null);
    q.run();
    await wait(20);
    assert.deepEqual(q.seen, ["voice.dispose", "app.quit"]);
  }
  {
    // A normal end: both are asked, the quit follows without waiting out the grace period.
    let disposed = 0;
    const q = quitWith({ dispose: async () => { disposed++; } }, 5000);
    q.run();
    await wait(20);
    assert.equal(disposed, 1);
    assert.deepEqual(q.seen, ["voice.dispose", "app.quit"]);
  }

  // ---------- another computer's project by its folder name ----------
  {
    const data = { registry: { projects: [
      { node: "n1", name: "Billing", path: "C:\\work\\billing-api\\" },
      { node: "n1", name: "Front", path: "/home/dev/shop-front" },
      { node: "n2", name: "Other", path: "D:\\src\\billing-api" },
      { name: "Local", path: path.join(__dirname, "local-app") }
    ] } };
    const norm = p => String(p).replace(/\\/g, "/").toLowerCase();
    assert.equal(resolveProject(data, "billing-api", { norm, node: "n1" }).name, "Billing", "a Windows path's last folder");
    assert.equal(resolveProject(data, "BILLING-API", { norm, node: "n1" }).name, "Billing");
    assert.equal(resolveProject(data, "shop-front", { norm, node: "n1" }).name, "Front", "a POSIX path's last folder");
    assert.equal(resolveProject(data, "c:/work/billing-api", { norm, node: "n1" }).name, "Billing", "the path in the other syntax");
    assert.equal(resolveProject(data, "billing-api", { norm, node: "n2" }).name, "Other");
    assert.equal(resolveProject(data, "local-app", { norm }).name, "Local");
    assert.throws(() => resolveProject(data, "work", { norm, node: "n1" }), /No project matches/, "a folder above is not the project's folder");
  }

  console.log("live-mode lifecycle (main.js): ok");
})().catch(error => { console.error(error); process.exit(1); });
