// Waiting for free: what a phone's conversation leaves behind when it goes quiet (remote.js; docs/LIVE-MODE.md 8.8).
// No session at OpenAI, no microphone, only the sessions looked at (watcher.js) and the link to the phone; when one the
// user waits for answers, the phone is told and wakes up with a new conversation that goes on from the last.
//
// A chain is what such conversations have in common, from the first to the last: which sessions were given work by voice
// in them ("mine"), what the phone is woken for (scope: "mine" | "all"), what was said (for the next session), and the
// news not told yet. It takes the watcher's events all the time, in a conversation and between two of them, so nothing
// falls in the gap. A watch is a chain at rest: an id the phone knows it by, the numbered voice-watch events, an end.
//
// A watch gives its news to the conversation that is started from it and is kept aside (parked) until they are told: a
// start that fails puts it back, news and all, under the same id. All of it is in memory only.
//
// createWatches({ watcher(), answers(), notify(peer, data), changed(), log, now, setTimer, clearTimer, times }):
//   changed()   a watch began or ended (the watcher is needed or not); times: { coalesceMs, watchMs, givenMs }.
const crypto = require("node:crypto");
const { speakable } = require("./answers");
const { safeName } = require("./safe");
const { keyOf, toRef } = require("./watcher");

const COALESCE_MS = 2000;            // news within this long is one wake
const WATCH_MS = 8 * 60 * 60_000;
const WAKES_MAX = 12, WAKES_WINDOW_MS = 60 * 60_000;
const READ_MS = 6000;                // an answer that takes longer to read is told of without its words
const GIVEN_MS = 60_000;             // work given and never seen to begin counts as under way this long
const TERM_MS = 3 * 60_000;          // a session just started has this long to register with its terminal
const TEXT_MAX = 1400;

function createWatches(deps) {
  const now = deps.now || Date.now, setTimer = deps.setTimer || setTimeout, clearTimer = deps.clearTimer || clearTimeout;
  const { coalesceMs = COALESCE_MS, watchMs = WATCH_MS, givenMs = GIVEN_MS } = deps.times || {};
  const chains = new Set(), watches = new Map(); // peer -> its watch
  const wakes = new Map();                       // peer -> when it was woken lately
  let offs = null;

  const later = (fn, ms) => { const t = setTimer(fn, ms); t?.unref?.(); return t; };
  const snapshot = () => { try { return deps.watcher()?.snapshot?.() || []; } catch { return []; } };
  function listen() {
    const w = offs ? null : deps.watcher();
    if (!w) return;
    offs = [w.on(ev => { for (const c of [...chains]) onEvent(c, ev); }), w.onChange(list => { for (const c of [...chains]) onChange(c, list); })];
  }

  // ---------- what a session said ----------
  // -> { text } or { question, detail, options, expect }, or null: it could not be read (in time).
  async function read(ev) {
    let timer = null;
    try {
      const a = await Promise.race([deps.answers().last(ev.key), new Promise(resolve => { timer = later(() => resolve(null), READ_MS); })]);
      if (!a) return null;
      if (ev.type === "waiting") {
        return { question: a.question || ev.waitingFor || "", detail: a.ask?.kind === "question" ? "" : [a.ask?.tool, a.ask?.detail].filter(Boolean).join(": "),
          options: (a.options || []).map(o => ({ key: String(o.key ?? o.index ?? ""), label: String(o.label || "") })), expect: a.ask?.expect || null };
      }
      // The last thing it wrote is the outcome; one that is only a word ("Done.") needs what came before it.
      const last = String(a.final || ""), whole = String(a.markdown || "");
      return { text: speakable(last.length >= 60 ? last : whole.slice(-6000), { max: TEXT_MAX }) };
    } catch (e) { deps.log?.(`an answer could not be read (${e?.code || e?.name || "Error"})`); return null; }
    finally { clearTimer(timer); }
  }

  // ---------- a chain ----------
  function createChain() {
    const mine = new Map();    // key -> { given, open: work given and not finished, seen, working, lost }
    const terms = new Map();   // "<node>|<term>" -> when: started by voice, not known by its key yet
    const heard = new Map();   // key -> the time of the state a tool has read out already
    const prompts = new Map(); // key -> the question told (input.js expect)
    const chain = {
      mine, terms, heard, news: new Map(), scope: "mine", history: [], watch: null, engine: null,
      has: key => mine.has(key),
      // Given work that it has not been seen to finish.
      isOpen: key => { const m = mine.get(key); return Boolean(m && (m.working || (m.open && now() - m.given < givenMs))); },
      // Work given by voice to a session: { node, agent, id } or, one just started, { node, term }. working: false for
      // one that is only waited for.
      give(ref, { working = true } = {}) {
        const r = toRef(ref);
        if (r) {
          // As it is now: a session that works already gives no word of beginning.
          const x = snapshot().find(s => s.key === r.key);
          mine.set(r.key, { given: now(), open: working || chain.isOpen(r.key), seen: Boolean(x), working: x?.status === "busy", lost: false });
          heard.delete(r.key);
          if (chain.news.get(r.key)?.type === "waiting") chain.news.delete(r.key);
        } else if (ref?.term) terms.set(`${ref.node || ""}|${ref.term}`, now());
      },
      // A tool has read its answer, or its question, out to the backend: it is not told a second time.
      hear(key) {
        const s = snapshot().find(x => x.key === key);
        if (!s || s.status === "busy") return;
        heard.set(key, s.statusAt);
        chain.news.delete(key);
        chain.engine?.unannounce?.(key);
      },
      isHeard: key => heard.has(key) && heard.get(key) === snapshot().find(x => x.key === key)?.statusAt,
      // The question of that session as the user was told it, for an answer that is meant for no other.
      prompt: key => prompts.get(key) || null,
      forgetPrompt: key => prompts.delete(key),
      item: key => chain.news.get(key) || null,
      // direct: with its words, not only that it has news.
      told(items) {
        for (const { key, stamp, direct } of items) {
          const n = chain.news.get(key);
          if (!n || n.stamp !== stamp) continue;
          if (direct && n.answer?.expect) prompts.set(key, n.answer.expect);
          chain.news.delete(key);
        }
      },
      awaited: () => {
        const at = now();
        let n = 0;
        for (const key of mine.keys()) if (chain.isOpen(key)) n++;
        for (const [k, t] of terms) if (at - t < TERM_MS) n++; else terms.delete(k);
        return n;
      }
    };
    chains.add(chain);
    listen();
    return chain;
  }

  // Started by voice and now known by its key.
  function adopt(chain, x) {
    const k = `${x.node || ""}|${x.term}`;
    if (!x.term || !chain.terms.has(k)) return;
    chain.terms.delete(k);
    if (!chain.mine.has(x.key)) chain.mine.set(x.key, { given: now(), open: true, seen: false, working: false, lost: false });
  }
  function onEvent(chain, ev) {
    if (!ev?.key) return;
    adopt(chain, ev);
    const m = chain.mine.get(ev.key), w = chain.watch, resting = Boolean(w && !w.parked), had = chain.news.get(ev.key);
    if (ev.type === "finished" || ev.type === "waiting") {
      if (m) Object.assign(m, { seen: true, open: false, working: false });
      if (!m && chain.scope !== "all") return;
      if (chain.isHeard(ev.key)) return;
      const item = { key: ev.key, type: ev.type, title: safeName(ev.title || ev.project || ev.agent, 80), project: safeName(ev.project, 80), stamp: `${ev.type}:${ev.at}`, seq: 0, answer: null, loading: null };
      item.loading = read(ev).then(a => { item.answer = a; item.loading = null; });
      chain.news.set(ev.key, item);
      if (resting) { if (overdue(w)) return; w.timer ||= later(() => { w.timer = null; flush(w); }, coalesceMs); }
    } else if (ev.type === "started") {
      chain.heard.delete(ev.key);
      if (m) Object.assign(m, { seen: true, open: false, working: true });
      // It goes on: a question is no more; an answer the phone was told of already is kept for it.
      if (had && (had.type === "waiting" || !resting || !had.seq)) chain.news.delete(ev.key);
    } else if (ev.type === "gone") {
      chain.mine.delete(ev.key);
      if (had?.type === "waiting") chain.news.delete(ev.key);
    }
  }
  // After every look that changed something. A computer that was away for a while tells no events of what happened
  // meanwhile (watcher.js): a session of ours that worked before and does not now has its news here.
  function onChange(chain, list) {
    const by = new Map(list.map(x => [x.key, x]));
    if (chain.terms.size) for (const x of list) adopt(chain, x);
    for (const [key, m] of [...chain.mine]) {
      const x = by.get(key);
      if (!x) { if (m.seen) m.lost = true; continue; }
      if (m.lost && (m.working || m.open) && x.status !== "busy") {
        m.lost = false;
        const ev = { type: x.status === "waiting" ? "waiting" : "finished", ...x, at: now() };
        onEvent(chain, ev);
        chain.engine?.notify?.(ev);
      }
      Object.assign(m, { seen: true, lost: false, working: x.status === "busy" });
      if (m.working) { m.open = false; chain.heard.delete(key); }
    }
    if (chain.watch && !chain.watch.parked) count(chain.watch);
  }

  // ---------- a watch ----------
  const say = (w, event) => deps.notify(w.peer, { watch: w.id, seq: ++w.seq, ...event });
  const pub = i => ({ kind: i.type, title: i.title });
  function count(w) {
    const awaited = w.chain.awaited();
    if (awaited === w.awaited) return;
    w.awaited = awaited;
    say(w, { type: "changed", awaited });
  }
  // The news the phone was not told of yet get the number of the event that tells them. -> whether there were any.
  function number(w, seq) {
    const fresh = [...w.chain.news.values()].filter(i => !i.seq);
    for (const i of fresh) i.seq = seq;
    return fresh;
  }
  // Whether the phone may start a conversation for them: one wake for all that waits to be told, WAKES_MAX in an hour.
  function mayWake(w) {
    if (w.wake) return true;
    const at = now(), times = (wakes.get(w.peer) || []).filter(t => at - t < WAKES_WINDOW_MS);
    if (times.length < WAKES_MAX) { times.push(at); w.wake = true; }
    wakes.set(w.peer, times);
    return w.wake;
  }
  function flush(w, { wake = true } = {}) {
    clearTimer(w.timer); w.timer = null;
    const fresh = number(w, w.seq + 1);
    if (fresh.length) say(w, { type: "news", items: fresh.map(pub), wake: wake && mayWake(w) });
  }
  function drop(w) {
    clearTimer(w.timer); clearTimer(w.ending);
    w.timer = w.ending = null;
    w.over = true;
    if (watches.get(w.peer) === w) watches.delete(w.peer);
    if (w.chain.watch === w) w.chain.watch = null;
  }
  // Over: the phone is told why when it did not end it itself.
  function end(w, reason = "") {
    if (w.over) return;
    if (!w.parked) chains.delete(w.chain);
    drop(w);
    if (reason) { deps.log?.(`the watch is over (${reason})`); say(w, { type: "over", reason }); }
    deps.changed();
  }
  const overdue = w => { if (now() < w.until || w.parked) return false; end(w, "expired"); return true; };
  const of = (peer, id) => { const w = watches.get(peer); return w && w.id === id && !overdue(w) ? w : null; };

  return {
    chain: createChain,
    // A conversation is over and nothing of it is waited for any more.
    release(chain) { if (!chain.watch) chains.delete(chain); },
    // A conversation went quiet: its chain rests. last: { id, kept, seq } of that conversation, for a phone that missed its end.
    open(peer, chain, last) {
      const old = watches.get(peer);
      if (old) drop(old);
      const w = { id: crypto.randomUUID(), peer, chain, last, seq: 0, awaited: chain.awaited(), until: now() + watchMs, wake: false, parked: false, over: false, timer: null, ending: null };
      w.ending = later(() => { w.ending = null; overdue(w); }, watchMs);
      chain.watch = w;
      chain.engine = null;
      watches.set(peer, w);
      // What the conversation tried to say and could not is told by the phone itself.
      for (const i of chain.news.values()) i.seq = 0;
      if (chain.news.size) setImmediate(() => { if (!w.over && !w.parked) flush(w, { wake: false }); });
      return w;
    },
    public: w => ({ id: w.id, awaited: w.awaited, scope: w.chain.scope }),
    of,
    // A conversation takes it up: what comes from here on is the conversation's to tell.
    park(w) {
      clearTimer(w.timer); w.timer = null;
      const woken = w.wake || w.chain.news.size > 0;
      Object.assign(w, { parked: true, wake: false });
      return { woken, news: [...w.chain.news.values()] };
    },
    // The conversation came to nothing. heard: the phone had it for a while and knows only that it ended, so all of
    // the news is told again - never as a wake, which would go round in circles.
    restore(w, { heard = false } = {}) {
      if (w.over) return void chains.delete(w.chain);
      w.parked = false;
      w.chain.engine = null;
      if (overdue(w)) return;
      if (heard) for (const i of w.chain.news.values()) i.seq = 0;
      setImmediate(() => { if (!w.over && !w.parked) { flush(w, { wake: false }); count(w); } });
    },
    // Its news are told (or it is ended while a conversation goes on from it): the id is good for nothing more.
    retire: w => { if (!w.over) drop(w); },
    drop(peer) { const w = watches.get(peer); if (w) end(w); },
    end(peer, reason) { const w = watches.get(peer); if (w) end(w, reason); },
    peers: () => [...watches.keys()],
    any: () => watches.size > 0,
    // The conversation this phone's watch came from, for a voice.resume that came after its end.
    lastOf(peer, conversation) { const w = watches.get(peer); return w && !w.parked && !overdue(w) && w.last?.id === conversation ? w : null; },
    // For the harness: what is being waited for, and an hour that is used up.
    list: () => [...watches.values()].map(w => ({ id: w.id, awaited: w.chain.awaited(), scope: w.chain.scope, news: w.chain.news.size, parked: w.parked })),
    limit: peer => { wakes.set(peer, Array(WAKES_MAX).fill(now())); },

    // ---------- voice.watch, voice.watched, voice.unwatch ----------
    status(peer, id) {
      const w = of(peer, id);
      if (!w) return { active: false, awaited: 0, scope: "mine", seq: 0, news: [], wake: false };
      if (!w.parked && w.timer) { // told with this answer instead of an event of its own
        clearTimer(w.timer); w.timer = null;
        if (number(w, w.seq + 1).length) { w.seq++; mayWake(w); }
      }
      w.awaited = w.chain.awaited();
      const news = [...w.chain.news.values()].filter(i => i.seq);
      return { active: true, awaited: w.awaited, scope: w.chain.scope, seq: w.seq, news: news.map(pub), wake: w.wake && news.length > 0 };
    },
    // -> false: a number this watch never gave.
    watched(peer, id, seq) {
      const w = of(peer, id);
      if (!w || w.parked) return true;
      if (seq > w.seq) return false;
      for (const [key, i] of [...w.chain.news]) if (i.seq && i.seq <= seq) { w.chain.news.delete(key); try { deps.watcher()?.markHeard?.(key); } catch {} }
      if (![...w.chain.news.values()].some(i => i.seq)) w.wake = false;
      return true;
    },
    unwatch(peer, id) { const w = of(peer, id); if (w) end(w); },
    dispose(reason) {
      for (const w of [...watches.values()]) end(w, reason);
      chains.clear();
      for (const off of offs || []) { try { off?.(); } catch {} }
      offs = null;
    }
  };
}

// How many sessions finished after `since` (0: not known, none is counted) or wait for the user, for the sentence at
// the start of a conversation. lists: [[node, live sessions]]; dataOf(node) -> { sessions }. A session nobody has asked
// anything yet has finished nothing.
function countNews(lists, dataOf, since) {
  const { liveStatus } = require("../shared/live-status");
  let finished = 0, waiting = 0;
  for (const [node, list] of lists) {
    const known = new Map((dataOf(node)?.sessions || []).map(s => [keyOf(node, s.agent, s.id), s]));
    for (const l of Array.isArray(list) ? list : []) {
      if (!l || l.unlinked || !l.id) continue;
      const s = liveStatus(l);
      if (s === "waiting") waiting++;
      else if (s === "idle" && since > 0 && Number(l.statusAt) > since && known.get(keyOf(node, l.agent, l.id))?.prompt) finished++;
    }
  }
  return { finished, waiting };
}

module.exports = { createWatches, countNews, COALESCE_MS, WATCH_MS, WAKES_MAX, WAKES_WINDOW_MS };
