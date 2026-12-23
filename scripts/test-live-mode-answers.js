// Live Mode's reading of a session (src/live-mode/answers.js, host/session-preview.js lastTurn): the whole answer
// of the last turn for Claude Code, Codex and OpenCode on small transcripts written here, the same through a paired
// computer's preview with its limits, the question a waiting session asks with the options the transcript holds
// (and none where it holds none), and markdown made fit for speaking.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAnswers, speakable, readQuestion, REMOTE_TEXT_MAX } = require('../src/live-mode/answers');
const { lastTurn } = require('../src/host/session-preview');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-live-mode-answers-'));
const write = (name, lines) => { const file = path.join(dir, name); fs.writeFileSync(file, lines.map(x => JSON.stringify(x)).join('\n') + '\n'); return file; };
let clock = Date.parse('2026-01-05T10:00:00Z');
const at = () => new Date(clock += 1000).toISOString();

// ---------- Claude Code lines ----------
const prompt = text => ({ type: 'user', timestamp: at(), message: { role: 'user', content: text } });
const says = (id, text, more = {}) => ({ type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text }], id, model: 'test' }, ...more });
const calls = (id, toolId, name, input) => ({ type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name, input }], id, model: 'test', stop_reason: 'tool_use' } });
const thinks = id => ({ type: 'assistant', timestamp: at(), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }], id, model: 'test' } });
const result = (toolId, text = 'ok') => ({ type: 'user', timestamp: at(), message: { role: 'user', content: [{ type: 'tool_result', content: text, tool_use_id: toolId }] } });

(async () => {
  try {
    // ---------- speech ----------
    const md = [
      '## What changed', '',
      'The **login** page now _remembers_ the user. See [the docs](https://example.com/docs/login?x=1) and `src/web/login.js:42`.', '',
      '- First point', '- [x] Second point!', '1. Third `point`', '',
      '```js', 'const secret = "a | b";', '# not a heading', '```', '',
      '| File | Lines |', '| --- | --- |', '| a.js | 10 |', '',
      '> Quoted and/or plain, busy/idle/waiting.', '', '---',
      'Saved to C:\\Users\\someone\\project\\out\\report.md and /var/log/app/server.log, raw https://example.org/a/b.', '',
      '~~~', 'more code', '~~~', '```', 'again', '```', 'Done.'
    ].join('\n');
    assert.equal(speakable(md),
      'What changed. The login page now remembers the user. See the docs and login.js. First point. Second point! Third point. (code omitted) (table omitted) '
      + 'Quoted and/or plain, busy/idle/waiting. Saved to report.md and server.log, raw example.org. (code omitted) Done.');
    assert.equal(speakable('```\nonly code'), '(code omitted)', 'a block left open is still code');
    assert.equal(speakable('a\n```\nx\n```\nb', { markers: { code: 'код', table: 'таблица' } }), 'a (код) b');
    assert.equal(speakable('2 * 3 * 4 and snake_case_name stay, ![a chart](x.png) <b>bold</b>'), '2 * 3 * 4 and snake_case_name stay, a chart bold');
    assert.equal(speakable(''), '');
    assert.equal(speakable(null), '');
    const long = speakable('One sentence here. Another sentence there. And a third one to finish.', { max: 45 });
    assert.equal(long, 'One sentence here. Another sentence there. …', 'cut at a sentence\'s end');
    assert.equal(speakable('word '.repeat(40), { max: 22 }), 'word word word word …');

    // ---------- Claude Code: the whole last turn ----------
    const claudeFile = write('claude.jsonl', [
      prompt('An earlier question'), says('m0', 'An earlier answer'),
      prompt('Fix the login bug'),
      thinks('m1'), says('m1', 'I will look at the code first.'),
      calls('m1', 't1', 'Read', { file_path: 'C:\\work\\demo\\login.js' }), result('t1', 'x'.repeat(5000)),
      { type: 'assistant', isSidechain: true, timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text: 'a subagent speaks' }], id: 'side' } },
      { type: 'user', isMeta: true, timestamp: at(), message: { role: 'user', content: 'meta noise' } },
      { type: 'user', timestamp: at(), message: { role: 'user', content: '<system-reminder>not typed</system-reminder>' } },
      says('m2', 'Found it: the token was **never refreshed**.'), says('m2', 'Fixed in `src/auth/token.js`.'),
      calls('m2', 't2', 'Bash', { command: 'npm test' }), result('t2'),
      { type: 'system', timestamp: at(), content: 'turn duration' },
      says('m3', '## Done\n\nAll tests pass.')
    ]);
    const turn = await lastTurn({ agent: 'Claude', id: 'c1', file: claudeFile });
    assert.deepEqual(turn.parts, ['I will look at the code first.', 'Found it: the token was **never refreshed**.', 'Fixed in `src/auth/token.js`.', '## Done\n\nAll tests pass.'],
      'every text since the prompt, in order - not the preview\'s last few');
    assert.deepEqual([turn.prompt, turn.more, turn.cut, turn.pending.length], ['Fix the login bug', false, false, 0]);
    assert.equal(turn.at, Date.parse(new Date(clock).toISOString()), 'the time of the last text');
    assert.equal(await lastTurn({ agent: 'Claude', id: 'none', file: path.join(dir, 'missing.jsonl') }), null);
    assert.equal(await lastTurn({ agent: 'Claude', id: 'none', file: '' }), null);
    // More than the reader wants: the newest is kept.
    const cut = await lastTurn({ agent: 'Claude', id: 'c1', file: claudeFile }, { max: 40 });
    assert.deepEqual([cut.parts.join('|'), cut.cut, cut.prompt], ['/auth/token.js`.|## Done\n\nAll tests pass.', true, 'Fix the login bug'], 'the last 40 characters');
    // A turn longer than the preview's six messages.
    const many = write('many.jsonl', [prompt('Count'), ...Array.from({ length: 9 }, (_, i) => [says(`n${i}`, `Step ${i + 1}.`), calls(`n${i}`, `c${i}`, 'Bash', { command: 'true' }), result(`c${i}`)]).flat()]);
    assert.equal((await lastTurn({ agent: 'Claude', id: 'c2', file: many })).parts.length, 9);

    const sessions = [{ agent: 'Claude', id: 'c1', file: claudeFile }];
    let liveList = [{ agent: 'Claude', id: 'c1', status: 'idle', statusAt: 5, subagents: [] }];
    const host = { sessions: { get: () => ({ sessions }), OPENCODE_DB: path.join(dir, 'opencode.db') }, findTranscript: id => (id === 'c2' ? many : ''), liveSessions: async () => liveList };
    const answers = createAnswers({ host });
    let a = await answers.last('|Claude:c1');
    assert.deepEqual([a.key, a.node, a.agent, a.id, a.status, a.parts, a.truncated, a.prompt], ['|Claude:c1', '', 'Claude', 'c1', 'idle', 4, false, 'Fix the login bug']);
    assert.equal(a.markdown, 'I will look at the code first.\n\nFound it: the token was **never refreshed**.\n\nFixed in `src/auth/token.js`.\n\n## Done\n\nAll tests pass.');
    assert.equal(a.text, 'I will look at the code first. Found it: the token was never refreshed. Fixed in token.js. Done. All tests pass.');
    assert.equal(a.final, '## Done\n\nAll tests pass.');
    assert.equal(a.at, turn.at);
    assert.ok(!('question' in a) && !('options' in a), 'no question while it does not wait');
    a = await answers.last({ agent: 'Claude', id: 'c1' }, { max: 30 });
    assert.deepEqual([a.truncated, a.markdown.length], [true, 32], 'the newest 30 characters of two texts, and the blank line between');
    a = await answers.last({ agent: 'Claude', id: 'c2' });
    assert.deepEqual([a.parts, a.status], [9, 'stopped'], 'unknown to the scan: found by its id; not live');
    a = await answers.last('|Claude:nowhere');
    assert.deepEqual([a.markdown, a.text, a.at, a.truncated, a.status], ['', '', 0, false, 'stopped']);
    await assert.rejects(answers.last('nonsense'), /No such session/);
    liveList = [{ agent: 'Claude', id: 'c1', status: 'idle', statusAt: 5, subagents: [{ working: true }] }];
    assert.equal((await answers.last('|Claude:c1')).status, 'busy', 'a working subagent is work');

    // ---------- Claude Code: what it waits for ----------
    const question = { questions: [{ question: 'Which database should the demo use?', header: 'Database', multiSelect: false,
      options: [{ label: 'SQLite', description: 'One file, nothing to install' }, { label: 'Postgres', description: 'Closer to production' }] }] };
    const askFile = write('ask.jsonl', [prompt('Set up the demo'), says('q1', 'One thing before I start.'), calls('q1', 'ask1', 'AskUserQuestion', question)]);
    sessions.push({ agent: 'Claude', id: 'ask', file: askFile });
    const waits = (id, waitingFor) => { liveList = [{ agent: 'Claude', id, status: 'waiting', statusAt: 77, waitingFor, subagents: [] }]; };
    waits('ask', 'answer to a question');
    a = await answers.last('|Claude:ask');
    assert.equal(a.status, 'waiting');
    assert.equal(a.markdown, 'One thing before I start.');
    assert.equal(a.question, 'Which database should the demo use?');
    assert.deepEqual(a.options, [
      { index: 1, key: '1', label: 'SQLite', description: 'One file, nothing to install' },
      { index: 2, key: '2', label: 'Postgres', description: 'Closer to production' }]);
    assert.deepEqual([a.ask.kind, a.ask.tool, a.ask.multiSelect, a.ask.questions.length, a.ask.why], ['question', 'AskUserQuestion', false, 1, '']);
    assert.deepEqual(a.ask.expect, { waitingFor: 'answer to a question', statusAt: 77 }, 'what choose() checks before it types');
    // The same call once answered is no question any more, and nothing is asked while the session does not wait.
    liveList = [{ agent: 'Claude', id: 'ask', status: 'busy', statusAt: 78, subagents: [] }];
    assert.ok(!('question' in await answers.last('|Claude:ask')), 'a call still open in a working session is a tool that runs');
    fs.appendFileSync(askFile, JSON.stringify(result('ask1', 'SQLite')) + '\n');
    assert.deepEqual((await lastTurn({ agent: 'Claude', id: 'ask', file: askFile })).pending, []);
    // Several questions in one call, one of them taking several answers.
    const two = { questions: [{ question: 'Which pages?', header: 'Pages', multiSelect: true, options: [{ label: 'Home' }, { label: 'About' }, { label: '' }, null] }, { question: 'Dark theme too?', options: [{ label: 'Yes' }, { label: 'No' }] }, { question: '  ' }] };
    let q = readQuestion([{ id: 'x', name: 'AskUserQuestion', input: two }], { status: 'waiting', waitingFor: '', statusAt: 1 });
    assert.deepEqual([q.question, q.options.map(o => o.label).join(), q.ask.multiSelect, q.ask.questions.length, q.ask.questions[1].options[1].key], ['Which pages?', 'Home,About', true, 2, '2']);

    // A permission: the tool and what it would do are in the transcript, the choices Claude Code draws are not.
    const permFile = write('perm.jsonl', [prompt('Build it'), says('p1', 'Building now.'),
      calls('p1', 'done1', 'Read', { file_path: 'C:\\work\\demo\\package.json' }), calls('p1', 'run1', 'Bash', { command: 'npm run build', description: 'Build the demo' }), result('done1')]);
    sessions.push({ agent: 'Claude', id: 'perm', file: permFile });
    waits('perm', 'permission to run: npm run build');
    a = await answers.last('|Claude:perm');
    assert.equal(a.question, 'permission to run: npm run build');
    assert.equal(a.options, null, 'not knowable: not guessed');
    assert.deepEqual([a.ask.kind, a.ask.tool, a.ask.detail], ['permission', 'Bash', 'npm run build'], 'the call with no result yet, not the one answered beside it');
    assert.match(a.ask.why, /on the screen only/);
    // Two calls still open, and the waiting text names neither; then it names one.
    const open = [{ id: 'a', name: 'Bash', input: { command: 'npm ci' } }, { id: 'b', name: 'WebFetch', input: { url: 'https://example.com/' } }];
    q = readQuestion(open, { status: 'waiting', waitingFor: 'approval', statusAt: 1 });
    assert.deepEqual([q.question, q.options, q.ask.kind, q.ask.tool], ['approval', null, 'unknown', '']);
    q = readQuestion(open, { status: 'waiting', waitingFor: 'permission to use WebFetch', statusAt: 1 });
    assert.deepEqual([q.ask.kind, q.ask.tool, q.ask.detail], ['permission', 'WebFetch', 'https://example.com/']);
    q = readQuestion([{ id: 'p', name: 'ExitPlanMode', input: { plan: '1. Add the page\n2. Test it' } }], { status: 'waiting', waitingFor: 'plan approval', statusAt: 1 });
    assert.deepEqual([q.question, q.options, q.ask.kind, q.ask.detail], ['plan approval', null, 'plan', '1. Add the page\n2. Test it']);
    q = readQuestion([{ id: 'w', name: 'Write', input: { file_path: 'C:\\work\\demo\\a.txt', content: 'x' } }], { status: 'waiting', waitingFor: '', statusAt: 1 });
    assert.equal(q.question, 'Write: C:\\work\\demo\\a.txt', 'no waiting text: the call says what is asked');
    q = readQuestion([], { status: 'waiting', waitingFor: 'trust this folder?', statusAt: 1 });
    assert.deepEqual([q.question, q.options, q.ask.kind], ['trust this folder?', null, 'unknown']);
    assert.match(q.ask.why, /Nothing in the transcript/);
    assert.equal(readQuestion([], { status: 'idle' }), null);
    assert.equal(readQuestion([], null), null);
    // A long input comes cut.
    const big = write('big.jsonl', [prompt('Write it'), calls('b1', 'w1', 'Write', { file_path: 'C:\\work\\demo\\big.txt', content: 'y'.repeat(9000) })]);
    const pend = (await lastTurn({ agent: 'Claude', id: 'big', file: big })).pending;
    assert.deepEqual([pend.length, pend[0].name, pend[0].input.content.length], [1, 'Write', 2001]);

    // ---------- Codex ----------
    const ev = (type, message) => ({ timestamp: at(), type: 'event_msg', payload: { type, message } });
    const item = (role, text) => ({ timestamp: at(), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
    const codexFile = write('codex.jsonl', [
      { timestamp: at(), type: 'session_meta', payload: { id: 'x1' } },
      item('user', 'Old prompt'), ev('user_message', 'Old prompt'), ev('agent_message', 'Old answer'), item('assistant', 'Old answer'),
      item('user', '<environment_context>cwd</environment_context>'),
      item('user', 'Add a health check'), ev('user_message', 'Add a health check'), ev('task_started'),
      ev('agent_message', 'Looking at the routes.'), item('assistant', 'Looking at the routes.'),
      { timestamp: at(), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{}' } },
      ev('agent_message', 'Added `GET /health`.'), item('assistant', 'Added `GET /health`.'), ev('task_complete')
    ]);
    sessions.push({ agent: 'Codex', id: 'x1', file: codexFile });
    liveList = [{ agent: 'Codex', id: 'x1', status: 'idle', statusAt: 9 }];
    a = await answers.last('|Codex:x1');
    assert.deepEqual([a.markdown, a.prompt, a.parts, a.truncated, a.status], ['Looking at the routes.\n\nAdded `GET /health`.', 'Add a health check', 2, false, 'idle'], 'each message once, though the file carries it twice');
    assert.equal(a.text, 'Looking at the routes. Added GET /health.');
    assert.ok(!('question' in a), 'Codex reports no waiting: no question to read');
    // An older file with response items only.
    sessions.push({ agent: 'Codex', id: 'x2', file: write('codex-old.jsonl', [item('user', 'First'), item('assistant', 'One'), item('user', 'Second'), item('assistant', 'Two'), item('assistant', 'Three')]) });
    a = await answers.last('|Codex:x2');
    assert.deepEqual([a.markdown, a.prompt], ['Two\n\nThree', 'Second']);
    a = await answers.last('|Codex:unknown');
    assert.equal(a.markdown, '', 'a Codex session the scan does not know has no file to read');

    // ---------- OpenCode ----------
    let DatabaseSync = null;
    try { ({ DatabaseSync } = require('node:sqlite')); } catch {}
    if (DatabaseSync) {
      const db = new DatabaseSync(host.sessions.OPENCODE_DB);
      db.exec(`CREATE TABLE session_v2(id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);`);
      const add = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
      const rows = [
        ['user', { text: 'Old one' }], ['assistant', { content: [{ type: 'text', text: 'Old reply' }] }],
        ['user', { text: 'Rename the module' }],
        ['assistant', { content: [{ type: 'reasoning', text: 'Hidden' }, { type: 'text', text: 'Renaming it.' }] }],
        ['assistant', { content: [{ type: 'tool', tool: 'edit' }] }],
        ['assistant', { content: [{ type: 'text', text: 'Renamed to `core`.' }, { type: 'text', text: 'ignored', ignored: true }], finish: 'stop' }]
      ];
      rows.forEach(([type, data], i) => add.run(`m${i}`, 'oc1', type, i, 1000 + i, 1000 + i, JSON.stringify(data)));
      db.close();
      liveList = [];
      a = await answers.last('|OpenCode:oc1');
      assert.deepEqual([a.markdown, a.prompt, a.at, a.truncated, a.status], ['Renaming it.\n\nRenamed to `core`.', 'Rename the module', 1005, false, 'stopped']);
      assert.equal((await answers.last('|OpenCode:none')).markdown, '');
    } else console.log('(no node:sqlite here: the OpenCode part was skipped)');

    // ---------- another computer ----------
    const asked = [];
    let pv = { more: true, messages: [
      { role: 'user', at: 1, text: 'Deploy the site' }, { role: 'assistant', at: 2, text: 'Building.' }, { role: 'assistant', at: 3, text: 'Deployed to **staging**.' }] };
    let farLive = [{ agent: 'Claude', id: 'r1', status: 'idle', statusAt: 4, subagents: [], term: 'term-1' }];
    const links = { call: async (node, method, params) => { asked.push([node, method, params]); if (method === 'live.list') return farLive; if (method === 'sessions.preview') return pv; throw new Error(method); } };
    const far = createAnswers({ host, links });
    a = await far.last('n1|Claude:r1');
    assert.deepEqual(asked.find(x => x[1] === 'sessions.preview'), ['n1', 'sessions.preview', { agent: 'Claude', id: 'r1', textMax: REMOTE_TEXT_MAX }], 'whole messages asked for, as the phone asks');
    assert.deepEqual([a.node, a.markdown, a.prompt, a.at, a.truncated, a.status], ['n1', 'Building.\n\nDeployed to **staging**.', 'Deploy the site', 3, false, 'idle']);
    // The turn is longer than the preview's window, or a message came cut: said so.
    pv = { more: true, messages: Array.from({ length: 6 }, (_, i) => ({ role: 'assistant', at: i, text: `Part ${i + 1}.` })) };
    a = await far.last('n1|Claude:r1');
    assert.deepEqual([a.parts, a.truncated, a.prompt], [6, true, ''], 'the prompt is not in the window: the start is missing');
    pv = { more: false, messages: [{ role: 'user', at: 1, text: 'Explain' }, { role: 'assistant', at: 2, text: 'Long…', cut: true }] };
    assert.equal((await far.last('n1|Claude:r1')).truncated, true);
    assert.deepEqual([(a = await far.last('n1|Claude:r1', { max: 3 })).markdown, a.truncated], ['ng…', true]);
    // Waiting there: its text is all a peer sends.
    farLive = [{ agent: 'Claude', id: 'r1', status: 'waiting', statusAt: 8, waitingFor: 'permission to run: npm publish', subagents: [], term: 'term-1' }];
    a = await far.last({ node: 'n1', agent: 'Claude', id: 'r1' });
    assert.deepEqual([a.status, a.question, a.options, a.ask.kind, a.ask.expect.statusAt], ['waiting', 'permission to run: npm publish', null, 'unknown', 8]);
    assert.match(a.ask.why, /paired computer/);
    pv = null;
    a = await far.last('n1|Claude:r1');
    assert.deepEqual([a.markdown, a.status], ['', 'waiting'], 'nothing to read there');
    await assert.rejects(createAnswers({ host }).last('n1|Claude:r1'), /No link/);
    const down = createAnswers({ host, links: { call: async () => { throw Object.assign(new Error('offline'), { code: 'offline' }); } } });
    await assert.rejects(down.last('n1|Claude:r1'), /offline/, 'a computer that cannot be asked is an error, not an empty answer');

    console.log('Live Mode answers: the whole last turn (Claude Code, Codex, OpenCode, another computer), questions with their options, speech text OK');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(e => { console.error(e); process.exit(1); });
