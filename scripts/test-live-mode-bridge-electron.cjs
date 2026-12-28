// The window's interface by name (src/live-mode-view.js COMMANDS, the page's half of src/live-mode/ui-bridge.js) and
// Live Mode's compact form, in the real manager page, in a real Chromium, with fixture IPC in place of the preload: a
// command switching the sidebar's tab, an unknown one refused, the view stepping aside for what a command shows and
// coming back by a click, a key, a voice request, a question and an error, the keys that rest and the ones that work
// in each form, what the page says is on the screen, a terminal's drawn text, the Usage view, the panel on the right,
// the search, a folded group, the Git panel on a project and a file's diff. Screenshots of the compact form in the
// dark and the light theme go to .tmp/live-mode-ui-review.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const testTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-bridge-'));
  env.AGENTDECK_UI_TEST_TMP = testTemp;
  const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', windowsHide: true, timeout: 90000 });
  const resolved = path.resolve(testTemp);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('agentdeck-live-bridge-'));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..'), src = path.join(root, 'src');
const temp = process.env.AGENTDECK_UI_TEST_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-bridge-'));
const screenshots = path.join(root, '.tmp', 'live-mode-ui-review');
app.setPath('userData', path.join(temp, 'profile'));

// What main would answer: one project in a group, one tab with a shell in it, its repository with two changed files.
// fx.command(name, args) is main's side of the bridge: it sends a command and resolves with the page's answer.
const FIXTURE = `(() => {
  const now = Date.now(), DIR = 'C:/work/agentdeck', KEY = 'c:/work/agentdeck';
  const fx = { cbs: {}, calls: [], listener: null, onCommand: null, waiting: new Map(), seq: 0, emit(ev) { fx.listener && fx.listener(ev); } };
  const later = fn => (...args) => new Promise(resolve => setTimeout(() => resolve(fn(...args)), 1));
  const bridge = handlers => new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? cb => { fx.cbs[name] = cb; } : later(handlers[name] || (() => null))) });
  window.manager = bridge({
    getData: () => ({ agents: ['Claude'], registry: { order: 'activity', groups: [{ id: 'g1', name: 'Client work' }], projects: [{ name: 'agentdeck', path: DIR, group: 'g1' }, { name: 'notes', path: 'C:/work/notes' }] },
      sessions: [{ agent: 'Claude', id: 'abc12345-0000-4000-8000-000000000001', cwd: DIR, title: 'Polish the login form', prompt: 'polish the login form', updatedAt: now - 60000 }] }),
    getLive: () => [], getNodes: () => [], getUsage: () => null, getLimits: () => ({ providers: {} }), getResources: () => null, searchText: () => [],
    getAgentSetup: () => ({ value: { at: now, agents: [] } }), getSessionItems: () => null,
    getGit: () => ({ dirs: { [KEY]: DIR }, repos: { [DIR]: { root: DIR, branch: 'feat/login', oid: 'a1b2c3d4', staged: 0, unstaged: 2, untracked: 0, conflicts: 0, ahead: 0, behind: 0, at: now,
      files: [{ path: 'src/login.js', status: '.M' }, { path: 'README.md', status: '.M' }] } } }),
    getGitDiff: (_node, _root, file) => ({ unstaged: '@@ -1,2 +1,2 @@\\n-old line of ' + file + '\\n+new line of ' + file + '\\n' })
  });
  window.terminals = bridge({
    getWorkspace: () => ({ activeSpace: KEY, spaces: { [KEY]: { tabs: ['tab1'], active: 'tab1' } }, tabs: { tab1: { id: 'tab1', name: '', focus: 't1', root: { term: 't1' } } },
      terminals: [{ id: 't1', node: '', title: 'shell', cwd: DIR, paned: true, viewers: [] }] }),
    getForwards: () => [],
    attach: () => ({ scrollback: '$ npm test\\r\\n\\r\\n  login form\\r\\n    3 passing (41ms)\\r\\n\\r\\n$ ', end: 60, exitCode: null, cols: 100, rows: 30, mine: true, by: '' }),
    command: (cmd, args) => { fx.calls.push(['workspace', cmd, args]); return true; }
  });
  window.terminals.input = () => {}; window.terminals.resize = () => {};
  window.prefs = { language: 'en', themeId: 'dark', resolvedTheme: 'dark', terminalFontSizes: [12, 14, 16], terminalFontSize: 14, agentLoad: true, gitScope: 'open', onChanged() {} };
  const call = (name, answer) => (...args) => { fx.calls.push([name, ...args]); return new Promise(resolve => setTimeout(() => resolve(answer(...args)), 1)); };
  window.liveMode = {
    start: call('start', () => ({ ok: true })), stop: call('stop', () => true), mute: call('mute', () => true), state: call('state', () => null),
    action: call('action', () => true), text: call('text', () => true), onEvent(cb) { fx.listener = cb; },
    onCommand(cb) { fx.onCommand = cb; },
    page: call('page', () => true),
    answer: call('answer', msg => { const done = fx.waiting.get(msg.id); fx.waiting.delete(msg.id); if (done) done(msg); return true; })
  };
  fx.command = (command, args) => new Promise(resolve => { const id = 'b' + (++fx.seq); fx.waiting.set(id, resolve); fx.onCommand({ id, command, args }); });
  window.fx = fx;
})();
`;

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
  // A command as main would send it; -> the page's answer without its id and its page's name.
  const command = async (name, args = {}) => {
    const answer = await evaluate(`fx.command(${JSON.stringify(name)}, ${JSON.stringify(args)})`);
    await settle();
    assert.equal(typeof answer.page, 'string');
    const { id: _id, page: _page, ...rest } = answer;
    return JSON.parse(JSON.stringify(rest)); // as the toolbox hands a result on: what is undefined is not there
  };
  const ok = async (name, args) => { const a = await command(name, args); assert.equal(a.ok, true, `${name}: ${a.error}`); return a.result; };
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
  win.webContents.debugger.attach();
  const motion = async reduce => {
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] });
    await settle(120);
  };
  const form = () => evaluate("!document.body.classList.contains('live-mode-open') ? 'off' : document.body.classList.contains('live-mode-compact') ? 'compact' : 'full'");
  const shownMain = () => evaluate("getComputedStyle(document.querySelector('main')).display !== 'none'");
  const live = () => emit({ type: 'state', state: 'live', muted: false, startedAt: Date.now() - 65000, seconds: 65 });

  await win.loadFile(file);
  await settle(500);
  await motion(false);

  // ---------- the page says it is there, and knows its commands by name only ----------
  const hello = await calls('page');
  assert.equal(hello.length, 1);
  assert.equal(hello[0][0].state, 'ready');
  assert.match(hello[0][0].page, /^[a-z0-9]{8,}$/);
  const table = await evaluate('window.liveModeView.commands()');
  assert.deepEqual([...table].sort(), ['devices', 'files.open', 'fold', 'git.open', 'git.view', 'live.compact', 'meeting.open', 'overlays.close', 'panel', 'screen', 'search',
    'session.hidden', 'sessions.filter', 'shortcuts', 'sidebar.tab', 'terminal.prompt', 'terminal.text', 'usage'].sort());
  for (const name of ['nope', 'eval', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'alert(1)', '']) {
    assert.deepEqual(await command(name, { code: 'window.pwned = 1' }), { ok: false, code: 'unknown', error: 'The window has no such command.' }, name);
  }
  assert.equal(await evaluate('window.pwned'), undefined);
  // A message that is no command at all gets no answer and breaks nothing.
  await evaluate("fx.onCommand(null); fx.onCommand({ command: 'screen' }); fx.onCommand({ id: 7, command: 'screen' }); 0");
  await settle();
  assert.equal((await calls('answer')).length, 8);

  // ---------- a command switches the sidebar's tab (Live Mode off: nothing steps aside) ----------
  assert.deepEqual(await evaluate("[$('sideOverview').hidden, $('sideGit').hidden]"), [false, true]);
  assert.deepEqual(await ok('sidebar.tab', { tab: 'git' }), { tab: 'git' });
  assert.deepEqual(await evaluate("[$('sideOverview').hidden, $('sideGit').hidden, $('sideTabGit').getAttribute('aria-selected')]"), [true, false, 'true']);
  assert.deepEqual(await ok('sidebar.tab', { tab: 'anything else' }), { tab: 'projects' }, 'what is not a tab is the first one');
  assert.deepEqual(await evaluate("[$('sideOverview').hidden, $('sideGit').hidden]"), [false, true]);
  assert.equal(await form(), 'off');
  assert.deepEqual(await ok('live.compact', { on: true }), { liveMode: 'off' }, 'no Live Mode, nothing to make small');

  // ---------- Live Mode on: what a command shows makes the view step aside ----------
  await click('#liveModeBtn');
  await live();
  assert.equal(await form(), 'full');
  assert.equal(await shownMain(), false, 'the whole view covers the window');
  assert.equal((await ok('screen')).interfaceVisible, false);
  assert.equal(await form(), 'full', 'looking is not showing: a read leaves the view where it is');
  assert.deepEqual(await ok('sidebar.tab', { tab: 'git' }), { tab: 'git' });
  assert.equal(await form(), 'compact');
  assert.equal(await shownMain(), true, 'the window is there again');
  assert.equal(await evaluate("$('sideGit').hidden"), false);
  const box = await evaluate("(() => { const r = $('liveModeView').getBoundingClientRect(), s = getComputedStyle($('liveModeView')); return { w: r.width, h: r.height, right: innerWidth - r.right, bottom: innerHeight - r.bottom, position: s.position }; })()");
  assert.equal(box.position, 'fixed');
  assert.ok(box.w > 200 && box.w < 440 && box.h > 40 && box.h < 70, `a small bar (${box.w} x ${box.h})`);
  assert.ok(box.right >= 8 && box.right < 40 && box.bottom >= 24 && box.bottom < 80, `in the lower right corner (${box.right}, ${box.bottom})`);
  assert.equal(await text('#lmState'), 'Listening');
  assert.deepEqual(await evaluate("['lmMute', 'lmExpand', 'lmEnd', 'lmWave'].map(id => $(id).getBoundingClientRect().width > 10)"), [true, true, true, true], 'the wave, mute, back and End');
  assert.deepEqual(await evaluate("['.lm-strip', '.lm-stage', '.lm-transcript', '.lm-top', '#lmHint', '.lm-end kbd'].map(s => getComputedStyle(document.querySelector(s)).display)"),
    ['none', 'none', 'none', 'none', 'none', 'none'], 'the rest of the view rests');
  assert.deepEqual(await calls('stop'), [], 'the conversation never stops because of this');
  assert.equal(await evaluate("$('lmWave').width === Math.round($('lmWave').clientWidth * devicePixelRatio) && $('lmWave').clientWidth < 60"), true, 'the wave is drawn in its small size');
  const screen = await ok('screen');
  assert.deepEqual([screen.liveMode, screen.interfaceVisible, screen.sidebarTab, screen.project, screen.centre, screen.tabs], ['compact', true, 'git', 'agentdeck', 'terminals', 1]);
  assert.deepEqual(screen.tab.panes, [{ terminal: 't1', title: 'shell', agent: '', folder: 'C:/work/agentdeck', computer: '', focused: true }]);

  // ---------- the keys: the window's own again in the compact form ----------
  await key('Escape', { key: 'Escape' });
  await key('KeyM');
  assert.deepEqual([await form(), await calls('stop'), await calls('mute')], ['compact', [], []], 'Esc and M are not Live Mode\'s while it is aside');
  await key('KeyL', { ctrl: true, shift: true });
  assert.deepEqual([await form(), await calls('stop')], ['full', []], 'Ctrl+Shift+L brings the whole view back - it does not end the conversation');
  assert.equal(await evaluate("document.activeElement === $('liveModeView')"), true);
  await key('KeyM', { ctrl: true, shift: true });
  assert.equal(await form(), 'compact', 'Ctrl+Shift+M steps aside');
  await key('KeyM', { ctrl: true, shift: true });
  assert.equal(await form(), 'full', 'and back');
  await click('#lmCompact');
  assert.equal(await form(), 'compact', 'the button in the view\'s head');
  await click('#lmMute');
  assert.deepEqual([await form(), await calls('mute')], ['compact', [[true]]], 'mute works from the panel and leaves it there');
  await emit({ type: 'state', state: 'live', muted: true, startedAt: Date.now() - 70000 });
  assert.equal(await text('#lmState'), 'Muted');
  await click('#lmMute');
  await emit({ type: 'state', state: 'live', muted: false, startedAt: Date.now() - 70000 });
  await click('.lm-status');
  assert.equal(await form(), 'full', 'a click on the panel itself');
  await click('#lmCompact'); await click('#lmExpand');
  assert.equal(await form(), 'full', 'its own button');
  await click('#lmCompact'); await click('#liveModeBtn');
  assert.deepEqual([await form(), await calls('stop')], ['full', []], 'the sidebar\'s Live Mode button too');
  // By voice: the tools' two commands.
  assert.deepEqual(await ok('live.compact', { on: true }), { liveMode: 'compact' });
  assert.deepEqual(await ok('live.compact', { on: false }), { liveMode: 'full' });

  // ---------- what brings it back by itself ----------
  await ok('live.compact', { on: true });
  await emit({ type: 'view', op: 'show', mode: 'add', view: { id: 'n1', view: 'notice', props: { tone: 'info', text: 'Three sessions are working' } } });
  assert.equal(await form(), 'compact', 'a card that asks nothing waits on the stage');
  await emit({ type: 'view', op: 'show', mode: 'add', view: { id: 'c1', view: 'confirm', props: { confirmationId: 'c1' }, data: { text: 'Push agentdeck?', state: 'pending' } } });
  assert.equal(await form(), 'full', 'a question that waits for a yes is asked where it is seen');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmCards .lm-card')].map(c => c.dataset.id)"), ['c1', 'n1'], 'and nothing of the stage was lost meanwhile');
  await ok('live.compact', { on: true });
  await emit({ type: 'state', state: 'error', error: 'The connection was lost.' });
  assert.deepEqual([await form(), await text('#lmHint')], ['full', 'The connection was lost.'], 'an error is told in the whole view');
  await click('#lmRetry'); await live();

  // ---------- a terminal's text, as it is drawn ----------
  await ok('live.compact', { on: true });
  await settle(300);
  const drawn = await ok('terminal.text', { term: 't1', lines: 10 });
  assert.deepEqual(drawn.text.split('\n'), ['$ npm test', '', '  login form', '    3 passing (41ms)', '', '$'], 'what xterm drew, the lines as lines');
  assert.deepEqual([drawn.terminal, drawn.title, drawn.lines, drawn.truncated], ['t1', 'shell', 6, undefined]);
  assert.deepEqual((await ok('terminal.text', { term: 't1', lines: 2 })).text.split('\n'), ['', '$'], 'the last lines when fewer are asked for');
  assert.deepEqual(await command('terminal.text', { term: 'gone' }), { ok: false, error: 'That terminal has no pane in the window, so there is nothing drawn to read. show_terminal opens one.' });
  assert.equal(await form(), 'compact');

  // ---------- an agent's prompt line, from what xterm drew ----------
  const draw = text => evaluate(`new Promise(done => termViews.get('t1').term.write(${JSON.stringify(text)}, () => done(true)))`);
  const rule = '─'.repeat(60), framed = line => `\x1b[2J\x1b[H● Done.\r\n\r\n${rule}\r\n${line}\r\n${rule}\r\n  \x1b[2m? for shortcuts\x1b[22m`;
  assert.equal(await ok('terminal.prompt', { term: 't1' }), null, 'a shell is no agent\'s prompt');
  for (const [line, holds] of [['❯ \x1b[7m \x1b[27m', { empty: true }], ['❯ \x1b[7mT\x1b[27m\x1b[2mry "fix the tests"\x1b[22m', { empty: true }], ['❯ half a thought\x1b[7m \x1b[27m', { text: 'half a thought' }]]) {
    await draw(framed(line));
    assert.deepEqual(await ok('terminal.prompt', { term: 't1' }), holds, line);
  }
  await draw('\x1b[2J\x1b[H$ ');

  // ---------- the pictures: the compact form over the window, dark and light ----------
  await ok('git.open', { node: '', path: 'C:/work/agentdeck' });
  await evaluate(`fx.pump = setInterval(() => { const t = performance.now() / 160; fx.emit({ type: 'levels', mic: 0.1 + 0.08 * Math.sin(t / 3), out: 0.5 + 0.3 * Math.sin(t),
    micBands: Array.from({ length: 24 }, (_v, i) => 0.3 + 0.3 * Math.abs(Math.sin(i * 1.7 + t))), outBands: Array.from({ length: 24 }, (_v, i) => 0.3 + 0.65 * Math.abs(Math.sin(i * 0.8 + t))) }); }, 33); 0`);
  await capture('live-mode-compact-dark');
  await evaluate("document.documentElement.dataset.theme = 'light'; 0"); await capture('live-mode-compact-light');
  await evaluate("document.documentElement.dataset.theme = 'dark'; clearInterval(fx.pump); 0"); await settle(700); await emit({ type: 'levels', mic: 0, out: 0 });
  // Reduced motion: the panel comes without its rise, the wave stands still.
  await motion(true);
  await ok('live.compact', { on: false }); await ok('live.compact', { on: true });
  assert.equal(await evaluate("getComputedStyle($('liveModeView')).animationName"), 'none');
  await motion(false);

  // ---------- the Git panel on a project, and on a file's diff ----------
  await ok('live.compact', { on: false });
  await ok('sidebar.tab', { tab: 'projects' });
  await ok('live.compact', { on: false });
  const repo = await ok('git.open', { node: '', path: 'C:/work/agentdeck' });
  assert.deepEqual(repo, { shown: true, listed: true, repository: 'C:/work/agentdeck' });
  assert.deepEqual([await form(), await evaluate("$('sideGit').hidden"), await evaluate("document.querySelector('#gitRepositories [data-repo]').open")], ['compact', false, true]);
  assert.deepEqual(await ok('git.open', { node: '', path: 'C:/work/notes' }), { shown: true, listed: false, scope: 'open' }, 'a project the panel does not list is said, not guessed');
  const diff = await ok('git.open', { node: '', path: 'C:/work/agentdeck', file: 'src\\login.js' });
  assert.equal(diff.diff, true);
  await settle(100);
  assert.deepEqual([await evaluate("$('gitDiffDialog').open"), await text('#gitDiffTitle')], [true, 'src/login.js']);
  assert.match(await text('#gitDiffBody'), /new line of src\/login.js/);
  assert.equal((await ok('screen')).dialog.length > 0, true);
  assert.deepEqual(await ok('overlays.close'), { closed: ['dialog'] });
  assert.equal(await evaluate("$('gitDiffDialog').open"), false);
  assert.equal((await ok('git.open', { node: '', path: 'C:/work/agentdeck', file: 'no/such.js' })).diff, false);
  const gitView = await ok('git.view', { byProject: true, sort: 'name', filter: 'login' });
  assert.deepEqual([gitView.tab, gitView.byProject, gitView.sort, gitView.filter], ['git', true, 'name', 'login']);
  await ok('git.view', { byProject: false, sort: 'path', filter: '' });

  // ---------- Usage, the panel on the right, the search, a folded group, the shortcuts ----------
  await ok('live.compact', { on: false });
  assert.deepEqual(await ok('usage', { open: true, period: 'd30', metric: 'tokens' }), { open: true, period: 'd30', metric: 'tokens' });
  assert.deepEqual([await form(), await evaluate("document.body.classList.contains('usage-open') && !$('usageView').hidden")], ['compact', true]);
  assert.deepEqual(await ok('usage', { open: false, period: 'never' }), { open: false, period: 'd30', metric: 'tokens' }, 'a range that is none is left as it was');
  assert.equal(await evaluate("document.body.classList.contains('usage-open')"), false);
  const panel = await ok('panel', { open: true, part: 'setup' });
  assert.deepEqual([panel.open, panel.part, await evaluate("$('agentSetup').hidden"), await evaluate("$('agentSetupSec').hidden")], [true, 'setup', false, false]);
  assert.deepEqual((await ok('panel', { open: true, part: 'session', tab: 'links' })).tab, 'links');
  assert.deepEqual([(await ok('panel', { open: false })).open, await evaluate("$('agentSetup').hidden")], [false, true]);
  const found = await ok('search', { query: 'login' });
  assert.deepEqual([found.open, found.query, await evaluate("$('palette').hidden"), await evaluate("$('palQ').value")], [true, 'login', false, 'login']);
  assert.deepEqual(found.results, [{ kind: 'session', title: 'Polish the login form', sessionId: 'abc12345-0000-4000-8000-000000000001', agent: 'Claude', project: 'agentdeck' }]);
  assert.deepEqual((await ok('search', { query: 'agentdeck' })).results[0], { kind: 'project', name: 'agentdeck', path: 'C:/work/agentdeck' });
  assert.deepEqual(await ok('search', { close: true }), { open: false });
  await ok('sidebar.tab', { tab: 'projects' });
  assert.deepEqual(await ok('fold', { kind: 'group', id: 'g1', folded: true }), { folded: true });
  assert.deepEqual([(await ok('screen')).foldedGroups, await evaluate("document.querySelectorAll('#projects .proj[data-path]').length")], [['Client work'], 1], 'the folded group keeps its project out of the list');
  await ok('fold', { kind: 'group', id: 'g1', folded: true });
  assert.deepEqual((await ok('screen')).foldedGroups, ['Client work'], 'folding what is folded leaves it folded');
  await ok('fold', { kind: 'group', id: 'g1', folded: false });
  assert.equal(await evaluate("document.querySelectorAll('#projects .proj[data-path]').length"), 2);
  assert.deepEqual(await command('fold', { kind: 'group', id: 'nobody' }), { ok: false, error: 'There is no such group of projects.' });
  assert.match((await command('fold', { kind: 'computer', id: 'local' })).error, /not listed by computer now/);
  assert.deepEqual(await ok('devices', { byComputer: true }), { byComputer: true, only: [] });
  assert.deepEqual(await ok('fold', { kind: 'computer', id: 'local', folded: true }), { folded: true });
  assert.deepEqual((await ok('screen')).foldedComputers, ['this computer']);
  await ok('fold', { kind: 'computer', id: 'local', folded: false });
  await ok('devices', { byComputer: false, ids: [] });
  const filtered = await ok('sessions.filter', { node: '', path: 'C:/work/agentdeck', days: 14, showHidden: true });
  assert.deepEqual(filtered, { project: 'agentdeck', days: 14, showHidden: true });
  assert.deepEqual((await calls('workspace')).at(-1), ['space', { space: 'c:/work/agentdeck', sessions: true }], 'the project\'s sessions list comes up for its filters');
  await ok('sessions.filter', { node: '', path: 'C:/work/agentdeck', days: 0, showHidden: false });
  assert.deepEqual(await command('sessions.filter', { node: '', path: 'C:/work/elsewhere', days: 7 }), { ok: false, error: "That project is not in the window's list." });
  assert.deepEqual(await ok('shortcuts', { open: true }), { open: true });
  assert.match(await text('#keysList'), /Live Mode: small panel or the whole viewCtrlShiftM/);
  assert.deepEqual(await ok('overlays.close'), { closed: ['shortcuts'] });
  assert.deepEqual(await command('files.open', { term: 't1' }), { ok: false, error: "Only a terminal of another computer has the Files dialog (this computer's files and that one's side by side)." });
  assert.deepEqual(await command('meeting.open', {}), { ok: false, error: 'That meeting cannot be opened here.' });

  // ---------- End from the compact form ends the conversation and puts the window back as it was ----------
  assert.equal(await form(), 'compact');
  await click('#lmEnd');
  assert.deepEqual([await form(), (await calls('stop')).length, await shownMain(), await evaluate("$('liveModeView').hidden")], ['off', 1, true, true]);
  await click('#liveModeBtn'); await live();
  assert.equal(await form(), 'full', 'a new conversation starts in the whole view');
  await key('Escape', { key: 'Escape' });
  assert.deepEqual([await form(), (await calls('stop')).length], ['off', 2], 'where Esc still ends it');
  // The page goes: main is told, so what it still waits for fails at once.
  await evaluate("window.dispatchEvent(new Event('pagehide')); 0"); await settle();
  assert.deepEqual((await calls('page')).map(c => c[0].state), ['ready', 'gone']);

  const mine = errors.filter(m => /live-mode|liveMode|lm[A-Z]|COMMANDS|is not defined|is not a function/.test(m));
  assert.deepEqual(mine, [], 'no error from Live Mode in the page');
  if (process.env.UI_DEBUG) console.log(errors.join('\n'));
  console.log('Screenshots: ' + screenshots);
  console.log('live mode bridge ui: ok');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
