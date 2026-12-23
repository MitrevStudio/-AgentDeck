// Live Mode's screen (src/live-mode-view.js, live-mode-stage.js) in the real manager page, in a real Chromium, with
// fixture IPC in place of the preload: entering and leaving (the button, Ctrl+Shift+L, Esc, End), the states, the wave
// drawing from level events, the lines said, the strip, the nine views of the stage and what their buttons send back,
// text that looks like HTML staying text, "not connected" when main gives no answer, and the view rebuilding itself
// from state() after a reload. Screenshots of the dark and the light theme go to .tmp/live-mode-ui-review.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const testTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-ui-'));
  env.AGENTDECK_UI_TEST_TMP = testTemp;
  const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', windowsHide: true, timeout: 90000 });
  const resolved = path.resolve(testTemp);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('agentdeck-live-ui-'));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..'), src = path.join(root, 'src');
const temp = process.env.AGENTDECK_UI_TEST_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-ui-'));
const screenshots = path.join(root, '.tmp', 'live-mode-ui-review');
app.setPath('userData', path.join(temp, 'profile'));

// What main would answer. ?bridge=none: a page with no window.liveMode at all; ?bridge=silent: one whose main has no
// Live Mode yet (every call rejects, as ipcRenderer.invoke does with no handler); ?bridge=running: a conversation
// already on in main (a reloaded page).
const FIXTURE = `(() => {
  const now = Date.now();
  const mode = new URLSearchParams(location.search).get('bridge') || 'ok';
  const fx = { cbs: {}, mode, calls: [], listener: null, startAnswer: { ok: true }, actionAnswer: { ok: true, handled: true }, textAnswer: { ok: true }, snap: null, emit(ev) { fx.listener && fx.listener(ev); } };
  const later = fn => (...args) => new Promise(resolve => setTimeout(() => resolve(fn(...args)), 1));
  const bridge = handlers => new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? cb => { fx.cbs[name] = cb; } : later(handlers[name] || (() => null))) });
  window.manager = bridge({
    getData: () => ({ agents: ['Claude'], registry: { order: 'activity', groups: [], projects: [{ name: 'agentdeck', path: 'C:/work/agentdeck' }] }, sessions: [] }),
    getLive: () => [], getNodes: () => [], getGit: () => ({ dirs: {}, repos: {} }), getUsage: () => null, getLimits: () => ({ providers: {} }), getResources: () => null
  });
  window.terminals = bridge({ getWorkspace: () => ({ activeSpace: '', spaces: {}, tabs: {}, terminals: [] }), getForwards: () => [] });
  window.terminals.input = () => {}; window.terminals.resize = () => {};
  window.prefs = { language: 'en', themeId: 'dark', resolvedTheme: 'dark', terminalFontSizes: [12, 14, 16], terminalFontSize: 14, agentLoad: true, onChanged() {} };
  fx.sessions = [
    { key: '|Claude:s1', node: '', agent: 'Claude', id: 's1', project: 'agentdeck', title: 'Polish the manager UI', status: 'idle', unheard: true },
    { key: '|Claude:s2', node: '', agent: 'Claude', id: 's2', project: 'demo-web', title: 'Orchestrate the B1 batch', status: 'busy', unheard: false },
    { key: 'node-a|Codex:s3', node: 'node-a', agent: 'Codex', id: 's3', project: 'docs', title: 'Write the release notes', status: 'waiting', waitingFor: 'Allow: npm run test:themes', unheard: false },
    { key: '|Claude:s4', node: '', agent: 'Claude', id: 's4', project: 'demo-ws', title: '<img src=x onerror=window.pwned=1>', status: 'idle', unheard: false }
  ];
  if (mode === 'running') fx.snap = {
    state: { state: 'live', muted: true, startedAt: now - 125000, seconds: 125 },
    transcript: [{ who: 'user', id: 'u1', text: 'What is waiting on me?', final: true }, { who: 'assistant', id: 'a1', text: 'One session: the release notes.', final: true }],
    activity: [{ id: 't1', at: now - 4000, kind: 'tool', status: 'done', title: 'list_sessions' }],
    sessions: fx.sessions,
    views: [{ id: 'n1', view: 'notice', props: { tone: 'warn', text: 'Write the release notes is waiting on you' } }]
  };
  const call = (name, answer) => (...args) => {
    fx.calls.push([name, ...args]);
    return mode === 'silent' ? Promise.reject(new Error("No handler registered for 'livemode:" + name + "'")) : new Promise(resolve => setTimeout(() => resolve(answer()), 1));
  };
  if (mode !== 'none') window.liveMode = {
    start: call('start', () => fx.startAnswer), stop: call('stop', () => true), mute: call('mute', () => true), state: call('state', () => fx.snap),
    action: call('action', () => fx.actionAnswer), text: call('text', () => fx.textAnswer), onEvent(cb) { fx.listener = cb; }
  };
  window.fx = fx;
})();
`;

const ANSWER = ['# Tests pass', '', 'All **three** suites are green. See `npm run test:themes`.', '', '- the light theme', '- the dark theme', '',
  '| Suite | Time |', '| --- | --- |', '| themes | 0.4 s |', '', '```', "const html = '<b>not markup</b>';", '```', '',
  '![shot](https://example.invalid/pixel.png) and [the log](https://example.invalid/log) <script>window.pwned = 2</script>'].join('\n');

app.whenReady().then(async () => {
  fs.mkdirSync(screenshots, { recursive: true });
  const fixtureFile = path.join(temp, 'fixture.js');
  fs.writeFileSync(fixtureFile, FIXTURE);
  const html = fs.readFileSync(path.join(src, 'index.html'), 'utf8')
    .replace('<head>', `<head><base href="${pathToFileURL(src + path.sep).href}">`)
    .replace('<script src="i18n.js"></script>', `<script src="${pathToFileURL(fixtureFile).href}"></script><script src="i18n.js"></script>`);
  const file = path.join(temp, 'index.html'); fs.writeFileSync(file, html);
  const win = new BrowserWindow({ width: 1320, height: 880, show: false, webPreferences: { contextIsolation: true, backgroundThrottling: false, offscreen: true } });
  const errors = [];
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  const evaluate = code => Promise.race([win.webContents.executeJavaScript(code).catch(error => { throw new Error(error.message + ' In: ' + code); }),
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('No answer from the page: ' + code)), 10000))]);
  const settle = (ms = 60) => evaluate(`new Promise(r => setTimeout(r, ${ms}))`);
  const click = async selector => { await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); await settle(); };
  const emit = async (...events) => { await evaluate(`${JSON.stringify(events)}.forEach(ev => fx.emit(ev)); 0`); await settle(30); };
  const key = async (code, init = {}, target = 'document.body') => {
    await evaluate(`${target}.dispatchEvent(new KeyboardEvent('keydown', { code: ${JSON.stringify(code)}, key: ${JSON.stringify(init.key || code)}, bubbles: true, cancelable: true, ctrlKey: ${Boolean(init.ctrl)}, shiftKey: ${Boolean(init.shift)} })); 0`);
    await settle();
  };
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const calls = name => evaluate(`fx.calls.filter(c => c[0] === ${JSON.stringify(name)}).map(c => c.slice(1))`);
  const capture = async name => {
    await settle(350);
    let bitmap;
    try { bitmap = await win.webContents.capturePage(); }
    catch (error) {
      if (!String(error).includes('UnknownVizError')) throw error;
      await settle(); bitmap = await win.webContents.capturePage();
    }
    fs.writeFileSync(path.join(screenshots, name + '.png'), bitmap.toPNG());
  };
  // The machine's own "reduce motion" setting must not decide what is tested: the page is told which one it has.
  win.webContents.debugger.attach();
  const motion = async reduce => {
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] });
    await settle(120);
  };
  const load = async bridge => { await win.loadFile(file, { search: `bridge=${bridge}` }); await settle(400); };
  const show = (view, mode) => emit({ type: 'view', op: 'show', mode, view });
  const shown = () => evaluate("[...document.querySelectorAll('#lmCards .lm-card')].map(c => c.dataset.id)");
  // How much of the wave's canvas is drawn at all.
  const inked = () => evaluate("(() => { const c = $('lmWave'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 24) n++; return n; })()");

  // ---------- at rest ----------
  await load('ok');
  await motion(false);
  assert.equal(await evaluate("$('liveModeView').hidden"), true, 'the view is not there until it is asked for');
  assert.equal(await evaluate("$('liveModeBtn').querySelector('svg') !== null && $('liveModeBtn').getAttribute('aria-pressed')"), 'false');
  assert.equal(await evaluate("$('liveModeBtn').title || $('liveModeBtn').dataset.tip"), 'Live Mode: talk with AgentDeck and run all of it by voice (Ctrl+Shift+L)');
  assert.deepEqual(await calls('start'), [], 'nothing starts by itself');
  assert.deepEqual(await calls('state'), [[]], 'the page asks once whether a conversation is already on');

  // ---------- entering ----------
  await click('#liveModeBtn');
  assert.equal(await evaluate("document.body.classList.contains('live-mode-open') && !$('liveModeView').hidden"), true);
  assert.deepEqual(await evaluate("['main', 'footer.status'].map(s => getComputedStyle(document.querySelector(s)).display)"), ['none', 'none'], 'the whole window is the view');
  assert.equal(await evaluate("$('liveModeBtn').getAttribute('aria-pressed')"), 'true');
  assert.deepEqual(await calls('start'), [[]]);
  assert.equal(await text('#lmState'), 'Connecting…');
  assert.equal(await evaluate("$('lmMute').disabled && $('lmClock').hidden"), true, 'nothing to mute and no clock before the conversation is on');
  await emit({ type: 'state', state: 'live', muted: false, startedAt: Date.now() - 65000, seconds: 65 });
  assert.equal(await text('#lmState'), 'Listening');
  assert.match(await text('#lmClock'), /^1:0[5-7]$/);
  assert.equal(await evaluate("$('liveModeView').dataset.state"), 'listening');

  // ---------- the wave ----------
  const quiet = await inked();
  assert.ok(quiet > 200, `the resting rings are drawn (${quiet} px)`);
  const bands = Array.from({ length: 24 }, (_v, i) => 0.25 + 0.7 * Math.abs(Math.sin(i * 0.9)));
  for (let i = 0; i < 12; i++) { await emit({ type: 'levels', mic: 0.02, out: 0.6, micBands: [], outBands: bands }); }
  assert.equal(await text('#lmState'), 'Speaking', 'the assistant is heard: the state says so');
  const loud = await inked();
  assert.ok(loud > quiet * 1.3, `the assistant's ring grows with its voice (${quiet} -> ${loud} px)`);
  assert.equal(await evaluate("$('lmWave').width === Math.round($('lmWave').clientWidth * devicePixelRatio)"), true, 'the canvas has the screen\'s pixels');
  await settle(700); await emit({ type: 'levels', mic: 0, out: 0 });
  assert.equal(await text('#lmState'), 'Listening', 'and back when the voice stops');
  // Reduced motion: the rings still follow the voices (they say who is talking), but at rest nothing moves - no
  // breathing, no light going round.
  await motion(true);
  await settle(900);
  const rest1 = await inked(); await settle(400); const rest2 = await inked();
  assert.equal(rest2, rest1, 'at rest the wave does not move with reduced motion');
  for (let i = 0; i < 12; i++) { await emit({ type: 'levels', mic: 0.7, out: 0.7, micBands: bands, outBands: bands }); }
  const voiced = await inked();
  assert.ok(voiced > rest1 * 1.3, `with reduced motion the rings still follow the voices (${rest1} -> ${voiced} px)`);
  assert.equal(await text('#lmState'), 'Speaking', 'the state is still told in words');
  await capture('live-mode-reduced-motion');
  await motion(false);
  await settle(700); await emit({ type: 'levels', mic: 0, out: 0 });

  // ---------- the lines said ----------
  await emit({ type: 'transcript', who: 'user', id: 'u1', delta: 'What is waiting ', final: false }, { type: 'transcript', who: 'user', id: 'u1', delta: 'on me?', final: true },
    { type: 'transcript', who: 'assistant', id: 'a1', delta: 'One session <img src=x onerror=window.pwned=3>', final: false });
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmLines .lm-line')].map(l => [l.classList.contains('user') ? 'user' : 'assistant', l.querySelector('.lm-text').textContent, l.classList.contains('open')])"),
    [['user', 'What is waiting on me?', false], ['assistant', 'One session <img src=x onerror=window.pwned=3>', true]]);
  for (let i = 0; i < 14; i++) await emit({ type: 'transcript', who: 'assistant', id: 'b' + i, delta: 'Line ' + i, final: true });
  assert.equal(await evaluate("document.querySelectorAll('#lmLines .lm-line').length"), 8, 'only the last few lines stay');

  // ---------- the strip ----------
  await emit({ type: 'sessions', items: await evaluate('fx.sessions') });
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmSessions .lm-sess')].map(r => r.dataset.key)"), ['node-a|Codex:s3', '|Claude:s1', '|Claude:s2', '|Claude:s4'],
    'waiting on you first, then the unheard answer, then the working ones');
  assert.equal(await evaluate("document.querySelector('#lmSessions .lm-sess.unheard .lm-unheard').textContent"), 'An answer you have not heard yet');
  assert.equal(await text('#lmSessions .lm-sess .lm-sess-sub'), 'Allow: npm run test:themes');
  assert.equal(await text('#lmSessCount'), '4');
  await click('#lmSessions .lm-sess[data-key="|Claude:s2"]');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'sessions', action: 'focus', value: '|Claude:s2' }]);
  await emit({ type: 'activity', id: 't1', at: Date.now(), kind: 'tool', status: 'running', title: 'start_session', detail: 'agentdeck' });
  assert.equal(await text('#lmState'), 'Working…');
  await emit({ type: 'activity', id: 't2', at: Date.now(), kind: 'tool', status: 'needs-confirm', title: 'git_push', detail: 'agentdeck' },
    { type: 'activity', id: 't1', at: Date.now(), kind: 'tool', status: 'done', title: 'start_session', detail: 'agentdeck' },
    { type: 'activity', id: 't3', at: Date.now(), kind: 'tool', status: 'failed', title: 'read_session', detail: 'No such session' }, { type: 'activity', id: 't4', status: 'exploded', title: 'x' });
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmActivity .lm-act')].map(r => [r.querySelector('.lm-act-title').textContent, r.querySelector('.lm-act-sub').textContent])"),
    [['read_session', 'failed · No such session'], ['git_push', 'waiting for your answer · agentdeck'], ['start_session', 'done · agentdeck']], 'a call changes in place as it ends, the newest on top');

  // ---------- the stage ----------
  assert.equal(await evaluate("$('lmStageEmpty').hidden"), false);
  await show({ id: 'x1', view: 'iframe', props: { src: 'https://example.invalid' } });
  await show({ id: 'x2', view: 'notice', props: {} });
  assert.deepEqual(await shown(), [], 'an unknown view, or one without what it needs, is nothing');
  await show({ id: 'a1', view: 'answer_card', props: { sessionKey: '|Claude:s1' }, data: { title: 'Polish the manager UI', project: 'agentdeck', agent: 'Claude', markdown: ANSWER } });
  assert.equal(await evaluate("$('lmStageEmpty').hidden"), true);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmCards .lm-md > *')].map(n => n.tagName)"), ['H3', 'P', 'UL', 'DIV', 'PRE', 'P']);
  assert.equal(await text('#lmCards .lm-md pre'), "const html = '<b>not markup</b>';");
  assert.equal(await text('#lmCards .lm-md > p:last-child'), 'shot and the log (https://example.invalid/log) <script>window.pwned = 2</script>');
  assert.equal(await evaluate("document.querySelectorAll('#liveModeView img, #liveModeView a, #liveModeView script, #liveModeView iframe, #liveModeView [onerror], #liveModeView [href], #liveModeView [src]').length"), 0,
    'what a session or the model wrote makes no image, link, script or frame');
  assert.equal(await evaluate('window.pwned'), undefined);
  await click('#lmCards [data-id="a1"] .lm-card-foot .btn');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'a1', action: 'open', value: '|Claude:s1' }]);
  // The picture of an answer being told: both voices fed while it is taken.
  await evaluate(`fx.pump = setInterval(() => { const t = performance.now() / 160; fx.emit({ type: 'levels', mic: 0.12 + 0.1 * Math.sin(t / 3), out: 0.5 + 0.3 * Math.sin(t),
    micBands: Array.from({ length: 24 }, (_v, i) => 0.3 + 0.3 * Math.abs(Math.sin(i * 1.7 + t))), outBands: Array.from({ length: 24 }, (_v, i) => 0.3 + 0.65 * Math.abs(Math.sin(i * 0.8 + t))) }); }, 33); 0`);
  await capture('live-mode-answer');
  await evaluate("document.documentElement.dataset.theme = 'light'; 0"); await capture('live-mode-answer-light');
  await evaluate("document.documentElement.dataset.theme = 'dark'; clearInterval(fx.pump); 0"); await settle(700); await emit({ type: 'levels', mic: 0, out: 0 });

  await show({ id: 'c1', view: 'confirm', props: { confirmationId: 'c1', text: 'Run the tests?' }, data: { text: 'Push agentdeck?', detail: 'feat/ui → origin/feat/ui, 2 commits' } }, 'add');
  assert.equal(await text('#lmCards [data-id="c1"] .lm-prompt'), 'Push agentdeck?', "a confirm card says the app's words");
  await show({ id: 'q1', view: 'choice', props: { prompt: 'Merge or rebase?', options: [{ id: 'merge', label: 'Merge', hint: 'one merge commit' }, { label: 'Rebase' }, { id: 'no', label: '<b>Neither</b>' }] } });
  assert.deepEqual(await shown(), ['q1', 'c1'], 'a new card takes the stage, but never from a question still waiting for a yes');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmCards [data-id=q1] .lm-option')].map(b => [b.querySelector('kbd').textContent, b.querySelector('.lm-option-label').textContent])"),
    [['1', 'Merge'], ['2', 'Rebase'], ['3', '<b>Neither</b>']]);
  await capture('live-mode-dark');
  await evaluate("document.documentElement.dataset.theme = 'light'; 0"); await capture('live-mode-light');
  await evaluate("document.documentElement.dataset.theme = 'dark'; 0"); await settle();
  await key('Digit2');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'q1', action: 'choose', value: '2' }], 'the option with no id answers by its place');
  assert.equal(await evaluate("[...document.querySelectorAll('#lmCards [data-id=q1] .lm-option')].every(b => b.disabled) && document.querySelector('#lmCards [data-id=q1] .lm-option.on .lm-option-label').textContent"), 'Rebase');
  await key('Digit1');
  assert.equal((await calls('action')).filter(c => c[0].action === 'choose').length, 1, 'a question is answered once');
  await click('#lmCards [data-id="c1"] .btn.danger-solid');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'c1', action: 'yes', value: 'c1' }]);
  assert.equal(await text('#lmCards [data-id="c1"] .lm-result'), 'Confirmed');
  await emit({ type: 'view', op: 'update', view: { id: 'c1', data: { state: 'expired' } } });
  assert.equal(await text('#lmCards [data-id="c1"] .lm-result'), 'Not answered in time - ask again', "main's word about a confirmation is the last one");

  await show({ id: 't1', view: 'table', props: { title: 'Computers', columns: ['Name', 'State', 'C', 'D', 'E', 'F', 'G'], rows: Array.from({ length: 30 }, (_v, i) => ({ id: 'row' + i, cells: ['PC ' + i, 'online'] })) } });
  assert.deepEqual(await shown(), ['t1'], 'an answered question gives the stage up');
  assert.deepEqual(await evaluate("[document.querySelectorAll('#lmCards th').length, document.querySelectorAll('#lmCards tr.lm-row-link').length]"), [6, 20]);
  assert.equal(await text('#lmCards [data-id="t1"] .lm-hint'), '10 more rows are not shown');
  await click('#lmCards tr.lm-row-link');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 't1', action: 'row', value: 'row0' }]);
  await show({ id: 's1', view: 'session_list', props: { highlight: '|Claude:s2' }, data: { items: await evaluate('fx.sessions') } }, 'add');
  await show({ id: 'p1', view: 'task_progress', props: { sessionKeys: ['|Claude:s1', '|Claude:s2'], title: 'Tests in both' }, data: { items: [
    { key: '|Claude:s1', title: 'Polish the manager UI', project: 'agentdeck', status: 'done' }, { key: '|Claude:s2', title: 'Orchestrate the B1 batch', project: 'demo-web', status: 'busy' }] } }, 'add');
  await show({ id: 'd1', view: 'diff_summary', props: { project: 'agentdeck' }, data: { branch: 'feat/ui', files: [{ path: 'src/renderer.js', added: 12, removed: 3, status: 'M' }, { path: 'README.md', added: 4, removed: 0, status: 'M' }] } }, 'add');
  await show({ id: 'm1', view: 'summary_card', props: { title: 'Tonight', markdown: 'Two sessions **finished**, one waits.' }, data: { sessions: [{ key: '|Claude:s1', title: 'Polish the manager UI' }] } }, 'add');
  await show({ id: 'n1', view: 'notice', props: { tone: 'error', text: 'The connection was lost - reconnecting' } }, 'add');
  assert.deepEqual(await shown(), ['n1', 'm1', 'd1', 'p1', 's1', 't1'], 'added cards stack, the newest on top');
  assert.equal(await text('#lmCards [data-id="p1"] .lm-source'), '1 of 2 finished');
  await click('#lmCards [data-id="p1"] .lm-sess .btn');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'p1', action: 'cancel', value: '|Claude:s2' }]);
  assert.equal(await text('#lmCards [data-id="d1"] .lm-diff-total'), '2 files+16−3');
  await click('#lmCards [data-id="s1"] .lm-sess.on');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 's1', action: 'focus', value: '|Claude:s2' }]);
  await capture('live-mode-cards');
  await evaluate("document.documentElement.dataset.theme = 'light'; 0"); await capture('live-mode-cards-light');
  await evaluate("document.documentElement.dataset.theme = 'dark'; 0");
  // As main fills an answer: the session, what it said and what it asks; and an update for a card not seen before.
  await emit({ type: 'view', op: 'update', view: { id: 'a2', view: 'answer_card', props: { sessionKey: 'node-a|Codex:s3' }, data: { session: (await evaluate('fx.sessions'))[2],
    answer: { markdown: 'The notes are **ready**.', at: Date.now(), truncated: true }, question: { prompt: 'Allow: npm run test:themes?', detail: 'in C:/work/docs', options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }] } } } });
  assert.deepEqual((await shown())[0], 'a2');
  assert.deepEqual([await text('#lmCards [data-id="a2"] .lm-card-title'), await text('#lmCards [data-id="a2"] .lm-asked .lm-prompt')], ['Write the release notes', 'Allow: npm run test:themes?']);
  await click('#lmCards [data-id="a2"] .lm-option[data-option="n"]');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'a2', action: 'choose', value: 'n' }]);
  await emit({ type: 'view', op: 'dismiss', view: { id: 'a2' } });
  await emit({ type: 'view', op: 'dismiss', view: { id: 'n1' } });
  await click('#lmCards [data-id="m1"] .lm-dismiss');
  assert.deepEqual(await shown(), ['d1', 'p1', 's1'], 'six cards at most: the seventh took the oldest one off');
  assert.deepEqual((await calls('action')).at(-1), [{ viewId: 'm1', action: 'dismiss', value: '' }]);
  assert.equal(await evaluate("document.querySelectorAll('#liveModeView img, #liveModeView a, #liveModeView script, #liveModeView iframe').length"), 0);

  // ---------- mute, typing, the other keys ----------
  await key('KeyM');
  assert.deepEqual(await calls('mute'), [[true]]);
  assert.equal(await text('#lmState'), 'Muted');
  assert.equal(await evaluate("$('lmMute').getAttribute('aria-pressed')"), 'true');
  await emit({ type: 'state', state: 'live', muted: false, startedAt: Date.now() - 70000 });
  assert.equal(await evaluate("$('lmMute').getAttribute('aria-pressed')"), 'false', 'main says who is muted');
  await evaluate("$('lmText').value = 'open the docs project'; $('lmType').requestSubmit(); 0"); await settle();
  assert.deepEqual(await calls('text'), [['open the docs project']]);
  await key('KeyM', {}, "$('lmText')");
  assert.deepEqual((await calls('mute')).length, 1, 'a letter typed in the field is a letter');
  await key('KeyT', { ctrl: true, shift: true });
  assert.equal(await evaluate("document.body.classList.contains('live-mode-open')"), true, "the window's other keys rest while Live Mode is on");
  await emit({ type: 'state', state: 'live', muted: false, reconnecting: true });
  assert.deepEqual([await text('#lmState'), await evaluate("$('liveModeView').dataset.state")], ['Reconnecting…', 'reconnecting']);
  await emit({ type: 'state', state: 'standby', muted: false });
  assert.equal(await text('#lmState'), 'Standby');
  await capture('live-mode-standby');

  // ---------- leaving ----------
  await key('Escape', { key: 'Escape' });
  assert.equal(await evaluate("document.body.classList.contains('live-mode-open') || !$('liveModeView').hidden"), false, 'Esc ends it');
  assert.deepEqual(await calls('stop'), [[]], 'and the conversation with it');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('main')).display"), 'grid');
  await emit({ type: 'levels', mic: 0.4, out: 0.4 }, { type: 'transcript', who: 'user', id: 'z', delta: 'late', final: true });
  assert.equal(await evaluate("$('liveModeView').hidden"), true, 'what arrives after the end does not bring it back');
  await key('KeyL', { ctrl: true, shift: true });
  assert.equal(await evaluate("document.body.classList.contains('live-mode-open')"), true, 'Ctrl+Shift+L enters');
  assert.equal(await evaluate("document.querySelectorAll('#lmCards .lm-card, #lmLines .lm-line, #lmActivity .lm-act').length"), 0, 'a new conversation starts clean');
  await evaluate("fx.startAnswer = { ok: false, error: 'noKey' }; 0");
  await click('#lmEnd');
  assert.equal((await calls('stop')).length, 2);
  await click('#liveModeBtn');
  assert.deepEqual([await text('#lmState'), await text('#lmHint')], ['Something went wrong', 'No OpenAI key - add one in Settings → Models']);
  assert.equal(await evaluate("$('lmRetry').hidden"), false);
  await capture('live-mode-error');
  await evaluate("fx.startAnswer = { ok: true }; 0");
  await click('#lmRetry');
  assert.equal(await text('#lmState'), 'Connecting…');
  await emit({ type: 'state', state: 'live', muted: false, startedAt: Date.now() });
  await emit({ type: 'state', state: 'off' });
  assert.equal(await evaluate("$('liveModeView').hidden"), true, 'a conversation ended from main closes the view');
  await key('F1', { key: 'F1' });
  assert.match(await text('#keysList'), /Live Mode: start or endCtrlShiftL/);
  await key('Escape', { key: 'Escape' });

  // ---------- a reloaded page under a running conversation ----------
  await load('running');
  assert.equal(await evaluate("document.body.classList.contains('live-mode-open')"), true, 'the view comes back by itself');
  assert.deepEqual(await calls('start'), [], 'without starting anything');
  assert.equal(await text('#lmState'), 'Muted');
  assert.match(await text('#lmClock'), /^2:0[5-8]$/);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmLines .lm-text')].map(l => l.textContent)"), ['What is waiting on me?', 'One session: the release notes.']);
  assert.deepEqual([await evaluate("document.querySelectorAll('#lmSessions .lm-sess').length"), await text('#lmActivity .lm-act-title'), await shown()], [4, 'list_sessions', ['n1']]);

  // ---------- no answer from main ----------
  for (const bridge of ['silent', 'none']) {
    await load(bridge);
    assert.equal(await evaluate("$('liveModeView').hidden"), true);
    await click('#liveModeBtn');
    assert.deepEqual([await text('#lmState'), await text('#lmHint')], ['Not connected', 'Live Mode gave no answer. Nothing is being recorded.'], bridge);
    assert.equal(await evaluate("$('lmMute').disabled && !$('lmRetry').hidden"), true);
    await key('KeyM'); await click('#lmRetry');
    assert.equal(await text('#lmState'), 'Not connected');
    if (bridge === 'silent') await capture('live-mode-not-connected');
    await key('Escape', { key: 'Escape' });
    assert.equal(await evaluate("document.body.classList.contains('live-mode-open')"), false);
  }

  const mine = errors.filter(m => /live-mode|liveMode|lm[A-Z]/.test(m));
  assert.deepEqual(mine, [], 'no error from Live Mode in the page');
  if (process.env.UI_DEBUG) console.log(errors.join('\n'));
  console.log('Screenshots: ' + screenshots);
  console.log('live mode ui: ok');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
