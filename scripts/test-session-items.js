const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { items, image } = require('../src/host/session-items');

// What a session left behind, read from transcripts shaped as Claude Code 2.1.334 and Codex write them.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-items-'));
const png = n => Buffer.from(`picture ${n} `.repeat(40)).toString('base64');
const at = n => new Date(Date.UTC(2026, 11, 2, 9, n)).toISOString();
const write = (file, rows) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const img = (n, type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type: type, data: png(n) } });

(async () => {
  const file = path.join(dir, 'claude.jsonl');
  const session = { agent: 'Claude', id: 'c1', file };
  const pastePath = 'C:/Temp/agentdeck-paste/2026-paste.png';
  const rows = [
    // A pasted picture, and the line after it that names its file.
    { type: 'user', timestamp: at(1), origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text: '[Image #1] see https://example.test/docs/page. and this' }, img(1)] } },
    { type: 'user', timestamp: at(1), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: '[Image: source: C:/Temp/pasted-one.png]' }] } },
    // The same message as the request that carried it: skipped unparsed.
    { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: 'https://blob.example.test/' }, img(1), img(99)] } },
    // A picture named only by its path, then read by the agent: it becomes the user's picture, once.
    { type: 'user', timestamp: at(2), origin: { kind: 'human' }, message: { role: 'user', content: `${pastePath} what is this` } },
    { type: 'assistant', timestamp: at(3), message: { role: 'assistant', content: [
      { type: 'text', text: 'Reading it. See [the PR](https://git.example.test/acme/repo/pull/7).' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: pastePath } },
      { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'D:\\Work\\shots\\ready.png' } },
      { type: 'tool_use', id: 't3', name: 'Write', input: { file_path: 'D:\\Work\\notes\\PLAN.md', content: 'x' } },
      { type: 'tool_use', id: 't4', name: 'Edit', input: { file_path: 'D:\\Work\\src\\a.js' } }] } },
    { type: 'user', timestamp: at(4), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', content: [img(2)] },
      { type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: 'https://tool-output.example.test/' }, img(3, 'image/jpeg')] },
      { type: 'tool_result', tool_use_id: 't3', content: 'File created' }] } },
    // A picture that is not one a page may draw, a subagent's line and a compaction's summary: none of them counts.
    { type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: [img(4, 'image/svg+xml')] }] } },
    { type: 'assistant', timestamp: at(5), isSidechain: true, message: { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'Write', input: { file_path: 'D:\\side.js' } }] } },
    { type: 'user', timestamp: at(5), isCompactSummary: true, message: { role: 'user', content: 'summary https://summary.example.test/' } },
    // A message sent while the agent worked, with a picture - and the same picture again as the prompt it became.
    { type: 'attachment', timestamp: at(6), attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'queued' }, img(5)] } },
    { type: 'user', timestamp: at(6), origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text: 'queued' }, img(5)] } },
    { type: 'assistant', timestamp: at(7), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't5', name: 'Edit', input: { file_path: 'D:\\Work\\src\\a.js' } }] } },
  ];
  write(file, rows);
  // A subagent's transcript, beside the session's: its writes are the session's.
  fs.mkdirSync(path.join(dir, 'claude', 'subagents'), { recursive: true });
  write(path.join(dir, 'claude', 'subagents', 'agent-1.jsonl'), [
    { type: 'assistant', timestamp: at(8), isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'https://sub.example.test/' }, { type: 'tool_use', id: 'u1', name: 'Write', input: { file_path: 'D:\\Work\\src\\by-subagent.js' } }] } },
  ]);

  let r = await items(session);
  assert.deepEqual(r.images.map(i => [i.from, i.name]), [
    ['user', ''], ['session', 'ready.png'], ['user', '2026-paste.png'], ['user', 'pasted-one.png'],
  ], 'pictures: newest first, each once, with whose they are and their file');
  assert.equal(r.images[2].path, pastePath);
  assert.ok(r.images.every(i => i.key), 'every picture here is in the transcript');
  assert.deepEqual(r.files.map(f => [f.name, f.op, f.n]), [['by-subagent.js', 'write', 1], ['a.js', 'edit', 2], ['PLAN.md', 'write', 1]]);
  assert.deepEqual(r.links.map(l => [l.url, l.from]), [['https://git.example.test/acme/repo/pull/7', 'session'], ['https://example.test/docs/page', 'user']],
    'links: from prompts and replies only, without the punctuation after them');

  for (const [i, n, type] of [[0, 5, 'image/png'], [1, 3, 'image/jpeg'], [2, 2, 'image/png'], [3, 1, 'image/png']]) {
    assert.deepEqual(await image(session, r.images[i].key), { type, data: png(n) }, `picture ${n} is read back from its line`);
  }
  assert.equal(await image(session, '0.10.m.0'), null, 'a key that is not a picture');
  assert.equal(await image(session, '../x'), null);
  assert.equal(await image({ ...session, file: path.join(dir, 'none.jsonl') }, r.images[0].key), null);

  // Only what is appended is read: a new picture, a link, and a path that no one opens.
  fs.appendFileSync(file, [
    { type: 'user', timestamp: at(9), origin: { kind: 'human' }, message: { role: 'user', content: 'look at D:\\Shots\\never read.png and D:\\Shots\\never-read.PNG http://localhost:3000/a' } },
    { type: 'user', timestamp: at(10), origin: { kind: 'human' }, message: { role: 'user', content: [img(6)] } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n{"type":"user","message":{"role":"user","content":"half a li');
  r = await items(session);
  assert.equal(r.images.length, 6);
  assert.deepEqual([r.images[0].from, r.images[0].key.split('.')[2]], ['user', 'm']);
  assert.deepEqual([r.images[1].key, r.images[1].name, r.images[1].path], ['', 'never-read.PNG', 'D:\\Shots\\never-read.PNG'], 'a picture only named: no key, its path');
  assert.equal(r.links[0].url, 'http://localhost:3000/a');
  assert.deepEqual(await image(session, r.images[0].key), { type: 'image/png', data: png(6) });

  // A transcript written anew (shorter) is read from its start.
  write(file, [rows[0]]);
  r = await items(session);
  assert.deepEqual([r.images.length, r.files.length, r.links.length], [1, 1, 1], 'only the subagent\'s file is left of the files');

  // Codex: a pasted picture after the text that names it, a tool's picture, applied patches.
  const cfile = path.join(dir, 'rollout.jsonl');
  const codex = { agent: 'Codex', id: 'x1', file: cfile };
  const url = n => `data:image/png;base64,${png(n)}`;
  write(cfile, [
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: '<image name=[Image #1] path="C:\\Temp\\codex-clipboard-1.png">' }, { type: 'input_image', image_url: url(1) },
      { type: 'input_text', text: '</image>' }, { type: 'input_text', text: 'what is https://codex.example.test/x' }] } },
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context> https://noise.example.test/' }] } },
    { timestamp: at(2), type: 'event_msg', payload: { type: 'agent_message', message: 'See https://codex.example.test/answer' } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: url(2) }] } },
    { timestamp: at(4), type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: {
      'D:\\Work\\new.md': { type: 'add' }, 'D:\\Work\\old.js': { type: 'update' }, 'D:\\Work\\gone.js': { type: 'delete' } } } },
    { timestamp: at(5), type: 'event_msg', payload: { type: 'patch_apply_end', success: false, changes: { 'D:\\Work\\failed.js': { type: 'add' } } } },
  ]);
  r = await items(codex);
  assert.deepEqual(r.images.map(i => [i.from, i.name]), [['session', ''], ['user', 'codex-clipboard-1.png']]);
  assert.deepEqual(r.files.map(f => [f.name, f.op]).sort(), [['new.md', 'write'], ['old.js', 'edit']]);
  assert.deepEqual(r.links.map(l => l.url), ['https://codex.example.test/answer', 'https://codex.example.test/x']);
  assert.deepEqual(await image(codex, r.images[1].key), { type: 'image/png', data: png(1) });
  assert.deepEqual(await image(codex, r.images[0].key), { type: 'image/png', data: png(2) });

  assert.equal(await items({ agent: 'OpenCode', id: 'o1', file: '' }), null, 'no transcript to read');
  assert.equal(await items({ agent: 'Claude', id: 'c2', file: path.join(dir, 'none.jsonl') }), null);
  console.log('Session items: pictures, files and links of Claude and Codex transcripts OK');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
