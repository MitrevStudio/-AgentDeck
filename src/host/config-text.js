// Small readers for the agents' own configuration files (agent-setup.js): JSON with comments and trailing commas
// (OpenCode's opencode.jsonc), the part of TOML that Codex's config.toml uses, and the front matter of a Markdown file
// (a skill's SKILL.md, a command's or a subagent's .md). Each one throws on text it cannot read; the caller turns that
// into an error item of the file. Nothing here reads a file itself.

// ---------- JSON with comments ----------
// Comments (// and /* */) and commas before a closing bracket go, strings stay as they are; then JSON.parse. What
// goes leaves blanks and its line ends behind, so a place JSON.parse names is the same place in the file.
function parseJsonc(text) {
  const s = String(text).replace(/^﻿/, "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      if (end < 0) throw new SyntaxError("Unclosed comment");
      out += s.slice(i, end + 2).replace(/[^\n]/g, " ");
      i = end + 1;
    } else out += c;
  }
  // A comma followed only by blanks and a closing bracket - outside strings, which the pass below keeps apart.
  let clean = "";
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (c === '"') {
      let j = i + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      clean += out.slice(i, j + 1);
      i = j;
    } else if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      clean += out[j] === "}" || out[j] === "]" ? " " : c;
    } else clean += c;
  }
  return JSON.parse(clean);
}

// ---------- TOML (the part config.toml uses) ----------
// Tables ([a.b], [[a.b]]), dotted and quoted keys, basic and literal strings (also on several lines), numbers,
// booleans, dates as text, arrays (also on several lines) and inline tables. Anything else is a SyntaxError.
function parseToml(text) {
  const s = String(text).replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const root = {};
  let table = root, i = 0, line = 1;
  // A key is whatever the file says, "__proto__" and "constructor" included: a table is read by its own members alone
  // and written by defining them, so no name reaches what every object inherits.
  const put = (o, k, v) => { Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); return v; };
  const fail = what => { throw new SyntaxError(`${what} (line ${line})`); };
  const peek = () => s[i];
  function skipBlank(newlines) {
    for (;;) {
      const c = s[i];
      if (c === " " || c === "\t" || c === "\r") i++;
      else if (c === "\n" && newlines) { i++; line++; }
      else if (c === "#") { while (i < s.length && s[i] !== "\n") i++; }
      else return;
    }
  }
  const isBare = c => c !== undefined && /[A-Za-z0-9_-]/.test(c);
  function key() {
    skipBlank(false);
    const c = peek();
    if (c === '"' || c === "'") return string();
    let k = "";
    while (isBare(peek())) k += s[i++];
    if (!k) fail("Expected a key");
    return k;
  }
  function dottedKey() {
    const parts = [key()];
    for (;;) {
      skipBlank(false);
      if (peek() !== ".") return parts;
      i++;
      parts.push(key());
    }
  }
  function string() {
    const q = s[i];
    const multi = s.startsWith(q.repeat(3), i);
    i += multi ? 3 : 1;
    if (multi && s[i] === "\n") { i++; line++; }
    let v = "";
    for (;;) {
      if (i >= s.length) fail("Unclosed string");
      if (multi ? s.startsWith(q.repeat(3), i) : s[i] === q) {
        i += multi ? 3 : 1;
        // A multi-line string may end with up to two more quotes of its own.
        while (multi && s[i] === q && !s.startsWith(q.repeat(3), i)) v += s[i++];
        return v;
      }
      const c = s[i];
      if (c === "\n") { if (!multi) fail("Newline in a string"); line++; v += c; i++; continue; }
      if (c === "\\" && q === '"') {
        const e = s[i + 1];
        const simple = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
        if (e !== undefined && Object.hasOwn(simple, e)) { v += simple[e]; i += 2; continue; }
        if (e === "u" || e === "U") {
          const n = e === "u" ? 4 : 8, hex = s.slice(i + 2, i + 2 + n);
          if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) fail("Bad escape");
          v += String.fromCodePoint(parseInt(hex, 16));
          i += 2 + n;
          continue;
        }
        if (multi && /[ \t\n]/.test(e)) { // a line ending backslash: the blanks after it go
          i++;
          while (/[ \t\n\r]/.test(s[i] || "")) { if (s[i] === "\n") line++; i++; }
          continue;
        }
        fail("Bad escape");
      }
      v += c;
      i++;
    }
  }
  function value() {
    skipBlank(false);
    const c = peek();
    if (c === '"' || c === "'") return string();
    if (c === "[") {
      i++;
      const arr = [];
      for (;;) {
        skipBlank(true);
        if (peek() === "]") { i++; return arr; }
        arr.push(value());
        skipBlank(true);
        if (peek() === ",") { i++; continue; }
        if (peek() === "]") { i++; return arr; }
        fail("Expected , or ] in an array");
      }
    }
    if (c === "{") {
      i++;
      const obj = {};
      skipBlank(false);
      if (peek() === "}") { i++; return obj; }
      for (;;) {
        const parts = dottedKey();
        skipBlank(false);
        if (peek() !== "=") fail("Expected =");
        i++;
        assign(obj, parts, value());
        skipBlank(false);
        if (peek() === ",") { i++; continue; }
        if (peek() === "}") { i++; return obj; }
        fail("Expected , or } in an inline table");
      }
    }
    let raw = "";
    while (i < s.length && !/[,\]}\n#]/.test(s[i])) raw += s[i++];
    raw = raw.trim();
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (/^[+-]?(\d[\d_]*)(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(raw)) return Number(raw.replace(/_/g, ""));
    if (/^0x[0-9a-fA-F_]+$|^0o[0-7_]+$|^0b[01_]+$/.test(raw)) return Number(raw.replace(/_/g, ""));
    if (/^[+-]?(inf|nan)$/.test(raw)) return raw.includes("nan") ? NaN : raw.startsWith("-") ? -Infinity : Infinity;
    if (/^\d{4}-\d{2}-\d{2}|^\d{2}:\d{2}/.test(raw)) return raw; // a date or a time: kept as its text
    fail("Bad value");
  }
  function descend(obj, parts, arrayLast) {
    let at = obj;
    parts.forEach((p, n) => {
      const last = n === parts.length - 1;
      if (last && arrayLast) {
        const list = Object.hasOwn(at, p) ? at[p] : put(at, p, []);
        if (!Array.isArray(list)) fail(`${p} is not an array of tables`);
        const t = {};
        list.push(t);
        at = t;
        return;
      }
      const next = Object.hasOwn(at, p) ? at[p] : put(at, p, {});
      at = Array.isArray(next) ? next[next.length - 1] : next;
      if (typeof at !== "object" || at === null) fail(`${p} is not a table`);
    });
    return at;
  }
  function assign(obj, parts, v) {
    const target = descend(obj, parts.slice(0, -1), false);
    const k = parts[parts.length - 1];
    if (Object.hasOwn(target, k)) fail(`${k} is set twice`);
    put(target, k, v);
  }
  for (;;) {
    skipBlank(true);
    if (i >= s.length) return root;
    if (peek() === "[") {
      const array = s[i + 1] === "[";
      i += array ? 2 : 1;
      const parts = dottedKey();
      skipBlank(false);
      if (s[i] !== "]" || (array && s[i + 1] !== "]")) fail("Expected ] after a table name");
      i += array ? 2 : 1;
      table = descend(root, parts, array);
    } else {
      const parts = dottedKey();
      skipBlank(false);
      if (peek() !== "=") fail("Expected =");
      i++;
      assign(table, parts, value());
    }
    skipBlank(false);
    if (i < s.length && s[i] !== "\n") fail("Expected the end of the line");
  }
}

// ---------- front matter ----------
// A value without the comment after it. A comment starts at a # after a blank, and only outside quotes: a quoted
// value ends at its closing quote, whatever it holds. One pass over the line, however long a run of blanks is.
function withoutComment(v) {
  const q = v[0];
  if (q === '"' || q === "'") {
    let j = 1;
    for (; j < v.length; j++) {
      if (q === '"' && v[j] === "\\") j++;
      else if (v[j] === q) { if (q === "'" && v[j + 1] === "'") j++; else break; }
    }
    if (j < v.length && /^[ \t]*(#|$)/.test(v.slice(j + 1))) return v.slice(0, j + 1);
  }
  for (let j = 1; j < v.length; j++) if (v[j] === "#" && (v[j - 1] === " " || v[j - 1] === "\t")) return v.slice(0, j);
  return v;
}

// The `key: value` lines between the first two `---` lines of a Markdown file, as plain text: quoted values unquoted,
// a folded or literal block (`>` / `|`) and a value on the next indented lines joined with spaces. Lists and nested
// maps are kept as the text of their lines. null when the file has no front matter.
function parseFrontMatter(text) {
  const s = String(text).replace(/^﻿/, "").replace(/\r\n/g, "\n");
  if (!/^---[ \t]*\n/.test(s)) return null;
  const end = s.slice(4).search(/\n---[ \t]*(\n|$)/);
  if (end < 0) return null;
  const lines = s.slice(4, 4 + end + 1).split("\n");
  const out = {};
  for (let n = 0; n < lines.length; n++) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[n]);
    if (!m) continue;
    let v = withoutComment(m[2]).trim();
    if (v === "" || /^[>|][+-]?$/.test(v)) {
      const more = [];
      while (n + 1 < lines.length && (/^\s+\S/.test(lines[n + 1]) || lines[n + 1].trim() === "")) more.push(lines[++n].trim());
      v = more.filter(Boolean).join(" ");
    } else if ((v.startsWith('"') && v.endsWith('"') && v.length > 1)) {
      try { v = JSON.parse(v); } catch { v = v.slice(1, -1); }
    } else if (v.startsWith("'") && v.endsWith("'") && v.length > 1) v = v.slice(1, -1).replace(/''/g, "'");
    // Defined, not assigned: a line named __proto__ is a value like any other.
    Object.defineProperty(out, m[1], { value: v, writable: true, enumerable: true, configurable: true });
  }
  return out;
}

module.exports = { parseJsonc, parseToml, parseFrontMatter };
