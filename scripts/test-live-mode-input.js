// Live Mode's talking back to a session (src/live-mode/input.js): a message goes at once into an idle session,
// waits for a working one, never lands on a line that may hold the user's own text or in a list of choices, and not
// at all into a session that runs outside AgentDeck's terminals; a prompt is answered only while it is still the one
// that was read out. The terminal is the rig of scripts/test-keep-warm.js: the real typing (host/send-text.js) and
// the real draft bookkeeping (host/typed.js) over a fake terminal and a fake live list.
const assert = require('node:assert/strict');
const { createInput, keysOf, REASONS, MAX_QUEUED, MAX_AGE_MS } = require('../src/live-mode/input');
const { createSendText, typingInto } = require('../src/host/send-text');
const { createTyped } = require('../src/host/typed');
const { HostError } = require('../src/host/errors');
const frames = require('../src/mesh/frames');

const ENTER = '\r', ESC = '\x1b', CTRL_C = '\x03', CTRL_U = '\x15';
const KEY = '|Claude:s1';
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// One tab with one session. r.input(data): the user's typing; r.say(event): the watcher's word; r.tick(): the
// queue's own timer fires.
function rig() {
  const r = {
    tab: { id: 't1', agent: 'Claude', sessionId: 's1', exited: false, agentOnly: true },
    live: { agent: 'Claude', id: 's1', status: 'idle', statusAt: 1000, subagents: [], term: 't1' },
    typed: [], closed: [], stopped: [], term: { lastInputAt: 0 }, timers: [], clock: 5_000_000, told: [], onType: null, asked: []
  };
  const { note, ...typed } = createTyped(() => r.term);
  r.input = data => note('t1', data);
  r.hasDraft = () => typed.hasDraft('t1');
  r.terminals = {
    getTabs: () => (r.tab ? [r.tab] : []),
    type: (id, data) => { r.typed.push(data); r.onType?.(data); },
    input: (id, data) => { note(id, data); r.typed.push(data); },
    close: id => { r.closed.push(id); return true; }, ...typed
  };
  const liveSessions = async ({ fresh = false } = {}) => { r.asked.push(fresh); return r.live ? [r.live] : []; };
  r.host = {
    liveSessions, terminals: r.terminals, sendText: createSendText({ terminals: r.terminals, liveSessions }),
    launch: { stopSession: async (agent, id) => { if (agent !== 'Claude') throw new HostError('stopUnsupported'); r.stopped.push(`${agent}:${id}`); return true; } }
  };
  // The short waits (between keys) pass by themselves; the queue's timer waits for r.tick().
  const setTimer = (fn, ms) => {
    if (ms <= 1) { setImmediate(fn); return () => {}; }
    const t = { fn, ms, off: false };
    r.timers.push(t);
    return () => { t.off = true; };
  };
  r.inp = createInput({ host: r.host, terminals: r.terminals, watcher: { on(fn) { r.say = fn; } }, now: () => r.clock, setTimer, keyDelayMs: 1 });
  r.inp.on(e => r.told.push(`${e.type} ${e.id}${e.reason ? ` ${e.reason}` : ''}`));
  r.tick = async (after = 5000) => {
    r.clock += after;
    const t = r.timers.filter(x => !x.off).pop();
    r.timers.length = 0;
    t?.fn();
    await new Promise(resolve => setTimeout(resolve, 480)); // past the Enter that follows a text (send-text.js)
  };
  r.reports = (status, more = {}) => { r.live = { ...r.live, status, statusAt: r.live.statusAt + 100, ...more }; };
  return r;
}

(async () => {
  // ---------- the keys ----------
  assert.deepEqual(keysOf(2), [{ name: '2', data: '2' }]);
  assert.deepEqual(keysOf('Enter'), [{ name: 'enter', data: ENTER }]);
  assert.deepEqual(keysOf(['down', 'down', 'enter']).map(k => k.data), ['\x1b[B', '\x1b[B', ENTER]);
  assert.deepEqual(keysOf({ index: 3, key: '3', label: 'No' }).map(k => k.data), ['3'], 'an option as answers.js gives it');
  assert.deepEqual([keysOf('yes')[0].data, keysOf('n')[0].data, keysOf('esc')[0].data, keysOf('shiftTab')[0].data], ['y', 'n', ESC, '\x1b[Z']);
  for (const bad of [0, 10, 'rm -rf', '', null, undefined, [], ['1', 'x'], {}, 1.5, new Array(13).fill('down')]) assert.equal(keysOf(bad), null, JSON.stringify(bad));

  // ---------- an idle session: at once ----------
  let r = rig();
  let out = await r.inp.send(KEY, '  Run the tests\n  and then\r\n\nreport back  ');
  assert.deepEqual(out, { ok: true, status: 'delivered', reason: '', message: '' });
  assert.deepEqual(r.typed, ['Run the tests and then report back', ENTER], 'one line - a line break inside would submit half - then Enter');
  assert.equal(r.hasDraft(), false, 'AgentDeck\'s own typing is no draft');
  assert.deepEqual(r.asked.slice(0, 1), [true], 'what the session does is asked anew');
  assert.deepEqual(r.inp.pending(), []);
  assert.deepEqual([(out = await r.inp.send(KEY, ' \n ')).status, out.reason], ['refused', 'empty']);
  assert.deepEqual([(out = await r.inp.send('nonsense', 'x')).status, out.reason, out.ok], ['refused', 'invalidSession', false]);
  assert.equal(out.message, REASONS.invalidSession);
  // By its parts as well as by its key.
  r.typed.length = 0;
  assert.equal((await r.inp.send({ agent: 'Claude', id: 's1' }, 'again')).status, 'delivered');
  assert.deepEqual(r.typed, ['again', ENTER]);

  // ---------- a working session: queued, sent when it is done, one a turn, in order ----------
  r = rig();
  r.reports('busy');
  out = await r.inp.send(KEY, 'first');
  assert.deepEqual([out.ok, out.status, out.reason, out.id], [true, 'queued', 'busy', 'q1']);
  assert.equal((await r.inp.send(KEY, 'second')).id, 'q2');
  assert.deepEqual(r.typed, []);
  assert.deepEqual(r.inp.pending(KEY).map(q => [q.id, q.key, q.text, q.reason]), [['q1', KEY, 'first', 'busy'], ['q2', KEY, 'second', 'busy']]);
  assert.deepEqual(r.inp.pending('|Claude:other'), []);
  await r.tick();
  assert.deepEqual(r.typed, [], 'still working: still waiting');
  r.reports('idle');
  // A third, given while two wait and the session is free: behind them.
  assert.deepEqual([(out = await r.inp.send(KEY, 'third')).status, out.id], ['queued', 'q3']);
  r.say({ type: 'finished', key: KEY });
  await new Promise(resolve => setTimeout(resolve, 480));
  assert.deepEqual(r.typed, ['first', ENTER], 'on the watcher\'s word, the oldest - and only that one: its turn is not reported yet');
  assert.deepEqual(r.told, ['delivered q1']);
  r.reports('busy');
  await r.tick();
  assert.deepEqual(r.typed, ['first', ENTER]);
  r.reports('idle');
  await r.tick();
  assert.deepEqual(r.typed, ['first', ENTER, 'second', ENTER], 'the next one on the queue\'s own timer');
  r.reports('waiting', { waitingFor: 'permission to run: npm test' });
  await r.tick();
  assert.deepEqual(r.inp.pending().map(q => [q.id, q.reason]), [['q3', 'waiting']], 'a queued message is not typed into a question');
  r.reports('idle');
  await r.tick();
  assert.deepEqual(r.typed.slice(-2), ['third', ENTER]);
  assert.deepEqual(r.told, ['delivered q1', 'delivered q2', 'delivered q3']);
  assert.deepEqual(r.inp.pending(), []);
  assert.equal(r.timers.filter(x => !x.off).length, 0, 'nothing waits: no timer');
  // Asked not to queue.
  r.reports('busy');
  assert.deepEqual([(out = await r.inp.send(KEY, 'now or never', { queue: false })).status, out.reason], ['refused', 'busy']);
  // No state reported yet (just started): it waits as well.
  r.reports('running');
  assert.deepEqual([(out = await r.inp.send(KEY, 'hello')).status, out.reason], ['queued', 'starting']);
  // AgentDeck is typing there already (keep-warm, the command centre).
  r.inp.cancel();
  r.reports('idle');
  typingInto.add('t1');
  try { assert.deepEqual([(out = await r.inp.send(KEY, 'wait your turn')).status, out.reason], ['queued', 'busy']); } finally { typingInto.delete('t1'); }

  // ---------- cancel ----------
  r = rig();
  r.reports('busy');
  await r.inp.send(KEY, 'a');
  await r.inp.send(KEY, 'b');
  await r.inp.send(KEY, 'c');
  assert.equal(r.inp.cancel('q2'), 1);
  assert.equal(r.inp.cancel('q2'), 0);
  assert.deepEqual(r.inp.pending().map(q => q.text), ['a', 'c']);
  assert.equal(r.inp.cancel(KEY), 2);
  assert.equal(r.inp.cancel('|Claude:other'), 0);
  await r.inp.send(KEY, 'd');
  assert.equal(r.inp.cancel(), 1);
  assert.deepEqual(r.told, ['dropped q2 cancelled', 'dropped q1 cancelled', 'dropped q3 cancelled', 'dropped q4 cancelled']);
  r.reports('idle');
  await r.tick();
  assert.deepEqual(r.typed, [], 'what was cancelled is not sent');
  // Too many, too old, and a session that ends.
  r.reports('busy');
  for (let i = 0; i < MAX_QUEUED; i++) assert.equal((await r.inp.send(KEY, `m${i}`)).status, 'queued');
  assert.deepEqual([(out = await r.inp.send(KEY, 'one too many')).status, out.reason], ['refused', 'queueFull']);
  r.told.length = 0;
  r.say({ type: 'gone', key: KEY });
  assert.equal(r.told.length, MAX_QUEUED);
  assert.ok(r.told.every(x => x.endsWith(' gone')));
  await r.inp.send(KEY, 'stale');
  r.told.length = 0;
  await r.tick(MAX_AGE_MS + 1000);
  assert.deepEqual(r.told.map(x => x.replace(/q\d+/, 'q')), ['dropped q expired']);
  await r.inp.send(KEY, 'left behind');
  r.live = null;
  r.told.length = 0;
  await r.tick();
  assert.deepEqual(r.told.map(x => x.replace(/q\d+/, 'q')), ['dropped q gone'], 'the session ended while the message waited');

  // ---------- the user's own text on the line ----------
  r = rig();
  r.input('half a thought');
  assert.equal(r.hasDraft(), true);
  out = await r.inp.send(KEY, 'from Live Mode');
  assert.deepEqual([out.ok, out.status, out.reason], [false, 'refused', 'draft']);
  assert.deepEqual(r.typed, [], 'nothing is typed onto a line that may hold the user\'s text');
  out = await r.inp.send(KEY, 'from Live Mode', { draft: 'queue' });
  assert.deepEqual([out.status, out.reason], ['queued', 'draft']);
  await r.tick();
  assert.deepEqual(r.typed, []);
  r.input(CTRL_C); // the user empties the line
  await r.tick();
  assert.deepEqual(r.typed, ['from Live Mode', ENTER], 'once the line is free');
  // The user said the line may go.
  r = rig();
  r.input('half a thought');
  out = await r.inp.send(KEY, 'instead', { draft: 'clear' });
  assert.equal(out.status, 'delivered');
  assert.deepEqual(r.typed, ['\x05', ...Array(8).fill(CTRL_U), 'instead', ENTER], 'emptied first, from its end and line by line');
  assert.equal(r.hasDraft(), false);
  // The agent stops between the text and its Enter: the text stays on the line, as a draft, and is said so.
  r = rig();
  r.onType = () => { r.live = null; };
  out = await r.inp.send(KEY, 'too late');
  assert.deepEqual([out.status, out.reason], ['refused', 'leftOnLine']);
  assert.deepEqual(r.typed, ['too late']);
  assert.equal(r.hasDraft(), true);

  // ---------- a session that waits on the user ----------
  r = rig();
  r.reports('waiting', { waitingFor: 'permission to run: npm test' });
  out = await r.inp.send(KEY, '2 more things');
  assert.deepEqual([out.status, out.reason], ['refused', 'waiting'], 'text typed into a list of choices would pick in it');
  assert.deepEqual(r.typed, []);
  assert.equal((await r.inp.send(KEY, 'the blue one', { whileWaiting: true })).reason, 'expectRequired', 'an answer names the prompt it answers');
  assert.equal((await r.inp.send(KEY, 'the blue one', { whileWaiting: true, expect: { waitingFor: 'permission to run: npm test', statusAt: r.live.statusAt } })).status, 'delivered', 'unless the caller says it is the answer');
  assert.deepEqual(r.typed, ['the blue one', ENTER]);

  // ---------- choose ----------
  r = rig();
  r.reports('waiting', { waitingFor: 'permission to run: npm test' });
  const expect = { waitingFor: 'permission to run: npm test', statusAt: r.live.statusAt };
  out = await r.inp.choose(KEY, 2, { expect });
  assert.deepEqual(out, { ok: true, status: 'delivered', reason: '', message: '', keys: ['2'] });
  assert.deepEqual(r.typed, ['2']);
  assert.equal(r.hasDraft(), false, 'not a person\'s typing');
  assert.equal((await r.inp.choose(KEY, ['down', 'enter'], { expect: ' permission to run:  npm test ' })).status, 'delivered', 'the text that was read out is enough');
  assert.deepEqual(r.typed, ['2', '\x1b[B', ENTER]);
  r.typed.length = 0;
  // Another prompt than the one read out: the same words asked anew, other words, no prompt at all.
  r.reports('waiting');
  out = await r.inp.choose(KEY, 1, { expect });
  assert.deepEqual([out.ok, out.status, out.reason, out.waitingFor], [false, 'refused', 'promptChanged', 'permission to run: npm test']);
  r.reports('waiting', { waitingFor: 'permission to run: git push' });
  assert.equal((await r.inp.choose(KEY, 1, { expect: 'permission to run: npm test' })).reason, 'promptChanged');
  assert.equal((await r.inp.choose(KEY, 1)).reason, 'expectRequired');
  assert.equal((await r.inp.choose(KEY, 'delete everything', { expect })).reason, 'invalidOption');
  r.reports('busy');
  assert.equal((await r.inp.choose(KEY, 1, { expect })).reason, 'notWaiting');
  r.reports('idle');
  assert.equal((await r.inp.choose(KEY, 'y', { force: true })).reason, 'notWaiting', 'forcing skips the comparison, never the state');
  assert.deepEqual(r.typed, [], 'a stale prompt gets no key');
  r.reports('waiting', { waitingFor: 'continue?' });
  assert.equal((await r.inp.choose(KEY, 'y', { force: true })).status, 'delivered');
  typingInto.add('t1');
  try { assert.equal((await r.inp.choose(KEY, 1, { force: true })).reason, 'busyTyping'); } finally { typingInto.delete('t1'); }
  assert.deepEqual(r.typed, ['y']);

  // ---------- interrupt ----------
  r = rig();
  assert.equal((await r.inp.interrupt(KEY)).reason, 'notBusy');
  r.reports('busy');
  assert.equal((await r.inp.interrupt(KEY)).status, 'delivered');
  r.reports('idle', { subagents: [{ working: true }] });
  assert.equal((await r.inp.interrupt(KEY)).status, 'delivered', 'a subagent at work is work');
  assert.deepEqual(r.typed, [ESC, ESC]);

  // ---------- a session that cannot be typed into ----------
  r = rig();
  r.tab = null;
  r.live.term = '';
  for (const [name, call] of [['send', () => r.inp.send(KEY, 'hello')], ['choose', () => r.inp.choose(KEY, 1, { force: true })], ['interrupt', () => r.inp.interrupt(KEY)]]) {
    out = await call();
    assert.deepEqual([out.ok, out.status, out.reason], [false, 'refused', 'noTerminal'], name);
    assert.match(out.message, /outside AgentDeck/);
  }
  // Its tab ended although the list still names it.
  r.tab = { id: 't1', agent: 'Claude', sessionId: 's1', exited: true, agentOnly: true };
  r.live.term = 't1';
  assert.equal((await r.inp.send(KEY, 'hello')).reason, 'noTerminal');
  r.live = null;
  assert.equal((await r.inp.send(KEY, 'hello')).reason, 'notRunning');
  assert.equal((await r.inp.choose(KEY, 1, { force: true })).reason, 'notRunning');
  assert.equal((await r.inp.interrupt(KEY)).reason, 'notRunning');
  assert.equal((await r.inp.stop(KEY)).reason, 'notRunning');
  assert.deepEqual(r.typed, []);

  // ---------- stop ----------
  r = rig();
  r.reports('busy');
  await r.inp.send(KEY, 'never sent');
  out = await r.inp.stop(KEY);
  assert.deepEqual([out.status, out.how], ['delivered', 'terminal']);
  assert.deepEqual(r.closed, ['t1']);
  assert.deepEqual(r.told, ['dropped q1 stopped'], 'what waited for it is dropped');
  // Outside AgentDeck's terminals: as the host can - Claude Code only.
  r.tab = null;
  r.live.term = '';
  out = await r.inp.stop(KEY);
  assert.deepEqual([out.status, out.how, r.stopped.join()], ['delivered', 'session', 'Claude:s1']);
  r.live = { agent: 'Codex', id: 'x1', status: 'busy', statusAt: 1, term: '' };
  out = await r.inp.stop('|Codex:x1');
  assert.deepEqual([out.status, out.reason, out.message], ['refused', 'stopUnsupported', 'Only Claude sessions can be stopped from here.']);

  // ---------- another computer ----------
  const TERM = '11111111-2222-4333-8444-555555555555';
  r = rig();
  const far = { online: true, live: [{ agent: 'Claude', id: 'r1', status: 'idle', statusAt: 10, subagents: [], term: TERM }], calls: [], sent: [], fail: null, down: null };
  const links = {
    online: () => far.online,
    call: async (node, method, params) => {
      far.calls.push([node, method, params]);
      if (far.fail?.[method]) throw Object.assign(new Error(far.fail[method]), { code: far.fail[method] });
      return method === 'live.list' ? far.live : true;
    },
    sendBinary: (node, data) => far.sent.push([node, frames.decode(data)]),
    on: (name, fn) => { if (name === 'link') far.down = node => fn({ node, up: false }); }
  };
  const FAR = 'n1|Claude:r1';
  r.inp = createInput({ host: r.host, links, terminals: r.terminals, now: () => r.clock, setTimer: (fn, ms) => { if (ms <= 1) { setImmediate(fn); return () => {}; } const t = { fn, off: false }; r.timers.push(t); return () => { t.off = true; }; }, keyDelayMs: 1 });
  const did = method => far.calls.filter(c => c[1] === method).map(c => c[2]);
  out = await r.inp.send(FAR, 'Deploy\nto staging');
  assert.equal(out.status, 'delivered');
  assert.deepEqual(did('terminals.send'), [{ id: TERM, text: 'Deploy to staging' }], 'that computer types it, into the session\'s terminal there');
  assert.deepEqual(r.typed, [], 'nothing typed here');
  // Working there, by its list or by its own word at the moment of typing.
  far.live[0].status = 'busy';
  assert.deepEqual([(out = await r.inp.send(FAR, 'then the docs')).status, out.reason], ['queued', 'busy']);
  far.live[0].status = 'idle';
  far.fail = { 'terminals.send': 'agentNotReady' };
  await r.tick();
  assert.deepEqual(r.inp.pending().map(q => q.reason), ['busy'], 'refused there as not ready: it waits on');
  far.fail = null;
  await r.tick();
  assert.deepEqual(did('terminals.send').at(-1), { id: TERM, text: 'then the docs' });
  assert.deepEqual(r.inp.pending(), []);
  // A waiting one, a prompt answered with a key: an input frame, after asking for that computer's terminals once.
  far.live[0] = { ...far.live[0], status: 'waiting', statusAt: 20, waitingFor: 'permission to run: npm publish' };
  assert.equal((await r.inp.send(FAR, 'yes please')).reason, 'waiting');
  out = await r.inp.choose(FAR, 1, { expect: { waitingFor: 'permission to run: npm publish', statusAt: 20 } });
  assert.equal(out.status, 'delivered');
  assert.deepEqual(far.sent, [['n1', { type: 'input', id: TERM, data: '1' }]]);
  assert.equal(did('terminals.list').length, 1);
  await r.inp.choose(FAR, 'esc', { force: true });
  assert.equal(did('terminals.list').length, 1, 'asked once a link');
  far.down('n1');
  await r.inp.choose(FAR, 'enter', { force: true });
  assert.equal(did('terminals.list').length, 2, 'and again after the link dropped');
  assert.equal((await r.inp.choose(FAR, 1, { expect: { waitingFor: 'permission to run: npm publish', statusAt: 19 } })).reason, 'promptChanged');
  far.live[0] = { ...far.live[0], status: 'busy' };
  far.sent.length = 0;
  assert.equal((await r.inp.interrupt(FAR)).status, 'delivered');
  assert.deepEqual(far.sent, [['n1', { type: 'input', id: TERM, data: ESC }]]);
  // Not in a terminal there; a stand-in for a terminal with no session; stop; offline.
  far.live = [{ agent: 'Claude', id: 'r1', status: 'idle', statusAt: 30, term: '' }, { agent: 'Codex', id: TERM, status: 'running', unlinked: true, term: TERM }];
  assert.equal((await r.inp.send(FAR, 'hello')).reason, 'noTerminal');
  assert.equal((await r.inp.send(`n1|Codex:${TERM}`, 'hello')).reason, 'notRunning', 'a terminal\'s stand-in is no session');
  out = await r.inp.stop(FAR);
  assert.deepEqual([out.status, out.how, did('sessions.stop').at(-1)], ['delivered', 'session', { agent: 'Claude', id: 'r1' }]);
  far.live[0].term = TERM;
  out = await r.inp.stop(FAR);
  assert.deepEqual([out.status, out.how, did('terminals.close').at(-1)], ['delivered', 'terminal', { id: TERM }]);
  far.fail = { 'terminals.send': 'offline' };
  assert.equal((await r.inp.send(FAR, 'hello')).reason, 'offline', 'the link went while it was sent');
  far.fail = { 'live.list': 'unknownMethod' };
  assert.deepEqual([(out = await r.inp.send(FAR, 'hello')).status, out.reason], ['refused', 'unknownMethod']);
  far.online = false;
  far.calls.length = 0;
  for (const call of [() => r.inp.send(FAR, 'hello'), () => r.inp.choose(FAR, 1, { force: true }), () => r.inp.interrupt(FAR), () => r.inp.stop(FAR)]) assert.equal((await call()).reason, 'offline');
  assert.deepEqual(far.calls, [], 'an offline computer is not asked');
  assert.equal((await createInput({ host: r.host, terminals: r.terminals }).send(FAR, 'hello')).reason, 'offline', 'no links at all');
  r.inp.dispose();

  console.log('Live Mode input: send (idle, queued behind a turn, drafts, questions, other computers), choose against a stale prompt, interrupt, stop, untypable sessions OK');
})().catch(e => { console.error(e); process.exit(1); });
