// Talking back to a session, for Live Mode: a message typed into it and sent (send), an answer to the prompt it
// waits on (choose), Esc into a running turn (interrupt), and its end (stop). On this computer through the host's
// own typing (host/send-text.js typeLine, terminals.type); on a paired one through its "terminals.send" /
// "terminals.close" / "sessions.stop" and, for single keys, the link's input frames (mesh/frames.js), as the phone's
// quick keys go.
//
// Every call resolves to { ok, status, reason, message } and never throws for what a session's state refuses:
//   status "delivered" - done; "queued" - kept, goes when the session is free (id: the queue entry);
//   "refused" - nothing was typed; reason is one of REASONS, message its plain text.
//
// send:
//   - only into a session that runs in an AgentDeck terminal (the live entry's `term`): one started elsewhere can be
//     read, not typed into (noTerminal);
//   - one line: line breaks become spaces, as typeLine makes them (an Enter inside would submit half);
//   - while the agent works, or has not reported a state yet, the message is queued and goes at the next look that
//     finds the session idle - on the watcher's word (finished) and on a timer of its own; one message a turn, in the
//     order given; pending() lists them, cancel() drops them, on(fn) tells what became of each;
//   - while the session waits on the user (a permission, a list of choices) nothing is typed unless the caller says
//     the text is the answer ({ whileWaiting: true, expect }): text typed into a list picks in it. A queued message
//     waits for idle. An answer is never queued: it goes at once, and only while the session still waits on the very
//     prompt the user was told of (`expect`, as choose takes it) - else nothing is typed and the refusal says why
//     (notWaiting, promptChanged, busyTyping, draft...). Kept for later, it could land on another prompt or go in as
//     a new message;
//   - never onto a line that may hold something of the user's (host/typed.js hasDraft; keep-warm.js keeps the same
//     rule): refused with "draft" - or, as the caller chooses, queued until the draft is gone ({ draft: "queue" })
//     or sent after the line is emptied, Ctrl+E and Ctrl+U ({ draft: "clear" }: the user said so). A paired computer does
//     not tell of its drafts: there the text goes as the phone's would. Before anything is refused the line is looked
//     at (readLine): one that is seen to be empty is taken for empty, and what stands on one that is not comes with
//     the refusal (unsent). A text AgentDeck itself left there without its Enter goes without a question.
// choose: only while the session is "waiting", and only when `expect` - what was read out (answers.js ask.expect, or
// the waitingFor text) - is still what it waits for; one prompt answered for another is what this prevents.
const { liveStatus } = require("../shared/live-status");
const { typingInto, TEXT_MAX } = require("../host/send-text");
const frames = require("../mesh/frames");
const { toRef } = require("./watcher");

const RETRY_MS = 2000;
const KEY_DELAY_MS = 150;
// Ctrl+U empties to the start of the line only, and pressed again goes on to the line above: a draft of several lines
// takes several. On an empty line it does nothing.
const SCREEN_BEHIND_MS = 1000;
const UNSENT_MAX = 2000;
const CLEAR_PRESSES = 8, CLEAR_DELAY_MS = 30, CLEAR_LOOKS = 5;
const HOLD_AFTER_SEND_MS = 3000;
const MAX_QUEUED = 5;
const MAX_AGE_MS = 30 * 60 * 1000;

const REASONS = {
  invalidSession: "No such session.",
  empty: "There is nothing to send.",
  notRunning: "The session is not running.",
  noTerminal: "The session runs outside AgentDeck's terminals: it can be read, not typed into.",
  busy: "The agent is working; the message goes when it is done.",
  starting: "The agent has not reported a state yet; the message goes when it is ready.",
  waiting: "The session waits for an answer to its own question; answer that first.",
  draft: "There may be unsent text on the session's line.",
  leftOnLine: "The agent stopped before the message could be submitted; the text was left on its line.",
  terminalTooOld: "The agent was started by hand in a shell's terminal (or by an older version), where a message could land in the shell; stop the session and resume it before sending to it.",
  offline: "That computer is offline.",
  queueFull: "Too many messages already wait for this session.",
  expired: "The message waited too long and was dropped.",
  gone: "The session ended before the message could be sent.",
  cancelled: "Cancelled.",
  stopped: "The session was stopped.",
  invalidOption: "That is not a key a prompt can be answered with.",
  expectRequired: "Say which prompt is being answered (expect).",
  notWaiting: "The session no longer waits for an answer.",
  promptChanged: "The session now asks something else than what was read out.",
  busyTyping: "AgentDeck is typing into that terminal right now.",
  notBusy: "The agent is not working: there is nothing to interrupt.",
  invalidTerminal: "That terminal cannot be typed into from here.",
  failed: "It could not be done."
};
const KEYS = {
  enter: "\r", esc: "\x1b", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", tab: "\t", shifttab: "\x1b[Z",
  space: " ", y: "y", n: "n", yes: "y", no: "n"
};
const ESC = "\x1b", CTRL_E = "\x05", CTRL_U = "\x15";

const result = (status, reason = "", more = {}) => ({ ok: status !== "refused", status, reason, message: reason ? REASONS[reason] || reason : "", ...more });
const refused = (reason, more) => result("refused", reason, more);
const toLine = text => (typeof text === "string" ? text.trim().slice(0, TEXT_MAX) : "").replace(/\s*\n\s*/g, " ");
const sameText = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim() === String(b ?? "").replace(/\s+/g, " ").trim();
// `expect` as callers give it: answers.js ask.expect ({ waitingFor, statusAt }) or the waitingFor text. -> object | null.
const expectOf = expect => (typeof expect === "string" ? { waitingFor: expect } : expect && typeof expect === "object" ? expect : null);
// The live entry still shows the prompt `e` names.
const stillAsks = (e, live) => !((e.waitingFor !== undefined && !sameText(e.waitingFor, live.waitingFor)) || (e.statusAt && Number(e.statusAt) !== Number(live.statusAt)));
function defaultTimer(fn, ms) {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
}
const stopTimer = h => (typeof h === "function" ? h() : clearTimeout(h));

// An option as a prompt takes it: a number 1-9 (the digit), a key's name (enter, esc, up, down, left, right, tab,
// shiftTab, space, y, n, yes, no), an option of answers.js ({ key } or { index }), or a list of those (arrows, then
// Enter). -> [{ name, data }] or null.
function keysOf(option) {
  const list = Array.isArray(option) ? option : [option];
  if (!list.length || list.length > 12) return null;
  const out = [];
  for (let o of list) {
    if (o && typeof o === "object") o = o.key ?? o.index;
    if (Number.isInteger(o)) o = String(o);
    if (typeof o !== "string") return null;
    const name = o.trim().toLowerCase();
    if (/^[1-9]$/.test(name)) out.push({ name, data: name });
    else if (Object.hasOwn(KEYS, name)) out.push({ name, data: KEYS[name] });
    else return null;
  }
  return out;
}

// host: host/index.js (liveSessions, sendText, launch); links: mesh/links.js (call, sendBinary, online) for the
// sessions of paired computers; terminals: the host's (getTabs, type, input, hasDraft, close); watcher: watcher.js,
// for the word that a session is free; now(), setTimer(fn, ms) -> what stops it.
function createInput({ host, links = null, terminals = host?.terminals, watcher = null, now = Date.now, setTimer = defaultTimer,
  readLine = null, retryMs = RETRY_MS, keyDelayMs = KEY_DELAY_MS, holdMs = HOLD_AFTER_SEND_MS } = {}) {
  const queues = new Map();   // key -> [{ id, ref, text, opts, at, reason }]
  const holds = new Map();    // key -> not before (a message just went: the turn it starts is not reported yet)
  const flushing = new Set();
  const listeners = new Set();
  const ctl = new Set();      // the computers that take this one's input frames (asked for terminals on this link)
  let timer = null, nextId = 1;
  const sleep = ms => new Promise(resolve => setTimer(resolve, ms));
  const tell = e => { for (const fn of [...listeners]) { try { fn(e); } catch (err) { console.error("A Live Mode input listener failed:", err.message); } } };
  const codeOf = e => (typeof e?.code === "string" && e.code ? e.code : "failed");
  const offline = e => ["offline", "closed", "timeout"].includes(e?.code);
  links?.on?.("link", ({ node, up }) => { if (!up) ctl.delete(node); });

  // The session now, asked anew: { live, term } - or { refuse } when its computer cannot be asked.
  async function where(r) {
    if (r.node) {
      if (!links || links.online?.(r.node) === false) return { refuse: "offline" };
      let list;
      try { list = await links.call(r.node, "live.list"); } catch (e) { return { refuse: offline(e) ? "offline" : codeOf(e) }; }
      const live = (Array.isArray(list) ? list : []).find(l => l.agent === r.agent && l.id === r.id && !l.unlinked) || null;
      return { live, term: live?.term || "" };
    }
    const live = (await host.liveSessions({ fresh: true })).find(l => l.agent === r.agent && l.id === r.id) || null;
    const tab = terminals.getTabs().find(x => !x.exited && (live?.term ? x.id === live.term : x.agent === r.agent && x.sessionId === r.id));
    return { live, term: tab?.id || "" };
  }
  // What the prompt line of the agent there holds, as the window drew it: { empty } | { text } | null (not to be told:
  // shared/prompt-line.js). Not while somebody types: the screen is a moment behind the keys.
  async function lineOf(term) {
    if (!readLine) return null;
    const at = terminals.getTypedAt?.(term) || 0;
    if (now() - at < SCREEN_BEHIND_MS) return null;
    let seen = null;
    try { seen = await readLine(term); } catch {}
    return seen && (terminals.getTypedAt?.(term) || 0) === at ? seen : null;
  }
  // What is seen on a line that was just emptied, once the screen had time to follow; "" when nothing, or not to be told.
  async function leftOn(term) {
    for (let n = 0; readLine; n++) {
      let seen = null;
      try { seen = await readLine(term); } catch {}
      if (!seen?.text) return "";
      if (n >= CLEAR_LOOKS) return seen.text;
      await sleep(keyDelayMs);
    }
    return "";
  }
  // A single key into the terminal. Here: typed, not a person's keystroke (terminals.type). There: an input frame,
  // which that computer takes only after a terminals.* request on this link.
  async function writeKey(r, term, data) {
    if (!r.node) return void terminals.type(term, data);
    if (!ctl.has(r.node)) {
      await links.call(r.node, "terminals.list");
      ctl.add(r.node);
    }
    links.sendBinary(r.node, frames.encodeInput(term, data));
  }

  // -> delivered | refused | { status: "retry", reason }: not now, later maybe.
  async function attempt(r, line, opts, queued) {
    const s = await where(r);
    if (s.refuse) return s.refuse === "offline" && queued ? { status: "retry", reason: "offline" } : refused(s.refuse);
    if (!s.live) return refused(queued ? "gone" : "notRunning");
    if (!s.term) return refused("noTerminal");
    let thrownAway = "";
    const status = s.live.status; // as the agent reported it: is the prompt free (a subagent may still work)
    // An answer: into the prompt it answers, now, or nowhere (never kept for later - see send).
    if (opts.whileWaiting) {
      if (status !== "waiting") return refused("notWaiting");
      if (!stillAsks(opts.expect, s.live)) return refused("promptChanged", { waitingFor: String(s.live.waitingFor || "") });
    }
    if (status === "waiting" && !opts.whileWaiting) return queued ? { status: "retry", reason: "waiting" } : refused("waiting");
    if (status !== "idle" && status !== "waiting") return { status: "retry", reason: status === "busy" ? "busy" : "starting" };
    if (!r.node) {
      if (typingInto.has(s.term)) return opts.whileWaiting ? refused("busyTyping") : { status: "retry", reason: "busy" };
      const own = terminals.hasOwnDraft?.(s.term) === true;
      const line = !own && terminals.hasDraft?.(s.term) ? await lineOf(s.term) : null;
      if (line?.empty) terminals.setEmpty(s.term);
      if (terminals.hasDraft?.(s.term)) {
        const unsent = String(line?.text || "").slice(0, UNSENT_MAX);
        if (!own) {
          if (opts.draft === "queue" && !opts.whileWaiting) return { status: "retry", reason: "draft" };
          if (opts.draft !== "clear") return refused("draft", unsent ? { unsent } : {});
          thrownAway = unsent;
        }
        // AgentDeck's own text, or the user's own word that the line may go: emptied as they would, so it counts as
        // emptied (typed.js).
        const press = terminals.input || terminals.type;
        // Not Ctrl+E into a prompt that waits: there it is a key of the agent's own.
        if (status === "idle") press(s.term, CTRL_E);
        for (let i = 0; i < CLEAR_PRESSES; i++) {
          await sleep(Math.min(CLEAR_DELAY_MS, keyDelayMs));
          press(s.term, CTRL_U);
        }
        await sleep(keyDelayMs);
        // Something is there all the same (more lines than the presses took, or somebody types): the message would go
        // out together with it.
        const left = await leftOn(s.term);
        if (left) terminals.setDraft(s.term);
        if (terminals.hasDraft(s.term)) return refused("draft", { ...(left ? { unsent: left.slice(0, UNSENT_MAX) } : {}), ...(thrownAway ? { thrownAway } : {}) });
      }
    }
    try {
      if (r.node) await links.call(r.node, "terminals.send", { id: s.term, text: line });
      else await host.sendText.typeLine(s.term, line);
    } catch (e) {
      const code = codeOf(e);
      if (code === "agentNotReady") return opts.whileWaiting ? refused("busyTyping") : { status: "retry", reason: "busy" };
      if (code === "agentStopped") return refused("leftOnLine");
      if (offline(e)) return refused("offline");
      return refused(code === "invalidData" ? "empty" : code, { message: REASONS[code] || e?.message || REASONS.failed });
    }
    return result("delivered", "", thrownAway ? { thrownAway } : {});
  }

  // ---------- the queue ----------
  const view = q => ({ id: q.id, key: q.ref.key, text: q.text, at: q.at, reason: q.reason });
  function drop(key, keep, reason) {
    const list = queues.get(key) || [], out = list.filter(q => !keep(q));
    const left = list.filter(keep);
    if (left.length) queues.set(key, left); else queues.delete(key);
    for (const q of out) tell({ type: "dropped", ...view(q), reason });
    return out.length;
  }
  function arm() {
    if (timer || !queues.size) return;
    timer = setTimer(() => { timer = null; flushAll().finally(arm); }, retryMs);
  }
  async function flush(key) {
    if (flushing.has(key)) return;
    flushing.add(key);
    try {
      drop(key, q => now() - q.at <= MAX_AGE_MS, "expired");
      for (let q; (q = queues.get(key)?.[0]);) {
        if (now() < (holds.get(key) || 0)) return;
        const out = await attempt(q.ref, q.text, q.opts, true);
        if (!queues.get(key)?.includes(q)) continue; // cancelled meanwhile; what was typed, was typed
        if (out.status === "retry") { q.reason = out.reason; return; }
        // Taken off without a word: what became of it is told right here.
        const left = queues.get(key).filter(x => x !== q);
        if (left.length) queues.set(key, left); else queues.delete(key);
        if (out.status === "delivered") {
          holds.set(key, now() + holdMs);
          tell({ type: "delivered", ...view(q), reason: "" });
        } else tell({ type: "dropped", ...view(q), reason: out.reason });
      }
    } finally { flushing.delete(key); }
  }
  async function flushAll() {
    for (const key of [...queues.keys()]) {
      try { await flush(key); } catch (e) { console.error("Sending a queued message failed:", e.message); }
    }
  }
  watcher?.on?.(e => {
    if (!queues.has(e.key)) return;
    if (e.type === "gone") return void drop(e.key, () => false, "gone");
    if (e.type === "finished" || (e.type === "started" && e.what === "session")) flush(e.key).catch(() => {}).finally(arm);
  });

  // sessionRef: a watcher key or { node?, agent, id }. opts: { draft: "refuse" | "queue" | "clear", whileWaiting,
  // expect (with whileWaiting: the prompt the text answers, as choose takes it), queue: false - refuse instead of
  // queueing }.
  async function send(sessionRef, text, opts = {}) {
    const r = toRef(sessionRef);
    if (!r) return refused("invalidSession");
    const line = toLine(text);
    if (!line) return refused("empty");
    const o = { draft: ["queue", "clear"].includes(opts.draft) ? opts.draft : "refuse", whileWaiting: opts.whileWaiting === true };
    // An answer to a prompt: past the queue (what waits there waits for idle, and would hold it back until the prompt
    // is gone), typed now into that very prompt or not at all.
    if (o.whileWaiting) {
      o.expect = expectOf(opts.expect);
      if (!o.expect) return refused("expectRequired");
      const out = await attempt(r, line, o, false);
      if (out.status === "retry") return refused(out.reason); // not expected; never kept for later either way
      if (out.status === "delivered") holds.set(r.key, now() + holdMs);
      return out;
    }
    // Behind what waits already: the order given is the order sent.
    const out = queues.has(r.key) ? { status: "retry", reason: queues.get(r.key)[0].reason } : await attempt(r, line, o, false);
    if (out.status !== "retry") {
      if (out.status === "delivered") holds.set(r.key, now() + holdMs);
      return out;
    }
    if (opts.queue === false) return refused(out.reason);
    const list = queues.get(r.key) || [];
    if (list.length >= MAX_QUEUED) return refused("queueFull");
    const q = { id: `q${nextId++}`, ref: r, text: line, opts: o, at: now(), reason: out.reason };
    queues.set(r.key, [...list, q]);
    arm();
    return result("queued", out.reason, { id: q.id });
  }

  // option: keysOf() above. expect: what was read out - answers.js ask.expect ({ waitingFor, statusAt }) or the
  // waitingFor text; without it nothing is typed unless { force: true }.
  async function choose(sessionRef, option, { expect, force = false } = {}) {
    const r = toRef(sessionRef);
    if (!r) return refused("invalidSession");
    const keys = keysOf(option);
    if (!keys) return refused("invalidOption");
    const e = expectOf(expect);
    if (!e && !force) return refused("expectRequired");
    const s = await where(r);
    if (s.refuse) return refused(s.refuse);
    if (!s.live) return refused("notRunning");
    if (!s.term) return refused("noTerminal");
    if (s.live.status !== "waiting") return refused("notWaiting");
    if (e && !stillAsks(e, s.live)) {
      return refused("promptChanged", { waitingFor: String(s.live.waitingFor || "") });
    }
    if (!r.node && typingInto.has(s.term)) return refused("busyTyping");
    try {
      for (const [i, k] of keys.entries()) {
        if (i) await sleep(keyDelayMs);
        await writeKey(r, s.term, k.data);
      }
    } catch (err) {
      return refused(offline(err) ? "offline" : /terminal id/.test(err?.message || "") ? "invalidTerminal" : codeOf(err));
    }
    return result("delivered", "", { keys: keys.map(k => k.name) });
  }

  // Esc into a turn that runs (the agent's own turn, or a subagent of it).
  async function interrupt(sessionRef) {
    const r = toRef(sessionRef);
    if (!r) return refused("invalidSession");
    const s = await where(r);
    if (s.refuse) return refused(s.refuse);
    if (!s.live) return refused("notRunning");
    if (!s.term) return refused("noTerminal");
    if (liveStatus(s.live) !== "busy") return refused("notBusy");
    try { await writeKey(r, s.term, ESC); } catch (err) {
      return refused(offline(err) ? "offline" : /terminal id/.test(err?.message || "") ? "invalidTerminal" : codeOf(err));
    }
    return result("delivered");
  }

  // The session ends, its conversation stays: its terminal is stopped (for every device that has it open); one
  // with no AgentDeck terminal is stopped as launch.stopSession can (Claude Code only). What waited for it is dropped.
  async function stop(sessionRef) {
    const r = toRef(sessionRef);
    if (!r) return refused("invalidSession");
    const s = await where(r);
    if (s.refuse) return refused(s.refuse);
    if (!s.term && !s.live) return refused("notRunning");
    try {
      if (r.node) await links.call(r.node, s.term ? "terminals.close" : "sessions.stop", s.term ? { id: s.term } : { agent: r.agent, id: r.id });
      else if (s.term) terminals.close(s.term);
      else await host.launch.stopSession(r.agent, r.id);
    } catch (err) {
      const code = codeOf(err);
      return refused(offline(err) ? "offline" : code, { message: REASONS[code] || err?.message || REASONS.failed });
    }
    drop(r.key, () => false, "stopped");
    return result("delivered", "", { how: s.term ? "terminal" : "session" });
  }

  return {
    send, choose, interrupt, stop,
    // The messages that wait, oldest first: [{ id, key, text, at, reason }] - of one session, or of all.
    pending(sessionRef) {
      const key = sessionRef === undefined ? null : toRef(sessionRef)?.key;
      return [...queues].filter(([k]) => key === null || k === key).flatMap(([, list]) => list.map(view));
    },
    // What to drop: a queue entry's id, a session (all of its), or nothing (everything). -> how many went.
    cancel(what) {
      if (what === undefined) return [...queues.keys()].reduce((n, k) => n + drop(k, () => false, "cancelled"), 0);
      if (typeof what === "string" && /^q\d+$/.test(what)) return [...queues.keys()].reduce((n, k) => n + drop(k, q => q.id !== what, "cancelled"), 0);
      const key = toRef(what)?.key;
      return key ? drop(key, () => false, "cancelled") : 0;
    },
    // fn({ type: "delivered" | "dropped", id, key, text, at, reason }) for each queued message; -> takes it off.
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    off(fn) { listeners.delete(fn); },
    // One look at everything that waits, as the timer makes it.
    flush: flushAll,
    dispose() { if (timer) { stopTimer(timer); timer = null; } }
  };
}

module.exports = { createInput, keysOf, REASONS, KEYS, MAX_QUEUED, MAX_AGE_MS, RETRY_MS };
