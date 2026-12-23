// The audio page of a conversation with a phone: the interface of page.js (offer, answer, mute, duck, stop, destroy,
// onLevels, onState, isOpen), with the microphone, the peer connection and the sound in the phone's app instead of a
// hidden window here (remote.js carries what is said between the two; docs/LIVE-MODE.md 8.7).
//
// The phone's first offer comes along with its request to start, so the first offer() has it at once. A later one (the
// engine makes a new session for a lost one) asks the phone for a fresh connection - send({ type: "offer-wanted",
// request, muted }) - and waits for take(request, sdp). The answer to an offer goes back as the result of the request
// that brought it: first() for the first, what take() returned for the others.
//
// createRemotePage({ sdp, muted, send, deliverable, answered, setTimer, clearTimer, offerWaitMs }):
//   send(event)      to the phone (remote.js orders and keeps it);
//   deliverable()    -> whether an answer handed back now reaches the phone. One that does not is an error of
//                    answer(), and the engine then ends the session it had just made (engine.js connect());
//   answered(n)      an answer was handed back: n is the request it belongs to (0: the first).
const OFFER_WAIT_MS = 30_000; // the phone opens a new connection and gathers its candidates

function createRemotePage({ sdp, muted = false, send, deliverable = () => true, answered = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, offerWaitMs = OFFER_WAIT_MS }) {
  let request = 0, open = true, gone = false;
  let track = Boolean(muted);  // the phone's microphone, as it last said: true muted, null not known
  let live = false;            // an answer was given and the page was not stopped since: what the phone says counts
  let asked = null;            // the offer the phone was asked for: { request, timer, resolve, reject }
  const states = new Set();
  const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; }); d.promise.catch(() => {}); return d; };
  // The answers owed to the phone: the request it belongs to, the offer it answers and the promise of it. Only the
  // latest: an older offer is of a connection that is no more.
  let owed = { request: 0, sdp, ...deferred() };
  const closed = () => Object.assign(new Error("the phone's connection was closed"), { name: "Stopped" });
  const tell = state => { for (const fn of [...states]) { try { fn(state); } catch {} } };

  function giveUp(error) {
    if (!asked) return;
    const a = asked;
    asked = null;
    clearTimer(a.timer);
    a.reject(error);
  }

  return {
    async offer({ muted: silent = false } = {}) {
      if (gone) throw closed();
      if (request === 0) { request = 1; return sdp; }
      giveUp(closed());
      owed.reject(closed());
      open = true;
      track = null;
      const mine = { request: request++, resolve: null, reject: null, timer: null };
      const wait = new Promise((resolve, reject) => { mine.resolve = resolve; mine.reject = reject; });
      asked = mine;
      mine.timer = setTimer(() => { if (asked === mine) giveUp(new Error("The phone did not open a new connection in time.")); }, offerWaitMs);
      send({ type: "offer-wanted", request: mine.request, muted: Boolean(silent) });
      return wait;
    },
    async answer(text) {
      if (gone || !open) throw closed();
      if (!deliverable()) {
        const e = new Error("The phone was not there to take the answer.");
        owed.reject(e);
        throw e;
      }
      live = true;
      owed.resolve(String(text || ""));
      answered(owed.request);
    },
    async mute(on) {
      if (gone || !open || track === Boolean(on)) return false;
      track = Boolean(on);
      send({ type: "mute", on: track });
      return true;
    },
    async duck(on) {
      if (gone || !open) return false;
      send({ type: "duck", on: Boolean(on) });
      return true;
    },
    // The connection goes; the conversation may ask for another.
    async stop() {
      if (gone || !open) return true;
      open = false; live = false;
      giveUp(closed());
      send({ type: "close" });
      return true;
    },
    destroy() {
      gone = true; open = false; live = false;
      giveUp(closed());
      owed.reject(closed());
      states.clear();
    },
    // The phone measures its own sound: there are no levels here.
    onLevels: () => () => {},
    onState(fn) { states.add(fn); return () => states.delete(fn); },
    isOpen: () => open && !gone,

    // ---------- for remote.js ----------
    // The answer to the offer that came with the start.
    first: owed.promise,
    // The offer the phone was asked for -> the promise of its answer. The same offer again (the phone's link dropped
    // before it had the answer) gets the same answer; any other request is null.
    take(wanted, text) {
      if (gone) return null;
      if (asked && asked.request === wanted) {
        const a = asked;
        asked = null;
        clearTimer(a.timer);
        owed = { request: wanted, sdp: text, ...deferred() };
        a.resolve(text);
        return owed.promise;
      }
      return open && wanted > 0 && owed.request === wanted && owed.sdp === text ? owed.promise : null;
    },
    // The request still waiting for the phone's offer (0: none).
    wanted: () => asked?.request || 0,
    // What the phone says of its connection. Between a stop() and the next answer it can only be about the one that
    // is gone.
    said({ request: about, ice, connection, muted: silent, error }) {
      if (typeof silent === "boolean") track = silent;
      if (!live && !error) return false;
      if (about !== undefined && about !== owed.request) return false;
      tell({ ice, connection, ...(typeof silent === "boolean" ? { muted: silent } : {}), ...(error ? { error } : {}) });
      return true;
    },
    // The phone muted itself and said so (voice.mute): it is not told back what it just did.
    muted(on) { track = Boolean(on); tell({ ice: "", muted: track }); }
  };
}

module.exports = { createRemotePage, OFFER_WAIT_MS };
