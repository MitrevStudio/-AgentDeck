// How fast a file goes between computers, and between a computer and a phone or tablet, at a given latency
// (docs/FILES.md): a measurement, not a test - nothing is asserted but that the bytes arrived whole.
//
// The nodes are the ones of test-port-forward-relay.js: the computer H with real files, a relay-only R, the viewer V
// whose link to H is a tunnel through R, the viewer D linked to H directly, and a phone P (the real provider,
// mobile/src/provider-relay.js) that reaches H through R. Every dialled connection goes through a TCP proxy that holds
// each direction's bytes for N ms, so both paths have the same round trip to H. All in one process, on loopback: the
// numbers without latency are this machine's processor, not a network.
//
// V and D move the file with the desktop's own queue (src/file-transfers.js). The phone's loop is the one of
// mobile/src/files.js itself, with a plugin that hashes what it is handed: without the app's bridge to the native side.
// While each transfer runs a small request is timed every 50 ms on the same link: what a keystroke's echo would wait.
//
// BENCH_MB=<n>: megabytes of each transfer (default 16; 4 at latency). BENCH_MS="0,25,50": the one-way delays.
// BENCH_KBS=<n>: every proxy lets that many KB a second through each way (a narrow link: with more than 64 KB behind
// its rate it stops reading, as a full send buffer does, so the sender sees that it is narrow). BENCH_PATHS="relay,direct,phone": which paths.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { EventEmitter } = require("node:events");
const { performance } = require("node:perf_hooks");
const { WebSocket } = require("ws");
const { createLinks } = require("../src/mesh/links");
const { createServed } = require("../src/mesh/serve");
const { createFiles } = require("../src/host/files");
const { createFileTransfers, CHUNK } = require("../src/file-transfers");
const noise = require("../src/mesh/noise");
const pairCode = require("../src/mesh/pair-code");

const MB = 1024 * 1024, KB = 1024;
const SIZES = { fast: (Number(process.env.BENCH_MB) || 16) * MB, slow: (Number(process.env.BENCH_MB) || 4) * MB };
const RATE = (Number(process.env.BENCH_KBS) || 0) * KB; // bytes a second each direction of a proxy lets through; 0: all
const ONLY = (process.env.BENCH_PATHS || "relay,direct,phone").split(",");
const DELAYS =(process.env.BENCH_MS || "0,25,50").split(",").map(Number);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-bench-files-"));
const now = () => performance.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (test, what, ms = 20000) => {
  for (const from = now(); now() - from < ms;) { if (await test()) return; await sleep(20); }
  throw new Error(`timed out: ${what}`);
};
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] || 0;
const shaOf = file => new Promise((resolve, reject) => {
  const h = crypto.createHash("sha256");
  fs.createReadStream(file).on("data", d => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
});

// As test-port-forward-relay.js delayProxy: holds each direction's bytes for `delay` ms, in order.
function delayProxy(target) {
  const p = { delay: 0, port: 0, server: null, live: new Set() };
  const lane = (from, to, conn) => {
    const queue = [];
    let timer = null, lastDue = 0;
    const put = item => (item ? to.write(item) : to.end());
    // Behind the rate by more than BEHIND bytes: nothing more is read until it caught up.
    const BEHIND = 64 * KB;
    const behind = () => RATE && (lastDue - now() - p.delay) / 1000 * RATE > BEHIND;
    const drain = () => {
      timer = null;
      while (queue.length && queue[0].due <= now() + 0.5) put(queue.shift().chunk);
      if (from.isPaused() && !behind()) from.resume();
      if (queue.length) timer = setTimeout(drain, Math.max(0, queue[0].due - now()));
    };
    const drainLater = () => setTimeout(() => { if (!from.isPaused()) return; if (behind()) drainLater(); else from.resume(); }, 20);
    const take = chunk => {
      if (!p.delay && !RATE && !queue.length) return void put(chunk);
      lastDue = Math.max(now() + p.delay, lastDue);
      queue.push({ due: lastDue, chunk });
      if (RATE && chunk) lastDue += chunk.length / RATE * 1000;
      if (behind()) { from.pause(); setTimeout(() => { if (from.isPaused() && !behind()) from.resume(); else if (from.isPaused()) drainLater(); }, 20); }
      timer ||= setTimeout(drain, Math.max(0, queue[0].due - now()));
    };
    from.on("data", take);
    from.on("end", () => take(null));
    conn.stops.push(() => clearTimeout(timer));
  };
  p.server = net.createServer({ allowHalfOpen: true }, a => {
    const b = net.connect({ host: "127.0.0.1", port: target, allowHalfOpen: true });
    const conn = { stops: [] };
    p.live.add(conn);
    conn.end = () => { if (!p.live.delete(conn)) return; for (const stop of conn.stops) stop(); a.destroy(); b.destroy(); };
    for (const s of [a, b]) { s.setNoDelay(true); s.on("error", conn.end); s.on("close", conn.end); }
    lane(a, b, conn);
    lane(b, a, conn);
  });
  p.stop = () => { for (const conn of [...p.live]) conn.end(); p.server.close(); };
  return new Promise((resolve, reject) => {
    p.server.once("error", reject);
    p.server.listen(0, "127.0.0.1", () => { p.port = p.server.address().port; resolve(p); });
  });
}

function makeHost(home) {
  return Object.assign(new EventEmitter(), {
    terminals: { getTabs: () => [] }, viewers: { leave() {}, state: () => null }, launch: {}, sendText: {}, git: {}, setup: {},
    sessions: { get: () => null, registry: { read: () => ({ projects: [], groups: [], removed: [] }), save() {} } },
    home, tabs: () => [], liveSessions: async () => []
  });
}

const stops = [];
async function main() {
  const dirOf = name => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); return d; };
  const node = (name, opts = {}) => {
    fs.writeFileSync(path.join(dirOf(name), "node.json"), JSON.stringify({ port: 0 }));
    return createLinks({ dir: dirOf(name), defaultName: name, kind: "desktop", version: "test", api: async () => null, discover: false, log: () => {}, ...opts });
  };
  const homeH = dirOf("home-H"), served = createServed({ host: makeHost(homeH) });
  const h = node("H", { api: (m, p, peer) => served.api(m, p, peer) });
  const r = node("R", { kind: "host", relayOnly: true });
  const v = node("V"), d = node("D");
  stops.push(() => [h, r, v, d].forEach(l => l.stop()));
  const H = (await h.start()).id;
  served.attach(h);
  const R = (await r.start()).id, V = (await v.start()).id, D = (await d.start()).id;
  const PH = await delayProxy(r.self().port), PV = await delayProxy(r.self().port), PD = await delayProxy(h.self().port), PP = await delayProxy(r.self().port);
  stops.push(() => [PH, PV, PD, PP].forEach(p => p.stop()));
  const hide = (answerer, caller) => answerer.peers().update(caller, { address: "", port: 0 });
  const linked = (a, b, idA, idB, what) => waitFor(() => a.online(idB) && b.online(idA), what);
  await h.pair("127.0.0.1", PH.port, r.self().code);
  hide(r, H);
  await linked(h, r, H, R, "H linked to the relay");
  await sleep(1100);
  await v.pair("127.0.0.1", PV.port, r.self().code);
  hide(r, V);
  await linked(v, r, V, R, "V linked to the relay");
  await waitFor(() => v.discovered().some(n => n.id === H), "V sees H through the relay");
  await v.pair(H, 0, h.self().code);
  await linked(v, h, V, H, "V linked to H through the relay");
  await d.pair("127.0.0.1", PD.port, h.self().code);
  hide(h, D);
  await linked(d, h, D, H, "D linked to H");
  assert.deepEqual(v.nodes().find(x => x.id === H).via, [R], "V reaches H through R");

  // The phone: paired with the relay and with H, its one connection the one to the relay, through its proxy.
  const { createRelayProvider } = await import(pathToFileURL(path.join(__dirname, "../mobile/src/provider-relay.js")).href);
  const entry = inv => ({ id: inv.id, k: pairCode.hexToKey(inv.key), c: inv.code, n: inv.name, t: inv.kind });
  const { t: _kind, ...viaRelay } = entry(await h.call(R, "pair.invite"));
  const phone = createRelayProvider({ WebSocket, keypair: noise.generateKeypair(), name: "Tablet", version: "test" });
  stops.push(() => phone.stop());
  await phone.start();
  const paired = await phone.pairAll(pairCode.encode({ r: { ...viaRelay, a: "127.0.0.1", p: PP.port }, n: [entry(h.invite())] }));
  assert.ok(paired.every(x => x.state === "paired"), "the phone paired");
  await waitFor(() => phone.online(H), "the phone reaches H through the relay");
  const ask = (method, params) => phone.request(H, method, params, { timeout: 60000 });
  const { createRemoteFiles } = await import(pathToFileURL(path.join(__dirname, "../mobile/src/files.js")).href);
  // The `Files` plugin's part of a download: the pieces as they are handed over, hashed and not kept.
  const hashing = () => {
    const hash = crypto.createHash("sha256");
    return { hash, begin: async () => ({ file: "f" }), write: async ({ data }) => { hash.update(Buffer.from(data, "base64")); }, finish: async () => ({}), cancel: async () => {} };
  };

  const setLatency = oneWay => { PH.delay = PV.delay = PP.delay = oneWay / 2; PD.delay = oneWay; };
  // The source files, made once: one on H to be fetched, one here to be sent.
  const workH = dirOf("work-H"), workV = dirOf("work-V");
  const make = (dir, name, size) => { const f = path.join(dir, name); fs.writeFileSync(f, crypto.randomBytes(size)); return f; };
  const sources = {};
  for (const size of new Set(Object.values(SIZES))) sources[size] = { onH: make(workH, `down-${size}.bin`, size), here: make(workV, `up-${size}.bin`, size) };
  const sums = new Map();
  const sumOf = async file => { if (!sums.has(file)) sums.set(file, await shaOf(file)); return sums.get(file); };

  // While `run` goes on, a small request every 50 ms on the same link: its median and its slowest.
  async function timed(run, ping) {
    const echo = [];
    let on = true;
    const pinging = (async () => { while (on) { const t = now(); await ping().catch(() => {}); if (on) echo.push(now() - t); await sleep(50); } })();
    const from = now();
    await run();
    const took = now() - from;
    on = false;
    await pinging;
    return { took, echo };
  }
  // A desktop's queue on links `l`, with this side's own files.
  const desktop = l => {
    const local = createFiles({ home: workV, notify: () => {} });
    const transfers = createFileTransfers({ links: l, local });
    stops.push(() => transfers.dispose());
    return async (from, to) => {
      const id = transfers.send({ from, to }).id;
      let row;
      await waitFor(() => { row = transfers.list().find(x => x.id === id); return !["queued", "running"].includes(row.state); }, "the transfer ends", 600000);
      assert.equal(row.state, "done", `the transfer failed: ${row.error} ${row.message}`);
      return row.path;
    };
  };
  const sendV = desktop(v), sendD = desktop(d);
  let n = 0;
  const outDir = side => dirOf(`${side}-${n++}`);
  const paths = {
    relay: { down: async src => sendV({ node: H, path: src.onH }, { node: "", folder: outDir("got-V") }), up: async src => sendV({ node: "", path: src.here }, { node: H, folder: outDir("put-H") }), ping: () => v.call(H, "host.info") },
    direct: { down: async src => sendD({ node: H, path: src.onH }, { node: "", folder: outDir("got-D") }), up: async src => sendD({ node: "", path: src.here }, { node: H, folder: outDir("put-H") }), ping: () => d.call(H, "host.info") },
    phone: {
      down: async src => {
        const plugin = hashing();
        await createRemoteFiles({ provider: phone, node: H, plugin }).download(src.onH, "down.bin");
        return { sha: plugin.hash.digest("hex") };
      },
      up: async src => (await createRemoteFiles({ provider: phone, node: H }).upload(outDir("put-H"), path.sep, await fs.openAsBlob(src.here), "from-tablet.bin")).path,
      ping: () => ask("host.info", {})
    }
  };

  const table = [];
  for (const oneWay of DELAYS) {
    setLatency(oneWay);
    const src = sources[oneWay ? SIZES.slow : SIZES.fast], size = oneWay ? SIZES.slow : SIZES.fast;
    for (const [name, p] of Object.entries(paths).filter(([name]) => ONLY.includes(name))) {
      const idle = [];
      for (let i = 0; i < 5; i++) { const t = now(); await p.ping(); idle.push(now() - t); }
      const down = await timed(async () => {
        const got = await p.down(src);
        assert.equal(typeof got === "string" ? await shaOf(got) : got.sha, await sumOf(src.onH), "the same bytes came");
      }, p.ping);
      const up = await timed(async () => assert.equal(await shaOf(await p.up(src)), await sumOf(src.here), "the same bytes went"), p.ping);
      const row = { oneWay, name, size, rtt: median(idle), down: size / KB / (down.took / 1000), up: size / KB / (up.took / 1000), echo: median([...down.echo, ...up.echo]), worst: Math.max(0, ...down.echo, ...up.echo) };
      table.push(row);
      console.log(`  ${String(oneWay).padStart(3)} ms  ${name.padEnd(7)} ${size / MB} MB: ${Math.round(row.down)} KB/s down, ${Math.round(row.up)} KB/s up`);
    }
  }
  console.log("\nA file through the mesh (KB/s); a small request on the same link: idle, and while the file goes (median, slowest)");
  console.log("  one way  path     round trip  size   down KB/s  up KB/s  echo, busy");
  for (const t of table) {
    console.log(`  ${`${t.oneWay} ms`.padEnd(7)}  ${t.name.padEnd(7)}  ${`${Math.round(t.rtt)} ms`.padEnd(10)}  ${`${t.size / MB} MB`.padEnd(5)}  ${String(Math.round(t.down)).padEnd(9)}  ${String(Math.round(t.up)).padEnd(7)}  ${Math.round(t.echo)} ms (max ${Math.round(t.worst)} ms)`);
  }
}

const started = now();
main().then(() => 0, e => { console.error(e); return 1; }).then(async code => {
  for (const stop of stops.reverse()) { try { await stop(); } catch {} }
  await sleep(200);
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`(${((now() - started) / 1000).toFixed(1)} s)`);
  process.exit(code);
});
