// Fix round 2, the UI agent's page items, in the real manager page and the real Settings window, in a real Chromium.
// Main is the real one (src/live-mode/index.js + engine + toolbox over fakes of the outside, as
// scripts/test-live-mode-cards.js has them): the cards the page draws are the view events main emits, and the answers
// to the page's clicks and typed text are main's own answers to the same payloads.
//   #18 a click on a card waits for main: pending while it is asked, chosen only once main took it, a refusal rolls
//       back and says why, and a new question on the same card is answerable again;
//   #19 an id the model reuses for another kind of card (notice -> table) draws the new card, not the old one;
//   #20 typed text stays in the field until main took it; on a refusal the draft stays and the reason is shown; on
//       success only what was sent goes;
//   #21 a shortcut set by voice while Settings is open: no reload (an unsaved API key in another tab survives), the
//       field shows the new shortcut, and Save afterwards keeps it.
// Screenshots (pending and refused, dark and light) go to .tmp/live-mode-ui-review.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const testTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-fixui-'));
  env.AGENTDECK_UI_TEST_TMP = testTemp;
  const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', windowsHide: true, timeout: 120000 });
  const resolved = path.resolve(testTemp);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('agentdeck-live-fixui-'));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow, ipcMain } = require('electron');
const root = path.resolve(__dirname, '..'), src = path.join(root, 'src');
const temp = process.env.AGENTDECK_UI_TEST_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-fixui-'));
const screenshots = path.join(root, '.tmp', 'live-mode-ui-review');
const profile = path.join(temp, 'profile');
// FIX_ONLY=18,20 runs only those items (to see each one fail on the code before the fix).
const only = n => !process.env.FIX_ONLY || process.env.FIX_ONLY.split(',').includes(String(n));
app.setPath('userData', profile);
app.on('window-all-closed', () => {}); // the manager page closes before the Settings window opens

// The page's bridge: every call to main waits until the test answers it with main's own answer (fx.open).
const FIXTURE = `(() => {
  const fx = { cbs: {}, calls: [], open: [], listener: null, emit(ev) { fx.listener && fx.listener(ev); } };
  const later = fn => (...args) => new Promise(resolve => setTimeout(() => resolve(fn(...args)), 1));
  const bridge = handlers => new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? cb => { fx.cbs[name] = cb; } : later(handlers[name] || (() => null))) });
  window.manager = bridge({
    getData: () => ({ agents: ['Claude'], registry: { order: 'activity', groups: [], projects: [] }, sessions: [] }),
    getLive: () => [], getNodes: () => [], getGit: () => ({ dirs: {}, repos: {} }), getUsage: () => null, getLimits: () => ({ providers: {} }), getResources: () => null
  });
  window.terminals = bridge({ getWorkspace: () => ({ activeSpace: '', spaces: {}, tabs: {}, terminals: [] }), getForwards: () => [] });
  window.terminals.input = () => {}; window.terminals.resize = () => {};
  window.prefs = { language: 'en', themeId: 'dark', resolvedTheme: 'dark', terminalFontSizes: [12, 14, 16], terminalFontSize: 14, agentLoad: true, onChanged() {} };
  const quick = (name, answer) => (...args) => { fx.calls.push([name, ...args]); return new Promise(r => setTimeout(() => r(answer), 1)); };
  const held = name => (...args) => { fx.calls.push([name, ...args]); return new Promise(resolve => fx.open.push({ name, args, resolve })); };
  window.liveMode = { start: quick('start', { ok: true }), stop: quick('stop', true), mute: quick('mute', true), state: quick('state', null),
    action: held('action'), text: held('text'), onEvent(cb) { fx.listener = cb; } };
  window.fx = fx;
})();`;

// ---------- the real main, over fakes of the outside ----------
const settle = () => new Promise(resolve => setImmediate(resolve));
function realMain() {
  const { initLiveMode } = require(path.join(src, 'live-mode'));
  const { createAppActions } = require(path.join(src, 'live-mode', 'app-actions'));
  const i18n = require(path.join(src, 'i18n'));
  i18n.setLanguage('en');
  const norm = p => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const registry = { projects: [], groups: [], removed: [], order: 'activity', lastAdded: '' };
  const data = () => ({ registry, sessions: [], agents: ['Claude'] });
  const terminals = { getTabs: () => [], type() {}, input() {}, close: () => true };
  const host = { sessions: { norm, data: async () => data(), get: () => data() }, liveSessions: async () => [], terminals, findTranscript: () => '', preview: async () => ({ messages: [] }),
    sendText: { tabOfSession: () => null, typeLine: async () => {} }, launch: { stopSession: async () => true }, git: { norm, get: () => ({ repos: {} }) } };
  const text = v => { if (typeof v !== 'string' || !v) throw new Error('invalid data'); return v; };
  const appActions = createAppActions({ readRegistry: () => structuredClone(registry), saveRegistry: d => d, text, t: i18n.t, isDir: () => true, isOwnFolder: () => false, getSpaceFor: c => norm(c),
    showSpace() {}, getWorkspaceView: () => ({ activeSpace: '', spaces: {}, tabs: {}, terminals: [] }), openTerm() {}, typeInto() {}, focusSession() {}, nodesView: () => [], showManager() {},
    prefs: { get: () => ({}), set: () => ({}) }, updater: { state: () => ({}) } });
  const sockets = [];
  class WebSocket {
    constructor() { this.sent = []; this.readyState = 0; this.handlers = {}; sockets.push(this); }
    on(type, fn) { (this.handlers[type] ||= []).push(fn); return this; }
    fire(type, ...args) { for (const fn of this.handlers[type] || []) fn(...args); }
    send(t) { if (this.readyState !== 1) throw new Error('not open'); this.sent.push(JSON.parse(t)); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.fire('close'); }
    terminate() { this.close(); }
  }
  const handlers = {}, events = [];
  const lm = initLiveMode({
    handle: (channel, fn) => { handlers[channel] = fn; }, send: (_c, payload) => { events.push(JSON.parse(JSON.stringify(payload))); },
    host, served: { api: async () => { throw new Error('not served here'); } }, links: { self: () => ({ id: 's'.repeat(64), name: 'Desk' }), nodes: () => [], online: () => false, on() {}, call: async () => { throw new Error('offline'); } },
    terminals, app: () => appActions, prefs: { get: () => ({}), set: () => ({}) }, remoteLive: () => [], remoteData: () => null, ui: { available: () => false, call: async () => ({ ok: true }), dispose() {} },
    settings: { getApiKey: async () => 'sk-test-not-a-real-key', getLiveMode: () => ({ idleTimeoutS: 0 }) }, getVoice: () => null, meetings: null,
    fetch: async () => ({ ok: true, status: 201, json: async () => ({ session: { id: 'live_test1' }, transport: { type: 'webrtc', sdp: 'answer-sdp' } }) }), WebSocket,
    page: { async offer() { return 'offer-sdp'; }, async answer() {}, async mute() {}, async duck() {}, async stop() {}, destroy() {}, onLevels: () => () => {}, onState: () => () => {} },
    t: i18n.t, log() {}, now: () => Date.now(), setTimer: () => 0, clearTimer() {}, pollTimer: () => () => {}
  });
  const call = (name, ...a) => handlers[`livemode:${name}`](...a);
  return {
    lm, events, call, socket: () => sockets.at(-1),
    async up() {
      const started = call('start'); await settle();
      const ws = sockets.at(-1); ws.readyState = 1; ws.fire('open');
      ws.fire('message', Buffer.from(JSON.stringify({ type: 'session.started', event_id: 'started_1', session: { id: 'live_test', model: 'gpt-live-1.1', status: 'active', expires_at: 1788555600 } })), false);
      assert.deepEqual(await started, { ok: true });
    },
    // The view events main emitted since the mark.
    since: mark => events.slice(mark).filter(e => e.type === 'view'),
    show: async args => { const r = await lm.parts().toolbox.call('show', args); assert.equal(r.ok, true, JSON.stringify(r)); return r.result.id; }
  };
}

app.whenReady().then(async () => {
  fs.mkdirSync(screenshots, { recursive: true });
  const main = realMain();
  await main.up();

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
  const wait = (ms = 60) => evaluate(`new Promise(r => setTimeout(r, ${ms}))`);
  const emit = async events => { await evaluate(`${JSON.stringify(events)}.forEach(ev => fx.emit(ev)); 0`); await wait(30); };
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const capture = async name => { await wait(350); fs.writeFileSync(path.join(screenshots, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
  const themes = async name => {
    await capture(name);
    await evaluate("document.documentElement.dataset.theme = 'light'; 0"); await capture(name + '-light');
    await evaluate("document.documentElement.dataset.theme = 'dark'; 0"); await wait();
  };
  // The call the page is waiting on, and main's own answer to it.
  const held = async name => {
    const args = await evaluate(`(fx.open.find(o => o.name === ${JSON.stringify(name)}) || {}).args || null`);
    assert.ok(args, `the page asked main: ${name}`);
    return args;
  };
  const answer = async (name, value) => {
    await evaluate(`(() => { const i = fx.open.findIndex(o => o.name === ${JSON.stringify(name)}); fx.open.splice(i, 1)[0].resolve(${JSON.stringify(value)}); })()`);
    await wait();
  };
  const options = id => evaluate(`[...document.querySelectorAll('#lmCards [data-id="${id}"] .lm-option')].map(b => [b.querySelector('.lm-option-label').textContent, b.disabled, b.classList.contains('on'), b.classList.contains('busy')])`);

  await win.loadFile(file); await wait(400);
  await evaluate("$('liveModeBtn').click(); 0"); await wait(200);
  await emit([{ type: 'state', state: 'live', muted: false, startedAt: Date.now(), seconds: 0 }]);
  assert.equal(await text('#lmState'), 'Listening');

  let mark = main.events.length;
  // ---------- #19: one id, a notice and then a table, as main emits them ----------
  if (only(19)) {
  await main.show({ id: 'main', view: 'notice', props: { tone: 'info', text: 'Three sessions are waiting.' } });
  await main.show({ id: 'main', view: 'table', props: { title: 'Computers', columns: ['Name', 'State'], rows: [['Desk', 'online'], ['Studio', 'offline']] } });
  const reused = main.since(mark);
  assert.deepEqual(reused.map(e => [e.op, e.view.id, e.view.view]), [['show', 'main', 'notice'], ['update', 'main', 'table']], "main's own sequence for a reused id");
  await emit(reused);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmCards .lm-card')].map(c => [c.dataset.id, c.className])"), [['main', 'lm-card lm-table']], 'the table, in place of the notice');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#lmCards [data-id=main] td')].map(c => c.textContent)"), ['Desk', 'online', 'Studio', 'offline']);
  assert.equal(await evaluate("document.querySelector('#lmCards .lm-notice-text')"), null, 'nothing of the notice is left');
  console.log('ok - #19 a reused id draws the new kind of card');
  }

  // ---------- #18: a click waits for main; a refusal rolls back; a new question on the card is answerable ----------
  if (only(18)) {
  mark = main.events.length;
  const q = await main.show({ id: 'db', view: 'choice', props: { prompt: 'Which database?', options: [{ id: 'pg', label: 'Postgres' }, { id: 'sqlite', label: 'SQLite' }] } });
  await emit(main.since(mark));
  // Main moves on to another question on the same card before the page has heard of it.
  mark = main.events.length;
  await main.show({ id: q, view: 'choice', props: { prompt: 'Delete the old migrations?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] } });
  const moved = main.since(mark);
  await evaluate(`document.querySelector('#lmCards [data-id="db"] .lm-option[data-option="pg"]').click(); 0`); await wait();
  assert.deepEqual(await options('db'), [['Postgres', true, false, true], ['SQLite', true, false, false]], 'pending: the clicked option marked, nothing chosen yet, nothing clickable');
  assert.equal(await text('#lmCards [data-id="db"] .lm-hint'), 'Sending…');
  await themes('live-mode-fix-pending');
  const payload = (await held('action'))[0];
  assert.deepEqual(payload, { viewId: 'db', action: 'choose', value: 'pg' });
  const refused = await main.call('action', payload);
  assert.equal(refused.ok, false, `main refuses an option its card no longer has: ${JSON.stringify(refused)}`);
  await answer('action', refused);
  assert.deepEqual(await options('db'), [['Postgres', false, false, false], ['SQLite', false, false, false]], 'refused: rolled back, nothing ticked, clickable again');
  assert.equal(await text('#lmCards [data-id="db"] .lm-card-error'), 'That did not go through - the question may have changed. Try again or answer by voice.');
  await themes('live-mode-fix-refused');
  // The new question arrives: the card asks it, with no reason left over, and it can be answered.
  await emit(moved);
  assert.equal(await text('#lmCards [data-id="db"] .lm-prompt'), 'Delete the old migrations?');
  assert.equal(await evaluate("document.querySelector('#lmCards [data-id=db] .lm-card-error')"), null);
  await evaluate(`document.querySelector('#lmCards [data-id="db"] .lm-option[data-option="no"]').click(); 0`); await wait();
  const accepted = await main.call('action', (await held('action'))[0]);
  assert.deepEqual(accepted, { ok: true, handled: true }, "main takes an option of the card it shows");
  await answer('action', accepted);
  assert.deepEqual(await options('db'), [['Yes', true, false, false], ['No', true, true, false]], 'chosen once main took it');
  // Yet another question on the same card: the choice of the last one does not stay on it.
  mark = main.events.length;
  await main.show({ id: q, view: 'choice', props: { prompt: 'Run the tests now?', options: [{ id: 'now', label: 'Now' }, { id: 'later', label: 'Later' }] } });
  await emit(main.since(mark));
  assert.deepEqual(await options('db'), [['Now', false, false, false], ['Later', false, false, false]], 'a new question: nothing chosen, answerable');
  console.log('ok - #18 a card click waits for main, rolls back on a refusal and resets for a new question');
  }

  // ---------- #20: typed text ----------
  if (only(20)) {
  await evaluate("$('lmText').value = 'open the docs'; $('lmType').requestSubmit(); 0"); await wait();
  assert.equal(await evaluate("$('lmText').value"), 'open the docs', 'the text stays while main is asked');
  await evaluate("$('lmText').value = 'open the docs and the tests'; 0");
  const sent = await held('text');
  assert.deepEqual(sent, ['open the docs']);
  const took = await main.call('text', sent[0]);
  assert.deepEqual(took, { ok: true });
  await answer('text', took);
  assert.equal(await evaluate("$('lmText').value"), 'and the tests', 'only what was sent goes; what was typed meanwhile stays');
  // Main without its connection: the draft stays and the reason is said.
  main.socket().close(); await settle();
  await evaluate("$('lmText').value = 'stop the build'; $('lmType').requestSubmit(); 0"); await wait();
  const notTaken = await main.call('text', (await held('text'))[0]);
  assert.equal(notTaken.ok, false, JSON.stringify(notTaken));
  await answer('text', notTaken);
  assert.equal(await evaluate("$('lmText').value"), 'stop the build', 'the draft stays');
  assert.equal(await evaluate("!$('lmTypeError').hidden && $('lmTypeError').textContent"), notTaken.error || 'Not sent - try again.');
  console.log('ok - #20 typed text stays until main took it');
  }
  const mine = errors.filter(m => /live-mode|liveMode|lm[A-Z]/.test(m));
  assert.deepEqual(mine, [], 'no error from Live Mode in the page');
  win.destroy();

  // ---------- #21: a shortcut set by voice while Settings is open ----------
  if (only(21)) {
  const settings = require(path.join(src, 'voice', 'settings'));
  settings.init({ userDataDir: profile, safeStorage: { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async v => Buffer.from(v), decryptStringAsync: async v => ({ result: String(v) }) } });
  ipcMain.on('prefs:get', event => { event.returnValue = { ...require(path.join(src, 'prefs')).get(), language: 'en', themeId: 'dark', windows: true }; });
  const windows = require(path.join(src, 'voice', 'windows'));
  const voiceWindows = windows.createVoiceWindows({ settings, store: {}, queue: { on() {} }, listDevices: async () => [], general: { hotkey: () => ({ current: 'Alt+`', candidates: [] }) } });
  const settingsWin = voiceWindows.openSettings('models');
  const inSettings = code => settingsWin.webContents.executeJavaScript(code, true);
  const until = async (check, what) => { for (let i = 0; i < 100; i++) { if (await check().catch(() => false)) return; await new Promise(r => setTimeout(r, 100)); } throw new Error('timed out: ' + what); };
  await until(() => inSettings("Boolean(document.getElementById('hkDictate')?.value) && document.querySelectorAll('#modelKeys input').length > 0"), 'Settings loaded');
  const before = settings.load().hotkeys.dictate;
  const provider = await inSettings("document.querySelector('#modelKeys input').id");
  // An unsaved edit in another tab than the shortcut's: a typed API key, and a marker of this very page.
  await inSettings(`(() => { const el = document.getElementById(${JSON.stringify(provider)}); el.value = 'sk-test-typed-not-saved'; el.dispatchEvent(new Event('input', { bubbles: true })); window.samePage = true; })()`);
  let reloads = 0;
  settingsWin.webContents.on('did-start-loading', () => { reloads++; });
  const set = await windows.setShortcut('dictate', 'Control+Alt+D');
  assert.deepEqual([set.ok, set.value], [true, 'Control+Alt+D']);
  assert.notEqual(before, 'Control+Alt+D');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(reloads, 0, 'the page is not reloaded');
  assert.equal(await inSettings('window.samePage === true'), true);
  assert.equal(await inSettings(`document.getElementById(${JSON.stringify(provider)}).value`), 'sk-test-typed-not-saved', 'the unsaved API key survives');
  assert.equal(await inSettings("document.getElementById('hkDictate').value"), 'Control+Alt+D', 'the field shows the new shortcut');
  // Save afterwards: the new shortcut stays (and the typed key is saved with it).
  await inSettings("document.getElementById('save').click()");
  await until(() => Promise.resolve(settings.load().hotkeys.dictate === 'Control+Alt+D' && settingsWin.isDestroyed?.() !== undefined), 'saved');
  await new Promise(r => setTimeout(r, 400));
  assert.equal(settings.load().hotkeys.dictate, 'Control+Alt+D', 'Save keeps the new shortcut');
  assert.equal(await settings.getApiKey(provider.replace(/^apiKey\./, '')), 'sk-test-typed-not-saved', 'and the typed key was there to save');
  console.log('ok - #21 a shortcut set by voice reaches the open Settings page without a reload');
  }

  console.log('Screenshots: ' + screenshots);
  console.log('live mode fix ui: ok');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
