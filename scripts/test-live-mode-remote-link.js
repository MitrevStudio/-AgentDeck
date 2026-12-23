// The phone's way to Live Mode over a real mesh link on this machine's loopback: a node (src/mesh/links.js) with what
// a computer serves and Live Mode's service for phones, a real phone client (src/mesh/web-client.js, Noise over a
// WebSocket, as the mobile app has it), and a scripted OpenAI in this process - the harness the voice app is tried
// against (scripts/voice-link-server.cjs), driven by its own commands.
//
// What only a real link shows: that voice.* gets through the mesh's own checks, that no event overtakes the answer of
// voice.start, that a cut connection is met by a resume and an unpaired phone by the end.
// Run: node scripts/test-live-mode-remote-link.js
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { WebSocket } = require("ws");
const { createWebClient } = require("../src/mesh/web-client");
const pairCode = require("../src/mesh/pair-code");
const noise = require("../src/mesh/noise");
const { startVoiceServer, FAKE_KEY } = require("./voice-link-server.cjs");

const OFFER = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\na=sctp-port:5000\r\n";
const START = { v: 1, sdp: OFFER, muted: false, locale: "en", output: "earpiece" };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(what, label, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) { const v = await what(); if (v) return v; if (Date.now() > end) throw new Error(`waited in vain: ${label}`); await wait(10); }
}
const code = c => e => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; };

// One frame at a time: frames that came in one piece are otherwise handled in one go, before whoever awaits an answer
// among them runs - and the order below would be of that, not of the wire. (A client of its own must not count on
// knowing the conversation's name when the first event comes, either.)
class OneByOne extends WebSocket { constructor(url, protocols, options) { super(url, protocols, { ...options, allowSynchronousEvents: false }); } }

async function phoneOf(payload, name = "Test phone") {
  const client = createWebClient({ WebSocket: OneByOne, keypair: noise.generateKeypair(), name, version: "test" });
  const heard = [], order = [], watched = [];
  client.on("event", e => { if (e.name === "voice") { heard.push(e.data); order.push(`event ${e.data.seq}`); } if (e.name === "voice-watch") watched.push(e.data); });
  client.start();
  const paired = await pairCode.pairAll(client, pairCode.decode(payload));
  assert.ok(paired.every(x => x.ok), JSON.stringify(paired));
  const id = paired[0].id;
  await until(() => client.online(id), "the phone is linked");
  const call = async (method, params = {}) => { const r = await client.call(id, method, params); order.push(method); return r; };
  return {
    client, id, heard, order, watched, call, of: type => heard.filter(e => e.type === type),
    async begin(more = {}) {
      const { conversation, sdp } = await call("voice.start", { ...START, ...more });
      await call("voice.peer", { conversation, ice: "connected", connection: "connected", muted: false });
      await until(() => heard.some(e => e.conversation === conversation && e.type === "state" && e.state !== "connecting"), "up");
      return { conversation, sdp };
    }
  };
}
async function withServer(opts, run) {
  const s = await startVoiceServer({ settings: { idleTimeoutS: 0 }, ...opts });
  const phones = [];
  try { await run(s, async name => { const p = await phoneOf(s.payload(), name); phones.push(p); return p; }); }
  finally {
    for (const p of phones) p.client.stop();
    await s.stop();
    assert.deepEqual(s.openai.open(), [], "nothing is left open at OpenAI");
    for (const p of phones) assert.ok(!JSON.stringify(p.heard).includes(FAKE_KEY));
  }
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("paired, a conversation, its events in order, a confirmation by voice, the end", () => withServer({}, async (s, pair) => {
  const p = await pair();
  assert.equal((await p.call("host.info")).voice, 1);
  const { conversation, sdp } = await p.begin();
  assert.ok(p.order.indexOf("voice.start") < p.order.findIndex(x => x.startsWith("event")), "the answer comes before any event");
  assert.match(sdp, /m=audio 9 UDP\/TLS\/RTP\/SAVPF 111[\s\S]*m=application/, "every section of the offer is answered");
  s.command({ do: "cue", cue: "confirm" });
  await until(() => p.of("cue").some(e => e.cue === "confirm"), "asked");
  await until(() => s.openai.asked(), "the model has it");
  s.command({ do: "yes" });
  await until(() => s.demo.removed.length, "done");
  await until(() => p.of("cue").at(-1).cue === "done", "the cue of it");
  s.command({ do: "arrival" });
  await until(() => p.of("cue").at(-1).cue === "arrival", "arrival");
  assert.equal(await p.call("voice.stop", { conversation }), true);
  await until(() => p.of("close").length, "close");
  assert.deepEqual(p.heard.map(e => e.seq), p.heard.map((_, i) => i + 1), "one after the other, none missing");
}));

test("the network goes for a moment: resume, nothing missing, nothing twice", () => withServer({}, async (s, pair) => {
  const p = await pair();
  const { conversation } = await p.begin();
  const seq = p.heard.at(-1).seq;
  s.command({ do: "offline" });
  await until(() => s.phone.state().away, "the computer sees it");
  s.command({ do: "say", text: "Two sessions run." });
  s.command({ do: "offline", on: false });
  await until(() => p.client.online(p.id) && s.links.online(s.links.nodes()[0].id), "back", 30_000);
  assert.equal(s.openai.open().length, 1, "the session never stopped");
  const r = await p.call("voice.resume", { conversation, seq });
  assert.ok(r.events.some(e => e.type === "transcript" && e.delta === "Two sessions run."));
  s.command({ do: "say", text: " One waits." });
  await until(() => p.heard.at(-1).seq > r.state.seq, "live again");
  const all = [...p.heard.filter(e => e.seq <= seq), ...r.events, ...p.heard.filter(e => e.seq > seq)].map(e => e.seq);
  assert.deepEqual(all, all.map((_, i) => i + 1));
}));

test("the network goes for good: ended when the grace is over", () => withServer({ phoneTimes: { graceMs: 300 } }, async (s, pair) => {
  const p = await pair();
  await p.begin();
  s.command({ do: "offline" });
  await until(() => s.phone.state().away, "seen");
  assert.equal(s.openai.open().length, 1);
  await until(() => !s.openai.open().length, "closed");
}));

test("cut in the middle of a start: the session is not kept", () => withServer({}, async (s, pair) => {
  const p = await pair();
  s.command({ do: "slow", ms: 200 });
  const started = p.call("voice.start", START).then(() => "answered", e => e.code);
  await until(() => s.openai.requests.length, "asked");
  s.command({ do: "offline" });
  assert.notEqual(await started, "answered");
  await until(() => !s.phone.holds(), "given up");
  await wait(400);
  assert.deepEqual(s.openai.open(), []);
}));

test("unpaired while it talks: ended at once, and refused afterwards", () => withServer({}, async (s, pair) => {
  const p = await pair();
  await p.begin();
  s.command({ do: "unpair" });
  await until(() => !s.openai.open().length, "closed", 2000);
  await until(() => p.of("close").length, "the phone heard the end before its link went", 2000);
  assert.deepEqual([p.of("state").at(-1).state, p.of("state").at(-1).reason], ["off", "unpaired"]);
  await assert.rejects(p.call("voice.start", START));
  assert.equal(s.openai.requests.length, 1);
}));

test("two phones: busy, then a takeover", () => withServer({}, async (s, pair) => {
  const a = await pair("Phone A"), b = await pair("Phone B");
  await a.begin();
  await assert.rejects(b.call("voice.start", START), code("voiceBusy"));
  await b.begin({ takeover: true });
  await until(() => a.of("state").at(-1).reason === "takeover", "the first is told");
  await until(() => s.openai.open().length === 1, "one is left");
}));

test("a lost OpenAI session: a new offer over the link", () => withServer({}, async (s, pair) => {
  const p = await pair();
  const { conversation } = await p.begin();
  s.command({ do: "loss" });
  const { request } = await until(() => p.of("offer-wanted")[0], "offer-wanted", 15_000);
  assert.match((await p.call("voice.offer", { conversation, request, sdp: OFFER })).sdp, /^v=0/);
  await p.call("voice.peer", { conversation, request, ice: "connected", connection: "connected", muted: false });
  await until(() => p.of("state").at(-1).state !== "connecting", "up again");
  assert.equal(s.openai.open().length, 1);
}));

// The harness as it is run by hand: its own process, one JSON a line, commands on stdin and over HTTP.
test("voice-link-server.cjs as a program", async () => {
  const child = spawn(process.execPath, [path.join(__dirname, "voice-link-server.cjs"), "--port", "0", "--control", "0", "--address", "127.0.0.1"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const lines = [];
  require("node:readline").createInterface({ input: child.stdout }).on("line", l => lines.push(JSON.parse(l)));
  let p;
  try {
    const ready = await until(() => lines.find(l => l.event === "ready"), "ready");
    assert.match(ready.code, /^\d{6}$/);
    p = await phoneOf(ready.payload);
    await p.begin();
    const http = async body => (await fetch(`http://127.0.0.1:${ready.control}/`, body ? { method: "POST", body: JSON.stringify(body) } : {})).json();
    assert.equal((await http()).openSessions.length, 1);
    assert.match((await http({ do: "nonsense" })).error, /unknown command/);
    child.stdin.write(`${JSON.stringify({ do: "cue", cue: "done" })}\n`);
    await until(() => p.of("cue").some(e => e.cue === "done"), "the cue");
    await http({ do: "standby" });
    await until(() => p.of("state").at(-1).state === "standby", "standby");
    child.stdin.write(`${JSON.stringify({ do: "quit" })}\n`);
    await until(() => child.exitCode !== null, "it stops");
    assert.equal(child.exitCode, 0);
  } finally { p?.client.stop(); if (child.exitCode === null) child.kill(); }
});

// As its header says: the whole way of a watch, with the times the application has.
test("voice-link-server.cjs: rest, an answer, the wake, over the hourly limit, the end", async () => {
  const child = spawn(process.execPath, [path.join(__dirname, "voice-link-server.cjs"), "--port", "0", "--control", "0", "--address", "127.0.0.1"], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const lines = [];
  require("node:readline").createInterface({ input: child.stdout }).on("line", l => lines.push(JSON.parse(l)));
  let p;
  try {
    const ready = await until(() => lines.find(l => l.event === "ready"), "ready");
    p = await phoneOf(ready.payload);
    assert.equal((await p.call("host.info")).voiceWatch, 1);
    const http = async body => (await fetch(`http://127.0.0.1:${ready.control}/`, body ? { method: "POST", body: JSON.stringify(body) } : {})).json();
    const rest = async conversation => (await until(() => p.of("state").find(e => e.conversation === conversation && e.reason === "watch"), "it rests", 25_000)).watch;
    const first = await p.begin({ watch: { after: 10 } });
    assert.match((await http({ do: "answer", session: "nobody" })).error, /no such session/);
    await http({ do: "give" });
    await wait(4500); // wait_for_session gives up after its four seconds
    await http({ do: "rest" });
    const watch = await rest(first.conversation);
    assert.equal(watch.awaited, 1);
    const at = await http();
    assert.deepEqual([at.openSessions.length, at.watches.length], [0, 1]);
    await http({ do: "answer", text: "All tests pass." });
    const news = await until(() => p.watched.find(e => e.type === "news"), "news");
    assert.deepEqual([news.watch, news.wake, news.items[0].kind], [watch.id, true, "finished"]);
    const second = await p.begin({ watch: { after: 10 }, wake: watch.id });
    await until(() => p.of("transcript").some(e => e.conversation === second.conversation && e.delta.includes("All tests pass.")), "it tells the answer");
    // Nobody says a word: 15 s after it, back to a watch.
    const next = await rest(second.conversation);
    assert.equal((await http()).openSessions.length, 0);
    await http({ do: "limit" });
    await http({ do: "work" });
    await until(() => p.watched.some(e => e.watch === next.id && e.type === "changed" && e.awaited === 1), "it works");
    await http({ do: "ask", text: "Go on?", options: ["Yes", "No"] });
    const local = await until(() => p.watched.find(e => e.watch === next.id && e.type === "news"), "news again");
    assert.deepEqual([local.wake, local.items[0].kind], [false, "waiting"]);
    await http({ do: "expire" });
    await until(() => p.watched.at(-1).type === "over", "over");
    assert.equal(p.watched.at(-1).reason, "expired");
    child.stdin.write(`${JSON.stringify({ do: "quit" })}\n`);
    await until(() => child.exitCode !== null, "it stops");
  } finally { p?.client.stop(); if (child.exitCode === null) child.kill(); }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    if (process.argv[2] && !name.includes(process.argv[2])) continue;
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
