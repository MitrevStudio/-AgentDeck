// Where a link clicked in a terminal opens, in prefs.js ("linksIn"): the system's browser until a window of
// AgentDeck's own is chosen; what is saved, and what a change announces.
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

let root = {};
const written = [];
const stubs = {
  electron: { app: { isPackaged: true, getPath: () => "" }, nativeTheme: { shouldUseDarkColors: false, on: () => {} } },
  [path.join(__dirname, "../src/voice/settings.js")]: { readRoot: () => root, writeRoot: patch => { written.push(patch); return Promise.resolve(); } }
};
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") return stubs.electron;
  const file = parent && request.startsWith(".") ? path.join(path.dirname(parent.filename), request) : request;
  return stubs[file] || stubs[`${file}.js`] || load.call(this, request, parent, isMain);
};
const prefs = require("../src/prefs");

(async () => {
  // Nothing stored, or nothing usable: the system's browser.
  for (const terminal of [undefined, "app", {}, { linksIn: "chrome" }, { linksIn: true }]) {
    root = terminal === undefined ? {} : { terminal };
    prefs.load();
    assert.equal(prefs.get().linksIn, "system");
  }
  assert.deepEqual(prefs.get().linkTargets, ["system", "app"], "the choices the Settings page offers");
  // Stored: as stored.
  root = { terminal: { linksIn: "app" } };
  prefs.load();
  assert.equal(prefs.get().linksIn, "app");

  const changes = [];
  prefs.on("changed", (snapshot, keys) => changes.push({ keys, linksIn: snapshot.linksIn }));
  await prefs.set({ linksIn: "system" });
  assert.deepEqual(changes.at(-1), { keys: ["linksIn"], linksIn: "system" });
  assert.equal(written.at(-1).terminal.linksIn, "system");
  await prefs.set({ linksIn: "app" });
  assert.equal(written.at(-1).terminal.linksIn, "app");
  const mark = { changes: changes.length, written: written.length };
  await prefs.set({ linksIn: "app" });
  await prefs.set({ linksIn: "firefox" });
  assert.deepEqual({ changes: changes.length, written: written.length }, mark, "the same value, or none of the choices: nothing announced, nothing written");
  // Another setting saved keeps it.
  await prefs.set({ agentLoad: !prefs.get().agentLoad });
  assert.equal(written.at(-1).terminal.linksIn, "app");
  console.log("prefs links: ok");
})().catch(err => { console.error(err); process.exit(1); });
