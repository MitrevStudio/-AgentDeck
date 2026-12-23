// Live Mode tools: the files of this computer and of the paired ones, as the "Files" dialog has them (host/files.js,
// file-transfers.js; docs/FILES.md) - a folder listed, a file or folder looked at, a folder made, a thing renamed,
// moved, copied, sent to another computer or offered to a phone, deleted, and the queue of what is being copied:
// its progress, Stop and Clear.
//
// Each computer answers the same requests: this one through deps.served.api("files.<request>", params, peer) as
// the desktop's own side (the peer ""), another one through deps.links.call(node, "files.<request>", params). What
// runs as a row of the window's queue (a copy, a move across drives, a transfer between computers, an offer to a
// phone) goes through deps.app.files - the queue is the window's, so its progress shows there too.
//
// A path is spoken: a whole one ("C:\…", "/…", "~/…") is taken as it is, anything else is inside the named project's
// folder. A name said without its extension or in other letters' case is looked for in its folder.
//
// Nothing is ever written over (host/files.js): a copy whose name is taken gets "name (2)", a rename answers that the
// name is taken. Asked first (risk "confirm"): deleting a file or a folder - the words say whether it goes to the bin
// or for good. Moving, renaming and sending run at once.
//
// The thing a tool acts on is found once (resolve): its whole path on its computer, as that computer has it. For a
// deletion that is what the user is asked about. The tool acts on that very path - the spoken name is never looked for again, so a file that
// appeared meanwhile under a closer name is not the one touched - and only while the thing is still there and still
// what it was (a file, a folder).
const { obj } = require("./index");
const { safeName } = require("../safe");

const COMPUTER = { type: "string", maxLength: 80, description: "The name of a paired computer; omit for this computer" };
const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "The project the path is in (a name or a part of it); needed unless the path is a whole one" };
const PATH = { type: "string", minLength: 1, maxLength: 4096, description: "A file or folder: a path inside the project (src/app.js), or a whole path (C:\\…, /…, ~/…)" };
const SELF = { id: "" };                  // this computer's own side of the files (file-transfers.js LOCAL)
const DELETE_TIMEOUT = { timeout: 120000 }; // as file-transfers.js: a big folder takes its time
const LIVE = new Set(["queued", "running", "waiting", "noAnswer"]);

const iso = ms => (ms ? new Date(ms).toISOString() : null);
const clampInt = (v, min, max, fallback) => (Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
const isWhole = s => /^(?:[a-zA-Z]:[\\/]|[\\/]|~(?:[\\/]|$))/.test(s);
const sepOf = p => (String(p).includes("\\") || /^[a-zA-Z]:/.test(String(p)) ? "\\" : "/");
const trimEnd = p => (/^(?:[a-zA-Z]:[\\/]|\/)$/.test(p) ? p : String(p).replace(/[\\/]+$/, ""));
const join = (dir, name) => { const sep = sepOf(dir); return dir.endsWith(sep) ? dir + name : dir + sep + name; };
const baseOf = p => trimEnd(p).split(/[\\/]/).filter(Boolean).pop() || "";
// The folder a path is in ("" for a drive or "/": it has none).
function parentOf(p) {
  if (/^(?:[a-zA-Z]:[\\/]?|\/)$/.test(p)) return "";
  const tidy = trimEnd(p), at = Math.max(tidy.lastIndexOf("/"), tidy.lastIndexOf("\\"));
  if (at < 0) return "";
  const dir = tidy.slice(0, at);
  return /^[a-zA-Z]:$/.test(dir) ? dir + "\\" : dir || "/";
}
// A name for a new thing, as it was said: one name, not a path.
function nameOf(said) {
  const name = String(said).trim();
  if (!name || /[\\/]/.test(name) || name === "." || name === "..") throw new Error("A name is one name, without a folder in it.");
  return name;
}

module.exports = deps => {
  const { find, app, t } = deps;
  const nodeOf = computer => (computer === undefined ? "" : find.computer(computer));
  const whereOf = node => (node ? find.nodeName(node) : null);
  // As it is said to the user: the path, and the computer when it is another one.
  const label = (node, p) => (node ? `${p} (${find.nodeName(node)})` : p);
  function request(node, method, params) {
    if (node) return deps.links.call(node, `files.${method}`, params, method === "delete" ? DELETE_TIMEOUT : undefined);
    if (!deps.served?.api) throw new Error("The files of this computer are not available.");
    return deps.served.api(`files.${method}`, params, SELF);
  }
  const queue = name => { const fn = app?.files?.[name]; if (!fn) throw new Error("The transfers are not available."); return fn; };
  // What was said as a path of that computer. said undefined: the project's folder, or "" (the drives) without one.
  async function pathOf(said, project, node, { roots = false } = {}) {
    const typed = said === undefined ? "" : String(said).trim();
    if (typed && isWhole(typed)) return typed;
    if (project === undefined) {
      if (!typed && roots) return "";
      throw new Error(typed ? `"${typed}" is not a whole path. Name the project it is in (project), or give a whole path or one from ~.` : "Name a project, or give a whole path.");
    }
    const p = await find.project(project, node);
    if (!typed || typed === ".") return p.path;
    const sep = sepOf(p.path);
    return join(trimEnd(p.path), typed.replace(/^\.[\\/]/, "").replace(/[\\/]+/g, sep));
  }
  // The thing a path names, as that computer has it -> { path, name, dir, link, size, mtime }. One that is not there
  // under that very name is looked for in its folder: the name in another case, or without its extension.
  async function locate(node, full) {
    try { return await request(node, "stat", { path: full }); } catch (e) {
      if (e?.code !== "fileMissing") throw e;
      const dir = parentOf(full), said = baseOf(full).toLowerCase();
      if (!dir || !said) throw e;
      const page = await request(node, "list", { path: dir, filter: said, limit: 200 }).catch(() => null);
      const names = (page?.entries || []).map(x => x.name);
      for (const fits of [n => n.toLowerCase() === said, n => n.toLowerCase().replace(/\.[^.]+$/, "") === said, n => n.toLowerCase().startsWith(said)]) {
        const hits = names.filter(fits);
        if (hits.length === 1) return request(node, "stat", { path: join(page.path || dir, hits[0]) });
        if (hits.length > 1) throw new Error(`Several things in that folder match "${baseOf(full)}": ${hits.slice(0, 8).join(", ")}. Ask the user which one.`);
      }
      throw e;
    }
  }
  const target = async ({ path: said, project, computer }) => { const node = nodeOf(computer); return { node, item: await locate(node, await pathOf(said, project, node)) }; };
  // A thing as a confirmation keeps it: where it is and what it is.
  const recordOf = (node, item) => ({ node, path: item.path, name: item.name || baseOf(item.path), dir: Boolean(item.dir), size: item.size, mtime: item.mtime });
  // That very thing as it is now, by its whole path (no looking for a name that is close). Gone, or a file where a
  // folder was: nothing is done.
  async function still(r) {
    if (!r || typeof r.path !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
    let now;
    try { now = await request(r.node, "stat", { path: r.path }); }
    catch (e) {
      if (e?.code !== "fileMissing") throw e;
      throw new Error(`${safeName(r.path, 160)} is not there any more. Nothing was done.`);
    }
    if (Boolean(now.dir) !== r.dir) throw new Error(`${safeName(r.path, 160)} is not what it was when the user was asked. Nothing was done; ask anew.`);
    return now;
  }
  // The connected phone that was meant: the only one, or the one named.
  function phoneOf(phone) {
    const phones = (deps.links?.nodes?.() || []).filter(n => n.kind === "mobile" && deps.links.online(n.id));
    const q = String(phone ?? "").trim().toLowerCase();
    const hits = q ? phones.filter(n => String(n.name || "").toLowerCase() === q || String(n.name || "").toLowerCase().includes(q) || n.id === phone) : phones;
    if (!hits.length) throw new Error(q ? `No connected phone matches "${safeName(phone, 60)}".` : "No phone is connected now.");
    if (hits.length > 1) throw new Error(`Several phones are connected: ${hits.map(n => safeName(n.name || n.id.slice(0, 8), 60)).join(", ")}. Ask the user which one.`);
    return { id: hits[0].id, name: hits[0].name || hits[0].id.slice(0, 8) };
  }
  // Whether what is deleted on that computer goes to its bin.
  async function hasBin(node) {
    if (!node) {
      if (typeof deps.served?.files?.hasTrash === "boolean") return deps.served.files.hasTrash;
      return (await deps.served.api("host.info", {}, SELF))?.trash === 1;
    }
    const known = app?.remote?.nodes?.().find(n => n.id === node)?.info;
    const info = known && typeof known === "object" ? known : await deps.links.call(node, "host.info", {});
    return info?.trash === 1;
  }
  const percent = r => (r.total > 0 ? Math.min(100, Math.round(r.bytes / r.total * 100)) : r.state === "done" ? 100 : 0);
  const rowOut = r => ({ transfer: r.id, name: r.name, kind: r.kind === "copy" ? (r.move ? "move" : "copy") : r.kind, state: r.state, percent: percent(r),
    files: r.count ? `${r.files}/${r.count}` : undefined, from: r.from?.name || null, to: r.to?.name || null, landedAt: r.path || undefined,
    skipped: r.skipped || undefined, error: r.error || undefined, failedOn: r.failedAt ? (r.failedAt === "from" ? r.from?.name : r.to?.name) || undefined : undefined });
  const kindOf = item => (item.dir ? "folder" : "file");

  return [
    { name: "list_folder", area: "files", risk: "read", returnsUntrusted: true, source: "files",
      description: "What is in a folder of this computer or a paired one: the names, folders first, with sizes and dates. Without path: the project's own folder; without project too: the drives. filter keeps the names that hold a text.",
      parameters: obj({ path: { ...PATH, description: "A folder: a path inside the project, or a whole path; omit for the project's folder" }, project: PROJECT, computer: COMPUTER,
        filter: { type: "string", minLength: 1, maxLength: 200, description: "Only names that hold this text" }, sort: { type: "string", enum: ["name", "mtime", "size"], description: "mtime: by date; default name" },
        newestFirst: { type: "boolean", description: "The order turned round (newest or largest first)" }, limit: { type: "integer", minimum: 1, maximum: 100, description: "At most this many entries (default 30)" } }),
      async run({ path: said, project, computer, filter, sort, newestFirst, limit }) {
        const node = nodeOf(computer), dir = await pathOf(said, project, node, { roots: true });
        const n = clampInt(limit, 1, 100, 30);
        const page = await request(node, "list", { path: dir, limit: n, ...(filter ? { filter } : {}), ...(sort ? { sort } : {}), ...(newestFirst ? { desc: true } : {}) });
        const entries = (page.entries || []).slice(0, n);
        return { folder: page.path || "(the drives)", computer: whereOf(node), total: page.total ?? entries.length, more: Boolean(page.next) || undefined,
          entries: entries.map(e => (e.dir ? { name: e.name, kind: "folder", link: e.link || undefined } : { name: e.name, kind: "file", bytes: e.size, modified: iso(e.mtime), link: e.link || undefined })) };
      } },
    { name: "file_info", area: "files", risk: "read", returnsUntrusted: true, source: "files",
      description: "Whether a file or a folder is there, and what it is: its whole path, its size and when it was last changed.",
      parameters: obj({ path: PATH, project: PROJECT, computer: COMPUTER }, ["path"]),
      async run(args) {
        const { node, item } = await target(args);
        return { path: item.path, computer: whereOf(node), kind: kindOf(item), bytes: item.dir ? undefined : item.size, modified: iso(item.mtime), link: item.link || undefined };
      } },
    { name: "make_folder", area: "files", risk: "act", returnsUntrusted: false,
      description: "Makes one new folder inside a folder that is there. A name that is taken is refused.",
      parameters: obj({ path: { ...PATH, description: "The new folder: a path inside the project, or a whole path" }, project: PROJECT, computer: COMPUTER }, ["path"]),
      async run({ path: said, project, computer }) {
        const node = nodeOf(computer);
        const r = await request(node, "mkdir", { path: await pathOf(said, project, node) });
        return { made: r.path, computer: whereOf(node) };
      } },
    { name: "rename_file", area: "files", risk: "act", returnsUntrusted: false,
      description: "Gives a file or a folder another name in the folder it is in. A name that is taken is refused; nothing is written over.",
      parameters: obj({ path: PATH, name: { type: "string", minLength: 1, maxLength: 255, description: "The new name (a name only, with its extension)" }, project: PROJECT, computer: COMPUTER }, ["path", "name"]),
      async resolve({ name, ...args }) {
        const { node, item } = await target(args);
        const dir = parentOf(item.path);
        if (!dir) throw new Error("A drive cannot be renamed.");
        return { ...recordOf(node, item), to: join(dir, nameOf(name)), newName: nameOf(name) };
      },
      async run(_args, _ctx, r) {
        await still(r);
        const out = await request(r.node, "rename", { from: r.path, to: r.to });
        return { renamed: r.path, path: out.path, computer: whereOf(r.node) };
      } },
    { name: "move_file", area: "files", risk: "act", returnsUntrusted: false,
      description: "Moves a file or a folder (with all in it) into another folder of the same computer. To another drive it is copied and then removed where it was - a row of the transfers. To another computer: send_file (a copy).",
      parameters: obj({ path: PATH, to: { ...PATH, description: "The folder to move it into: a path inside the project, or a whole path" }, project: PROJECT, computer: COMPUTER }, ["path", "to"]),
      async resolve({ to, ...args }) {
        const { node, item } = await target(args), dest = await locate(node, await pathOf(to, args.project, node));
        if (!dest.dir) throw new Error("to must be a folder.");
        return { ...recordOf(node, item), dest: recordOf(node, dest) };
      },
      async run(_args, _ctx, r) {
        const item = await still(r), dest = await still(r.dest), node = r.node;
        const wanted = join(dest.path, baseOf(item.path));
        try {
          const r = await request(node, "rename", { from: item.path, to: wanted });
          return { moved: item.path, path: r.path, computer: whereOf(node) };
        } catch (e) {
          if (e?.code !== "crossDevice") throw e;
          // Another drive: a copy there that removes its source when it is whole (file-transfers.js copy).
          const row = await queue("copy")({ node, from: item.path, to: wanted, move: true });
          return { moving: item.path, computer: whereOf(node), ...rowOut(row), note: "It is another drive, so it is being copied and then removed here; list_transfers tells how far it is." };
        }
      } },
    { name: "copy_file", area: "files", risk: "act", returnsUntrusted: false,
      description: "Copies a file or a folder (with all in it) on the same computer: into another folder, or beside itself (omit to), under a name that is free - \"name (2)\" when the name is taken. It runs as a row of the transfers.",
      parameters: obj({ path: PATH, to: { ...PATH, description: "The folder to copy it into; omit for the folder it is in" }, name: { type: "string", minLength: 1, maxLength: 255, description: "Another name for the copy" }, project: PROJECT, computer: COMPUTER }, ["path"]),
      async run({ to, name, ...args }) {
        const { node, item } = await target(args);
        const dest = to === undefined ? { path: parentOf(item.path), dir: true } : await locate(node, await pathOf(to, args.project, node));
        if (!dest.dir || !dest.path) throw new Error("to must be a folder.");
        const row = await queue("copy")({ node, from: item.path, to: join(dest.path, name === undefined ? baseOf(item.path) : nameOf(name)), move: false });
        return { copying: item.path, computer: whereOf(node), ...rowOut(row) };
      } },
    { name: "send_file", area: "files", risk: "act", returnsUntrusted: false,
      description: "Copies a file or a folder (with all in it) from one computer to another: from this one to a paired one, or the other way (computer: where it is; toComputer: where it goes, \"this\" for this computer). The source stays; a name that is taken there gets \"name (2)\". It runs as a row of the transfers: list_transfers tells how far it is.",
      parameters: obj({ path: PATH, project: PROJECT, computer: { ...COMPUTER, description: "The computer the file is on; omit for this computer" },
        toComputer: { type: "string", minLength: 1, maxLength: 80, description: "The computer it goes to: a paired computer's name, or \"this\"" },
        toFolder: { ...PATH, description: "The folder there: a whole path or one from ~, or a path inside toProject" }, toProject: { ...PROJECT, description: "A project on the receiving computer: its folder (or toFolder inside it) takes the file" } }, ["path", "toComputer"]),
      async resolve({ toComputer, toFolder, toProject, ...args }) {
        const { node, item } = await target(args), dest = find.computer(toComputer);
        if (dest === node) throw new Error("That is the same computer: copy_file copies there.");
        if (toFolder === undefined && toProject === undefined) throw new Error("Say where it goes there: toFolder (a whole path, or ~ for the home) or toProject.");
        const folder = await locate(dest, await pathOf(toFolder, toProject, dest));
        if (!folder.dir) throw new Error("toFolder must be a folder.");
        queue("send");
        return { ...recordOf(node, item), dest: recordOf(dest, folder) };
      },
      async run(_args, _ctx, r) {
        const item = await still(r), folder = await still(r.dest);
        if (r.dest.node && !deps.links.online(r.dest.node)) throw new Error(`The computer ${find.nodeName(r.dest.node)} is not connected now.`);
        const row = await queue("send")({ from: { node: r.node, path: item.path }, to: { node: r.dest.node, folder: folder.path } });
        return { sending: item.path, into: label(r.dest.node, folder.path), ...rowOut(row) };
      } },
    { name: "send_file_to_phone", area: "files", risk: "act", returnsUntrusted: false,
      description: "Offers a file of this computer to a paired phone that is connected now: the phone asks its user and saves it. A row of the transfers follows the phone's answer.",
      parameters: obj({ path: PATH, project: PROJECT, phone: { type: "string", minLength: 1, maxLength: 80, description: "The phone's name; omit when one phone is connected" } }, ["path"]),
      async resolve({ phone, ...args }) {
        const { item } = await target({ ...args, computer: undefined });
        if (item.dir) throw new Error("Only a file can be offered to a phone, not a folder.");
        queue("offer");
        return { ...recordOf("", item), phone: phoneOf(phone) };
      },
      async run(_args, _ctx, r) {
        const item = await still(r);
        if (!deps.links.online(r.phone.id)) throw new Error(`The phone ${safeName(r.phone.name, 60)} is not connected any more.`);
        const row = await queue("offer")(r.phone.id, item.path);
        return { offered: item.path, phone: r.phone.name || null, ...rowOut(row) };
      } },
    { name: "delete_file", area: "files", risk: "confirm", returnsUntrusted: false,
      description: "Deletes a file or a folder with all in it: into the system's bin where that computer has one, else for good (the confirmation says which). A drive, the home folder and the folders that hold it are refused.",
      parameters: obj({ path: PATH, project: PROJECT, computer: COMPUTER }, ["path"]),
      async resolve(args) {
        const { node, item } = await target(args);
        return { ...recordOf(node, item), bin: await hasBin(node) };
      },
      confirmText(_args, _deps, r) {
        const key = r.dir ? (r.bin ? "liveMode.confirm.deleteFolder" : "liveMode.confirm.deleteFolderForGood") : (r.bin ? "liveMode.confirm.deletePath" : "liveMode.confirm.deletePathForGood");
        return t(key, { path: label(r.node, r.path), name: r.name });
      },
      async run(_args, _ctx, r) {
        const item = await still(r);
        const out = await request(r.node, "delete", { path: item.path });
        return { deleted: item.path, computer: whereOf(r.node), toBin: Boolean(out?.trashed) };
      } },
    { name: "list_transfers", area: "files", risk: "read", returnsUntrusted: "names", source: "files",
      description: "The copies, moves, transfers between computers and offers to phones: what each is, its state (queued, running, waiting, done, failed, stopped, declined, expired) and how far it is in percent. Those under way first.",
      parameters: obj({ running: { type: "boolean", description: "Only those not ended yet" }, limit: { type: "integer", minimum: 1, maximum: 50, description: "At most this many (default 10)" } }),
      async run({ running, limit }) {
        const rows = (await queue("transfers")() || []).filter(r => !running || LIVE.has(r.state));
        const sorted = [...rows.filter(r => LIVE.has(r.state)), ...rows.filter(r => !LIVE.has(r.state)).reverse()];
        return { total: rows.length, underWay: rows.filter(r => LIVE.has(r.state)).length, transfers: sorted.slice(0, clampInt(limit, 1, 50, 10)).map(rowOut) };
      } },
    { name: "stop_transfer", area: "files", risk: "act", returnsUntrusted: false,
      description: "Stops a copy, a move, a transfer or an offer that has not ended: what already arrived whole stays, the unfinished file is removed. transfer: its id from list_transfers, or the name of what is being copied; omit when only one is under way.",
      parameters: obj({ transfer: { type: "string", minLength: 1, maxLength: 300 } }),
      async run({ transfer }) {
        const live = (await queue("transfers")() || []).filter(r => LIVE.has(r.state));
        const q = String(transfer ?? "").trim(), low = q.toLowerCase();
        let hits = live;
        if (q) hits = [r => r.id === q, r => q.length >= 6 && r.id.startsWith(q), r => String(r.name).toLowerCase() === low, r => String(r.name).toLowerCase().includes(low)]
          .map(fits => live.filter(fits)).find(x => x.length) || [];
        if (!hits.length) throw new Error(q ? `No transfer under way matches "${transfer}".` : "No transfer is under way.");
        if (hits.length > 1) throw new Error(`Several transfers are under way: ${hits.slice(0, 8).map(r => `${r.name} [${r.id.slice(0, 8)}]`).join("; ")}. Ask the user which one.`);
        await queue("stop")(hits[0].id);
        return { stopping: hits[0].name, transfer: hits[0].id };
      } },
    { name: "clear_transfers", area: "files", risk: "act", returnsUntrusted: false,
      description: "Takes the ended rows (done, failed, stopped) off the list of transfers. Nothing on a disk changes.",
      parameters: obj({}),
      async run() {
        const left = await queue("clear")();
        return { cleared: true, left: Array.isArray(left) ? left.length : 0 };
      } }
  ];
};
