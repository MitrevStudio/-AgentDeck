// A real WebRTC peer in the place of OpenAI, for tests of the voice app: it answers the phone's offer, says tones or a
// speech-like pattern, and measures what it hears. No service, no key, no microphone, no loudspeaker.
//
//   node ../scripts/voice-link-server.cjs --answer tools/peer/peer.cjs
//
// Loaded so, it starts a hidden Electron at once and listens on 127.0.0.1:17423 (PEER_CONTROL=port; 0: any, see
// PEER_CONTROL_FILE, a file the port is written to). By itself, without the harness: node tools/peer/peer.cjs - then
// { "do": "answer", "sdp" } is the way in.
//
// GET /            what it hears now and its state: stats of the newest connection (GET /?ms=3000: of that window)
// GET /all         the same for every connection still there
// GET /since?at=T  every 40 ms since then (ms since 1970): { at, rms, hz }
// POST /  { "do": "tone", "hz": 1000, "ms": 2000, "level": 0.4 }   ms 0 or none: until the next one
//         { "do": "pulse", ... } the tone in beats; { "do": "babble" } syllables on known pitches; { "do": "speech", "ms": 2000 }
//         { "do": "silence" }
//         { "do": "echo", "on": true }         what it hears comes back 250 ms later
//         { "do": "greet", "kind": "tone", "hz": 1000, "ms": 0 }   what every new connection hears as soon as it is up; without kind: nothing
//         { "do": "drop" }                     gone without a word; { "do": "drop", "how": "close" }: closed properly
//         { "do": "pause", "ms": 2000, "times": 1, "every": 6000 }   it stands still for so long and goes on (Windows): a gap
//                                              in the network that heals by itself
//         { "do": "quit" }                     only when run by itself
//
// Candidates. Chromium's *.local names are off, so the answer carries this computer's own addresses, which a phone on
// the same network reaches and an emulator reaches through its NAT. Its loopback is among them, offered as 10.0.2.2: the
// emulator's name for it, which works with no network at all. PEER_ADDRESSES (comma-separated): others to offer, for a
// computer behind a forwarded port.
//
// Module: { answer(offer) -> sdp, close(), command(c), stats(ms), all(ms), since(t), listen(port) -> port }
const fs = require("node:fs");
const http = require("node:http");
const { execFile } = require("node:child_process");
const { startRig } = require("./rig.cjs");

const EMULATOR_HOST = "10.0.2.2";
const MAX_CALLS = 4;

// The process of one page, ours, is stopped and let go on. Nothing is closed and nothing is said, as in a dead spot.
function pause(pid, ms, times, every) {
  if (process.platform !== "win32") throw new Error("pause: only on Windows");
  const script = `$ErrorActionPreference = 'Stop'
$n = Add-Type -PassThru -Namespace Peer -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$h = (Get-Process -Id ${Number(pid)}).Handle
for ($i = 0; $i -lt ${times}; $i++) { if ($i) { Start-Sleep -Milliseconds ${every} }
try { [void]$n::NtSuspendProcess($h); Start-Sleep -Milliseconds ${ms} } finally { [void]$n::NtResumeProcess($h) } }`;
  return new Promise((resolve, reject) => execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true }, e => (e ? reject(e) : resolve())));
}

// The answer with a UDP candidate for every address the phone may know this computer by.
function reachable(sdp, extra = []) {
  const lines = sdp.split(/\r?\n/), out = [];
  const all = lines.filter(l => /^a=candidate:/.test(l)).map(l => l.split(" ")).filter(c => c[2].toLowerCase() === "udp" && /^\d+\.\d+\.\d+\.\d+$/.test(c[4]) && c[7] === "host");
  const loop = all.filter(c => c[4].startsWith("127.")), own = all.filter(c => !c[4].startsWith("127."));
  if (!all.length) throw new Error("the peer has no address to offer");
  const made = own.map(c => c.join(" "));
  let n = 0;
  const add = (address, port) => made.push(`a=candidate:${9000 + n} 1 udp ${1677721855 - n++} ${address} ${port} typ host generation 0`);
  for (const c of loop) add(EMULATOR_HOST, c[5]);
  for (const address of extra) for (const c of own) if (c[4] !== address) add(address, c[5]);
  let done = false;
  for (const l of lines) {
    // Every section says the same in a bundle; the first one's place is enough.
    if (/^a=(candidate:|end-of-candidates)/.test(l)) { if (!done) out.push(...made, "a=end-of-candidates"); done = true; } else out.push(l);
  }
  return out.join("\r\n");
}

function createPeer({ log = () => {}, addresses = (process.env.PEER_ADDRESSES || "").split(",").map(s => s.trim()).filter(Boolean), greet = null } = {}) {
  const rig = startRig({ log });
  const calls = []; // the newest last: { n, page, dropped }
  let n = 0, server = null, closed = null;
  const newest = () => calls.at(-1);
  const need = () => { const c = newest(); if (!c || c.dropped) throw new Error("no connection"); return c.page; };
  const forget = async c => { const i = calls.indexOf(c); if (i >= 0) calls.splice(i, 1); if (!c.dropped) await c.page.close().catch(() => {}); };

  async function answer(offer) {
    if (closed) throw new Error("the peer is closed");
    const page = await rig.open(), c = { n: ++n, page, dropped: 0 };
    let sdp;
    try { sdp = reachable(await page.call("answer", String(offer), greet), addresses); } catch (e) { log(`the offer was not answered: ${e.message}`); await page.close().catch(() => {}); throw e; }
    calls.push(c);
    while (calls.length > MAX_CALLS) await forget(calls[0]);
    return sdp;
  }
  const of = async (c, ms) => ({ call: c.n, dropped: c.dropped || null, ...(c.dropped ? {} : await c.page.call("stats", ms)) });
  const stats = async (ms = 1000) => ({ now: Date.now(), calls: n, ...(newest() ? await of(newest(), ms) : {}) });

  async function command(c) {
    switch (c?.do) {
      case "tone": case "pulse": case "babble": case "speech": return { at: await need().call("say", { kind: c.do, hz: Number(c.hz) || 1000, ms: Number(c.ms) || 0, level: Math.min(1, Number(c.level) || 0.4) }) };
      case "silence": await need().call("silence"); break;
      case "echo": await need().call("echo", c.on !== false); break;
      case "greet": greet = c.kind ? { kind: String(c.kind), hz: Number(c.hz) || 1000, ms: Number(c.ms) || 0 } : null; break;
      case "drop": {
        const last = newest();
        need();
        if (c.how === "close") await last.page.call("hangUp");
        else { last.dropped = Date.now(); await last.page.kill(); }
        break;
      }
      case "pause": await pause(await need().pid(), Math.min(20_000, Number(c.ms) || 2000), Math.min(10, Number(c.times) || 1), Math.min(20_000, Number(c.every) || 6000)); break;
      case "answer": return { sdp: await answer(c.sdp) };
      default: throw new Error(`unknown command: ${String(c?.do).slice(0, 40)}`);
    }
    return stats();
  }

  // This computer only, and not from a page in its browser.
  function listen(port = 17423, quit = null) {
    server = http.createServer((req, res) => {
      const reply = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(`${JSON.stringify(body)}\n`); };
      const run = make => make().then(v => reply(200, v), e => reply(400, { error: e.message }));
      if (req.headers.origin || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || "")) return reply(403, { error: "refused" });
      const url = new URL(req.url, "http://127.0.0.1"), ms = Math.min(120_000, Math.max(100, Number(url.searchParams.get("ms")) || 1000));
      if (req.method === "GET") {
        if (url.pathname === "/all") return run(async () => Promise.all(calls.map(c => of(c, ms))));
        if (url.pathname === "/since") return run(async () => need().call("since", Number(url.searchParams.get("at")) || 0));
        return run(() => stats(ms));
      }
      let body = "";
      req.on("data", d => { body += d; if (body.length > 65536) req.destroy(); });
      req.on("end", () => run(async () => {
        const c = JSON.parse(body);
        if (c?.do === "quit" && quit) { setImmediate(quit); return { ok: true }; }
        return command(c);
      }));
    });
    return new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => resolve(server.address().port)); });
  }
  const close = () => (closed ||= (async () => { server?.close(); server?.closeAllConnections(); await rig.stop(); })());
  return Object.assign(offer => answer(offer), { answer, close, command, stats, all: ms => Promise.all(calls.map(c => of(c, ms))), since: t => need().call("since", t), listen, ready: rig.ready, pid: rig.pid });
}

module.exports = { createPeer, reachable };

// The harness's --answer takes `answer` and `close` of the module itself. Only then does loading this start anything.
let own = null;
const shared = () => {
  if (own) return own;
  own = createPeer({ log: l => process.stderr.write(`peer: ${l}\n`) });
  const file = process.env.PEER_CONTROL_FILE;
  own.listening = own.listen(process.env.PEER_CONTROL === undefined ? 17423 : Number(process.env.PEER_CONTROL), () => own.close().then(() => process.exit(0)));
  own.listening.then(port => { if (file) fs.writeFileSync(file, String(port)); }, e => process.stderr.write(`peer: no control port: ${e.message}\n`));
  return own;
};
module.exports.answer = async offer => shared().answer(offer);
module.exports.close = async () => own?.close();
if (process.argv.some((a, i) => a === "--answer" && process.argv[i + 1]?.includes("peer.cjs"))) shared();

if (require.main === module) {
  const p = shared();
  Promise.all([p.ready, p.listening]).then(([, port]) => process.stdout.write(`${JSON.stringify({ event: "ready", control: port, pid: p.pid })}\n`), e => { process.stderr.write(`${e.message}\n`); process.exit(1); });
  const quit = () => p.close().then(() => process.exit(0));
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}
