// What the sessions do, as news for Live Mode: one poller over the live sessions of this computer
// (host.liveSessions()) and of the paired ones (the "live" list each pushes, kept per node by main.js), which keeps
// what each session did at the last look and tells the changes:
//   started   a session appeared (what: "session") or a turn began (what: "turn");
//   finished  a turn ended - the answer is there (quick: true when the turn began and ended between two looks, told
//             by a newer statusAt on a session seen idle both times);
//   waiting   the session is blocked on the user (a permission, a question), with waitingFor;
//   gone      the session is no longer running.
// An event: { type, key: "<node>|<agent>:<id>", node: "" | node id, agent, id, term, project, title, waitingFor?,
// at, what?, quick? }.
//
// The rules are the notifier's (../notify.js) without its "only after real work": a session works while liveStatus
// says so (../shared/live-status.js: also while a subagent of an idle session does), blocked on the user is told at
// once. What is different here:
//   - the sessions found at the first look of a computer are where things stand, not news: no events for them;
//   - a turn's end is told only once the session is still idle `debounce` ms later - one that goes on by itself
//     (a hook, a queued message) is not an answer;
//   - a session missing from one look is not gone yet (a list read in the middle of a change): `goneAfter` looks;
//   - a paired computer that is offline or has sent no list is not looked at: its sessions leave the list without a
//     word and are where things stand again once it is back.
// `unheard` marks a session whose answer or question the user has not been told yet: set by finished and waiting,
// cleared by markHeard(key), when the session works again and when it goes.
//
// A session Live Mode itself starts is known by its terminal first: track(term, meta) resolves to the session once
// a live session reports that terminal (host/tab-links.js, codex-live.js and opencode-link.js link them; a peer's
// list carries `term` too). Nothing here needs Electron.
const path = require("node:path");
const { liveStatus } = require("../shared/live-status");

const INTERVAL_MS = 1500;
const DEBOUNCE_MS = 1200;
const GONE_AFTER = 2;
const TRACK_TIMEOUT_MS = 90000;

const keyOf = (node, agent, id) => `${node || ""}|${agent}:${id}`;
// "<node>|<agent>:<id>" -> { node, agent, id }, or null. A session id may hold ":" itself; an agent's name does not.
function parseKey(key) {
  if (typeof key !== "string") return null;
  const bar = key.indexOf("|"), colon = key.indexOf(":", bar + 1);
  if (bar < 0 || colon < 0) return null;
  const agent = key.slice(bar + 1, colon), id = key.slice(colon + 1);
  return agent && id ? { node: key.slice(0, bar), agent, id } : null;
}
// A session as the tools name it: its key, or { node?, agent, id } (anything more - term, title - is kept).
// -> { key, node, agent, id, ... } or null.
function toRef(ref) {
  const r = typeof ref === "string" ? parseKey(ref) : ref && typeof ref === "object" ? (ref.agent && ref.id ? ref : parseKey(ref.key)) : null;
  if (!r || typeof r.agent !== "string" || typeof r.id !== "string" || !r.agent || !r.id) return null;
  const node = typeof r.node === "string" ? r.node : "";
  return { ...(typeof ref === "object" ? ref : {}), node, agent: r.agent, id: r.id, key: keyOf(node, r.agent, r.id) };
}

const norm = p => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
// setTimer(fn, ms) -> what stops it: a function, or a handle of setTimeout's.
function defaultTimer(fn, ms) {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
}
const stopTimer = h => (typeof h === "function" ? h() : clearTimeout(h));
const RANK = { waiting: 0, busy: 1, idle: 2 };

// liveSessions(): this computer's live sessions, each with `term` (host.liveSessions);
// remoteLive(): the paired computers' lists - a Map (node id -> list), [[node, list]] or [{ node, live }]; only the
//   computers that are online (a list that is not an array is taken as none);
// sessionsData(node): { sessions, registry } of this computer ("") or that one, for titles and project names;
// now(), setTimer(fn, ms): the clock and the timer (tests bring their own); interval: ms between looks.
function createWatcher({ liveSessions, remoteLive = () => null, sessionsData = () => null, now = Date.now, setTimer = defaultTimer,
  interval = INTERVAL_MS, debounce = DEBOUNCE_MS, goneAfter = GONE_AFTER } = {}) {
  const prev = new Map();      // key -> what the session was at the last look (below)
  const baselined = new Set(); // the computers looked at before
  const tracks = new Map();    // "<node>|<term>" -> { node, term, meta, until, resolve }
  const listeners = new Set(), changeListeners = new Set();
  let timer = null, running = false, polling = null, lastSig = "", stops = 0;

  function describe(node, l) {
    let data = null;
    try { data = sessionsData(node); } catch {}
    const s = data?.sessions?.find?.(x => x.agent === l.agent && x.id === l.id);
    const cwd = s?.cwd || l.cwd || "";
    const dir = norm(cwd);
    let project = null;
    for (const p of data?.registry?.projects || []) {
      // A paired computer's own list holds its own projects; this computer's holds the others' too (node).
      if (p?.node && node === "") continue;
      const at = norm(p?.path);
      if (at && (dir === at || dir.startsWith(`${at}/`)) && (!project || at.length > norm(project.path).length)) project = p;
    }
    return { title: String(s?.title || l.name || l.id.slice(0, 8)), project: String(project?.name || path.basename(cwd.replace(/\\/g, "/")) || ""), cwd };
  }
  const statusOf = l => { const s = liveStatus(l); return s === "busy" || s === "waiting" || s === "idle" ? s : "starting"; };
  const eventOf = (type, p, at, more) => ({
    type, key: p.key, node: p.node, agent: p.agent, id: p.id, term: p.term, project: p.project, title: p.title,
    ...(p.status === "waiting" && p.waitingFor ? { waitingFor: p.waitingFor } : {}), at, ...more
  });

  // One computer's list against what was known of it. -> the events, in the order they happened.
  function step(node, list, at) {
    const first = !baselined.has(node), seen = new Set(), events = [];
    baselined.add(node);
    for (const l of list) {
      // A stand-in for an agent terminal with no session yet (host/index.js liveAgents) goes by its terminal's id:
      // it is not a session to tell of.
      if (!l || typeof l.agent !== "string" || typeof l.id !== "string" || !l.agent || !l.id || l.unlinked) continue;
      const key = keyOf(node, l.agent, l.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const status = statusOf(l), statusAt = Number(l.statusAt) || 0, waitingFor = String(l.waitingFor || ""), shell = Boolean(l.hasBackgroundShell);
      let p = prev.get(key);
      if (!p) {
        p = { key, node, agent: l.agent, id: l.id, term: l.term || "", ...describe(node, l), status, statusAt, waitingFor, shell, since: at, settle: null, unheard: false, missed: 0 };
        prev.set(key, p);
        // Known already here: nothing to tell - unless Live Mode started it and is waiting for it.
        if (!first || (p.term && tracks.has(`${node}|${p.term}`))) {
          events.push(eventOf("started", p, at, { what: "session" }));
          if (status === "waiting") { p.unheard = true; events.push(eventOf("waiting", p, at)); }
        }
        continue;
      }
      Object.assign(p, describe(node, l), { term: l.term || "", missed: 0 });
      const was = p.status;
      if (status === "busy") {
        // Working again before its end was told (below): the same turn going on, not a new one.
        if (was !== "busy") {
          p.since = at;
          Object.assign(p, { status, waitingFor });
          if (!p.settle) events.push(eventOf("started", p, at, { what: "turn" }));
        }
        p.settle = null;
        p.unheard = false;
      } else if (status === "waiting") {
        // Another question than the one known (a newer status, another text) is news as well.
        if (was !== "waiting" || statusAt !== p.statusAt || waitingFor !== p.waitingFor) {
          Object.assign(p, { status, waitingFor, settle: null, unheard: true });
          events.push(eventOf("waiting", p, at));
        }
      } else if (status === "idle") {
        if (was === "busy") p.settle = { at, quick: false };
        // Idle then and idle now, with a newer status: a turn began and ended in between. A background shell that
        // started or ended rewrites the status too, and is no turn.
        else if (was !== "starting" && !p.settle && statusAt > p.statusAt && p.statusAt > 0 && shell === p.shell) p.settle = { at, quick: true };
        if (p.settle && at - p.settle.at >= debounce) {
          const quick = p.settle.quick;
          Object.assign(p, { status, settle: null, unheard: true });
          events.push(eventOf("finished", p, at, quick ? { quick: true } : {}));
        }
      } else p.settle = null;
      Object.assign(p, { status, statusAt, waitingFor, shell });
    }
    for (const p of [...prev.values()]) {
      if (p.node !== node || seen.has(p.key) || ++p.missed < goneAfter) continue;
      prev.delete(p.key);
      events.push(eventOf("gone", { ...p, status: "gone" }, at));
    }
    return events;
  }

  function remoteLists() {
    let r = null;
    try { r = remoteLive(); } catch {}
    const pairs = r instanceof Map ? [...r] : Array.isArray(r) ? r.map(x => (Array.isArray(x) ? x : [x?.node, x?.live])) : [];
    return pairs.filter(([node, list]) => typeof node === "string" && node && Array.isArray(list));
  }
  function settleTracks(at) {
    for (const [k, tr] of [...tracks]) {
      const p = [...prev.values()].find(x => x.node === tr.node && x.term === tr.term);
      if (!p && at < tr.until) continue;
      tracks.delete(k);
      tr.resolve(p ? { key: p.key, node: p.node, agent: p.agent, id: p.id, term: p.term, project: p.project, title: p.title } : null);
    }
  }
  function tell(set, value) {
    for (const fn of [...set]) {
      try { fn(value); } catch (e) { console.error("A Live Mode watcher listener failed:", e.message); }
    }
  }
  async function look() {
    const at = now(), events = [], began = stops;
    let local = null;
    try { local = await liveSessions(); } catch {}
    if (began !== stops) return events; // stopped meanwhile: this look is nobody's
    // A read that failed is no look at all: what was known stands.
    if (Array.isArray(local)) events.push(...step("", local, at));
    const remotes = new Map(remoteLists());
    for (const node of [...baselined]) {
      if (node === "" || remotes.has(node)) continue;
      baselined.delete(node);
      for (const p of [...prev.values()]) if (p.node === node) prev.delete(p.key);
    }
    for (const [node, list] of remotes) events.push(...step(node, list, at));
    settleTracks(at);
    for (const e of events) tell(listeners, e);
    changed();
    return events;
  }
  // One look, as the timer makes it; never two at once. -> the events it told.
  function poll() {
    polling ||= look().finally(() => { polling = null; });
    return polling;
  }

  function snapshot() {
    return [...prev.values()]
      .map(p => ({ key: p.key, node: p.node, agent: p.agent, id: p.id, term: p.term, project: p.project, title: p.title,
        // No state reported yet (just started): nothing works there.
        status: p.status === "starting" ? "idle" : p.status, waitingFor: p.status === "waiting" ? p.waitingFor : "", unheard: p.unheard, statusAt: p.statusAt }))
      .sort((a, b) => RANK[a.status] - RANK[b.status] || a.title.localeCompare(b.title) || a.key.localeCompare(b.key));
  }
  // Told only when what the strip shows differs: the time of a status write is left out of the comparison, or every
  // write of a busy session would refill every card (and a diff card re-read git) though nothing shown changed.
  function changed() {
    const sig = JSON.stringify(snapshot().map(({ statusAt, ...rest }) => rest));
    if (sig !== lastSig) { lastSig = sig; tell(changeListeners, snapshot()); }
  }

  // term: the terminal's id (launch.openTerminal's answer, or the tab a peer's terminals.open answered with);
  // meta: { node = "", timeout = 90 s }. -> a promise of { key, node, agent, id, term, project, title }, or of null
  // when no session reported that terminal in time; promise.cancel() gives up at once (null).
  function track(term, meta = {}) {
    const node = typeof meta.node === "string" ? meta.node : "", k = `${node}|${term}`;
    const had = tracks.get(k);
    if (had) return had.promise;
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    const tr = { node, term: String(term || ""), meta, until: now() + (Number(meta.timeout) > 0 ? Number(meta.timeout) : TRACK_TIMEOUT_MS), resolve, promise };
    promise.cancel = () => { if (tracks.get(k) === tr) { tracks.delete(k); resolve(null); } };
    if (!tr.term) { resolve(null); return promise; }
    tracks.set(k, tr);
    settleTracks(now()); // known already (a resumed session's terminal)
    return promise;
  }

  function tick() {
    timer = null;
    if (!running) return;
    poll().catch(() => {}).finally(() => { if (running && !timer) timer = setTimer(tick, interval); });
  }
  return {
    // fn(event); -> a function that takes it off again.
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    off(fn) { listeners.delete(fn); },
    // fn(snapshot) whenever the list for the strip differs from the last one told.
    onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
    snapshot,
    // One session of the snapshot, or null.
    get(ref) { const r = toRef(ref); return (r && snapshot().find(x => x.key === r.key)) || null; },
    // -> whether it was unheard.
    markHeard(ref) {
      const p = prev.get(toRef(ref)?.key);
      if (!p?.unheard) return false;
      p.unheard = false;
      changed();
      return true;
    },
    track, poll,
    start() { if (!running) { running = true; tick(); } },
    // What was known goes with the looking: the next start() finds where things stand anew (no news of what
    // happened while nobody listened), and the list for the strip is empty meanwhile.
    stop() {
      running = false;
      if (timer) { stopTimer(timer); timer = null; }
      for (const tr of [...tracks.values()]) tr.promise.cancel();
      stops++;
      prev.clear(); baselined.clear();
      changed();
    },
    isRunning: () => running
  };
}

module.exports = { createWatcher, keyOf, parseKey, toRef, INTERVAL_MS, DEBOUNCE_MS, GONE_AFTER, TRACK_TIMEOUT_MS };
