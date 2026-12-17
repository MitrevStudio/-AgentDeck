// The files of a computer for a paired one (src/host/files.js, docs/FILES.md): what must never happen is a file
// written over, a file put together from two versions, an unfinished file under its real name, a copy that never
// ends, and a drive or the home deleted. First the module by itself in a temporary folder (with a home that is a
// temporary folder too - nothing here can reach the real one), then the desktop's queue (src/file-transfers.js)
// against scripted computers, then the same through a real phone, relay and host, and a file of the host offered to a
// phone (src/host/file-offers.js) and answered by it.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { createFiles, writeAll, CHUNK, PAGE, PART, LISTS_KEPT, WRITES_AHEAD } = require("../src/host/files");
const { createFileOffers } = require("../src/host/file-offers");
const { createFileTransfers, goodName } = require("../src/file-transfers");
const { HostError, MESSAGES } = require("../src/host/errors");
const { withPhone, waitFor, sleep } = require("./phone-test-rig");

const code = c => ({ code: c });
const b64 = b => b.toString("base64");
async function tree(dir) {
  const out = [];
  for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) out.push(d.name + "/", ...(await tree(p)).map(x => d.name + "/" + x));
    else out.push(d.name);
  }
  return out.sort();
}
async function finished(files, peer, job) {
  let j;
  await waitFor(async () => { j = await files.job(peer, { job }); return j.state !== "running"; }, "the copy ends");
  return j;
}

async function alone(root) {
  const home = path.join(root, "home"), work = path.join(root, "work");
  await fsp.mkdir(home); await fsp.mkdir(work);
  const events = [];
  const files = createFiles({ home, notify: (peer, name, data) => events.push({ peer, name, data }) });
  const at = (...p) => path.join(work, ...p);

  // ---------- paths ----------
  for (const bad of [undefined, "", "   ", 5, "a\0b", "x".repeat(5000)]) await assert.rejects(files.stat({ path: bad }), code("invalidData"));
  await assert.rejects(files.stat({ path: "relative/one" }), code("folderNotAbsolute"));
  await assert.rejects(files.stat({ path: at("nothing") }), code("fileMissing"));
  assert.equal((await files.stat({ path: "~" })).path, home);
  assert.equal((await files.stat({ path: at("sub", "..") })).path, work, "a path is tidied, and means what it says");
  const roots = await files.list({ path: "" });
  assert.equal(roots.parent, null);
  assert.ok(roots.entries.length && roots.entries.every(e => e.dir), "the roots are folders");
  assert.ok(roots.entries.some(e => path.parse(work).root.toLowerCase() === e.name.toLowerCase()), "the drive of the test is among them");
  assert.equal((await files.list({ path: path.parse(work).root, limit: 1 })).parent, "", "above a root are the roots");
  console.log("ok: paths - whole only, tidied, the home, the roots");

  // ---------- a long folder, a page at a time ----------
  const many = at("many");
  await fsp.mkdir(many);
  const names = [];
  for (let i = 0; i < 1200; i++) names.push(i % 10 === 0 ? `Dir-${i}` : i % 7 === 0 ? `.hidden-${i}` : `file-${i}.txt`);
  await Promise.all(names.map(n => (n.startsWith("Dir") ? fsp.mkdir(path.join(many, n)) : fsp.writeFile(path.join(many, n), n))));
  const seen = [];
  let pages = 0;
  for (let after; ;) {
    const page = await files.list({ path: many, after });
    assert.ok(page.entries.length <= PAGE);
    seen.push(...page.entries);
    pages++;
    if (!page.next) break;
    after = page.next;
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen.map(e => e.name).sort(), [...names].sort(), "every entry once, the hidden ones too");
  const firstFile = seen.findIndex(e => !e.dir);
  assert.ok(seen.slice(0, firstFile).every(e => e.dir) && seen.slice(firstFile).every(e => !e.dir), "folders first");
  assert.equal(seen.find(e => e.name === "file-1.txt").size, 10);
  await assert.rejects(files.list({ path: at("many", "file-1.txt") }), code("notFolder"));
  // Other orders and a search by name: folders stay first, pages still hold every entry once.
  const sorted = at("sorted");
  await fsp.mkdir(sorted); await fsp.mkdir(path.join(sorted, "zeta")); await fsp.mkdir(path.join(sorted, "Alpha"));
  for (const [name, bytes, day] of [["small-old.txt", 1, 1], ["Big-new.APK", 900, 3], ["middle.md", 50, 2]]) {
    await fsp.writeFile(path.join(sorted, name), Buffer.alloc(bytes));
    await fsp.utimes(path.join(sorted, name), new Date(2026, 0, day), new Date(2026, 0, day));
  }
  const namesOf = async q => (await files.list({ path: sorted, ...q })).entries.map(e => e.name);
  assert.deepEqual(await namesOf({}), ["Alpha", "zeta", "Big-new.APK", "middle.md", "small-old.txt"]);
  assert.deepEqual(await namesOf({ desc: true }), ["zeta", "Alpha", "small-old.txt", "middle.md", "Big-new.APK"]);
  assert.deepEqual((await namesOf({ sort: "mtime", desc: true })).slice(2), ["Big-new.APK", "middle.md", "small-old.txt"], "the newest first");
  assert.deepEqual((await namesOf({ sort: "size" })).slice(2), ["small-old.txt", "middle.md", "Big-new.APK"]);
  assert.deepEqual((await namesOf({ sort: "size", desc: true })).slice(0, 2).sort(), ["Alpha", "zeta"], "folders first in every order");
  assert.deepEqual(await namesOf({ filter: "APK" }), ["Big-new.APK"]);
  assert.deepEqual(await namesOf({ filter: "a", sort: "size", desc: true }), ["zeta", "Alpha", "Big-new.APK", "small-old.txt"]);
  assert.equal((await files.list({ path: sorted, filter: "md" })).total, 1);
  await assert.rejects(files.list({ path: sorted, sort: "colour" }), code("invalidData"));
  const bySize = [];
  for (let after; ;) {
    const page = await files.list({ path: many, sort: "size", desc: true, after, limit: 400 });
    bySize.push(...page.entries.map(e => e.name));
    if (!page.next) break;
    after = page.next;
  }
  assert.deepEqual([...bySize].sort(), [...names].sort(), "another order in pages: every entry once");
  assert.equal((await files.list({ path: many, filter: "file-11" })).entries.length, names.filter(n => n.includes("file-11")).length);
  await assert.rejects(files.list({ path: many, limit: PAGE + 1 }), code("invalidData"));
  console.log("ok: 1200 entries in three pages, none twice, none left out");

  // ---------- reading a piece at a time ----------
  const big = crypto.randomBytes(5 * 1024 * 1024 + 123);
  await fsp.writeFile(at("big.bin"), big);
  const got = [];
  let first;
  for (let pos = 0; ;) {
    const r = await files.read({ path: at("big.bin"), pos, len: CHUNK, size: first?.size, mtime: first?.mtime });
    first ||= r;
    const piece = Buffer.from(r.data, "base64");
    got.push(piece);
    pos += piece.length;
    if (r.eof) break;
    assert.equal(piece.length, CHUNK);
  }
  assert.ok(Buffer.concat(got).equals(big), "the pieces are the file");
  await assert.rejects(files.read({ path: at("big.bin"), pos: 0, len: CHUNK + 1 }), code("invalidData"));
  await assert.rejects(files.read({ path: many, pos: 0, len: 10 }), code("notFile"));
  assert.deepEqual({ ...(await files.read({ path: at("big.bin"), pos: big.length, len: 10 })), size: 0, mtime: 0 }, { data: "", size: 0, mtime: 0, eof: true });
  // Asked for raw, the piece is bytes and not text (a link carries those as they are).
  const rawPiece = await files.read({ path: at("big.bin"), pos: 3, len: 10, raw: true });
  assert.ok(Buffer.isBuffer(rawPiece.bytes) && rawPiece.bytes.equals(big.subarray(3, 13)) && rawPiece.data === undefined, "a raw piece is the bytes");
  await fsp.appendFile(at("big.bin"), "more");
  await assert.rejects(files.read({ path: at("big.bin"), pos: CHUNK, len: CHUNK, size: first.size, mtime: first.mtime }), code("changed"));
  console.log("ok: 5 MB read in pieces is the same bytes; a file that changed meanwhile is refused");

  // ---------- new folders and names ----------
  assert.equal((await files.mkdir({ path: at("new") })).path, at("new"));
  await assert.rejects(files.mkdir({ path: at("new") }), code("exists"));
  assert.equal((await files.mkdir({ path: at("new"), keep: true })).path, at("new (2)"));
  assert.equal((await files.mkdir({ path: at("new"), keep: true })).path, at("new (3)"));
  await assert.rejects(files.mkdir({ path: at("no", "such", "parent") }), code("folderMissing"));
  await fsp.writeFile(at("a.txt"), "A"); await fsp.writeFile(at("b.txt"), "B");
  await assert.rejects(files.rename({ from: at("a.txt"), to: at("b.txt") }), code("exists"));
  assert.equal(await fsp.readFile(at("b.txt"), "utf8"), "B", "nothing was written over");
  await files.rename({ from: at("a.txt"), to: at("new", "moved.txt") });
  assert.equal(await fsp.readFile(at("new", "moved.txt"), "utf8"), "A");
  await assert.rejects(files.rename({ from: at("new"), to: at("new", "inside") }), code("intoItself"));
  await assert.rejects(files.rename({ from: path.parse(work).root, to: at("drive") }), code("rootRefused"));
  console.log("ok: a new folder, a rename, a move - a taken name is refused or numbered, never written over");

  // ---------- copying a tree ----------
  const src = at("src");
  await fsp.mkdir(path.join(src, "deep", "er"), { recursive: true });
  await fsp.writeFile(path.join(src, "one.txt"), "1");
  await fsp.writeFile(path.join(src, "deep", "two.bin"), crypto.randomBytes(3 * 1024 * 1024));
  await fsp.writeFile(path.join(src, "deep", "er", ".three"), "3");
  let links = false;
  try {
    await fsp.symlink(src, path.join(src, "deep", "up"), "junction");          // a link to a folder it is inside
    await fsp.symlink(path.parse(src).root, path.join(src, "drive"), "junction"); // a link to the whole drive
    links = true;
  } catch { console.log("   (no links can be made here: the link checks are left out)"); }
  const before = (await tree(src)).filter(x => !x.startsWith("deep/up") && !x.startsWith("drive"));
  const c1 = await files.copy("A", { from: src, to: at("copy") });
  assert.equal(c1.to, at("copy"));
  const d1 = await finished(files, "A", c1.job);
  assert.equal(d1.state, "done", d1.error);
  assert.deepEqual(await tree(at("copy")), before, "the same tree, without what the links would have brought");
  assert.equal(d1.files, 3); assert.equal(d1.bytes, d1.total);
  if (links) assert.equal(d1.skipped, 2, "the link to its own parent and the link to the drive were not gone into");
  assert.ok(Buffer.compare(await fsp.readFile(at("copy", "deep", "two.bin")), await fsp.readFile(path.join(src, "deep", "two.bin"))) === 0);
  assert.deepEqual(events.map(e => [e.peer, e.name, e.data.state]), [["A", "files.job", "done"]], "its end is told to the one that began it");
  const c2 = await files.copy("A", { from: src, to: at("copy") });
  assert.equal(c2.to, at("copy (2)"), "a taken name is numbered");
  assert.equal((await finished(files, "A", c2.job)).state, "done");
  const c3 = await files.copy("A", { from: path.join(src, "one.txt"), to: at("copy", "one.txt") });
  assert.equal(c3.to, at("copy", "one (2).txt"), "a file keeps its extension");
  await finished(files, "A", c3.job);
  await assert.rejects(files.copy("A", { from: src, to: path.join(src, "deep", "again") }), code("intoItself"));
  const beside = await files.copy("A", { from: at("copy"), to: at("copy") });
  assert.equal(beside.to, at("copy (3)"), "a folder copied where it is gets a numbered name, as a file does");
  assert.equal((await finished(files, "A", beside.job)).state, "done");
  await files.remove({ path: at("copy (3)") });
  await assert.rejects(files.copy("A", { from: path.parse(src).root, to: at("drive-copy") }), code("rootRefused"));
  await assert.rejects(files.job("B", { job: c1.job }), code("jobMissing"), "a job is its peer's");
  assert.ok(!(await tree(work)).some(x => x.endsWith(PART)), "no unfinished file is left");
  console.log("ok: a tree copied whole, numbered beside a taken name, never into itself, a link never followed round");

  // ---------- a move across "volumes" is a copy and then the source goes ----------
  const m = await files.copy("A", { from: at("copy (2)"), to: at("moved"), move: true });
  assert.equal((await finished(files, "A", m.job)).state, "done");
  assert.deepEqual(await tree(at("moved")), before);
  assert.equal(fs.existsSync(at("copy (2)")), false);

  // ---------- a copy stopped ----------
  const heavy = at("heavy");
  await fsp.mkdir(heavy);
  for (let i = 0; i < 40; i++) await fsp.writeFile(path.join(heavy, `f${i}.bin`), Buffer.alloc(2 * 1024 * 1024, i));
  const c4 = await files.copy("A", { from: heavy, to: at("heavy-copy") });
  const c5 = await files.copy("A", { from: heavy, to: at("heavy-copy-b") });
  await assert.rejects(files.copy("A", { from: heavy, to: at("heavy-copy-c") }), code("tooManyJobs"));
  const stoppedJob = await files.cancel("A", { job: c4.job });
  assert.equal(stoppedJob.state, "cancelled");
  assert.equal(fs.existsSync(at("heavy-copy")), false, "a stopped copy leaves nothing where it was going");
  assert.equal((await tree(heavy)).length, 40, "and its source as it was");
  await files.cancel("A", { job: c5.job });
  console.log("ok: a stopped copy leaves nothing behind and does not touch its source; two at a time for a peer");

  // ---------- an upload ----------
  const body = crypto.randomBytes(CHUNK * 2 + 77);
  const up = await files.begin("A", { path: at("b.txt"), size: body.length });
  assert.equal(up.path, at("b (2).txt"), "a taken name is numbered");
  assert.equal(fs.existsSync(at("b (2).txt")), false, "it has no name until it is whole");
  await assert.rejects(files.write("A", { upload: up.upload, pos: 5, data: b64(body.subarray(0, 10)) }), code("invalidData"));
  await assert.rejects(files.write("B", { upload: up.upload, pos: 0, data: b64(body.subarray(0, 10)) }), code("jobMissing"));
  for (let pos = 0; pos < body.length; pos += CHUNK) await files.write("A", { upload: up.upload, pos, data: b64(body.subarray(pos, pos + CHUNK)) });
  assert.equal((await files.commit("A", { upload: up.upload })).path, at("b (2).txt"));
  assert.ok((await fsp.readFile(at("b (2).txt"))).equals(body));
  assert.equal(await fsp.readFile(at("b.txt"), "utf8"), "B");
  // Pieces sent without waiting for each answer: written in the file's order, each only right behind the one before.
  const several = crypto.randomBytes(CHUNK * 3 + 9);
  const fast = await files.begin("A", { path: at("fast.bin"), size: several.length });
  const nextPiece = pos => files.write("A", { upload: fast.upload, pos, data: b64(several.subarray(pos, pos + CHUNK)) });
  const flying = [0, CHUNK, 2 * CHUNK].map(nextPiece);
  await assert.rejects(files.commit("A", { upload: fast.upload }), code("invalidData"), "no name while pieces still wait");
  await assert.rejects(nextPiece(CHUNK), code("invalidData"), "a piece that is not the next one behind those that wait");
  assert.deepEqual((await Promise.all(flying)).map(x => x.written), [CHUNK, 2 * CHUNK, 3 * CHUNK], "each answers where the file is once it is written");
  await nextPiece(3 * CHUNK);
  assert.equal((await files.commit("A", { upload: fast.upload })).path, at("fast.bin"));
  assert.ok((await fsp.readFile(at("fast.bin"))).equals(several), "the same bytes, in order");
  // No more than WRITES_AHEAD of them at once: the one too atOnce is refused and takes no place.
  const tiny = crypto.randomBytes(WRITES_AHEAD + 1);
  const lim = await files.begin("A", { path: at("lim.bin"), size: tiny.length });
  const bit = pos => files.write("A", { upload: lim.upload, pos, data: b64(tiny.subarray(pos, pos + 1)) });
  const atOnce = Array.from({ length: WRITES_AHEAD + 1 }, (_, i) => bit(i).then(() => "taken", e => e.code));
  assert.deepEqual(await Promise.all(atOnce), [...Array(WRITES_AHEAD).fill("taken"), "invalidData"], "the piece past the limit is refused");
  await bit(WRITES_AHEAD);
  await files.commit("A", { upload: lim.upload });
  assert.ok((await fsp.readFile(at("lim.bin"))).equals(tiny));
  console.log("ok: pieces of an upload sent together are written in order, only so atOnce at once, and it is named only after the last");
  const short = await files.begin("A", { path: at("short.bin"), size: 100 });
  await files.write("A", { upload: short.upload, pos: 0, data: b64(Buffer.alloc(40)) });
  await assert.rejects(files.commit("A", { upload: short.upload }), code("invalidData"), "a file that is not whole is not named");
  await assert.rejects(files.write("A", { upload: short.upload, pos: 40, data: b64(Buffer.alloc(61)) }), code("invalidData"), "nor one longer than was said");
  // A piece that came as bytes: the same limits, and the same file.
  await assert.rejects(files.write("A", { upload: short.upload, pos: 40, bytes: new Uint8Array(CHUNK + 1) }), code("tooBig"), "a piece of bytes is no bigger than one of text");
  await assert.rejects(files.write("A", { upload: short.upload, pos: 40, bytes: new Uint8Array(61) }), code("invalidData"));
  await assert.rejects(files.write("A", { upload: short.upload, pos: 40, bytes: "AAAA" }), code("tooBig"), "what is not bytes is not taken for them");
  const asBytes = await files.begin("B", { path: at("bytes.bin"), size: 7 });
  await files.write("B", { upload: asBytes.upload, pos: 0, bytes: new Uint8Array([1, 2, 3, 4]) });
  await files.write("B", { upload: asBytes.upload, pos: 4, data: b64(Buffer.from([5, 6, 7])) });
  await files.commit("B", { upload: asBytes.upload });
  assert.ok((await fsp.readFile(at("bytes.bin"))).equals(Buffer.from([1, 2, 3, 4, 5, 6, 7])), "pieces as bytes and as text make one file");
  const other = await files.begin("A", { path: at("other.bin"), size: 5 });
  await assert.rejects(files.begin("A", { path: at("third.bin"), size: 5 }), code("tooManyJobs"));
  await files.drop("A");                                            // the link dropped
  await assert.rejects(files.write("A", { upload: other.upload, pos: 0, data: b64(Buffer.alloc(5)) }), code("jobMissing"));
  assert.ok(!(await tree(work)).some(x => x.endsWith(PART) || x === "short.bin" || x === "other.bin"), "a dropped link leaves no unfinished file");
  console.log("ok: an upload is named only when whole; a dropped link takes its unfinished files");

  // ---------- deleting ----------
  await assert.rejects(files.remove({ path: path.parse(work).root }), code("rootRefused"));
  await assert.rejects(files.remove({ path: "~" }), code("rootRefused"));
  await assert.rejects(files.remove({ path: home }), code("rootRefused"));
  assert.equal(fs.existsSync(home), true);
  await assert.rejects(files.remove({ path: at("nothing") }), code("fileMissing"));
  assert.deepEqual(await files.remove({ path: at("moved") }), { trashed: false });
  assert.equal(fs.existsSync(at("moved")), false);
  if (links) {
    await files.remove({ path: path.join(src, "deep", "up") });
    assert.equal(fs.existsSync(path.join(src, "one.txt")), true, "a link goes, not what it leads to");
  }
  const binned = [];
  const withBin = createFiles({ home, trash: async f => { binned.push(f); } });
  assert.deepEqual(await withBin.remove({ path: at("b.txt") }), { trashed: true });
  assert.deepEqual(binned, [at("b.txt")]);
  assert.equal(fs.existsSync(at("b.txt")), true, "with a bin the file is the bin's to take");
  const noBin = createFiles({ home, trash: async () => { throw new Error("no bin on this drive"); } });
  await assert.rejects(noBin.remove({ path: at("b.txt") }), code("fileFailed"));
  assert.equal(fs.existsSync(at("b.txt")), true, "a bin that refuses is not a reason to delete for good");
  console.log("ok: a drive and the home are never deleted; the bin where there is one, and never past a bin that refused");
  await files.dispose();
}

// The module by itself again, where two things meet: two going for one name, a move whose source cannot all go (or
// that skipped something), a write that takes less than it was given, a peer's limits under requests sent together,
// and another spelling of a path (a blank at a name's end, a link, the letters' case).
async function hard(root) {
  const home = path.join(root, "users", "me"), work = path.join(root, "work");
  await fsp.mkdir(home, { recursive: true }); await fsp.mkdir(work);
  const at = (...p) => path.join(work, ...p);
  const files = createFiles({ home });
  const done = async (f, job) => finished(f, "A", job);

  // ---------- a move whose source cannot be removed ----------
  const src = at("src");
  await fsp.mkdir(path.join(src, "busy"), { recursive: true });
  for (const n of ["a.txt", "busy/x.txt", "z.txt"]) await fsp.writeFile(path.join(src, n), n);
  // The first file goes, then the removal fails - as with a folder some program still works in.
  const stubborn = createFiles({ home, rm: async p => { await fsp.rm(path.join(p, "a.txt")); throw Object.assign(new Error("busy"), { code: "EBUSY" }); } });
  const m = await stubborn.copy("A", { from: src, to: at("moved"), move: true });
  const mEnd = await finished(stubborn, "A", m.job);
  assert.deepEqual([mEnd.state, mEnd.error], ["failed", "sourceLeft"]);
  assert.deepEqual(await tree(at("moved")), ["a.txt", "busy/", "busy/x.txt", "z.txt"], "the copy stays whole: part of the source is already gone");
  assert.equal(await fsp.readFile(at("moved", "a.txt"), "utf8"), "a.txt");
  await fsp.rm(at("moved"), { recursive: true }); await fsp.rm(src, { recursive: true });

  // What a copy skips is not copied, so a move must not take the source with it.
  let links = true;
  await fsp.mkdir(at("holed"));
  await fsp.writeFile(at("holed", "kept.txt"), "kept");
  try { await fsp.symlink(at("nowhere"), at("holed", "dangling"), "junction"); } catch { links = false; }
  if (links) {
    const h = await files.copy("A", { from: at("holed"), to: at("holed-moved"), move: true });
    const hEnd = await done(files, h.job);
    assert.deepEqual([hEnd.state, hEnd.error, hEnd.skipped], ["failed", "sourceLeft", 1]);
    assert.equal(fs.existsSync(at("holed", "dangling")) || fs.lstatSync(at("holed", "dangling")).isSymbolicLink(), true, "the source is whole");
    assert.equal(await fsp.readFile(at("holed", "kept.txt"), "utf8"), "kept");
    assert.equal(await fsp.readFile(at("holed-moved", "kept.txt"), "utf8"), "kept", "and what was copied stays too");
  }
  console.log("ok: a move that cannot remove all of its source keeps the copy; one that skipped something keeps the source");

  // ---------- two for one name ----------
  await fsp.mkdir(at("a")); await fsp.mkdir(at("b")); await fsp.mkdir(at("dst"));
  await fsp.writeFile(at("a", "report.txt"), "AAAA from a"); await fsp.writeFile(at("b", "report.txt"), "BBBB from b");
  const [ja, jb] = await Promise.all([
    files.copy("A", { from: at("a", "report.txt"), to: at("dst", "report.txt"), move: true }),
    files.copy("A", { from: at("b", "report.txt"), to: at("dst", "report.txt"), move: true })
  ]);
  assert.notEqual(ja.to, jb.to, "each got a name of its own at once");
  assert.equal((await done(files, ja.job)).state, "done"); assert.equal((await done(files, jb.job)).state, "done");
  assert.deepEqual((await Promise.all((await tree(at("dst"))).map(n => fsp.readFile(at("dst", n), "utf8")))).sort(), ["AAAA from a", "BBBB from b"], "both files are there");
  // A big copy is under way; someone makes a folder of its name, and a small one is moved to it.
  await fsp.mkdir(at("big"));
  for (let i = 0; i < 30; i++) await fsp.writeFile(at("big", `f${i}.bin`), Buffer.alloc(1024 * 1024, i));
  await fsp.mkdir(at("small", "big"), { recursive: true }); await fsp.writeFile(at("small", "big", "precious.txt"), "precious");
  const big = await files.copy("A", { from: at("big"), to: at("dst", "big") });
  await assert.rejects(files.mkdir({ path: at("dst", "big") }), code("exists"), "the name is the copy's from the start");
  const small = await files.copy("A", { from: at("small", "big"), to: at("dst", "big"), move: true });
  assert.equal(small.to, at("dst", "big (2)"));
  assert.equal((await done(files, small.job)).state, "done");
  await files.cancel("A", { job: big.job });
  assert.equal(await fsp.readFile(at("dst", "big (2)", "precious.txt"), "utf8"), "precious", "a stopped copy removes only what it made");
  // A name taken while an upload was coming is not written over when it is whole.
  const up = await files.begin("A", { path: at("dst", "up.txt"), size: 3 });
  await files.write("A", { upload: up.upload, pos: 0, data: Buffer.from("new").toString("base64") });
  await fsp.writeFile(at("dst", "up.txt"), "theirs");
  assert.equal((await files.commit("A", { upload: up.upload })).path, at("dst", "up (2).txt"));
  assert.equal(await fsp.readFile(at("dst", "up.txt"), "utf8"), "theirs");
  console.log("ok: two for one name both keep theirs; a stopped copy removes only its own; a late name is not written over");

  // ---------- a write that takes less than it was given; what a copy keeps of its file ----------
  const taken = Buffer.alloc(5000);
  const stingy = { calls: 0, async write(buf, off, len, pos) { this.calls++; const n = Math.min(len, 1024); buf.copy(taken, pos, off, off + n); return { bytesWritten: n }; } };
  const body = crypto.randomBytes(4000);
  await writeAll(stingy, body, 500);
  assert.ok(taken.subarray(500, 4500).equals(body) && stingy.calls === 4, "what a short write left is written again");
  await assert.rejects(writeAll({ write: async () => ({ bytesWritten: 0 }) }, body, 0), { code: "ENOSPC" }, "a write that takes nothing is a full disk, not a file made whole");
  await fsp.writeFile(at("tool.sh"), "#!/bin/sh\n"); await fsp.writeFile(at("secret.key"), "k");
  await fsp.chmod(at("tool.sh"), 0o755); await fsp.chmod(at("secret.key"), 0o600);
  const then = new Date(2025, 4, 6, 7, 8, 9);
  await fsp.utimes(at("tool.sh"), then, then);
  for (const n of ["tool.sh", "secret.key"]) await done(files, (await files.copy("A", { from: at(n), to: at("dst", n) })).job);
  assert.equal(Math.round((await fsp.stat(at("dst", "tool.sh"))).mtimeMs), then.getTime(), "a copy has its file's time");
  if (process.platform !== "win32") {
    assert.equal((await fsp.stat(at("dst", "tool.sh"))).mode & 0o777, 0o755, "a program copied is still one");
    assert.equal((await fsp.stat(at("dst", "secret.key"))).mode & 0o777, 0o600, "a private file copied is still private");
  }
  console.log("ok: a short write is finished or fails; a copy keeps its file's permissions and time");

  // ---------- limits, with requests sent together ----------
  const begun = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => files.begin("L", { path: at("dst", `u${i}.bin`), size: 1 })));
  assert.equal(begun.filter(x => x.status === "fulfilled").length, 2, "two uploads for a peer, however they are asked for");
  assert.ok(begun.filter(x => x.status === "rejected").every(x => x.reason.code === "tooManyJobs"));
  await files.drop("L");
  const copies = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => files.copy("L", { from: at("big"), to: at("dst", `c${i}`) })));
  assert.equal(copies.filter(x => x.status === "fulfilled").length, 2, "and two copies");
  for (const c of copies) if (c.status === "fulfilled") await files.cancel("L", { job: c.value.job });
  const again = await files.begin("L", { path: at("dst", "after.bin"), size: 1 });
  await files.abort("L", { upload: again.upload });
  console.log("ok: a peer's two uploads and two copies hold for requests sent together, and come free again");

  // ---------- other spellings of a path ----------
  await fsp.writeFile(at("foo"), "plain");
  let blank = true;
  try { await fsp.writeFile(at("foo "), "with a blank"); blank = (await fsp.readdir(work)).includes("foo "); } catch { blank = false; }
  if (blank) {
    assert.equal(Buffer.from((await files.read({ path: at("foo "), pos: 0, len: 100 })).data, "base64").toString(), "with a blank");
    await files.remove({ path: at("foo ") });
    assert.equal(await fsp.readFile(at("foo"), "utf8"), "plain", "a name that ends in a blank is not the name without it");
  } else console.log("   (no name can end in a blank here: that check is left out)");
  if (process.platform === "win32") {
    await assert.rejects(files.remove({ path: "\\\\?\\" + home }), code("invalidData"));
    await assert.rejects(files.stat({ path: "\\\\.\\" + work }), code("invalidData"));
  }
  await assert.rejects(files.remove({ path: path.dirname(home) }), code("rootRefused"), "what holds the home is not deleted either");
  assert.equal(fs.existsSync(home), true);
  if (links) {
    await fsp.symlink(home, at("home-link"), "junction");
    await files.remove({ path: at("home-link") });
    assert.equal(fs.existsSync(home), true, "a link to the home goes; the home stays");
    await fsp.mkdir(at("p")); await fsp.writeFile(at("p", "f.txt"), "f");
    await fsp.symlink(at("p"), at("p-link"), "junction");
    await assert.rejects(files.copy("A", { from: at("p-link"), to: at("p", "sub") }), code("intoItself"), "a folder under another spelling is still itself");
  }
  // Letters' case: the same file may be renamed; another file with that name may not be written over.
  await fsp.writeFile(at("notes.txt"), "lower");
  let twoCases = true;
  try { await fsp.writeFile(at("Notes.txt"), "upper", { flag: "wx" }); } catch { twoCases = false; }
  if (twoCases) {
    await assert.rejects(files.rename({ from: at("notes.txt"), to: at("Notes.txt") }), code("exists"));
    assert.equal(await fsp.readFile(at("Notes.txt"), "utf8"), "upper");
  } else {
    await files.rename({ from: at("notes.txt"), to: at("Notes.txt") });
    assert.ok((await fsp.readdir(work)).includes("Notes.txt"), "only the letters' case changed");
    assert.equal(await fsp.readFile(at("Notes.txt"), "utf8"), "lower");
  }
  await fsp.writeFile(at("r1.txt"), "one"); await fsp.writeFile(at("r2.txt"), "two");
  await assert.rejects(files.rename({ from: at("r1.txt"), to: at("r2.txt") }), code("exists"));
  await files.rename({ from: at("r1.txt"), to: at("r3.txt") });
  assert.deepEqual([fs.existsSync(at("r1.txt")), await fsp.readFile(at("r3.txt"), "utf8"), await fsp.readFile(at("r2.txt"), "utf8")], [false, "one", "two"]);
  assert.ok(!(await tree(work)).some(x => x.endsWith(PART)), "no unfinished file is left");
  console.log("ok: a blank at a name's end, a path round the names' rules, what holds the home, a link's other spelling, letters' case");
  await files.dispose(); await stubborn.dispose();
}

// What must stay where it is, and the paths Windows reads in ways of its own: the home and the folders that hold it
// are not renamed or moved away either; a share is refused under every spelling, typed or led to; a path there begins
// with a drive's letter, has no ":" after it, and no new name is a device's.
async function guarded(root) {
  const home = path.join(root, "users", "me"), work = path.join(root, "work");
  await fsp.mkdir(home, { recursive: true }); await fsp.mkdir(work);
  await fsp.writeFile(path.join(home, "kept.txt"), "kept");
  const at = (...p) => path.join(work, ...p);
  const files = createFiles({ home });
  const win = process.platform === "win32";

  // ---------- the home, and what holds it ----------
  for (const p of [home, "~", path.dirname(home)]) {
    await assert.rejects(files.rename({ from: p, to: at("taken-away") }), code("rootRefused"));
    await assert.rejects(files.copy("A", { from: p, to: at("taken-away"), move: true }), code("rootRefused"));
    await assert.rejects(files.remove({ path: p }), code("rootRefused"));
  }
  await assert.rejects(files.copy("A", { from: path.parse(work).root, to: at("drive"), move: true }), code("rootRefused"));
  assert.deepEqual([fs.existsSync(at("taken-away")), await fsp.readFile(path.join(home, "kept.txt"), "utf8")], [false, "kept"], "the home is where it was");
  const copied = await finished(files, "A", (await files.copy("A", { from: home, to: at("home-copy") })).job);
  assert.equal(copied.state, "done", "a copy takes nothing away: the home may be copied");
  let links = true;
  try { await fsp.symlink(path.dirname(home), at("via"), "junction"); } catch { links = false; }
  if (links) {
    // Another spelling of the home: through a link to the folder above it.
    await assert.rejects(files.rename({ from: at("via", "me"), to: at("taken-away") }), code("rootRefused"));
    await assert.rejects(files.copy("A", { from: at("via", "me"), to: at("taken-away"), move: true }), code("rootRefused"));
    await assert.rejects(files.remove({ path: at("via", "me") }), code("rootRefused"));
    assert.equal(fs.existsSync(at("taken-away")), false);
    // A link to the home is only itself: it is renamed, and moved away, and the home stays.
    await fsp.symlink(home, at("home-link"), "junction");
    await files.rename({ from: at("home-link"), to: at("home-link-2") });
    const moved = await finished(files, "A", (await files.copy("A", { from: at("home-link-2"), to: at("link-moved"), move: true })).job);
    assert.equal(moved.state, "done", moved.error);
    assert.equal(fs.existsSync(at("home-link-2")), false);
    assert.equal(await fsp.readFile(at("link-moved", "kept.txt"), "utf8"), "kept");
    assert.equal(await fsp.readFile(path.join(home, "kept.txt"), "utf8"), "kept", "the link went, the home stays");
  } else console.log("   (no links can be made here: the link checks are left out)");
  console.log("ok: the home and the folders that hold it are neither renamed nor moved away, under any spelling; a link to it is only itself");

  // ---------- shares, drive letters, streams, devices ----------
  if (!win) { console.log("   (not Windows: its shares, drive letters, streams and device names are left out)"); await files.dispose(); return; }
  const asShare = (server, p) => `\\\\${server}\\${p.replace(":", "$")}`;
  await fsp.writeFile(at("plain.txt"), "plain");
  for (const share of [asShare("localhost", home), asShare("127.0.0.1", home), asShare("LOCALHOST", home).replace(/\\/g, "/"), "\\\\192.0.2.7\\share\\folder"]) {
    const asked = [
      () => files.remove({ path: share }), () => files.stat({ path: share }), () => files.list({ path: share }), () => files.read({ path: share, pos: 0, len: 10 }),
      () => files.rename({ from: share, to: at("from-share") }), () => files.rename({ from: at("plain.txt"), to: share + "\\in.txt" }),
      () => files.copy("A", { from: share, to: at("from-share") }), () => files.copy("A", { from: at("plain.txt"), to: share + "\\in.txt" }),
      () => files.copy("A", { from: share, to: at("from-share"), move: true }), () => files.mkdir({ path: share + "\\new" }), () => files.begin("A", { path: share + "\\up.bin", size: 1 })
    ];
    for (const ask of asked) await assert.rejects(ask(), code("networkPath"), share);
  }
  assert.equal(await fsp.readFile(path.join(home, "kept.txt"), "utf8"), "kept", "the home under its network name is not deleted");
  // A folder of this computer that leads to a share (a mapped drive, a link): refused where what it leads to is looked at.
  await fsp.mkdir(at("mapped")); await fsp.writeFile(at("mapped", "f.txt"), "f");
  const leads = createFiles({ home, io: { realpath: async p => (p.toLowerCase().startsWith(at("mapped").toLowerCase()) ? "\\\\192.0.2.7\\share" + p.slice(at("mapped").length) : fsp.realpath(p)) } });
  await assert.rejects(leads.remove({ path: at("mapped") }), code("networkPath"));
  await assert.rejects(leads.rename({ from: at("mapped", "f.txt"), to: at("mapped", "g.txt") }), code("networkPath"));
  await assert.rejects(leads.copy("A", { from: at("mapped"), to: at("mapped-copy") }), code("networkPath"));
  await assert.rejects(leads.copy("A", { from: at("plain.txt"), to: at("mapped", "plain.txt") }), code("networkPath"));
  assert.equal(await fsp.readFile(at("mapped", "f.txt"), "utf8"), "f");
  await leads.dispose();
  console.log("ok: a share is refused under every spelling, typed or led to - this computer's own disk under its network name too");

  const noDrive = work.slice(2);
  for (const p of [noDrive, noDrive.replace(/\\/g, "/"), work.slice(0, 2) + work.slice(3)]) await assert.rejects(files.stat({ path: p }), code("folderNotAbsolute"), p);
  await assert.rejects(files.stat({ path: at("plain.txt:stream") }), code("invalidData"));
  await assert.rejects(files.begin("A", { path: at("plain.txt:stream"), size: 1 }), code("invalidData"));
  for (const name of ["NUL", "nul.txt", "COM1", "con.tar.gz", "LPT9.log", "aux", "Prn .txt"]) {
    await assert.rejects(files.mkdir({ path: at(name) }), code("invalidData"), name);
    await assert.rejects(files.begin("A", { path: at(name), size: 1 }), code("invalidData"), name);
    await assert.rejects(files.rename({ from: at("plain.txt"), to: at(name) }), code("invalidData"), name);
    await assert.rejects(files.copy("A", { from: at("plain.txt"), to: at(name) }), code("invalidData"), name);
  }
  await files.mkdir({ path: at("console") }); await files.mkdir({ path: at("com10") }); await files.mkdir({ path: at("nul-files") });
  assert.deepEqual((await fsp.readdir(work)).filter(n => /^(nul|com1|con|lpt9|aux|prn)\b/i.test(n) && !["console", "com10", "nul-files"].includes(n)), [], "no file of a device's name was made");
  assert.equal(await fsp.readFile(at("plain.txt"), "utf8"), "plain");
  console.log("ok: a path begins with a drive's letter; no stream of another file; no new name of a device's");
  await files.dispose();
}

// What goes wrong around the edges: an unfinished file a crash left, a long folder in another order, a drive that
// does not answer, a volume without links or without numbers for its files, and what an error says.
async function sturdy(root) {
  const home = path.join(root, "home"), work = path.join(root, "work");
  await fsp.mkdir(home, { recursive: true }); await fsp.mkdir(work);
  const at = (...p) => path.join(work, ...p);
  const files = createFiles({ home });
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);

  // ---------- an unfinished file nobody writes any more ----------
  await fsp.writeFile(at("crashed.bin") + PART, "half of an older upload");
  await fsp.utimes(at("crashed.bin") + PART, hourAgo, hourAgo);
  const again = await files.begin("A", { path: at("crashed.bin"), size: 3 });
  assert.equal(again.path, at("crashed.bin"), "what a crash left does not hold the name for ever");
  await files.write("A", { upload: again.upload, pos: 0, data: b64(Buffer.from("new")) });
  await files.commit("A", { upload: again.upload });
  assert.equal(await fsp.readFile(at("crashed.bin"), "utf8"), "new");
  await fsp.writeFile(at("theirs.bin") + PART, "someone is writing this");
  const beside = await files.begin("A", { path: at("theirs.bin"), size: 1 });
  assert.equal(beside.path, at("theirs (2).bin"), "one written to a moment ago is someone's: it keeps its name");
  await files.abort("A", { upload: beside.upload });
  assert.equal(await fsp.readFile(at("theirs.bin") + PART, "utf8"), "someone is writing this");
  // An upload of this process that has been quiet for long is still this process's.
  const quiet = await files.begin("A", { path: at("quiet.bin"), size: 5 });
  await fsp.utimes(quiet.path + PART, hourAgo, hourAgo);
  const second = await files.begin("A", { path: at("quiet.bin"), size: 5 });
  assert.equal(second.path, at("quiet (2).bin"), "an upload under way is not taken over, however old its file looks");
  await files.abort("A", { upload: second.upload }); await files.abort("A", { upload: quiet.upload });
  await fsp.writeFile(at("src.txt"), "source");
  await fsp.writeFile(at("copied.txt") + PART, "half of an older copy");
  await fsp.utimes(at("copied.txt") + PART, hourAgo, hourAgo);
  const c = await files.copy("A", { from: at("src.txt"), to: at("copied.txt") });
  assert.equal(c.to, at("copied.txt"));
  assert.equal((await finished(files, "A", c.job)).state, "done");
  assert.equal(await fsp.readFile(at("copied.txt"), "utf8"), "source");
  // A name let go of is free again, for the same and for the next one.
  const freed = await files.begin("A", { path: at("quiet.bin"), size: 1 });
  assert.equal(freed.path, at("quiet.bin"));
  await files.abort("A", { upload: freed.upload });
  assert.deepEqual((await tree(work)).filter(x => x.endsWith(PART)), ["theirs.bin" + PART]);
  console.log("ok: an unfinished file left by a crash is taken over; a fresh one, and one this process still writes, are not");

  // ---------- another order, a page at a time: one look for all the pages ----------
  const long = at("long");
  await fsp.mkdir(long);
  const names = Array.from({ length: 700 }, (_, i) => `f${String(i).padStart(3, "0")}.bin`);
  await Promise.all(names.map((n, i) => fsp.writeFile(path.join(long, n), Buffer.alloc(i % 40))));
  const q = { path: long, sort: "size", desc: true, limit: 300 };
  const p1 = await files.list(q, "A");
  await fsp.writeFile(path.join(long, "late.bin"), Buffer.alloc(5000));          // the biggest: first in a new look
  const p2 = await files.list({ ...q, after: p1.next }, "A"), p3 = await files.list({ ...q, after: p2.next }, "A");
  assert.deepEqual([p1.total, p2.total, p3.total, p3.next], [700, 700, 700, ""]);
  assert.deepEqual([...p1.entries, ...p2.entries, ...p3.entries].map(e => e.name).sort(), names, "the pages are of one look: every entry once, though the folder changed");
  const anew = await files.list(q, "A");
  assert.deepEqual([anew.total, anew.entries[0].name], [701, "late.bin"], "a first page always looks anew");
  await fsp.writeFile(path.join(long, "later.bin"), Buffer.alloc(6000));
  assert.equal((await files.list({ ...q, after: "#300" }, "B")).total, 702, "one peer's look is not another's");
  assert.equal((await files.list({ ...q, after: "#300" }, "A")).total, 701);
  await assert.rejects(files.list({ ...q, after: "ffoo" }, "A"), code("invalidData"));
  // Few looks are kept: the oldest goes, and its next page looks anew.
  for (let i = 0; i < LISTS_KEPT; i++) {
    await fsp.mkdir(at(`small-${i}`));
    await files.list({ path: at(`small-${i}`), sort: "mtime" }, "A");
  }
  assert.equal((await files.list({ ...q, after: "#300" }, "A")).total, 702, "a look that is no longer kept is made again");
  assert.equal((await files.list(q, "B")).total, 702);
  await fsp.writeFile(path.join(long, "latest.bin"), Buffer.alloc(7000));
  assert.equal((await files.list({ ...q, after: "#300" }, "B")).total, 702);
  await files.drop("B");
  assert.equal((await files.list({ ...q, after: "#300" }, "B")).total, 703, "a peer's looks go with its link");
  console.log("ok: another order is looked at once for all its pages, per peer, and only a few are kept");

  // ---------- a drive that does not answer ----------
  if (process.platform === "win32") {
    let asked = 0, answer;
    const hangs = new Promise(res => { answer = res; });
    const slow = createFiles({ home, rootMs: 150, io: { probe: r => (r === "Q:\\" ? (asked++, hangs) : r === "K:\\" ? Promise.resolve() : Promise.reject(new Error("no such drive"))) } });
    let t = Date.now();
    assert.deepEqual((await slow.list({ path: "" })).entries.map(e => e.name), ["K:\\"], "a drive that does not answer is left out");
    assert.ok(Date.now() - t < 2000, "and is not waited for");
    t = Date.now();
    assert.deepEqual((await slow.list({ path: "" })).entries.map(e => e.name), ["K:\\"]);
    assert.ok(asked === 1 && Date.now() - t < 120, "a look still out is not begun again, nor waited for again");
    answer();
    await waitFor(async () => (await slow.list({ path: "" })).entries.length === 2, "the drive is listed once it answers");
    await slow.dispose();
    console.log("ok: a drive's letter that does not answer in time is left out, and asked once at a time");
  }

  // ---------- a volume without hard links ----------
  const noLinks = createFiles({ home, io: { link: async () => { throw Object.assign(new Error("no links on this volume"), { code: "EPERM" }); } } });
  await fsp.mkdir(at("fat"));
  const up = await noLinks.begin("A", { path: at("fat", "up.txt"), size: 3 });
  await noLinks.write("A", { upload: up.upload, pos: 0, data: b64(Buffer.from("new")) });
  await fsp.writeFile(at("fat", "up.txt"), "theirs");
  assert.equal((await noLinks.commit("A", { upload: up.upload })).path, at("fat", "up (2).txt"));
  assert.deepEqual([await fsp.readFile(at("fat", "up.txt"), "utf8"), await fsp.readFile(at("fat", "up (2).txt"), "utf8")], ["theirs", "new"], "without links too a late name is not written over");
  const fc = await noLinks.copy("A", { from: at("src.txt"), to: at("fat", "up.txt") });
  assert.equal(fc.to, at("fat", "up (3).txt"));
  assert.equal((await finished(noLinks, "A", fc.job)).state, "done");
  assert.equal(await fsp.readFile(at("fat", "up (3).txt"), "utf8"), "source");
  await fsp.writeFile(at("fat", "r1.txt"), "one");
  await assert.rejects(noLinks.rename({ from: at("fat", "r1.txt"), to: at("fat", "up.txt") }), code("exists"));
  await noLinks.rename({ from: at("fat", "r1.txt"), to: at("fat", "r2.txt") });
  assert.deepEqual([fs.existsSync(at("fat", "r1.txt")), await fsp.readFile(at("fat", "r2.txt"), "utf8")], [false, "one"]);
  // A name that appears between the first look and the rename is seen by the look right before it.
  let looks = 0;
  const late = createFiles({ home, io: {
    link: async () => { throw Object.assign(new Error("no links on this volume"), { code: "EPERM" }); },
    lstat: async (p, o) => { if (p === at("fat", "appears.txt") && looks++ === 0) throw Object.assign(new Error("not there yet"), { code: "ENOENT" }); return fsp.lstat(p, o); }
  } });
  await fsp.writeFile(at("fat", "appears.txt"), "appeared");
  await assert.rejects(late.rename({ from: at("fat", "r2.txt"), to: at("fat", "appears.txt") }), code("exists"));
  assert.deepEqual([await fsp.readFile(at("fat", "appears.txt"), "utf8"), await fsp.readFile(at("fat", "r2.txt"), "utf8")], ["appeared", "one"]);
  assert.ok(!(await tree(at("fat"))).some(x => x.endsWith(PART)), "no unfinished file is left");
  console.log("ok: a volume without links - a copy that refuses a taken name; a rename looks again right before it");

  // ---------- a volume that numbers no files: the letters' case by the names ----------
  const blind = createFiles({ home, io: { lstat: async (p, o) => { const st = await fsp.lstat(p, o); st.ino = typeof st.ino === "bigint" ? 0n : 0; return st; } } });
  await fsp.writeFile(at("case.txt"), "lower");
  let twoCases = true;
  try { await fsp.writeFile(at("Case.txt"), "upper", { flag: "wx" }); } catch { twoCases = false; }
  if (twoCases) await assert.rejects(blind.rename({ from: at("case.txt"), to: at("Case.txt") }), code("exists"), "two files are two files");
  else {
    await blind.rename({ from: at("case.txt"), to: at("Case.txt") });
    assert.ok((await fsp.readdir(work)).includes("Case.txt") && await fsp.readFile(at("Case.txt"), "utf8") === "lower", "only the letters' case changed");
  }
  await fsp.writeFile(at("another.txt"), "another");
  await assert.rejects(blind.rename({ from: at("another.txt"), to: at("Case.txt") }), code("exists"));
  if (!twoCases) await assert.rejects(blind.rename({ from: at("another.txt"), to: at("CASE.TXT") }), code("exists"), "another file's name in another case is taken as well");
  assert.equal(await fsp.readFile(at("another.txt"), "utf8"), "another");
  console.log("ok: where the disk numbers no files, a rename that only changes the letters' case is still told from a taken name");

  // ---------- what an error says ----------
  for (const c of ["tooBig", "cancelled", "networkPath", "tooManyFiles", "fileFailed"]) assert.ok(MESSAGES[c] && MESSAGES[c] !== c, `${c} has words`);
  const told = () => Object.assign(new Error(`EINVAL: invalid argument, lstat '${at("private", "plan.txt")}'`), { code: "EINVAL" });
  const odd = createFiles({ home, io: { lstat: async () => { throw told(); } }, trash: async () => { throw told(); } });
  const bare = e => e.code === "fileFailed" && e.message === "EINVAL";
  await assert.rejects(odd.rename({ from: at("another.txt"), to: at("named.txt") }), bare, "the system's name for it, not its text");
  await assert.rejects(odd.remove({ path: at("another.txt") }), bare);
  const wordy = createFiles({ home, trash: async () => { throw new Error(`The bin refused ${at("another.txt")}`); } });
  await assert.rejects(wordy.remove({ path: at("another.txt") }), e => e.code === "fileFailed" && !e.message.includes(work) && !e.message.includes("another"));
  console.log("ok: every code has words; a failure of the file system is said by its name, never with a path of this computer");
  for (const f of [files, noLinks, late, blind, odd, wordy]) await f.dispose();
}

// The desktop's queue (src/file-transfers.js) against computers that are scripted here: a list that never ends, a
// side that refuses, a phone that goes quiet. `far` is a second instance of the files, as another computer's.
async function queued(root) {
  const home = path.join(root, "home"), near = path.join(root, "near"), there = path.join(root, "far");
  for (const d of [home, near, there]) await fsp.mkdir(d, { recursive: true });
  const local = createFiles({ home }), far = createFiles({ home });
  const remote = {
    list: p => far.list(p, "near"), stat: p => far.stat(p), read: p => far.read(p), mkdir: p => far.mkdir(p), begin: p => far.begin("near", p),
    write: p => far.write("near", p), commit: p => far.commit("near", p), abort: p => far.abort("near", p)
  };
  let page = 0;
  const entries = n => Array.from({ length: 10 }, (_, i) => ({ name: `f${n}-${i}.bin`, dir: false, link: false, size: 1, mtime: 1 }));
  const folder = { name: "endless", dir: true, link: false, size: 0, mtime: 1 };
  const nodes = {
    far: remote,
    // The same next page for ever; ever new pages for ever; a page already given, two pages on.
    stuck: { stat: async () => folder, list: async () => ({ path: "/endless", sep: "/", entries: entries(page++), next: "fsame" }) },
    endless: { stat: async () => folder, list: async () => ({ path: "/endless", sep: "/", entries: entries(page), next: `f${page++}` }) },
    circle: { stat: async () => folder, list: async () => ({ path: "/endless", sep: "/", entries: [], next: `f${page++ % 3}` }) },
    full: { ...remote, begin: async () => { throw new HostError("diskFull"); } }
  };
  // As a link (mesh/protocol.js): the bytes a request carries are its params' `bytes` on the other side.
  const links = { call: async (node, method, p, opts) => {
    const fn = nodes[node]?.[method.replace(/^files\./, "")];
    if (!fn) throw new HostError("unknownMethod");
    return fn(opts?.bytes ? { ...p, bytes: opts.bytes } : p);
  } };
  const offers = createFileOffers({ files: local, isPhone: peer => peer === "phone", idleMs: 400 });
  const told = [];
  const transfers = createFileTransfers({ links, local, offers, nameOf: n => n || "this one", onChange: list => told.push(list), maxEntries: 55 });
  const ended = async id => {
    let r;
    await waitFor(() => { r = transfers.list().find(x => x.id === id); return !["queued", "running", "waiting", "noAnswer"].includes(r.state); }, "the row ends");
    return r;
  };
  const sent = async (from, to) => ended(transfers.send({ from, to }).id);

  // ---------- several pieces under way ----------
  const nearBulk = path.join(root, "near-bulk"), thereBulk = path.join(root, "far-bulk");
  for (const d of [nearBulk, thereBulk]) await fsp.mkdir(d);
  // A computer whose requests take a moment, and that counts how many of each are under way at once. says: what its
  // host.info answers (none: a computer from before filesAhead).
  const most = {};
  const counted = (name, says) => {
    const m = most[name] = { read: 0, write: 0 }, now = { read: 0, write: 0 };
    const slow = (kind, fn) => async p => {
      m[kind] = Math.max(m[kind], ++now[kind]);
      try { await sleep(8); return await fn(p); } finally { now[kind]--; }
    };
    return { ...remote, read: slow("read", remote.read), write: slow("write", remote.write), ...(says ? { "host.info": async () => says } : {}) };
  };
  Object.assign(nodes, { quick: counted("quick", { files: 1, filesAhead: WRITES_AHEAD }), greedy: counted("greedy", { files: 1, filesAhead: 500 }), old: counted("old"), relayed: counted("relayed", { files: 1, filesAhead: WRITES_AHEAD }),
    // Half of every piece asked for.
    halved: { ...remote, read: async p => { const r = await far.read(p); return r.bytes ? { ...r, bytes: r.bytes.subarray(0, CHUNK / 2) } : { ...r, data: b64(Buffer.from(r.data, "base64").subarray(0, CHUNK / 2)) }; } } });
  links.nodes = () => [{ id: "relayed", via: ["hub"] }, { id: "quick", via: [] }];
  const bulk = crypto.randomBytes(CHUNK * 20 + 3);
  await fsp.writeFile(path.join(nearBulk, "bulk.bin"), bulk);
  await fsp.writeFile(path.join(thereBulk, "bulk-thereBulk.bin"), bulk);
  // "Several" is a few at least and never more than the limit: how fast the number climbs is the pace's (timers).
  const several = n => n >= 3 && n <= 8;
  for (const [node, reads, writes] of [["quick", several, several], ["greedy", several, several], ["old", several, n => n === 1], ["relayed", several, several]]) {
    const up = await sent({ node: "", path: path.join(nearBulk, "bulk.bin") }, { node, folder: thereBulk });
    assert.deepEqual([up.state, up.bytes, up.files], ["done", bulk.length, 1], `${node}: the upload`);
    assert.ok((await fsp.readFile(up.path)).equals(bulk), `${node}: the same bytes thereBulk, in order`);
    const down = await sent({ node, path: path.join(thereBulk, "bulk-thereBulk.bin") }, { node: "", folder: nearBulk });
    assert.equal(down.state, "done", `${node}: the download`);
    assert.ok((await fsp.readFile(down.path)).equals(bulk), `${node}: the same bytes here, in order`);
    assert.ok(reads(most[node].read) && writes(most[node].write), `${node}: pieces asked for and pieces sent at once: ${most[node].read}, ${most[node].write}`);
  }
  const half = await sent({ node: "halved", path: path.join(thereBulk, "bulk-thereBulk.bin") }, { node: "", folder: nearBulk });
  assert.deepEqual([half.state, half.error, half.failedAt], ["failed", "changed", "from"], "an answer that is not the piece asked for ends the transfer");
  assert.ok(!(await tree(nearBulk)).some(x => x.endsWith(PART)), "and leaves no unfinished file");
  console.log("ok: several pieces of a file under way at once, as many as the target takes; also through a relay; one at a time for an older computer's upload");

  // A computer behind a narrow link: its pieces pass one behind the other, a whole one in over 200 ms. The pieces get
  // smaller, each still the next bytes of the file.
  const sizes = { read: [], write: [] };
  let line = Promise.resolve();
  const through = (kind, bytes, fn) => async p => {
    const n = bytes(p);
    sizes[kind].push(n);
    const turn = line.then(() => sleep(n / CHUNK * 220));
    line = turn.catch(() => {});
    await turn;
    return fn(p);
  };
  nodes.narrow = { ...remote, read: through("read", p => p.len, remote.read), write: through("write", p => p.bytes.length, remote.write), "host.info": async () => ({ files: 1, filesAhead: WRITES_AHEAD }) };
  const thin = crypto.randomBytes(CHUNK * 16 + 5);
  await fsp.writeFile(path.join(nearBulk, "thin.bin"), thin);
  await fsp.writeFile(path.join(thereBulk, "thin-there.bin"), thin);
  const thinUp = await sent({ node: "", path: path.join(nearBulk, "thin.bin") }, { node: "narrow", folder: thereBulk });
  assert.equal(thinUp.state, "done", "narrow: the upload");
  assert.ok((await fsp.readFile(thinUp.path)).equals(thin), "narrow: the same bytes there, whatever the pieces' sizes");
  const thinDown = await sent({ node: "narrow", path: path.join(thereBulk, "thin-there.bin") }, { node: "", folder: nearBulk });
  assert.equal(thinDown.state, "done", "narrow: the download");
  assert.ok((await fsp.readFile(thinDown.path)).equals(thin), "narrow: the same bytes here");
  for (const kind of ["read", "write"]) {
    assert.equal(sizes[kind][0], CHUNK, `narrow: the first ${kind} is a whole piece`);
    assert.ok(Math.min(...sizes[kind].slice(0, -1)) <= CHUNK / 2 && Math.min(...sizes[kind].slice(0, -1)) >= 32 * 1024, `narrow: then smaller ones, never under 32 KB (${Math.min(...sizes[kind].slice(0, -1))})`);
    assert.equal(sizes[kind].reduce((a, b) => a + b, 0), thin.length, `narrow: every byte in one ${kind}, none twice`);
  }
  console.log("ok: on a narrow link the pieces get smaller, and the file is the same");

  // An older computer takes one piece at a time: with nothing sent ahead there is no telling a narrow link from a
  // late answer, and no way back to whole pieces - so its pieces stay whole, however often an answer is late.
  const lone = [];
  let nth = 0;
  nodes.loneLate = { ...remote, write: async p => { lone.push(p.bytes.length); await sleep(++nth % 3 ? 15 : 450); return remote.write(p); } };
  const loneUp = await sent({ node: "", path: path.join(nearBulk, "thin.bin") }, { node: "loneLate", folder: thereBulk });
  assert.equal(loneUp.state, "done", "one at a time: the upload");
  assert.ok((await fsp.readFile(loneUp.path)).equals(thin));
  assert.ok(lone.slice(0, -1).every(n => n === CHUNK), `one at a time: late answers do not make the pieces smaller (${Math.min(...lone.slice(0, -1))})`);
  // A folder whose first file is a small one: its only piece answers sooner than a whole piece can. It says nothing
  // of the link's pace, and the big file after it still goes several pieces at once.
  const mixHere = path.join(nearBulk, "mix"), mixThere = path.join(thereBulk, "mix-there");
  for (const d of [mixHere, mixThere]) { await fsp.mkdir(d); await fsp.writeFile(path.join(d, "a-small.txt"), "x".repeat(2000)); await fsp.writeFile(path.join(d, "b-big.bin"), bulk); }
  const under = { read: 0, write: 0 }, top = { read: 0, write: 0 };
  const sized = (kind, bytes, fn) => async p => {
    top[kind] = Math.max(top[kind], ++under[kind]);
    // Taken in the order it came, answered after the time its size takes.
    try { const r = fn(p); r.catch(() => {}); await sleep(4 + bytes(p) / CHUNK * 70); return await r; } finally { under[kind]--; }
  };
  nodes.mixed = { ...remote, read: sized("read", p => p.len, remote.read), write: sized("write", p => p.bytes.length, remote.write), "host.info": async () => ({ files: 1, filesAhead: WRITES_AHEAD }) };
  const mixUp = await sent({ node: "", path: mixHere }, { node: "mixed", folder: thereBulk });
  assert.deepEqual([mixUp.state, mixUp.files], ["done", 2], `a folder: the upload (${mixUp.error} ${mixUp.message} at ${mixUp.failedAt})`);
  const mixDown = await sent({ node: "mixed", path: mixThere }, { node: "", folder: nearBulk });
  assert.deepEqual([mixDown.state, mixDown.files], ["done", 2], "a folder: the download");
  assert.ok(top.write >= 3 && top.read >= 3, `after a small file the big one still goes several pieces at once (${top.read} read, ${top.write} written)`);
  console.log("ok: one at a time keeps whole pieces; a small file first does not slow the big one after it");

  // ---------- names another computer lists ----------
  for (const name of ["NUL", "nul.txt", "Com1", "con.tar.gz", "lpt9.log", "AUX"]) assert.deepEqual([goodName(name, "\\"), goodName(name, "/")], [false, true], name);
  for (const name of ["console.log", "com10", "nul-files", "report.txt"]) assert.equal(goodName(name, "\\"), true, name);

  // ---------- a list that does not end ----------
  const s1 = await sent({ node: "stuck", path: "/endless" }, { node: "", folder: near });
  assert.deepEqual([s1.state, s1.error, s1.failedAt], ["failed", "invalidData", "from"], "a next page that is the same one ends the transfer");
  const s2 = await sent({ node: "endless", path: "/endless" }, { node: "", folder: near });
  assert.deepEqual([s2.state, s2.error, s2.failedAt], ["failed", "tooManyFiles", "from"], "ever new pages end at the most one transfer holds");
  const s3 = await sent({ node: "circle", path: "/endless" }, { node: "", folder: near });
  assert.deepEqual([s3.state, s3.error, s3.failedAt], ["failed", "invalidData", "from"], "a page given before, and empty pages, end it too");
  assert.deepEqual(await fsp.readdir(near), [], "nothing was made for a folder that could not be listed");
  console.log("ok: a folder whose list repeats, or never ends, fails its transfer instead of going on for ever");

  // ---------- which side failed ----------
  await fsp.writeFile(path.join(near, "note.txt"), "note");
  await fsp.mkdir(path.join(there, "box")); await fsp.writeFile(path.join(there, "box", "in.txt"), "in");
  const ok = await sent({ node: "far", path: path.join(there, "box") }, { node: "", folder: near });
  assert.deepEqual([ok.state, ok.failedAt, await fsp.readFile(path.join(near, "box", "in.txt"), "utf8")], ["done", "", "in"]);
  const gone = await sent({ node: "far", path: path.join(there, "no-such.txt") }, { node: "", folder: near });
  assert.deepEqual([gone.state, gone.error, gone.failedAt], ["failed", "fileMissing", "from"]);
  const noRoom = await sent({ node: "", path: path.join(near, "note.txt") }, { node: "full", folder: there });
  assert.deepEqual([noRoom.state, noRoom.error, noRoom.failedAt], ["failed", "diskFull", "to"]);
  const noFolder = await sent({ node: "", path: path.join(near, "note.txt") }, { node: "far", folder: path.join(there, "no-such-folder") });
  assert.deepEqual([noFolder.state, noFolder.error, noFolder.failedAt], ["failed", "fileMissing", "to"]);
  const noSource = await sent({ node: "", path: path.join(near, "no-such.txt") }, { node: "far", folder: there });
  assert.deepEqual([noSource.state, noSource.failedAt], ["failed", "from"]);
  const copy = await ended(transfers.copy({ node: "", from: path.join(near, "no-such.txt"), to: path.join(near, "copy.txt") }).id);
  assert.deepEqual([copy.state, copy.error, copy.failedAt], ["failed", "fileMissing", "from"]);
  assert.equal(told.at(-1).find(r => r.id === noRoom.id).failedAt, "to", "the window is told the side with the row");
  console.log("ok: a failed row says which side failed - the source's list, stat or read, or the target's folder, begin or write");

  // ---------- a phone that took a file and went quiet; Stop for one it took ----------
  const row = await transfers.offer({ node: "phone", path: path.join(near, "note.txt") });
  const o1 = offers.list().find(o => o.state === "waiting");
  offers.answer("phone", { offer: o1.offer, state: "accepted" });
  for (let i = 0; i < 8; i++) { await sleep(100); offers.reading("phone", o1.path); }
  assert.equal(transfers.list().find(r => r.id === row.id).state, "running", "while the phone reads, the offer is under way");
  offers.reading("another-phone", o1.path); offers.reading("phone", path.join(near, "other.txt"));
  const quiet = await ended(row.id);
  assert.deepEqual([quiet.state, quiet.error, quiet.failedAt], ["failed", "timeout", "to"], "a phone that neither reads nor answers ends the offer");
  assert.throws(() => offers.answer("phone", { offer: o1.offer, state: "done" }), code("jobMissing"));
  const row2 = await transfers.offer({ node: "phone", path: path.join(near, "note.txt") });
  const o2 = offers.list().find(o => o.state === "waiting");
  offers.answer("phone", { offer: o2.offer, state: "accepted" });
  assert.equal(transfers.stop(row2.id), true, "Stop ends an offer the phone has taken");
  assert.deepEqual([(await ended(row2.id)).state, offers.get(o2.offer).state], ["stopped", "withdrawn"]);
  assert.throws(() => offers.answer("phone", { offer: o2.offer, state: "done" }), code("jobMissing"), "its later answer finds nothing");
  assert.equal(transfers.stop(row2.id), false, "an offer that ended is not taken back again");
  console.log("ok: an accepted offer ends when the phone goes quiet, and when the computer stops it");
  await transfers.dispose(); offers.dispose(); await local.dispose(); await far.dispose();
}

// A real phone -> relay -> host: the methods are served, to a peer with control only, and a 1 MB file comes whole.
async function served(root) {
  const work = path.join(root, "served");
  await fsp.mkdir(work);
  const body = crypto.randomBytes(1024 * 1024 + 5);
  await fsp.writeFile(path.join(work, "app.apk"), body);
  await withPhone(async ({ call, phone, host, node }) => {
    const info = await phone.request(host.self().id, "host.info", {});
    assert.equal(info.files, 1); assert.equal(info.trash, 0);
    const listed = await call("files.list", { path: work });
    assert.deepEqual(listed.entries.map(e => [e.name, e.size]), [["app.apk", body.length]]);
    const got = [];
    let first;
    for (let pos = 0; ;) {
      const r = await call("files.read", { path: path.join(work, "app.apk"), pos, len: CHUNK, size: first?.size, mtime: first?.mtime });
      first ||= r;
      got.push(Buffer.from(r.data, "base64"));
      pos += got.at(-1).length;
      if (r.eof) break;
    }
    assert.ok(Buffer.concat(got).equals(body), "through the relay the pieces are the file");
    const up = await call("files.begin", { path: path.join(work, "from-phone.bin"), size: body.length });
    for (let pos = 0; pos < body.length; pos += CHUNK) await call("files.write", { upload: up.upload, pos, data: b64(body.subarray(pos, pos + CHUNK)) });
    await call("files.commit", { upload: up.upload });
    assert.ok((await fsp.readFile(path.join(work, "from-phone.bin"))).equals(body));
    await assert.rejects(call("files.read", { path: path.join(work, "gone"), pos: 0, len: 10 }), code("fileMissing"));
    await call("files.mkdir", { path: path.join(work, "made") });
    await call("files.rename", { from: path.join(work, "made"), to: path.join(work, "named") });
    const job = await call("files.copy", { from: path.join(work, "named"), to: path.join(work, "copied") });
    await waitFor(async () => (await call("files.job", { job: job.job })).state === "done", "the copy ends on the host");
    assert.deepEqual(await call("files.delete", { path: path.join(work, "copied") }), { trashed: false });
    assert.equal(fs.existsSync(path.join(work, "copied")), false);
    // A share is refused with a code of its own, which the phone gets as it is.
    if (process.platform === "win32") await assert.rejects(call("files.list", { path: "\\\\192.0.2.7\\share\\folder" }), code("networkPath"));

    // An upload left unfinished goes with the phone's link.
    const left = await call("files.begin", { path: path.join(work, "left.bin"), size: 10 });
    assert.equal(fs.existsSync(left.path + PART), true);
    phone.stop();
    await waitFor(() => !fs.existsSync(left.path + PART), "the unfinished upload goes with the link");

    // A host that only holds resources is paired, and is not served the files.
    const resource = await node("resource", { kind: "host" });
    await resource.pair("127.0.0.1", host.self().port, host.self().code);
    await waitFor(() => resource.online(host.self().id), "resource host -> desktop");
    await assert.rejects(resource.call(host.self().id, "files.list", { path: work }), code("relayOnly"));
  }, { host: { home: path.join(root, "home") } });
  console.log("ok: real phone -> relay -> host: listed, read whole, uploaded, changed; cleaned up with the link; refused to a resource host");
}

// A file of the host offered to a phone (src/host/file-offers.js, docs/FILES.md 3.6), through the same real phone ->
// relay -> host: the offer reaches the phone it was made to as a "files.offer" event; its answers are taken, in order
// only; another phone's, and one for an offer that is unknown, withdrawn or expired, are refused (jobMissing); an
// offer nobody answers says "noAnswer" yet stays answerable until it expires; an accepted one fails with the link.
async function offered(root) {
  const work = path.join(root, "offered");
  await fsp.mkdir(work);
  const body = crypto.randomBytes(300 * 1024 + 9);
  const file = path.join(work, "report.pdf");
  await fsp.writeFile(file, body);
  const ANSWER_MS = 300, EXPIRE_MS = 1200;
  await withPhone(async ({ phone, host, served, pairPhone, relay }) => {
    const hostId = host.self().id;
    const heard = [], seen = [];
    phone.on("notify", n => { if (n.event === "files.offer") heard.push(n); });
    served.offers.on("change", v => seen.push(`${v.name}:${v.state}${v.noAnswer ? "/noAnswer" : ""}${v.error ? `/${v.error}` : ""}`));
    const other = await pairPhone("Another phone");
    const otherHeard = [];
    other.on("notify", n => { if (n.event === "files.offer") otherHeard.push(n); });
    const answer = (p, offer, state, extra = {}) => p.request(hostId, "files.answer", { offer, state, ...extra }, { timeout: 10000 });
    const phoneId = phone.id;
    // What the served files.read tells the offers: who read, and which file.
    const read = [], reading = served.offers.reading;
    served.offers.reading = (peer, file) => { read.push([peer, file]); return reading(peer, file); };

    // ---------- the offer reaches the phone it was made to ----------
    const o = await served.offers.make(phoneId, { path: file });
    assert.equal(o.state, "waiting");
    await waitFor(() => heard.length === 1, "the offer reaches the phone");
    assert.equal(heard[0].node, hostId, "from the host");
    assert.deepEqual({ ...heard[0].payload, mtime: 0 }, { offer: o.offer, path: file, name: "report.pdf", size: body.length, mtime: 0 });
    assert.ok(heard[0].payload.mtime > 0, "with the file's time, for the download's first piece");
    assert.equal(otherHeard.length, 0, "the other phone hears nothing of it");

    // ---------- answers: only the phone's, only in order ----------
    await assert.rejects(answer(other, o.offer, "accepted"), code("jobMissing"), "another phone's answer is refused");
    await assert.rejects(answer(phone, "no-such-offer", "accepted"), code("jobMissing"), "an unknown offer is refused");
    await assert.rejects(answer(phone, o.offer, "done"), code("invalidData"), "done before accepted is refused");
    await assert.rejects(answer(phone, o.offer, "maybe"), code("invalidData"));
    assert.equal(await answer(phone, o.offer, "accepted"), true);
    await assert.rejects(answer(phone, o.offer, "declined"), code("invalidData"), "an accepted offer is not declined");
    // The phone pulls it with the existing download (here: by hand), then says so.
    const first = await phone.request(hostId, "files.read", { path: file, pos: 0, len: CHUNK, size: heard[0].payload.size, mtime: heard[0].payload.mtime });
    assert.equal(first.size, body.length);
    assert.deepEqual(read, [[phoneId, file]], "a read is told to the offers: the phone is still pulling the file");
    assert.equal(await answer(phone, o.offer, "done"), true);
    await assert.rejects(answer(phone, o.offer, "done"), code("jobMissing"), "an offer that ended is not answered again");
    assert.equal(served.offers.get(o.offer).state, "done");

    // ---------- declined, failed with a code, a folder, a computer ----------
    const d = await served.offers.make(phoneId, { path: file });
    await answer(phone, d.offer, "declined");
    const f = await served.offers.make(phoneId, { path: file });
    await answer(phone, f.offer, "failed", { error: "needsApp" });
    assert.equal(served.offers.get(f.offer).error, "needsApp");
    const g = await served.offers.make(phoneId, { path: file });
    await answer(phone, g.offer, "failed", { error: "<script>" });
    assert.equal(served.offers.get(g.offer).error, "fileFailed", "an error that is not a plain code is not passed on");
    await assert.rejects(served.offers.make(phoneId, { path: work }), code("notFile"), "a folder is not offered");
    await assert.rejects(served.offers.make(phoneId, { path: path.join(work, "gone.bin") }), code("fileMissing"));
    await assert.rejects(served.offers.make(relay.self().id, { path: file }), code("offline"), "only a phone is offered files");
    await assert.rejects(served.offers.make("someone-unknown", { path: file }), code("offline"));
    const w = await served.offers.make(phoneId, { path: file });
    assert.equal(served.offers.withdraw(w.offer), true);
    await assert.rejects(answer(phone, w.offer, "accepted"), code("jobMissing"), "a withdrawn offer is not taken");
    console.log("ok: an offer reaches the phone it was made to; its answers are taken in order; another phone's, an unknown and a withdrawn one are refused");

    // ---------- nobody answers ----------
    const quiet = await served.offers.make(phoneId, { path: file });
    await waitFor(() => served.offers.get(quiet.offer)?.noAnswer, "no answer within answerMs", 3000);
    assert.equal(served.offers.get(quiet.offer).state, "waiting", "no answer yet is not an end");
    const late = await served.offers.make(phoneId, { path: file });
    await waitFor(() => served.offers.get(late.offer)?.noAnswer, "the late one says no answer too", 3000);
    assert.equal(await answer(phone, late.offer, "accepted"), true, "a late answer before the offer expires is taken");
    assert.equal(served.offers.get(late.offer).noAnswer, false);
    await waitFor(() => served.offers.get(quiet.offer)?.state === "expired", "the unanswered offer expires", 5000);
    await assert.rejects(answer(phone, quiet.offer, "accepted"), code("jobMissing"), "an expired offer is not taken");
    await new Promise(r => setTimeout(r, EXPIRE_MS + 200));
    assert.equal(served.offers.get(late.offer).state, "accepted", "an accepted offer does not expire while it downloads");

    // ---------- the phone's link drops ----------
    phone.stop();
    await waitFor(() => served.offers.get(late.offer)?.state === "failed", "an accepted offer fails with the link");
    assert.equal(served.offers.get(late.offer).error, "offline");
    await assert.rejects(served.offers.make(phoneId, { path: file }), code("offline"), "a phone that is not linked is not offered anything");
    assert.deepEqual(seen.filter(x => !x.startsWith("report.pdf:waiting")).slice(0, 6), ["report.pdf:accepted", "report.pdf:done", "report.pdf:declined", "report.pdf:failed/needsApp", "report.pdf:failed/fileFailed", "report.pdf:withdrawn"], "every step is told to the computer");
    console.log("ok: no answer is said after a while yet stays answerable; an unanswered offer expires; an accepted one fails with the link");
  }, { host: { home: path.join(root, "home") }, served: { offerTimes: { answerMs: ANSWER_MS, expireMs: EXPIRE_MS } } });
}

(async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "agentdeck-files-"));
  try {
    await alone(root);
    await hard(path.join(root, "hard"));
    await guarded(path.join(root, "guarded"));
    await sturdy(path.join(root, "sturdy"));
    await queued(path.join(root, "queued"));
    await served(root);
    await offered(root);
    console.log("files: all checks passed");
  } finally {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
