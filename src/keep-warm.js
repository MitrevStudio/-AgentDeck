// A Claude Code session's prompt cache kept warm while the user is away from its AgentDeck tab ("Keep the cache warm"
// in the pane's header): shortly before the cache would expire, a short message is typed into the session and sent.
// There is no other way to do it from outside: only a request of the session itself reads its cached context again,
// and so each one is a real turn - it reads the whole context from the cache, counts towards the limits and stays in
// the conversation.
//
// When the cache expires is what the session's own status line reports (host/session-context.js statusLine:
// `cache.expiresAt`), never a guess: a session that reports none is left alone, and so is one whose cache is already
// cold (a message then would write the whole context anew, the opposite of what this is for) - until the user's next
// turn warms it. The line must be the agent's and free: idle, nothing typed since the last turn ended (the mouse is
// not typing: a click or the wheel in the pane changes nothing here), no draft on it (below), no autopilot run under
// way and nobody else of AgentDeck's typing there (host/send-text.js typingInto). What the session is doing is asked
// anew right before the message is typed.
//
// The draft (host/typed.js hasDraft): something that may sit on the line unsent - the user's, typed while the agent
// worked as well, or a text AgentDeck left there without its Enter. An Enter of the user's alone does not end it: it
// may have accepted a suggestion, picked in a menu or answered a question of the agent's, with the text still there.
// It ends only when a turn is seen to begin after that Enter, and a turn's end is no such sign - a turn that ran
// already when Enter was pressed ends after it too. So every agent's session in a tab of this computer is looked at on
// each poll, kept warm or not (the button may be pressed later, and Live Mode asks of every agent's line before it
// types: live-mode/input.js), and the Enter counts as having sent the line when
//   - a look found the session idle since before the Enter (the look before it, or one within ENTER_SETTLE_MS after),
//   - and the next look finds a status newer than the Enter: a turn began in between.
// Anything else leaves the draft: a session that worked or waited on the user at the Enter (a message queued behind
// the running turn looks the same as an accepted suggestion), one still idle ENTER_SETTLE_MS after it (a command that
// starts no turn, a menu), a look too old to tell, no state at all. A line taken for a draft by mistake only costs
// messages until the user's next prompt; one taken for empty by mistake would send the user's text.
//
// On only while the terminal has a pane in the window: the button is all that shows it, so a terminal whose pane was
// hidden or whose tab was closed is switched off (keepOnly).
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
// Switched off by itself this long after the user last did something in the tab - typed, clicked, scrolled - or
// switched it on: a tab forgotten overnight does not go on spending. The texts of the button name the hours
// ("term.keepWarm.off").
const MAX_QUIET_MS = 4 * 60 * 60 * 1000;
// A session still idle this long after an Enter was not started by it: a prompt that is sent sets it working at
// once, and the answer looked at may be a second old (host/shared-read.js).
const ENTER_SETTLE_MS = 4000;
// A look that found the session idle tells what it was at an Enter only this long: the polls may have stopped
// meanwhile (the computer slept, a read failed), and a turn nobody saw may lie in between.
const LOOK_FRESH_MS = 3 * POLL_MS;

// terminals: terminals.js; liveSessions(): live.js; getContext(key) -> { cache: { warm, expiresAt } | null } from the
// usage scan; isBusy(tabId): autopilot.js types into the tab; onChange(): the set of kept tabs changed; t: i18n.
function createKeepWarm({ terminals, liveSessions, getContext, isBusy = () => false, onChange = () => {}, t, enterDelayMs = ENTER_DELAY_MS }) {
  // tab id -> { onAt, sessionId, warmUntil, ping: null | { sentAt, warmUntil, enterTimer } }
  const kept = new Map();
  // tab id -> { sessionId, at, since }: the last look that found the tab's session idle - when, and idle since when.
  // None after a look that found it otherwise.
  const idleLooks = new Map();
  let timer = null, polling = false;

  // A message whose Enter is still to come stays on the line without it: a draft there from now on.
  function endPing(tabId, k) {
    if (!k.ping) return;
    if (k.ping.enterTimer) {
      clearTimeout(k.ping.enterTimer);
      typingInto.delete(tabId);
      terminals.setDraft(tabId);
    }
    k.ping = null;
    terminals.setNote(tabId, "");
  }
  function drop(tabId, tell = true) {
    const k = kept.get(tabId);
    if (!k) return;
    endPing(tabId, k);
    kept.delete(tabId);
    if (tell) onChange();
  }
  // The message goes in first and Enter a moment later. Anything typed in between makes the line the user's: it is
  // not sent, and stays there as a draft. The tab is taken meanwhile (typingInto), so nothing else of AgentDeck's
  // types in between.
  function sendPing(tabId, k) {
    const ping = { sentAt: Date.now(), warmUntil: k.warmUntil, enterTimer: null };
    k.ping = ping;
    typingInto.add(tabId);
    terminals.setNote(tabId, t("keepWarm.note"));
    terminals.type(tabId, t("keepWarm.prompt"));
    ping.enterTimer = setTimeout(() => {
      ping.enterTimer = null;
      typingInto.delete(tabId);
      if (kept.get(tabId) === k && k.ping === ping && terminals.getTypedAt(tabId) <= ping.sentAt) {
        terminals.type(tabId, "\r");
      } else {
        terminals.setDraft(tabId);
      }
    }, enterDelayMs);
  }
  // What an Enter over a draft did, as far as this look can tell (the rule at the top). `l.status` as the agent
  // reported it: with a subagent still at work the prompt is free all the same, and an Enter there sends.
  function settleEnter(tab, l, enterAt, now) {
    const idle = idleLooks.get(tab.id);
    const wasIdle = Boolean(idle) && idle.sessionId === tab.sessionId && now - idle.at <= LOOK_FRESH_MS && idle.since < enterAt;
    if (l && l.statusAt > enterAt) terminals.settleEnter(tab.id, enterAt, wasIdle);
    else if (l?.status !== "idle" || now - enterAt > ENTER_SETTLE_MS) terminals.settleEnter(tab.id, enterAt, false);
  }
  function look(tab, l, now) {
    const enterAt = terminals.getEnterAt(tab.id);
    if (enterAt) settleEnter(tab, l, enterAt, now);
    if (l?.status === "idle") idleLooks.set(tab.id, { sessionId: tab.sessionId, at: now, since: l.statusAt });
    else idleLooks.delete(tab.id);
  }
  // Only "idle": text typed while it waits on the user would answer its question. And never onto a line that may
  // hold something of the user's (typed since the turn ended, or a draft from before it), or that someone else of
  // AgentDeck's types onto.
  function isLineFree(tab, l) {
    return Boolean(l) && liveStatus(l) === "idle" && terminals.getTypedAt(tab.id) < l.statusAt && !terminals.hasDraft(tab.id)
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
    if (k.ping) {
      if (terminals.getTypedAt(tab.id) > k.ping.sentAt || k.warmUntil > k.ping.warmUntil) endPing(tab.id, k);
      else if (now - k.ping.sentAt > PING_TIMEOUT_MS) drop(tab.id);
      return false;
    }
    // Any act of the user's in the tab counts here, the mouse too: they are at it.
    if (now - Math.max(k.onAt, terminals.getLastInputAt(tab.id)) > MAX_QUIET_MS) {
      drop(tab.id);
      return false;
    }
    const left = k.warmUntil - now;
    return left <= LEAD_MS && left >= MIN_LEFT_MS && isLineFree(tab, l);
  }
  async function poll() {
    const tabs = new Map(terminals.getTabs().map(x => [x.id, x]));
    for (const id of [...kept.keys()]) {
      const tab = tabs.get(id);
      if (!tab || tab.exited || !tab.sessionId) drop(id);
    }
    const sessions = [...tabs.values()].filter(tab => tab.agent && tab.sessionId && !tab.exited);
    for (const id of [...idleLooks.keys()]) if (!sessions.some(tab => tab.id === id)) idleLooks.delete(id);
    if (!sessions.length) return;
    const key = tab => `${tab.agent}:${tab.sessionId}`;
    const byKey = list => new Map(list.map(l => [`${l.agent}:${l.id}`, l]));
    const live = byKey(await liveSessions());
    const now = Date.now();
    for (const tab of sessions) look(tab, live.get(key(tab)), now);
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
  // The terminals that have a pane in the window now (shown: a Set of ids): the others are switched off - nothing
  // would show that they still spend. Not told through onChange: the caller's own change of the layout is.
  function keepOnly(shown) {
    for (const id of [...kept.keys()]) if (!shown.has(id)) drop(id, false);
  }

  return {
    set, poll, keepOnly,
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

module.exports = { createKeepWarm, LEAD_MS, MIN_LEFT_MS, PING_TIMEOUT_MS, MAX_QUIET_MS, ENTER_SETTLE_MS, LOOK_FRESH_MS };
