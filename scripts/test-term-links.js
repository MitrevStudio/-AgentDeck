// A picture's path in a terminal's text (src/term-links.js): which words are such paths, which folders the lines
// around one name, and which whole paths of the terminal's computer are then asked about - few, the likeliest first.
const assert = require('node:assert/strict');
const { findImagePaths, findFolders, imageCandidates, isImagePath } = require('../src/term-links');

const paths = text => findImagePaths(text).map(x => x.path);
const cut = text => findImagePaths(text).map(x => text.slice(x.start, x.end));

// What is a picture's path, and where it is in the line.
assert.deepEqual(paths('- qa-local-login-wrong-password-live-406-after.jpg'), ['qa-local-login-wrong-password-live-406-after.jpg']);
assert.deepEqual(paths('see D:\\wt\\shots\\a.PNG and ./b.jpeg, c.webp.'), ['D:\\wt\\shots\\a.PNG', './b.jpeg', 'c.webp']);
assert.deepEqual(paths('снимка: екран-1.png!'), ['екран-1.png']);
assert.deepEqual(paths('(shots/a.png) [b.gif] `c.bmp`'), ['shots/a.png', 'b.gif', 'c.bmp']);
assert.deepEqual(paths('"C:\\My Files\\shot one.png" \'two words.jpg\''), ['C:\\My Files\\shot one.png', 'two words.jpg']);
assert.deepEqual(cut('open "C:\\My Files\\shot one.png" now'), ['C:\\My Files\\shot one.png'], 'the link is the path, without its quotes');
assert.deepEqual(paths('[Image #1] @shots/a.png'), ['shots/a.png'], 'the @ of a mention is not the path');
assert.deepEqual(paths('file:///D:/wt/a.png file:///home/u/b.png'), ['D:/wt/a.png', '/home/u/b.png']);
assert.deepEqual(paths('file:///home/u/My%20Shots/%D0%B5%D0%BA%D1%80%D0%B0%D0%BD.png file:///D:/a%zz.png'), ['/home/u/My Shots/екран.png', 'D:/a%zz.png'],
  'a file: address is decoded; one that is not a valid address stays as it was written');
// Not pictures of a computer: an address, another kind of file, a longer extension, a word that only ends like one.
assert.deepEqual(paths('https://example.test/a.png a.png.bak notes.md a.pngx archive.jpg.zip'), []);
assert.deepEqual(paths('.png'), []);
assert.ok(isImagePath('a.JPG') && !isImagePath('a.pdf') && !isImagePath('a.svg'), 'only what the dialog shows as a picture in the page');

// The folders the lines around name.
assert.deepEqual(findFolders(['Снимките са в .ai/PROD-894/images/:', 'Промяната още е некомитната в D:\\wt-prod894, dev сървърът работи']),
  ['.ai/PROD-894/images', 'D:\\wt-prod894']);
assert.deepEqual(findFolders(['and/or 406/436 https://example.test/x/y', 'wrote docs/img/shot.png', '~/work/app/', '/var/tmp']), ['docs/img', '~/work/app', '/var/tmp']);
// A folder in quotes is one path, blanks and all; a sentence in quotes is words like any others.
assert.deepEqual(findFolders(['The worktree is "D:\\My Projects\\feature", see \'./my shots/\' and "the files in docs/img/ are old"']),
  ['D:\\My Projects\\feature', './my shots', 'docs/img']);
assert.deepEqual(imageCandidates('shot.png', 'D:\\w', ['The worktree is "D:\\My Projects\\feature".']), ['D:\\w\\shot.png', 'D:\\My Projects\\feature\\shot.png']);
assert.equal(findFolders(Array.from({ length: 30 }, (_, i) => `/f${i}/`)).length, 6, 'only a few folders are taken');

// The user's case: the files alone under a folder named once, in a worktree named below them.
const near = ['- qa-local-login-wrong-password-live-406-after.jpg', 'Снимките са в .ai/PROD-894/images/:', '',
  'Промяната още е некомитната в D:\\wt-prod894, dev сървърът работи на порт 4211.'];
assert.deepEqual(imageCandidates('qa-attempts.jpg', 'D:\\Work\\self-care-ui', near), [
  'D:\\Work\\self-care-ui\\qa-attempts.jpg',
  'D:\\Work\\self-care-ui\\.ai\\PROD-894\\images\\qa-attempts.jpg',
  'D:\\wt-prod894\\qa-attempts.jpg',
  'D:\\wt-prod894\\.ai\\PROD-894\\images\\qa-attempts.jpg'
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
