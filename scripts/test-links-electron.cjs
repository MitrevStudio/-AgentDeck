// Links in AgentDeck's terminals in the REAL app, end to end on one machine: the true src/main.js with its preload and
// its page, started as `electron -r <this file> <repo>` on a throwaway profile (AGENTDECK_USER_DATA) and a throwaway
// home (USERPROFILE/HOME: no session, credential or key of the user is read).
//
// This file has two roles (as scripts/test-ports-electron.cjs):
//   * the driver (plain Node, `node scripts/test-links-electron.cjs`): a web page on loopback for the links to lead
//     to, a program that prints the links in a terminal, and the steps below, asked of the app over the child's IPC;
//   * the hook (inside Electron's main process, before main.js is loaded: LINKS_E2E_HOOK): it replaces what would
//     reach outside the test - shell.openExternal (recorded, no browser opens), globalShortcut.register (no global
//     hotkey is taken), Tray.displayBalloon, src/voice/native.js's supported() (voice off; Settings is a voice window,
//     so there is none) and the mesh (loopback, not announced) - and answers the driver: run a script in the manager
//     window, real mouse and key events (webContents.sendInputEvent), screenshots, the windows the app opened for
//     links, prefs.set (what Settings does), app.quit. Nothing under src/ is changed for it.
//
// Checked, each on the real page with real clicks:
//   * "Open links in" is the system's browser until chosen otherwise;
//   * an address in a terminal's text is a link: one click hands it to the system's browser - the exact address,
//     once, with no question asked and no window opened;
//   * a link with a text of its own (OSC 8) opens the address behind the text, and shows it while pointed at;
//   * a link that is not http or https opens nothing;
//   * a double click opens once;
//   * with "a window of AgentDeck's" chosen, a click opens the page in a window that has none of AgentDeck's
//     interfaces (no preload) and cookies of its own, and nothing goes to the system's browser; the page comes
//     through the proxy of Settings -> Network (a small one on loopback here);
//   * the manager page cannot open a window by itself: what asks for one goes the same way as a link;
//   * the choice is saved in settings.json; quitting leaves no process behind.
//
// Screenshots go to LINKS_E2E_SHOTS (default: <repo>/.tmp/links-e2e). LINKS_E2E_VERBOSE=1 prints the app's output.
// Windows is where this was run. The app's window comes up on screen and takes the focus for the length of the test
// (about 30 seconds); its tray icon shows meanwhile. The pointer and the keys are the page's own (sendInputEvent),
// not the system's - but a real pointer moved over the window in that time can get in the way.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, ".."), SRC = path.join(ROOT, "src");

// ====================================================== the hook ======================================================
if (process.versions.electron && process.env.LINKS_E2E_HOOK) {
  const { app, shell, session, globalShortcut, Tray, BrowserWindow } = require("electron");
  const opened = [];
  shell.openExternal = async url => { opened.push(String(url)); };
  globalShortcut.register = () => false;
  Tray.prototype.displayBalloon = function () {};
  // main.js asks voice/native.js whether voice can run here before it loads any of it: this answer keeps it off.
  const Module = require("node:module");
  const native = require.resolve(path.join(SRC, "voice", "native.js"));
  const fake = new Module(native);
  Object.assign(fake, { filename: native, loaded: true, exports: { supported: () => false, platform: null } });
  require.cache[native] = fake;
  // The mesh stays on this machine: loopback only, not announced.
  const links = require(path.join(SRC, "mesh", "links.js"));
  const createLinks = links.createLinks;
  links.createLinks = opts => createLinks({ ...opts, discover: false, listen: "127.0.0.1" });

  const isManager = w => !w.isDestroyed() && /\/src\/index\.html$/.test(w.webContents.getURL().split(/[?#]/)[0]);
  const manager = () => {
    const w = BrowserWindow.getAllWindows().find(isManager);
    if (!w) throw new Error("the manager window is not there");
    return w;
  };
  const within = (promise, ms, what) => Promise.race([promise, new Promise((_r, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms: ${what}`)), ms))]);
  // The windows showing a web page: those the app opened for links.
  const webWindows = () => BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && /^https?:/i.test(w.webContents.getURL()));
  const commands = {
    eval: ({ code }) => within(manager().webContents.executeJavaScript(code, true), 20000, code.slice(-200)),
    mouse: ({ events }) => { for (const e of events) manager().webContents.sendInputEvent(e); return true; },
    // Keys as a keyboard sends them: keyDown, char, keyUp - for a character, and for a named key ("Enter").
    keys: ({ text = "", key = "" }) => {
      const wc = manager().webContents;
      for (const ch of text) for (const type of ["keyDown", "char", "keyUp"]) wc.sendInputEvent({ type, keyCode: ch });
      if (key) for (const type of ["keyDown", "char", "keyUp"]) wc.sendInputEvent({ type, keyCode: key });
      return true;
    },
    capture: async ({ file }) => {
      const image = await within(manager().webContents.capturePage(), 10000, "capturePage");
      fs.writeFileSync(file, image.toPNG());
      return image.getSize();
    },
    opened: () => opened.splice(0),
    // Each window of a link, once its page is there: its address and title, what of AgentDeck the page can reach,
    // and whether its cookies are the app's own.
    windows: () => Promise.all(webWindows().filter(w => !w.webContents.isLoading()).map(async w => ({
      url: w.webContents.getURL(),
      title: w.webContents.getTitle(),
      reach: await within(w.webContents.executeJavaScript(`["terminals", "manager", "prefs", "require", "process"].filter(k => typeof window[k] !== "undefined")`, true), 10000, "the link's page"),
      ownCookies: w.webContents.session !== session.defaultSession && w.webContents.session !== manager().webContents.session,
      visible: w.isVisible()
    }))),
    closeWindows: () => { for (const w of webWindows()) w.destroy(); return true; },
    // Every window but the manager and the web pages, by what it shows (none should come from a link).
    others: () => BrowserWindow.getAllWindows().filter(w => !w.isDestroyed() && w.isVisible() && !isManager(w) && !webWindows().includes(w)).map(w => w.webContents.getURL()),
    // What Settings does: the app's own prefs.set (the same module main.js loaded).
    prefs: ({ patch }) => { require(path.join(SRC, "prefs.js")).set(patch); return true; },
    info: () => ({ pid: process.pid, userData: app.getPath("userData"), home: os.homedir(), hooked: shell.openExternal.constructor.name }),
    quit: () => { setImmediate(() => app.quit()); return true; }
  };
  process.on("message", async m => {
    try { process.send({ id: m.id, ok: true, result: await commands[m.cmd](m.args || {}) }); }
    catch (e) { try { process.send({ id: m.id, ok: false, error: String(e?.message || e) }); } catch {} }
  });
  // The driver went away: so does the app.
  process.on("disconnect", () => app.quit());
  app.on("browser-window-created", (_e, win) => {
    win.webContents.on("did-finish-load", () => { if (isManager(win)) try { process.send({ event: "loaded" }); } catch {} });
    win.webContents.on("console-message", (_ev, level, message) => { if (level >= 3 && isManager(win)) try { process.send({ event: "pageError", message }); } catch {} });
  });
  return;
}

// ===================================================== the driver =====================================================
const assert = require("node:assert/strict");
const http = require("node:http");
const { spawn, execFile } = require("node:child_process");

const WIN = process.platform === "win32";
const VERBOSE = Boolean(process.env.LINKS_E2E_VERBOSE);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-links-e2e-"));
const NEEDLE = path.basename(root); // in the command line of every process this test starts, and of no other
const profile = path.join(root, "profile"), home = path.join(root, "home"), project = path.join(root, "work", "link-notes");
const shots = path.resolve(process.env.LINKS_E2E_SHOTS || path.join(ROOT, ".tmp", "links-e2e"));
for (const dir of [path.join(profile, "node"), home, project, shots]) fs.mkdirSync(dir, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (test, what, ms = 20000, step = 50) => {
  const from = Date.now();
  for (;;) {
    const v = await test();
    if (v) return v;
    if (Date.now() - from > ms) throw new Error(`timed out: ${what}`);
    await sleep(step);
  }
};
const say = line => console.log(`  ${line}`);

// ---------- the processes of this test ----------
// Every process whose command line names this test's folder: Electron's (--user-data-dir), the terminals' (their cwd).
const ours = () => new Promise(resolve => {
  if (!WIN) return void execFile("ps", ["-eo", "pid=,args="], (_e, out) => resolve(String(out || "").split("\n").filter(l => l.includes(NEEDLE) && !l.includes("ps -eo")).map(l => ({ pid: Number(l.trim().split(/\s+/)[0]), name: l.trim().split(/\s+/)[1] }))));
  const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${NEEDLE}*' } | ForEach-Object { "$($_.ProcessId)|$($_.Name)" }`;
  execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 30000 }, (_e, out) =>
    resolve(String(out || "").split(/\r?\n/).filter(Boolean).map(l => ({ pid: Number(l.split("|")[0]), name: l.split("|")[1] }))));
});
const kill = pid => new Promise(resolve => {
  if (!WIN) { try { process.kill(pid, "SIGKILL"); } catch {} return void resolve(); }
  execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
});

// ---------- the page helpers ----------
// __lk: where a piece of a terminal's text is on screen, and what the page shows around a link.
const LIB = `window.__lk = window.__lk || (() => {
  const rows = () => [...document.querySelectorAll("#panes .pane[data-term] .xterm-rows > div")];
  return {
    text: () => rows().map(r => r.textContent).join("\\n"),
    // The middle of the first 3 characters of \`piece\` in the row that starts with \`start\`.
    at: (start, piece) => {
      const row = rows().find(r => r.textContent.startsWith(start));
      if (!row) return null;
      const from = row.textContent.indexOf(piece);
      if (from < 0) return null;
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let n, off = 0; (n = walker.nextNode()); off += n.length) {
        if (off + n.length <= from) continue;
        const range = document.createRange();
        range.setStart(n, from - off);
        range.setEnd(n, Math.min(n.length, from - off + 3));
        const b = range.getBoundingClientRect();
        return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
      }
      return null;
    },
    middle: el => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; },
    dialogs: () => document.querySelectorAll("dialog[open]").length,
    tip: () => document.querySelector("#panes .pane[data-term] .term-host")?.getAttribute("title") || "",
    toasts: () => [...document.querySelectorAll("#toasts .toast-item:not(.out)")].map(el => el.dataset.text || el.textContent)
  };
})();`;
const electronEnv = () => {
  // Windows finds its known folders under the profile: Electron needs "appData" to be there.
  const roaming = path.join(home, "AppData", "Roaming"), local = path.join(home, "AppData", "Local");
  for (const dir of [roaming, local]) fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, AGENTDECK_USER_DATA: profile, LINKS_E2E_HOOK: "1", USERPROFILE: home, HOME: home, APPDATA: roaming, LOCALAPPDATA: local };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ASM_USER_DATA;
  // No agent of the user's is found or asked anything: the system's own folders only, and no agent's variables.
  for (const key of Object.keys(env)) if (/^(CLAUDE|CODEX|OPENAI|ANTHROPIC|OPENCODE|GEMINI)/i.test(key)) delete env[key];
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path") || "PATH";
  const sys = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  env[pathKey] = WIN ? [path.join(sys, "System32"), sys, path.join(sys, "System32", "Wbem"), path.join(sys, "System32", "WindowsPowerShell", "v1.0")].join(";") : "/usr/local/bin:/usr/bin:/bin";
  return env;
};
const started = [];
// One run of the app. -> { send(cmd, args), ev(code), exited (a promise of its exit code), pid, output() }
async function startApp() {
  // The page keeps drawing while the window is behind others or without the focus.
  const flags = ["--disable-features=CalculateNativeWinOcclusion", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows"];
  const child = spawn(require("electron"), [...flags, "-r", __filename, ROOT, `--links-e2e=${NEEDLE}`], { cwd: ROOT, env: electronEnv(), stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: false });
  started.push(child);
  let output = "", loaded = 0, seq = 0;
  const pending = new Map(), pageErrors = [];
  for (const stream of [child.stdout, child.stderr]) stream.on("data", d => { output += d; if (VERBOSE) process.stderr.write(d); });
  child.on("message", m => {
    if (m.event === "loaded") return void loaded++;
    if (m.event === "pageError") return void pageErrors.push(m.message);
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
  });
  const exited = new Promise(resolve => child.once("exit", code => {
    for (const p of pending.values()) p.reject(new Error("the app exited"));
    resolve(code);
  }));
  const send = (cmd, args) => new Promise((resolve, reject) => {
    if (!child.connected) return void reject(new Error("the app is gone"));
    const id = ++seq;
    pending.set(id, { resolve, reject });
    child.send({ id, cmd, args });
  });
  const ev = code => send("eval", { code: `${LIB}\n${code}` });
  const a = { child, pid: child.pid, send, ev, exited, pageErrors, output: () => output };
  const ready = (async () => {
    await until(() => loaded > 0, "the manager window loads", 60000);
    await until(() => ev("document.readyState === 'complete' && typeof ws === 'object' && ui.loaded === true && Boolean(document.querySelector('#projects .proj[data-path]'))").catch(() => false), "the page is ready", 30000, 150);
  })();
  await Promise.race([ready, exited.then(code => { throw new Error(`the app exited at once (code ${code}):\n${output}`); })]);
  return a;
}

// ======================================================= the run =======================================================
const stops = [];
let app = null;
async function shot(name) {
  await sleep(200);
  const file = path.join(shots, `${name}.png`);
  await app.send("capture", { file });
  return file;
}
async function main() {
  // ---------- the page the links lead to ----------
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>links-e2e ${req.url}</title><h1>links-e2e</h1><p>${req.url}</p>`);
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  stops.push(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  // The proxy of Settings -> Network: it passes on what is asked for the page above, and says so.
  const proxied = [];
  const proxy = http.createServer((req, res) => {
    proxied.push(req.url);
    if (!req.url.startsWith(base)) { res.statusCode = 502; return void res.end(); }
    http.get(req.url, from => { res.writeHead(from.statusCode, from.headers); from.pipe(res); }).on("error", () => { res.statusCode = 502; res.end(); });
  });
  proxy.on("connect", (_req, socket) => socket.destroy()); // nothing of https is let out of the test
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve));
  stops.push(() => proxy.close());
  const PLAIN = `${base}/plain?n=42`, BEHIND = `${base}/behind-the-text`, WINDOWED = `${base}/asked-by-the-page`;

  // ---------- the program that prints the links ----------
  const printer = path.join(root, "p.js");
  const osc8 = (url, text) => `\\x1b]8;;${url}\\x1b\\\\${text}\\x1b]8;;\\x1b\\\\`;
  fs.writeFileSync(printer, `process.stdout.write("\\x1b[2J\\x1b[H" + [
  "PLAIN ${PLAIN} end",
  "LABEL ${osc8(BEHIND, "the-docs")} end",
  "OTHER ${osc8("file:///C:/Windows/win.ini", "a-file")} end",
  "DONE"
].join("\\r\\n") + "\\r\\n");
`);

  // ---------- the profile: English, one project, no edge handle, no notifications, no update checks ----------
  // The network: one proxy for everything, this machine's own addresses included ("<-loopback>": Chromium goes
  // straight to them otherwise).
  fs.writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ ui: { language: "en", autoUpdate: false }, edgeHandle: { show: false }, notify: { on: false },
    network: { mode: "manual", proxy: `127.0.0.1:${proxy.address().port}`, bypass: "<-loopback>" } }));
  fs.writeFileSync(path.join(profile, "node", "node.json"), JSON.stringify({ name: "links-e2e", port: 0, discoverable: false }));
  fs.writeFileSync(path.join(profile, "registry.json"), JSON.stringify({ pathKeyVersion: 2, projects: [{ name: "link-notes", path: project }], removed: [], legacyRemoved: [], order: "activity", groups: [] }));

  app = await startApp();
  const { ev, send } = app;
  const info = await send("info");
  assert.equal(path.resolve(info.userData), path.resolve(profile), "the app runs on the test's profile");
  assert.equal(info.hooked, "AsyncFunction", "shell.openExternal is the hook's: no browser window opens");
  const mouse = (...events) => send("mouse", { events });
  // The pointer comes to the place from elsewhere: xterm looks for a link when the pointer reaches another cell, and
  // forgets the one under a resting pointer when its rows are drawn again (a screenshot does that).
  const point = async (at, what) => {
    assert.ok(at, `${what}: it is on the page`);
    await mouse({ type: "mouseMove", x: at.x + 40, y: at.y + 260 });
    await sleep(60);
    await mouse({ type: "mouseMove", x: at.x, y: at.y });
    await sleep(120);
    return at;
  };
  // On a link: xterm asks for the link under the pointer and answers a moment later - the pointer is a hand then.
  // Until it is, a click would be a click on plain text.
  const onLink = () => ev(`Boolean(document.querySelector("#panes .pane[data-term] .xterm-screen.xterm-cursor-pointer"))`);
  const pointLink = async (at, what) => {
    for (let tries = 0; ; tries++) {
      await point(at, what);
      if (await until(onLink, "", 1500).catch(() => false)) return at;
      assert.ok(tries < 4, `${what}: the terminal shows it as a link`);
    }
  };
  const clickLink = async (at, what, clickCount = 1) => {
    await pointLink(at, what);
    for (let n = 1; n <= clickCount; n++) await mouse({ type: "mouseDown", x: at.x, y: at.y, button: "left", clickCount: n }, { type: "mouseUp", x: at.x, y: at.y, button: "left", clickCount: n });
    await sleep(80);
  };
  // A real click: the pointer goes there first (xterm finds the link under it), then down and up.
  const click = async (at, what, clickCount = 1) => {
    await point(at, what);
    for (let n = 1; n <= clickCount; n++) await mouse({ type: "mouseDown", x: at.x, y: at.y, button: "left", clickCount: n }, { type: "mouseUp", x: at.x, y: at.y, button: "left", clickCount: n });
    await sleep(80);
  };
  const el = async (selector, what) => { const at = await ev(`__lk.middle(document.querySelector(${JSON.stringify(selector)}))`); assert.ok(at, `${what}: it is on the page`); return at; };
  const linkAt = (start, piece) => until(() => ev(`__lk.at(${JSON.stringify(start)}, ${JSON.stringify(piece)})`), `"${piece}" in the terminal`, 10000);
  const openedSoon = what => until(async () => { const list = await send("opened"); return list.length ? list : null; }, `${what}: the browser is asked to open an address`, 10000);
  // Nothing more comes: what was handed to the browser, the windows opened and the questions asked a moment later.
  const quiet = async (ms = 900) => { await sleep(ms); return { opened: await send("opened"), windows: (await send("windows")).map(w => w.url), dialogs: await ev("__lk.dialogs()"), others: await send("others") }; };
  const NOTHING = { opened: [], windows: [], dialogs: 0, others: [] };

  // ---------- a terminal with the links in it ----------
  // The project is chosen with a click on its row; its page has the "Terminal" button (the one on the row shows only
  // under the pointer, and a click sent to it does not always reach it).
  await click(await el("#projects .proj[data-path] .proj-row", "the project's row"), "the project's row");
  await until(() => ev(`(() => { const b = document.querySelector('#spaceEmpty [data-new="terminal"]'), at = __lk.middle(b); return Boolean(at && document.elementFromPoint(at.x, at.y)?.closest("[data-new]") === b); })()`), "the project's page with its Terminal button", 10000);
  await click(await el('#spaceEmpty [data-new="terminal"]', "the Terminal button"), "the Terminal button");
  await until(() => ev(`Boolean(document.querySelector("#panes .pane[data-term]"))`), "the terminal's pane", 30000, 150);
  await until(() => ev(`__lk.text().includes(">")`).catch(() => false), "the terminal's prompt", 90000, 200);
  await click(await el("#panes .pane[data-term] .xterm-screen", "the terminal"), "the terminal");
  await send("keys", { text: `& '${process.execPath}' '${printer}'`, key: "Enter" });
  await until(() => ev(`/^DONE/m.test(__lk.text())`), "the links are printed", 30000, 150);
  assert.match(await ev("__lk.text()"), new RegExp(`^PLAIN ${PLAIN.replace(/[.?]/g, "\\$&")} end`, "m"), "the address is in the terminal's text, whole");
  await shot("01-links-in-the-terminal");

  // ---------- the system's browser (the default) ----------
  assert.equal(await ev("window.prefs.get ? window.prefs.get().linksIn : window.prefs.linksIn"), "system", '"Open links in" is the system\'s browser until chosen otherwise');
  await send("opened");
  await clickLink(await linkAt("PLAIN", "127.0.0.1"), "the address in the text");
  assert.deepEqual(await openedSoon("an address in the text"), [PLAIN], "the exact address, once");
  assert.deepEqual(await quiet(), NOTHING, "no second opening, no window, no question");
  say(`an address in the terminal's text: one click, ${PLAIN} to the system's browser, no question`);

  // A link with a text of its own: the address behind it shows while pointed at, and is the one opened.
  const label = await linkAt("LABEL", "the-docs");
  await pointLink(label, "the link's text");
  assert.equal(await until(() => ev("__lk.tip()"), "the address shows while the link is pointed at", 5000), BEHIND);
  await shot("02-a-link-with-its-own-text");
  await clickLink(label, "the link's text");
  assert.deepEqual(await openedSoon("a link with a text of its own"), [BEHIND], "the address behind the text");
  assert.deepEqual(await quiet(), NOTHING);
  await point(await linkAt("PLAIN", "end"), "plain text");
  assert.equal(await ev("__lk.tip()"), "", "the address is gone once the pointer leaves the link");
  say("a link with a text of its own: its address shows under the pointer and is the one opened");

  // Not a web address: nothing is opened, by any road.
  await click(await linkAt("OTHER", "a-file"), "a link to a file");
  assert.deepEqual(await quiet(1200), NOTHING, "a link that is not http or https opens nothing");
  await assert.rejects(ev(`window.terminals.openLink("file:///C:/Windows/win.ini")`), "main refuses an address that is not http or https");
  await assert.rejects(ev(`window.terminals.openLink("javascript:alert(1)")`));
  await assert.rejects(ev(`window.terminals.openLink("not an address")`));
  assert.deepEqual(await quiet(300), NOTHING);
  say("file:, javascript: and what is no address: nothing opened");

  // A double click is one opening.
  await clickLink(await linkAt("PLAIN", "127.0.0.1"), "the address in the text, twice", 2);
  assert.deepEqual(await openedSoon("a double click"), [PLAIN], "a double click opens once");
  assert.deepEqual(await quiet(), NOTHING);

  // The page cannot open a window by itself: what asks for one goes where links go.
  assert.equal(await ev(`window.open(${JSON.stringify(WINDOWED)}) === null`), true, "window.open gives the page no window");
  assert.deepEqual(await openedSoon("window.open of the page"), [WINDOWED]);
  assert.equal(await ev(`window.open("file:///C:/Windows/win.ini") === null`), true);
  assert.deepEqual(await quiet(), NOTHING);
  assert.deepEqual(hits, [], "nothing was loaded by the app itself: the addresses only went to the browser");
  say("window.open from the manager page: no window of its own, the address goes to the browser");

  // ---------- a window of AgentDeck's ----------
  await send("prefs", { patch: { linksIn: "app" } });
  await until(async () => JSON.parse(fs.readFileSync(path.join(profile, "settings.json"), "utf8")).terminal?.linksIn === "app", "the choice is saved in settings.json", 5000);
  await sleep(700); // past the double click's guard
  await clickLink(await linkAt("PLAIN", "127.0.0.1"), "the address in the text");
  let wins = await until(async () => { const list = await send("windows"); return list.length ? list : null; }, "a window of AgentDeck's opens with the page", 20000, 150);
  assert.equal(wins.length, 1, "one window");
  assert.deepEqual({ url: wins[0].url, title: wins[0].title, visible: wins[0].visible }, { url: PLAIN, title: "links-e2e /plain?n=42", visible: true });
  assert.deepEqual(wins[0].reach, [], "the page reaches nothing of AgentDeck's: no preload, no Node");
  assert.equal(wins[0].ownCookies, true, "its cookies are not the app's");
  assert.deepEqual(hits, ["/plain?n=42"], "the page was loaded once");
  assert.deepEqual(proxied.filter(u => u.startsWith(base)), [PLAIN], "and it came through the proxy of Settings -> Network");
  let after = await quiet();
  assert.deepEqual({ opened: after.opened, dialogs: after.dialogs, others: after.others }, { opened: [], dialogs: 0, others: [] }, "nothing goes to the system's browser, no question, no other window");
  await shot("03-opened-in-a-window-of-agentdeck");
  say(`"a window of AgentDeck's": the page opens in one, with none of AgentDeck's interfaces and cookies of its own`);

  // A link with a text of its own, and what the page itself asks for, go there too.
  await clickLink(await linkAt("LABEL", "the-docs"), "the link's text");
  wins = await until(async () => { const list = await send("windows"); return list.length === 2 ? list : null; }, "a second window for the second link", 20000, 150);
  assert.deepEqual(wins.map(w => w.url).sort(), [BEHIND, PLAIN].sort());
  assert.equal(await ev(`window.open(${JSON.stringify(WINDOWED)}) === null`), true);
  wins = await until(async () => { const list = await send("windows"); return list.length === 3 ? list : null; }, "a window for what the page asked for", 20000, 150);
  assert.deepEqual(wins.map(w => w.reach.length), [0, 0, 0], "none of them reaches AgentDeck");
  await click(await linkAt("OTHER", "a-file"), "a link to a file");
  after = await quiet(1200);
  assert.equal(after.windows.length, 3, "a link that is not http or https opens no window either");
  assert.deepEqual(after.opened, []);
  await send("closeWindows");

  // ---------- back to the system's browser ----------
  await send("prefs", { patch: { linksIn: "system" } });
  await sleep(700);
  await clickLink(await linkAt("PLAIN", "127.0.0.1"), "the address in the text");
  assert.deepEqual(await openedSoon("the system's browser again"), [PLAIN]);
  assert.deepEqual(await quiet(), NOTHING, "and no window");
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile, "settings.json"), "utf8")).terminal.linksIn, "system");
  assert.deepEqual(await ev("__lk.toasts()"), [], "no error was shown on the way");
  assert.deepEqual(app.pageErrors, [], "the page logged no error");

  // ---------- quitting ----------
  for (const id of await ev(`[...document.querySelectorAll("#panes .pane[data-term]")].map(p => p.dataset.term)`)) await ev(`window.terminals.stop(${JSON.stringify(id)})`).catch(() => {});
  await send("quit");
  assert.equal(await Promise.race([app.exited, sleep(15000).then(() => "still running")]), 0, "the app quits");
  const left = await until(async () => ((await ours()).length ? null : []), "no process of the test is left", 20000, 500).catch(async () => ours());
  assert.deepEqual(left, [], "no process left behind");
}

async function cleanup() {
  if (app && app.child.exitCode === null && app.child.signalCode === null) { try { await app.send("quit"); } catch {} await Promise.race([app.exited, sleep(8000)]); }
  for (const child of started) if (child.exitCode === null && child.signalCode === null) await kill(child.pid);
  for (const stop of stops.reverse()) try { await stop(); } catch {}
  await sleep(300);
  // Whatever still names this test's folder is this test's (a terminal's DockPty outlives the app that opened it).
  for (const p of await ours()) await kill(p.pid);
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch (e) { console.error(`could not remove ${root}: ${e.message}`); }
}
// The whole run has a limit: a step that hangs fails the test, and everything started is still taken down.
const watchdog = setTimeout(() => finish(new Error("the test did not finish in 4 minutes")), 4 * 60 * 1000);
let finishing = false;
async function finish(error) {
  if (finishing) return;
  finishing = true;
  clearTimeout(watchdog);
  if (error) {
    console.error(error);
    if (app && !VERBOSE) console.error(`--- the app's output (its end) ---\n${app.output().slice(-2500)}`);
    try { if (app?.child.connected) console.error(`saved a screenshot of the failure: ${await shot("failure")}`); } catch {}
  }
  await cleanup();
  if (!error) {
    console.log(`\n  screenshots: ${shots}`);
    console.log("links in the real app: an address in a terminal's text and a link with a text of its own open with one click and no question - in the system's browser or in a window of AgentDeck's, as chosen; nothing but http(s) opens; no process left: OK");
  }
  process.exit(error ? 1 : 0);
}
main().then(() => finish(), finish);
