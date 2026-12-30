// The running sessions by the project they work in: the sidebar's Agents (renderer.js) and the edge menu's Running
// (bar.js). Plain data in and out; a page script loaded after common.js, and required by scripts/test-session-blocks.js.
//
// The order is made to be found again by eye:
//   - projects where a session waits for the user come first, then those where one works, then the rest;
//   - the first two by name, so that nothing an agent does while it works moves them - only a change of state does;
//   - the rest by their last activity, the latest first;
//   - inside a project the same: the working ones by when they were started, the ready ones by last activity.
const BLOCK_TIERS = { waiting: 0, busy: 1, idle: 2 };

// stateOf(s): "waiting" | "busy" | "idle"; signOf(s): its last activity; startOf(s): when it was started;
// placeOf(s): { key, name, node, nodeName } - the project (or, in none, the folder).
// -> [{ key, name, node, nodeName, state, sessions }]
function buildSessionBlocks(running, { stateOf, signOf, startOf, placeOf }) {
  const blocks = new Map();
  for (const s of running) {
    const place = placeOf(s), row = { s, tier: BLOCK_TIERS[stateOf(s)] ?? BLOCK_TIERS.idle, sign: signOf(s) || 0, start: startOf(s) || 0 };
    if (!blocks.has(place.key)) blocks.set(place.key, { place, rows: [] });
    blocks.get(place.key).rows.push(row);
  }
  const byText = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  const byId = (a, b) => (a.s.id < b.s.id ? -1 : a.s.id > b.s.id ? 1 : 0);
  const inBlock = (a, b) => a.tier - b.tier || (a.tier === BLOCK_TIERS.idle ? b.sign - a.sign : a.start - b.start) || byId(a, b);
  const list = [...blocks.values()].map(({ place, rows }) => ({
    place, rows: rows.sort(inBlock), tier: Math.min(...rows.map(r => r.tier)), sign: Math.max(...rows.map(r => r.sign))
  }));
  list.sort((a, b) => a.tier - b.tier || (a.tier === BLOCK_TIERS.idle ? b.sign - a.sign : 0)
    || byText(a.place.name, b.place.name) || byText(a.place.nodeName || "", b.place.nodeName || "") || (a.place.key < b.place.key ? -1 : 1));
  const states = Object.keys(BLOCK_TIERS);
  return list.map(b => ({ ...b.place, state: states[b.tier], sessions: b.rows.map(r => r.s) }));
}

// ---------- colours ----------
// Hues that are told apart at a glance. A hue taken from the project's path alone (common.js hue) puts two of ten
// projects next to each other nearly always.
const BLOCK_HUES = [2, 26, 46, 84, 130, 162, 186, 208, 232, 262, 292, 326];
const MAX_KEPT_HUES = 200;
const hueGap = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };

// Gives every project of keys (those with running sessions) a hue no other of them has, while there are enough.
// known: { key: hue } as kept from before; a project keeps its hue unless one that has had it longer runs beside it.
// baseOf(key): the hue it would have by itself, to start from. -> known, or a changed copy of it.
function spreadHues(keys, known, baseOf) {
  const running = new Set(keys), used = new Map(), all = new Map();
  const add = (map, h) => map.set(h, (map.get(h) || 0) + 1);
  const next = { ...known }, open = [];
  let changed = false;
  for (const h of Object.values(known)) add(all, h);
  for (const k of [...Object.keys(known).filter(k => running.has(k)), ...[...running].filter(k => !Object.hasOwn(known, k)).sort()]) {
    if (BLOCK_HUES.includes(known[k]) && (!used.has(known[k]) || running.size > BLOCK_HUES.length)) add(used, known[k]);
    else open.push(k);
  }
  for (const k of open) {
    const base = baseOf(k);
    const best = [...BLOCK_HUES].sort((a, b) => (used.get(a) || 0) - (used.get(b) || 0) || (all.get(a) || 0) - (all.get(b) || 0) || hueGap(a, base) - hueGap(b, base))[0];
    delete next[k]; // to the end: it has this one the shortest
    next[k] = best;
    add(used, best); add(all, best);
    changed = true;
  }
  if (!changed) return known;
  const extra = Object.keys(next).length - MAX_KEPT_HUES;
  if (extra > 0) for (const k of Object.keys(next).filter(x => !running.has(x)).slice(0, extra)) delete next[k];
  return next;
}

if (typeof module === "object" && module.exports) module.exports = { buildSessionBlocks, spreadHues, BLOCK_HUES };
