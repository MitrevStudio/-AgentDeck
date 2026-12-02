// A picture's path in a terminal's text (src/term-links.js): which words are such paths, which folders the lines
// around one name, and which whole paths of the terminal's computer are then asked about - few, the likeliest first.
const assert = require('node:assert/strict');
const { findImagePaths, findFolders, imageCandidates, isImagePath } = require('../src/term-links');

const paths = text => findImagePaths(text).map(x => x.path);
const cut = text => findImagePaths(text).map(x => text.slice(x.start, x.end));

// What is a picture's path, and where it is in the line.
assert.deepEqual(paths('- login-wrong-password-after.jpg'), ['login-wrong-password-after.jpg']);
assert.deepEqual(paths('see D:\\wt\\shots\\a.PNG and ./b.jpeg, c.webp.'), ['D:\\wt\\shots\\a.PNG', './b.jpeg', 'c.webp']);
assert.deepEqual(paths('снимка: екран-1.png!'), ['екран-1.png']);
assert.deepEqual(paths('(shots/a.png) [b.gif] `c.bmp`'), ['shots/a.png', 'b.gif', 'c.bmp']);
assert.deepEqual(paths('"C:\\My Files\\shot one.png" \'./two words.jpg\' "../my shots/b.gif"'), ['C:\\My Files\\shot one.png', './two words.jpg', '../my shots/b.gif']);
assert.deepEqual(cut('open "C:\\My Files\\shot one.png" now'), ['C:\\My Files\\shot one.png'], 'the link is the path, without its quotes');
assert.deepEqual(paths('[Image #1] @shots/a.png'), ['shots/a.png'], 'the @ of a mention is not the path');
assert.deepEqual(paths('file:///D:/wt/a.png file:///home/u/b.png'), ['D:/wt/a.png', '/home/u/b.png']);
assert.deepEqual(paths('file:///home/u/My%20Shots/%D0%B5%D0%BA%D1%80%D0%B0%D0%BD.png file:///D:/a%zz.png'), ['/home/u/My Shots/екран.png', 'D:/a%zz.png'],
  'a file: address is decoded; one that is not a valid address stays as it was written');
// Not pictures of a computer: an address, another kind of file, a longer extension, a word that only ends like one.
assert.deepEqual(paths('https://example.test/a.png a.png.bak notes.md a.pngx archive.jpg.zip'), []);
assert.deepEqual(paths('.png'), []);
// An address of the web is no file of the computer, and neither is anything in it: its folders, what follows a "?".
assert.deepEqual(paths('https://example.test/img?name=shot.png https://example.test/a(1)/b.png www.example.test/a.png'), []);
assert.deepEqual(paths('[shot](https://example.test/a.png) "https://example.test/b.png" (www.example.test/c.png), then d.png'), ['d.png']);
assert.deepEqual(paths('file:///C:/My%20Shots/a.png "file:///home/u/b.png"'), ['C:/My Shots/a.png', '/home/u/b.png'], 'a file: address stays a path');
// In quotes: one path when it reads as one, else the words of a sentence.
assert.deepEqual(paths('"msg": "saved to shots/a.png"'), ['shots/a.png']);
assert.deepEqual(cut('"msg": "saved to shots/a.png"'), ['shots/a.png'], 'the link is the path inside the sentence');
assert.deepEqual(paths('"wrote out.png"'), ['out.png']);
assert.deepEqual(paths('\'two words.jpg\''), ['words.jpg'], 'a blank with nothing that says "one path" is between two words');
assert.deepEqual(paths('"D:\\My Projects\\app\\a.png"'), ['D:\\My Projects\\app\\a.png']);
assert.deepEqual(paths('".\\my shots\\a.png" file:///D:\\wt\\b.png'), ['.\\my shots\\a.png', 'D:\\wt\\b.png']);
assert.deepEqual(paths('"shots/a(1).png"'), ['shots/a(1).png'], 'without a blank it is one path, brackets and all');
assert.deepEqual(cut('it\'s in "D:\\My Files\\a.png", isn\'t it'), ['D:\\My Files\\a.png'], 'an apostrophe before the quotes moves nothing');
// An option's value, a list, a place in a file.
assert.deepEqual(paths('--out=shots/a.png OUT=b.jpg'), ['shots/a.png', 'b.jpg']);
assert.deepEqual(cut('run --out=shots/a.png'), ['shots/a.png']);
assert.deepEqual(paths('D:\\a=b\\c.png'), ['D:\\a=b\\c.png'], 'a whole path is not cut at its "="');
assert.deepEqual(paths('a.png,b.jpg;c.gif'), ['a.png', 'b.jpg', 'c.gif']);
assert.deepEqual(cut('wrote a.png,b.jpg'), ['a.png', 'b.jpg']);
assert.deepEqual(paths('a.png:12:3 (see ~/shots/b.png). [c.bmp]: d.gif, e.webp:'), ['a.png', '~/shots/b.png', 'c.bmp', 'd.gif', 'e.webp']);
// A blank in a path without quotes is the end of a word: which words are one path is not guessed.
assert.deepEqual(paths('C:\\Users\\My Name\\a.png'), ['Name\\a.png']);
// A long line costs its length, not its square: every hovered row is read. The bound is wide for a slow machine.
for (const [what, text] of [['one long word', 'A'.repeat(200000)], ['extensions that are none', '.pngx'.repeat(40000)], ['a quote never closed', '"' + 'a'.repeat(200000)],
  ['many long words', ('A'.repeat(1000) + '.pngx ').repeat(200)], ['quotes in quotes', '\'"'.repeat(100000)], ['many places in a file', ('a.png:'.repeat(170) + ' ').repeat(200)]]) {
  const began = Date.now();
  findImagePaths(text);
  const took = Date.now() - began;
  assert.ok(took < 1000, `${what}: ${text.length} characters are read in ${took} ms`);
}
assert.deepEqual(paths('A'.repeat(2000) + '.png b.png'), ['b.png'], 'a word that long is no path');
assert.ok(isImagePath('a.JPG') && !isImagePath('a.pdf') && !isImagePath('a.svg'), 'only what the dialog shows as a picture in the page');

// The folders the lines around name.
assert.deepEqual(findFolders(['Снимките са в .ai/TASK-12/images/:', 'Промяната още е некомитната в D:\\wt-task12, dev сървърът работи']),
  ['.ai/TASK-12/images', 'D:\\wt-task12']);
assert.deepEqual(findFolders(['and/or 12/34 https://example.test/x/y', 'wrote docs/img/shot.png', '~/work/app/', '/var/tmp']), ['docs/img', '~/work/app', '/var/tmp']);
// A folder in quotes is one path, blanks and all; a sentence in quotes is words like any others.
assert.deepEqual(findFolders(['The worktree is "D:\\My Projects\\feature", see \'./my shots/\' and "the files in docs/img/ are old"']),
  ['D:\\My Projects\\feature', './my shots', 'docs/img']);
assert.deepEqual(imageCandidates('shot.png', 'D:\\w', ['The worktree is "D:\\My Projects\\feature".']), ['D:\\w\\shot.png', 'D:\\My Projects\\feature\\shot.png']);
assert.equal(findFolders(Array.from({ length: 30 }, (_, i) => `/f${i}/`)).length, 6, 'only a few folders are taken');

// An agent's report as it often reads: the files alone under a folder named once, in a worktree named below them.
const near = ['- login-wrong-password-after.jpg', 'Снимките са в .ai/TASK-12/images/:', '',
  'Промяната още е некомитната в D:\\wt-task12, dev сървърът работи на порт 3000.'];
assert.deepEqual(imageCandidates('login-attempts.jpg', 'D:\\Work\\shop-ui', near), [
  'D:\\Work\\shop-ui\\login-attempts.jpg',
  'D:\\Work\\shop-ui\\.ai\\TASK-12\\images\\login-attempts.jpg',
  'D:\\wt-task12\\login-attempts.jpg',
  'D:\\wt-task12\\.ai\\TASK-12\\images\\login-attempts.jpg'
]);
// A whole path is asked about alone, as it was written.
assert.deepEqual(imageCandidates('D:/wt/a.png', 'D:\\Work', near), ['D:/wt/a.png']);
assert.deepEqual(imageCandidates('~/shots/a.png', '/home/u/app', near), ['~/shots/a.png']);
// The other computer's separator is its own: a Linux terminal's paths are joined with "/".
assert.deepEqual(imageCandidates('.\\shots\\a.png', '/home/u/app', ['see /srv/out/']), ['/home/u/app/shots/a.png', '/srv/out/shots/a.png']);
// Never many, and none without a folder to start from.
assert.equal(imageCandidates('a.png', 'D:\\w', Array.from({ length: 30 }, (_, i) => `D:\\f${i}\\ and sub${i}/x/`)).length, 8);
assert.deepEqual(imageCandidates('a.png', '', []), []);
assert.deepEqual(imageCandidates('a.png', 'D:\\w', ['D:\\w\\', 'D:\\w']), ['D:\\w\\a.png'], 'the same path is asked about once');

console.log('Terminal picture paths: finding them, the folders around and the paths asked about passed');
