// The running sessions by project (src/session-blocks.js): what is a block, the order that stays put while agents
// work, and the colours. Plain data - no page.
const assert = require("node:assert/strict");
const { buildSessionBlocks, spreadHues, BLOCK_HUES } = require("../src/session-blocks");

const S = (id, project, state, { sign = 0, start = 0, node = "", nodeName = "" } = {}) => ({ id, project, state, sign, start, node, nodeName });
const blocksOf = list => buildSessionBlocks(list, { stateOf: s => s.state, signOf: s => s.sign, startOf: s => s.start,
  placeOf: s => ({ key: `${s.node}|${s.project}`, name: s.project, node: s.node, nodeName: s.nodeName }) });
const shape = list => blocksOf(list).map(b => `${b.name}: ${b.sessions.map(s => s.id).join(" ")}`);

// Waiting for the user first, then working (by name), then ready (latest first).
const list = [
  S("n1", "notes", "idle", { sign: 50 }), S("w1", "web", "busy", { sign: 10, start: 5 }), S("a1", "api", "busy", { sign: 90, start: 9 }),
  S("d1", "docs", "idle", { sign: 70 }), S("w2", "web", "idle", { sign: 99 }), S("w3", "web", "busy", { sign: 95, start: 2 }), S("z1", "zoo", "waiting", { sign: 1 })];
assert.deepEqual(shape(list), ["zoo: z1", "api: a1", "web: w3 w1 w2", "docs: d1", "notes: n1"]);
assert.deepEqual(blocksOf(list).map(b => b.state), ["waiting", "busy", "busy", "idle", "idle"]);

// Whatever the working ones do, and in whatever order the list comes, nothing among them moves.
const at = shape(list).slice(0, 3);
for (let i = 1; i <= 50; i++) {
  const moved = list.map((s, k) => (s.state === "idle" ? s : { ...s, sign: 1000 + ((i * 37 + k * 61) % 101) })).sort((a, b) => ((a.sign * i) % 7) - ((b.sign * i) % 7));
  assert.deepEqual(shape(moved).slice(0, 3), at, `round ${i}`);
}
// A ready one moves up when something happened in it.
assert.deepEqual(shape(list.map(s => (s.id === "n1" ? { ...s, sign: 71 } : s))).slice(3), ["notes: n1", "docs: d1"]);
// The same project on two computers: two blocks, always in the same order. Names sort as people count.
assert.deepEqual(blocksOf([S("r", "api", "busy", { node: "b", nodeName: "Laptop" }), S("l", "api", "busy"), S("x", "app 10", "busy"), S("y", "app 2", "busy")])
  .map(b => `${b.name} ${b.nodeName}`.trim()), ["api", "api Laptop", "app 2", "app 10"]);
assert.deepEqual(blocksOf([]), []);

// ---------- colours ----------
const same = () => 100; // the worst case: every project would have the same colour by itself
const keys = Array.from({ length: BLOCK_HUES.length }, (_, i) => `p${i}`);
const first = spreadHues(keys, {}, same);
assert.equal(new Set(keys.map(k => first[k])).size, keys.length, "each its own");
assert.equal(spreadHues([...keys].reverse(), first, same), first, "nothing to change: the same object");
// Kept when others come and go; a new one takes a colour none of those running has.
const later = spreadHues(["p3", "new", "p7"], first, same);
assert.deepEqual([later.p3, later.p7], [first.p3, first.p7]);
assert.ok(![first.p3, first.p7].includes(later.new));
// Two that got the same one at different times: the one that has had it longer keeps it.
const clash = spreadHues(["b", "a"], { a: BLOCK_HUES[0], b: BLOCK_HUES[0] }, same);
assert.equal(clash.a, BLOCK_HUES[0]);
assert.notEqual(clash.b, BLOCK_HUES[0]);
assert.equal(spreadHues(["b", "a"], clash, same), clash, "settled");
// More projects than colours: shared evenly, and settled too.
const many = Array.from({ length: 30 }, (_, i) => `m${i}`), wide = spreadHues(many, {}, same);
const counts = BLOCK_HUES.map(h => many.filter(k => wide[k] === h).length);
assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, String(counts));
assert.equal(spreadHues(many, wide, same), wide);
// What is kept does not grow for ever, and never loses one that runs.
let kept = {};
for (let i = 0; i < 400; i++) kept = spreadHues(["stays", `gone${i}`], kept, same);
assert.ok(Object.keys(kept).length <= 200 && kept.stays !== undefined);
// Any two colours are apart enough to be told from each other.
const sorted = [...BLOCK_HUES].sort((a, b) => a - b);
sorted.forEach((h, i) => assert.ok(((sorted[(i + 1) % sorted.length] - h + 360) % 360) >= 20));
console.log("session blocks: ok");
