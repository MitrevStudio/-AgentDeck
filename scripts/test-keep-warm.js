// "Keep the cache warm" (src/keep-warm.js): a short message goes into a Claude session shortly before its prompt
// cache would expire - and only then, only onto a line that is the agent's and free, and not for ever.
const assert = require('node:assert/strict');
const { createKeepWarm, LEAD_MS, MIN_LEFT_MS, PING_TIMEOUT_MS, MAX_QUIET_MS } = require('../src/keep-warm');
const { createAutopilot } = require('../src/autopilot');
const { createSendText, typingInto } = require('../src/host/send-text');

const MINUTE = 60 * 1000;
const realNow = Date.now;
let clock = 10_000_000;
Date.now = () => clock;
const tick = () => new Promise(resolve => setTimeout(resolve, 15)); // past the Enter that follows a message

// One tab with one session, as terminals.js, live.js and the usage scan would tell of them.
function rig({ busy = false } = {}) {
  const r = {
    tab: { id: 't1', agent: 'Claude', sessionId: 's1', exited: false, agentOnly: true },
    live: { agent: 'Claude', id: 's1', status: 'idle', statusAt: clock - 1000, subagents: [] },
    cache: null, typed: [], notes: [], lastInputAt: 0, changes: 0, busy, asked: [], fresh: null
  };
  r.keep = createKeepWarm({
    terminals: {
      getTabs: () => (r.tab ? [r.tab] : []), type: (id, data) => r.typed.push(data), setNote: (id, note) => r.notes.push(note),
      getLastInputAt: () => r.lastInputAt, hasDraft: () => r.draft === true
    },
    // r.fresh: what a look made anew sees, where it differs from the one kept for a moment (host/shared-read.js).
    liveSessions: async ({ fresh = false } = {}) => { r.asked.push(fresh); const l = fresh && r.fresh ? r.fresh : r.live; return l ? [l] : []; }, getContext: key => (key === `Claude:${r.tab.sessionId}` ? { cache: r.cache } : null),
    isBusy: () => r.busy, onChange: () => r.changes++, t: key => key, enterDelayMs: 1
  });
  r.warmFor = ms => { r.cache = { warm: true, expiresAt: clock + ms }; };
  r.poll = async (after = 0) => { clock += after; await r.keep.poll(); await tick(); };
  return r;
}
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
    ['typed since the turn ended: a draft is on the line', x => { x.lastInputAt = x.live.statusAt + 1; }],
    ['typed while the agent worked and left unsent: a draft from before the turn ended', x => { x.lastInputAt = x.live.statusAt - 500; x.draft = true; }],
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
  const sender = createSendText({ terminals: { getTabs: () => [r.tab], type: (id, data) => r.typed.push(data) }, liveSessions: async () => [r.live] });
  await r.keep.poll();
  assert.equal(typingInto.has('t1'), true, 'the tab is taken until the Enter');
  await assert.rejects(sender.typeLine('t1', 'hello'), /not ready/);
  await tick();
  assert.equal(typingInto.has('t1'), false);
  assert.deepEqual(r.typed, SENT, 'nothing of the other text went in');
  // A text of send-text.js takes the tab for its own Enter, and gives it back.
  r = rig();
  const sending = createSendText({ terminals: { getTabs: () => [r.tab], type: (id, data) => r.typed.push(data) }, liveSessions: async () => [r.live] }).typeLine('t1', 'hello');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(typingInto.has('t1'), true);
  await sending;
  assert.equal(typingInto.has('t1'), false);
  assert.deepEqual(r.typed, ['hello', '\r']);
  // Switched off before the Enter: the tab is given back.
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  await r.keep.poll();
  r.keep.set('t1', false);
  assert.equal(typingInto.has('t1'), false);
  await tick();
  assert.deepEqual(r.typed, ['keepWarm.prompt']);

  // ---------- typed into between the message and its Enter ----------
  r = rig();
  r.keep.set('t1', true);
  r.warmFor(MINUTE);
  clock += 0;
  await r.keep.poll();
  r.lastInputAt = clock + 1;
  await tick();
  assert.deepEqual(r.typed, ['keepWarm.prompt'], 'the line is the user\'s now: no Enter');
  await r.poll(5000);
  assert.equal(r.keep.isPinging('t1'), false);
  assert.equal(r.keep.isOn('t1'), true);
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
  // The user's typing counts the time anew.
  r = rig();
  r.keep.set('t1', true);
  await r.poll(MAX_QUIET_MS - MINUTE);
  r.lastInputAt = clock;
  r.live.statusAt = clock + 1;
  await r.poll(2 * MINUTE);
  assert.equal(r.keep.isOn('t1'), true);
  await r.poll(MAX_QUIET_MS);
  assert.equal(r.keep.isOn('t1'), false);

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

  // ---------- what autopilot.js tells it ----------
  const autopilot = createAutopilot({
    terminals: { getTabs: () => [], type: () => {}, setNote: () => {}, getLastInputAt: () => 0 },
    liveSessions: async () => [], getContext: () => null, getPrefs: () => ({ autoCompact: false }), t: key => key
  });
  assert.equal(autopilot.isRunning('t1'), false);

  Date.now = realNow;
  console.log('Keep warm: a message before the cache expires, only onto a free line, and not for ever OK');
})().catch(e => { Date.now = realNow; console.error(e); process.exit(1); });
