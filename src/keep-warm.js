// A Claude Code session's prompt cache kept warm while the user is away from its AgentDeck tab ("Keep the cache warm"
// in the pane's header): shortly before the cache would expire, a short message is typed into the session and sent.
// There is no other way to do it from outside: only a request of the session itself reads its cached context again,
// and so each one is a real turn - it reads the whole context from the cache, counts towards the limits and stays in
// the conversation.
//
// When the cache expires is what the session's own status line reports (host/session-context.js statusLine:
// `cache.expiresAt`), never a guess: a session that reports none is left alone, and so is one whose cache is already
// cold (a message then would write the whole context anew, the opposite of what this is for) - until the user's next
// turn warms it. The line must be the agent's and free: idle, nothing typed since the last turn ended, nothing of the
// user's left on it unsent (terminals.hasDraft), no autopilot run under way and nobody else of AgentDeck's typing
// there (host/send-text.js typingInto). What the session is doing is asked anew right before the message is typed.
const { liveStatus } = require("./shared/live-status");
const { HostError } = require("./host/errors");
const { typingInto } = require("./host/send-text");

const POLL_MS = 5000;
// The message goes this long before the cache would expire, and not at all once less than MIN_LEFT_MS is left.
const LEAD_MS = 90 * 1000;
const MIN_LEFT_MS = 15 * 1000;
const ENTER_DELAY_MS = 500;
// A message after which the cache's expiry has not moved within this time did not do its work: no more are sent.
const PING_TIMEOUT_MS = 3 * 60 * 1000;
// Switched off by itself this long after the user last typed into the tab (or switched it on): a tab forgotten
// overnight does not go on spending. The texts of the button name the hours ("term.keepWarm.off").
const MAX_QUIET_MS = 4 * 60 * 60 * 1000;

// terminals: terminals.js; liveSessions(): live.js; getContext(key) -> { cache: { warm, expiresAt } | null } from the
// usage scan; isBusy(tabId): autopilot.js types into the tab; onChange(): the set of kept tabs changed; t: i18n.
function createKeepWarm({ terminals, liveSessions, getContext, isBusy = () => false, onChange = () => {}, t, enterDelayMs = ENTER_DELAY_MS }) {
  // tab id -> { onAt, sessionId, warmUntil, ping: null | { sentAt, warmUntil, enterTimer } }
  const kept = new Map();
  let timer = null, polling = false;

  function endPing(tabId, k) {
    if (!k.ping) return;
    if (k.ping.enterTimer) {
      clearTimeout(k.ping.enterTimer);
      typingInto.delete(tabId);
    }
    k.ping = null;
    terminals.setNote(tabId, "");
  }
  function drop(tabId) {
    const k = kept.get(tabId);
    if (!k) return;
    endPing(tabId, k);
    kept.delete(tabId);
    onChange();
  }
  // The message goes in first and Enter a moment later. Anything typed in between makes the line the user's: it is
  // not sent. The tab is taken meanwhile (typingInto), so nothing else of AgentDeck's types in between.
  function sendPing(tabId, k) {
    const ping = { sentAt: Date.now(), warmUntil: k.warmUntil, enterTimer: null };
    k.ping = ping;
    typingInto.add(tabId);
    terminals.setNote(tabId, t("keepWarm.note"));
    terminals.type(tabId, t("keepWarm.prompt"));
    ping.enterTimer = setTimeout(() => {
      ping.enterTimer = null;
      typingInto.delete(tabId);
      if (kept.get(tabId) === k && k.ping === ping && terminals.getLastInputAt(tabId) <= ping.sentAt) {
        terminals.type(tabId, "\r");
      }
    }, enterDelayMs);
  }
  // Only "idle": text typed while it waits on the user would answer its question. And never onto a line that may
  // hold something of the user's (typed since the turn ended, or typed while the agent worked and left unsent), or
  // that someone else of AgentDeck's types onto.
  function isLineFree(tab, l) {
    return Boolean(l) && liveStatus(l) === "idle" && terminals.getLastInputAt(tab.id) < l.statusAt && !terminals.hasDraft(tab.id)
      && !isBusy(tab.id) && !typingInto.has(tab.id);
  }
  // -> whether a message is due and the line looked free: poll() then looks again, anew, and types.
  function updateTab(tab, l, k) {
    const now = Date.now();
    // Another session in the tab (/clear): what the earlier one reported says nothing of this one.
    if (k.sessionId !== tab.sessionId) {
      k.sessionId = tab.sessionId;
      k.warmUntil = 0;
    }
    // A context read from the transcript carries no cache state: the last reported one stands until the next.
    const cache = getContext(`${tab.agent}:${tab.sessionId}`)?.cache;
    if (cache) k.warmUntil = cache.warm ? cache.expiresAt || 0 : 0;
    const typedAt = terminals.getLastInputAt(tab.id);
    if (k.ping) {
      if (typedAt > k.ping.sentAt || k.warmUntil > k.ping.warmUntil) endPing(tab.id, k);
      else if (now - k.ping.sentAt > PING_TIMEOUT_MS) drop(tab.id);
      return false;
    }
    if (now - Math.max(k.onAt, typedAt) > MAX_QUIET_MS) {
      drop(tab.id);
      return false;
    }
    const left = k.warmUntil - now;
    return left <= LEAD_MS && left >= MIN_LEFT_MS && isLineFree(tab, l);
  }
  async function poll() {
    if (!kept.size) return;
    const tabs = new Map(terminals.getTabs().map(x => [x.id, x]));
    for (const id of [...kept.keys()]) {
      const tab = tabs.get(id);
      if (!tab || tab.exited || !tab.sessionId) drop(id);
    }
    if (!kept.size) return;
    const key = tab => `${tab.agent}:${tab.sessionId}`;
    const byKey = list => new Map(list.map(l => [`${l.agent}:${l.id}`, l]));
    const live = byKey(await liveSessions());
    const due = [...kept].filter(([id, k]) => updateTab(tabs.get(id), live.get(key(tabs.get(id))), k));
    if (!due.length) return;
    // That answer may be a second old (host/shared-read.js) and a turn may have begun since: asked anew, as by
    // everyone who types on the answer (host/send-text.js). The tab is looked at again too - time has passed.
    const fresh = byKey(await liveSessions({ fresh: true }));
    for (const [id, k] of due) {
      const tab = terminals.getTabs().find(x => x.id === id);
      if (tab && !tab.exited && kept.get(id) === k && !k.ping && tab.sessionId === k.sessionId && isLineFree(tab, fresh.get(key(tab)))) sendPing(id, k);
    }
  }
  // Only a running Claude session in a tab of this computer. A Windows tab started by a version that did not mark
  // agent terminals could fall back to a shell that would run the text (as host/send-text.js): refused.
  function set(tabId, on) {
    if (!on) {
      drop(tabId);
      return false;
    }
    const tab = terminals.getTabs().find(x => x.id === tabId);
    if (!tab || tab.exited || tab.agent !== "Claude" || !tab.sessionId) throw new HostError("invalidData");
    if (process.platform === "win32" && !tab.agentOnly) throw new HostError("terminalTooOld");
    if (!kept.has(tabId)) {
      kept.set(tabId, { onAt: Date.now(), sessionId: tab.sessionId, warmUntil: 0, ping: null });
      onChange();
    }
    return true;
  }

  return {
    set, poll,
    isOn: tabId => kept.has(tabId),
    // A message of this is on the tab's line or being answered: nobody else types there meanwhile.
    isPinging: tabId => Boolean(kept.get(tabId)?.ping),
    start() {
      timer ||= setInterval(async () => {
        if (polling) return;
        polling = true;
        try {
          await poll();
        } catch (e) {
          console.error("Keeping a cache warm failed:", e.message);
        } finally {
          polling = false;
        }
      }, POLL_MS);
    }
  };
}

module.exports = { createKeepWarm, LEAD_MS, MIN_LEFT_MS, PING_TIMEOUT_MS, MAX_QUIET_MS };
