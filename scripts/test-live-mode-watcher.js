// Live Mode's watcher (src/live-mode/watcher.js): what the sessions of this computer and of the paired ones do, as
// events - a turn's end, a question, a start, an end - with the notifier's rules (src/notify.js; the builders are
// those of scripts/test-live-status.js): idle with a working subagent is busy, the sessions found at the first look
// are no news, a turn that goes on is not an answer, a quick turn is told by its newer status, and a session Live
// Mode started is found by its terminal.
const assert = require('node:assert/strict');
const { createWatcher, keyOf, parseKey, toRef } = require('../src/live-mode/watcher');

const sub = working => ({ id: working ? 'a-on' : 'a-off', at: 1, working, type: 'builder', description: '' });
const live = (status, subagents = [], more = {}) => ({ agent: 'Claude', id: 's1', cwd: 'C:/work/demo', pid: 100, status, statusAt: 1000, subagents, term: '', ...more });
const DEBOUNCE = 1000, STEP = 1500;

// A watcher over lists the test sets, with its own clock. look(next, after): one poll -> the events' short form.
function rig({ remote = null, first = [] } = {}) {
  const r = { clock: 1_000_000, list: first, remote, events: [], changes: 0, fail: false };
  r.w = createWatcher({
    liveSessions: async () => { if (r.fail) throw new Error('unreadable'); return r.list; },
    remoteLive: () => r.remote,
    sessionsData: node => (node
      ? { sessions: [{ agent: 'Claude', id: 'r1', cwd: '/srv/atlas', title: 'Remote task' }], registry: { projects: [{ name: 'Atlas', path: '/srv/atlas' }] } }
      : { sessions: [{ agent: 'Claude', id: 's1', cwd: 'C:\\work\\demo\\api', title: 'Demo task' }],
        registry: { projects: [{ name: 'Demo', path: 'C:\\work\\demo' }, { name: 'Elsewhere', path: 'C:\\work\\demo', node: 'n1' }] } }),
    now: () => r.clock, debounce: DEBOUNCE, interval: STEP
  });
  r.w.on(e => r.events.push(e));
  r.w.onChange(() => r.changes++);
  r.look = async (next, after = STEP) => {
    r.clock += after;
    if (next) r.list = next;
    return (await r.w.poll()).map(e => `${e.type}${e.what ? `:${e.what}` : ''}${e.quick ? ':quick' : ''} ${e.key}`);
  };
  return r;
}

(async () => {
  // ---------- the names ----------
  assert.equal(keyOf('', 'Claude', 's1'), '|Claude:s1');
  assert.deepEqual(parseKey('n1|Codex:a:b'), { node: 'n1', agent: 'Codex', id: 'a:b' }, 'a session id may hold a colon');
  assert.equal(parseKey('Claude:s1'), null);
  assert.equal(toRef({ agent: 'Claude', id: 's1' }).key, '|Claude:s1');
  assert.equal(toRef('n1|Claude:s1').node, 'n1');
  assert.equal(toRef({ key: 'n1|Claude:s1' }).id, 's1');
  assert.equal(toRef({ agent: 'Claude' }), null);
  assert.equal(toRef(null), null);

  // ---------- the first look is where things stand ----------
  let r = rig({ first: [live('busy'), live('waiting', [], { id: 's2', waitingFor: 'permission to run: npm test' }), live('idle', [], { id: 's3', cwd: 'D:/tmp/loose' })] });
  assert.deepEqual(await r.look(), [], 'sessions already there are no news');
  let snap = r.w.snapshot();
  assert.deepEqual(snap.map(x => `${x.status} ${x.key}`), ['waiting |Claude:s2', 'busy |Claude:s1', 'idle |Claude:s3'], 'waiting first, then working');
  assert.ok(snap.every(x => x.unheard === false), 'nothing to hear at the start');
  assert.equal(snap[0].waitingFor, 'permission to run: npm test');
  assert.deepEqual([snap[1].title, snap[1].project], ['Demo task', 'Demo'], 'the title of the scan, the project the folder is in');
  assert.deepEqual([snap[2].title, snap[2].project], ['s3', 'loose'], 'unknown to the scan: the id and the folder');
  assert.equal(r.changes, 1);

  // ---------- a turn ends ----------
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 2000 })]), [], 'not told at once: it may go on by itself');
  assert.equal(r.w.get('|Claude:s1').unheard, false);
  assert.deepEqual(await r.look(), ['finished |Claude:s1', 'gone |Claude:s2', 'gone |Claude:s3'], 'told once it stayed idle; the others missed two looks');
  const e = r.events.find(x => x.type === 'finished');
  assert.deepEqual({ ...e, at: 0 }, { type: 'finished', key: '|Claude:s1', node: '', agent: 'Claude', id: 's1', term: '', project: 'Demo', title: 'Demo task', at: 0 });
  assert.equal(e.at, r.clock);
  assert.equal(r.w.get('|Claude:s1').unheard, true);
  assert.deepEqual(await r.look(), [], 'once');
  assert.equal(r.w.markHeard('|Claude:s1'), true);
  assert.equal(r.w.markHeard('|Claude:s1'), false);
  assert.equal(r.w.get({ agent: 'Claude', id: 's1' }).unheard, false);
  assert.equal(r.w.markHeard('|Claude:nope'), false);

  // ---------- a turn begins; one that flaps is one turn ----------
  assert.deepEqual(await r.look([live('busy', [], { statusAt: 3000 })]), ['started:turn |Claude:s1']);
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 3100 })], 400), []);
  assert.deepEqual(await r.look([live('busy', [], { statusAt: 3200 })], 400), [], 'working again before the end was told: neither an answer nor a new turn');
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 3300 })], 400), []);
  assert.deepEqual(await r.look(null, DEBOUNCE), ['finished |Claude:s1']);
  // Working again: what was not heard is no longer the last word.
  await r.look([live('busy', [], { statusAt: 3400 })]);
  assert.equal(r.w.get('|Claude:s1').unheard, false);
  await r.look([live('idle', [], { statusAt: 3500 })]);
  await r.look();

  // ---------- a quick turn, between two looks ----------
  r.events.length = 0;
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 4000 })]), [], 'a newer status on a session seen idle: a turn passed - told after the same wait');
  assert.deepEqual(await r.look(), ['finished:quick |Claude:s1']);
  assert.deepEqual(await r.look(), []);
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 4500, hasBackgroundShell: true })]), []);
  assert.deepEqual(await r.look(), [], 'a background shell that started rewrote the status: no turn');
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 4500, hasBackgroundShell: true })]), [], 'the same status: nothing');

  // ---------- subagents ----------
  r = rig({ first: [live('busy')] });
  await r.look();
  assert.deepEqual(await r.look([live('idle', [sub(true)], { statusAt: 2000 })]), []);
  assert.deepEqual(await r.look(null, 60000), [], 'the turn is over, the work is not');
  assert.equal(r.w.get('|Claude:s1').status, 'busy');
  assert.deepEqual(await r.look([live('idle', [sub(false)], { statusAt: 2000 })]), []);
  assert.deepEqual(await r.look(), ['finished |Claude:s1'], 'told when the last subagent stopped');
  // A subagent started by a session seen idle.
  assert.deepEqual(await r.look([live('idle', [sub(true)], { statusAt: 2000 })]), ['started:turn |Claude:s1']);
  await r.look([live('idle', [sub(false)], { statusAt: 2000 })]);
  assert.deepEqual(await r.look(), ['finished |Claude:s1']);

  // ---------- blocked on the user ----------
  r.events.length = 0;
  assert.deepEqual(await r.look([live('waiting', [sub(true)], { statusAt: 5000, waitingFor: 'permission to run: npm run build' })]), ['waiting |Claude:s1'], 'at once, whatever its subagents do');
  assert.equal(r.events.at(-1).waitingFor, 'permission to run: npm run build');
  assert.deepEqual([r.w.get('|Claude:s1').status, r.w.get('|Claude:s1').unheard, r.w.get('|Claude:s1').waitingFor], ['waiting', true, 'permission to run: npm run build']);
  assert.deepEqual(await r.look(), [], 'the same question once');
  assert.deepEqual(await r.look([live('waiting', [], { statusAt: 5600, waitingFor: 'permission to run: npm run build' })]), ['waiting |Claude:s1'], 'the same words asked anew is another question');
  assert.deepEqual(await r.look([live('waiting', [], { statusAt: 5600, waitingFor: 'a question' })]), ['waiting |Claude:s1'], 'another text is another question');
  assert.deepEqual(await r.look([live('busy', [], { statusAt: 5700 })]), ['started:turn |Claude:s1']);
  assert.equal(r.w.get('|Claude:s1').unheard, false, 'answered: nothing left to hear');
  // From working to a question with no idle in between, and a question answered and done between two looks.
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 5800 })], 300), []);
  assert.deepEqual(await r.look([live('waiting', [], { statusAt: 5900, waitingFor: 'q' })], 300), ['waiting |Claude:s1'], 'the question, not an answer');
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 6000 })]), []);
  assert.deepEqual(await r.look(), ['finished:quick |Claude:s1']);

  // ---------- sessions that come and go ----------
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 6000 }), live('running', [], { id: 's4', statusAt: 0 })]), ['started:session |Claude:s4']);
  assert.equal(r.w.get('|Claude:s4').status, 'idle', 'no state yet shows as not working');
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 6000 }), live('idle', [], { id: 's4', statusAt: 7000 })]), [], 'its first state is no turn');
  assert.deepEqual(await r.look(), []);
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 6000 }), live('waiting', [], { id: 's5', waitingFor: 'trust this folder?' })]),
    ['started:session |Claude:s5', 'waiting |Claude:s5'], 'a new one that asks at once');
  assert.deepEqual(await r.look(), ['gone |Claude:s4'], 'gone after two looks without it');
  assert.equal(r.w.get('|Claude:s4'), null);
  r.fail = true;
  assert.deepEqual(await r.look([]), [], 'a list that could not be read is no look at all');
  assert.deepEqual(await r.look(), []);
  assert.equal(r.w.snapshot().length, 2);
  r.fail = false;
  assert.deepEqual(await r.look([live('idle', [], { statusAt: 6000 }), null, { agent: 'Claude' }, { agent: 'Codex', id: 't-loose', status: 'running', unlinked: true, term: 't-loose' }]), [],
    'a terminal with no session yet, and rubbish, are not sessions');
  assert.deepEqual(await r.look(), ['gone |Claude:s5']);

  // ---------- other computers ----------
  const there = (status, more = {}) => ({ agent: 'Claude', id: 'r1', cwd: '/srv/atlas/web', status, statusAt: 100, subagents: [], term: 'term-r1', ...more });
  r = rig({ remote: new Map([['n1', [there('busy')]]]), first: [live('idle')] });
  assert.deepEqual(await r.look(), [], 'a computer\'s first list is where things stand there');
  snap = r.w.snapshot();
  assert.deepEqual(snap.map(x => x.key), ['n1|Claude:r1', '|Claude:s1']);
  assert.deepEqual([snap[0].node, snap[0].term, snap[0].title, snap[0].project], ['n1', 'term-r1', 'Remote task', 'Atlas']);
  assert.equal(snap[1].project, 'Demo', 'another computer\'s project in the same folder name is not this session\'s');
  r.remote = new Map([['n1', [there('idle', { statusAt: 200 })]]]);
  await r.look();
  assert.deepEqual(await r.look(), ['finished n1|Claude:r1']);
  assert.deepEqual([r.events.at(-1).node, r.events.at(-1).id, r.events.at(-1).project], ['n1', 'r1', 'Atlas']);
  r.remote = [{ node: 'n1', live: [there('waiting', { statusAt: 300, waitingFor: 'permission to edit' })] }, { node: 'n2', live: undefined }];
  assert.deepEqual(await r.look(), ['waiting n1|Claude:r1'], 'the lists as pairs or as objects; a computer with no list yet is not there');
  // Offline: its sessions leave without a word, and are where things stand again when it is back.
  r.remote = new Map();
  assert.deepEqual(await r.look(), []);
  assert.deepEqual(r.w.snapshot().map(x => x.key), ['|Claude:s1']);
  assert.deepEqual(await r.look(), [], 'not gone: not known');
  r.remote = new Map([['n1', [there('waiting', { statusAt: 300, waitingFor: 'permission to edit' })]]]);
  assert.deepEqual(await r.look(), [], 'back: a first look again');
  assert.equal(r.w.get('n1|Claude:r1').unheard, false);
  r.remote = () => { throw new Error('no'); };
  r.w = null;

  // ---------- a session Live Mode started, found by its terminal ----------
  r = rig({ first: [live('idle')] });
  await r.look();
  const found = r.w.track('term-9', { timeout: 60000 });
  assert.equal(r.w.track('term-9'), found, 'asked twice, one answer');
  let got;
  found.then(v => { got = v; });
  await r.look([live('idle'), { agent: 'Codex', id: 'term-9', status: 'running', unlinked: true, term: 'term-9' }]);
  assert.equal(got, undefined, 'the terminal\'s stand-in is not its session');
  assert.deepEqual(await r.look([live('idle'), live('busy', [], { id: 'new-1', term: 'term-9', cwd: 'C:/work/demo' })]), ['started:session |Claude:new-1']);
  await Promise.resolve();
  assert.deepEqual(got, { key: '|Claude:new-1', node: '', agent: 'Claude', id: 'new-1', term: 'term-9', project: 'Demo', title: 'new-1' });
  assert.deepEqual(await r.w.track('term-9'), got, 'known already: at once');
  // Nothing reports the terminal in time.
  const never = r.w.track('term-x', { timeout: 5000 });
  await r.look(null, 4000);
  let late = 'pending';
  never.then(v => { late = v; });
  await Promise.resolve();
  assert.equal(late, 'pending');
  await r.look(null, 2000);
  assert.equal(await never, null);
  const given = r.w.track('term-y');
  given.cancel();
  assert.equal(await given, null);
  assert.equal(await r.w.track(''), null);
  // On another computer, and at a watcher's very first look: its start is told although everything else is not.
  r = rig({ remote: new Map([['n1', []]]) });
  const far = r.w.track('term-r2', { node: 'n1' });
  r.remote = new Map([['n1', [there('idle', { id: 'r2', term: 'term-r2' }), there('busy')]]]);
  assert.deepEqual(await r.look(), ['started:session n1|Claude:r2']);
  assert.equal((await far).key, 'n1|Claude:r2');

  // ---------- the timer ----------
  const timers = [];
  let stopped = 0, looks = 0;
  const w = createWatcher({ liveSessions: async () => { looks++; return []; }, setTimer: (fn, ms) => { timers.push({ fn, ms }); return () => stopped++; }, interval: 700 });
  w.start();
  w.start();
  assert.equal(w.isRunning(), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([looks, timers.length, timers[0].ms], [1, 1, 700], 'a look at once, the next one after the interval');
  timers[0].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([looks, timers.length], [2, 2]);
  const open = w.track('term-z');
  w.stop();
  assert.equal(stopped, 1);
  assert.equal(await open, null, 'stopping gives up what was waited for');
  timers[1].fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(looks, 2, 'no look after the stop');
  // A listener that throws does not stop the others; off() takes one away.
  r = rig({ first: [] });
  const heard = [];
  const bad = () => { throw new Error('listener'); };
  const quiet = console.error;
  console.error = () => {};
  try {
    r.w.on(bad);
    const off = r.w.on(x => heard.push(x.type));
    await r.look();
    await r.look([live('idle')]);
    assert.deepEqual(heard, ['started']);
    off();
    r.w.off(bad);
    await r.look([live('busy')]);
    assert.deepEqual(heard, ['started']);
  } finally { console.error = quiet; }

  console.log('Live Mode watcher: turns, quick turns, subagents, questions, a quiet first look, other computers, unheard marks and terminals linked to their sessions OK');
})().catch(e => { console.error(e); process.exit(1); });
