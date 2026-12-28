// What was typed into a terminal, for those who ask what its program's prompt line may hold (keep-warm.js types only
// onto an empty one). Both backends (terminals.js, terminals-pty.js) keep it the same way, on the terminal itself:
//   lastInputAt   the last act of a person on the terminal, a click or the wheel too (input());
//   typedAt       the last one that was typing: anything but mouse reports (viewers.js isMouseReport), which land
//                 nowhere on the line;
//   draft         the line may hold something unsent;
//   ownDraft      what makes it a draft is a text of AgentDeck's own, and nobody typed there since: it may be thrown away
//                 without asking (live-mode/input.js);
//   enterAt       when Enter was first pressed over that draft (0: not yet) - the Enter that may have sent it.
// From the phone or another computer the typing comes through the same input() (mesh/serve.js).
//
// What makes a draft: any typing but the keys below - text, a paste, an arrow (it brings back an earlier prompt),
// Backspace, Tab - and a text AgentDeck itself left there without its Enter (setDraft). A terminal that outlives
// AgentDeck keeps what is known of its line in its entry (terminals.js saveEntry, on onDraft); one whose entry says
// nothing (an earlier version's) counts as holding a draft.
// What ends it: Ctrl+C or Ctrl+U alone - they empty the line. Esc alone says nothing either way.
// A lone Enter does not: it also accepts a suggestion (a file, a command), picks in a menu, follows a "\" at the
// line's end, takes a match of the history search or answers a question - and the text stays on the line. It is only
// remembered (enterAt), for the one who sees the session's turns (keep-warm.js) to settle: the draft is over once a
// turn is seen to have begun after that Enter (settleEnter(id, enterAt, true)); with nothing to show for it, the
// Enter is forgotten and the draft stays (settleEnter(id, enterAt, false)). Further lone Enters keep the first one's
// time: the first may have sent the text and the next ones answered the agent's questions.
const { isMouseReport } = require("./viewers");

const ENTER = "\r", ESC = "\x1b", CTRL_C = "\x03", CTRL_U = "\x15";

// A person's input into the terminal `x`.
function noteInput(x, data, now = Date.now()) {
  x.lastInputAt = now;
  if (isMouseReport(data)) return;
  x.typedAt = now;
  if (data === ESC) return;
  if (data === CTRL_C || data === CTRL_U) {
    x.draft = false;
    x.enterAt = 0;
  } else if (data === ENTER) {
    if (x.draft && !x.enterAt) x.enterAt = now;
  } else {
    x.draft = true;
    x.ownDraft = false;
    x.enterAt = 0;
  }
}

// get(id) -> the terminal (an object of the backend's own), or undefined. onDraft(terminal): whether its line may hold
// something has just changed. -> what a backend adds to its interface, and `note(id, data)` for its input().
function createTyped(get, onDraft = () => {}) {
  const change = (x, act) => {
    const before = x.draft === true;
    act();
    if ((x.draft === true) !== before) onDraft(x);
  };
  return {
    note(id, data) {
      const x = get(id);
      if (x) change(x, () => noteInput(x, data));
    },
    getLastInputAt: id => get(id)?.lastInputAt || 0,
    getTypedAt: id => get(id)?.typedAt || 0,
    hasDraft: id => get(id)?.draft === true,
    // When Enter was pressed over the draft and nobody has settled yet what it did; 0 otherwise.
    getEnterAt: id => (get(id)?.draft === true && get(id).enterAt) || 0,
    // sent: a turn began after that Enter - the line is empty. Not sent: the Enter did something else, the draft
    // stays. Only for the Enter the caller looked at: one typed over since is not this one's to settle.
    settleEnter(id, enterAt, sent) {
      const x = get(id);
      if (!x || !x.enterAt || x.enterAt !== enterAt) return;
      change(x, () => {
        x.enterAt = 0;
        if (sent) x.draft = false;
      });
    },
    hasOwnDraft: id => get(id)?.draft === true && get(id).ownDraft === true,
    // The line was looked at and holds nothing (shared/prompt-line.js).
    setEmpty(id) {
      const x = get(id);
      if (x) change(x, () => { x.draft = false; x.enterAt = 0; });
    },
    // AgentDeck typed a text (type(), not counted as the user's) and its Enter did not follow: it sits on the line.
    // own: on a line that was empty, with nothing of anybody else's beside it.
    setDraft(id, { own = false } = {}) {
      const x = get(id);
      if (!x) return;
      change(x, () => {
        x.draft = true;
        x.ownDraft = own === true;
        x.enterAt = 0;
      });
    }
  };
}

module.exports = { createTyped, noteInput };
