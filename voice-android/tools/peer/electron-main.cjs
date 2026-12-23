// The Electron side of rig.cjs: hidden windows with page.html, driven over the IPC channel of the process that
// spawned it. It ends with that process, however that one ends. No microphone, no sound on this computer, no network
// but the peer connections' own UDP.
const { app, BrowserWindow, session } = require("electron");
const path = require("node:path");

app.commandLine.appendSwitch("disable-features", "WebRtcHideLocalIpsWithMdns"); // candidates with addresses, not *.local
app.commandLine.appendSwitch("allow-loopback-in-peer-connection"); // 127.0.0.1 too: an emulator's 10.0.2.2
app.commandLine.appendSwitch("mute-audio");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("host-resolver-rules", "MAP * ~NOTFOUND");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const PAGE = path.join(__dirname, "page.html");
const windows = new Map();
let spare = null, next = 0;
const tell = m => { if (process.connected) process.send(m, () => {}); };

function open() {
  const win = new BrowserWindow({ show: false, width: 200, height: 100, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  win.webContents.setWebRTCIPHandlingPolicy("default");
  win.webContents.on("console-message", e => { if (e.level === "error" || e.level === "warning") tell({ log: e.message }); });
  const loaded = win.loadFile(PAGE);
  loaded.catch(() => {});
  return { win, loaded };
}

const commands = {
  // -> the id of a window that is loaded; the next one is made ready meanwhile.
  async open() {
    const w = spare || open();
    spare = null;
    await w.loaded;
    const id = ++next;
    windows.set(id, w.win);
    setImmediate(() => { if (!spare) spare = open(); });
    return id;
  },
  async call({ window, fn, args = [] }) {
    const win = windows.get(window);
    if (!win || win.isDestroyed()) throw new Error("no such window");
    return win.webContents.executeJavaScript(`peer[${JSON.stringify(fn)}](...${JSON.stringify(args)})`);
  },
  // The renderer is killed where it stands: no DTLS alert, no goodbye - what a lost network looks like to the other side.
  async kill({ window }) {
    const win = windows.get(window);
    windows.delete(window);
    if (!win || win.isDestroyed()) return false;
    win.webContents.forcefullyCrashRenderer();
    await new Promise(resolve => setTimeout(resolve, 100));
    if (!win.isDestroyed()) win.destroy();
    return true;
  },
  pid: async ({ window }) => windows.get(window)?.webContents.getOSProcessId() || 0,
  async close({ window }) {
    const win = windows.get(window);
    windows.delete(window);
    if (win && !win.isDestroyed()) win.destroy();
    return Boolean(win);
  }
};

process.on("message", async ({ id, cmd, ...m }) => {
  if (cmd === "quit") return app.exit(0);
  try { tell({ id, value: await commands[cmd](m) }); } catch (e) { tell({ id, error: String(e?.message || e) }); }
});
process.on("disconnect", () => app.exit(0));

app.whenReady().then(async () => {
  const s = session.defaultSession;
  s.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith("file:") && !d.url.startsWith("devtools:") }));
  s.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  spare = open();
  await spare.loaded;
  tell({ ready: true });
}).catch(e => { tell({ log: e.message }); app.exit(1); });
