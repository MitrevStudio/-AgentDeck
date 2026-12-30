// Typing a message into an agent running in a terminal of the host's own and submitting it, as the user would: the
// text first, Enter a moment later (as autopilot.js types), and only while the agent waits for input - idle, or
// waiting on the user. The command centre's send_to_session (orchestrator.js) and a peer's terminals.send
// (mesh/serve.js) both go through here.
//
// A tab knows its session by `sessionId`: given when a session is resumed (and to a new OpenCode session, at its
// launch), linked by tab-links.js (Claude) or codex-live.js (Codex) once a new one runs. A session with no state
// reported yet - nothing sent to it so far - is not "ready" here.
const { HostError } = require("./errors");

const ENTER_DELAY_MS = 400;
const TEXT_MAX = 20000;
// The tabs onto whose line AgentDeck itself is typing right now, between a text and its Enter (here, and
// keep-warm.js): a second text typed in between would be sent together with the first. Whoever types takes the tab
// for that time, and nobody else of AgentDeck's types into a taken one.
const typingInto = new Set();

// terminals: terminals.js; liveSessions(): live.js, codex-live.js and opencode-live.js.
function createSendText({ terminals, liveSessions }) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // The running tab a session is in, or null.
  const tabOfSession = id => terminals.getTabs().find(x => x.sessionId === id && !x.exited) || null;
  // Whether the agent in the tab reads its input now. A Windows tab started by a version that did not mark agent
  // terminals (agentOnly) could fall back to a shell that would run the text: refused.
  // The state of the agent in the tab as live.js tells it, "" when there is none to tell.
  async function stateOf(tabId) {
    const tab = terminals.getTabs().find(x => x.id === tabId);
    if (!tab || tab.exited) return "";
    if (process.platform === "win32" && !tab.agentOnly) throw new HostError("terminalTooOld");
    if (!tab.sessionId) return "";
    // Asked anew each time: the text is typed on this answer, and the second look must see what the first changed.
    return (await liveSessions({ fresh: true })).find(x => x.id === tab.sessionId)?.status || "";
  }
  const READY = ["idle", "waiting"];
  const isReady = async tabId => READY.includes(await stateOf(tabId));
  // One line (line breaks become spaces: an Enter inside would submit half of it), at most TEXT_MAX characters.
  // No control characters either: a carriage return would submit, an escape would act on the agent's screen.
  const toLine = text => (typeof text === "string" ? text.trim().slice(0, TEXT_MAX) : "").replace(/\s*\n\s*/g, " ").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  // An answer to a choice: the number of one of its options, and nothing else.
  const isChoice = line => /^[1-9]$/.test(line);
  // -> "sent", or "taken": the agent waited on a choice (a question's options, a permission), the text was an option's
  // number, and its prompt took that as it was typed - it acts at once, with no Enter - so the agent already works
  // on. Any other text that finds the agent no longer waiting is not known to have arrived: agentStopped, as before.
  async function typeLine(tabId, text) {
    const line = toLine(text);
    if (!line) throw new HostError("invalidData");
    if (typingInto.has(tabId)) throw new HostError("agentNotReady");
    const was = await stateOf(tabId);
    // Looked at again after the answer: the tab may have been taken while it was awaited.
    if (!READY.includes(was) || typingInto.has(tabId)) throw new HostError("agentNotReady");
    typingInto.add(tabId);
    const wasFree = terminals.hasDraft?.(tabId) === false, typedAt = terminals.getTypedAt?.(tabId);
    let onLine = false;
    try {
      terminals.type(tabId, line);
      onLine = true;
      await sleep(ENTER_DELAY_MS);
      const now = await stateOf(tabId);
      if (was === "waiting" && now === "busy" && isChoice(line)) { onLine = false; return "taken"; }
      if (!READY.includes(now)) throw new HostError("agentStopped");
      terminals.type(tabId, "\r");
      onLine = false;
      return "sent";
    } finally {
      typingInto.delete(tabId);
      // The text went in and its Enter did not: it sits on the line unsent, and the line counts as holding a draft
      // (typed.js) - nothing more is typed onto it by itself.
      if (onLine) terminals.setDraft(tabId, { own: wasFree && terminals.getTypedAt?.(tabId) === typedAt });
    }
  }
  return { tabOfSession, isReady, toLine, typeLine };
}

module.exports = { createSendText, typingInto, TEXT_MAX };
