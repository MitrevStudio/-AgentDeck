// The manager window in a real Chromium with fixture IPC: redraws that keep their rows, menus that stay open, pane
// buttons that always answer, the stacked messages, the confirmation dialog and the status bar's computers; and the
// shared terminals of docs/SHARED-SESSIONS.md (§5.3 view and IPC): viewers, another device's size, hide versus Stop,
// the Terminals section, agents in a terminal with no pane here, legacy terminals, and the views of panes that go.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const testTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ui-'));
  env.AGENTDECK_UI_TEST_TMP = testTemp;
  const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', windowsHide: true, timeout: 90000 });
  const resolved = path.resolve(testTemp);
  assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
  assert.ok(path.basename(resolved).startsWith('agentdeck-ui-'));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (result.error) console.error(result.error);
  process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..'), src = path.join(root, 'src');
const temp = process.env.AGENTDECK_UI_TEST_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ui-'));
const screenshots = path.join(root, '.tmp', 'manager-ui-review');
app.setPath('userData', path.join(temp, 'profile'));

// What main would answer: three computers, projects in a group and at a drive's root, running sessions with subagents.
const FIXTURE = `(() => {
  const now = Date.now();
  // stopped / taken: the terminals Stop and "Use my size" were sent for; attached: the terminals the page attached.
  // resized: the wants the panes sent (terminals.resize).
  const fx = { cbs: {}, wsCommands: [], live: [], copied: [], stopped: [], taken: [], attached: [], resized: [], load: null, loadAsked: 0, prefsCbs: [], views: [], ports: null, portsAsked: [], portsOpened: [], portsClosed: [] };
  const session = (id, cwd, title, agent = 'Claude') => ({ id, agent, cwd, title, prompt: title, updatedAt: now - 60000 });
  fx.data = {
    agents: ['Claude', 'Codex'],
    registry: { order: 'activity', groups: [{ id: 'g1', name: 'DEMO' }], projects: [
      { name: 'agentdeck', path: 'C:/work/agentdeck' }, { name: 'demo-web', path: 'C:/work/demo-web', group: 'g1' },
      { name: 'demo-ws', path: 'C:/work/demo-ws', group: 'g1' }, { name: '', path: 'E:/' }, { name: 'docs', path: 'C:/work/docs' }] },
    sessions: [session('s1', 'C:/work/agentdeck', 'Polish the manager UI'), session('s2', 'C:/work/demo-web', 'Orchestrate the B1 batch'),
      session('s3', 'C:/work/docs', 'Write the release notes', 'Codex'), session('s4', 'E:/', 'A session at the drive root')]
  };
  const liveOf = (id, status, extra = {}) => ({ agent: 'Claude', id, cwd: 'C:/work/agentdeck', status, pid: 100, startedAt: now - 500000, activityAt: now - 4000, statusAt: now - 4000, ...extra });
  fx.live = [liveOf('s1', 'idle'), liveOf('s2', 'busy', { cwd: 'C:/work/demo-web', subagents: [{ id: 'a1', type: 'builder', description: 'Builder B1 desktop', at: now, working: true }] })];
  const limits = util => ({ providers: { claude: { installed: true, windows: [{ key: 'five_hour', util, elapsedPct: 40, resetsAt: now + 3600000 }, { key: 'seven_day', util: 23, elapsedPct: 50, resetsAt: now + 86400000 }] },
    codex: { installed: true } } });
  const stats = name => ({ name, at: now, cpu: 11, cores: 16, memory: { used: 8 * 2 ** 30, total: 32 * 2 ** 30 }, disk: { free: 2 ** 38, total: 2 ** 39, path: 'C:/' } });
  fx.nodes = [
    { id: 'node-a', name: 'StudioPc', kind: 'desktop', status: 'online', limits: limits(15), resources: stats('StudioPc'), live: [], git: {},
      data: { agents: ['Claude'], registry: { projects: [{ name: 'ClinicDesk', path: 'D:/src/clinicdesk' }] }, sessions: [] } },
    { id: 'node-b', name: 'WORK-02', kind: 'desktop', status: 'online', limits: limits(98), resources: stats('WORK-02'), live: [], git: {}, data: { agents: ['Claude'], registry: { projects: [] }, sessions: [] } },
    { id: 'node-c', name: 'agentdeck-relay', kind: 'host', status: 'offline', live: [], git: {} }
  ];
  fx.git = { dirs: { 'c:/work/agentdeck': 'r1', 'c:/work/docs': 'r2' }, repos: {
    r1: { root: 'C:/work/agentdeck', branch: 'feat/ui', at: now, staged: 1, unstaged: 1, untracked: 0, conflicts: 0, ahead: 2, behind: 0, upstream: 'origin/feat/ui', fileCount: 2,
      files: [{ path: 'src/renderer.js', status: 'M.' }, { path: 'README.md', status: '.M' }] },
    r2: { root: 'C:/work/docs', branch: 'main', at: now, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, ahead: 0, behind: 0, upstream: 'origin/main', fileCount: 0, files: [] } } };
  // The view of docs/SHARED-SESSIONS.md §5.3: x1 is open on two more devices, opened from one of them, whose size it has.
  const me = { id: 'self', name: 'WORK-01', kind: 'desktop', me: true };
  fx.ws = { activeSpace: 'c:/work/agentdeck', spaces: { 'c:/work/agentdeck': { tabs: ['t1'], active: 't1' } },
    tabs: { t1: { id: 't1', space: 'c:/work/agentdeck', name: '', focus: 'x1', zoom: '', root: { term: 'x1' } } },
    terminals: [{ id: 'x1', node: '', cwd: 'C:/work/agentdeck', agent: 'Claude', sessionId: 's1', title: 'Claude', exited: false, paned: true, createdAt: now - 900000,
      owner: 'node-a', ownerName: 'StudioPc', viewers: [me, { id: 'node-a', name: 'StudioPc', kind: 'desktop' }, { id: 'phone-1', name: 'Pixel 8', kind: 'mobile' }],
      driver: { name: 'StudioPc', me: false }, legacy: false, note: '' }] };
  fx.sizes = { x1: { cols: 120, rows: 32, mine: false, by: 'StudioPc' } };
  const answers = {
    getData: async () => fx.data, getLive: async () => fx.live, getNodes: async () => fx.nodes, getGit: async () => fx.git,
    getSessionLoad: async () => { fx.loadAsked++; return fx.load; }, getLimits: async () => limits(16), getResources: async () => stats('WORK-01'), getUsage: async () => null, refreshGit: async () => {},
    // A computer's own menu: what the page asked main for (a folder there as a project, a terminal in its home), and
    // main's answer - the registry with the project in it, or what that computer refused the folder with.
    remoteTerminal: async node => { (fx.homeTerms ||= []).push(node); return 'r-home'; },
    remoteAddProject: async (node, dir) => {
      (fx.addAsked ||= []).push([node, dir]);
      if (fx.addError) throw new Error("Error invoking remote method 'mesh:add-project': Error: " + fx.addError);
      const p = { node, name: 'shop', path: '/home/dev/shop' };
      fx.data = { ...fx.data, registry: { ...fx.data.registry, projects: [...fx.data.registry.projects, p] } };
      return { key: 'node:' + node + ':' + p.path, name: p.name, path: p.path, added: true, registry: fx.data.registry };
    },
    // Agent setup (agent-setup-ui.js): what the page asked main for, and the answer.
    getAgentSetup: async (node, dir) => { (fx.setupAsked ||= []).push([node, dir]); return fx.setupAnswer; },
    // The panel's Session part (session-items-ui.js): what was asked, and the answer - at once, or held until released.
    getSessionItems: (node, agent, id) => {
      (fx.itemsAsked ||= []).push([node, agent, id]);
      return fx.itemsHold ? new Promise(resolve => { fx.itemsRelease = () => resolve(fx.itemsAnswer ?? null); }) : fx.itemsAnswer ?? null;
    },
    getSessionImage: async (node, agent, id, key) => { (fx.imagesAsked ||= []).push(key); return fx.imageData || ''; },
    copyText: async text => { fx.copied.push(text); }, gitQuery: async () => ({ status: fx.git.repos.r1, branches: ['main'], remotes: ['origin'], worktrees: [], operation: '' })
  };
  // Answers come a moment later, as over IPC: never within the turn that asked.
  const later = fn => (...args) => new Promise(resolve => setTimeout(() => resolve(fn(...args)), 1));
  const SYNC = new Set(['input', 'resize', 'onChanged']);
  const bridge = handlers => new Proxy({}, { get: (_t, name) => (String(name).startsWith('on') ? cb => { fx.cbs[name] = cb; } : SYNC.has(name) ? handlers[name] : later(handlers[name] || (() => null))) });
  const item = (kind, name, description, level, extra = {}) => ({ kind, name, description, level, file: "C:/Users/demo/.claude/" + name, ...extra });
  fx.setupAnswer = { value: { dir: "C:/work/agentdeck", at: now, agents: [
    { agent: "Claude", project: [item("skill", "build", "Build the app and its installer for Windows", "project"), item("hook", "Stop", "say done", "project", { event: "Stop", matcher: "" }),
      item("mcp", "shared", "node server.js", "local", { transport: "stdio", envKeys: ["SAMPLE_API_KEY"], overrides: [{ level: "user", file: "C:/Users/demo/.claude.json" }] }),
      item("error", "settings.local.json", "Unexpected token b in JSON at position 2", "local")],
    global: [item("skill", "deploy", "Deploy a build to the staging server, then run the smoke tests and report back with a long description that must end in an ellipsis", "user", { overrides: [{ level: "project", file: "C:/work/agentdeck/.claude/skills/deploy/SKILL.md" }] }),
      item("command", "team:lint", "Lint the changed files", "user"), item("agent", "helper", "A helper subagent", "user"), item("plugin", "sample@market", "Sample plugin", "user", { version: "1.0.0" })] },
    { agent: "Codex", project: [item("mcp", "docs", "project-docs", "project", { transport: "stdio", untrusted: true })], global: [item("command", "prompts:draft", "Draft a note", "user", { deprecated: true })] },
    { agent: "OpenCode", project: [], global: [] }] } };
  window.manager = bridge(answers);
  window.terminals = bridge({
    // A web address opened from the page (a terminal's link, or one of a session's): what main was asked to open.
    openLink: async uri => { (fx.linksOpened ||= []).push(uri); return true; },
    getWorkspace: async () => fx.ws, attach: async id => { fx.attached.push(id); return { scrollback: 'agentdeck $ ', end: 12, ...(fx.sizes[id] || {}) }; }, input() {}, resize(id, cols, rows) { fx.resized.push([id, cols, rows]); },
    stop: async id => { fx.stopped.push(id); return true; }, setView: async patch => { fx.views.push(patch); }, takeSize: async id => { fx.taken.push(id); return true; },
    // The "Ports" menu: what main would answer for the pane's terminal, and what the page asked for.
    listPorts: async id => { fx.portsAsked.push(id); return fx.ports; }, openPort: async (id, port, opts) => { fx.portsOpened.push([id, port, opts || null]); return 'http://localhost:' + port; },
    copyPort: async (id, port) => 'http://localhost:' + port, closePort: async (id, port) => { fx.portsClosed.push([id, port]); return true; }, forgetPort: async () => true,
    command: async (cmd, args) => {
      fx.wsCommands.push({ cmd, ...args });
      if (cmd === 'split') {
        fx.ws = structuredClone(fx.ws);
        if (!fx.ws.terminals.some(x => x.id === 'x2')) fx.ws.terminals.push({ id: 'x2', node: '', cwd: 'C:/work/agentdeck', title: 'pwsh', exited: false, paned: true, createdAt: now - 60000, viewers: [me], driver: null, legacy: false, note: '' });
        fx.ws.tabs.t1.root = { dir: args.dir, ratio: 0.5, a: { term: 'x1' }, b: { term: 'x2' } };
        fx.ws.tabs.t1.focus = 'x2';
        fx.cbs.onWorkspace(fx.ws);
      }
      if (cmd === 'focus') { fx.ws = structuredClone(fx.ws); fx.ws.tabs.t1.focus = args.term; fx.cbs.onWorkspace(fx.ws); }
    }
  });
  window.prefs = { language: 'en', themeId: 'dark', resolvedTheme: 'dark', terminalFontSizes: [12, 14, 16], terminalFontSize: 14, agentLoad: true, onChanged(cb) { fx.prefsCbs.push(cb); } };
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
  const win = new BrowserWindow({ width: 1500, height: 900, show: false, webPreferences: { contextIsolation: true, backgroundThrottling: false, offscreen: true } });
  const errors = globalThis.pageErrors = [];
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  // A page that stops answering fails the step that asked, instead of hanging the run.
  const evaluate = code => Promise.race([win.webContents.executeJavaScript(code).catch(error => { throw new Error(error.message + " In: " + code); }),
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("No answer from the page: " + code)), 10000))]);
  const settle = (ms = 60) => evaluate(`new Promise(r => setTimeout(r, ${ms}))`);
  const click = async selector => { await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); await settle(); };
  const capture = async name => {
    await settle(150);
    let bitmap;
    try { bitmap = await win.webContents.capturePage(); }
    catch (error) {
      if (!String(error).includes('UnknownVizError')) throw error;
      await settle(); bitmap = await win.webContents.capturePage();
    }
    fs.writeFileSync(path.join(screenshots, name + '.png'), bitmap.toPNG());
  };
  // The same view in the light theme, the terminals' colours too, then back.
  const captureLight = async name => {
    await evaluate("document.documentElement.dataset.theme = 'light'; applyTermTheme()"); await capture(name);
    await evaluate("delete document.documentElement.dataset.theme; applyTermTheme()");
  };
  // What main's pushes do: the same data again (a rescan), and a live poll.
  const rescan = () => evaluate('fx.cbs.onDataChanged(structuredClone(fx.data))');
  const poll = () => evaluate('pollLive()');

  await win.loadFile(file); await settle(400);
  if (process.env.UI_DEBUG) console.log(await evaluate("JSON.stringify({ projects: document.querySelectorAll('#projects .proj').length, loaded: ui.loaded, html: $('projects').innerHTML.slice(0, 300) })"));
  await evaluate("localStorage.clear(); $('sideTabProjects').click()"); await settle();

  // ---------- the lists ----------
  assert.equal(await evaluate("document.querySelectorAll('#projects .proj').length >= 6"), true, 'projects, the group and the other computer are listed');
  assert.equal(await evaluate("[...document.querySelectorAll('#projects .proj-name')].some(el => el.textContent === 'E:/')"), true, 'a project at a drive root goes by its path');
  assert.equal(await evaluate("document.querySelectorAll('#agents .agent').length"), 2);
  const listedAgents = () => evaluate("[...document.querySelectorAll('#agents .agent')].map(el => el.dataset.key)");
  assert.deepEqual(await listedAgents(), ['Claude:s2', 'Claude:s1'], 'the working one first');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#agents .agent-proj')].map(el => el.textContent)"), ['demo-web', 'agentdeck'], 'each says its project');
  assert.equal(await evaluate("document.querySelectorAll('#agents .ablock').length"), 0, 'no heading over a single session');
  assert.equal(await evaluate("$('sideTerms').hidden"), true, 'no Terminals section while the only terminal is an agent listed above');
  await capture('manager');


  // A rescan and a state change elsewhere leave the unchanged rows - and their spinners - as the elements they were.
  await evaluate("window.keptSpinner = document.querySelector('#agents .agent[data-key=\"Claude:s2\"] .spinner'); window.keptRow = document.querySelector('#projects .proj[data-path=\"C:/work/docs\"]'); window.keptPaneButton = document.querySelector('[data-ws=split-right]')");
  await rescan(); await settle();
  await evaluate("fx.live[0] = { ...fx.live[0], status: 'waiting', waitingFor: 'permission' }"); await poll(); await settle();
  assert.equal(await evaluate('keptSpinner.isConnected && keptRow.isConnected'), true, 'unchanged rows survive a redraw');
  assert.deepEqual(await listedAgents(), ['Claude:s1', 'Claude:s2'], 'the one that needs the user comes first');
  assert.equal(await evaluate("document.getAnimations().filter(a => a.animationName === 'spin').every(a => a.startTime === 0)"), true, 'spinners turn in step');
  assert.equal(await evaluate('document.title.startsWith("(1!)")'), true);

  // ---------- the Claude sessions' CPU and memory (proc-stats.js) ----------
  // Asked of main on a timer of their own, never part of the live list: put in place, the row and its spinner stay
  // as they were.
  const proc = id => `document.querySelector('#agents .agent[data-key="Claude:${id}"] .agent-proc')`;
  const loadPoll = async () => { await evaluate('pollSessionLoad()'); await settle(); };
  const asked = () => evaluate('fx.loadAsked');
  assert.equal(await evaluate(proc('s2') + '.textContent'), '', 'nothing until measured');
  await evaluate("fx.load = { 'Claude:s2': { cpu: 2.345, mem: 400 * 1048576, memShare: 1.25, procs: 3 }, 'Claude:s1': { cpu: null, mem: 2048 * 1048576, memShare: 12.4, procs: 1 } }");
  await loadPoll();
  assert.equal(await asked(), 1);
  assert.equal(await evaluate(proc('s2') + '.textContent'), 'CPU 2.3% · RAM 1.3%');
  assert.match(await evaluate(proc('s2') + '.title'), /the processes it started \(3 in all\).*400 MB/, 'the tooltip says what is added up');
  assert.equal(await evaluate(proc('s1') + '.textContent'), 'RAM 12%', 'no processor share on the first measurement');
  assert.match(await evaluate(proc('s1') + '.title'), /session's process,.*2\.0 GB/);
  assert.equal(await evaluate('keptSpinner.isConnected'), true, 'new figures do not redraw the row');
  await rescan(); await poll(); await settle();
  assert.equal(await evaluate(proc('s2') + '.textContent'), 'CPU 2.3% · RAM 1.3%', 'the figures survive a redraw and a live poll');
  assert.equal(await evaluate("JSON.stringify([...document.querySelectorAll('#agents .agent')].map(el => el.dataset.pane || ''))"), '["active",""]', 'beside the marks of the panes');
  // The project gives way first; the figures stay whole, on the row's one line.
  const line = id => evaluate(`(() => { const sub = ${proc(id)}.parentElement.getBoundingClientRect(), p = ${proc(id)}.getBoundingClientRect(), w = ${proc(id)}.previousElementSibling.getBoundingClientRect();
    return { one: p.top < sub.bottom && p.bottom > sub.top, inside: p.right <= sub.right + 1, apart: w.right <= p.left + 1, where: Math.round(w.width), h: Math.round(sub.height) }; })()`);
  assert.deepEqual({ ...(await line('s2')), where: 0, h: 0 }, { one: true, inside: true, apart: true, where: 0, h: 0 });
  const height = (await line('s2')).h;
  await capture('agents-proc');
  // A sidebar too narrow for a few letters of the project and the figures: the project stays, the figures go.
  await evaluate("document.querySelector('.side').style.width = '150px'"); await settle();
  const narrow = await line('s2');
  assert.equal(narrow.one, false, 'no figures in a row too narrow for them');
  assert.ok(narrow.where > 40, `the project keeps the line (${narrow.where}px)`);
  assert.equal(narrow.h, height, 'the row is no taller');
  assert.equal(await evaluate("(() => { const a = document.querySelector('#agents .agent[data-key=\"Claude:s2\"]'); return a.scrollWidth <= a.clientWidth; })()"), true, 'nothing sticks out of the row');
  await capture('agents-proc-narrow');
  await evaluate("document.querySelector('.side').style.width = ''"); await settle();
  // Only a Claude session of this computer has a place for them: another agent's PID is its terminal's, and another
  // computer's sessions are not measured here.
  assert.equal(await evaluate("procMark({ agent: 'Codex', id: 'c1' }) + procMark({ agent: 'Claude', id: 'r1', node: 'node-a' })"), '');
  // Several projects at once (session-blocks.js): one with more sessions stands under its name, every project in a
  // colour of its own, the same as its mark among the projects; what a working agent does moves nothing.
  await evaluate(`(() => {
    const now = Date.now(), add = (id, cwd, status, title, extra = {}) => {
      fx.data.sessions.push({ id, agent: 'Claude', cwd, title, prompt: title, updatedAt: now });
      fx.live.push({ agent: 'Claude', id, cwd, status, pid: 500, startedAt: now - 400000, activityAt: now - 3000, statusAt: now - 3000, ...extra });
    };
    fx.keptLive = [...fx.live]; fx.keptSessions = [...fx.data.sessions];
    add('m1', 'C:/work/demo-web/src/api', 'busy', 'Speed up the search', { startedAt: now - 300000 });
    add('m2', 'C:/work/demo-web', 'idle', 'Write the release notes');
    add('m3', 'C:/work/docs', 'busy', 'Translate the guide');
    add('m4', 'C:/work/demo-ws', 'idle', 'Fix the reconnect', { activityAt: now - 90000, statusAt: now - 90000 });
    add('m5', 'C:/work/loose', 'idle', 'A folder that is no project');
  })()`);
  await rescan(); await poll(); await settle();
  const steady = ['Claude:s1', 'Claude:s2', 'Claude:m1', 'Claude:m2', 'Claude:m3', 'Claude:m5', 'Claude:m4'];
  assert.deepEqual(await listedAgents(), steady);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#agents .ablock')].map(el => [el.querySelector('.ablock-name').textContent, el.querySelector('.count').textContent])"), [['demo-web', '3']]);
  assert.equal(await evaluate("document.querySelector('#agents [data-key=\"Claude:m1\"] .agent-where').textContent"), 'src/api · in another terminal', 'the folder inside the project');
  assert.equal(await evaluate("document.querySelector('#agents [data-key=\"Claude:m5\"] .agent-proj').textContent"), 'loose');
  const blockHues = await evaluate("[...new Map([...document.querySelectorAll('#agents .in-block')].map(el => [el.querySelector('.agent-proj')?.textContent || 'demo-web', el.style.getPropertyValue('--h')])).values()]");
  assert.equal(new Set(blockHues).size, 5, `five projects, five colours (${blockHues})`);
  assert.equal(await evaluate("document.querySelector('#projects .proj[data-path=\"C:/work/docs\"] .pmono').style.getPropertyValue('--h') === document.querySelector('#agents [data-key=\"Claude:m3\"]').style.getPropertyValue('--h')"), true, 'the colour of its mark among the projects');
  await evaluate("window.keptBusy = document.querySelector('#agents [data-key=\"Claude:m3\"]')");
  for (const id of ['m3', 'm1', 's2']) {
    await evaluate(`fx.live = fx.live.map(l => (l.id === '${id}' ? { ...l, activityAt: Date.now(), statusAt: Date.now() } : l)).reverse()`);
    await poll(); await settle();
    assert.deepEqual(await listedAgents(), steady, `${id} works on: nothing moves`);
  }
  assert.equal(await evaluate('keptBusy.isConnected'), true, 'and its row stays the element it was');
  await evaluate("$('sideAgents').style.setProperty('--agents-h', '520px')"); await settle();
  await capture('agents-by-project');
  await evaluate("$('sideAgents').style.removeProperty('--agents-h'); fx.live = fx.keptLive; fx.data.sessions = fx.keptSessions; 0");
  await rescan(); await poll(); await settle();
  // Nobody looking, nothing asked: the list out of view (the Git tab), the window hidden, the setting off. The
  // figures of before go - they say nothing of now.
  await click('#sideTabGit'); await loadPoll();
  assert.equal(await asked(), 1, 'not asked while the Agents list is not shown');
  await click('#sideTabProjects'); await loadPoll();
  assert.equal(await asked(), 2);
  await evaluate("Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange'))"); await settle();
  await loadPoll();
  assert.equal(await asked(), 2, 'not asked while the window is hidden');
  assert.equal(await evaluate(proc('s2') + '.textContent'), '', 'no stale figures');
  await evaluate("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))"); await settle();
  assert.equal(await asked(), 3, 'asked at once when the window is back');
  assert.equal(await evaluate(proc('s2') + '.textContent'), 'CPU 2.3% · RAM 1.3%');
  // Switched off by the button in the list's heading (the app keeps the choice), and on again; also from elsewhere.
  assert.deepEqual(await evaluate("[$('agentLoad').getAttribute('aria-pressed'), $('agentLoad').classList.contains('on'), $('agentLoad').title]"), ['true', true, "Hide the Claude sessions' processor and memory"]);
  await click('#agentLoad'); await loadPoll();
  assert.equal(await asked(), 3, 'not asked while switched off');
  assert.equal(await evaluate(proc('s2') + '.textContent'), '');
  assert.deepEqual(await evaluate("[$('agentLoad').getAttribute('aria-pressed'), $('agentLoad').classList.contains('on'), fx.views.at(-1).agentLoad]"), ['false', false, false]);
  await click('#agentLoad');
  assert.equal(await asked(), 4, 'asked at once when switched on');
  assert.equal(await evaluate(proc('s2') + '.textContent'), 'CPU 2.3% · RAM 1.3%');
  assert.equal(await evaluate('fx.views.at(-1).agentLoad'), true);
  await evaluate("fx.prefsCbs.forEach(cb => cb({ ...window.prefs, agentLoad: false }))"); await settle();
  await loadPoll();
  assert.equal(await asked(), 4);
  assert.equal(await evaluate("$('agentLoad').getAttribute('aria-pressed')"), 'false');
  await evaluate("fx.prefsCbs.forEach(cb => cb({ ...window.prefs, agentLoad: true }))"); await settle();
  assert.equal(await asked(), 5);
  // Main answers null for a window it does not count as in view: nothing shown.
  await evaluate('fx.load = null'); await loadPoll();
  assert.equal(await evaluate(proc('s2') + '.textContent'), '');

  // ---------- menus stay open across redraws ----------
  await click('#projects .proj[data-path="C:/work/docs"] [data-action=project-menu]');
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 1);
  await rescan(); await evaluate("fx.live[0] = { ...fx.live[0], status: 'idle' }"); await poll(); await settle();
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 1, "a project's menu stays open while the list is redrawn");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))"); await settle();
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 0);
  await click('#sideTabGit'); await settle(100);
  assert.equal(await evaluate("document.querySelectorAll('#gitRepositories .git-repository').length"), 1);
  await capture('git-panel');
  await click('#gitPanelMenu');
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 1);
  await rescan(); await evaluate("fx.live[0] = { ...fx.live[0], status: 'busy' }"); await poll(); await settle();
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 1, 'a Git menu stays open while the lists are redrawn');
  await capture('git-menu');
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await click('#sideTabProjects');

  // ---------- panes ----------
  assert.equal(await evaluate('keptPaneButton.isConnected'), true, "a pane's buttons survive state changes");
  assert.equal(await evaluate("document.querySelector('.pane-info').draggable && !document.querySelector('.pane-tools').closest('[draggable=true]')"), true, 'only the title half of a header is dragged');
  assert.equal(await evaluate("document.querySelector('.pane-title').textContent"), 'C:/work/agentdeck', 'a pane alone in its tab shows its folder');
  // A shared terminal's header: who else has it open, who opened it, the size another device set; Stop beside X.
  assert.equal(await evaluate("document.querySelector('.pane-viewers').textContent"), '2', 'the other devices are counted, not this one');
  assert.equal(await evaluate("document.querySelector('.pane-viewers').title"), 'Also open on: StudioPc, Pixel 8');
  assert.equal(await evaluate("document.querySelector('.pane-title').title.includes('Opened from StudioPc')"), true);
  assert.equal(await evaluate("document.querySelector('.size-chip').textContent"), '120×32 · StudioPc');
  assert.equal(await evaluate("document.querySelector('.pane').classList.contains('sized')"), true);
  assert.deepEqual(await evaluate("(() => { const v = termViews.get('x1').term; return [v.cols, v.rows]; })()"), [120, 32], "the terminal is drawn in the size it has there");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.pane-tools [data-ws]')].map(b => b.dataset.ws)"), ['split-right', 'split-down', 'keep-warm', 'ports', 'items', 'take-size', 'stop', 'close-pane']);
  // "Keep the cache warm": a Claude session in a terminal of this computer has the button, off until asked for.
  assert.deepEqual(await evaluate("(b => [b.classList.contains('on'), b.getAttribute('aria-pressed'), b.title.startsWith('Keep the cache warm')])(document.querySelector('[data-ws=keep-warm]'))"), [false, 'false', true]);
  assert.equal(await evaluate("document.querySelector('[data-ws=stop]').classList.contains('danger')"), true);
  assert.equal(await evaluate("document.querySelector('[data-ws=close-pane]').title"), 'Hide the pane (Ctrl+Shift+W) · the terminal keeps running');
  assert.equal(await evaluate("document.querySelector('.wtab [data-ws=close-tab]').title"), 'Hide the tab');
  // The "Ports" menu (docs/PORT-FORWARDING.md 3): asked for when it opens and not before; the terminal's own ports
  // first, a forward in use ticked with its address here, the ports typed by hand, "Other port…".
  const portRows = "[...document.querySelectorAll('.menu.ports-menu > button[data-i]')]";
  assert.deepEqual(await evaluate('fx.portsAsked'), [], 'the ports are not read before the menu opens');
  assert.equal(await evaluate("document.querySelector('[data-ws=ports]').title"), 'Ports');
  await evaluate("fx.ports = { node: 'node-a', name: 'StudioPc', ports: [{ port: 3000, process: 'node', own: true }, { port: 5432, process: 'postgres', own: false }], forwards: [{ node: 'node-a', port: 5432, localPort: 54021 }], saved: [8080] }");
  await evaluate("document.querySelector('[data-ws=ports]').click()");
  assert.deepEqual(await evaluate(`${portRows}.map(b => [b.textContent.trim(), b.disabled])`), [['Loading…', true]], 'the menu opens at once, its rows come with the answer');
  await settle();
  assert.deepEqual(await evaluate('fx.portsAsked'), ['x1']);
  assert.deepEqual(await evaluate(`${portRows}.map(b => b.textContent.trim())`), ['3000 · node', '8080', 'Other port…', '5432 → localhost:54021 · postgres'], '"Other port…" is above the rest of the ports of the computer');
  assert.deepEqual(await evaluate(`${portRows}.map(b => b.getAttribute('aria-checked'))`), [null, null, null, 'true'], 'only the forward in use is ticked');
  assert.equal(await evaluate("document.querySelectorAll('.menu.ports-menu .menu-sep').length"), 3, 'own ports, the remembered ones, "Other port…" and the rest are set apart');
  await evaluate(`${portRows}[3].dispatchEvent(new MouseEvent('mouseenter'))`); await settle();
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.menu-sub button')].map(b => b.textContent.trim())"), ['Open in browser', 'Open as https', 'Copy address', 'Stop forwarding']);
  await evaluate(`${portRows}[1].dispatchEvent(new MouseEvent('mouseenter'))`); await settle();
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.menu-sub button')].map(b => b.textContent.trim())"), ['Open in browser', 'Open as https', 'Copy address', 'Forget']);
  await evaluate(`${portRows}[0].click()`); await settle();
  assert.deepEqual(await evaluate('fx.portsOpened'), [['x1', 3000, null]], "a click on a port's row opens it, flyout or not");
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 0);
  await click('[data-ws=ports]');
  await evaluate(`${portRows}.find(b => b.textContent.trim() === 'Other port…').click()`); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.port-ask button[value=ok]').disabled"), true, 'nothing opens without a port');
  await evaluate("(() => { const f = document.querySelector('dialog.port-ask input'); f.value = '70000'; f.dispatchEvent(new Event('input')); })()");
  assert.equal(await evaluate("document.querySelector('dialog.port-ask button[value=ok]').disabled"), true, 'a number that is no port is not taken');
  await evaluate("(() => { const f = document.querySelector('dialog.port-ask input'); f.value = '9000'; f.dispatchEvent(new Event('input')); })()");
  await click('dialog.port-ask button[value=ok]');
  assert.deepEqual(await evaluate('fx.portsOpened.at(-1)'), ['x1', 9000, { remember: true }], 'a port typed by hand opens and is remembered');
  assert.equal(await evaluate("document.querySelector('dialog.port-ask')"), null);
  await evaluate("fx.ports = { node: 'node-a', name: 'StudioPc', ports: [], forwards: [], saved: [8080], error: 'update' }");
  await click('[data-ws=ports]');
  assert.deepEqual(await evaluate(`${portRows}.map(b => [b.textContent.trim(), b.disabled])`), [['Update AgentDeck on StudioPc to forward ports', true]]);
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))"); await settle();
  // The button counts the forwards of its terminal's computer; this pane's terminal runs here, so it shows none.
  await evaluate("fx.cbs.onForwards([{ node: 'node-a', port: 5432, localPort: 54021 }])"); await settle();
  assert.equal(await evaluate("document.querySelector('[data-ws=ports] .port-count')"), null);
  assert.equal(await evaluate("getPortsButtonHtml({ node: 'node-a' }).includes('<span class=\"port-count\">1</span>')"), true);
  await evaluate('fx.cbs.onForwards([])'); await settle();
  assert.equal(await evaluate('keptPaneButton.isConnected'), true, "the pane's buttons are the same elements after all that");
  await capture('shared-header');
  await captureLight('shared-header-light');
  await click('[data-ws=take-size]'); await settle();
  assert.deepEqual(await evaluate('fx.taken'), ['x1'], '"Use my size" asks main for it');
  // The host made this window the one that sets the size: the chip and the button go, the pane fits itself again.
  await evaluate("fx.cbs.onSize({ id: 'x1', cols: 150, rows: 40, mine: true, by: 'WORK-01' })"); await settle();
  assert.equal(await evaluate("document.querySelector('.size-chip')"), null);
  assert.equal(await evaluate("document.querySelector('[data-ws=take-size]')"), null);
  assert.equal(await evaluate("document.querySelector('.pane').classList.contains('sized')"), false);
  assert.notDeepEqual(await evaluate("(() => { const v = termViews.get('x1').term; return [v.cols, v.rows]; })()"), [120, 32], 'the pane fits itself again');
  // Another device typed: its size again.
  await evaluate("fx.cbs.onSize({ id: 'x1', cols: 120, rows: 32, mine: false, by: 'StudioPc' })"); await settle();
  assert.equal(await evaluate("document.querySelector('.size-chip').textContent"), '120×32 · StudioPc');
  // A size larger than the pane: the pane scrolls, yet what it wants is what fits it without the scrollbars - and when
  // it drives again, the terminal is resized once, to that.
  const ownFit = "(() => { const p = document.querySelector('.pane[data-term=x1]'), had = p.classList.contains('sized'); p.classList.remove('sized'); const d = termViews.get('x1').fit.proposeDimensions(); if (had) p.classList.add('sized'); return [d.cols, d.rows]; })()";
  await evaluate("fx.cbs.onSize({ id: 'x1', cols: 400, rows: 200, mine: false, by: 'StudioPc' })"); await settle();
  assert.equal(await evaluate("(() => { const b = document.querySelector('.pane[data-term=x1] .pane-body'); return b.scrollWidth > b.clientWidth && b.scrollHeight > b.clientHeight; })()"), true, 'the pane scrolls');
  await evaluate("fx.resized.length = 0; fitShown()"); await settle();
  assert.deepEqual(await evaluate("fx.resized.filter(r => r[0] === 'x1').map(r => [r[1], r[2]])"), [await evaluate(ownFit)], "the want is the pane's own fit, not a cell short");
  await evaluate("fx.resized.length = 0; fx.cbs.onSize({ id: 'x1', cols: 400, rows: 200, mine: true, by: 'WORK-01' })"); await settle(150);
  assert.deepEqual([...new Set(await evaluate("fx.resized.filter(r => r[0] === 'x1').map(r => r[1] + 'x' + r[2])"))], [(await evaluate(ownFit)).join('x')], 'driving again: one size, its own');
  await evaluate("fx.cbs.onSize({ id: 'x1', cols: 120, rows: 32, mine: false, by: 'StudioPc' })"); await settle();
  await click('[data-ws=split-right]'); await settle(150);
  assert.deepEqual(await evaluate("fx.wsCommands.filter(c => c.cmd === 'split').map(c => c.dir)"), ['right']);
  assert.equal(await evaluate("document.querySelectorAll('#panes .pane').length"), 2);
  assert.equal(await evaluate("document.querySelector('.pane[data-term=x1] .pane-title').textContent"), 'Polish the manager UI');
  // The divider dragged (#27): the panes are fitted as it moves, before it is let go - x2 in what fits it now, x1 (in
  // another device's size) only telling what fits it. A burst of moves does not tell the terminals a size each.
  const colsOf = id => evaluate(`termViews.get('${id}').term.cols`);
  const wantsOf = id => evaluate(`fx.resized.filter(r => r[0] === '${id}').map(r => r[1])`);
  const x2Cols = await colsOf('x2');
  await evaluate(`(() => {
    const d = document.querySelector('#panes .divider'), r = d.parentElement.getBoundingClientRect();
    window.dividerAt = share => d.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: r.left + r.width * share, clientY: r.top + 50 }));
    fx.resized.length = 0;
    d.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, clientX: r.left + r.width / 2, clientY: r.top + 50 }));
    dividerAt(0.3);
  })(); 0`);
  await settle(80);
  assert.equal(await evaluate("document.querySelector('#panes .split').classList.contains('dragging')"), true, 'still held');
  assert.ok(await colsOf('x2') > x2Cols, 'the pane that grew is fitted while the divider is held');
  assert.deepEqual(await wantsOf('x2'), [await colsOf('x2')], 'and its terminal is told that size, once');
  assert.equal(await colsOf('x1'), 120, "a pane in another device's size keeps it");
  assert.equal((await wantsOf('x1')).length, 1, 'and tells what fits it now');
  // Twelve moves within a moment: drawn as they come, told at most a size every 100 ms - and the last one for sure,
  // with the pointer held still.
  await evaluate("fx.resized.length = 0; (async () => { for (let i = 1; i <= 12; i++) { dividerAt(0.3 + i * 0.02); await new Promise(r => requestAnimationFrame(r)); } })()");
  assert.ok((await wantsOf('x2')).length <= 4, 'the terminal does not hear every step');
  await settle(250);
  assert.equal((await wantsOf('x2')).at(-1), await colsOf('x2'), 'the size it stopped at is told while the divider is still held');
  assert.ok((await wantsOf('x2')).length <= 6);
  // Let go at the middle again: main hears the share, and every pane is fitted and told for good.
  await evaluate("fx.resized.length = 0; dividerAt(0.5); document.querySelector('#panes .divider').dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: 1 })); 0");
  await settle();
  assert.deepEqual(await evaluate("fx.wsCommands.filter(c => c.cmd === 'ratio')"), [{ cmd: 'ratio', tab: 't1', path: await evaluate("document.querySelector('#panes .divider').dataset.path"), ratio: 0.5 }]);
  assert.equal(await evaluate("document.querySelector('#panes .split').classList.contains('dragging')"), false);
  assert.equal(await colsOf('x2'), x2Cols, 'back at half: the size it had');
  assert.deepEqual([(await wantsOf('x1')).length, (await wantsOf('x2')).at(-1)], [1, x2Cols]);
  // The button of a pane that is not the focused one: focused first, then split.
  await click('.pane[data-term=x1] [data-ws=split-down]'); await settle(150);
  assert.deepEqual(await evaluate("fx.wsCommands.filter(c => c.cmd === 'split').map(c => c.dir)"), ['right', 'down']);
  await capture('split');

  // ---------- questions and messages ----------
  // X only hides the pane - nothing is lost, so nothing is asked, an agent's pane too.
  await click('.pane[data-term=x1] [data-ws=close-pane]'); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.confirm')"), null, 'hiding a pane asks nothing');
  assert.deepEqual(await evaluate("fx.wsCommands.filter(c => c.cmd === 'close-pane').map(c => c.term)"), ['x1']);
  // Stop ends the terminal for everyone: asked first, naming where it runs and who else has it open.
  await click('.pane[data-term=x1] [data-ws=stop]'); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.confirm')?.open"), true, 'Stop asks in a dialog');
  assert.equal(await evaluate("document.querySelector('dialog.confirm p').textContent"),
    'Stop "Polish the manager UI" on this computer? The terminal closes on every device, also open on: StudioPc, Pixel 8. The conversation stays and can be resumed.');
  assert.equal(await evaluate("document.querySelector('dialog.confirm button[value=ok]').textContent"), 'Stop');
  await capture('stop-confirm');
  await captureLight('stop-confirm-light');
  await click('dialog.confirm button[value=cancel]'); await settle();
  assert.deepEqual(await evaluate('fx.stopped'), []);
  await click('.pane[data-term=x1] [data-ws=stop]'); await settle();
  await click('dialog.confirm button[value=ok]'); await settle();
  assert.deepEqual(await evaluate('fx.stopped'), ['x1'], 'Stop calls terminals.stop');
  assert.equal(await evaluate("document.querySelector('dialog.confirm')"), null);
  // A shell's question names its folder.
  await click('.pane[data-term=x2] [data-ws=stop]'); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.confirm p').textContent"), 'Stop the terminal in C:/work/agentdeck on this computer? It closes on every device.');
  await click('dialog.confirm button[value=cancel]'); await settle();
  // A terminal of a host without these rules (legacy): fitted as always, no size of another device, no viewers.
  await evaluate("fx.ws = structuredClone(fx.ws); fx.ws.terminals[0] = { ...fx.ws.terminals[0], legacy: true, viewers: [], driver: null }; fx.cbs.onWorkspace(fx.ws)"); await settle();
  await evaluate("fx.cbs.onSize({ id: 'x1', cols: 120, rows: 32, mine: false, by: 'StudioPc' })"); await settle();
  assert.equal(await evaluate("document.querySelector('.pane[data-term=x1] .size-chip, .pane[data-term=x1] .pane-viewers, .pane[data-term=x1] [data-ws=take-size]')"), null);
  assert.equal(await evaluate("document.querySelector('.pane[data-term=x1]').classList.contains('sized')"), false);
  assert.notDeepEqual(await evaluate("(() => { const v = termViews.get('x1').term; return [v.cols, v.rows]; })()"), [120, 32], 'a legacy terminal fits its pane');
  await click('.pane[data-term=x1] [data-ws=close-pane]'); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.confirm')"), null);
  assert.equal(await evaluate("document.querySelector('.pane[data-term=x1] [data-ws=stop]') !== null"), true, 'a legacy terminal can be stopped too');
  await evaluate("fx.ws = structuredClone(fx.ws); fx.ws.terminals[0].legacy = false; fx.cbs.onWorkspace(fx.ws)"); await settle();
  assert.deepEqual(await evaluate("(() => { const v = termViews.get('x1').term; return [v.cols, v.rows]; })()"), [120, 32], 'no longer legacy: the size there again');
  await evaluate("toast('Copied'); toast(\"Error invoking remote method 'x': Error: The computer is offline\", true); toast('Copied')"); await settle();
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.toast-item')].map(el => el.querySelector('.toast-text').textContent)"), ['Copied', 'The computer is offline']);
  await capture('toasts');
  await click('.toast-item.error [data-toast=close]'); await settle(300);
  assert.equal(await evaluate("document.querySelectorAll('.toast-item.error').length"), 0);

  // ---------- terminals of every computer ----------
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#terms .agent')].map(el => el.dataset.key)"), ['term:x2'], 'the shell split off above is listed, the agent is not');
  // A shell here without a pane, one with a pane, a shell on another computer, one on an offline computer, and Codex
  // running in a terminal with no pane here (its live state names the terminal).
  await evaluate(`(() => {
    const term = (id, extra) => ({ id, node: '', title: 'pwsh', exited: false, paned: false, createdAt: Date.now(), viewers: [], driver: null, legacy: false, note: '', ...extra });
    fx.ws = structuredClone(fx.ws);
    fx.ws.terminals.push(term('x3', { cwd: 'C:/work/docs', createdAt: Date.now() - 5000 }), term('x5', { cwd: 'C:/work/demo-web', createdAt: Date.now() - 9000, paned: true }),
      term('x4', { node: 'node-a', cwd: 'D:/src/clinicdesk', title: 'bash · StudioPc', viewers: [{ id: 'node-a', name: 'StudioPc', kind: 'desktop' }] }),
      term('x7', { node: 'node-c', cwd: '/srv/app', title: 'bash · agentdeck-relay', note: 'offline' }),
      term('x6', { cwd: 'C:/work/docs', agent: 'Codex', sessionId: 's3', title: 'Codex' }));
    fx.live.push({ agent: 'Codex', id: 's3', cwd: 'C:/work/docs', status: 'idle', pid: 300, startedAt: Date.now() - 50000, activityAt: Date.now() - 9000, statusAt: Date.now() - 9000, term: 'x6' });
    fx.cbs.onWorkspace(fx.ws);
  })(); 0`);
  await poll(); await settle(150);
  assert.equal(await evaluate("$('sideTerms').hidden"), false);
  assert.equal(await evaluate("$('termCount').textContent"), '4');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#terms .agent')].map(el => el.dataset.key)"), ['term:x3', 'term:x5', 'term:x2', 'term:x4'], 'this computer first, the newest first; offline computers and agents listed above are left out');
  assert.equal(await evaluate("document.querySelector('#terms [data-key=\"term:x3\"] .agent-sub').textContent"), 'docs · This computer · no pane here');
  assert.equal(await evaluate("document.querySelector('#terms [data-key=\"term:x5\"]').classList.contains('here')"), true);
  assert.equal(await evaluate("document.querySelector('#terms [data-key=\"term:x4\"] .agent-title').textContent"), 'bash', "a remote terminal's title leaves its computer to the line below");
  assert.equal(await evaluate("document.querySelector('#terms [data-key=\"term:x4\"] .agent-sub').textContent"), 'ClinicDesk · StudioPc · no pane here');
  assert.equal(await evaluate("document.querySelector('#terms [data-key=\"term:x4\"] .term-viewers').textContent"), '1');
  // The row with the keyboard shows its Stop button, as a pointed-at one does.
  await evaluate("document.querySelector('#terms [data-key=\"term:x4\"]').focus()");
  await capture('terminals-section');
  await captureLight('terminals-section-light');
  await click('#terms [data-key="term:x3"]');
  assert.deepEqual(await evaluate("fx.wsCommands.filter(c => c.cmd === 'open-term')"), [{ cmd: 'open-term', term: 'x3', place: 'tab' }], 'a terminal with no pane here opens in a new one');
  // Stop on a row: asked, naming the computer it runs on.
  await click('#terms [data-key="term:x4"] [data-action=term-stop]');
  assert.equal(await evaluate("document.querySelector('dialog.confirm p').textContent"), 'Stop the terminal in D:/src/clinicdesk on StudioPc? It closes on every device, also open on: StudioPc.');
  await click('dialog.confirm button[value=ok]'); await settle();
  assert.deepEqual(await evaluate('fx.stopped'), ['x1', 'x4']);
  // An agent running in a terminal with no pane here: a click opens it here, whoever started it; its menu stops the terminal.
  assert.equal(await evaluate("document.querySelector('#agents [data-key=\"Codex:s3\"] .agent-sub').textContent"), 'docs', 'not "in another terminal": it runs in one of AgentDeck');
  assert.equal(await evaluate("document.querySelector('#agents [data-key=\"Codex:s3\"]').classList.contains('here')"), false);
  assert.equal(await evaluate("document.querySelector('#agents [data-key=\"Claude:s1\"]').classList.contains('here')"), true);
  await click('#agents [data-key="Codex:s3"]');
  assert.deepEqual(await evaluate("fx.wsCommands.filter(c => c.cmd === 'open-term').map(c => c.term)"), ['x3', 'x6']);
  await click('#agents [data-key="Codex:s3"] [data-action=agent-menu]');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.menu button')].map(b => b.textContent.trim())"), ['Show terminal', 'Copy the session ID', 'Copy path', 'Open terminal', 'Open in Explorer', 'Stop']);
  await click('.menu button.danger'); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.confirm p').textContent.startsWith('Stop \"Write the release notes\" on this computer?')"), true);
  await click('dialog.confirm button[value=ok]'); await settle();
  assert.deepEqual(await evaluate('fx.stopped'), ['x1', 'x4', 'x6'], "an agent's Stop stops its terminal");
  // A terminal that ended elsewhere: its pane goes (main), a message says so.
  await evaluate("fx.cbs.onEnded({ id: 'x3', title: 'pwsh' })"); await settle();
  assert.equal(await evaluate("[...document.querySelectorAll('.toast-item .toast-text')].some(el => el.textContent === '\"pwsh\" ended')"), true);

  // ---------- a pane that goes takes its terminal's view with it ----------
  const layout = root => `fx.ws = structuredClone(fx.ws); fx.ws.tabs.t1.root = ${JSON.stringify(root)}; fx.ws.tabs.t1.focus = 'x2'; for (const x of fx.ws.terminals) if (x.id === 'x1') x.paned = ${JSON.stringify(JSON.stringify(root).includes('x1'))}; fx.cbs.onWorkspace(fx.ws)`;
  const shownText = "(() => { const b = termViews.get('x1').term.buffer.active; let s = ''; for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + '\\\\n'; return s; })()";
  await evaluate(layout({ term: 'x2' })); await settle();
  assert.equal(await evaluate("termViews.has('x1')"), false, "a hidden pane's terminal has no view any more");
  assert.equal(await evaluate("document.querySelectorAll('.pane[data-term=x1], .term-host').length"), 1, 'only the shown pane is in the page');
  // Output that comes for it afterwards (sent before main heard of the hiding) has nothing to go to.
  await evaluate("fx.cbs.onData({ id: 'x1', data: 'late output', end: 99 })"); await settle();
  assert.equal(await evaluate("termViews.has('x1')"), false, 'no view is made for a terminal without a pane');
  // Shown again: a new view, attached anew - what it missed is in the scrollback, shown once.
  const attaches = await evaluate("fx.attached.filter(id => id === 'x1').length");
  await evaluate(layout({ dir: 'right', ratio: 0.5, a: { term: 'x1' }, b: { term: 'x2' } })); await settle(200);
  assert.equal(await evaluate("fx.attached.filter(id => id === 'x1').length"), attaches + 1, 'attached anew');
  assert.equal((await evaluate(shownText)).split('agentdeck $').length - 1, 1, 'the scrollback once');
  // The space's last tab goes: no pane is left in the page, nor any view.
  await evaluate("fx.ws = structuredClone(fx.ws); fx.ws.spaces['c:/work/agentdeck'] = { tabs: [], active: '' }; fx.ws.tabs = {}; for (const x of fx.ws.terminals) x.paned = false; fx.cbs.onWorkspace(fx.ws)"); await settle();
  assert.equal(await evaluate("document.querySelectorAll('.pane[data-term]').length"), 0, 'no pane lingers after its tab went');
  assert.equal(await evaluate("termViews.size"), 0);
  assert.equal(await evaluate("$('spaceEmpty').hidden"), false);

  // ---------- Project sessions: hiding and the age filter ----------
  // Two more sessions of the project: two days old and forty days old. s1 runs, so it is always listed.
  await evaluate("fx.data.sessions.push({ id: 'old2', agent: 'Claude', cwd: 'C:/work/agentdeck', title: 'Two days ago', prompt: '', updatedAt: Date.now() - 2 * 86400000 }, { id: 'old40', agent: 'Claude', cwd: 'C:/work/agentdeck', title: 'Forty days ago', prompt: '', updatedAt: Date.now() - 40 * 86400000 })");
  // The sessions as a new scan brings them (the fixture keeps only the last onDataChanged subscriber).
  const rescanSessions = () => evaluate('raw = structuredClone(fx.data); prepare(); render()');
  await rescanSessions(); await settle();
  const seRows = "[...document.querySelectorAll('#spaceEmpty .se-row')].map(r => r.dataset.key).join()";
  const seClick = selector => evaluate(`document.querySelector(${JSON.stringify('#spaceEmpty ' + selector)}).click()`);
  assert.equal(await evaluate(seRows), 'Claude:s1,Claude:old2,Claude:old40');
  await seClick('[data-se="age"][data-days="7"]'); await settle();
  assert.equal(await evaluate(seRows), 'Claude:s1,Claude:old2', 'a week: the older session is left out');
  assert.match(await evaluate("document.querySelector('#spaceEmpty .se-notes').textContent"), /1/, 'and counted');
  assert.equal(await evaluate("document.querySelector('#spaceEmpty .se-row[data-key=\"Claude:s1\"] [data-se]')"), null, 'a running session has no eye');
  await seClick('.se-row[data-key="Claude:old2"] [data-se="hide"]'); await settle();
  assert.equal(await evaluate(seRows), 'Claude:s1', 'a hidden session leaves the list');
  await seClick('[data-se="show-hidden"]'); await settle();
  assert.equal(await evaluate("document.querySelector('#spaceEmpty .se-row.concealed').dataset.key"), 'Claude:old2', 'shown dimmed on request');
  // The custom field: focused when opened, and a number being typed survives a redraw of the view.
  await seClick('[data-se="custom"]'); await settle();
  assert.equal(await evaluate("document.activeElement.dataset.se"), 'days', 'Custom puts the cursor in its field');
  await evaluate("document.activeElement.value = '12'; fx.data.sessions.find(s => s.id === 'old2').title = 'Renamed meanwhile'");
  await rescanSessions(); await settle();
  assert.equal(await evaluate("document.activeElement.dataset.se + document.activeElement.value"), 'days12', 'typing survives a redraw');
  await evaluate("document.activeElement.value = '60'; document.activeElement.dispatchEvent(new Event('change', { bubbles: true }))"); await settle();
  assert.equal(await evaluate(seRows), 'Claude:s1,Claude:old2,Claude:old40', 'sixty days: all three');
  // Hidden items revealed everywhere: nothing to switch here.
  await evaluate("writeHidden({ ...readHidden(), reveal: true }); prepare(); render()"); await settle();
  assert.equal(await evaluate("document.querySelector('#spaceEmpty [data-se=\"show-hidden\"]')"), null, 'no switch while hidden items are revealed');
  await evaluate("writeHidden({ ...readHidden(), reveal: false }); prepare(); render()"); await settle();
  await seClick('.se-row[data-key="Claude:old2"] [data-se="unhide"]'); await settle();
  await seClick('[data-se="age"][data-days="0"]'); await settle();
  await evaluate("fx.data.sessions = fx.data.sessions.filter(s => !s.id.startsWith('old'))");
  await rescanSessions(); await settle();
  assert.equal(await evaluate(seRows), 'Claude:s1');

  // ---------- keyboard ----------
  await evaluate("document.querySelector('#agents .agent').focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))");
  assert.equal(await evaluate("document.activeElement === document.querySelectorAll('#agents .agent')[1]"), true, 'the arrows walk the agents');
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }))"); await settle();
  assert.equal(await evaluate("document.querySelectorAll('.menu').length"), 1, "the Menu key opens a session's menu");
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");

  // ---------- status bar ----------
  assert.equal(await evaluate("document.querySelectorAll('#limits .machine-status').length"), 4);
  assert.equal(await evaluate("document.querySelectorAll('#limits .machine-status.chip').length"), 3, 'the other computers are short chips');
  assert.equal(await evaluate("document.querySelector('#limits [data-machine=node-b] .machine-fullest').className.includes('danger')"), true);
  assert.equal(await evaluate("$('limits').scrollWidth <= $('limits').clientWidth"), true, 'the computers fit without scrolling');
  assert.equal(await evaluate("$('limits').textContent.includes('Limits ?')"), false);
  assert.equal(await evaluate("document.querySelector('#limits .machine-status:not(.chip) .lim-value').textContent"), '16%', 'this computer shows its limits in full');
  // Pointing at a computer brings its card: every limit with a bar, then the computer's own figures.
  await evaluate("document.querySelector('#limits [data-card=node-b]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); 0"); await settle();
  assert.equal(await evaluate("document.querySelector('.machine-card').hidden"), false);
  assert.equal(await evaluate("document.querySelector('.machine-card header b').textContent"), 'WORK-02');
  assert.equal(await evaluate("document.querySelectorAll('.machine-card .mc-part.claude .mc-row').length"), 2);
  assert.equal(await evaluate("document.querySelector('.machine-card .mc-row.danger .mc-v').textContent"), '98%');
  assert.equal(await evaluate("(() => { const r = document.querySelector('.machine-card').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0; })()"), true, 'the card stays inside the window');
  assert.equal(await evaluate("document.querySelectorAll('#limits [title], #limits [data-tip]').length"), 0, 'the card is the only tooltip of the bar');
  await capture('status-card');
  await evaluate("document.querySelector('#limits [data-card=local]').dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); 0"); await settle();
  assert.equal(await evaluate("document.querySelector('.machine-card header b').textContent"), 'WORK-01');
  await capture('status-card-local');
  await evaluate("$('limits').dispatchEvent(new MouseEvent('mouseleave')); 0"); await settle();
  assert.equal(await evaluate("document.querySelector('.machine-card').hidden"), true);
  await click('#limits [data-machine=node-b]');
  assert.equal(await evaluate("document.querySelectorAll('#limits .machine-status.chip').length"), 2, 'a chip opens to the full figures');
  await capture('status-open');
  await click('#limits [data-machine=node-b]');

  // A processor that is nearly full beats in red: on the chip of its computer, and in the card.
  assert.equal(await evaluate("document.querySelectorAll('#limits .hot').length"), 0);
  await evaluate("fx.nodes = structuredClone(fx.nodes); fx.nodes[0].resources.cpu = 97; fx.cbs.onNodesChanged(fx.nodes); 0"); await settle();
  assert.equal(await evaluate("document.querySelector('#limits [data-machine=node-a]').classList.contains('hot')"), true);
  assert.equal(await evaluate("document.querySelector('#limits [data-machine=node-a] .resource-value.hot').textContent"), '97%');
  // A machine that asks for reduced motion (a remote desktop session) gets the red chip without the beat.
  assert.equal(await evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches ? 'hot-chip' : getComputedStyle(document.querySelector('#limits [data-machine=node-a]')).animationName"), 'hot-chip');
  await capture('status-hot');
  await evaluate("fx.nodes = structuredClone(fx.nodes); fx.nodes[0].resources.cpu = 11; fx.cbs.onNodesChanged(fx.nodes); 0"); await settle();

  // ---------- sidebar splitters ----------
  // Projects / Agents / Terminals: each line resizes only the section below it, the projects keep at least 120px, the
  // dragged heights are kept and restored, and the Agents | Terminals line is there only with the Terminals section.
  {
    const box = id => evaluate(`(() => { const r = $('${id}').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; })()`);
    const shown = id => evaluate(`getComputedStyle($('${id}')).display !== 'none'`);
    const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) <= 2, `${message}: ${actual} is not ~${expected}`);
    const stored = () => evaluate("[localStorage.getItem('agentdeck.agentsHeight'), localStorage.getItem('agentdeck.termsHeight')]");
    // A real pointer: down on the line's middle, moved to toY, up.
    const drag = async (id, toY) => {
      const [x, y] = await evaluate(`(() => { const r = $('${id}').getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()`);
      toY = Math.round(toY);
      win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 }); await settle(30);
      for (const at of [Math.round((y + toY) / 2), toY]) { win.webContents.sendInputEvent({ type: 'mouseMove', x, y: at, button: 'left', modifiers: ['leftButtonDown'] }); await settle(30); }
      win.webContents.sendInputEvent({ type: 'mouseUp', x, y: toY, button: 'left', clickCount: 1 }); await settle();
    };
    const key = async (id, name) => { await evaluate(`$('${id}').dispatchEvent(new KeyboardEvent('keydown', { key: '${name}', bubbles: true })); 0`); await settle(); };
    const dblclick = async id => { await evaluate(`$('${id}').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); 0`); await settle(); };
    await evaluate("window.keptTerms = fx.ws.terminals; fx.ws = structuredClone(fx.ws); fx.ws.terminals = []; fx.cbs.onWorkspace(fx.ws); 0"); await poll(); await settle(150);

    // No Terminals section: one line, which sizes the agents.
    assert.equal(await evaluate("$('sideTerms').hidden"), true);
    assert.equal(await shown('sideSplitter'), true);
    assert.equal(await shown('termsSplitter'), false, 'no line above a hidden Terminals section');
    assert.equal(await evaluate("[$('sideSplitter'), $('termsSplitter')].every(el => el.getAttribute('role') === 'separator' && el.getAttribute('aria-orientation') === 'horizontal' && el.tabIndex === 0 && el.title === 'Drag to resize. Double-click: default height.')"), true);
    let agents = await box('sideAgents');
    await drag('sideSplitter', agents.bottom - 250);
    near((await box('sideAgents')).height, 250, 'the agents take the dragged height');
    near((await box('sideAgents')).bottom, agents.bottom, "the agents' bottom stays");
    assert.equal(Number((await stored())[0]), Math.round((await box('sideAgents')).height));
    const dragged = (await box('sideAgents')).height;
    await key('sideSplitter', 'ArrowUp');
    near((await box('sideAgents')).height, dragged + 16, 'ArrowUp: taller');
    await key('sideSplitter', 'ArrowDown'); await key('sideSplitter', 'ArrowDown');
    near((await box('sideAgents')).height, dragged - 16, 'ArrowDown: shorter');
    await drag('sideSplitter', (await box('sideProjects')).top);
    near((await box('sideProjects')).height, 120, 'dragged to the top, the projects keep their minimum');
    await drag('sideSplitter', (await box('sideAgents')).bottom + 50);
    near((await box('sideAgents')).height, 80, 'dragged to the bottom, the agents keep their minimum');
    await dblclick('sideSplitter');
    assert.equal(await evaluate("$('sideOverview').style.getPropertyValue('--agents-h')"), '', 'a double-click: the default height again');
    assert.deepEqual(await stored(), [null, null]);

    // With terminals: two lines, each resizes only its own section.
    await evaluate(`(() => {
      const shell = (id, cwd, ago) => ({ id, node: '', cwd, title: 'pwsh', exited: false, paned: false, createdAt: Date.now() - ago, viewers: [], driver: null, legacy: false, note: '' });
      fx.ws = structuredClone(fx.ws); fx.ws.terminals = [shell('y1', 'C:/work/docs', 1000), shell('y2', 'C:/work/demo-web', 2000), shell('y3', 'C:/work/agentdeck', 3000)]; fx.cbs.onWorkspace(fx.ws);
    })(); 0`); await poll(); await settle(150);
    assert.equal(await evaluate("$('sideTerms').hidden"), false);
    assert.equal(await shown('termsSplitter'), true, 'a line above the Terminals section');
    assert.equal(await evaluate("getComputedStyle($('sideTerms')).borderTopWidth"), '0px', 'the line, not a border too');
    const terms = await box('sideTerms');
    agents = await box('sideAgents');
    await drag('sideSplitter', agents.bottom - 200);
    near((await box('sideAgents')).height, 200, 'the agents take the dragged height above the terminals');
    near((await box('sideTerms')).height, terms.height, 'the terminals keep theirs');
    const overview = await box('sideOverview');
    await drag('termsSplitter', terms.bottom - overview.height * 0.4);
    near((await box('sideTerms')).height, overview.height * 0.4, 'the terminals take the dragged height, more than 30% too');
    near((await box('sideAgents')).height, 200, 'the agents keep theirs');
    await key('termsSplitter', 'ArrowDown');
    near((await box('sideTerms')).height, overview.height * 0.4 - 16, 'ArrowDown: shorter terminals');
    await drag('termsSplitter', overview.top);
    near((await box('sideProjects')).height, 120, 'the terminals stop where the projects keep their minimum');
    near((await box('sideAgents')).height, 200, 'and the agents keep theirs');
    await key('termsSplitter', 'ArrowUp'); await key('sideSplitter', 'ArrowUp');
    near((await box('sideProjects')).height, 120, 'nor the keys take the projects below it');
    const [agentsH, termsH] = (await stored()).map(Number);
    near(agentsH, 200, 'the agents height is kept'); assert.ok(termsH > overview.height * 0.4, 'the terminals height is kept');
    await drag('termsSplitter', (await box('sideTerms')).top + 150);
    const kept = await evaluate("[$('sideAgents').getBoundingClientRect().height, $('sideTerms').getBoundingClientRect().height]");
    await capture('sidebar-splitters');
    // Restored as the window opens: the stored heights again.
    await evaluate("$('sideOverview').style.removeProperty('--agents-h'); $('sideOverview').style.removeProperty('--terms-h'); restoreSplit(AGENTS_SPLIT); restoreSplit(TERMS_SPLIT); 0"); await settle();
    assert.deepEqual(await evaluate("[$('sideAgents').getBoundingClientRect().height, $('sideTerms').getBoundingClientRect().height]"), kept, 'the stored heights are restored');
    // A smaller window than they were dragged in: the projects keep their minimum, nothing spills out of the sidebar.
    win.setSize(1500, 600); await settle(200);
    assert.ok((await box('sideProjects')).height >= 119, 'a small window: the projects keep their minimum');
    assert.ok((await box('sideTerms')).bottom <= (await box('sideOverview')).bottom + 1, 'a small window: the terminals stay inside');
    win.setSize(1500, 900); await settle(200);
    // The Git tab hides the overview with its lines; back, the heights are as they were.
    await click('#sideTabGit');
    assert.equal(await evaluate("$('sideOverview').hidden"), true);
    await click('#sideTabProjects'); await settle();
    assert.deepEqual(await evaluate("[$('sideAgents').getBoundingClientRect().height, $('sideTerms').getBoundingClientRect().height]"), kept);
    await dblclick('termsSplitter');
    assert.equal(await evaluate("$('sideOverview').style.getPropertyValue('--terms-h')"), '');
    near((await box('sideAgents')).height, 200, "the terminals' reset leaves the agents");
    await dblclick('sideSplitter');
    assert.deepEqual(await stored(), [null, null]);
    await evaluate("fx.ws = structuredClone(fx.ws); fx.ws.terminals = keptTerms; fx.cbs.onWorkspace(fx.ws); 0"); await poll(); await settle(150);
  }

  // ---------- which computer a terminal runs on ----------
  assert.equal(await evaluate("document.querySelectorAll('.term-node').length"), 0, 'no marks while everything runs here');
  // The tab went with the checks above: one with this computer's terminal and one of another computer's.
  await evaluate(`fx.ws = structuredClone(fx.ws); fx.ws.terminals = [{ ...fx.ws.terminals.find(x => x.id === 'x1'), paned: true }, { id: 'r1', node: 'node-a', cwd: 'D:/src/clinicdesk', title: 'pwsh', exited: false, paned: true, viewers: [], driver: null }];
    fx.ws.spaces['c:/work/agentdeck'] = { tabs: ['t1'], active: 't1' };
    fx.ws.tabs = { t1: { id: 't1', space: 'c:/work/agentdeck', name: '', focus: 'x1', zoom: '', root: { dir: 'right', ratio: 0.5, a: { term: 'x1' }, b: { term: 'r1' } } } }; fx.cbs.onWorkspace(fx.ws); 0`); await settle(150);
  assert.equal(await evaluate("document.querySelector('.pane[data-term=r1] .term-node.remote').textContent"), 'StudioPc');
  assert.equal(await evaluate("document.querySelector('.pane[data-term=x1] .term-node.local').textContent"), 'WORK-01');
  assert.equal(await evaluate("document.querySelector('.wtab .term-node').title"), 'StudioPc, WORK-01');
  await capture('computers');

  // ---------- by device, light theme, narrow ----------
  await click('#projectView'); await settle();
  assert.equal(await evaluate("$('deviceChips').scrollWidth <= $('deviceChips').clientWidth"), true, 'every computer chip is in view');
  assert.equal(await evaluate("document.querySelectorAll('#projects .proj.dev').length"), 4);
  assert.equal(await evaluate("document.querySelectorAll('#projects .proj.in-dev').length > 0"), true);
  await capture('by-device');
  await click('#projectView');
  await evaluate("document.documentElement.dataset.theme = 'light'"); await capture('light');
  await evaluate("delete document.documentElement.dataset.theme");
  win.setSize(1000, 700); await capture('narrow');
  assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true);

  // ---------- dragging sidebar rows and hiding by drag ----------
  win.setSize(1500, 900); await settle(150);
  // Tab t1: y1 | y2, tab t2: y6 - shells here with panes; y3 a shell here and y4 one on another computer, no pane here;
  // a session there running in terminal y9, known only from its live state; s2 here runs outside AgentDeck.
  await evaluate(`(() => {
    const now = Date.now(), me = { id: 'self', name: 'WORK-01', kind: 'desktop', me: true };
    const term = (id, extra) => ({ id, node: '', cwd: 'C:/work/agentdeck', title: 'pwsh', exited: false, paned: false, createdAt: now, viewers: [], driver: null, legacy: false, note: '', ...extra });
    fx.ws = { activeSpace: 'c:/work/agentdeck', spaces: { 'c:/work/agentdeck': { tabs: ['t1', 't2'], active: 't1' } },
      tabs: { t1: { id: 't1', space: 'c:/work/agentdeck', name: '', focus: 'y1', zoom: '', root: { dir: 'right', ratio: 0.5, a: { term: 'y1' }, b: { term: 'y2' } } },
        t2: { id: 't2', space: 'c:/work/agentdeck', name: 'logs', focus: 'y6', zoom: '', root: { term: 'y6' } } },
      terminals: [term('y1', { paned: true, viewers: [me] }), term('y2', { paned: true, viewers: [me], createdAt: now - 1000 }), term('y6', { paned: true, viewers: [me], createdAt: now - 1500 }),
        term('y3', { cwd: 'C:/work/docs', createdAt: now - 2000 }), term('y4', { node: 'node-a', cwd: 'D:/src/clinicdesk', title: 'bash · StudioPc', createdAt: now - 3000 })] };
    fx.nodes = structuredClone(fx.nodes);
    fx.nodes[0].data.sessions = [{ id: 'rs1', agent: 'Claude', cwd: 'D:/src/clinicdesk', title: 'Tidy the invoice export', prompt: 'Tidy the invoice export', updatedAt: now - 60000 }];
    fx.nodes[0].live = [{ agent: 'Claude', id: 'rs1', cwd: 'D:/src/clinicdesk', status: 'busy', pid: 7, startedAt: now - 90000, activityAt: now, statusAt: now, term: 'y9' }];
    // fx.cbs keeps one listener per event (the status bar's): the sidebar's own (nodes-ui.js) is called directly.
    fx.cbs.onNodesChanged(fx.nodes); applyNodes(fx.nodes); fx.cbs.onWorkspace(fx.ws);
    // A drag as the browser runs it: dragstart on the row or header, dragover and drop where the pointer is (a share of
    // the target's box), dragend on the source. Answers whether the target took it.
    window.dragFire = (el, type, dt, at = [0.5, 0.5]) => {
      const r = el.getBoundingClientRect();
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width * at[0], clientY: r.top + r.height * at[1] });
      el.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    window.dragTo = (from, to, at) => {
      const dt = new DataTransfer(), src = document.querySelector(from), target = document.querySelector(to);
      fx.wsCommands.length = 0;
      dragFire(src, 'dragstart', dt);
      const over = dragFire(target, 'dragover', dt, at);
      if (over) dragFire(target, 'drop', dt, at);
      dragFire(src, 'dragend', dt);
      return over;
    };
  })(); 0`);
  await poll(); await settle(200);
  const dragTo = async (from, to, at) => {
    const over = await evaluate(`dragTo(${JSON.stringify(from)}, ${JSON.stringify(to)}, ${JSON.stringify(at)})`);
    await settle();
    return { over, commands: await evaluate('fx.wsCommands') };
  };
  const SIDE_AT = { left: [0.05, 0.5], right: [0.95, 0.5], up: [0.5, 0.05], down: [0.5, 0.95], center: [0.5, 0.5] };
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#terms .agent')].map(el => el.dataset.key)"), ['term:y1', 'term:y2', 'term:y6', 'term:y3', 'term:y4']);
  assert.equal(await evaluate("[...document.querySelectorAll('#terms .agent')].every(el => el.draggable)"), true, 'every Terminals row can be dragged');
  // A pane's drag whose dragend was lost (a tab sprang up under it and redrew the panes) leaves nothing for the next
  // drag: a file or a selection dragged over a pane or the tab bar moves no pane, and the pointer moving clears the rest.
  const stale = await evaluate(`(() => {
    fx.wsCommands.length = 0;
    dragFire(document.querySelector('.pane[data-term=y1] .pane-head'), 'dragstart', new DataTransfer());
    const other = new DataTransfer(), pane = document.querySelector('.pane[data-term=y2] .pane-body');
    other.setData('text/plain', 'not a pane');
    const taken = [dragFire(pane, 'dragover', other, [0.95, 0.5]), dragFire(pane, 'drop', other, [0.95, 0.5]),
      dragFire(document.querySelector('#tabbar'), 'dragover', other), dragFire(document.querySelector('#tabbar'), 'drop', other),
      dragFire(document.querySelector('#sideOverview'), 'dragover', other)];
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
    const again = new DataTransfer();
    again.setData('application/x-agentdeck-layout', 'y1');
    taken.push(dragFire(pane, 'dragover', again, [0.95, 0.5]));
    return { taken, commands: fx.wsCommands.slice() };
  })()`);
  assert.deepEqual(stale, { taken: [false, false, false, false, false, false], commands: [] }, 'a lost dragend leaves no pane to move');
  // A terminal with no pane here, dropped on a side of a pane: it opens there, beside that pane.
  for (const side of ['right', 'left', 'up', 'down']) {
    const r = await dragTo('#terms [data-key="term:y3"]', '.pane[data-term=y2] .pane-body', SIDE_AT[side]);
    assert.deepEqual(r.commands, [{ cmd: 'open-term', term: 'y3', place: side, at: 'y2' }], `a Terminals row dropped on the ${side} of a pane`);
  }
  // While it is over the pane, that side lights up.
  await evaluate("(() => { const dt = new DataTransfer(); dragFire(document.querySelector('#terms [data-key=\"term:y3\"]'), 'dragstart', dt); dragFire(document.querySelector('.pane[data-term=y1] .pane-body'), 'dragover', dt, [0.05, 0.5]); window.heldDrag = dt; })(); 0");
  assert.equal(await evaluate("document.querySelector('.pane[data-term=y1]').classList.contains('drop-left')"), true);
  await capture('drag-row-onto-pane');
  await evaluate("dragFire(document.querySelector('#terms [data-key=\"term:y3\"]'), 'dragend', heldDrag); 0");
  assert.equal(await evaluate("document.querySelectorAll('.pane[class*=drop-]').length"), 0, 'the marks go with the drag');
  // The middle of a pane, or the tab bar: a tab of its own.
  assert.deepEqual((await dragTo('#terms [data-key="term:y3"]', '.pane[data-term=y1] .pane-body', SIDE_AT.center)).commands, [{ cmd: 'open-term', term: 'y3', place: 'tab' }]);
  assert.deepEqual((await dragTo('#terms [data-key="term:y3"]', '#tabbar', [0.9, 0.5])).commands, [{ cmd: 'open-term', term: 'y3', place: 'tab' }]);
  // On another computer: the same command, main finds it there.
  assert.deepEqual((await dragTo('#terms [data-key="term:y4"]', '.pane[data-term=y1] .pane-body', SIDE_AT.down)).commands, [{ cmd: 'open-term', term: 'y4', place: 'down', at: 'y1' }]);
  // An agent on another computer, in a terminal known only from its live state.
  const remoteAgent = '#agents [data-key="node:node-a:Claude:rs1"]';
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(remoteAgent)}).draggable`), true);
  assert.deepEqual((await dragTo(remoteAgent, '.pane[data-term=y2] .pane-body', SIDE_AT.right)).commands, [{ cmd: 'open-term', term: 'y9', place: 'right', at: 'y2' }]);
  // A terminal with a pane here moves: beside the pane it is dropped on, out of its tab from the tab bar; onto its own
  // pane nothing happens.
  assert.deepEqual((await dragTo('#terms [data-key="term:y6"]', '.pane[data-term=y1] .pane-body', SIDE_AT.up)).commands, [{ cmd: 'move-pane', term: 'y6', into: 't1', at: 'y1', side: 'up' }]);
  assert.deepEqual((await dragTo('#terms [data-key="term:y2"]', '.pane[data-term=y1] .pane-body', SIDE_AT.left)).commands, [{ cmd: 'move-pane', term: 'y2', into: 't1', at: 'y1', side: 'left' }]);
  assert.deepEqual((await dragTo('#terms [data-key="term:y2"]', '#tabbar', [0.9, 0.5])).commands, [{ cmd: 'detach-pane', term: 'y2' }]);
  assert.deepEqual((await dragTo('#terms [data-key="term:y6"]', '#tabbar', [0.9, 0.5])).commands, [{ cmd: 'focus', term: 'y6' }], 'alone in its tab: it has a tab of its own');
  const own = await dragTo('#terms [data-key="term:y2"]', '.pane[data-term=y2] .pane-body', SIDE_AT.left);
  assert.deepEqual([own.over, own.commands], [false, []], 'its own pane does not take it');
  // A session running outside AgentDeck cannot be dragged anywhere.
  assert.equal(await evaluate("document.querySelector('#agents [data-key=\"Claude:s2\"]').draggable"), false);
  const outside = await dragTo('#agents [data-key="Claude:s2"]', '.pane[data-term=y1] .pane-body', SIDE_AT.right);
  assert.deepEqual([outside.over, outside.commands], [false, []]);
  // Held over another tab while dragging a row, that tab comes up so its panes can take the drop.
  await evaluate("(() => { const dt = new DataTransfer(); fx.wsCommands.length = 0; dragFire(document.querySelector('#terms [data-key=\"term:y3\"]'), 'dragstart', dt); dragFire(document.querySelector('.wtab[data-tab=t2]'), 'dragover', dt); window.heldDrag = dt; })(); 0");
  await settle(800);
  assert.deepEqual(await evaluate("fx.wsCommands"), [{ cmd: 'tab', tab: 't2' }], 'a row held over a tab brings it up');
  await evaluate("dragFire(document.querySelector('#terms [data-key=\"term:y3\"]'), 'dragend', heldDrag); 0");
  // A pane's header or a tab dragged onto the sidebar: hidden (the terminal keeps running), the sidebar says so first.
  await evaluate("(() => { const dt = new DataTransfer(); dragFire(document.querySelector('.pane[data-term=y1] .pane-info'), 'dragstart', dt); window.heldOver = dragFire(document.querySelector('#projects'), 'dragover', dt); window.heldDrag = dt; })(); 0");
  assert.equal(await evaluate("heldOver && $('sideOverview').classList.contains('drop-hide')"), true);
  assert.equal(await evaluate("getComputedStyle($('sideOverview'), '::after').content"), '"Drop here to hide · the terminal keeps running"');
  await capture('drag-pane-onto-sidebar');
  await evaluate("dragFire(document.querySelector('.pane[data-term=y1] .pane-info'), 'dragend', heldDrag); 0");
  assert.equal(await evaluate("$('sideOverview').classList.contains('drop-hide')"), false);
  assert.deepEqual((await dragTo('.pane[data-term=y1] .pane-info', '#agents', [0.5, 0.5])).commands, [{ cmd: 'close-pane', term: 'y1' }]);
  assert.deepEqual((await dragTo('.wtab[data-tab=t1]', '#terms', [0.5, 0.5])).commands, [{ cmd: 'close-tab', tab: 't1' }]);
  // A project dragged in its list is not a pane: nothing is hidden.
  assert.equal(await evaluate("(() => { const dt = new DataTransfer(); const p = document.querySelector('#projects .proj[draggable]'); dragFire(p, 'dragstart', dt); dragFire($('agents'), 'dragover', dt); const over = $('sideOverview').classList.contains('drop-hide'); dragFire(p, 'dragend', dt); return over; })()"), false);
  // A project dragged near the list's bottom or top edge (#28): the list scrolls by itself, on with the pointer at
  // rest, and stops with the drag. The list is made shorter than its rows here.
  await evaluate("(() => { const box = $('projects'); box.style.flex = 'none'; box.style.height = '70px'; box.scrollTop = 0; })(); 0"); await settle();
  assert.ok(await evaluate("$('projects').scrollHeight > $('projects').clientHeight + 40"), 'the list is longer than its box');
  await evaluate("(() => { window.heldDrag = new DataTransfer(); dragFire(document.querySelector('#projects .proj[draggable]'), 'dragstart', heldDrag); dragFire($('projects'), 'dragover', heldDrag, [0.5, 0.97]); })(); 0");
  await settle(200);
  const scrolledDown = await evaluate("$('projects').scrollTop");
  assert.ok(scrolledDown > 20, 'down near the bottom edge');
  await settle(100);
  assert.ok(await evaluate("$('projects').scrollTop") > scrolledDown || await evaluate("$('projects').scrollTop + $('projects').clientHeight >= $('projects').scrollHeight - 1"), 'and on, with no further move of the pointer');
  await evaluate("dragFire($('projects'), 'dragover', heldDrag, [0.5, 0.5]); 0"); await settle(50);
  const rested = await evaluate("$('projects').scrollTop");
  await settle(100);
  assert.equal(await evaluate("$('projects').scrollTop"), rested, 'still in the middle');
  await evaluate("dragFire($('projects'), 'dragover', heldDrag, [0.5, 0.03]); 0"); await settle(150);
  const scrolledUp = await evaluate("$('projects').scrollTop");
  assert.ok(scrolledUp < rested, 'up near the top edge');
  await evaluate("dragFire($('projects'), 'dragover', heldDrag, [0.5, 0.97]); 0"); await settle(50);
  await evaluate("dragFire(document.querySelector('#projects .proj[draggable]'), 'dragend', heldDrag); 0");
  const ended = await evaluate("$('projects').scrollTop");
  await settle(150);
  assert.equal(await evaluate("$('projects').scrollTop"), ended, 'the drag ended: no more scrolling');
  // Something else dragged over the list (a pane) does not scroll it.
  await evaluate("(() => { $('projects').scrollTop = 0; window.heldDrag = new DataTransfer(); dragFire(document.querySelector('.pane[data-term=y1] .pane-info'), 'dragstart', heldDrag); dragFire($('projects'), 'dragover', heldDrag, [0.5, 0.97]); })(); 0");
  await settle(150);
  assert.equal(await evaluate("$('projects').scrollTop"), 0);
  await evaluate("(() => { dragFire(document.querySelector('.pane[data-term=y1] .pane-info'), 'dragend', heldDrag); const box = $('projects'); box.style.flex = ''; box.style.height = ''; box.scrollTop = 0; })(); 0"); await settle();
  // Dragging a pane onto another pane still moves it, as before.
  assert.deepEqual((await dragTo('.pane[data-term=y1] .pane-info', '.pane[data-term=y2] .pane-body', SIDE_AT.down)).commands, [{ cmd: 'move-pane', term: 'y1', into: 't1', at: 'y2', side: 'down' }]);

  // ---------- the rows name the deepest project and mark the pane in view (#18, #19) ----------
  // child-app is a project of its own inside parent-repo, which is listed first (its own session is the newer one);
  // the same on another computer. Tab t1: z1 (the session n1) | z2 (a shell), tab t2: z3.
  await evaluate(`(() => {
    const now = Date.now(), me = { id: 'self', name: 'WORK-01', kind: 'desktop', me: true };
    const term = (id, extra) => ({ id, node: '', cwd: 'D:/repos/parent-repo/apps/child-app', title: 'pwsh', exited: false, paned: true, createdAt: now, viewers: [me], driver: null, legacy: false, note: '', ...extra });
    const session = (id, cwd, title, updatedAt) => ({ id, agent: 'Claude', cwd, title, prompt: title, updatedAt });
    fx.data.registry.projects.push({ name: 'parent-repo', path: 'D:/repos/parent-repo' }, { name: 'child-app', path: 'D:/repos/parent-repo/apps/child-app' });
    fx.data.sessions.push(session('n0', 'D:/repos/parent-repo', 'Tidy the workspace file', now - 1000), session('n1', 'D:/repos/parent-repo/apps/child-app', 'Wire the child app', now - 50000));
    fx.live = [...fx.live, { agent: 'Claude', id: 'n1', cwd: 'D:/repos/parent-repo/apps/child-app', status: 'busy', pid: 300, startedAt: now - 90000, activityAt: now, statusAt: now }];
    fx.nodes = structuredClone(fx.nodes);
    fx.nodes[0].data.registry.projects.push({ name: 'Clinic API', path: 'D:/src/clinicdesk/services/api' });
    fx.nodes[0].data.sessions.push(session('rs2', 'D:/src/clinicdesk/services/api', 'Page the visit list', now - 70000));
    fx.nodes[0].live.push({ agent: 'Claude', id: 'rs2', cwd: 'D:/src/clinicdesk/services/api', status: 'busy', pid: 8, startedAt: now - 90000, activityAt: now, statusAt: now, term: 'z9' });
    fx.ws = { activeSpace: 'd:/repos/parent-repo/apps/child-app', spaces: { 'd:/repos/parent-repo/apps/child-app': { tabs: ['t1', 't2'], active: 't1' } },
      tabs: { t1: { id: 't1', space: 'd:/repos/parent-repo/apps/child-app', name: '', focus: 'z1', zoom: '', root: { dir: 'right', ratio: 0.5, a: { term: 'z1' }, b: { term: 'z2' } } },
        t2: { id: 't2', space: 'd:/repos/parent-repo/apps/child-app', name: '', focus: 'z3', zoom: '', root: { term: 'z3' } } },
      terminals: [term('z1', { agent: 'Claude', sessionId: 'n1', title: 'Claude' }), term('z2', { cwd: 'D:/repos/parent-repo/apps/child-app/src', createdAt: now - 1000 }), term('z3', { createdAt: now - 2000 }),
        term('z4', { node: 'node-a', cwd: 'D:/src/clinicdesk/services/api/db', title: 'bash · StudioPc', paned: false, viewers: [], createdAt: now - 3000 })] };
    fx.cbs.onNodesChanged(fx.nodes); applyNodes(fx.nodes); fx.cbs.onWorkspace(fx.ws);
  })(); 0`);
  await rescanSessions(); await poll(); await settle(150);
  const subOf = key => evaluate(`document.querySelector('.side [data-key="${key}"] .agent-sub').textContent`);
  assert.equal(await evaluate("(() => { const names = [...document.querySelectorAll('#projects .proj-name')].map(el => el.textContent); return names.indexOf('parent-repo') >= 0 && names.indexOf('parent-repo') < names.indexOf('child-app'); })()"), true, 'the outer project is listed first');
  assert.equal(await subOf('Claude:n1'), 'child-app', 'a session in a project nested in another goes by the nested one, as its space does');
  assert.equal(await subOf('term:z2'), 'child-app · This computer', 'a terminal too');
  assert.equal(await subOf('node:node-a:Claude:rs2'), 'Clinic API · StudioPc', 'and a session on another computer');
  assert.equal(await subOf('term:z4'), 'Clinic API · StudioPc · no pane here', 'and a terminal there');
  // Exactly one row is the current one: that of the focused pane. The other pane of the tab is only "shown"; a pane
  // in another tab is neither.
  const marked = state => evaluate(`[...document.querySelectorAll('.side .agent[data-pane="${state}"]')].map(el => el.dataset.key)`);
  assert.deepEqual([await marked('active'), await marked('shown')], [['Claude:n1'], ['term:z2']]);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.side .agent[aria-current]')].map(el => el.dataset.key)"), ['Claude:n1']);
  assert.equal(await evaluate("(() => { const el = document.querySelector('#terms [data-key=\"term:z3\"]'); return el.classList.contains('here') && !el.dataset.pane; })()"), true, 'a pane in another tab is not marked');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.side .agent[data-pane=active]'), '::before').width"), '3px', 'the current row has a bar on its edge, not only a colour');
  assert.equal(await evaluate("(() => { const bg = s => getComputedStyle(document.querySelector(s)).backgroundColor; const all = [bg('.side .agent[data-pane=active]'), bg('.side .agent[data-pane=shown]'), bg('#terms [data-key=\"term:z3\"]')]; return new Set(all).size; })()"), 3, 'current, shown and neither look different');
  await captureLight('agents-active-row-light'); await capture('agents-active-row');
  // The mark follows the focus: to the other pane, then to the other tab.
  await evaluate("runWorkspace('focus', { term: 'z2' }); 0"); await settle(150);
  assert.deepEqual([await marked('active'), await marked('shown')], [['term:z2'], ['Claude:n1']], 'the mark moves with the focus');
  await evaluate("fx.ws = structuredClone(fx.ws); fx.ws.spaces['d:/repos/parent-repo/apps/child-app'].active = 't2'; fx.cbs.onWorkspace(fx.ws); 0"); await settle(150);
  assert.deepEqual([await marked('active'), await marked('shown')], [['term:z3'], []], 'and with the tab');

  // ---------- a terminal started as an agent is an agent from its launch (#31, #32) ----------
  // What the hosts send (host/index.js liveAgents): a stand-in for each agent terminal with no live session - q1 a
  // Codex terminal with no session yet (by the terminal's id), q2 an OpenCode one started under a session nothing was
  // sent to, q4 a Codex one on another computer. q3 is a shell, q5 a shell an agent was typed into and has left.
  await evaluate(`(() => {
    const now = Date.now(), me = { id: 'self', name: 'WORK-01', kind: 'desktop', me: true }, cwd = 'D:/repos/parent-repo/apps/child-app';
    const term = (id, extra) => ({ id, node: '', cwd, title: 'pwsh', agent: '', sessionId: '', agentOnly: false, exited: false, paned: true, createdAt: now, viewers: [me], driver: null, legacy: false, note: '', ...extra });
    const standIn = (agent, id, term, extra) => ({ agent, id, cwd, pid: 900, status: 'running', statusAt: now - 5000, startedAt: now - 5000, activityAt: 0, subagents: [], term, ...extra });
    window.titleBefore = document.title;
    fx.live = [...fx.live, standIn('Codex', 'q1', 'q1', { unlinked: true }), standIn('OpenCode', 'ses_oc1', 'q2')];
    fx.nodes = structuredClone(fx.nodes);
    fx.nodes[0].live.push(standIn('Codex', 'q4', 'q4', { cwd: 'D:/src/clinicdesk/services/api', unlinked: true }));
    fx.ws = { activeSpace: cwd.toLowerCase(), spaces: { [cwd.toLowerCase()]: { tabs: ['t1'], active: 't1' } },
      tabs: { t1: { id: 't1', space: cwd.toLowerCase(), name: '', focus: 'q3', zoom: '', root: { dir: 'right', ratio: 0.5, a: { term: 'q1' }, b: { term: 'q3' } } } },
      terminals: [term('q1', { agent: 'Codex', agentOnly: true, title: 'Codex · child-app' }), term('q2', { agent: 'OpenCode', agentOnly: true, sessionId: 'ses_oc1', title: 'OpenCode · child-app', paned: false, createdAt: now - 1000 }),
        term('q3', { createdAt: now - 2000 }), term('q5', { agent: 'Claude', sessionId: 'left1', title: 'child-app', paned: false, createdAt: now - 3000 }),
        term('q4', { node: 'node-a', cwd: 'D:/src/clinicdesk/services/api', agent: 'Codex', agentOnly: true, title: 'Codex · api · StudioPc', paned: false, viewers: [], createdAt: now - 4000 })] };
    fx.cbs.onNodesChanged(fx.nodes); applyNodes(fx.nodes); fx.cbs.onWorkspace(fx.ws);
  })(); 0`);
  await rescanSessions(); await poll(); await settle(150);
  const agentKeys = () => evaluate("[...document.querySelectorAll('#agents .agent')].map(el => el.dataset.key)");
  const termKeys = () => evaluate("[...document.querySelectorAll('#terms .agent')].map(el => el.dataset.key)");
  const standIns = ['Codex:q1', 'OpenCode:ses_oc1', 'node:node-a:Codex:q4'];
  assert.deepEqual((await agentKeys()).filter(k => standIns.includes(k)).sort(), standIns.slice().sort(), 'each agent terminal is an agent row');
  assert.deepEqual(await termKeys(), ['term:q3', 'term:q5'], 'and none of them a Terminals row; a shell stays one, also one an agent has left');
  assert.equal(await evaluate("Number($('agentCount').textContent) === document.querySelectorAll('#agents .agent').length && Number($('termCount').textContent) === 2"), true, 'the counts are the rows');
  await evaluate("window.projectOfRow = el => { const own = el.querySelector('.agent-where')?.textContent; if (own) return own; while (el && !el.matches('.ablock')) el = el.previousElementSibling; return [el.querySelector('.ablock-name'), el.querySelector('.proj-node')].filter(Boolean).map(x => x.textContent).join(' · '); }; 0");
  const rowOf = key => `#agents [data-key="${key}"]`;
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('${standIns.map(rowOf).join(', ')}')].map(el => [el.querySelector('.agent-title').textContent, el.querySelector('.agent-mark').title || el.querySelector('.agent-mark').dataset.tip, projectOfRow(el)].join(' | ')).sort()`),
    ['New session | Codex | Clinic API · StudioPc', 'New session | Codex | child-app', 'New session | OpenCode | child-app'], 'an honest title, the agent, its project');
  const stateOf = key => evaluate(`(() => { const el = document.querySelector('${rowOf(key)} .st'); return [el.className, (el.title || el.dataset.tip).split('\\n').slice(0, 2).join(' / ')]; })()`);
  assert.deepEqual(await stateOf('Codex:q1'), ['st pulse other', 'Started / Open in a terminal; it has reported no state yet'], 'started, no state claimed: neither working nor ready');
  assert.equal(await evaluate("[...document.querySelectorAll('#agents .ablock')].some(el => el.querySelector('.ablock-name').textContent === 'child-app' && Number(el.querySelector('.count').textContent) >= 2)"), true, 'the sessions of one project stand together under its name');
  assert.equal(await evaluate("document.title === titleBefore"), true, 'the window title counts only what works or needs the user');
  assert.equal(await evaluate("document.querySelector('#projects .proj[data-path=\"D:/repos/parent-repo/apps/child-app\"] .proj-live').title || document.querySelector('#projects .proj[data-path=\"D:/repos/parent-repo/apps/child-app\"] .proj-live').dataset.tip"), '1 working, 2 ready', "the project's badge counts them");
  assert.deepEqual(await evaluate("getSessionView('d:/repos/parent-repo/apps/child-app', built.projects.find(p => p.n === 'd:/repos/parent-repo/apps/child-app').sessions).listed.filter(liveOf).map(sessionKey).sort()"),
    ['Claude:n1', 'Codex:q1', 'OpenCode:ses_oc1'], "the project's session list has them, as running");
  // The pane of such a terminal shows the same state (the headers follow the live state on a timer of their own); its
  // row is the current one's neighbour, a click brings it up.
  await evaluate("renderWorkspace(); 0");
  assert.equal(await evaluate("document.querySelector('.pane[data-term=q1] .pane-info .st')?.className"), 'st pulse other', 'the pane header has the state too');
  assert.equal(await evaluate(`document.querySelector('${rowOf('Codex:q1')}').dataset.pane`), 'shown');
  await evaluate("fx.wsCommands.length = 0; 0"); await click(rowOf('Codex:q1'));
  assert.deepEqual(await evaluate("fx.wsCommands"), [{ cmd: 'focus', term: 'q1' }]);
  await evaluate("fx.wsCommands.length = 0; 0"); await click(rowOf('OpenCode:ses_oc1'));
  assert.deepEqual(await evaluate("fx.wsCommands"), [{ cmd: 'open-term', term: 'q2', place: 'tab' }], 'one with no pane here opens in one');
  // Its menu: the terminal's actions; no session id to copy while there is none.
  await click(rowOf('Codex:q1') + ' [data-action=agent-menu]');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.menu button')].map(b => b.textContent.trim())"), ['Show terminal', 'Copy path', 'Open terminal', 'Open in Explorer', 'Stop']);
  await evaluate("closeGroupMenu(); 0");
  await click(rowOf('OpenCode:ses_oc1') + ' [data-action=agent-menu]');
  assert.equal(await evaluate("[...document.querySelectorAll('.menu button')].map(b => b.textContent.trim()).includes('Copy the session ID')"), true, 'started under a session: its id is there');
  await click('.menu button.danger'); await settle();
  assert.equal(await evaluate("document.querySelector('dialog.confirm h2').textContent"), 'Stop for everyone', 'Stop ends its terminal');
  await evaluate("document.querySelector('dialog.confirm button[value=cancel]').click(); 0"); await settle();
  // The search lists them among the running ones.
  await evaluate("window.searchPalette.open('new session'); 0"); await settle();
  assert.equal(await evaluate("[...document.querySelectorAll('#palList .pal-row')].filter(r => r.querySelector('.pal-title').textContent === 'New session' && r.querySelector('.st.pulse.other')).length"), 3);
  await evaluate("window.searchPalette.close(); 0");
  // The session reports: the Codex terminal is linked and its first turn runs, OpenCode's session is written and ready.
  // Each is the same one row, now the session's; nothing passes through Terminals.
  await evaluate(`(() => {
    const now = Date.now(), cwd = 'D:/repos/parent-repo/apps/child-app';
    fx.data.sessions.push({ id: 'cx1', agent: 'Codex', cwd, title: 'Add the visit filter', prompt: 'Add the visit filter', updatedAt: now },
      { id: 'ses_oc1', agent: 'OpenCode', cwd, title: 'Draft the invoice export', prompt: '', updatedAt: now });
    fx.live = fx.live.filter(l => !['q1', 'ses_oc1'].includes(l.id)).concat(
      { agent: 'Codex', id: 'cx1', cwd, pid: 900, status: 'busy', statusAt: now, startedAt: now - 5000, activityAt: now, subagents: [], term: 'q1' },
      { agent: 'OpenCode', id: 'ses_oc1', cwd, pid: 900, status: 'idle', statusAt: now, startedAt: now - 5000, activityAt: now, subagents: [], term: 'q2' });
    fx.ws = structuredClone(fx.ws);
    fx.ws.terminals.find(x => x.id === 'q1').sessionId = 'cx1';
    fx.cbs.onWorkspace(fx.ws);
  })(); 0`);
  await rescanSessions(); await poll(); await settle(150);
  assert.deepEqual((await agentKeys()).filter(k => /q1|cx1|ses_oc1/.test(k)).sort(), ['Codex:cx1', 'OpenCode:ses_oc1'], 'one row a terminal, the session\'s');
  assert.deepEqual(await evaluate(`['Codex:cx1', 'OpenCode:ses_oc1'].map(k => { const el = document.querySelector('#agents [data-key="' + k + '"]'); return [el.querySelector('.agent-title').textContent, el.querySelector('.st').className].join(' | '); })`),
    ['Add the visit filter | st spinner', 'Draft the invoice export | st pulse'], 'with its title and its state');
  assert.deepEqual(await termKeys(), ['term:q3', 'term:q5'], 'Terminals as it was');
  assert.equal(await evaluate("Number($('agentCount').textContent) === document.querySelectorAll('#agents .agent').length"), true);
  await capture('agent-terminals');
  // The device filter narrows both lists. Only the other computer chosen: no terminal of it is listed (its one is an
  // agent's), so the section stays, counts "0 / 2" and says why it is empty; the agents count reads the same way.
  await click('#projectView'); await click('#deviceChips [data-device-filter="node-a"]');
  assert.deepEqual(await termKeys(), []);
  assert.deepEqual(await evaluate("[$('sideTerms').hidden, $('termCount').textContent, document.querySelector('#terms .side-empty')?.textContent]"),
    [false, '0 / 2', 'No terminal is open on the chosen computers.'], 'every terminal filtered out: the section stays and says so');
  assert.equal(await evaluate("(([n, m]) => n === document.querySelectorAll('#agents .agent').length && m > n)($('agentCount').textContent.split(' / ').map(Number))"), true, 'the agents count is "n / m" too');
  // The toggle stays, lit, with no project listed: the filter is still cleared from it.
  assert.deepEqual(await evaluate("(() => { const kept = data.projects; data.projects = []; render(); const el = $('projectView'), seen = [el.hidden, el.getAttribute('aria-pressed')]; data.projects = kept; render(); return seen; })()"), [false, 'true']);
  await click('#deviceChips [data-device-filter=""]'); await click('#projectView');
  assert.deepEqual([await termKeys(), await evaluate("$('termCount').textContent")], [['term:q3', 'term:q5'], '2'], 'the filter cleared: every terminal again');

  // ---------- a computer with no project yet: its heading, its menu, a terminal in its home, a project added there ----------
  {
    const bare = '#projects .proj.dev.bare[data-device="node-b"]';
    const has = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}) !== null`);
    const menuItems = () => evaluate("[...document.querySelectorAll('.menu [data-i]')].map(b => [b.textContent.trim(), b.disabled])");
    const escape = async () => { await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))"); await settle(); };
    const both = [['Add project…', false], ['Open terminal', false]];
    assert.equal(await has(bare), true, 'a connected computer with no project has its heading in the one list');
    assert.equal(await has('#projects .proj.dev.bare[data-device="node-c"]'), false, 'an offline one has none: nothing can be done there now');
    assert.equal(await has('#projects .proj.dev.bare[data-device="local"]'), false, 'never this computer');
    // A click on the heading, a right-click and its "more" button all open the same menu.
    await click(bare);
    assert.deepEqual(await menuItems(), both);
    await escape();
    assert.equal(await has('.menu'), false);
    await evaluate(`document.querySelector(${JSON.stringify(bare)}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); 0`); await settle();
    assert.deepEqual(await menuItems(), both, 'on a right-click too');
    // Open terminal: from the menu, and from the heading's own button.
    await evaluate("document.querySelectorAll('.menu [data-i]')[1].click()"); await settle();
    await click(bare + ' [data-action=device-terminal]');
    assert.deepEqual(await evaluate('fx.homeTerms'), ['node-b', 'node-b'], 'main is asked for a terminal in that computer\'s home');
    // Add project: the folder is typed; what that computer refuses shows in the dialog, which stays for another try.
    await click(bare + ' [data-action=device-menu]');
    await evaluate("document.querySelector('.menu [data-i]').click()"); await settle();
    assert.deepEqual(await evaluate("[$('nodeProjectDialog').open, $('nodeProjectDir').value, $('nodeProjectTitle').textContent === 'Add a project on ' + fx.nodes.find(n => n.id === 'node-b').name]"), [true, '~/', true], 'no home known yet: the path starts from ~');
    await evaluate("$('nodeProjectDir').value = '   '; $('nodeProjectGo').click()"); await settle();
    assert.deepEqual(await evaluate("[$('nodeProjectDialog').open, $('nodeProjectHint').textContent, fx.addAsked || null]"), [true, "Type the folder's path.", null], 'nothing typed: main is not asked');
    await evaluate("fx.addError = 'The folder does not exist.'; $('nodeProjectDir').value = '~/nowhere'; $('nodeProjectGo').click()"); await settle();
    assert.deepEqual(await evaluate("[$('nodeProjectDialog').open, $('nodeProjectHint').textContent, $('nodeProjectHint').classList.contains('err')]"), [true, 'The folder does not exist.', true]);
    await evaluate("fx.addError = ''; $('nodeProjectDir').value = ' ~/shop '; $('nodeProjectGo').click()"); await settle();
    assert.deepEqual(await evaluate('fx.addAsked'), [['node-b', '~/nowhere'], ['node-b', '~/shop']]);
    assert.equal(await evaluate("$('nodeProjectDialog').open"), false);
    // The project is listed on that computer and chosen; the heading went with it.
    assert.equal(await evaluate("document.querySelector('#projects .proj[data-node=\"node-b\"] .proj-name')?.textContent"), 'shop');
    assert.equal(await evaluate("ui.selected"), 'node:node-b:/home/dev/shop');
    assert.equal(await has(bare), false, 'a computer with a project needs no heading of its own in the one list');
    // By device its heading has the tools too; this computer's and an offline relay's have what they had.
    await click('#projectView'); await settle();
    assert.equal(await has('#projects .proj.dev[data-device="node-b"] [data-action=device-menu]'), true);
    assert.equal(await has('#projects .proj.dev[data-device="local"] [data-action=device-menu]'), false);
    assert.equal(await evaluate("document.querySelector('#projects .proj.dev[data-device=\"node-c\"] [data-action=device-terminal]').disabled"), true, 'offline: the terminal waits');
    await click('#projects .proj.dev[data-device="node-c"] [data-action=device-menu]');
    assert.deepEqual(await menuItems(), [['Add project…', true], ['Open terminal', true]], 'offline: the menu says what there is, greyed');
    await escape();
    // A chip's right-click opens the menu as well; "All" and this computer's have none.
    await evaluate(`document.querySelector('#deviceChips [data-device-filter="node-b"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); 0`); await settle();
    assert.deepEqual(await menuItems(), both);
    await escape();
    await evaluate(`document.querySelector('#deviceChips [data-device-filter="local"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); 0`); await settle();
    assert.equal(await has('.menu'), false);
    await capture('device-menu');
    await click('#projectView');
  }

  // ---------- agent setup (agent-setup-ui.js): opened from the top bar, read for the shown project, closed again ----------
  assert.equal(await evaluate("$('agentSetup').hidden"), true, 'closed at first');
  await click('#agentSetupBtn'); await settle(100);
  // With nothing chosen before, the panel opens at its first part, the session's; the setup is the other.
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#panelTabs [data-panel-tab]')].map(b => [b.dataset.panelTab, b.getAttribute('aria-selected')])"), [['session', 'true'], ['setup', 'false']]);
  assert.deepEqual(await evaluate("[$('sessionItems').hidden, $('agentSetupSec').hidden]"), [false, true]);
  await click('#panelTabs [data-panel-tab="setup"]'); await settle(100);
  // The project of the focused pane on this computer: by now the nested child project of the steps above.
  assert.deepEqual(await evaluate("fx.setupAsked"), [["", "D:/repos/parent-repo/apps/child-app"]], "read on this computer for the focused pane's project");
  assert.deepEqual(await evaluate("[$('agentSetup').hidden, $('agentSetupBtn').getAttribute('aria-pressed'), localStorage.getItem('agentdeck.agentSetupOpen')]"), [false, 'true', '1']);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#agentSetupBody .as-agent')].map(d => [d.dataset.fold, d.open])"), [["Claude", true], ["Codex", true], ["OpenCode", false]], 'an agent with nothing starts folded');
  assert.equal(await evaluate("document.querySelectorAll('#agentSetupBody .as-row').length"), 10);
  assert.equal(await evaluate("document.querySelector('#agentSetupBody .as-row .as-mark.win') !== null"), true, 'the winner is marked');
  assert.match(await evaluate("[...document.querySelectorAll('#agentSetupBody .as-row')].find(r => r.textContent.includes('shared')).title"), /SAMPLE_API_KEY/);
  assert.equal(await evaluate("$('agentSetupWhere').title"), 'D:/repos/parent-repo/apps/child-app');
  await capture('agent-setup');
  await captureLight('agent-setup-light');
  // The window at its least width, with a sidebar and a panel dragged wide at a larger one: all three stay in it.
  await evaluate("document.querySelector('main').style.setProperty('--projects-w', '700px'); document.querySelector('main').style.setProperty('--setup-w', '640px'); 0");
  win.setSize(900, 700); await settle(200);
  const fit = await evaluate(`(() => { const box = s => document.querySelector(s).getBoundingClientRect(), panel = box('#agentSetup'), close = box('#agentSetupClose'), refresh = box('#agentSetupRefresh');
    return { inner: innerWidth, page: document.documentElement.scrollWidth, panelRight: panel.right, panelWidth: panel.width, closeRight: close.right, closeWidth: close.width,
      refreshLeft: refresh.left, work: box('main > .work').width, side: box('main > .side').width,
      closeOnTop: document.elementFromPoint(close.left + close.width / 2, close.top + close.height / 2)?.closest('#agentSetupClose') !== null }; })()`);
  assert.ok(fit.inner <= 904, `the window is at its least width, give or take the display's scale: ${fit.inner}`);
  assert.ok(fit.page <= fit.inner && fit.panelRight <= fit.inner + 0.5, `the panel ends inside the window: ${JSON.stringify(fit)}`);
  assert.ok(fit.closeWidth > 0 && fit.closeRight <= fit.inner + 0.5 && fit.refreshLeft >= fit.panelRight - fit.panelWidth && fit.closeOnTop, `Refresh and Close can be reached: ${JSON.stringify(fit)}`);
  assert.ok(fit.work >= 359.5 && fit.panelWidth >= 239.5 && fit.side >= 200, `each column keeps its least width: ${JSON.stringify(fit)}`);
  // With the widths nobody dragged too.
  await evaluate("document.querySelector('main').style.removeProperty('--projects-w'); document.querySelector('main').style.removeProperty('--setup-w'); 0"); await settle(100);
  const plain = await evaluate("(() => { const box = s => document.querySelector(s).getBoundingClientRect(); return { inner: innerWidth, panelRight: box('#agentSetup').right, closeRight: box('#agentSetupClose').right, work: box('main > .work').width }; })()");
  assert.ok(plain.panelRight <= plain.inner + 0.5 && plain.closeRight <= plain.inner + 0.5 && plain.work >= 359.5, `the default widths fit as well: ${JSON.stringify(plain)}`);
  win.setSize(1500, 900); await settle(200);
  // Folded by hand stays folded over a refresh; a redraw of the window does not read again.
  await evaluate("document.querySelector('#agentSetupBody .as-agent[data-fold=Codex]').open = false"); await settle();
  await rescan(); await settle();
  assert.equal(await evaluate("fx.setupAsked.length"), 1, 'the same project is not read again');
  await click('#agentSetupRefresh'); await settle(100);
  assert.equal(await evaluate("fx.setupAsked.length"), 2);
  assert.equal(await evaluate("document.querySelector('#agentSetupBody .as-agent[data-fold=Codex]').open"), false);
  // An older computer, or an error, is said in the panel.
  await evaluate("fx.setupAnswer = { error: 'failed', message: 'Boom' }"); await click('#agentSetupRefresh'); await settle(100);
  assert.match(await evaluate("$('agentSetupBody').textContent"), /Boom/);

  // ---------- the panel's second part, Session (session-items-ui.js): what the focused pane's session left behind ----------
  // An answer that takes longer than the timer between two questions: no second question while it is awaited (which
  // would give the first answer up), and it is drawn when it comes.
  const itemsAt = Date.now() - 60000;
  await evaluate(`fx.itemsAsked = []; fx.itemsHold = true; fx.itemsAnswer = { images: [], files: [{ path: 'D:/repos/parent-repo/apps/child-app/notes/PLAN.md', name: 'PLAN.md', op: 'write', at: ${itemsAt}, n: 1 }],
    links: [{ url: 'https://example.test/docs/page', from: 'user', at: ${itemsAt} }] }; 0`);
  await click('#panelTabs [data-panel-tab="session"]'); await settle(100);
  assert.deepEqual(await evaluate("fx.itemsAsked"), [["", "Codex", "cx1"]], "the focused pane's session is asked for");
  assert.equal(await evaluate("document.querySelector('#sessionItems .si-note .spinner') !== null"), true, 'it says it reads');
  await settle(5400);
  assert.equal(await evaluate("fx.itemsAsked.length"), 1, 'no second question while the first is awaited');
  await evaluate("fx.itemsHold = false; fx.itemsRelease(); 0"); await settle(100);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#sessionItems .si-tabs .n')].map(n => n.textContent)"), ['0', '1', '1']);
  // An answer that is not the lists: said as a failure, and nothing of it becomes a part of the page.
  await evaluate("fx.itemsAnswer = { images: { length: '<b id=\"siBad\">x</b>' }, files: [], links: [] }; 0");
  await click('#panelTabs [data-panel-tab="setup"]'); await click('#panelTabs [data-panel-tab="session"]'); await settle(100);
  assert.deepEqual(await evaluate("[document.querySelector('#siBad') === null, document.querySelector('#sessionItems .si-note')?.textContent, [...document.querySelectorAll('#sessionItems .si-tabs .n')].map(n => n.textContent).join()]"),
    [true, 'The session could not be read.', '0,0,0']);
  await evaluate("fx.itemsAnswer = { error: '<b id=\"siBad\">x</b>' }; 0");
  await click('#panelTabs [data-panel-tab="setup"]'); await click('#panelTabs [data-panel-tab="session"]'); await settle(100);
  assert.deepEqual(await evaluate("[document.querySelector('#siBad') === null, document.querySelector('#sessionItems .si-note')?.textContent]"), [true, 'The session could not be read.']);
  // Pictures: one kept in the transcript gets its thumbnail; one only named by its path is not read until opened.
  const dot = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const named = 'D:/repos/parent-repo/apps/child-app/shots/named one.png', written = 'D:/repos/parent-repo/apps/child-app/notes/PLAN.md';
  await evaluate(`fx.imageData = ${JSON.stringify(dot)}; fx.previewAsked = [];
    window.files = { preview: async (node, path) => { fx.previewAsked.push([node, path]); return { value: /\\.png$/.test(path) ? { kind: 'image', data: fx.imageData } : { kind: 'markdown', text: '# Plan' } }; } };
    fx.itemsAnswer = { images: [{ key: '10.20.m.0', at: ${itemsAt}, from: 'user', type: 'image/png', bytes: 70, path: '', name: '' }, { key: '', at: ${itemsAt - 1000}, from: 'user', type: '', bytes: 0, path: ${JSON.stringify(named)}, name: 'named one.png' }],
      files: [{ path: ${JSON.stringify(written)}, name: 'PLAN.md', op: 'write', at: ${itemsAt}, n: 1 }], links: [{ url: 'https://example.test/docs/page', from: 'user', at: ${itemsAt} }] }; 0`);
  await click('#panelTabs [data-panel-tab="setup"]'); await click('#panelTabs [data-panel-tab="session"]'); await settle(100);
  await click('#sessionItems [data-tab="images"]'); await settle(300);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#sessionItems .si-pic')].map(el => [el.querySelector('.si-name').textContent, el.querySelector('.si-thumb img') !== null, el.querySelector('.si-thumb svg') !== null, el.querySelector('.spinner') !== null, el.classList.contains('gone')])"),
    [['Pasted picture', true, false, false, false], ['named one.png', false, true, false, false]], 'a thumbnail from the transcript, a sign for a path');
  assert.deepEqual(await evaluate("[fx.imagesAsked, fx.previewAsked]"), [['10.20.m.0'], []], 'no file is read for a tile');
  await capture('session-items');
  // Opened, the path's picture is a file of that computer: its whole path under its name, a picture's tools.
  const previewNow = () => evaluate(`(() => { const d = $('filesPreview'), where = d.querySelector('.fpv-path'), img = d.querySelector('.fpv-body.image img');
    return { open: d.open, title: d.querySelector('h2').textContent, path: where.textContent, tip: where.title, pathHidden: where.hidden, picture: Boolean(img?.naturalWidth), draggable: img ? img.getAttribute('draggable') : null,
      tools: !d.querySelector('.fpv-tools').hidden, zoom: d.querySelector('[data-zoom]').textContent, kind: d.querySelector('.fpv-body').className }; })()`);
  await click('#sessionItems .si-pic:nth-child(2)'); await settle(300);
  assert.deepEqual(await evaluate("fx.previewAsked"), [['', named]], 'read when opened');
  let pv = await previewNow();
  assert.deepEqual([pv.open, pv.title, pv.path, pv.tip, pv.pathHidden, pv.picture, pv.draggable, pv.tools], [true, 'named one.png · this computer', named, named, false, true, 'false', true]);
  assert.match(pv.zoom, /^\d+%$/);
  // Then the transcript's picture, over it: the same dialog and tools, and no path left from the one before.
  await evaluate("document.querySelector('#sessionItems .si-pic:nth-child(1)').click(); 0"); await settle(300);
  pv = await previewNow();
  assert.deepEqual([pv.open, pv.title, pv.path, pv.tip, pv.pathHidden, pv.picture, pv.draggable, pv.tools], [true, 'Pasted picture · this computer', '', '', true, true, 'false', true]);
  assert.deepEqual(await evaluate("[fx.imagesAsked.length, fx.previewAsked.length]"), [1, 1], 'the picture read for its tile is not asked for again');
  await click('#filesPreview [data-close]');
  // A written file opens the same way, and a link as a terminal's does.
  await click('#sessionItems [data-tab="files"]'); await click('#sessionItems .si-row [data-si="file"]'); await settle(200);
  pv = await previewNow();
  assert.deepEqual([pv.open, pv.title, pv.path, pv.pathHidden, pv.kind, pv.tools], [true, 'PLAN.md · this computer', written, false, 'fpv-body markdown', false]);
  await click('#filesPreview [data-close]');
  await click('#sessionItems [data-tab="links"]'); await click('#sessionItems .si-row [data-si="link"]');
  assert.deepEqual(await evaluate("fx.linksOpened"), ['https://example.test/docs/page']);
  await click('#sessionItems .si-row [data-si="copy"]');
  assert.equal(await evaluate("fx.copied.at(-1)"), 'https://example.test/docs/page', 'the address can still be copied');
  await evaluate("fx.itemsAnswer = null; delete window.files; 0");
  await click('#sessionItems [data-tab="images"]');
  await click('#panelTabs [data-panel-tab="setup"]');
  await click('#agentSetupClose');
  assert.deepEqual(await evaluate("[$('agentSetup').hidden, document.querySelector('main').classList.contains('setup-open'), localStorage.getItem('agentdeck.agentSetupOpen')]"), [true, false, null]);

  await settle(3200);
  assert.equal(await evaluate("document.querySelectorAll('.toast-item').length"), 0, 'messages leave by themselves');
  assert.deepEqual(errors, []);
  console.log('Electron manager UI: kept rows and spinners, open menus, pane buttons, shared terminals, dialogs, messages, keys and the status bar passed');
  console.log('Screenshots: ' + screenshots);
  win.destroy(); app.exit(0);
}).catch(error => { console.error(error); console.error('page errors:', globalThis.pageErrors); app.exit(1); });
