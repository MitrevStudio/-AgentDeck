// What stands unsent on an agent's prompt line, read from its terminal as xterm drew it. Asked only where the keys
// that were typed do not tell (host/typed.js: a terminal that ran before this start of an earlier version, an Enter
// that may have done something else). Loaded by the manager window as a plain script and by the tests as a module.
//
// The answer is given only for a screen that is known for sure, null for every other - a menu, a question, a program
// drawn another way: a line taken for empty by mistake would send the user's own text. Known is Claude Code's prompt,
// the last thing on its screen but for a few lines of hints:
//   ────────────────────
//   ❯ the text, over one row or more
//   ────────────────────
// What it draws faint there is its own suggestion, not text (the cursor stands on its first letter, not faint).

const PROMPT = "❯", HINT_ROWS = 12, TEXT_ROWS = 200;
const isRule = s => /^─{10,}/.test(s.trim());

// rows: [{ cells: [{ ch, dim, inverse }] }], the newest last. -> { empty: true } | { text } | null.
function readPromptLine(rows) {
  const plain = rows.map(r => r.cells.map(c => c.ch || " ").join("").trimEnd());
  let last = plain.length - 1;
  while (last >= 0 && !plain[last]) last--;
  let bottom = last;
  while (bottom >= 0 && last - bottom <= HINT_ROWS && !isRule(plain[bottom])) bottom--;
  if (bottom < 0 || !isRule(plain[bottom])) return null;
  let top = bottom - 1;
  while (top >= 0 && bottom - top <= TEXT_ROWS && !isRule(plain[top])) top--;
  if (top < 0 || !isRule(plain[top]) || top + 1 >= bottom || !plain[top + 1].startsWith(PROMPT)) return null;
  const typed = rows.slice(top + 1, bottom).map((r, n) => {
    const cells = r.cells.slice(n ? 0 : PROMPT.length);
    const first = cells.findIndex(c => (c.ch || " ").trim());
    // The cursor on the first letter of a suggestion: that letter is drawn plain, what follows it faint.
    const next = cells.slice(first + 1).find(c => (c.ch || " ").trim());
    if (!n && first >= 0 && cells[first].inverse && next?.dim) return "";
    return cells.map(c => (c.dim ? " " : c.ch || " ")).join("").trim();
  });
  const text = typed.join("\n").trim();
  return text ? { text } : { empty: true };
}

if (typeof module === "object" && module.exports) module.exports = { readPromptLine };
