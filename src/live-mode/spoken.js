// A name as it was said against the names there are. Speech brings "garden tips" for garden-tips-v2 and "клм" for KLM:
// both sides are folded to Latin letters and digits without spaces, dashes, case and accents. Pure.
//
//   fold(text)              - that form of a text ("" when it has no letter or digit)
//   nameLevel(said, names)  - how well one of the names fits: EXACT, PART, or 0
//   isNear(said, names)     - a slip of a letter or two in a longer name
//   aboutLevel(said, s)     - how a session (tools/index.js sessionsOf, with projectPath and computer) fits what the user
//                             called it: by its project or a folder it is in, its title, all the words anywhere
const LATIN = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "yo", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sht", ъ: "a", ы: "y", ь: "y", э: "e", ю: "yu", я: "ya" };
// What the user says around a name, which is no part of it.
const AROUND = new Set(["project", "folder", "directory", "session", "the", "проект", "проекта", "папка", "папката", "директория", "директорията", "сесия", "сесията"]);
const EXACT = 4, PART = 3, TITLE = 2, WORDS = 1, NEAR = 0.5;

const plain = text => String(text ?? "").toLowerCase().replace(/[а-яё]/g, c => LATIN[c]).normalize("NFKD").replace(/\p{M}+/gu, "");
const fold = text => plain(text).replace(/[^\p{L}\p{N}]+/gu, "");
const wordsOf = text => String(text ?? "").toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
// What was said without the words around the name - unless nothing would be left of it.
const nameIn = said => { const w = wordsOf(said), own = w.filter(x => !AROUND.has(x)); return (own.length ? own : w); };
const segments = dir => String(dir || "").split(/[\\/]+/).filter(Boolean);

function nameLevel(said, names) {
  const whole = fold(said), q = fold(nameIn(said).join(" "));
  if (!q) return 0;
  const list = names.map(fold).filter(Boolean);
  if (list.some(n => n === whole || n === q)) return EXACT;
  // One or two letters are a part of nearly everything.
  return q.length > 2 && list.some(n => n.includes(q)) ? PART : 0;
}

// Letters added, left out or changed between a and b, counted no further than max.
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
function isNear(said, names) {
  const q = fold(nameIn(said).join(" ")), max = Math.floor(q.length / 4);
  return max > 0 && names.map(fold).some(n => n && distance(q, n, max) <= max);
}

function aboutLevel(said, s) {
  const folders = segments(s.cwd), names = [s.project, segments(s.projectPath).at(-1), folders.at(-1)];
  // Somewhere below a folder of that name is in it.
  const level = nameLevel(said, folders) === EXACT ? EXACT : nameLevel(said, names);
  if (level) return level;
  if (nameLevel(said, [s.title])) return TITLE;
  const all = fold([s.project, s.cwd, s.title, s.prompt, s.computer, s.agent].join(" ")), words = nameIn(said).map(fold).filter(Boolean);
  if (words.length && words.every(w => w.length > 2 && all.includes(w))) return WORDS;
  return isNear(said, names) ? NEAR : 0;
}

module.exports = { fold, nameLevel, isNear, aboutLevel, EXACT, PART, TITLE, WORDS, NEAR };
