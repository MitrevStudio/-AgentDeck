// A computer for the voice app to talk to, with nothing real behind it: a mesh node on a port of this machine
// (src/mesh/links.js), what it serves (serve.js) with Live Mode's own service for phones (src/live-mode/remote.js, the
// real engine and the real tools over a small invented host), and a scripted OpenAI in this process. Everything it
// writes is in a temporary folder that goes with it; it reads no settings, no key and no profile of the user's, and
// never goes online.
//
//   node scripts/voice-link-server.cjs [--port 17421] [--control 17422] [--address 10.0.2.2] [--listen 127.0.0.1]
//                                      [--answer ./peer.cjs]
//
// --address: where the phone finds this machine, for the pairing payload (10.0.2.2: this machine's loopback, from an
// Android emulator). --listen 0.0.0.0 with this machine's own address there: a real phone on the same network.
// --answer: a module that exports async offer => answer (SDP texts), or { answer, close }: a real WebRTC peer in the
// place of the invented answer, which is well formed and never connects (its only candidate is 192.0.2.10).
//
// It prints one JSON object a line: first { event: "ready", port, control, code, payload } - payload is what "Add
// phone" has in its QR code (one use, ten minutes: { "do": "pair" } makes another), code the six digits for pairing by
// address (a new one after each use: { event: "code" }) - then { event: "openai" } for what the fake was asked, and
// { event: "phone" } for the conversation's state.
//
// Commands, as a JSON line on stdin or the body of POST http://127.0.0.1:<control>/ (GET / answers the state):
//   { "do": "heard", "text" }            the user's words, as OpenAI transcribed them
//   { "do": "say", "text" }              the assistant's words
//   { "do": "tool", "name", "args" }     the backend calls a tool of Live Mode
//   { "do": "cue", "cue" }               working | done | failed | confirm | arrival, by way of what makes that cue
//   { "do": "yes" } / { "do": "no" }     the user answers the last question aloud, and the backend acts on it
//   { "do": "arrival", "title" }         a session has an answer
//   { "do": "standby" } / { "do": "resume" }
//
// The sessions of the invented computer, as Live Mode's own watcher sees them (a change is seen within some 3 s; the
// phone of a watch hears of it 2 s later, all that came meanwhile together). "session": demo-0001 (the default, it works
// from the start), demo-0002, or the id a start_session answered (demo-0101, demo-0102, ...):
//   { "do": "give", "session" }          the user gives it work by voice: it works, and its answer is waited for ("mine")
//                                        - a conversation must be on
//   { "do": "work", "session" }          it works, and the user knows nothing of it
//   { "do": "answer", "session", "text" }           it finishes, with that answer
//   { "do": "ask", "session", "text", "options" }   it waits for the user: a question with its options (["Да", "Не"])
//   { "do": "close", "session" }         it ends
// The watch (docs/LIVE-MODE.md 8.8):
//   { "do": "rest", "all" }              the user asks to wait (the tool stand_by; "all": true - for every session): some
//                                        3 s later the conversation has become a watch
//   { "do": "limit" }                    this phone was woken 12 times in the last hour: news come with wake: false
//   { "do": "expire" }                   the 8 hours of the watch are over
// so: start with "watch" -> give -> rest -> answer -> the phone is told, starts with "wake" and hears "Новина: <text>".
//
//   { "do": "loss" }                     the OpenAI session is lost: the phone is asked for a new offer
//   { "do": "end", "reason" }            OpenAI closes the session ("content", "close_requested")
//   { "do": "refuse", "status" }         the next session is refused with that HTTP status
//   { "do": "key", "on" }                this computer has (or has no) OpenAI key
//   { "do": "slow", "ms" }               OpenAI takes that long to answer an offer
//   { "do": "drop" }                     every phone's connection is cut (it comes back by itself)
//   { "do": "offline", "on" }            the same, and none gets through until { "on": false }
//   { "do": "unpair" }                   every phone is forgotten
//   { "do": "pair" } / { "do": "state" } / { "do": "quit" }
//
// As a module: startVoiceServer(opts) -> what scripts/test-live-mode-remote-link.js drives.
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { createLinks } = require("../src/mesh/links");
const { createServed } = require("../src/mesh/serve");
const pairCode = require("../src/mesh/pair-code");
const { initLiveMode } = require("../src/live-mode");
const i18n = require("../src/i18n");

const FAKE_KEY = "sk-fake-never-sent-anywhere";
const later = (fn, ms = 0) => setTimeout(fn, ms).unref?.();

// ---------- the invented answer ----------
// Every media section of the offer answered: Opus for the sound, the data channel as offered.
function inventedAnswer(offer) {
  const lines = String(offer).split(/\r?\n/), sections = [];
  for (const l of lines) { if (l.startsWith("m=")) sections.push([l]); else if (sections.length) sections.at(-1).push(l); }
  const token = n => crypto.randomBytes(n).toString("hex");
  const ufrag = token(4), pwd = token(16);
  const print = [...crypto.randomBytes(32)].map(b => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
  const mids = sections.map((s, i) => (s.find(l => l.startsWith("a=mid:")) || `a=mid:${i}`).slice(6));
  const out = ["v=0", `o=- ${Date.now()} 2 IN IP4 127.0.0.1`, "s=-", "t=0 0", `a=group:BUNDLE ${mids.join(" ")}`];
  sections.forEach((s, i) => {
    const audio = s[0].startsWith("m=audio");
    const opus = audio ? (s.find(l => /^a=rtpmap:\d+ opus\/48000\/2/i.test(l)) || "a=rtpmap:111 opus/48000/2") : "";
    out.push(audio ? `m=audio 9 UDP/TLS/RTP/SAVPF ${opus.match(/\d+/)[0]}` : s[0].replace(/^(m=\w+) \d+/, "$1 9"), "c=IN IP4 0.0.0.0");
    if (i === 0) out.push("a=candidate:1 1 udp 2130706431 192.0.2.10 40000 typ host");
    out.push(`a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${print}`, "a=setup:active", `a=mid:${mids[i]}`);
    if (audio) out.push("a=sendrecv", "a=rtcp-mux", opus);
    else out.push(s.find(l => l.startsWith("a=sctp-port:")) || "a=sctp-port:5000");
  });
  return out.join("\r\n") + "\r\n";
}

// ---------- the scripted OpenAI ----------
// The two things the engine reaches: fetch (a session is made for an offer) and WebSocket (its sideband). It keeps the
// books: open() are the sessions made and not ended - what would still be billed.
// speaks: a commentary is said aloud, as the service does ("Новина: ..." with the words that were quoted last).
function createFakeOpenAI({ answer = inventedAnswer, onEvent = () => {}, speaks = false } = {}) {
  const sessions = new Map(); // id -> { id, body, ws, ended, commands }
  const requests = [], attaches = [];
  let n = 0, eid = 0, refusal = 0, slowMs = 0, last = null, asked = null, delegation = 0;
  let owing = ""; // the delegation whose result came last: the next response.create goes on with it
  let attachRefusal = null, silent = false, refuseNext = ""; // tests only (refuseAttach, think, refuseCreate)
  const ev = (type, more) => ({ type, event_id: `ev_${++eid}`, ...more });
  const inner = (event, d) => ev("response.event", { delegation_id: d, event });
  const end = (s, why) => { if (!s.ended) { s.ended = why; onEvent({ event: "openai", session: s.id, ended: why }); } };

  async function fetch(url, init) {
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), headers: init.headers, body, signal: init.signal });
    onEvent({ event: "openai", asked: "session", instructions: String(body.session?.instructions || "").length, tools: body.session?.delegation?.responses?.tools?.length || 0 });
    if (slowMs) await new Promise(resolve => setTimeout(resolve, slowMs));
    if (refusal) {
      const status = refusal;
      refusal = 0;
      return { ok: false, status, text: async () => JSON.stringify({ error: { code: "invalid_api_key", message: `Incorrect API key provided: ${FAKE_KEY}.` } }) };
    }
    const sdp = await answer(body.transport.sdp);
    const s = { id: `live_fake${++n}`, body, ws: null, ended: "", lost: false, commands: [] };
    sessions.set(s.id, s);
    return { ok: true, status: 201, json: async () => ({ session: { id: s.id }, transport: { type: "webrtc", sdp } }) };
  }

  class FakeSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.readyState = 0;
      this.session = sessions.get(new URL(url).pathname.split("/").at(-2));
      attaches.push({ url: String(url), options });
      setImmediate(() => {
        if (this.readyState !== 0) return;
        if (attachRefusal && attachRefusal.times-- > 0) return void this.emit("unexpected-response", null, { statusCode: attachRefusal.status });
        if (!this.session || this.session.lost || this.session.ended) return void this.emit("unexpected-response", null, { statusCode: 404 });
        this.readyState = 1;
        this.session.ws = last = this;
        this.emit("open");
        this.push(ev("session.started", { session: { id: this.session.id, status: "active" } }));
      });
    }
    push(event) { if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(event)), false); }
    send(raw) {
      if (this.readyState !== 1) throw new Error("not open");
      const m = JSON.parse(raw), s = this.session;
      s.commands.push(m);
      if (m.type === "session.close") {
        end(s, "closed by AgentDeck");
        return void setImmediate(() => { this.push(ev("session.closed", { reason: "close_requested", usage: { seconds: 1 } })); this.close(); });
      }
      if (m.type === "session.update") return void setImmediate(() => this.push(ev("session.updated", { client_event_id: m.event_id, session: { id: s.id } })));
      if (speaks && m.type === "session.commentary.append") {
        const quoted = [...m.content.matchAll(/"([^"]+)"/g)].at(-1)?.[1] || "";
        return void setImmediate(() => {
          this.push(ev("session.commentary.appended", { client_event_id: m.event_id }));
          this.push(ev("session.output_transcript.delta", { delta: `Новина: ${quoted.slice(0, 200)}` }));
        });
      }
      if (m.type === "response.item.create" && m.item?.type === "function_call_output") {
        owing = String(m.item.call_id).replace(/^call_/, "item_d");
        try { const o = JSON.parse(m.item.output); if (o?.needs_confirmation) asked = o.needs_confirmation; } catch {}
      }
      if (m.type === "response.create" && refuseNext) {
        const code = refuseNext;
        refuseNext = "";
        return void setImmediate(() => this.push(ev("error", { error: { code, message: "refused", client_event_id: m.event_id } })));
      }
      if (m.type === "response.create" && silent) return; // the backend is still thinking: nothing is said yet
      // The backend goes on: nothing more to do, and its result said aloud.
      const d = owing || `item_d${delegation}`;
      if (m.type === "response.create") setImmediate(() => {
        this.push(inner({ type: "response.created", response: { id: `r_${eid}` } }, d));
        this.push(inner({ type: "response.completed", response: { id: `r_${eid}`, status: "completed" } }, d));
        this.push(ev("session.output_transcript.delta", { delta: asked && !asked.said ? asked.text : "Готово." }));
        if (asked) asked.said = true;
      });
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; setImmediate(() => this.emit("close")); }
    terminate() { this.close(); }
  }

  const need = () => { if (!last || last.readyState !== 1) throw new Error("no OpenAI session is attached"); return last; };
  const api = {
    fetch, WebSocket: FakeSocket, sessions, requests, attaches,
    open: () => [...sessions.values()].filter(s => !s.ended).map(s => s.id),
    heard: text => need().push(ev("session.input_transcript.delta", { delta: String(text), start_ms: 0, end_ms: 1 })),
    say: text => need().push(ev("session.output_transcript.delta", { delta: String(text), start_ms: 0, end_ms: 1 })),
    standby: () => need().push(ev("session.paused")),
    resume: () => need().push(ev("session.resumed")),
    tool(name, args = {}) {
      const ws = need(), d = `item_d${++delegation}`, callId = `call_${delegation}`;
      ws.push(ev("session.delegation.created", { delegation: { id: d } }));
      ws.push(inner({ type: "response.created", response: { id: `r_${eid}` } }, d));
      ws.push(inner({ type: "response.output_item.done", item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args) } }, d));
      ws.push(inner({ type: "response.completed", response: { id: `r_${eid}`, status: "completed" } }, d));
      return callId;
    },
    // What a tool call was answered, or undefined.
    result(callId) {
      for (const s of sessions.values()) for (const m of s.commands) if (m.item?.type === "function_call_output" && m.item.call_id === callId) return JSON.parse(m.item.output);
    },
    asked: () => asked,
    // The session is gone at OpenAI's end: its socket closes and cannot be attached again.
    loss() { const ws = need(); ws.session.lost = true; end(ws.session, "lost"); ws.close(); },
    end(reason = "content") { const ws = need(); end(ws.session, reason); ws.push(ev("session.closed", { reason, usage: { seconds: 1 } })); ws.close(); },
    // The control connection breaks while the session (and its bill) goes on; it can be attached again.
    blip() { need().close(); },
    // The next attaches are refused with that HTTP status.
    refuseAttach(status, times = Infinity) { attachRefusal = { status, times }; },
    // The next response.create is refused with that code; think(true): the backend says nothing after a result.
    refuseCreate: code => { refuseNext = code; },
    think: on => { silent = on === true; },
    refuse: status => { refusal = Number(status) || 500; },
    slow: ms => { slowMs = Math.max(0, Number(ms) || 0); }
  };
  return api;
}

// ---------- the invented computer ----------
function createDemoHost(home) {
  const projects = ["Demo shop", "Weather station"].map(name => ({ name, path: path.join(home, name.toLowerCase().replace(/ /g, "-")) }));
  for (const p of projects) fs.mkdirSync(p.path, { recursive: true });
  const at = Date.now();
  const fileOf = id => path.join(home, `${id}.jsonl`);
  // What a session says, in a transcript as Claude Code writes it: the prompt, then the answer or the question's call.
  const write = (id, content) => fs.writeFileSync(fileOf(id), [
    { type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "What the user asked for" } },
    { type: "assistant", timestamp: new Date().toISOString(), message: { role: "assistant", content } }
  ].map(l => JSON.stringify(l)).join("\n") + "\n");
  const sessions = [["demo-0001", "Fix the login form", 0], ["demo-0002", "Count the open tickets", 0], ["demo-0003", "Old experiment", 1]]
    .map(([id, title, p], i) => ({ agent: "Claude", id, cwd: projects[p].path, title, prompt: title, updatedAt: at - i * 60_000, file: fileOf(id) }));
  let live = [{ agent: "Claude", id: "demo-0001", cwd: projects[0].path, status: "busy", statusAt: at, subagents: [], term: "" },
    { agent: "Claude", id: "demo-0002", cwd: projects[0].path, status: "idle", statusAt: at, subagents: [], term: "" }];
  const registry = { projects, groups: [], removed: [], order: "activity" };
  const data = () => ({ registry, sessions, agents: ["Claude"], at });
  const norm = p => path.resolve(String(p)).replace(/\\/g, "/").toLowerCase();
  const removed = [];
  const host = Object.assign(new EventEmitter(), {
    home, terminals: { getTabs: () => [] }, viewers: { leave() {}, state: () => null }, launch: {}, sendText: {}, setup: {}, tabs: () => [],
    git: { get: () => ({ repos: {} }), norm, refresh: async () => true }, usage: { get: () => null }, limits: { get: () => null, refresh: async () => null }, resources: { get: () => ({}) },
    sessions: { norm, get: data, data: async () => data(), registry: { read: () => structuredClone(registry), save() {} } },
    liveSessions: async () => live, findTranscript: () => "", preview: async () => ({ messages: [] })
  });
  // One session's live entry changed; false: there is none.
  const change = (id, more) => {
    const l = live.find(x => x.id === id);
    if (!l) return false;
    const { waitingFor: _w, ...rest } = l;
    live = live.map(x => (x === l ? { ...rest, statusAt: Math.max(Date.now(), l.statusAt + 1), ...more } : x));
    return true;
  };
  let started = 0;
  const begin = (cwd, prompt) => {
    const n = ++started, id = `demo-0${100 + n}`, term = `term-${n}`;
    sessions.unshift({ agent: "Claude", id, cwd, title: String(prompt).slice(0, 60), prompt, updatedAt: Date.now(), file: fileOf(id) });
    live = [...live, { agent: "Claude", id, cwd, status: "busy", statusAt: Date.now(), subagents: [], term }];
    return term;
  };
  const doing = {
    work: id => change(id, { status: "busy" }),
    answer(id, text) { write(id, [{ type: "text", text }]); return change(id, { status: "idle" }); },
    ask(id, question, options) {
      write(id, [{ type: "tool_use", id: `toolu_${Date.now()}`, name: "AskUserQuestion", input: { questions: [{ question, header: "Demo", multiSelect: false, options: options.map(label => ({ label, description: "" })) }] } }]);
      return change(id, { status: "waiting", waitingFor: "input needed" });
    },
    close(id) { const had = live.length; live = live.filter(l => l.id !== id); return live.length < had; }
  };
  const app = {
    projects: { isOwnFolder: () => false, list: () => registry }, terminals: { view: () => ({ terminals: [], tabs: {} }) }, remote: { nodes: () => [] },
    sessions: { startOnPrompt: async (_agent, cwd, prompt) => begin(cwd, prompt), remove: async (agent, id) => { removed.push(`${agent}:${id}`); const i = sessions.findIndex(s => s.id === id); if (i >= 0) sessions.splice(i, 1); return true; } }
  };
  return { host, app, removed, setLive: next => { live = next; }, doing };
}

// opts: name, port (0: any), listen, address (for the payload), answer, phoneTimes (remote.js times), settings (Live
// Mode's), getVoice, send(channel, payload) (the window's side), powerMonitor, onEvent(line).
async function startVoiceServer(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-voice-link-"));
  const node = path.join(root, "node");
  fs.mkdirSync(node);
  fs.writeFileSync(path.join(node, "node.json"), JSON.stringify({ port: 0 }));
  const onEvent = opts.onEvent || (() => {}), handlers = {}, logs = [];
  const openai = createFakeOpenAI({ answer: opts.answer, onEvent, speaks: opts.speaks });
  const demo = createDemoHost(path.join(root, "home"));
  let hasKey = true, liveMode = null;
  const served = createServed({ host: demo.host, voice: () => liveMode?.phone || null });
  const links = createLinks({ dir: node, defaultName: opts.name || "Demo computer", kind: "desktop", version: "0.0.0-test", api: served.api, discover: false, listen: "127.0.0.1", log: line => logs.push(line) });
  served.attach(links);
  liveMode = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; },
    send: (channel, payload) => { if (channel === "livemode:phone") onEvent({ event: "phone", ...payload }); opts.send?.(channel, payload); },
    host: demo.host, served, links, app: () => demo.app, prefs: { get: () => ({}), set: () => ({}) },
    settings: { getApiKey: async () => (hasKey ? FAKE_KEY : ""), getLiveMode: () => ({ idleTimeoutS: 30, announceQuietMs: 300, ...(opts.settings || {}) }) },
    getVoice: opts.getVoice || (() => null), page: opts.page, fetch: openai.fetch, WebSocket: openai.WebSocket, t: i18n.t, powerMonitor: opts.powerMonitor,
    phoneTimes: opts.phoneTimes, log: line => logs.push(line)
  });
  await links.start();
  // The phones come through a door of their own, so that their network can be taken away: the node behind it, like the
  // phone, then only sees a connection that broke.
  const cables = new Set();
  let offline = false;
  const door = net.createServer(a => {
    if (offline) return void a.destroy();
    const b = net.connect(links.self().port, "127.0.0.1"), cable = { cut: () => { a.destroy(); b.destroy(); } };
    cables.add(cable);
    a.setNoDelay(true); b.setNoDelay(true);
    a.pipe(b); b.pipe(a);
    for (const s of [a, b]) { s.on("error", () => {}); s.on("close", () => { cables.delete(cable); cable.cut(); }); }
  });
  await new Promise((resolve, reject) => { door.once("error", reject); door.listen(opts.port || 0, opts.listen || "127.0.0.1", resolve); });
  const port = door.address().port;
  const cut = () => { for (const c of [...cables]) c.cut(); };
  links.on("self", self => onEvent({ event: "code", code: self.code }));
  const phones = () => links.nodes().filter(n => n.kind === "mobile");
  const payload = (address = opts.address || "127.0.0.1") => {
    const inv = links.invite();
    return pairCode.encode({ r: null, n: [{ id: inv.id, k: pairCode.hexToKey(inv.key), c: inv.code, n: inv.name, t: inv.kind, a: address, p: port }] });
  };
  let seq = 0;
  const arrive = (title = "Count the open tickets") => liveMode.phone.engine()?.notify({ type: "finished", key: "|Claude:demo-0002", node: "", agent: "Claude", id: "demo-0002", title: String(title), project: "Demo shop", at: Date.now() + ++seq });
  const state = () => ({
    phone: liveMode.phone.state(), phones: phones().map(p => ({ name: p.name, online: p.status === "online" })), code: links.self().code,
    openSessions: openai.open(), sessions: openai.sessions.size, asked: openai.asked()?.text || "", watches: liveMode.phone.watches.list()
  });
  // The sessions' part of the commands: refused in words when there is no such session, or no text for it.
  function session(c) {
    const id = String(c.session || "demo-0001"), said = String(c.text || (c.do === "ask" ? "Да продължа ли?" : "Готово, всичко мина."));
    const options = (Array.isArray(c.options) && c.options.length ? c.options : ["Да", "Не"]).slice(0, 6).map(String);
    if (!(c.do === "answer" ? demo.doing.answer(id, said) : c.do === "ask" ? demo.doing.ask(id, said, options) : c.do === "close" ? demo.doing.close(id) : demo.doing.work(id))) throw new Error(`no such session runs: ${id.slice(0, 40)}`);
    if (c.do === "give") openai.tool("wait_for_session", { session: id });
  }
  function command(c) {
    switch (c?.do) {
      case "heard": openai.heard(c.text || "Какво става?"); break;
      case "say": openai.say(c.text || "Две сесии работят."); break;
      case "tool": openai.tool(String(c.name), c.args || {}); break;
      case "cue":
        if (c.cue === "working") openai.tool("wait_for_session", { session: "demo-0001", timeoutSeconds: 15 });
        else if (c.cue === "done") openai.tool("list_sessions");
        else if (c.cue === "failed") openai.tool("read_session", { session: "no such session" });
        else if (c.cue === "confirm") openai.tool("delete_session", { session: "demo-0003" });
        else if (c.cue === "arrival") arrive();
        else throw new Error("cue: working, done, failed, confirm or arrival");
        break;
      case "yes": case "no": {
        const q = openai.asked();
        if (!q) throw new Error("nothing was asked");
        openai.heard(c.do === "yes" ? "Да, давай." : "Не, недей.");
        later(() => { try { openai.tool(c.do === "yes" ? "confirm_action" : "cancel_action", { id: q.id }); } catch {} }, 100);
        break;
      }
      case "arrival": arrive(c.title); break;
      case "give": case "work": case "answer": case "ask": case "close": session(c); break;
      case "rest": openai.tool("stand_by", c.all ? { wake_for: "all" } : {}); break;
      case "limit": for (const p of phones()) liveMode.phone.watches.limit(p.id); break;
      case "expire": for (const peer of liveMode.phone.watches.peers()) liveMode.phone.watches.end(peer, "expired"); break;
      case "standby": openai.standby(); break;
      case "resume": openai.resume(); break;
      case "loss": openai.loss(); break;
      case "end": openai.end(c.reason); break;
      case "refuse": openai.refuse(c.status); break;
      case "key": hasKey = c.on !== false; break;
      case "slow": openai.slow(c.ms); break;
      case "drop": cut(); break;
      case "offline": offline = c.on !== false; if (offline) cut(); break;
      case "unpair": for (const p of phones()) links.forget(p.id); break;
      case "pair": return { payload: payload(c.address), code: links.self().code };
      case "state": break;
      default: throw new Error(`unknown command: ${String(c?.do).slice(0, 40)}`);
    }
    return state();
  }
  let closed = null;
  const stop = () => (closed ||= (async () => {
    await liveMode.dispose();
    links.stop();
    door.close();
    cut();
    await opts.answer?.close?.();
    await new Promise(resolve => setTimeout(resolve, 100));
    fs.rmSync(root, { recursive: true, force: true });
  })());
  return { port, links, served, liveMode, phone: liveMode.phone, openai, demo, handlers, logs, state, command, payload, arrive, stop, root };
}

module.exports = { startVoiceServer, createFakeOpenAI, createDemoHost, inventedAnswer, FAKE_KEY };

// ---------- run by hand ----------
async function main() {
  const args = process.argv.slice(2);
  const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback; };
  const print = line => process.stdout.write(`${JSON.stringify(line)}\n`);
  let answer;
  if (opt("answer", "")) {
    const mod = require(path.resolve(opt("answer", "")));
    answer = typeof mod === "function" ? mod : Object.assign(offer => mod.answer(offer), { close: () => mod.close?.() });
  }
  const s = await startVoiceServer({ port: Number(opt("port", 17421)), listen: opt("listen", "127.0.0.1"), address: opt("address", "10.0.2.2"), answer, onEvent: print, speaks: true });
  const quit = async () => { control.close(); await s.stop(); process.exit(0); };
  const run = raw => {
    let c;
    try { c = JSON.parse(raw); } catch { return { error: "not JSON" }; }
    if (c?.do === "quit") { setImmediate(quit); return { ok: true }; }
    try { return s.command(c); } catch (e) { return { error: e.message }; }
  };
  // This machine only, and not from a page in its browser.
  const control = http.createServer((req, res) => {
    const answerWith = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(`${JSON.stringify(body)}\n`); };
    if (req.headers.origin || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || "")) return answerWith(403, { error: "refused" });
    if (req.method === "GET") return answerWith(200, s.state());
    let body = "";
    req.on("data", d => { body += d; if (body.length > 65536) req.destroy(); });
    req.on("end", () => { const r = run(body); answerWith(r.error ? 400 : 200, r); });
  });
  await new Promise((resolve, reject) => { control.once("error", reject); control.listen(Number(opt("control", 17422)), "127.0.0.1", resolve); });
  const self = s.links.self();
  print({ event: "ready", name: self.name, port: s.port, control: control.address().port, code: self.code, payload: s.payload() });
  require("node:readline").createInterface({ input: process.stdin }).on("line", l => { if (l.trim()) print({ event: "answer", ...run(l) }); });
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
