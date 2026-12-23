// Live Mode's way into the manager window's page: what only the page can do - the sidebar's tab, the Usage view, the
// panel on the right, the search, the folded groups, a terminal's text as xterm drew it, Live Mode's own compact form -
// asked for by name and answered. Main sends { id, command, args } on "livemode:command"; the page looks the name up
// in a fixed table of its own (live-mode-view.js COMMANDS - a name that is not there is refused, nothing is ever
// evaluated) and answers on "livemode:answer" with { id, page, ok, result | error }. The page says when it is there
// and when it goes ("livemode:page": { page, state: "ready" | "gone" }), each load under a name of its own, so an
// answer of a page that is no more is not taken and what was asked of it fails at once instead of waiting.
//
// Nothing here knows Electron: `handle` and `send` are the pair live-mode/index.js is given (main.js handle(): only
// the app's own windows; sendToManager: nothing when the window is closed), and a test hands in fakes.
const CHANNELS = ["livemode:answer", "livemode:page"];
const COMMAND = "livemode:command";
const TIMEOUT_MS = 5000, MAX_TIMEOUT_MS = 60_000, MAX_PENDING = 64;
const NAME = /^[a-z][a-z0-9.-]{1,47}$/;

// An error a tool passes on as it is: `code` says which (unavailable, timeout, reloaded, refused, busy).
function fail(code, message) {
  const e = new Error(message);
  e.name = "UiBridgeError";
  e.bridge = code;
  return e;
}
const UNAVAILABLE = "AgentDeck's window is closed or still loading, so its interface cannot be reached. show_window opens it; then try again.";

// opts: handle(channel, fn), send(channel, payload), isOpen() (optional: whether the window exists at all),
// setTimer/clearTimer, log(line).
function createUiBridge(opts = {}) {
  const setTimer = opts.setTimer || setTimeout, clearTimer = opts.clearTimer || clearTimeout;
  const log = line => { try { opts.log?.(String(line)); } catch {} };
  const pending = new Map(); // id -> { resolve, reject, timer, page, command }
  let seq = 0, page = "", ready = false, disposed = false;

  function settle(id, error, result) {
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id);
    clearTimer(p.timer);
    if (error) p.reject(error); else p.resolve(result);
    return true;
  }
  const failAll = (code, message) => { for (const id of [...pending.keys()]) settle(id, fail(code, message)); };

  const available = () => {
    if (disposed || !ready) return false;
    try { return opts.isOpen ? opts.isOpen() !== false : true; } catch { return false; }
  };

  // -> the page's answer (whatever JSON carries); rejects with a plain message when the page is not there, does not
  // know the command, refuses it, or does not answer in `timeout` ms.
  function call(command, args = {}, { timeout = TIMEOUT_MS } = {}) {
    if (typeof command !== "string" || !NAME.test(command)) return Promise.reject(fail("refused", "That is not a command of the window."));
    if (!available()) return Promise.reject(fail("unavailable", UNAVAILABLE));
    if (pending.size >= MAX_PENDING) return Promise.reject(fail("busy", "The window has too much to do right now. Try again in a moment."));
    const id = `b${++seq}`, ms = Math.min(MAX_TIMEOUT_MS, Math.max(50, Number(timeout) || TIMEOUT_MS));
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => {
        log(`ui-bridge: ${command} was not answered in ${ms} ms`);
        settle(id, fail("timeout", "AgentDeck's window did not answer in time."));
      }, ms);
      pending.set(id, { resolve, reject, timer, page, command });
      try { opts.send(COMMAND, { id, command, args: args && typeof args === "object" ? args : {} }); }
      catch { settle(id, fail("unavailable", UNAVAILABLE)); }
    });
  }

  // The page's answer to one command. Taken only from the page the command went to, and once.
  function onAnswer(msg) {
    if (!msg || typeof msg !== "object" || typeof msg.id !== "string") return false;
    const p = pending.get(msg.id);
    if (!p || (p.page && msg.page !== p.page)) return false;
    if (msg.ok === true) return settle(msg.id, null, msg.result === undefined ? null : msg.result);
    const words = typeof msg.error === "string" && msg.error.trim() ? msg.error.split("\n")[0].trim().slice(0, 400) : "The window could not do that.";
    return settle(msg.id, fail(msg.code === "unknown" ? "refused" : "failed", words));
  }
  // A page came (a new name: the one before it is gone, and what was asked of it with it) or goes.
  function onPage(msg) {
    const name = typeof msg?.page === "string" ? msg.page.slice(0, 64) : "";
    if (!name) return false;
    if (msg.state === "ready") {
      if (name !== page) failAll("reloaded", "AgentDeck's window was reloading. Try again.");
      page = name;
      ready = true;
      return true;
    }
    if (msg.state === "gone" && name === page) {
      ready = false;
      failAll("reloaded", "AgentDeck's window was closed or reloaded. Try again once it is back.");
    }
    return true;
  }

  opts.handle?.(CHANNELS[0], onAnswer);
  opts.handle?.(CHANNELS[1], onPage);

  return {
    call, available,
    // For tests, and for whoever holds the page by other means.
    onAnswer, onPage,
    pending: () => pending.size,
    dispose() { disposed = true; ready = false; failAll("unavailable", UNAVAILABLE); }
  };
}

module.exports = { createUiBridge, CHANNELS, COMMAND, TIMEOUT_MS, UNAVAILABLE };
