// Live Mode's shared guards for text that did not come from the application itself. Pure: no Electron, no I/O.
//
//   safeName(v, max)   - a name (a session's title, a project, a file, a branch, a computer) as it may be put into a
//                        confirmation, an announcement or a note for the models: one line, no control or direction
//                        characters, no quotes (so it cannot close the quotes it is shown in), capped in the middle.
//   exactText(v, max)  - a text that must be shown as it is (a command about to be typed): one line with the line
//                        breaks and control characters made visible, quotes kept, capped with how much was left out.

// Control characters, the Unicode line separators, zero-width and direction marks.
// (Built from code points, so that no invisible character stands in this file.)
const esc = n => "\\u" + n.toString(16).padStart(4, "0");
const cp = (...codes) => codes.map(c => (Array.isArray(c) ? `${esc(c[0])}-${esc(c[1])}` : esc(c))).join("");
const CONTROL = new RegExp(`[${cp([0x00, 0x1f], [0x7f, 0x9f], 0x2028, 0x2029, [0x200b, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069], 0xfeff)}]+`, "g");
// Straight, curly, low and angle quotes, and the backtick: a name cannot close the quotes it is shown in.
const QUOTES = new RegExp(`[${cp(0x22, 0x60, 0xab, 0xbb, [0x2018, 0x201f], 0x2039, 0x203a)}]+`, "g");

function safeName(v, max = 120) {
  const s = String(v ?? "").replace(CONTROL, " ").replace(QUOTES, "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  // The end of a path is what tells it from its neighbours: the middle goes.
  const tail = Math.floor((max - 1) * 0.6), head = max - 1 - tail;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

function exactText(v, max = 240) {
  const s = String(v ?? "").replace(/\r\n?|\n/g, " ⏎ ").replace(/\t/g, " ⇥ ").replace(CONTROL, "␛").replace(/ {2,}/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}… (+${s.length - max})`;
}

module.exports = { safeName, exactText };
