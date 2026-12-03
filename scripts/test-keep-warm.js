// "Keep the cache warm" (src/keep-warm.js): a short message goes into a Claude session shortly before its prompt
// cache would expire - and only then, only onto a line that is the agent's and free, and not for ever. What the line
// holds is what the terminal's input says of it (src/host/typed.js, the real one here): a draft is over only once a
// turn is seen to begin after the user's Enter, the mouse is not typing, and a text AgentDeck left there without its
// Enter is a draft too. On only while the terminal has a pane (src/workspace.js, the real one).
const assert = require('node:assert/strict');
const { createKeepWarm, LEAD_MS, MIN_LEFT_MS, PING_TIMEOUT_MS, MAX_QUIET_MS, ENTER_SETTLE_MS, LOOK_FRESH_MS } = require('../src/keep-warm');
const { createAutopilot } = require('../src/autopilot');
const { createSendText, typingInto } = require('../src/host/send-text');
const { createTyped } = require('../src/host/typed');
const { isMouseReport, isReport } = require('../src/host/viewers');
const { createWorkspace, getPaned } = require('../src/workspace');

const MINUTE = 60 * 1000;
const realNow = Date.now;
let clock = 10_000_000;
Date.now = () => clock;
const tick = () => new Promise(resolve => setTimeout(resolve, 15)); // past the Enter that follows a message
const realWait = ms => new Promise(resolve => setTimeout(resolve, ms));

// What xterm.js sends for the mouse while the agent has mouse reporting on.
const CLICK = '\x1b[<0;12;7M\x1b[<0;12;7m', WHEEL = '\x1b[<64;12;7M', OLD_CLICK = '\x1b[M ,\'\x1b[M#,\'', URXVT_CLICK = '\x1b[32;12;7M';
const ENTER = '\r', ESC = '\x1b', CTRL_C = '\x03', CTRL_U = '\x15', ARROW_UP = '\x1b[A';

// One tab with one session, as terminals.js, live.js and the usage scan would tell of them. The terminal keeps what
// was typed into it as both backends do (typed.js); r.input(data) is the user's typing, as their input() notes it.
function rig({ busy = false } = {}) {
  const r = {
    tab: { id: 't1', agent: 'Claude', sessionId: 's1', exited: false, agentOnly: true },
    live: { agent: 'Claude', id: 's1', status: 'idle', statusAt: clock - 1000, subagents: [] },
    cache: null, typed: [], notes: [], term: { lastInputAt: 0 }, changes: 0, busy, asked: [], fresh: null
  };
  const { note, ...typed } = createTyped(() => r.term);
  r.input = data => note('t1', data);
  r.terminals = { getTabs: () => (r.tab ? [r.tab] : []), type: (id, data) => r.typed.push(data), setNote: (id, note) => r.notes.push(note), ...typed };
  r.hasDraft = () => typed.hasDraft('t1');
  r.keep = createKeepWarm({
    terminals: r.terminals,
    // r.fresh: what a look made anew sees, where it differs from the one kept for a moment (host/shared-read.js).
    liveSessions: async ({ fresh = false } = {}) => { r.asked.push(fresh); const l = fresh && r.fresh ? r.fresh : r.live; return l ? [l] : []; }, getContext: key => (key === `Claude:${r.tab.sessionId}` ? { cache: r.cache } : null),
    isBusy: () => r.busy, onChange: () => r.changes++, t: key => key, enterDelayMs: 1
  });
  r.warmFor = ms => { r.cache = { warm: true, expiresAt: clock + ms }; };
  r.poll = async (after = 0) => { clock += after; await r.keep.poll(); await tick(); };
  return r;
}
// A kept tab whose cache has long to live: the polls only look at it, until r.due() brings the expiry near - then the
// next poll sends the message, if the line is free.
function watched(patch = {}) {
  const r = rig();
  Object.assign(r.live, patch);
  r.keep.set('t1', true);
  r.warmFor(10 * MINUTE);
  r.due = () => r.warmFor(MINUTE);
  return r;
}
// The session's status as the registry reports it: a turn begins, a turn ends, the agent asks the user.
const reports = (r, status) => { clock += 50; r.live = { ...r.live, status, statusAt: clock }; clock += 50; };
const turnBegins = r => reports(r, 'busy');
const turnEnds = r => reports(r, 'idle');
// The user types a text and, a moment later, presses Enter.
const typesAndEnters = (r, text) => { clock += 1000; r.input(text); clock += 100; r.input(ENTER); };
const SENT = ['keepWarm.prompt', '\r'];

(async () => {
  // ---------- switching on ----------
  let r = rig();
  assert.equal(r.keep.isOn('t1'), false);
  assert.equal(r.keep.set('t1', true), true);
  assert.equal(r.keep.isOn('t1'), true);
  assert.equal(r.changes, 1);
  r.keep.set('t1', true);
  assert.equal(r.changes, 1, 'on twice is on once');
  assert.throws(() => r.keep.set('nope', true), /Invalid data/);
  for (const patch of [{ agent: 'Codex' }, { sessionId: '' }, { exited: true }]) {
    const other = rig();
    Object.assign(other.tab, patch);
    assert.throws(() => other.keep.set('t1', true), /Invalid data/, JSON.stringify(patch));
  }
  if (process.platform === 'win32') {
    const old = rig();
    old.tab.agentOnly = false;
    assert.throws(() => old.keep.set('t1', true), /older version/, 'a terminal that may fall back to a shell is not typed into');
  }

  // ---------- when the message goes ----------
  await r.poll();
  assert.deepEqual(r.typed, [], 'a session that reported no cache is left alone');
  r.warmFor(5 * MINUTE);
  await r.poll();
  assert.deepEqual(r.typed, [], 'not while the cache has long to live');
  await r.poll(5 * MINUTE - LEAD_MS - 1000);
  assert.deepEqual(r.typed, [], 'not a moment before the lead');
  await r.poll(2000);
  assert.deepEqual(r.typed, SENT, 'the message, then Enter');
  assert.deepEqual(r.notes, ['keepWarm.note']);
  assert.equal(r.keep.isPinging('t1'), true);
  assert.equal(r.hasDraft(), false, 'a message that went with its Enter leaves nothing on the line');
  await r.poll(5000);
  assert.deepEqual(r.typed, SENT, 'one message, however many polls follow it');
  // The turn it made: the session reports a cache that lives longer.
  r.live.statusAt = clock;
  r.warmFor(5 * MINUTE);
  await r.poll(5000);
  assert.equal(r.keep.isPinging('t1'), false);
  assert.deepEqual(r.notes, ['keepWarm.note', ''], 'the note goes with the message');
  assert.equal(r.keep.isOn('t1'), true);
  // A context read from the transcript carries no cache state: the reported expiry still stands.
  r.cache = null;
  await r.poll(5 * MINUTE - LEAD_MS);
  assert.deepEqual(r.typed, [...SENT, ...SENT], 'again before the next expiry');

  // ---------- a cache that is already cold ----------
  r = rig();
  r.keep.set('t1', true);
  r.cache = { warm: false, expiresAt: clock + MINUTE };
  await r.poll();
  assert.deepEqual(r.typed, [], 'reported cold');
  r.warmFor(MIN_LEFT_MS - 1000);
  await r.poll();
  assert.deepEqual(r.typed, [], 'too late to reach it warm');
  await r.poll(MINUTE);
  assert.deepEqual(r.typed, [], 'expired');
  assert.equal(r.keep.isOn('t1'), true, 'still on: the next turn of the user warms it');
  r.live.statusAt = clock;
  r.warmFor(MINUTE);
  await r.poll();
  assert.deepEqual(r.typed, SENT);

  // ---------- a line that is not free ----------
  for (const [why, change] of [
    ['working', x => { x.live.status = 'busy'; }],
    ['waiting on the user: the text would answer its question', x => { x.live.status = 'waiting'; }],
    ['a subagent still works', x => { x.live.subagents = [{ id: 'a', working: true }]; }],
    ['no live state', x => { x.live = null; }],
    ['typed since the turn ended: a draft is on the line', x => { x.input('half a thought'); }],
    ['a key since the turn ended, though it leaves nothing on the line: a menu may be open', x => { x.input(ESC); assert.equal(x.hasDraft(), false); }],
    ['typed while the agent worked and left unsent: a draft from before the turn ended', x => { x.input('half a thought'); clock += 500; x.live.statusAt = clock; clock += 500; }],
    ['autopilot types there', x => { x.busy = true; }]
  ]) {
    const x = rig();
    x.keep.set('t1', true);
    x.warmFor(MINUTE);
    change(x);
    await x.poll();
    assert.deepEqual(x.typed, [], why);
    assert.equal(x.keep.isOn('t1'), true, why);
  }

  // ---------- an Enter alone does not end a draft: only a turn seen to begin after it does ----------
  // Sent: the session was idle, and works after the Enter.
  r = watched();
  await r.poll();
  typesAndEnters(r, 'What is left to do?');
  assert.equal(r.hasDraft(), true, 'until a look says what the Enter did');
  turnBegins(r);
  await r.poll(2000);
  assert.equal(r.hasDraft(), false, 'a turn began after the Enter: the line is empty');
  turnEnds(r);
  r.due();
  await r.poll();
  assert.deepEqual(r.typed, SENT);
  // The same when the turn was over before anyone looked, when it asked the user at once and their next Enter said
  // yes (the first Enter's time stands), and when the first look after the Enter still found the session idle.
  for (const [why, after] of [
    ['a turn shorter than a poll', async x => { turnBegins(x); turnEnds(x); }],
    ['a question answered with Enter', async x => { turnBegins(x); reports(x, 'waiting'); clock += 500; x.input(ENTER); turnBegins(x); }],
    ['a second Enter while it already works', async x => { turnBegins(x); clock += 500; x.input(ENTER); }],
    ['idle at the first look after the Enter', async x => { await x.poll(1000); assert.ok(x.terminals.getEnterAt('t1') > 0, 'not settled yet'); turnBegins(x); }]
  ]) {
    const x = watched();
    await x.poll();
    typesAndEnters(x, 'What is left to do?');
    await after(x);
    await x.poll(3000);
    assert.equal(x.hasDraft(), false, why);
  }
  // Not sent: the Enter accepted a suggestion and the session stayed idle. The draft stays, the Enter is forgotten -
  // a turn that begins by itself later (a background task that ended) is not its doing.
  r = watched();
  await r.poll();
  typesAndEnters(r, '@rep');
  await r.poll(1000);
  assert.ok(r.terminals.getEnterAt('t1') > 0, 'a moment after the Enter nothing is settled yet');
  await r.poll(ENTER_SETTLE_MS);
  assert.deepEqual([r.terminals.getEnterAt('t1'), r.hasDraft()], [0, true], 'idle long after the Enter: it sent nothing');
  turnBegins(r);
  await r.poll(5000);
  turnEnds(r);
  r.due();
  await r.poll();
  assert.equal(r.hasDraft(), true);
  assert.deepEqual(r.typed, [], 'nothing is typed onto the text the Enter left there');
  // The trap: typed while the agent worked, an Enter that only accepted a suggestion, and then the running turn ends.
  // The status is newer than the Enter, yet nothing was sent - whether a look fell in between or not.
  for (const between of [false, true]) {
    const x = watched({ status: 'busy' });
    await x.poll();
    typesAndEnters(x, '@rep');
    if (between) await x.poll(1000);
    turnEnds(x);
    x.due();
    await x.poll();
    assert.equal(x.hasDraft(), true, `a turn's end after the Enter proves nothing (a look in between: ${between})`);
    assert.deepEqual(x.typed, []);
    await x.poll(5000);
    assert.deepEqual(x.typed, [], 'nor on a later poll');
  }
  // The turn ended at the very moment of the Enter: idle, but not since before it - what begins later is not its doing.
  r = watched({ status: 'busy' });
  await r.poll();
  typesAndEnters(r, '@rep');
  r.live = { ...r.live, status: 'idle', statusAt: clock };
  await r.poll(1000);
  turnBegins(r);
  await r.poll(1000);
  assert.equal(r.hasDraft(), true, 'idle from the Enter on is not idle before it');
  // Typed while the agent worked, which then asked the user: their Enter answers the question, the agent works on
  // (a status newer than the Enter), and the text is still on the line.
  r = watched({ status: 'busy' });
  await r.poll();
  clock += 1000;
  r.input('and then the tests');
  reports(r, 'waiting');
  await r.poll(1000);
  r.input(ENTER);
  turnBegins(r);
  await r.poll(2000);
  turnEnds(r);
  r.due();
  await r.poll();
  assert.equal(r.hasDraft(), true, 'working again after an Enter that answered a question');
  assert.deepEqual(r.typed, []);
  // A look too old to tell what the session was at the Enter (the polls stood still: the computer slept).
  r = watched();
  await r.poll();
  clock += LOOK_FRESH_MS;
  typesAndEnters(r, 'What is left to do?');
  turnBegins(r);
  await r.poll(1000);
  assert.equal(r.hasDraft(), true, 'idle long ago is not idle at the Enter');
  // Another session in the tab since the last look (/clear): that look was not at this one.
  r = watched();
  await r.poll();
  typesAndEnters(r, 'What is left to do?');
  r.tab.sessionId = 's2';
  r.live = { ...r.live, id: 's2' };
  turnBegins(r);
  await r.poll(1000);
  assert.equal(r.hasDraft(), true);
  // More text after the Enter: the line holds it, whatever the Enter did.
  r = watched();
  await r.poll();
  typesAndEnters(r, 'What is left to do?');
  r.input('and');
  turnBegins(r);
  await r.poll(2000);
  assert.equal(r.hasDraft(), true);

  // ---------- keys that empty the line, keys that say nothing, keys that fill it ----------
  for (const key of [CTRL_C, CTRL_U]) {
    r = watched({ status: 'busy' });
    await r.poll();
    r.input('half a thought');
    clock += 100;
    r.input(key);
    assert.equal(r.hasDraft(), false, `${JSON.stringify(key)} alone empties the line`);
    turnEnds(r);
    r.due();
    await r.poll();
    assert.deepEqual(r.typed, SENT, JSON.stringify(key));
  }
  // Esc alone neither ends a draft...
  r = watched({ status: 'busy' });
  await r.poll();
  r.input('half a thought');
  r.input(ESC);
  turnEnds(r);
  r.due();
  await r.poll();
  assert.equal(r.hasDraft(), true);
  assert.deepEqual(r.typed, [], 'Esc does not take the text off the line');
  // ... nor makes one.
  r = watched({ status: 'busy' });
  await r.poll();
  r.input(ESC);
  assert.equal(r.hasDraft(), false);
  turnEnds(r);
  r.due();
  await r.poll();
  assert.deepEqual(r.typed, SENT, 'Esc puts nothing on the line');
  // An arrow brings back an earlier prompt; Backspace, Tab, a paste and a text with its Enter in one piece may all
  // leave something.
  for (const key of [ARROW_UP, '\x7f', '\t', '\x1b[200~two\nlines\x1b[201~', 'one piece\r', '\n']) {
    r = watched({ status: 'busy' });
    await r.poll();
    r.input(key);
    assert.equal(r.hasDraft(), true, JSON.stringify(key));
    turnEnds(r);
    r.due();
    await r.poll();
    assert.deepEqual(r.typed, [], JSON.stringify(key));
  }
  // An Enter on a line that holds nothing is no draft.
  r = watched({ status: 'busy' });
  r.input(ENTER);
  assert.deepEqual([r.hasDraft(), r.terminals.getEnterAt('t1')], [false, 0]);

  // ---------- the mouse is not typing ----------
  for (const [what, data] of Object.entries({ CLICK, WHEEL, OLD_CLICK, URXVT_CLICK, 'a drag': CLICK.repeat(40) })) {
    assert.equal(isMouseReport(data), true, what);
    assert.equal(isReport(data), false, `${what}: a person's act, not the terminal's answer`);
  }
  for (const data of [ARROW_UP, '\x1b[1;5A', '\x1b[15~', ESC, ENTER, 'M', `${WHEEL}x`, `x${WHEEL}`, '\x1b[<0;12;7', '\x1b[M ,', '\x1b[M\x1b[A', '\x1b[I', '\x1b[1;1R', '', null, WHEEL.repeat(500)]) {
    assert.equal(isMouseReport(data), false, JSON.stringify(data));
  }
  // A click to focus the pane and a scroll after the last turn: the message still goes.
  for (const mouse of [CLICK, WHEEL, OLD_CLICK]) {
    r = watched();
    await r.poll();
    clock += 1000;
    r.input(mouse);
    assert.deepEqual([r.terminals.getLastInputAt('t1'), r.terminals.getTypedAt('t1'), r.hasDraft()], [clock, 0, false], 'an act, but not typing');
    assert.ok(r.terminals.getLastInputAt('t1') > r.live.statusAt);
    r.due();
    await r.poll(1000);
    assert.deepEqual(r.typed, SENT, JSON.stringify(mouse));
  }
  // The wheel between the message and its Enter does not leave the message stranded on the line.
  r = watched();
  r.due();
  await r.keep.poll();
  clock += 1;
  r.input(WHEEL);
  await tick();
  assert.deepEqual(r.typed, SENT, 'the Enter follows');
  assert.equal(r.hasDraft(), false);
  // Nor does it take the message for answered, or the draft of a user who scrolls for gone.
  await r.poll(5000);
  assert.equal(r.keep.isPinging('t1'), true);
  r = watched({ status: 'busy' });
  r.input('half a thought');
  r.input(WHEEL);
  assert.equal(r.hasDraft(), true);

  // ---------- a terminal that ran before this start (terminals.js restore): its line is not known ----------
  r = watched();
  r.term.draft = true;
  await r.poll();
  r.due();
  await r.poll();
  assert.deepEqual(r.typed, [], 'nothing onto a line nobody saw typed into');
  clock += 1000;
  r.input(ENTER);
  turnBegins(r);
  await r.poll(2000);
  assert.equal(r.hasDraft(), false, 'until a turn follows an Enter of the user\'s');

  // ---------- a turn that began a moment ago ----------
  // The look kept for a moment still says idle; the one made anew, right before typing, says it works.
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  r.fresh = { ...r.live, status: 'busy' };
  await r.poll();
  assert.deepEqual(r.typed, [], 'typed on a look made anew, not on the kept one');
  assert.deepEqual(r.asked, [false, true]);
  r.fresh = null;
  await r.poll();
  assert.deepEqual(r.typed, SENT);
  // No new look while no message is due.
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(5 * MINUTE);
  await r.poll();
  assert.deepEqual(r.asked, [false]);

  // ---------- a line someone else of AgentDeck's types onto (host/send-text.js) ----------
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  typingInto.add('t1');
  await r.poll();
  assert.deepEqual(r.typed, [], 'between a sent text and its Enter');
  typingInto.delete('t1');
  // And the other way: a text is not sent onto the line while the message waits for its Enter.
  const sender = createSendText({ terminals: r.terminals, liveSessions: async () => [r.live] });
  await r.keep.poll();
  assert.equal(typingInto.has('t1'), true, 'the tab is taken until the Enter');
  await assert.rejects(sender.typeLine('t1', 'hello'), /not ready/);
  await tick();
  assert.equal(typingInto.has('t1'), false);
  assert.deepEqual(r.typed, SENT, 'nothing of the other text went in');
  // A text of send-text.js takes the tab for its own Enter, and gives it back.
  r = rig();
  const sending = createSendText({ terminals: r.terminals, liveSessions: async () => [r.live] }).typeLine('t1', 'hello');
  await realWait(50);
  assert.equal(typingInto.has('t1'), true);
  await sending;
  assert.equal(typingInto.has('t1'), false);
  assert.deepEqual(r.typed, ['hello', '\r']);
  assert.equal(r.hasDraft(), false, 'sent with its Enter: nothing is left');
  // Switched off before the Enter: the tab is given back, and the message stays on the line - a draft.
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  await r.keep.poll();
  r.keep.set('t1', false);
  assert.equal(typingInto.has('t1'), false);
  await tick();
  assert.deepEqual(r.typed, ['keepWarm.prompt']);
  assert.equal(r.hasDraft(), true);

  // ---------- a text AgentDeck left on the line without its Enter is a draft ----------
  // send-text.js: the agent stopped waiting for input between the text and its Enter.
  r = watched();
  let looks = 0;
  const stopped = createSendText({ terminals: r.terminals, liveSessions: async () => [{ ...r.live, status: looks++ ? 'busy' : 'idle' }] });
  await assert.rejects(stopped.typeLine('t1', 'Run the tests'), e => e.code === 'agentStopped');
  assert.deepEqual(r.typed, ['Run the tests']);
  assert.equal(r.hasDraft(), true, 'the text is on the line, unsent');
  assert.equal(typingInto.has('t1'), false);
  turnEnds(r);
  r.due();
  await r.poll();
  assert.deepEqual(r.typed, ['Run the tests'], 'and the message is not typed after it');
  // autopilot.js: a click between its command and the Enter withholds the Enter (any act of the user's does there).
  r = rig();
  r.live.statusAt = clock - MINUTE;
  let prefs = { autoCompact: true, autoCompactTokens: 100 };
  let pilot = createAutopilot({ terminals: r.terminals, liveSessions: async () => [r.live], getContext: () => ({ tokens: 500 }), getPrefs: () => prefs, t: key => key });
  await pilot.poll();
  assert.deepEqual(r.typed, ['/remember:remember']);
  clock += 1;
  r.input(CLICK);
  assert.equal(r.hasDraft(), false);
  await realWait(700);
  assert.deepEqual(r.typed, ['/remember:remember'], 'no Enter');
  assert.equal(r.hasDraft(), true, 'the command is on the line');
  // The same when the run is stopped before the Enter (switched off in Settings).
  r = rig();
  r.live.statusAt = clock - MINUTE;
  pilot = createAutopilot({ terminals: r.terminals, liveSessions: async () => [r.live], getContext: () => ({ tokens: 500 }), getPrefs: () => prefs, t: key => key });
  await pilot.poll();
  prefs = { ...prefs, autoCompact: false };
  await pilot.poll();
  assert.equal(r.hasDraft(), true);
  await realWait(700);
  assert.deepEqual(r.typed, ['/remember:remember']);
  // A command that went with its Enter leaves none.
  r = rig();
  r.live.statusAt = clock - MINUTE;
  prefs = { ...prefs, autoCompact: true };
  pilot = createAutopilot({ terminals: r.terminals, liveSessions: async () => [r.live], getContext: () => ({ tokens: 500 }), getPrefs: () => prefs, t: key => key });
  await pilot.poll();
  await realWait(700);
  assert.deepEqual(r.typed, ['/remember:remember', '\r']);
  assert.equal(r.hasDraft(), false);
  prefs = { ...prefs, autoCompact: false };
  await pilot.poll();

  // ---------- typed into between the message and its Enter ----------
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  await r.keep.poll();
  clock += 1;
  r.input(ESC); // a key that by itself makes no draft
  await tick();
  assert.deepEqual(r.typed, ['keepWarm.prompt'], 'the line is the user\'s now: no Enter');
  assert.equal(r.hasDraft(), true, 'and the message stays on it, a draft');
  await r.poll(5000);
  assert.equal(r.keep.isPinging('t1'), false);
  assert.equal(r.keep.isOn('t1'), true);
  r.live.statusAt = clock;
  await r.poll(5000);
  assert.deepEqual(r.typed, ['keepWarm.prompt'], 'and nothing more onto it');

  // ---------- a message that did not move the expiry ----------
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  await r.poll();
  assert.deepEqual(r.typed, SENT);
  await r.poll(PING_TIMEOUT_MS - 1000);
  assert.equal(r.keep.isOn('t1'), true);
  await r.poll(2000);
  assert.equal(r.keep.isOn('t1'), false, 'switched off rather than sent again and again');
  assert.equal(r.notes.at(-1), '');
  await r.poll(5000);
  assert.deepEqual(r.typed, SENT);

  // ---------- not for ever ----------
  r = rig();
  r.keep.set('t1', true);
  let pings = 0;
  for (let at = 0; at < MAX_QUIET_MS + 10 * MINUTE && r.keep.isOn('t1'); at += 30 * 1000) {
    await r.poll(30 * 1000);
    if (r.keep.isPinging('t1')) { pings++; r.live.statusAt = clock; r.warmFor(5 * MINUTE); await r.poll(0); }
    else if (!r.cache) r.warmFor(5 * MINUTE);
  }
  assert.equal(r.keep.isOn('t1'), false, 'off by itself once the user has been away long enough');
  assert.ok(pings > 45 && pings < 85, `kept warm meanwhile (${pings} messages in four hours of a 5-minute cache)`);
  // Anything the user does in the tab counts the time anew - typing, and the wheel as well: they are at it.
  for (const act of ['a', WHEEL]) {
    r = rig();
    r.keep.set('t1', true);
    await r.poll(MAX_QUIET_MS - MINUTE);
    r.input(act);
    await r.poll(2 * MINUTE);
    assert.equal(r.keep.isOn('t1'), true, JSON.stringify(act));
    await r.poll(MAX_QUIET_MS);
    assert.equal(r.keep.isOn('t1'), false);
  }

  // ---------- what ends it otherwise ----------
  r = rig();
  r.keep.set('t1', true);
  assert.equal(r.keep.set('t1', false), false);
  assert.equal(r.keep.isOn('t1'), false);
  for (const gone of [x => { x.tab.exited = true; }, x => { x.tab = null; }]) {
    const x = rig();
    x.keep.set('t1', true);
    x.warmFor(MINUTE);
    gone(x);
    await x.poll();
    assert.equal(x.keep.isOn('t1'), false, 'a terminal that ended or was closed');
    assert.deepEqual(x.typed, []);
  }
  // Another session in the tab (/clear): the earlier one's expiry is not this one's.
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(5 * MINUTE);
  await r.poll();
  r.tab.sessionId = 's2';
  r.live.id = 's2';
  r.cache = null;
  await r.poll(5 * MINUTE - LEAD_MS + 1000);
  assert.deepEqual(r.typed, []);

  // ---------- on only while the terminal has a pane (main.js panesChanged: keepOnly(getPaned(layout))) ----------
  {
    const tabs = ['t1', 't2', 't3'].map(id => ({ id, agent: 'Claude', sessionId: `s-${id}`, exited: false, agentOnly: true }));
    let told = 0;
    const keep = createKeepWarm({
      terminals: { getTabs: () => tabs, type: () => {}, setNote: () => {}, getLastInputAt: () => 0, getTypedAt: () => 0, hasDraft: () => false, getEnterAt: () => 0, settleEnter: () => {}, setDraft: () => {} },
      liveSessions: async () => [], getContext: () => null, onChange: () => told++, t: key => key
    });
    const layout = createWorkspace({ onChange: snap => keep.keepOnly(getPaned(snap)) });
    const on = () => tabs.map(x => keep.isOn(x.id));
    const first = layout.addTab('C:/work/demo', 't1');
    layout.split(first, 't2', 'right');
    const second = layout.addTab('C:/work/demo', 't3');
    tabs.forEach(x => keep.set(x.id, true));
    assert.deepEqual(on(), [true, true, true]);
    told = 0;
    // Moved, split again, into a tab of its own and back, a tab that is not the shown one: still in the layout.
    assert.equal(layout.movePane('t2', first, 't1', 'left'), true);
    assert.equal(layout.detachPane('t2'), true);
    assert.equal(layout.movePane('t2', second, 't3', 'down'), true);
    assert.equal(layout.mergeTab(second, first, 't1', 'right'), true);
    assert.equal(layout.detachPane('t3'), true);
    layout.activateTab(first);
    layout.toggleZoom(first);
    layout.showSessions();
    layout.activateSpace('C:/work/other');
    assert.deepEqual(on(), [true, true, true], 'a pane that moved, or is in a tab not shown now, stays on');
    // X on a pane: the terminal goes on running with nothing to show that it spends - switched off.
    assert.equal(layout.removeTerm('t2'), true);
    assert.deepEqual(on(), [true, false, true], 'a hidden pane is off, the others are not');
    // A tab closed: its panes go one by one (main.js "close-tab").
    layout.getTabTerms(first).forEach(layout.removeTerm);
    assert.deepEqual(on(), [false, false, true]);
    // A saved layout put back without the terminal.
    layout.importState({ spaces: {}, tabs: {} }, () => '');
    assert.deepEqual(on(), [false, false, false]);
    assert.equal(told, 0, 'told with the layout\'s own change, not once more');
    // A pane shown again starts off: on is only what the button was pressed for.
    layout.addTab('C:/work/demo', 't2');
    assert.equal(keep.isOn('t2'), false);
  }

  // ---------- what autopilot.js tells it ----------
  const autopilot = createAutopilot({
    terminals: { getTabs: () => [], type: () => {}, setNote: () => {}, getLastInputAt: () => 0 },
    liveSessions: async () => [], getContext: () => null, getPrefs: () => ({ autoCompact: false }), t: key => key
  });
  assert.equal(autopilot.isRunning('t1'), false);

  Date.now = realNow;
  console.log('Keep warm: a message before the cache expires, only onto a free line (a draft ends with a turn, not with Enter; the mouse is not typing), only with a pane, and not for ever OK');
})().catch(e => { Date.now = realNow; console.error(e); process.exit(1); });
