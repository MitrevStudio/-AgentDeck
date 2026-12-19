// The command centre's tools over its MCP server (src/orchestrator.js), with a paired computer: what they list of
// it, and that reading, typing into, starting and showing a session there go over the mesh's calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrchestrator } = require('../src/orchestrator');

const norm = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const NODE = 'b'.repeat(64);
const HERE_ID = '11111111-1111-4111-8111-111111111111', THERE_ID = '22222222-2222-4222-8222-222222222222', NEW_ID = '33333333-3333-4333-8333-333333333333';

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-centre-'));
  const calls = [], shown = [], rows = [];
  const ASK = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } }] } });
  let tail = "", statTime = 0, changesAt = Infinity;
  let sendEnds = { state: "done", path: "/srv/in/app.apk", bytes: 5 };
  const there = {
    id: NODE, name: 'lenovo-11', online: true,
    data: { registry: { projects: [{ name: 'DrawingStudio', path: 'D:\\WORK\\DrawingStudio' }, { name: 'api', path: 'D:\\WORK\\api' }] },
      sessions: [{ agent: 'Claude', id: THERE_ID, cwd: 'D:\\WORK\\DrawingStudio', title: 'Brushes', prompt: 'add brushes', updatedAt: 2000 }] },
    live: [{ agent: 'Claude', id: THERE_ID, cwd: 'D:\\WORK\\DrawingStudio', status: 'idle', startedAt: 1500, term: 'term-there' },
      { agent: 'Codex', id: 'term-loose', cwd: 'D:\\WORK\\api', status: 'running', term: 'term-loose', unlinked: true }]
  };
  const local = {
    registry: { projects: [{ name: 'api', path: 'C:\\code\\api' }, { name: 'DrawingStudio', path: 'D:\\WORK\\DrawingStudio', node: NODE }, { name: 'api', path: 'D:\\WORK\\api', node: NODE }] },
    sessions: [{ agent: 'Claude', id: HERE_ID, cwd: 'C:\\code\\api', title: 'Local', prompt: 'hi', updatedAt: 1000, file: 'x' }]
  };
  const centre = createOrchestrator({
    userData: dir, version: '0.0.0', norm, t: s => s, terminals: { getTabs: () => [], type() {} }, workspace: { addTab() {} },
    liveSessions: async () => [], findTranscript: () => '', data: async () => local,
    preview: async () => ({ messages: [{ role: 'assistant', at: 1, text: 'local answer' }] }),
    launchNew: async () => { throw new Error('nothing starts here in this test'); }, focusSession: async () => ({ ok: true }),
    showSpace: key => shown.push(['space', key]), showTab() {}, balloon() {}, managerInFront: () => true,
    selfName: () => 'w11pc', computers: () => [there],
    remoteCall: async (node, method, params) => {
      calls.push([node, method, params]);
      if (method === 'sessions.preview') return { messages: [{ role: 'user', at: 1, text: 'add brushes' }, { role: 'assistant', at: 2, text: 'Brushes are in.' }] };
      if (method === 'terminals.send') { if (params.id === 'term-old') throw Object.assign(new Error('agentStopped'), { code: /^[1-9]$/.test(params.text) ? 'agentStopped' : 'agentNotReady' }); if (params.id !== 'term-there') throw Object.assign(new Error('agentNotReady'), { code: 'agentNotReady' }); return true; }
      throw new Error(`unexpected ${method}`);
    },
    remoteLaunch: async (node, args) => {
      calls.push([node, 'launch', args]);
      there.live.push({ agent: 'Claude', id: NEW_ID, cwd: args.cwd, status: 'busy', startedAt: 1, term: 'term-new' });
      return 'term-new';
    },
    fileCall: async (node, method, params) => {
      if (method === "stat" && params.path === "T.jsonl") return { size: tail.length, mtime: 1 };
      if (method === "stat") return { dir: params.path.endsWith("out"), size: 5, mtime: statTime++ < changesAt ? 1000 : 2000 };
      if (method === "read" && params.path === "T.jsonl") return { data: Buffer.from(tail).toString("base64") };
      calls.push([node, `files.${method}`, params]);
      if (method === "list") return { path: params.path, parent: "D:\\", sep: "\\", home: "C:\\Users\\a", next: "", entries: [{ name: "out", dir: true, size: 0, mtime: 0 }, { name: "app.apk", dir: false, size: 5, mtime: 1000 }] };
      if (method === "delete") return { trashed: true };
      throw new Error(`unexpected files.${method}`);
    },
    fileSend: async (from, to) => { calls.push(["send", from, to]); rows.push({ id: "row", state: "running", path: "", bytes: 0, count: 1, skipped: 0, error: "", failedAt: "" }); setTimeout(() => Object.assign(rows[0], sendEnds), 50); return rows[0]; },
    fileRows: () => rows,
    fileRead: async (node, file) => { calls.push([node, "read", file]); if (file.endsWith(".png")) return Buffer.from([137, 80, 0, 1]); return Buffer.from("здравей\n"); },
    stopTerminal: async id => { calls.push(["stopTerminal", id]); },
    stopSession: async (node, agent, id) => { calls.push(["stopSession", node, agent, id]); if (agent !== "Claude") throw Object.assign(new Error("x"), { code: "stopUnsupported" }); },
    projectKey: p => `node:${p.node}:${norm(p.path)}`, showTerminal: async id => { shown.push(['term', id]); }
  });
  await centre.start();
  const mcp = JSON.parse(fs.readFileSync(path.join(centre.dir, 'mcp.json'), 'utf8')).mcpServers.agentdeck;
  let n = 0;
  const rpc = async (method, params) => (await (await fetch(mcp.url, { method: 'POST', headers: { ...mcp.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })).json()).result;
  const call = async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }); const text = r.content[0].text; return r.isError ? { error: text } : JSON.parse(text); };
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
    assert.match(init.instructions, /paired/, 'a client that is not the command centre is told what the tools are for');
    assert.ok((await rpc('tools/list')).tools.some(x => x.name === 'list_computers'));

    assert.deepEqual(await call('list_computers'), [
      { name: 'w11pc', here: true, online: true, projects: 1, running: 0 },
      { name: 'lenovo-11', here: false, online: true, projects: 2, running: 1 }], 'a stand-in for a terminal without a session is no running session');
    const projects = await call('list_projects');
    assert.deepEqual(projects.map(p => `${p.computer}:${p.name}`), ['w11pc:api', 'lenovo-11:DrawingStudio', 'lenovo-11:api']);
    assert.equal(projects[1].sessions, 1);
    assert.equal(projects[1].running, 1);
    assert.deepEqual((await call('list_projects', { computer: 'lenovo' })).map(p => p.name), ['DrawingStudio', 'api']);
    assert.match((await call('list_projects', { computer: 'nowhere' })).error, /No computer matches/);

    const sessions = await call('list_sessions');
    assert.deepEqual(sessions.map(s => [s.sessionId, s.computer, s.status, s.inAgentDeckTab]), [[THERE_ID, 'lenovo-11', 'idle', true], [HERE_ID, 'w11pc', 'stopped', false]]);
    assert.equal(sessions[0].project, 'DrawingStudio');
    assert.deepEqual((await call('list_sessions', { project: 'drawing' })).map(s => s.sessionId), [THERE_ID], 'a project only another computer has needs no computer named');
    assert.deepEqual((await call('list_sessions', { project: 'api' })).map(s => s.sessionId), [HERE_ID], 'this computer\'s project goes before its namesake');
    assert.deepEqual(await call('list_sessions', { project: 'api', computer: 'lenovo-11' }), []);

    const read = await call('read_session', { session: THERE_ID, count: 1 });
    assert.equal(read.computer, 'lenovo-11');
    assert.equal(read.status, 'idle');
    assert.deepEqual(read.messages.map(m => m.text), ['Brushes are in.']);
    assert.deepEqual(calls.at(-1).slice(0, 2), [NODE, 'sessions.preview']);
    assert.equal((await call('read_session', { session: HERE_ID })).messages[0].text, 'local answer');

    assert.equal((await call('send_to_session', { session: THERE_ID, text: 'and\nerasers' })).sent, true);
    assert.deepEqual(calls.at(-1), [NODE, 'terminals.send', { id: 'term-there', text: 'and erasers', session: THERE_ID }]);
    assert.match((await call('send_to_session', { session: HERE_ID, text: 'x' })).error, /not open in an AgentDeck tab/);

    const started = await call('start_session', { project: 'DrawingStudio', prompt: 'How does it work?' });
    assert.deepEqual([started.sessionId, started.computer], [NEW_ID, 'lenovo-11']);
    assert.deepEqual(calls.at(-1), [NODE, 'launch', { cwd: 'D:\\WORK\\DrawingStudio', kind: 'prompt', agent: 'Claude', prompt: 'How does it work?' }]);
    // The new session works, then answers: the wait ends with what it said.
    setTimeout(() => { there.live.find(l => l.id === NEW_ID).status = 'idle'; }, 300);
    const waited = await call('wait_for_session', { session: NEW_ID, timeoutSeconds: 30 });
    assert.equal(waited.status, 'idle');
    assert.equal(waited.messages.at(-1).text, 'Brushes are in.');

    assert.deepEqual(await call('show_session', { session: THERE_ID }), { shown: true, computer: 'lenovo-11' });
    await call('show_project', { project: 'DrawingStudio' });
    assert.deepEqual(shown, [['term', 'term-there'], ['space', `node:${NODE}:d:/work/drawingstudio`]]);

    // What waits on the user, with what it waits for; answered with what the user said.
    Object.assign(there.live[0], { status: "waiting", waitingFor: "permission: Bash" });
    const waiting = await call("list_sessions", { status: "waiting" });
    assert.deepEqual(waiting.map(x => [x.sessionId, x.waitingFor]), [[THERE_ID, "permission: Bash"]]);
    assert.equal((await call("send_to_session", { session: THERE_ID, text: "1" })).sent, true);
    assert.deepEqual(calls.at(-1), [NODE, "terminals.send", { id: "term-there", text: "1", session: THERE_ID }]);
    assert.deepEqual((await call("list_sessions", { status: "stopped" })).map(x => x.sessionId), [HERE_ID]);
    // What it asks is read from its transcript there; once answered, a status still "waiting" is not believed at once.
    there.data.sessions[0].file = "T.jsonl"; tail = ASK + "\n";
    assert.deepEqual((await call("read_session", { session: THERE_ID })).pending, [{ asks: [{ question: "Which?", options: ["1. A", "2. B"] }] }]);
    assert.equal((await call("wait_for_session", { session: THERE_ID, timeoutSeconds: 30 })).status, "waiting");
    tail += JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1" }] } }) + "\n";
    setTimeout(() => Object.assign(there.live[0], { status: "busy" }), 2500);
    setTimeout(() => Object.assign(there.live[0], { status: "idle" }), 4500);
    assert.equal((await call("wait_for_session", { session: THERE_ID, timeoutSeconds: 30 })).status, "idle");
    Object.assign(there.live[0], { status: "waiting", waitingFor: "permission: Bash" }); tail = "";

    // Another agent gets its id too, once it reports.
    there.live.push({ agent: "Codex", id: "codex-1", cwd: "D:\\WORK\\api", status: "busy", startedAt: 1, term: "term-new" });
    assert.equal((await call("start_session", { project: "api", computer: "lenovo-11", prompt: "Review the code", agent: "Codex" })).sessionId, "codex-1");

    // Files: a computer's folder, and a file from it to this computer - moved only when all of it arrived.
    const files = await call("list_files", { computer: "lenovo-11", path: "D:\\WORK" });
    assert.deepEqual(files.entries, [{ name: "out", folder: true }, { name: "app.apk", size: 5, modified: "1970-01-01T00:00:01.000Z" }]);
    const moved = await call("copy_file", { from_computer: "lenovo-11", path: "D:\\WORK\\app.apk", folder: "/srv/in", move: true });
    assert.deepEqual([moved.state, moved.moved, moved.sourceInBin, moved.to], ["done", true, true, "w11pc: /srv/in/app.apk"]);
    assert.deepEqual(calls.at(-1), [NODE, "files.delete", { path: "D:\\WORK\\app.apk" }]);
    assert.deepEqual(calls.at(-2), ["send", { node: NODE, path: "D:\\WORK\\app.apk" }, { node: "", folder: "/srv/in" }]);
    rows.length = 0; sendEnds = { state: "failed", error: "exists", failedAt: "to" };
    const failed = await call("copy_file", { from_computer: "lenovo-11", path: "D:\\WORK\\app.apk", folder: "/srv/in", move: true });
    assert.deepEqual([failed.state, failed.error, failed.failedOn, failed.moved], ["failed", "exists", "w11pc", undefined]);
    assert.equal(calls.at(-1)[0], "send", "a copy that failed deletes nothing");
    assert.match((await call("copy_file", { path: "C:\\a", folder: "C:\\b" })).error, /Both are w11pc/);
    // A move deletes only one file that is the same after the copy as before it; a folder is never moved from here.
    assert.match((await call("copy_file", { from_computer: "lenovo-11", path: "D:\\WORK\\out", folder: "/srv/in", move: true })).error, /folder is not moved/);
    rows.length = 0; sendEnds = { state: "done", path: "/srv/in/app.apk", bytes: 5 }; changesAt = statTime + 1;
    const kept = await call("copy_file", { from_computer: "lenovo-11", path: "D:\\WORK\\app.apk", folder: "/srv/in", move: true });
    assert.deepEqual([kept.state, kept.moved], ["done", false]);
    assert.equal(calls.at(-1)[0], "send", "a source that changed meanwhile stays");
    changesAt = Infinity;
    // A text is one line with no control characters; an older AgentDeck there cannot confirm an answer to a choice.
    await call("send_to_session", { session: THERE_ID, text: "a\rb\u001b[A" });
    assert.equal(calls.at(-1)[2].text, "a b [A");
    Object.assign(there.live[0], { status: "waiting", term: "term-old" });
    const unsure = await call("send_to_session", { session: THERE_ID, text: "2" });
    assert.deepEqual([unsure.sent, unsure.unconfirmed], [true, true]);
    assert.match((await call("send_to_session", { session: THERE_ID, text: "yes please" })).error, /agentNotReady|not ready/);
    Object.assign(there.live[0], { status: "waiting", term: "term-there" });
    assert.match((await call("read_session", { session: THERE_ID, computer: "here" })).error, /No session .* on w11pc/);
    Object.assign(there.live[0], { status: "idle", waitingFor: "" });
    assert.deepEqual(await call("read_file", { computer: "lenovo-11", path: "D:\\WORK\\notes.md" }), { computer: "lenovo-11", path: "D:\\WORK\\notes.md", bytes: 15, text: "здравей\n" });
    assert.match((await call("read_file", { computer: "lenovo-11", path: "D:\\WORK\\a.png" })).error, /copy_file/);

    // Stop: the terminal the session runs in there; one in no terminal of AgentDeck's as the window's Stop does.
    assert.equal((await call("stop_session", { session: THERE_ID })).stopped, true);
    assert.deepEqual(calls.at(-1), ["stopTerminal", "term-there"]);
    there.live[0].term = "";
    assert.equal((await call("stop_session", { session: THERE_ID })).stopped, true);
    assert.deepEqual(calls.at(-1), ["stopSession", NODE, "Claude", THERE_ID]);
    there.live[0].term = "term-there";
    assert.deepEqual(await call("stop_session", { session: HERE_ID }), { stopped: false, sessionId: HERE_ID, computer: "w11pc", reason: "It is not running." });

    there.online = false;
    assert.equal((await call('list_sessions', { computer: 'lenovo-11' }))[0].status, 'offline');
    assert.match((await call('read_session', { session: THERE_ID })).error, /offline/);
    assert.match((await call('send_to_session', { session: THERE_ID, text: 'x' })).error, /offline/);
    assert.match((await call('start_session', { project: 'DrawingStudio', prompt: 'x' })).error, /offline/);
    assert.equal((await call('wait_for_session', { session: THERE_ID, timeoutSeconds: 5 })).status, 'offline');
    console.log('command centre: ok');
  } finally {
    centre.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exit(1); });
