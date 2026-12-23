// Live Mode from a phone: the voice.* methods of the mesh (mesh/serve.js), for an app that is only a microphone, a
// speaker and a link. The phone's WebRTC audio goes straight to OpenAI and back; what comes here is its SDP offer, what
// it does and what its connection does, and what goes back are the answer and the ordered `voice` events. The engine,
// the tools, the API key and the sideband stay here - none of them is ever sent (docs/LIVE-MODE.md 8.7).
//
// One conversation at a time on this computer, wherever it runs, and each phone conversation has an engine, a toolbox
// and a page (remote-page.js) of its own, made for it and thrown away with it: nothing of one can reach the next, and
// a new one need not wait for the last to finish closing. It belongs to the peer that started it.
//
// No conversation outlives the phone. It ends - the session told to close, `close` said to the phone - when:
//   - the phone stops it, or another conversation takes its place (here in the window, or a phone with `takeover`);
//   - the phone is unpaired, or may not control this computer any more: at once;
//   - its link has been away for GRACE_MS with no voice.resume (the sound does not use the link and goes on
//     meanwhile). A link that drops before the phone ever spoke of the conversation took the answer with it, and
//     nobody will ever resume it: at once;
//   - the phone took the answer and says nothing of its connection for WORD_MS;
//   - the engine ends it (standby, the time limit, an error), the computer sleeps, the application quits.
//
// A quiet one with a phone that can wait (voice.start `watch`) does not stay open: the engine says when (its `rest`),
// it ends like any other, and a watch is kept in its place (watch.js) - nothing at OpenAI, only the sessions looked at.
// A conversation started with `wake` goes on from it. The watch is the peer's, outlives its link, and is over with the
// pairing, with a plain start of that phone and with the application.
//
// Events: { conversation, seq, type, ... }, seq one higher each time, kept (KEEP_EVENTS, KEEP_BYTES) to be told again
// after a gap. They are held while the phone cannot take them - before it has the answer of voice.start, and from the
// loss of its link to voice.resume - so it hears them in order and never one of a conversation it does not know.
//
// createRemote(deps) - deps:
//   links            mesh/links.js: on/off "link", "nodes" and "forgetting", notify, online, sees, nodes
//   prepare()        -> a kit: the toolbox and what an engine needs, made before it is wanted (index.js)
//   makeEngine(kit, { page, emit, getApiKey, proxied, language, log, caller }) -> an engine (engine.js, audioOnly)
//   getApiKey, proxied
//   window           { holds() -> whether the window has a conversation, end(name) }
//   onChange()       the conversation, or what state() says of it, changed (the window's notice)
//   looking(on)      a conversation, or a watch, needs the watcher
//   watcher(), answers()   the parts once they are made (prepare)
//   counts(since)    -> a promise of { finished, waiting }: the sessions that finished since then, and those that wait
//   log, now, setTimer, clearTimer; times: { graceMs, wordMs, offerWaitMs, coalesceMs, watchMs, rest: { afterMs,
//                    wokenMs, askedMs, unsaidMs } } (a test's are short)
const crypto = require("node:crypto");
const { HostError } = require("../host/errors");
const { createRemotePage } = require("./remote-page");
const { createWatches } = require("./watch");

const VERSION = 1;
const GRACE_MS = 45_000;
const WORD_MS = 20_000;
const KEEP_EVENTS = 1000, KEEP_BYTES = 512 * 1024;
const SDP_MAX = 32 * 1024;       // an audio offer with its candidates is a few kilobytes
const TEXT_MAX = 4000, ID_MAX = 120;
const AFTER_MIN = 10, AFTER_MAX = 300; // seconds of silence before a conversation rests
const LANGUAGES = { bg: "Bulgarian", en: "English" };
const OUTPUTS = ["speaker", "earpiece", "wired", "bluetooth"];
const WORK = { running: "working", confirm: "confirm", done: "done", failed: "failed" };
const ACTIVITY = ["running", "done", "failed", "needs-confirm"];

const MESSAGES = {
  voiceUnavailable: "Live Mode is not available on that computer.",
  voiceNoKey: "There is no OpenAI key on that computer. Add one in Settings → Models.",
  voiceBusy: "A voice conversation is already on there.",
  voiceGone: "That voice conversation is over.",
  voiceFailed: "The voice conversation failed."
};
const fail = (code, message) => new HostError(code, message || MESSAGES[code]);
const bad = what => new HostError("invalidData", `Invalid data: ${what}.`);
const isObject = v => Boolean(v) && typeof v === "object" && !Array.isArray(v);
// What went wrong in words, for a phone: OpenAI's own message can quote a part of the key it refused.
const words = v => String(v || "").replace(/\bsk-[^\s"',;]+/g, "sk-…").replace(/\s+/g, " ").trim().slice(0, 300);

// ---------- what a phone may send ----------
const bool = (v, what) => { if (v !== undefined && typeof v !== "boolean") throw bad(what); return v === true; };
const oneOf = (v, list, what) => { if (v !== undefined && !list.includes(v)) throw bad(what); return v; };
function text(v, max, what) {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw bad(what);
  return v;
}
function offerOf(v) {
  text(v, SDP_MAX, "sdp");
  if (!v.startsWith("v=0") || !/^m=audio /m.test(v) || v.includes("\0")) throw bad("sdp");
  return v;
}
const whole = (v, what) => { if (!Number.isSafeInteger(v) || v < 0) throw bad(what); return v; };
const stateWord = (v, what) => { if (v !== undefined && !/^[a-z-]{0,20}$/.test(typeof v === "string" ? v : "?")) throw bad(what); return v || ""; };

// { after }: the phone can wait, and wants to after that many seconds of silence. -> milliseconds, 0 without it.
function afterOf(v) {
  if (v === undefined || v === null) return 0;
  if (!isObject(v) || !Number.isFinite(v.after) || v.after < AFTER_MIN || v.after > AFTER_MAX) throw bad("watch");
  return Math.round(v.after * 1000);
}

function createRemote(deps) {
  const { links } = deps;
  const now = deps.now || Date.now, setTimer = deps.setTimer || setTimeout, clearTimer = deps.clearTimer || clearTimeout;
  const graceMs = deps.times?.graceMs ?? GRACE_MS, wordMs = deps.times?.wordMs ?? WORD_MS;
  const log = line => { try { deps.log?.(`live-mode (phone): ${line}`); } catch {} };
  const changed = () => { try { deps.onChange?.(); } catch {} };
  let cur = null, disposed = false, kit = null, warming = false;
  const closing = new Set(); // engines of conversations that are over, until their sessions are closed
  const ended = new Map();   // peer -> when its last conversation ended (the counts at the start of the next)
  const looking = () => { try { deps.looking?.(Boolean(cur) || watches.any()); } catch {} };
  const watches = createWatches({
    watcher: () => deps.watcher?.() || null, answers: () => deps.answers?.() || null, notify: (peer, data) => links.notify(peer, "voice-watch", data),
    changed: () => looking(), log, now, setTimer, clearTimer, times: deps.times
  });

  // ---------- made ahead ----------
  // The toolbox (some two hundred tools and their files) before anybody asks for a conversation, so that a start waits
  // for the network only. A failure is told by the start that meets it.
  function warm() {
    if (kit || warming || disposed) return;
    warming = true;
    setImmediate(() => {
      warming = false;
      if (kit || disposed) return;
      try { kit = deps.prepare(); } catch (e) { log(`could not be made ready (${e?.name || "Error"})`); }
    });
  }

  // ---------- events ----------
  function push(c, event) {
    if (c.over) return;
    const item = { conversation: c.id, seq: ++c.seq, ...event };
    const size = JSON.stringify(item).length;
    c.kept.push({ item, size });
    c.bytes += size;
    while (c.kept.length > KEEP_EVENTS || (c.bytes > KEEP_BYTES && c.kept.length > 1)) c.bytes -= c.kept.shift().size;
    if (!c.held) deliver(c, item);
  }
  const deliver = (c, item) => links.notify(c.peer, "voice", item);
  // The phone has the answer it was waiting for (a start's, a resume's): what came after `upto` goes now, in order.
  // The answer itself is sent once the method's promise settles, so this waits for the next turn of the loop.
  function releaseAfter(c, upto) {
    const gen = c.gen;
    setImmediate(() => {
      if (cur !== c || c.over || c.gen !== gen) return; // over, or its link changed again: held until the next resume
      c.held = false;
      for (const k of c.kept) if (k.item.seq > upto) deliver(c, k.item);
    });
  }

  // ---------- the engine's events as the phone gets them ----------
  // A list of what goes out, never the event as it is: nothing the engine adds later reaches a phone by itself.
  function onEngine(c, ev) {
    if (c.over || !c.started) return;
    if (ev.type === "state") return onState(c, ev);
    if (ev.type === "rest") return finish(c, "watch");
    if (ev.type === "told") { c.chain.told(ev.items); return settle(c); }
    if (ev.type === "work") return void push(c, { type: "cue", cue: WORK[ev.state] });
    if (ev.type === "arrival") return void push(c, { type: "cue", cue: "arrival" });
    if (ev.type === "transcript") return void push(c, { type: "transcript", who: ev.who, id: String(ev.id), delta: String(ev.delta || ""), final: ev.final === true });
    if (ev.type === "activity") {
      if (!ACTIVITY.includes(ev.status)) return;
      // The tool's name and how it goes; its arguments, its result and its error's words stay here (`detail`).
      return void push(c, { type: "activity", id: ev.id, kind: ev.kind, tool: ev.kind === "tool" ? ev.title.replace(/ /g, "_") : "", label: words(ev.title), state: ev.status });
    }
    if (ev.type === "view" && ev.view?.view === "confirm") {
      const v = { id: ev.view.id, view: "confirm", props: { confirmationId: ev.view.props?.confirmationId || "" }, data: { text: ev.view.data?.text || "", state: ev.view.data?.state || "" } };
      c.confirm = ev.op !== "dismiss" && v.data.state === "pending" ? v : c.confirm?.id === v.id ? null : c.confirm;
      push(c, { type: "view", op: ev.op, view: v });
    }
  }
  function onState(c, ev) {
    if (ev.state === "off" || ev.state === "error") {
      return finish(c, ev.state === "error" ? "error" : ev.errorCode || "ended", { state: ev.state, error: ev.error, errorCode: ev.errorCode });
    }
    if (ev.state === "live" || ev.state === "standby") { c.lap("live"); c.lived = true; settle(c); }
    const state = { state: ev.state, muted: ev.muted === true, ...(ev.reconnecting ? { reconnecting: true } : {}) };
    const sig = JSON.stringify(state);
    if (sig === c.stateSig) return; // the usage moved: nothing for a phone
    c.stateSig = sig;
    c.state = state;
    push(c, { type: "state", ...state });
    changed();
  }

  // The watch it came from has done its work once the conversation is there and has told the news; until then it is
  // kept (finish()).
  function settle(c) {
    if (!c.parked || !c.lived || !c.sounds || c.chain.news.size) return;
    watches.retire(c.parked);
    c.parked = null;
  }

  // ---------- the end ----------
  // Whatever ends it comes here, once. The phone is told to let its connection go - which by itself ends the session
  // at OpenAI too - and the engine closes the session over its own connection, whether the phone hears or not.
  function finish(c, reason, { state = "off", error = "", errorCode = "" } = {}) {
    if (c.over) return;
    log(`over (${reason}) after ${Math.round((now() - c.from) / 1000)} s`);
    clearTimer(c.grace); clearTimer(c.word);
    if (c.lived) ended.set(c.peer, now());
    let watch = null;
    if (reason === "watch") {
      c.chain.history = c.engine.history().slice(-200);
      watch = watches.open(c.peer, c.chain, { id: c.id, kept: c.kept, seq: c.seq + 2 }); // with the two events below
      c.parked = null;
    }
    push(c, { type: "state", state, muted: false, reason, ...(watch ? { watch: watches.public(watch) } : {}), ...(error ? { error: words(error) } : {}), ...(errorCode ? { errorCode } : {}) });
    push(c, { type: "close" });
    c.over = true;
    c.failure ||= fail(reason === "error" ? (errorCode === "noKey" ? "voiceNoKey" : "voiceFailed") : "voiceGone", reason === "error" && errorCode !== "noKey" ? words(error) : "");
    if (cur === c) cur = null;
    // Nothing came of a start from a watch, or not yet: its news stay with it. Not when the phone ended a conversation
    // whose sound was up (an End is an End), nor without a phone to tell or an application to do it.
    const from = c.parked;
    c.parked = null;
    if (from && (["unpaired", "quit"].includes(reason) || (reason === "stopped" && c.sounds))) watches.retire(from);
    else if (from) watches.restore(from, { heard: c.answered });
    watches.release(c.chain);
    c.page.destroy();
    // At once, not in a while: the computer may be going to sleep.
    let ending = null;
    try { ending = c.engine?.destroy(); } catch {}
    const done = Promise.resolve(ending).catch(e => log(`closing failed (${e?.name || "Error"})`)).then(() => { closing.delete(done); });
    closing.add(done);
    looking();
    changed();
    warm();
  }

  // ---------- the phone's link ----------
  // A new link in place of the old one counts as a loss too: what was on its way on the old one is gone.
  function away(c) {
    c.gen++;
    c.held = true;
    if (!c.spoken) return finish(c, "unanswered");
    c.away = true;
    if (!c.grace) {
      log("the link is away; waiting for the phone");
      c.grace = setTimer(() => { c.grace = null; finish(c, "linkLost"); }, graceMs);
    }
    changed();
  }
  function onLink({ node, up }) {
    if (up && links.nodes().some(n => n.id === node && n.kind === "mobile")) warm();
    if (!links.sees(node)) watches.end(node, "unpaired");
    const c = cur;
    if (!c || c.peer !== node) return;
    if (!links.sees(node)) return finish(c, "unpaired");
    // A start or a resume that overtook the word of its own link (they can come in one piece, links.js adopt): that
    // link is no change.
    if (up && c.fresh) return;
    away(c);
  }
  function fresh(c) { c.fresh = true; setImmediate(() => { c.fresh = false; }); }
  // Forgotten while its link was down: there is no "link" for that.
  function onNodes() {
    if (cur && !links.sees(cur.peer)) finish(cur, "unpaired");
    for (const peer of watches.peers()) if (!links.sees(peer)) watches.end(peer, "unpaired");
  }
  // While its link is still there: the phone hears the end of its conversation before that of the pairing.
  function onForgetting({ node }) {
    if (cur && cur.peer === node) finish(cur, "unpaired");
    watches.end(node, "unpaired");
  }
  links.on("forgetting", onForgetting);
  links.on("link", onLink);
  links.on("nodes", onNodes);

  // The phone has an answer and must say what came of it (voice.peer): one that does not has no use for the session.
  function awaitWord(c) {
    clearTimer(c.word);
    c.word = setTimer(() => {
      c.word = null;
      if (c.away) return awaitWord(c); // it cannot say: the grace decides
      finish(c, "unanswered");
    }, wordMs);
  }

  // ---------- the methods ----------
  function mine(params, peer) {
    const id = text(params.conversation, ID_MAX, "conversation");
    if (!cur || cur.id !== id || cur.peer !== peer.id) throw fail("voiceGone");
    cur.spoken = true;
    return cur;
  }

  async function start(params, peer) {
    if (params.v !== VERSION) throw bad("v");
    const sdp = offerOf(params.sdp), muted = bool(params.muted, "muted"), takeover = bool(params.takeover, "takeover"), locked = bool(params.locked, "locked");
    const language = LANGUAGES[oneOf(params.locale, Object.keys(LANGUAGES), "locale")] || "";
    const output = oneOf(params.output, OUTPUTS, "output") || "";
    const afterMs = afterOf(params.watch), wantsBrief = bool(params.brief, "brief");
    const wake = params.wake === undefined || params.wake === null ? "" : text(params.wake, ID_MAX, "wake");
    // A phone's own older conversation gives way unasked: its app was restarted and does not know it any more.
    if (!takeover && ((cur && cur.peer !== peer.id) || (!cur && deps.window?.holds?.()))) throw fail("voiceBusy");
    const from = now();
    let ready = kit;
    kit = null;
    try { ready ||= deps.prepare(); }
    catch (e) { log(`could not be set up: ${String(e?.message || e).split("\n")[0].slice(0, 200)}`); throw fail("voiceUnavailable"); }
    if (cur) finish(cur, cur.peer === peer.id ? "replaced" : "takeover");
    const name = String(peer.name || "").slice(0, 60);
    if (deps.window?.holds?.()) deps.window.end(name);

    // From its watch, or - a plain start, or an id that is good for nothing any more - anew, and the watch is over.
    const from_ = wake ? watches.of(peer.id, wake) : null;
    if (!from_) watches.drop(peer.id);
    const chain = from_ ? from_.chain : watches.chain();
    const { woken, news } = from_ ? watches.park(from_) : { woken: false, news: [] };
    const rest = afterMs ? { afterMs, ...(deps.times?.rest || {}) } : null;
    const laps = {};
    const c = {
      id: crypto.randomUUID(), peer: peer.id, name, from, seq: 0, kept: [], bytes: 0, held: true, away: false, over: false, started: false, spoken: false,
      fresh: false, gen: 0, grace: null, word: null, stateSig: "", state: { state: "connecting", muted }, confirm: null, failure: null, engine: null, page: null,
      chain, parked: from_, lived: false, sounds: false, answered: false, locked,
      lap(what) { if (laps[what] === undefined) { laps[what] = now() - from; log(`${what} after ${laps[what]} ms`); } }
    };
    c.page = createRemotePage({
      sdp, muted, send: event => push(c, event), setTimer, clearTimer, offerWaitMs: deps.times?.offerWaitMs,
      // What brought the offer must still be there to take the answer (c.asker: the link's number then).
      deliverable: () => !c.over && c.gen === c.asker && links.online(c.peer),
      answered: () => awaitWord(c)
    });
    c.asker = c.gen;
    // Asked for now, side by side; the engine takes them in turn.
    const key = Promise.resolve().then(() => deps.getApiKey()).then(v => { c.lap("key"); return v; }).catch(() => "");
    const proxied = Promise.resolve().then(() => deps.proxied?.()).catch(() => false);
    let once = true;
    cur = c;
    fresh(c);
    log(`start (${output || "no output named"}${language ? `, ${language}` : ""}${woken ? `, woken by ${news.length} news` : from_ ? ", from a watch" : ""})`);
    const brief = wantsBrief && !wake ? Promise.resolve().then(() => deps.counts?.(ended.get(peer.id) || 0)).catch(() => null) : null;
    try {
      looking();
      c.engine = deps.makeEngine(ready, {
        page: c.page, emit: ev => onEngine(c, ev), language, log, caller: c.peer, locked: () => c.locked, chain, rest,
        // Read ahead for the first session; one made later reads it anew (it may have been changed).
        getApiKey: () => { if (once) { once = false; return key; } return deps.getApiKey(); },
        proxied: () => proxied
      });
      chain.engine = c.engine;
      if (muted) c.engine.mute(true); // before the start: the session opens with its input muted
    } catch (e) {
      log(`could not be set up: ${String(e?.message || e).split("\n")[0].slice(0, 200)}`);
      finish(c, "error", { state: "error" });
      throw fail("voiceUnavailable");
    }
    c.started = true;
    changed();
    // The answer goes back as soon as OpenAI gave it: the sideband is attached meanwhile.
    const began = c.engine.start({ history: chain.history, news, woken, brief }).then(r => { if (!r?.ok) { finish(c, "error", { state: "error", error: r?.error }); throw c.failure; } return new Promise(() => {}); });
    let answer;
    try { answer = await Promise.race([c.page.first, began]); }
    catch (e) {
      finish(c, "error", { state: "error" });
      throw c.failure || e;
    }
    if (c.over) throw c.failure;
    c.lap("answered");
    c.answered = true;
    releaseAfter(c, 0);
    return { conversation: c.id, sdp: answer };
  }

  async function offer(params, peer) {
    const c = mine(params, peer), request = whole(params.request, "request"), sdp = offerOf(params.sdp);
    c.asker = c.gen;
    const answer = c.page.take(request, sdp);
    if (!answer) throw bad("that offer was not asked for");
    try { return { sdp: await answer }; }
    catch { throw c.over ? fail("voiceGone") : fail("voiceFailed", "The new connection was given up."); }
  }

  function peerState(params, peer) {
    const ice = stateWord(params.ice, "ice"), connection = stateWord(params.connection, "connection");
    if (params.muted !== undefined && typeof params.muted !== "boolean") throw bad("muted");
    if (params.error !== undefined && params.error !== null && (typeof params.error !== "string" || params.error.length > 1000)) throw bad("error");
    if (params.request !== undefined) whole(params.request, "request");
    bool(params.locked, "locked");
    const c = mine(params, peer);
    // Unlocked on the way, it stays so; a lock that comes in the middle of a talk (the screen went off) takes nothing.
    if (params.locked === false) c.locked = false;
    clearTimer(c.word); c.word = null;
    if (connection === "connected" || (!connection && ["connected", "completed"].includes(ice))) { c.lap("audio"); c.sounds = true; settle(c); }
    c.page.said({ request: params.request, ice, connection, muted: params.muted, error: params.error || "" });
    return true;
  }

  function mute(params, peer) {
    if (typeof params.on !== "boolean") throw bad("on");
    const c = mine(params, peer);
    const r = c.engine.mute(params.on);
    c.page.muted(params.on);
    return { muted: r.muted };
  }

  function typed(params, peer) {
    const said = text(params.text, TEXT_MAX, "text");
    const r = mine(params, peer).engine.text(said);
    if (!r?.ok) throw fail("voiceFailed", words(r?.error));
    return true;
  }

  async function action(params, peer) {
    const viewId = text(params.viewId, ID_MAX, "viewId"), what = text(params.action, 40, "action");
    if (params.value !== undefined && (typeof params.value !== "string" || params.value.length > 300)) throw bad("value");
    const r = await mine(params, peer).engine.action({ viewId, action: what, value: params.value });
    if (r?.ok === false && r.error) throw fail("voiceFailed", words(r.error));
    return { handled: r?.ok === true && r.handled !== false };
  }

  // Idempotent. With no conversation named: whatever this phone has here, also one whose start it is still waiting for
  // (or gave up waiting for) and so has no name for.
  function stop(params, peer) {
    const id = params.conversation === undefined || params.conversation === "" ? "" : text(params.conversation, ID_MAX, "conversation");
    if (cur && cur.peer !== peer.id && id === cur.id) throw fail("voiceGone");
    if (cur && cur.peer === peer.id && (!id || id === cur.id)) finish(cur, "stopped");
    return true;
  }

  function resume(params, peer) {
    const seq = whole(params.seq, "seq");
    // It went to rest while the phone's link was away, and the phone cannot know: the end it missed, with the watch.
    const resting = typeof params.conversation === "string" ? watches.lastOf(peer.id, params.conversation) : null;
    if (resting) {
      const { kept, seq: last } = resting.last;
      if (seq > last) throw bad("seq");
      return { state: { state: "off", muted: false, reason: "watch", watch: watches.public(resting), seq: last }, events: seq + 1 < kept[0].item.seq ? null : kept.map(k => k.item).filter(e => e.seq > seq) };
    }
    const c = mine(params, peer);
    if (seq > c.seq) throw bad("seq");
    clearTimer(c.grace); c.grace = null;
    if (c.away) log("the phone is back");
    c.away = false;
    c.held = true;
    fresh(c);
    const upto = c.seq, first = c.kept[0]?.item.seq ?? c.seq + 1;
    releaseAfter(c, upto);
    changed();
    // What is still open, for a phone that missed too much to have it from the events.
    const wanted = c.page.wanted();
    return {
      state: { ...c.state, seq: upto, ...(wanted ? { offerWanted: wanted } : {}), ...(c.confirm ? { confirm: c.confirm } : {}) },
      events: seq + 1 < first ? null : c.kept.map(k => k.item).filter(e => e.seq > seq)
    };
  }

  // ---------- the watch ----------
  function watchState(params, peer) { return watches.status(peer.id, text(params.watch, ID_MAX, "watch")); }
  function watched(params, peer) {
    const id = text(params.watch, ID_MAX, "watch"), seq = whole(params.seq, "seq");
    if (!watches.watched(peer.id, id, seq)) throw bad("seq");
    return true;
  }
  function unwatch(params, peer) { watches.unwatch(peer.id, text(params.watch, ID_MAX, "watch")); return true; }

  const TABLE = { "voice.start": start, "voice.offer": offer, "voice.peer": peerState, "voice.mute": mute, "voice.text": typed, "voice.action": action, "voice.stop": stop, "voice.resume": resume,
    "voice.watch": watchState, "voice.watched": watched, "voice.unwatch": unwatch };
  // links.js lets only a peer with control get this far; it is looked at here again, since this costs money.
  function call(method, params, peer) {
    if (disposed) throw fail("voiceUnavailable");
    if (!Object.hasOwn(TABLE, method)) throw new HostError("unknownMethod");
    if (typeof peer?.id !== "string" || peer.kind !== "mobile" || !links.sees(peer.id)) throw new HostError("notAllowed", "Only a paired phone can talk with this computer.");
    if (!isObject(params)) throw bad("params");
    return TABLE[method](params, peer);
  }

  // Ended from this computer: the window's button, sleep, quitting.
  function end(reason) { if (cur) finish(cur, reason); }
  async function dispose() {
    if (!disposed) {
      disposed = true;
      end("quit");
      watches.dispose("quit");
      links.off?.("forgetting", onForgetting);
      links.off?.("link", onLink);
      links.off?.("nodes", onNodes);
      kit = null;
    }
    await Promise.all([...closing]);
  }

  return {
    call, end, warm, dispose,
    holds: () => Boolean(cur),
    // For the window's notice: { on, name, state, away, since }.
    state: () => (cur ? { on: true, name: cur.name, state: cur.state.state, away: cur.away, since: cur.from } : { on: false }),
    // The engine of the conversation on now (the harness's and the tests' way in).
    engine: () => cur?.engine || null,
    chain: () => cur?.chain || null,
    watches
  };
}

module.exports = { createRemote, MESSAGES, GRACE_MS, WORD_MS, KEEP_EVENTS, SDP_MAX };
