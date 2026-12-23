// A conversation from a phone (src/live-mode/remote.js, remote-page.js) with everything real behind it - Live Mode's
// wiring, engine and toolbox, as index.js puts them together - over fakes of the outside: the mesh links (an emitter;
// the real ones are in test-live-mode-remote-link.js), OpenAI (scripts/voice-link-server.cjs), an invented computer.
//
// What it is about: the voice.* methods and what they refuse; the events in order, held and told again; one
// conversation at a time between the window and the phones; that no way out leaves a session open at OpenAI; that
// neither the key nor a tool's arguments or results reach a phone; and the audioOnly mode beside the desktop's
// prompts, which stay as they are to the byte.
// Run: node scripts/test-live-mode-remote.js
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { initLiveMode } = require("../src/live-mode");
const { createServed } = require("../src/mesh/serve");
const { voiceInstructions, backendInstructions } = require("../src/live-mode/prompt");
const { KEEP_EVENTS, SDP_MAX } = require("../src/live-mode/remote");
const { createFakeOpenAI, createDemoHost, inventedAnswer, FAKE_KEY } = require("./voice-link-server.cjs");
const i18n = require("../src/i18n");

const OFFER = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\n";
const A = { id: "a".repeat(64), name: "Phone A", kind: "mobile" }, B = { id: "b".repeat(64), name: "Phone B", kind: "mobile" };
const START = { v: 1, sdp: OFFER, muted: false, locale: "bg", output: "speaker" };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(what, label, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) { const v = await what(); if (v) return v; if (Date.now() > end) throw new Error(`waited in vain: ${label}`); await wait(5); }
}
const code = c => e => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; };

function fakeWindowPage() {
  const calls = [];
  const none = () => () => {};
  return { calls, offer: async () => { calls.push("offer"); return OFFER; }, answer: async () => { calls.push("answer"); }, mute: async () => {}, duck: async on => { calls.push(`duck ${on}`); },
    stop: async () => { calls.push("stop"); }, destroy: () => { calls.push("destroy"); }, onLevels: none, onState: none, isOpen: () => true };
}

// One computer with two phones paired and connected.
function desk({ key = FAKE_KEY, times = {}, answer, proxied, toolDeps, meetings } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-voice-remote-"));
  const openai = createFakeOpenAI({ answer }), demo = createDemoHost(root), handlers = {}, sent = [], logs = [], window = [], dictation = [], power = new EventEmitter();
  const paired = new Map([[A.id, { ...A, up: true, control: true }], [B.id, { ...B, up: true, control: true }]]);
  const links = Object.assign(new EventEmitter(), {
    self: () => ({ id: "d".repeat(64), name: "Demo computer", kind: "desktop" }), nodes: () => [...paired.values()], online: id => paired.get(id)?.up === true,
    sees: id => paired.get(id)?.control === true, call: async () => { throw new Error("offline"); },
    notify: (id, name, data) => { if (paired.get(id)?.up) sent.push({ to: id, name, data: JSON.parse(JSON.stringify(data)) }); }
  });
  let keyReads = 0;
  const page = fakeWindowPage();
  const state = { key };
  const served = createServed({ host: demo.host, voice: () => lm?.phone || null });
  const lm = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; }, send: (channel, payload) => window.push([channel, JSON.parse(JSON.stringify(payload))]),
    host: demo.host, served, links, app: () => demo.app, prefs: { get: () => ({}), set: () => ({}) },
    settings: { getApiKey: async () => { keyReads++; return typeof state.key === "function" ? state.key() : state.key; }, getLiveMode: () => ({ idleTimeoutS: 0, announceQuietMs: 50 }) },
    getVoice: () => ({ setLiveMode: on => { dictation.push(on); return on; }, api: null }), page, fetch: openai.fetch, WebSocket: openai.WebSocket, t: i18n.t,
    powerMonitor: power, proxied, toolDeps, meetings, phoneTimes: { graceMs: 150, wordMs: 200, offerWaitMs: 300, ...times }, log: line => logs.push(line)
  });
  const call = (peer, method, params = {}) => Promise.resolve().then(() => served.api(method, params, peer));
  const events = (peer = A) => sent.filter(s => s.to === peer.id && s.name === "voice").map(s => s.data);
  return {
    openai, demo, lm, handlers, sent, logs, window, dictation, power, page, paired, links, served, state, call, events, keyReads: () => keyReads,
    of: (type, peer) => events(peer).filter(e => e.type === type),
    async begin(peer = A, more = {}) {
      const r = await call(peer, "voice.start", { ...START, ...more });
      await call(peer, "voice.peer", { conversation: r.conversation, ice: "connected", connection: "connected", muted: false });
      await until(() => events(peer).some(e => e.conversation === r.conversation && e.type === "state" && e.state !== "connecting"), "the conversation is up");
      return r.conversation;
    },
    link(peer, up) { paired.get(peer.id).up = up; links.emit("link", { node: peer.id, up }); },
    unpair(peer) { paired.delete(peer.id); links.emit("nodes"); },
    closed: label => until(() => openai.open().length === 0, `every OpenAI session is closed (${label})`),
    async done() {
      await lm.dispose();
      await wait(5);
      assert.deepEqual(openai.open(), [], "nothing is left open at OpenAI");
      fs.rmSync(root, { recursive: true, force: true });
      // Whatever a phone was ever sent.
      const all = JSON.stringify(sent);
      assert.ok(!all.includes(FAKE_KEY) && !/sk-(?!…)/.test(all), "the key never goes to a phone");
      assert.ok(!all.includes("live_fake"), "nor OpenAI's name of the session");
      return all;
    }
  };
}

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---------- the words of the two modes ----------
test("the desktop's prompts are what they were, to the byte; the phone's speak of no screen", () => {
  const sha = s => crypto.createHash("sha256").update(s).digest("hex");
  const areas = ["core", "projects", "sessions", "git", "layout", "mesh"].map(area => ({ area, tools: 4, more: area === "core" ? 0 : 2, open: false }));
  const tools = ["show", "dismiss", "open_tools", "use_tool", "confirm_action"].map(name => ({ name, area: "core" }));
  assert.equal(sha(voiceInstructions({}, { tools, areas })), "03d1615336201c51cd05ffc7394379b7347f22c51de243818327d71a19add138");
  assert.equal(sha(voiceInstructions({ language: "Bulgarian" }, { tools: [{ name: "list_sessions", area: "sessions" }, { name: "zap", area: "other" }] })), "da86d7fa9d82d430614c513cea4b4c408fed03dd7985af430689b856bdd96d6f");
  assert.equal(sha(backendInstructions({ parallelToolCalls: true }, { tools, areas })), "0b9bd435b5194619997a5345458820ef546f174df6c3e02ffa01ef0044ec4c50");
  assert.equal(sha(backendInstructions({}, { tools: [] })), "3dc64166bb6682ffdd84e2db2ba80ce523c391af1c5f121a578ad553f66785f6");
  const heard = voiceInstructions({}, { tools, areas, audioOnly: true }), done = backendInstructions({}, { tools, areas, audioOnly: true });
  assert.notEqual(heard, voiceInstructions({}, { tools, areas }));
  for (const text of [heard, done]) assert.doesNotMatch(text, /on the screen now|it is on (the|their) screen|\bshow\(|dismiss/i);
});

test("a phone's session has no tools for the screen, the desktop's keeps them, and both open in their language", async () => {
  const w = desk();
  await w.begin();
  const phone = w.openai.requests[0].body.session, names = phone.delegation.responses.tools.map(x => x.name);
  for (const n of ["show", "dismiss", "show_live_mode", "minimise_live_mode"]) assert.ok(!names.includes(n), `${n} is not offered`);
  for (const n of ["list_sessions", "read_session", "send_to_session", "confirm_action", "cancel_action", "open_tools", "use_tool"]) assert.ok(names.includes(n), `${n} is offered`);
  assert.match(phone.instructions, /Start in Bulgarian\./, "the phone's locale");
  await w.call(A, "voice.stop", {});
  assert.deepEqual(await w.handlers["livemode:start"](), { ok: true });
  const own = w.openai.requests[1].body.session;
  assert.ok(own.delegation.responses.tools.some(x => x.name === "show"));
  assert.doesNotMatch(own.instructions, /Start in Bulgarian\./, "which does not stay for the window's");
  await w.done();
});

// ---------- the methods ----------
test("host.info says voice only where there is any, and without it every method is voiceUnavailable", async () => {
  const w = desk();
  assert.equal((await w.call(A, "host.info")).voice, 1);
  const bare = createServed({ host: w.demo.host });
  assert.ok(!("voice" in await bare.api("host.info", {}, A)));
  for (const m of ["start", "offer", "peer", "mute", "text", "action", "stop", "resume"]) await assert.rejects(async () => bare.api(`voice.${m}`, {}, A), code("voiceUnavailable"));
  await w.done();
});

test("start answers with OpenAI's own answer; muted opens it muted; nothing is said before the answer", async () => {
  let release;
  const w = desk({ answer: async offer => { await new Promise(r => { release = r; }); return inventedAnswer(offer); } });
  const p = w.call(A, "voice.start", { ...START, muted: true });
  await until(() => release, "OpenAI was asked");
  assert.equal(w.openai.requests[0].body.transport.sdp, OFFER, "the phone's offer goes as it is");
  await wait(20);
  assert.equal(w.events().length, 0, "the phone cannot know a conversation it has no answer for");
  release();
  const r = await p;
  assert.deepEqual(Object.keys(r).sort(), ["conversation", "sdp"]);
  assert.match(r.sdp, /^v=0[\s\S]*m=audio/);
  await until(() => w.of("state").length >= 2, "states");
  assert.deepEqual(w.events().map(e => e.seq), w.events().map((_, i) => i + 1));
  assert.ok(w.of("state").every(e => e.muted === true));
  assert.equal(w.keyReads(), 1, "the key is read once for it");
  await w.done();
});

test("what a phone sends is looked at", async () => {
  const w = desk();
  for (const bad of [{ v: 2 }, { sdp: "" }, { sdp: 5 }, { sdp: "hello" }, { sdp: "v=0\r\nm=video 9 x\r\n" }, { sdp: `${OFFER}${"a".repeat(SDP_MAX)}` }, { muted: "no" }, { locale: "xx" }, { output: "tv" }, { takeover: 1 }, { locked: "yes" }]) {
    await assert.rejects(w.call(A, "voice.start", { ...START, ...bad }), code("invalidData"), JSON.stringify(bad).slice(0, 60));
  }
  await assert.rejects(w.call(A, "voice.start", null), code("invalidData"));
  assert.equal(w.openai.requests.length, 0, "none of it reached OpenAI");
  const conversation = await w.begin();
  const bads = { "voice.offer": [{ request: -1, sdp: OFFER }, { request: 1, sdp: "x" }, { request: 7, sdp: OFFER }], "voice.peer": [{ ice: 5 }, { ice: "A B" }, { muted: 1 }, { locked: 0 }, { error: {} }, { error: "e".repeat(1001) }],
    "voice.mute": [{}, { on: "yes" }], "voice.text": [{}, { text: " " }, { text: "a".repeat(4001) }], "voice.action": [{}, { viewId: "x" }, { viewId: "x", action: "yes", value: 5 }], "voice.resume": [{}, { seq: -1 }, { seq: 1.5 }, { seq: 10_000 }] };
  for (const [m, list] of Object.entries(bads)) for (const bad of list) await assert.rejects(w.call(A, m, { conversation, ...bad }), code("invalidData"), `${m} ${JSON.stringify(bad).slice(0, 60)}`);
  await assert.rejects(w.call(A, "voice.mute", { conversation: 5, on: true }), code("invalidData"));
  await assert.rejects(w.call(A, "voice.nothing", {}), code("unknownMethod"));
  assert.equal(w.lm.phone.holds(), true, "and none of it ends the conversation");
  await w.done();
});

test("only a paired phone with control, and only its own conversation", async () => {
  const w = desk();
  const conversation = await w.begin();
  for (const [m, more] of [["offer", { request: 1, sdp: OFFER }], ["peer", { ice: "connected", connection: "connected", muted: false }], ["mute", { on: true }], ["text", { text: "hello" }], ["action", { viewId: "x", action: "yes" }], ["resume", { seq: 0 }], ["stop", {}]]) {
    await assert.rejects(w.call(B, `voice.${m}`, { conversation, ...more }), code("voiceGone"), m);
  }
  assert.equal(await w.call(B, "voice.stop", {}), true, "nothing of its own to stop");
  assert.equal(w.lm.phone.holds(), true);
  assert.equal(w.events(B).length, 0, "and it hears nothing of it");
  w.paired.get(B.id).control = false;
  await assert.rejects(w.call(B, "voice.start", { ...START, takeover: true }), code("notAllowed"));
  await assert.rejects(w.call({ ...B, kind: "desktop" }, "voice.start", START), code("notAllowed"));
  assert.equal(w.openai.requests.length, 1);
  await w.done();
});

test("mute, typed text and stop", async () => {
  const w = desk();
  const conversation = await w.begin();
  assert.deepEqual(await w.call(A, "voice.mute", { conversation, on: true }), { muted: true });
  await until(() => w.of("state").at(-1).muted, "the state says muted");
  assert.equal(w.of("mute").length, 0, "it is not told what it just did");
  assert.deepEqual(await w.call(A, "voice.mute", { conversation, on: false }), { muted: false });
  assert.equal(await w.call(A, "voice.text", { conversation, text: "What runs now?" }), true);
  assert.equal(await w.call(A, "voice.stop", { conversation }), true);
  assert.equal(await w.call(A, "voice.stop", { conversation }), true, "again: the same");
  assert.deepEqual(w.events().slice(-2).map(e => [e.type, e.reason]), [["state", "stopped"], ["close", undefined]]);
  await assert.rejects(w.call(A, "voice.mute", { conversation, on: true }), code("voiceGone"));
  await w.closed("stop");
  await w.done();
});

// ---------- no key, a refused key ----------
test("no key is voiceNoKey, a refused one voiceFailed without a word of the key", async () => {
  const w = desk({ key: "" });
  await assert.rejects(w.call(A, "voice.start", START), code("voiceNoKey"));
  assert.equal(w.openai.requests.length, 0);
  assert.equal(w.lm.phone.holds(), false);
  w.state.key = FAKE_KEY;
  w.openai.refuse(401);
  await assert.rejects(w.call(A, "voice.start", START), e => { assert.equal(e.code, "voiceFailed"); assert.ok(!e.message.includes("sk-fake"), e.message); return true; });
  await w.begin();
  await w.done();
});

// ---------- cues, and a confirmation by voice alone ----------
test("cues follow the work; a confirmation is asked, answered aloud and done", async () => {
  i18n.setLanguage("en");
  const w = desk();
  const conversation = await w.begin();
  const cues = () => w.of("cue").map(e => e.cue);
  w.openai.tool("list_sessions");
  await until(() => cues().at(-1) === "done", "done");
  assert.deepEqual(cues(), ["working", "done"]);
  w.openai.tool("read_session", { session: "no such session" });
  await until(() => cues().at(-1) === "failed", "failed");
  const early = w.openai.tool("delete_session", { session: "demo-0003" });
  await until(() => cues().at(-1) === "confirm", "confirm");
  const asked = (await until(() => w.openai.result(early), "its result")).needs_confirmation;
  assert.deepEqual(w.of("view").at(-1).view, { id: `confirm-${asked.id}`, view: "confirm", props: { confirmationId: asked.id }, data: { text: asked.text, state: "pending" } });
  // The model alone cannot say yes; the user's turn, whatever its words, is what lets it.
  const alone = w.openai.tool("confirm_action", { id: asked.id });
  assert.match((await until(() => w.openai.result(alone), "refused")).error, /has not answered yet/);
  assert.deepEqual(w.demo.removed, []);
  w.openai.heard("Давай, махни я.");
  w.openai.tool("confirm_action", { id: asked.id });
  await until(() => w.demo.removed.length, "deleted");
  assert.deepEqual(w.demo.removed, ["Claude:demo-0003"]);
  await until(() => cues().at(-1) === "done", "done again");
  assert.equal(w.of("view").find(e => e.view.data.state === "confirmed")?.view.id, `confirm-${asked.id}`);
  assert.deepEqual(w.of("transcript").filter(e => e.who === "user").map(e => e.delta).join(""), "Давай, махни я.");
  assert.ok(!w.window.some(([channel]) => channel === "livemode:event"), "the window's view hears nothing of it");
  await w.done();
});

test("the Yes and No of the phone's own buttons", async () => {
  const w = desk();
  const conversation = await w.begin();
  const id = w.openai.tool("delete_session", { session: "demo-0003" });
  const asked = (await until(() => w.openai.result(id), "asked")).needs_confirmation;
  await assert.rejects(w.call(B, "voice.action", { conversation, viewId: `confirm-${asked.id}`, action: "yes", value: asked.id }), code("voiceGone"));
  assert.deepEqual(await w.call(A, "voice.action", { conversation, viewId: `confirm-${asked.id}`, action: "yes", value: asked.id }), { handled: true });
  await until(() => w.demo.removed.length, "deleted");
  const next = w.openai.tool("delete_session", { session: "demo-0002" });
  await until(() => w.openai.result(next), "refused: it runs");
  assert.equal(w.demo.removed.length, 1);
  await w.done();
});

test("an arrival is a cue and is announced", async () => {
  const w = desk();
  await w.begin();
  w.lm.phone.engine().notify({ type: "finished", key: "|Claude:demo-0002", node: "", agent: "Claude", id: "demo-0002", title: "Count the open tickets", project: "Demo shop", at: Date.now() });
  await until(() => w.of("cue").some(e => e.cue === "arrival"), "arrival");
  await w.done();
});

test("a tool's arguments, results and errors stay on the computer", async () => {
  const w = desk();
  await w.begin();
  const secret = "PRIVATE-ARGUMENT-1234";
  const a = w.openai.tool("read_session", { session: secret }), b = w.openai.tool("list_projects");
  await until(() => w.openai.result(a) && w.openai.result(b), "both done");
  await wait(20);
  assert.ok(JSON.stringify(w.openai.result(b)).includes("weather-station"), "the model has the folder");
  const all = await w.done();
  assert.ok(!all.includes(secret) && !all.includes("weather-station") && !all.includes("No session matches"), "the phone has not");
  assert.ok(!w.logs.join("\n").includes(secret), "nor the log");
});

// ---------- the link ----------
test("a dropped link: the conversation goes on, the events wait, resume tells them in order", async () => {
  const w = desk({ times: { graceMs: 2000 } });
  const conversation = await w.begin();
  const before = w.events().at(-1).seq;
  w.link(A, false);
  assert.equal(w.lm.phone.state().away, true);
  w.openai.say("Two sessions run.");
  await wait(20);
  w.link(A, true);
  w.openai.say(" One waits.");
  await wait(20);
  assert.equal(w.events().at(-1).seq, before, "nothing by itself, before the phone says what it has");
  const r = await w.call(A, "voice.resume", { conversation, seq: before });
  assert.ok(r.events.length >= 2);
  assert.deepEqual(r.events.map(e => e.seq), r.events.map((_, i) => before + 1 + i));
  assert.equal(r.state.seq, r.events.at(-1).seq);
  w.openai.say(" That is all.");
  await until(() => w.events().at(-1).seq > r.state.seq, "live again");
  assert.equal(w.events().find(e => e.seq > before).seq, r.state.seq + 1, "no gap and nothing twice");
  await wait(20);
  assert.equal(w.lm.phone.holds(), true);
  await w.done();
});

test("a phone that missed too much gets the state and no events", async () => {
  const w = desk({ times: { graceMs: 5000 } });
  const conversation = await w.begin();
  const id = w.openai.tool("delete_session", { session: "demo-0003" });
  await until(() => w.openai.result(id), "a question is open");
  w.link(A, false);
  for (let i = 0; i < KEEP_EVENTS + 20; i++) w.openai.say(`w${i} `);
  w.link(A, true);
  const r = await w.call(A, "voice.resume", { conversation, seq: 1 });
  assert.equal(r.events, null);
  assert.equal(r.state.confirm.data.state, "pending", "the open question is in the state");
  assert.ok(["live", "standby"].includes(r.state.state));
  await w.done();
});

test("the grace runs out: ended at OpenAI", async () => {
  const w = desk();
  const conversation = await w.begin();
  w.link(A, false);
  await wait(60);
  assert.equal(w.openai.open().length, 1, "not before its time");
  await w.closed("grace");
  w.link(A, true);
  await assert.rejects(w.call(A, "voice.resume", { conversation, seq: 0 }), code("voiceGone"));
  await w.done();
});

test("a link that comes back without a resume does not stretch the grace", async () => {
  const w = desk();
  await w.begin();
  for (let i = 0; i < 3; i++) { w.link(A, false); await wait(20); w.link(A, true); await wait(20); }
  await until(() => w.openai.open().length === 0, "closed", 400);
  await w.done();
});

test("an answer that cannot be delivered: the session just made is ended", async () => {
  let release;
  const w = desk({ answer: async offer => { await new Promise(r => { release = r; }); return inventedAnswer(offer); } });
  const p = w.call(A, "voice.start", START);
  p.catch(() => {});
  await until(() => release, "asked");
  await wait(5); // past the link's own word
  w.link(A, false);
  release();
  await assert.rejects(p, code("voiceGone"));
  await until(() => w.openai.sessions.size === 1 || w.openai.requests[0].signal?.aborted, "made or cut off");
  await w.closed("undelivered");
  assert.equal(w.lm.phone.holds(), false);
  await w.done();
});

test("the link lost right after the answer, before a word from the phone: ended at once", async () => {
  const w = desk({ times: { graceMs: 60_000, wordMs: 60_000 } });
  await w.call(A, "voice.start", START);
  await wait(10);
  w.link(A, false);
  await w.closed("no word");
  await w.done();
});

test("the answer taken and never a word of the connection: ended", async () => {
  const w = desk({ times: { wordMs: 60 } });
  await w.call(A, "voice.start", START);
  await w.closed("silence");
  assert.equal(w.of("state").at(-1).reason, "unanswered");
  await w.done();
});

test("unpaired, or no longer allowed: at once, connected or not", async () => {
  for (const how of ["connected", "away", "control"]) {
    const w = desk({ times: { graceMs: 60_000 } });
    await w.begin();
    if (how === "away") w.link(A, false);
    if (how === "control") { w.paired.get(A.id).control = false; w.links.emit("nodes"); } else w.unpair(A);
    assert.equal(w.lm.phone.holds(), false, how);
    await w.closed(how);
    await w.done();
  }
});

// ---------- races ----------
test("stop while it starts, at every step of it", async () => {
  for (const at of ["key", "openai", "answer"]) {
    let go;
    const gate = new Promise(r => { go = r; });
    const w = desk({ key: at === "key" ? () => gate.then(() => FAKE_KEY) : FAKE_KEY, answer: async o => { if (at === "openai") await gate; return inventedAnswer(o); } });
    const p = w.call(A, "voice.start", START);
    const seen = p.then(() => "answered", e => e.code);
    if (at === "openai") await until(() => w.openai.requests.length, "asked");
    if (at === "answer") await p;
    if (at === "key") await wait(5);
    assert.equal(await w.call(A, "voice.stop", {}), true);
    go();
    assert.equal(await seen, at === "answer" ? "answered" : "voiceGone", at);
    await wait(30);
    await w.closed(at);
    if (at === "key") assert.equal(w.openai.requests.length, 0, "OpenAI was never asked");
    assert.equal(w.lm.phone.holds(), false);
    await w.done();
  }
});

test("the same phone starts again: the new one takes the old one's place", async () => {
  const w = desk();
  const first = await w.begin(), second = await w.begin();
  assert.notEqual(first, second);
  assert.equal(w.of("state").find(e => e.conversation === first && e.state === "off").reason, "replaced");
  await until(() => w.openai.open().length === 1, "one is open");
  await assert.rejects(w.call(A, "voice.mute", { conversation: first, on: true }), code("voiceGone"));
  await w.done();
});

test("another phone: busy, and with takeover also in the middle of the first one's start", async () => {
  let release;
  const w = desk({ answer: async offer => { if (!release) await new Promise(r => { release = r; }); return inventedAnswer(offer); } });
  const p = w.call(A, "voice.start", START), first = p.then(() => "answered", e => e.code);
  await until(() => release, "the first is asked");
  await assert.rejects(w.call(B, "voice.start", START), code("voiceBusy"));
  const second = await w.begin(B, { takeover: true });
  release();
  assert.equal(await first, "voiceGone");
  await until(() => w.openai.open().length <= 1, "the first is closed");
  await wait(20);
  assert.equal(w.openai.open().length, 1);
  assert.equal(w.lm.phone.state().name, "Phone B");
  assert.equal(await w.call(B, "voice.stop", { conversation: second }), true);
  await w.closed("both");
  await w.done();
});

test("the window and a phone: one at a time, and which gives way", async () => {
  i18n.setLanguage("en");
  const w = desk();
  // The window has it.
  assert.equal(w.lm.parts(), null);
  assert.deepEqual(await w.handlers["livemode:start"](), { ok: true });
  await until(() => w.lm.isOn(), "on");
  await assert.rejects(w.call(A, "voice.start", START), code("voiceBusy"));
  assert.equal(w.openai.requests.length, 1);
  await w.begin(A, { takeover: true });
  await until(() => w.openai.open().length === 1, "the window's is closed");
  assert.equal(w.lm.isOn(), false);
  assert.ok(w.window.some(([c, e]) => c === "livemode:event" && JSON.stringify(e).includes("Phone A")), "the window is told who took it");
  assert.deepEqual(w.dictation, [true, false], "dictation is free again: the phone's microphone is elsewhere");
  assert.ok(w.lm.phone.engine() && w.lm.parts().watcher.isRunning(), "the watcher runs on for the phone");
  // The phone has it.
  const r = await w.handlers["livemode:start"]();
  assert.equal(r.ok, false);
  assert.match(r.error, /Phone A/);
  assert.equal(w.openai.requests.length, 2, "no session for a refused start");
  // The window's notice, and its End.
  const told = w.window.filter(([c]) => c === "livemode:phone").map(([, s]) => s);
  assert.deepEqual([told.at(-1).on, told.at(-1).name], [true, "Phone A"]);
  assert.equal(w.handlers["livemode:phone"]().on, true);
  assert.deepEqual(w.handlers["livemode:phone-end"](), { ok: true });
  assert.equal(w.of("state").at(-1).reason, "window");
  assert.deepEqual(w.window.filter(([c]) => c === "livemode:phone").at(-1)[1], { on: false });
  assert.equal(w.lm.parts().watcher.isRunning(), false, "nobody needs the watcher");
  await w.closed("end");
  assert.deepEqual(await w.handlers["livemode:start"](), { ok: true });
  await w.done();
});

test("a phone takes over while the window's is still starting", async () => {
  let release;
  const w = desk({ answer: async offer => { if (!release) await new Promise(r => { release = r; }); return inventedAnswer(offer); } });
  const own = w.handlers["livemode:start"]();
  await until(() => release, "the window's is asked");
  await assert.rejects(w.call(A, "voice.start", START), code("voiceBusy"));
  await w.begin(A, { takeover: true });
  release();
  await own;
  await until(() => w.openai.open().length === 1, "only the phone's");
  await wait(30);
  assert.equal(w.openai.open().length, 1);
  assert.equal(w.lm.isOn(), false);
  assert.equal(w.lm.phone.holds(), true);
  assert.equal(w.lm.parts().watcher.isRunning(), true, "the window's end does not stop the phone's watcher");
  assert.equal(w.dictation.at(-1) ?? false, false);
  await w.done();
});

test("closing the window leaves the phone's; sleep and quitting do not", async () => {
  for (const how of ["suspend", "quit"]) {
    const w = desk({ times: { graceMs: 60_000 } });
    await w.begin();
    await w.lm.stop(); // main.js, when the window is closed
    assert.equal(w.openai.open().length, 1, "it goes on");
    if (how === "suspend") {
      w.power.emit("suspend");
      assert.equal(w.openai.open().length, 0, "said to OpenAI before the computer is asleep");
      assert.equal(w.of("state").at(-1).reason, "sleep");
    } else await w.lm.dispose();
    assert.equal(w.openai.open().length, 0, how);
    if (how === "quit") await assert.rejects(w.call(A, "voice.start", START), code("voiceUnavailable"));
    await w.done();
  }
});

test("quitting in the middle of a start", async () => {
  const w = desk({ answer: async o => { await wait(40); return inventedAnswer(o); } });
  const p = w.call(A, "voice.start", START).then(() => "answered", e => e.code);
  await until(() => w.openai.requests.length, "asked");
  await w.lm.dispose();
  assert.equal(await p, "voiceGone");
  await wait(60);
  assert.deepEqual(w.openai.open(), []);
  await w.done();
});

// ---------- the session lost at OpenAI ----------
test("a lost session: a new offer is asked for, the same conversation goes on", async () => {
  const w = desk({ times: { offerWaitMs: 5000 } });
  const conversation = await w.begin();
  w.openai.loss();
  const ask = await until(() => w.of("offer-wanted")[0], "offer-wanted", 8000);
  assert.deepEqual([ask.request, ask.muted], [1, false]);
  assert.ok(w.of("close").length, "its old connection is let go first");
  assert.equal((await w.call(A, "voice.resume", { conversation, seq: ask.seq })).state.offerWanted, 1);
  const { sdp } = await w.call(A, "voice.offer", { conversation, request: 1, sdp: OFFER });
  assert.match(sdp, /^v=0/);
  assert.deepEqual(await w.call(A, "voice.offer", { conversation, request: 1, sdp: OFFER }), { sdp }, "the answer lost on the way is given again");
  await w.call(A, "voice.peer", { conversation, request: 1, ice: "connected", connection: "connected", muted: false });
  await until(() => w.of("state").at(-1).state !== "connecting", "back");
  assert.equal(w.openai.open().length, 1);
  assert.ok(w.keyReads() >= 2, "the key is read anew");
  await w.done();
});

test("a lost session and a phone that opens no new connection: over, nothing left open", async () => {
  const w = desk({ times: { offerWaitMs: 50 } });
  await w.begin();
  w.openai.loss();
  await until(() => !w.lm.phone.holds(), "over", 30_000);
  assert.ok(["error", "off"].includes(w.of("state").at(-1).state));
  await w.done();
});

// ---------- the control connection down for a moment, just when it ends ----------
test("a session whose control connection is down is closed all the same, however it ends", async () => {
  for (const how of ["stop", "unpair", "linkLost", "takeover", "suspend", "quit", "content"]) {
    const w = desk({ times: { graceMs: 60 } });
    await w.begin();
    const session = [...w.openai.sessions.values()][0];
    w.openai.refuseAttach(503, 1); // and the first try to reach it again fails too
    w.openai.blip();
    await wait(10);
    if (how === "stop") await w.call(A, "voice.stop", {});
    if (how === "unpair") w.unpair(A);
    if (how === "linkLost") w.link(A, false);
    if (how === "takeover") await w.begin(B, { takeover: true });
    if (how === "suspend") w.power.emit("suspend");
    if (how === "quit") await w.lm.dispose();
    if (how === "content") w.lm.phone.end("window");
    await until(() => session.ended, `${how}: the session is told to close`, 3000);
    assert.equal(session.commands.filter(m => m.type === "session.close").length, 1, how);
    await w.done();
  }
});

test("attaching again is refused for good: the phone is told, the session is still tried", async () => {
  for (const [status, times] of [[503, 3], [401, 1], [403, 1]]) {
    const w = desk({ times: { offerWaitMs: 50 } });
    await w.begin();
    const session = [...w.openai.sessions.values()][0];
    w.state.key = "sk-fake-another";
    w.openai.refuseAttach(status, times);
    w.openai.blip();
    await until(() => session.ended, `${status}: closed`, 8000);
    if (status !== 503) assert.deepEqual(w.of("state").at(-1).state, "error");
    assert.ok(w.of("close").length, `${status}: the phone lets its connection go`);
    await w.done();
  }
  // The key was taken away: the one the session was made with closes it.
  const w = desk();
  await w.begin();
  const session = [...w.openai.sessions.values()][0];
  w.state.key = "";
  w.openai.blip();
  await until(() => session.ended, "no key: closed", 4000);
  assert.equal(w.of("state").at(-1).errorCode, "noKey");
  await w.done();
});

test("nothing can close it: the phone is told and the log says so, without the key", async () => {
  const w = desk();
  await w.begin();
  const session = [...w.openai.sessions.values()][0];
  w.openai.refuseAttach(401);
  w.openai.blip();
  await until(() => w.of("close").length, "told", 4000);
  await until(() => w.logs.some(l => /could not be told to close \(http401\)/.test(l)), "logged", 4000);
  assert.ok(!w.logs.join("\n").includes("sk-fake"));
  session.ended = "by its audio connection";
  await w.done();
});

// ---------- the question comes before the answer ----------
test("words from before the question was said are no answer to it; an unsaid question is asked for", async () => {
  const w = desk();
  const conversation = await w.begin();
  w.openai.think(true); // the backend has the confirmation and says nothing yet
  const id = w.openai.tool("delete_session", { session: "demo-0003" });
  const asked = (await until(() => w.openai.result(id), "asked")).needs_confirmation;
  w.openai.heard("What a traffic light.");
  await wait(1400);
  const from = Date.now(), early = w.openai.tool("confirm_action", { id: asked.id });
  const refused = await until(() => w.openai.result(early), "refused");
  assert.match(refused.error, /not been asked aloud/);
  assert.ok(refused.error.includes(asked.text), "with the words to ask");
  assert.ok(Date.now() - from < 1000, "at once: there is nothing to wait for");
  assert.deepEqual(w.demo.removed, []);
  // A turn that was going on when the question came is not an answer either.
  w.openai.heard("and another one ");
  w.openai.say(asked.text);
  w.openai.heard("right there");
  await wait(1400);
  const second = w.openai.tool("confirm_action", { id: asked.id });
  assert.match((await until(() => w.openai.result(second), "refused", 8000)).error, /has not answered yet/);
  assert.deepEqual(w.demo.removed, []);
  w.openai.heard("Do it.");
  w.openai.tool("confirm_action", { id: asked.id });
  await until(() => w.demo.removed.length, "deleted", 8000);
  // Typed words and a tap count as they did, said aloud or not.
  for (const by of ["typed", "tap"]) {
    const w2 = desk(), c2 = await w2.begin();
    w2.openai.think(true);
    const call = w2.openai.tool("delete_session", { session: "demo-0003" });
    const q = (await until(() => w2.openai.result(call), "asked")).needs_confirmation;
    await wait(5);
    if (by === "typed") { await w2.call(A, "voice.text", { conversation: c2, text: "yes" }); w2.openai.tool("confirm_action", { id: q.id }); }
    else await w2.call(A, "voice.action", { conversation: c2, viewId: `confirm-${q.id}`, action: "yes", value: q.id });
    await until(() => w2.demo.removed.length, by);
    await w2.done();
  }
  await w.done();
});

test("an answer that goes on (\"yes, and then ...\") is heard out; talk that never stops does not block it", async () => {
  for (const how of ["ends", "never ends", "began before the question"]) {
    const w = desk();
    await w.begin();
    let talk = null;
    const babble = () => { talk = setInterval(() => { try { w.openai.heard("and then "); } catch {} }, 300); };
    if (how === "began before the question") { w.openai.think(true); w.openai.heard("so "); babble(); }
    const id = w.openai.tool("delete_session", { session: "demo-0003" });
    const q = (await until(() => w.openai.result(id), "asked")).needs_confirmation;
    if (how === "began before the question") w.openai.say(q.text);
    else { await until(() => w.of("transcript").some(e => e.who === "assistant"), "said"); w.openai.heard("Yes, remove it, "); babble(); }
    if (how === "ends") setTimeout(() => clearInterval(talk), 3500);
    const from = Date.now(), first = w.openai.tool("confirm_action", { id: q.id });
    const r = await until(() => w.openai.result(first), "an answer", 10_000);
    if (how === "began before the question") {
      assert.match(r.error, /has not answered yet/);
      const next = w.openai.tool("confirm_action", { id: q.id }); // the words after it are a turn of their own
      assert.equal((await until(() => w.openai.result(next), "through", 10_000)).deleted, true);
    } else {
      assert.equal(r.deleted, true, how);
      assert.ok(Date.now() - from > 2600, "it was heard out");
    }
    clearInterval(talk);
    await w.done();
  }
});

// ---------- tools that would cut the caller off ----------
test("forgetting the phone that speaks: it is told so, and the goodbye comes first", async () => {
  const w = desk({ toolDeps: { timing: { goodbyeMs: 300 } } });
  await w.begin();
  w.links.forgetPhone = async id => { w.unpair([A, B].find(p => p.id === id)); return []; };
  const other = w.openai.tool("forget_phone", { phone: "Phone B" });
  assert.equal((await until(() => w.openai.result(other), "asked")).needs_confirmation.text, "Forget the phone “Phone B”? It will have to be invited again.");
  const id = w.openai.tool("forget_phone", { phone: "Phone A" });
  const q = (await until(() => w.openai.result(id), "asked")).needs_confirmation;
  assert.match(q.text, /this very phone/i);
  await until(() => w.of("transcript").filter(e => e.who === "assistant" && e.delta.includes("very phone")).length, "said");
  w.openai.heard("Yes.");
  const yes = w.openai.tool("confirm_action", { id: q.id });
  const r = await until(() => w.openai.result(yes), "the result reaches the model");
  assert.match(r.note, /goodbye/);
  assert.equal(w.lm.phone.holds(), true);
  await until(() => !w.lm.phone.holds(), "then it is over");
  await w.done();
});

test("a locked phone: nothing critical and no typing in a terminal, until it is unlocked", async () => {
  const w = desk(), forgotten = [];
  w.links.forgetPhone = async id => { forgotten.push(id); return []; };
  const conversation = await w.begin(A, { locked: true });
  const run = async (name, args) => { const id = w.openai.tool(name, args); return until(() => w.openai.result(id), name); };
  assert.match((await run("forget_phone", { phone: "Phone B" })).error, /locked/);
  assert.match((await run("type_in_terminal", { terminal: "no-such", text: "ls" })).error, /locked/);
  assert.ok(!/locked/.test(JSON.stringify(await run("list_sessions", {}))), "the rest goes on");
  const peer = { conversation, ice: "connected", connection: "connected", muted: false };
  await w.call(A, "voice.peer", peer);
  assert.match((await run("forget_phone", { phone: "Phone B" })).error, /locked/, "a report without a word of the lock changes nothing");
  await w.call(A, "voice.peer", { ...peer, locked: false });
  assert.ok((await run("forget_phone", { phone: "Phone B" })).needs_confirmation);
  assert.ok(!/locked/.test(JSON.stringify(await run("type_in_terminal", { terminal: "no-such", text: "ls" }))));
  assert.deepEqual(forgotten, []);
  await w.done();
});

test("moving the mesh port, or forgetting the relay between, asks first on a phone and says what it ends", async () => {
  const w = desk({ toolDeps: { timing: { goodbyeMs: 100 } } });
  await w.begin();
  let set = null;
  w.links.self = () => ({ id: "d".repeat(64), name: "Demo computer", port: 17421, discoverable: true });
  w.links.setSelf = p => { set = p; return { port: p.port ?? 17421, discoverable: p.discoverable !== false }; };
  const same = w.openai.tool("set_mesh_settings", { discoverable: false });
  assert.equal((await until(() => w.openai.result(same), "done")).discoverable, false, "what cuts nobody off runs at once");
  set = null;
  const id = w.openai.tool("set_mesh_settings", { port: 17500 });
  const q = (await until(() => w.openai.result(id), "asked")).needs_confirmation;
  assert.match(q.text, /17500/);
  assert.match(q.text, /this phone/i);
  assert.equal(set, null);
  await until(() => w.of("transcript").some(e => e.delta.includes("17500")), "said");
  w.openai.heard("Yes.");
  const yes = w.openai.tool("confirm_action", { id: q.id });
  await until(() => w.openai.result(yes), "answered");
  assert.equal(set, null, "the answer first");
  await until(() => set, "then the port");
  assert.deepEqual(set, { port: 17500 });
  w.paired.set("r".repeat(64), { id: "r".repeat(64), name: "Relay", kind: "host", relayOnly: true, up: true });
  w.paired.get(A.id).via = ["r".repeat(64)];
  w.demo.app.mesh = { forget: () => true };
  const relay = w.openai.tool("forget_computer", { computer: "Relay" });
  assert.match((await until(() => w.openai.result(relay), "asked")).needs_confirmation.text, /this phone/i);
  await w.done();
});

test("quitting from a phone: its own words, never into a dialog nobody sees, and after a goodbye", async () => {
  const w = desk({ toolDeps: { timing: { goodbyeMs: 200 } }, meetings: { api: { state: async () => ({ status: { phase } }) } } });
  let phase = "recording", quit = 0, stopped = 0, installed = 0;
  w.demo.app.window = { quit: () => { quit++; }, stopAllAndQuit: async () => { stopped++; } };
  w.demo.app.updates = { state: () => ({ supported: true, status: "ready", next: "9.9.9" }), install: () => { installed++; return true; } };
  await w.begin();
  for (const name of ["quit_app", "stop_all_and_quit", "install_update"]) {
    phase = "recording";
    const busy = w.openai.tool(name);
    assert.match((await until(() => w.openai.result(busy), name)).error, /meeting is being recorded/, name);
    phase = "idle";
    const id = w.openai.tool(name);
    const q = (await until(() => w.openai.result(id), name)).needs_confirmation;
    assert.match(q.text, name === "install_update" ? /conversation ends/ : /cannot be started again from the phone/, name);
    await until(() => w.of("transcript").some(e => e.delta === q.text), "said");
    w.openai.heard("Yes.");
    await wait(5);
    // A recording that began between the question and the yes.
    phase = "recording";
    const late = w.openai.tool("confirm_action", { id: q.id });
    assert.match((await until(() => w.openai.result(late), name, 8000)).error, /meeting is being recorded/, name);
  }
  assert.deepEqual([quit, stopped, installed], [0, 0, 0]);
  phase = "idle";
  const id = w.openai.tool("quit_app");
  const q = (await until(() => w.openai.result(id), "asked")).needs_confirmation;
  await wait(20);
  w.openai.heard("Yes.");
  const yes = w.openai.tool("confirm_action", { id: q.id });
  assert.match((await until(() => w.openai.result(yes), "answered", 8000)).note, /goodbye/);
  assert.equal(quit, 0);
  await until(() => quit === 1, "quit");
  await w.done();
});

// ---------- the end of the "working" cue ----------
test("work that the service refuses to go on with ends as failed", async () => {
  const w = desk();
  await w.begin();
  const cues = () => w.of("cue").map(e => e.cue);
  w.openai.refuseCreate("rate_limit_exceeded");
  w.openai.tool("list_sessions");
  await until(() => cues().at(-1) === "failed", "refused");
  assert.deepEqual(cues(), ["working", "failed"]);
  // Results still owed, says the service, again and again.
  const ws = [...w.openai.sessions.values()][0].ws, send = ws.send.bind(ws);
  ws.send = raw => { if (JSON.parse(raw).type === "response.create") w.openai.refuseCreate("function_call_outputs_required"); send(raw); };
  w.openai.tool("list_sessions");
  await until(() => cues().length === 4, "given up", 8000);
  assert.equal(cues().at(-1), "failed");
  await w.done();
});

// ---------- words for somebody who sees nothing ----------
test("no tool speaks to a phone of a screen before the user or a shared microphone; the desktop's words stay", () => {
  const { createToolbox } = require("../src/live-mode/tools");
  const any = () => new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : k === Symbol.toPrimitive ? () => "" : any()), apply: () => any() });
  const box = audioOnly => createToolbox({ ...Object.fromEntries(["host", "served", "links", "app", "prefs", "voice", "meetings", "stage", "input", "answers", "watcher", "ui", "find", "centre"].map(k => [k, any()])), t: k => k, now: Date.now, log() {}, ...(audioOnly ? { audioOnly } : {}) });
  const SEEN = /(?:text|answer|card)s? [^.]*on the right\b|on (?:the|their) screen\b|the user (?:can )?sees?\b|user can see|as the user sees|user to look|looking at|in front of the user|hear or see|Live Mode (?:is still on|stays on|may be holding|holds)|open microphone|you are the voice|will be in the recording|user (?:presses|chooses|scans)|the dialog is open|on your screen|\bclick|show me/i;
  for (const tool of box(true).list({ all: true })) assert.doesNotMatch(JSON.stringify([tool.description, tool.parameters]), SEEN, tool.name);
  const sha = s => crypto.createHash("sha256").update(s).digest("hex");
  assert.equal(sha(JSON.stringify(box(false).list({ all: true }))), "57872bf6951cd5a0a1746e6269959d1b706171ccbe8aa91f26aa4a9d48a71afc", "the desktop's definitions, to the byte");
  // The fixed sentences of results and errors: each that speaks so has another for a phone on its line.
  const dir = path.join(__dirname, "..", "src", "live-mode", "tools");
  for (const f of fs.readdirSync(dir)) {
    fs.readFileSync(path.join(dir, f), "utf8").split(/\r?\n/).forEach((l, i) => {
      if (!/\bnote: |throw new Error\(/.test(l) || /audioOnly/.test(l)) return;
      assert.doesNotMatch(l, SEEN, `${f}:${i + 1}`);
    });
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    if (process.argv[2] && !name.includes(process.argv[2])) continue;
    i18n.setLanguage("en");
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`); }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
