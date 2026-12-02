const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { items, image, shapeItems, shapeImage } = require('../src/host/session-items');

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

  // A transcript's text is anyone's: long runs after an address, or of what looks like a marker, are read at once.
  const lfile = path.join(dir, 'long.jsonl'), long = { agent: 'Claude', id: 'c3', file: lfile };
  const tooLong = `https://example.test/${'x'.repeat(2100)}`;
  write(lfile, [
    { type: 'user', timestamp: at(1), origin: { kind: 'human' }, message: { role: 'user', content: `http://example.test/${'!'.repeat(200000)}a and https://example.test/kept?a=1).` } },
    { type: 'user', timestamp: at(2), origin: { kind: 'human' }, message: { role: 'user', content: `${tooLong} https://example.test/short!!! ${'https://example.test/a?) '.repeat(3)}` } },
    { type: 'user', timestamp: at(3), origin: { kind: 'human' }, message: { role: 'user', content: `https://example.test/first ${' '.repeat(1024 * 1024)} https://example.test/past-the-limit` } },
    // Blocks without the fields their type has: passed over, the rest of the transcript is still read.
    { type: 'user', timestamp: at(4), isMeta: true, message: { role: 'user', content: [{ type: 'text' }, { type: 'text', text: 7 }, null] } },
    { type: 'user', timestamp: at(4), origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text' }, { type: 'image' }, { type: 'tool_result', content: [null, { type: 'image' }] }] } },
    { type: 'assistant', timestamp: at(5), message: { role: 'assistant', content: [{ type: 'text', text: 'Done: https://example.test/after.' }] } },
  ]);
  const xfile = path.join(dir, 'long-rollout.jsonl');
  write(xfile, [
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<image name=['.repeat(60000) }, { type: 'input_text', text: 'see https://example.test/codex' }] } },
  ]);
  let started = Date.now();
  r = await items(long);
  const cr = await items({ agent: 'Codex', id: 'x2', file: xfile });
  assert.ok(Date.now() - started < 3000, `long runs took ${Date.now() - started} ms`);
  assert.deepEqual(r.links.map(l => l.url), ['https://example.test/after', 'https://example.test/first', 'https://example.test/short', 'https://example.test/a', 'https://example.test/kept?a=1'],
    'an address longer than one may be, and what stands past the limit of a text, are not listed');
  assert.deepEqual(cr.links.map(l => l.url), ['https://example.test/codex']);

  // Pictures a prompt names by their paths, found as in a terminal's text: a whole path, or one on the folder the
  // prompt was written in; never a part of an address or of another file's name, never a path of the network.
  const pfile = path.join(dir, 'paths.jsonl');
  const prompt = (n, content, cwd) => ({ type: 'user', timestamp: at(n), origin: { kind: 'human' }, ...(cwd ? { cwd } : {}), message: { role: 'user', content } });
  write(pfile, [
    prompt(1, 'see https://example.test/img/shot.png and http://example.test/a/b.jpg?x=1 and www.example.test/c.png'),
    prompt(2, 'the logo is src/assets/logo.png, ./shots/a.png or plain.png'),
    prompt(3, 'in ~/Pictures/b.webp and /a/b.png.txt and /var/tmp/c.pngx'),
    prompt(4, 'open "D:\\My Shots\\first one.png" and \'/home/dev/my shots/second one.jpg\' please'),
    prompt(5, 'on the share //server/share/a.png or \\\\server\\share\\b.png or file:////server/share/c.png'),
    prompt(6, [{ type: 'text', text: 'compare src/assets/logo.png with ..\\shared\\b.gif, "notes on a.png", D:\\Other\\whole.PNG and https://example.test/x/remote.png' }], 'D:\\Work\\app'),
    prompt(7, 'again src/assets/logo.png, and \\\\server\\share\\d.png', 'D:\\Work\\app'),
    prompt(8, 'a relative one.png from a folder of the network', '\\\\server\\share\\project'),
    prompt(9, `${'/'.repeat(19000)}.png ${'/a.png'.repeat(100)}`),
  ]);
  started = Date.now();
  r = await items({ agent: 'Claude', id: 'c4', file: pfile });
  assert.ok(Date.now() - started < 2000, `paths took ${Date.now() - started} ms`);
  assert.deepEqual(r.images.filter(i => i.at <= Date.parse(at(8))).map(i => i.path), [
    'D:\\Work\\app\\src\\assets\\logo.png', 'D:\\Work\\app\\..\\shared\\b.gif', 'D:\\Work\\app\\a.png', 'D:\\Other\\whole.PNG',
    'D:\\My Shots\\first one.png', '/home/dev/my shots/second one.jpg', '~/Pictures/b.webp',
  ], 'whole paths and ones on a known folder, each once; no address, no other kind of file, no network path, no path without a folder');
  assert.ok(r.images.every(i => i.key === '' && i.from === 'user' && i.name === i.path.split(/[\\/]/).pop()));
  assert.ok(r.images.every(i => !/^[\\/]{2}/.test(i.path) && !i.path.includes('example.test')));
  // Codex says the folder at the session's start and with every turn.
  const yfile = path.join(dir, 'paths-rollout.jsonl');
  write(yfile, [
    { timestamp: at(1), type: 'event_msg', payload: { type: 'user_message', message: 'before any folder: shots/early.png and /srv/whole.png' } },
    { timestamp: at(2), type: 'session_meta', payload: { id: 'x3', cwd: '/home/dev/app' } },
    { timestamp: at(3), type: 'event_msg', payload: { type: 'user_message', message: 'look at shots/first.png and https://example.test/shot.png' } },
    { timestamp: at(4), type: 'turn_context', payload: { cwd: '/home/dev/other' } },
    { timestamp: at(5), type: 'event_msg', payload: { type: 'user_message', message: 'and shots/first.png here' } },
  ]);
  r = await items({ agent: 'Codex', id: 'x3', file: yfile });
  assert.deepEqual(r.images.map(i => i.path), ['/home/dev/other/shots/first.png', '/home/dev/app/shots/first.png', '/srv/whole.png']);

  // A picture's key is the caller's word: no line is read past the transcript's end, and no memory is taken for one.
  const asked = [], allocUnsafe = Buffer.allocUnsafe;
  Buffer.allocUnsafe = n => { asked.push(n); return allocUnsafe(n); };
  try {
    r = await items(session);
    const size = fs.statSync(file).size, [from, len] = r.images[0].key.split('.').map(Number);
    assert.equal(await image(session, `0.90000000.m.0`), null, 'a length the transcript does not have');
    assert.equal(await image(session, `${size + 10}.200.m.0`), null, 'a place past its end');
    assert.equal(await image(session, `${from}.${size - from + 1}.m.1`), null, 'a line that runs past its end');
    assert.equal(await image(session, `0.${97 * 1024 * 1024}.m.0`), null, 'a line longer than a listed picture\'s can be');
    assert.ok(asked.every(n => n <= size), `memory asked for: ${asked.filter(n => n > size)}`);
    assert.ok((await image(session, `${from}.${len}.m.1`)).data, 'the listed key still reads');
  } finally { Buffer.allocUnsafe = allocUnsafe; }

  // What the page gets, whoever answered: the shape it draws, of the host's own sizes, or a failure.
  assert.equal(shapeItems(null), null);
  assert.equal(shapeItems(undefined), null);
  assert.deepEqual(shapeItems({ error: 'offline' }), { error: 'offline' });
  assert.deepEqual(shapeItems({ error: 'update', images: [] }), { error: 'update' });
  assert.deepEqual(shapeItems({ error: '<img src=x onerror=alert(1)>' }), { error: 'failed' });
  for (const bad of ['text', 7, [], {}, { images: [], files: [] }, { images: { length: '<b>' }, files: [], links: [] }, { images: [], files: 'x', links: [] }]) {
    assert.deepEqual(shapeItems(bad), { error: 'failed' }, JSON.stringify(bad));
  }
  const own = await items(session);
  assert.deepEqual(shapeItems(own), own, 'this computer\'s own answer goes through as it is');
  const shaped = shapeItems({
    images: [
      { key: '10.20.m.0', at: 5, from: 'user', type: 'image/png', bytes: 30, path: 'C:/Temp/a.png', name: 'a.png', extra: '<script>' },
      { key: '<img>', at: 'yesterday', from: { toString: 1 }, type: 'image/svg+xml', bytes: -4, path: 'C:/Temp/b.png', name: ['b'] },
      { key: '../../x', path: 7 }, null, 'text', 7,
      { key: '', path: `C:/${'p'.repeat(3000)}.png`, name: 'n'.repeat(3000) },
    ],
    files: [{ path: 'D:\\Work\\a.js', name: 'a.js', op: 'write', at: 9, n: 2, extra: 1 }, { path: 'D:\\Work\\b.js', op: '<b>', at: NaN, n: 'many' }, { name: 'no path' }, { path: {} }],
    links: [{ url: 'https://example.test/a', from: 'user', at: 3, extra: 1 }, { url: 'javascript:alert(1)' }, { url: `https://example.test/${'x'.repeat(2100)}` }, { url: 'https://' }, { url: 7 }, { url: 'http://example.test/b', from: 'anyone' }],
    extra: 'dropped',
  });
  assert.deepEqual(shaped, {
    images: [
      { key: '10.20.m.0', at: 5, from: 'user', type: 'image/png', bytes: 30, path: 'C:/Temp/a.png', name: 'a.png' },
      { key: '', at: 0, from: 'session', type: '', bytes: 0, path: 'C:/Temp/b.png', name: '' },
      { key: '', at: 0, from: 'session', type: '', bytes: 0, path: `C:/${'p'.repeat(1021)}`, name: 'n'.repeat(260) },
    ],
    files: [{ path: 'D:\\Work\\a.js', name: 'a.js', op: 'write', at: 9, n: 2 }, { path: 'D:\\Work\\b.js', name: 'b.js', op: 'edit', at: 0, n: 1 }],
    links: [{ url: 'https://example.test/a', from: 'user', at: 3 }, { url: 'http://example.test/b', from: 'session', at: 0 }],
  });
  const many = shapeItems({ images: Array.from({ length: 900 }, (_, i) => ({ key: `${i}.5.m.0` })), files: Array.from({ length: 5000 }, (_, i) => ({ path: `D:/f${i}` })), links: Array.from({ length: 3000 }, (_, i) => ({ url: `https://example.test/${i}` })) });
  assert.deepEqual([many.images.length, many.files.length, many.links.length], [400, 2000, 1000]);
  assert.equal(shapeImage({ type: 'image/png', data: png(1) }), `data:image/png;base64,${png(1)}`);
  for (const bad of [null, 'x', { type: 'image/svg+xml', data: png(1) }, { type: 'image/png', data: 7 }, { type: 'image/png', data: 'AAAA" onerror="x' }, { type: ['image/png'], data: png(1) }]) assert.equal(shapeImage(bad), '', JSON.stringify(bad));
  console.log('Session items: pictures, files and links of Claude and Codex transcripts OK');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
