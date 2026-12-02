// A picture's path in a terminal's text (workspace-ui.js makes it a link that opens the picture): where such paths
// are in a line, and which whole paths of the terminal's computer one of them may mean. Pure; a classic script of the
// manager's page, and a module for the tests.
//
// An agent seldom writes the whole path. It names a folder once ("The pictures are in .ai/shots/:") and then the
// files alone, and it may work in another folder than the terminal started in (a worktree it names somewhere near).
// So a path that is not whole is tried in the terminal's folder first, and then with the folders the lines around it
// name - the nearest first, and only a few: each try is a question to that computer.
const TERM_IMAGE_EXT = "png|jpe?g|gif|webp|bmp";
const TERM_IMAGE_END = String.raw`(?=$|[\s"'\`<>|)\]},;:!?]|\.(?:\s|$))`;
// In quotes with blanks inside, or bare up to a blank, a quote or a bracket.
const TERM_IMAGE_RE = new RegExp(String.raw`"([^"]+\.(?:${TERM_IMAGE_EXT}))"|'([^']+\.(?:${TERM_IMAGE_EXT}))'|([^\s"'\`<>|*?()\[\]{}]+\.(?:${TERM_IMAGE_EXT}))${TERM_IMAGE_END}`, "gi");
// A word of a line, or what stands in quotes: a folder's path with blanks in it is written so ("D:\My Projects\app").
const TERM_PATH_WORD = /"([^"]+)"|'([^']+)'|[^\s"'`<>|*?()[\]{},;]+/g;
const TERM_CANDIDATES = 8;   // whole paths asked about for one click
const TERM_FOLDERS = 6;      // folders taken from the lines around

const isImagePath = p => new RegExp(String.raw`\.(?:${TERM_IMAGE_EXT})$`, "i").test(p);
// A whole path: a drive's (D:\x, D:/x), a root's (/x) or the home's (~, ~/x).
const isWholePath = p => /^(?:[A-Za-z]:[\\/]|\/|~(?:[\\/]|$))/.test(p);
const isUrl = p => /^[a-z][a-z0-9+.-]*:\/\//i.test(p);

// -> [{ start, end, path }]: the pictures' paths in `text`; start and end are where the path itself is (without its
// quotes), path is it as a path (a file: address and the "@" of a mention taken off).
function findImagePaths(text) {
  const out = [];
  for (const m of String(text).matchAll(TERM_IMAGE_RE)) {
    const raw = m[1] ?? m[2] ?? m[3];
    const start = m.index + (m[3] === undefined ? 1 : 0);
    let path = raw.replace(/^@/, "");
    if (/^file:\/\//i.test(path)) {
      // A path written as an address: "%20" is a blank, and so on for any character.
      path = path.replace(/^file:\/\/(?:localhost)?/i, "").replace(/^\/([A-Za-z]:[\\/])/, "$1");
      try { path = decodeURIComponent(path); } catch {}
    } else if (isUrl(path)) continue;
    if (!path.replace(/[\\/.]/g, "").length) continue;
    out.push({ start, end: start + raw.length, path });
  }
  return out;
}

// The folders the lines name, in the lines' order (give them the nearest line first): whole paths, and ones that
// read as a folder of the project (".ai/shots/", "docs/img/a.png" -> its folder). A word such as "and/or" is none.
function findFolders(lines) {
  const out = [];
  for (const line of lines) {
    for (const m of String(line).matchAll(TERM_PATH_WORD)) {
      if (out.length >= TERM_FOLDERS) return out;
      // In quotes: one path when it reads as one (whole, or from "." on), else the words of a sentence, as any others.
      const quoted = m[1] ?? m[2];
      if (quoted !== undefined && !(quoted.length <= 260 && (isWholePath(quoted) || /^\.{1,2}[\\/]/.test(quoted)))) {
        for (const f of findFolders([quoted])) if (out.length < TERM_FOLDERS && !out.includes(f)) out.push(f);
        continue;
      }
      let p = (quoted ?? m[0]).replace(/^@/, "").replace(/[:.!]+$/, "");
      if (!/[\\/]/.test(p) || isUrl(p)) continue;
      const whole = isWholePath(p), parts = p.split(/[\\/]/).filter(Boolean);
      if (!whole && !/^\./.test(p) && !/[\\/]$/.test(p) && parts.length < 3) continue;
      // A file's name at its end: the folder it is in.
      if (/\.[A-Za-z0-9]{1,5}$/.test(parts.at(-1) || "") && !/[\\/]$/.test(p)) p = p.replace(/[\\/][^\\/]*$/, "") || (p.startsWith("/") ? "/" : "");
      p = p.length > 1 && !/^[A-Za-z]:[\\/]$/.test(p) ? p.replace(/[\\/]+$/, "") : p;
      if (p && p !== "." && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

// -> the whole paths `path` may mean on a computer whose terminal started in `cwd`, the likeliest first. near: the
// lines around the path, the nearest first.
function imageCandidates(path, cwd, near = []) {
  if (isWholePath(path)) return [path];
  const sep = /^[A-Za-z]:/.test(cwd) || cwd.includes("\\") ? "\\" : "/";
  const join = (base, rel) => `${base.replace(/[\\/]+$/, "")}${sep}${rel.replace(/^(?:\.[\\/])+/, "").replace(/^[\\/]+/, "").replace(/[\\/]/g, sep)}`;
  const folders = findFolders(near), whole = folders.filter(isWholePath), inside = folders.filter(f => !isWholePath(f));
  const out = [];
  const add = p => { if (out.length < TERM_CANDIDATES && !out.includes(p)) out.push(p); };
  if (cwd) add(join(cwd, path));
  for (const f of folders) {
    if (isWholePath(f)) add(join(f, path));
    else if (cwd) add(join(join(cwd, f), path));
  }
  for (const w of whole) for (const f of inside) add(join(join(w, f), path));
  return out;
}

if (typeof module === "object" && module.exports) {
  module.exports = { findImagePaths, findFolders, imageCandidates, isImagePath, isWholePath };
}
