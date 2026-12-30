// Edge menu: project tiles in a horizontal strip, the selected project's sessions below, one search for both.
let raw = { registry: { projects: [] }, sessions: [], agents: [] };
let model = { projects: [], sessions: [], groups: [] };
let live = new Map(), liveSig = "";
let tiles = [], rows = [];
let shownDetail = ""; // the list #detail shows: which opening of the menu, tile and query
// tile: selected tile key; row: highlighted row (-1 = none); confirm: session key awaiting "open again"; dir: typed directory;
// opened: counts the times the menu came out
const st = { tile: "", row: -1, confirm: "", del: "", dir: "", shown: false, opened: 0 };
const q = $("q");
const liveOf = s => live.get(sessionKey(s));
// AgentDeck's own terminals (workspace.js in main): which sessions run in them, each project's open tabs, and the
// names given to one-pane tabs (by session key), shown for those sessions here too.
let deck = { sessions: new Set(), tabs: {}, names: new Map() };
function setDeck(w) {
  const tabNames = new Map(Object.values(w.tabs).filter(tab => tab.name && tab.root?.term).map(tab => [tab.root.term, tab.name]));
  deck = {
    sessions: new Set(w.terminals.filter(x => x.sessionId && !x.exited).map(x => `${x.agent}:${x.sessionId}`)),
    tabs: Object.fromEntries(Object.entries(w.spaces).map(([key, s]) => [key, s.tabs.length])),
    names: new Map(w.terminals.filter(x => x.sessionId && tabNames.has(x.id))
      .map(x => [sessionKey({ node: x.node, agent: x.agent, id: x.sessionId }), tabNames.get(x.id)]))
  };
}
// Whole conversations, searched in main's index (search.js): a session whose text matches joins the hits even when
// its title does not, with the matching passage under its title. Words under three letters are not searched there.
const fts = { q: "", hits: new Map() };
let ftsTimer = 0, ftsTicket = 0;
function ftsSearch(value) {
  clearTimeout(ftsTimer);
  const v = value.trim();
  if (!v.split(/\s+/).some(w => [...w].length >= 3)) { fts.q = ""; fts.hits = new Map(); return; }
  const ticket = ++ftsTicket;
  ftsTimer = setTimeout(async () => {
    let hits = [];
    try { hits = await window.manager.searchText(v); } catch {}
    if (ticket !== ftsTicket || q.value.trim() !== v) return;
    fts.q = v; fts.hits = new Map(hits.map(h => [h.key, h.snippet]));
    render();
  }, 220);
}
const ftsHit = s => fts.q !== "" && fts.q === q.value.trim() && fts.hits.has(sessionKey(s));
const found = (s, toks) => matches(s.hay, toks) || ftsHit(s);
function snipHtml(s, toks) {
  if (!ftsHit(s) || matches(s.hay, toks)) return "";
  const text = esc(fts.hits.get(sessionKey(s)).replace(/\s+/g, " ")).replace(/\u0002/g, "<mark>").replace(/\u0003/g, "</mark>");
  return `<div class="snip" title="${esc(t("bar.search.inText"))}">${text}</div>`;
}
let hidden = readHidden();
const remodel = () => conceal(buildData(raw, live), hidden);

const byLive = (a, b) => getLiveRank(liveOf(a)) - getLiveRank(liveOf(b)) || lastSign(liveOf(b)) - lastSign(liveOf(a));
const liveFirst = list => [...list.filter(liveOf).sort(byLive), ...list.filter(s => !liveOf(s))];

const liveBlocks = () => getSessionBlocks(model.sessions.filter(liveOf), liveOf, model.projects);

// ---------- model ----------
function computeTiles() {
  const toks = tokenize(q.value);
  const hits = toks.length ? model.sessions.filter(s => found(s, toks)) : model.sessions;
  const hitSet = new Set(hits);
  const out = [];
  if (toks.length) out.push({ key: "results", kind: "results", label: t("bar.tile.results"), count: hits.length + (st.dir ? 1 : 0) });
  const running = model.sessions.filter(liveOf);
  if (running.length && !toks.length) out.push({ key: "live", kind: "live", label: t("bar.tile.live"), count: running.length });
  if (!toks.length && window.dayUi?.enabled()) out.push({ key: "day", kind: "day", label: t("bar.tile.day"), count: "" });
  for (const u of getUnits(model.projects, model.groups)) {
    const p = u.group ? { ...u.group, sessions: u.sessions, members: u.members } : u.project;
    const named = toks.length > 0 && matches(p.hay, toks);
    // A group found by its name shows all of its sessions, as in the manager.
    const whole = !toks.length || (u.group && named);
    const inside = whole ? p.sessions : p.sessions.filter(s => hitSet.has(s));
    if (!whole && !inside.length && !named) continue;
    const states = p.sessions.map(liveOf).filter(Boolean);
    out.push({
      key: "p:" + p.n, kind: u.group ? "group" : "project", p, label: p.name, count: inside.length, whole,
      waiting: states.some(l => l.status === "waiting"),
      busy: states.some(l => liveStatus(l) === "busy" && !isStale(l)), idle: states.some(l => liveStatus(l) !== "busy")
    });
  }
  // A search puts the projects whose name is closest to it first, ahead of the session results.
  if (toks.length) {
    const named = out.filter(x => x.p && nameCloseness(x.label, q.value) >= 0)
      .map((x, i) => ({ x, i, d: nameCloseness(x.label, q.value) })).sort((a, b) => a.d - b.d || a.i - b.i).map(y => y.x);
    const rest = out.filter(x => !named.includes(x));
    return { toks, hits, tiles: [...named, ...rest] };
  }
  return { toks, hits, tiles: out };
}
// The project to show for a search: the one whose name starts with it (or a word of it does), the closest first.
function getClosestProjectTile(value) {
  let best = null, bestD = 3;
  for (const u of getUnits(model.projects, model.groups)) {
    const p = u.group || u.project;
    const d = nameCloseness(p.name, value);
    if (d >= 0 && d < bestD) { best = "p:" + p.n; bestD = d; }
  }
  return best;
}

function rowsFor(tile, toks, hits) {
  if (!tile) return [];
  if (tile.kind === "results") {
    const dir = st.dir ? [{ type: "dir", path: st.dir }] : [];
    return [...dir, ...liveFirst(hits).slice(0, 150).map(s => ({ type: "session", s, showPath: true }))];
  }
  if (tile.kind === "day") return [];
  // By project, as the manager's Agents (session-blocks.js); the path only where the heading does not say it.
  if (tile.kind === "live") return liveBlocks().flatMap(b => b.sessions.map((s, i) => ({ type: "session", s, block: b, first: !i, last: i === b.sessions.length - 1, showPath: s.cwdN !== b.key })));
  const list = tile.whole ? tile.p.sessions : tile.p.sessions.filter(s => found(s, toks));
  return liveFirst(list).map(s => ({ type: "session", s, showPath: s.cwdN !== tile.p.n }));
}

// Session rows under a heading wherever their group changes (common.js: Need you, Working, Waiting for you, then
// the days); the first row of a group carries its name.
function markGroups(list) {
  let last = "";
  return list.map(r => {
    if (!r.s || r.block) return r;
    const g = getSessionGroup(r.s, liveOf(r.s));
    const out = g === last ? r : { ...r, group: g };
    last = g;
    return out;
  });
}

// ---------- rendering ----------
function render({ strip = true } = {}) {
  removeEndedLaunches(key => live.get(key));
  const { toks, hits, tiles: list } = computeTiles();
  tiles = list;
  if (!tiles.some(tile => tile.key === st.tile)) { st.tile = (tiles.find(x => x.kind !== "day") || tiles[0])?.key || ""; st.row = q.value ? 0 : -1; }
  const cur = tiles.find(tile => tile.key === st.tile);
  rows = markGroups(rowsFor(cur, toks, hits));
  if (st.row >= rows.length) st.row = rows.length ? 0 : -1;
  if (strip) renderStrip(toks);
  markTiles();
  renderDetail(cur, toks);
  askGitShown();
  renderLiveSum();
  renderHiddenToggle();
  syncAnimations();
}
// The eye in the top bar: crossed out while the hidden items are left out, open while they are shown (dimmed).
function renderHiddenToggle() {
  const el = $("hiddenToggle"), n = hidden.projects.size + hidden.sessions.size;
  el.classList.toggle("on", !hidden.reveal);
  el.title = t(hidden.reveal ? "bar.hidden.revealed" : "bar.hidden.concealed", { n });
  setHtml(el, icon(hidden.reveal ? "eye" : "eyeOff"));
}
const hideBtn = (kind, key, on) => `<button class="icon-btn hide-tag ${on ? "on" : ""}" data-act="toggle-hidden" data-kind="${kind}" data-key="${esc(key)}"
  title="${esc(t(on ? "bar.hidden.untag" : "bar.hidden.tag"))}">${icon(on ? "eyeOff" : "eye")}</button>`;

function tileHtml(tile, toks) {
  const badge = tile.waiting ? '<span class="badge"><span class="pulse attn"></span></span>'
    : tile.busy ? '<span class="badge"><span class="spinner"></span></span>' : tile.idle ? '<span class="badge"><span class="pulse"></span></span>' : "";
  const mono = tile.kind === "project" || tile.kind === "group"
    ? `<span class="mono ${tile.kind}" style="--h:${projectHue(tile.p.n)}">${esc(initials(tile.label))}${badge}</span>`
    : `<span class="mono special ${tile.kind}">${icon(tile.kind === "live" ? "pulse" : tile.kind === "day" ? "clock" : "search")}</span>`;
  // Which tile is chosen is marked on the elements (markTiles), not in the markup: a tile is drawn again only when
  // what it shows changes.
  return `<button class="tile ${tile.p?.concealed ? "concealed" : ""}" data-key="${esc(tile.key)}" title="${esc(getTileTitle(tile))}">
    ${mono}<span class="tname">${tile.p ? hl(tile.label, toks) : esc(tile.label)}</span><span class="tcount">${tile.count}</span>${tile.kind === "project" ? gitTile(tile.p.path) : ""}${isPinned(tile.p) ? `<span class="tpin">${icon("pin")}</span>` : ""}</button>`;
}
function getTileTitle(tile) {
  if (tile.kind === "project") return `${tile.label}\n${tile.p.path}${gitTip(tile.p.path)}`;
  if (tile.kind === "group") return `${tile.label}\n${getMemberNames(tile.p.members)}`;
  return tile.label;
}
function renderStrip(toks) {
  patchChildren($("strip"), tiles.length ? tiles.map(tile => tileHtml(tile, toks)).join("") : `<div class="none">${esc(t("bar.noProjects", { q: q.value }))}</div>`);
  updateNav();
}
function markTiles() {
  document.querySelectorAll(".tile").forEach(el => el.classList.toggle("sel", el.dataset.key === st.tile));
}
function updateNav() {
  const s = $("strip");
  $("navL").classList.toggle("on", s.scrollLeft > 4);
  $("navR").classList.toggle("on", s.scrollLeft + s.clientWidth < s.scrollWidth - 4);
}

function newButtons(cwd) {
  return (raw.agents?.length ? raw.agents : AGENTS).map(a =>
    `<button class="btn new" data-act="new" data-agent="${a}" data-path="${esc(cwd)}" title="${esc(t("bar.newSession", { agent: a, path: cwd }))}">${icon(`agent${a}`)}${a}</button>`).join("");
}
// The list is drawn row by row (patchChildren): a row that did not change stays the element it was, with its spinner,
// and the list keeps its scroll. The preview pane beside it stays as it is (messages opened in full stay open).
function renderDetail(tile, toks) {
  const day = tile?.kind === "day";
  $("dayView").hidden = !day;
  $("sessionView").hidden = day;
  if (day) { setHtml($("dayView"), window.dayUi.html()); shownDetail = ""; return; }
  if (!tile) {
    setHtml($("dhead"), "");
    patchChildren($("rows"), `<div class="empty">${esc(t(model.projects.length ? "bar.nothingFound" : "bar.loading"))}</div>`);
    $("pv").hidden = true;
    shownDetail = "";
    return syncPreview();
  }
  const head = tile.kind === "project"
    ? `<div class="dhead"><span class="mono sm" style="--h:${projectHue(tile.p.n)}">${esc(initials(tile.label))}</span>
        <div class="dtitle"><div class="dname">${hl(tile.label, toks)}${usageTotal(tile.p.sessions)}${gitLine(tile.p.path)}</div>${pathHtml(tile.p.path, toks)}</div>
        <div class="dactions">${newButtons(tile.p.path)}
          <button class="btn" data-act="show-space" data-space="${esc(tile.p.n)}" title="${esc(t("bar.showSpaceTitle"))}">${icon("window")}${esc(deck.tabs[tile.p.n] ? tn("bar.showSpaceTabs", deck.tabs[tile.p.n]) : t("bar.showSpace"))}</button>
          <button class="btn" data-act="terminal" data-path="${esc(tile.p.path)}">${icon("terminal")}${esc(t("action.terminal"))}</button>
          <button class="btn" data-act="explorer" data-path="${esc(tile.p.path)}">${icon("open")}${esc(t("action.explorer"))}</button>
          <span class="dtools"><button class="icon-btn" data-act="copy" data-path="${esc(tile.p.path)}" title="${esc(t("action.copyPath"))}">${icon("copy")}</button>
          ${hideBtn("project", tile.p.n, hidden.projects.has(tile.p.n))}
          ${tile.p.total === 0 ? `<button class="icon-btn danger" data-act="remove-project" data-path="${esc(tile.p.path)}" title="${esc(t("action.remove"))}">${icon("trash")}</button>` : ""}</span></div></div>`
    : tile.kind === "group"
    ? `<div class="dhead"><span class="mono sm group" style="--h:${projectHue(tile.p.n)}">${esc(initials(tile.label))}</span>
        <div class="dtitle"><div class="dname">${hl(tile.label, toks)}${usageTotal(tile.p.sessions)}</div>
        <div class="dsub">${esc(t("bar.group.sub", { names: getMemberNames(tile.p.members) }))}</div></div></div>`
    : `<div class="dhead"><div class="dtitle"><div class="dname">${esc(tile.kind === "live" ? t("bar.live.title") : t("bar.results.title", { q: q.value }))}</div>
        <div class="dsub">${esc(tile.kind === "live" ? t("bar.live.sub") : tn("bar.results.count", tile.count))}</div></div></div>`;
  const empty = t(tile.p ? (toks.length ? "bar.empty.projectNoMatch" : "bar.empty.project") : "bar.empty.results");
  setHtml($("dhead"), head);
  patchChildren($("rows"), rows.length ? rows.map(r => rowHtml(r, toks)).join("") : `<div class="empty">${esc(empty)}</div>`);
  $("pv").hidden = !rows.some(r => r.s);
  // Another tile, search or opening of the menu starts at the top of its list.
  const view = `${st.opened}|${tile.key}|${q.value}`;
  if (view !== shownDetail) $("rows").scrollTop = 0;
  shownDetail = view;
  markSelected();
  syncPreview();
}
// The preview beside the rows (preview-ui.js) follows the highlighted session, or shows the first one while none is.
const syncPreview = () => showPreview($("pv"), rows[st.row]?.s || rows.find(r => r.s)?.s);
// A row is found again by what it stands for, not by its place: rows above it may come and go.
const getRowKey = r => (r.s ? sessionKey(r.s) : "dir");
const getRowIndex = el => (el ? rows.findIndex(r => getRowKey(r) === el.dataset.key) : -1);
const getRowOf = el => rows[getRowIndex(el.closest(".row"))];
function rowHtml(r, toks) {
  if (r.type === "dir") {
    return `<div class="row dir" data-key="dir"><span class="ricon">${icon("folder")}</span>
      <div class="rmain"><div class="t">${esc(t("bar.dir.new"))}</div>${pathHtml(r.path, [])}</div>
      <div class="ract show">${newButtons(r.path)}</div></div>`;
  }
  const s = r.s, l = liveOf(s), key = sessionKey(s), title = deck.names.get(key) || s.title;
  const confirm = st.confirm === key && l
    ? `<div class="confirm">${esc(t("bar.confirm.openAgain", { pid: l.pid }))}
        <button class="btn warn" data-act="resume-anyway">${esc(t("action.openAgain"))}</button><button class="btn" data-act="cancel">${esc(t("common.cancel"))}</button></div>`
    : "";
  // One line; "delete" ends right under the row's trash button and "cancel" sits under its play button.
  const delMsg = t(s.agent === "OpenCode" ? "bar.confirm.deleteForever" : "bar.confirm.delete", { title });
  const del = st.del === key
    ? `<div class="confirm danger del"><span class="msg" title="${esc(delMsg)}">${esc(delMsg)}</span>
        <button class="btn danger" data-act="delete-yes">${icon("trash")}${esc(t("action.delete"))}</button><button class="icon-btn" data-act="cancel" title="${esc(t("common.cancel"))}">${icon("x")}</button></div>`
    : "";
  const color = r.block ? `style="--h:${projectHue(r.block.key)}"` : "", edge = r.block ? `in-block ${r.last ? "last" : ""}` : "";
  const head = r.block && r.first ? `<div class="rblock" data-group="${esc(r.block.key)}" ${color}><span class="mono xs" ${color}>${esc(initials(r.block.name))}</span>
      <span class="rblock-name">${esc(r.block.name)}</span>${r.block.nodeName ? `<span class="rblock-node">${esc(r.block.nodeName)}</span>` : ""}${r.block.sessions.length > 1 ? `<span class="rblock-count">${r.block.sessions.length}</span>` : ""}</div>`
    : r.group ? `<div class="rgroup">${esc(r.group)}</div>` : "";
  const subs = l?.subagents?.length ? subagentsHtml(key, l.subagents, "data-act") : "";
  // The figures and the buttons share one place at the row's end (.rend): the buttons take it over while the row is
  // pointed at, so they cost no room otherwise and the state stays the last thing in every row.
  return `${head}<div class="row ${s.concealed ? "concealed" : ""} ${edge}" ${color} data-key="${esc(key)}">
    ${agentMark(s.agent)}
    <div class="rmain"><div class="t" title="${esc(title)}">${hl(title, toks)}</div>${r.showPath && s.cwd ? pathHtml(s.cwd, toks) : ""}${snipHtml(s, toks)}</div>
    ${deck.sessions.has(key) || l?.term ? `<span class="in-deck" title="${esc(t("bar.inDeck"))}">${icon("terminal")}</span>` : ""}
    <span class="rend"><span class="rmeta">${getContextChip(s)}${usageCost(s)}<span class="when" title="${esc(fullDate(s.updatedAt))}">${esc(ago(s.updatedAt))}</span></span>
    <span class="ract">${hideBtn("session", key, hidden.sessions.has(key))}${s.cwd ? `<button class="icon-btn" data-act="terminal" data-path="${esc(s.cwd)}" title="${esc(t("bar.terminalIn", { path: s.cwd }))}">${icon("terminal")}</button>
      <button class="icon-btn" data-act="copy" data-path="${esc(s.cwd)}" title="${esc(t("action.copyPath"))}">${icon("copy")}</button>` : ""}
      ${l ? `${l.unlinked ? "" : `<button class="icon-btn" data-act="resume" title="${esc(t("bar.alreadyOpen"))}">${icon("play")}</button>`}
      <button class="icon-btn go" data-act="show-terminal" title="${esc(t("term.showTitle", { pid: l.pid }))}">${icon("raise")}</button>`
        : `<button class="icon-btn danger" data-act="delete" title="${esc(t("bar.delete"))}">${icon("trash")}</button>
      <button class="icon-btn go" data-act="resume" title="${esc(t("action.resume"))}">${icon("play")}</button>`}</span></span>
    ${statusMark(l, isLoading(key, l))}
  </div>${subs}${confirm}${del}`;
}
function renderLiveSum() {
  const { busy, waiting, idle } = countLiveGroups(model.sessions.map(liveOf).filter(Boolean));
  const parts = [
    waiting && `<span class="pulse attn"></span>${esc(tn("live.count.waiting", waiting))}`,
    busy && `<span class="spinner"></span>${esc(tn("live.count.busy", busy))}`,
    idle && `<span class="pulse"></span>${esc(tn("live.count.idle", idle))}`
  ].filter(Boolean);
  setHtml($("liveSum"), parts.length
    ? `<button class="sum" data-act="show-live" title="${esc(t("bar.showLive"))}">${parts.join('<span class="sep"></span>')}</button>`
    : "");
}
function updateLiveTexts() {
  document.querySelectorAll("[data-live]").forEach(el => {
    const l = live.get(el.dataset.live);
    if (!l) return;
    el.className = getStatusClass(l);
    el.title = getStatusTitle(l);
  });
}
// The highlighted row is marked on the elements, as the chosen tile is.
function markSelected() {
  const key = rows[st.row] ? getRowKey(rows[st.row]) : null;
  document.querySelectorAll("#rows .row").forEach(el => el.classList.toggle("sel", el.dataset.key === key));
}
function markRows() {
  markSelected();
  document.querySelector(".row.sel")?.scrollIntoView({ block: "nearest" });
  syncPreview();
}
// Whether the rows are being walked with the keys: the highlighted row then offers its buttons, as a row pointed at
// does. Moving the pointer hands them back to the row under it.
const setKeyboardRows = on => $("rows").classList.toggle("by-keys", on);

let toastTimer;
function toast(msg, isError = false) {
  const el = $("toast");
  el.textContent = isError ? String(msg ?? "").replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : msg;
  el.className = `toast show${isError ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), isError ? 4500 : 1800);
}

// ---------- actions ----------
const hide = () => window.manager.barCommand("hide");
async function launch(fn) { await fn(); hide(); }
async function resume(s) {
  if (!s) return;
  if (!s.cwd) return toast(t("errors.sessionNoDir"), true);
  if (liveOf(s)) { st.confirm = sessionKey(s); return render({ strip: false }); }
  // Whichever costs less: Continue fresh for a large session whose cache went cold, Resume otherwise.
  if (isFreshOffered(s, getSessionContext(s))) {
    await launch(() => continueFresh(s));
    return;
  }
  await launch(() => window.manager.launchAgent(s.agent, s.id, s.cwd));
}
// A running session's terminal comes up and the menu goes. The terminal taking the focus would close the menu at
// once, so it is held open until the outcome is known: when only the window was found, it stays a moment to say so.
async function showTerminal(s) {
  if (!s) return;
  window.manager.barCommand("hold", true);
  let r;
  try { r = await window.manager.focusTerminal(s.agent, s.id); } finally { window.manager.barCommand("hold", false); }
  const note = focusNote(r);
  if (!note) return hide();
  toast(note, !r.ok);
  // The terminal may have taken the focus meanwhile (even when Windows kept it from the front): with nothing left to
  // lose the focus to, the menu would stay. It goes once the note has been read, unless it is in use again.
  const shown = st.opened;
  setTimeout(() => { if (st.opened === shown && st.shown && !document.hasFocus()) hide(); }, r.ok ? 1800 : 4500);
}
// Clicking a row or pressing Enter on it.
const openSession = s => (s && liveOf(s) ? showTerminal(s) : resume(s));
async function act(name, el) {
  const path = el.dataset.path;
  try {
    if (name === "resume") return await resume(getRowOf(el)?.s);
    if (name === "show-terminal") return await showTerminal(getRowOf(el)?.s);
    if (name === "resume-anyway") {
      const s = rows.find(r => r.s && sessionKey(r.s) === st.confirm)?.s;
      st.confirm = "";
      if (s) await launch(() => window.manager.launchAgent(s.agent, s.id, s.cwd));
      return;
    }
    if (name === "cancel") { st.confirm = ""; st.del = ""; return render({ strip: false }); }
    if (name === "delete") {
      const s = getRowOf(el)?.s;
      if (s) { st.del = sessionKey(s); st.confirm = ""; render({ strip: false }); }
      return;
    }
    if (name === "delete-yes") {
      const s = rows.find(r => r.s && sessionKey(r.s) === st.del)?.s;
      st.del = "";
      if (!s) return render({ strip: false });
      // Projects this was the last session of leave the list with it (their folders stay).
      const emptied = model.projects.filter(p => p.total === 1 && p.sessions.includes(s));
      await window.manager.deleteSession(s.agent, s.id);
      for (const p of emptied) await window.manager.removeProject(p.path, false);
      return toast(t(s.agent === "OpenCode" ? "toast.deletedForever" : "toast.deleted"));
    }
    if (name === "remove-project") { await window.manager.removeProject(path); return toast(t("toast.projectRemoved")); }
    if (name === "new") return await launch(() => window.manager.launchNew(el.dataset.agent, path));
    if (name === "terminal") return await launch(() => window.manager.launchFolder(path));
    if (name === "explorer") { const err = await window.manager.openPath(path); if (err) throw new Error(err); return hide(); }
    if (name === "copy") { await window.manager.copyText(path); return toast(t("toast.copied", { path })); }
    if (name === "show-live") { setQuery(""); return selectTile("live"); }
    if (name === "show-space") { await window.terminals.command("show-space", { space: el.dataset.space }); return hide(); }
    if (name === "subagents") {
      const key = el.dataset.key;
      subagentsOpen.set(key, !isSubagentsOpen(key, live.get(key)?.subagents || []));
      return render({ strip: false });
    }
    if (name === "toggle-hidden") {
      const set = el.dataset.kind === "project" ? hidden.projects : hidden.sessions;
      set.has(el.dataset.key) ? set.delete(el.dataset.key) : set.add(el.dataset.key);
      return applyHidden();
    }
  } catch (e) { toast(e.message, true); }
}
function selectTile(key) {
  if (!key || key === st.tile) return;
  st.tile = key; st.row = q.value ? 0 : -1; st.confirm = ""; st.del = "";
  render({ strip: false });
  askGitShown(true);
  document.querySelector(`.tile[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function moveTile(delta) {
  const i = tiles.findIndex(tile => tile.key === st.tile);
  const next = tiles[Math.max(0, Math.min(tiles.length - 1, i + delta))];
  if (next) selectTile(next.key);
}
function moveRow(delta) {
  if (!rows.length) return;
  st.row = st.row < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, st.row + delta));
  setKeyboardRows(true);
  markRows();
}
// Enter: open the highlighted session, or start the first available agent in a typed directory.
function activateRow() {
  const r = rows[st.row >= 0 ? st.row : 0];
  if (!r) return;
  const run = r.type === "dir"
    ? launch(() => window.manager.launchNew((raw.agents?.length ? raw.agents : AGENTS)[0], r.path))
    : openSession(r.s);
  run.catch(e => toast(e.message, true));
}

const looksLikePath = v => /^[a-zA-Z]:[\\/]/.test(v) || v.startsWith("\\\\");
let dirCheck = 0;
async function setQuery(value) {
  if (q.value !== value) q.value = value;
  st.confirm = ""; st.del = ""; st.row = value ? 0 : -1;
  // Typing pins the menu open in hover mode, so moving the mouse away does not lose the query.
  window.manager.barCommand("pin", Boolean(value));
  const v = value.trim(), ticket = ++dirCheck;
  st.dir = looksLikePath(v) ? await window.manager.isDir(v) : "";
  if (ticket !== dirCheck) return; // a newer keystroke won
  if (value) st.tile = getClosestProjectTile(value) || "results";
  ftsSearch(value);
  render();
}

// ---------- data ----------
function applyHidden() { writeHidden(hidden); model = remodel(); if (st.shown) render(); }
window.addEventListener("storage", e => { if (e.key === HIDDEN_KEY) { hidden = readHidden(); model = remodel(); if (st.shown) render(); } });
function applyData(d) { raw = d; model = remodel(); if (st.shown) render(); }
// force: while the menu is away too - once at the start, so the first opening already knows what is running.
async function pollLive(force = false) {
  if (!st.shown && !force) return;
  let list;
  try { list = await window.manager.getLive(); } catch { return; }
  live = new Map(list.map(l => [sessionKey(l), l]));
  const sig = liveSignature(list);
  if (sig === liveSig) return updateLiveTexts();
  liveSig = sig;
  model = remodel();
  if (st.shown) render();
}

// ---------- opening ----------
// The menu comes out of the edge handle: the shell is uncovered from the handle's rectangle outwards while its
// content drops into place - 140 ms, and the only motion the menu has. Hiding is instant. Main decides whether
// motion is welcome (ev.motion) and where the handle is (ev.origin, in window coordinates).
const REVEAL_MS = 140;
let revealing = [];
function reveal(origin, motion) {
  for (const a of revealing) a.cancel();
  revealing = [];
  if (!motion || !origin) return;
  const shell = $("shell");
  const w = shell.offsetWidth, h = shell.offsetHeight, left = origin.x - shell.offsetLeft;
  const from = `inset(0 ${w - left - origin.width}px ${h - origin.height}px ${left}px round 0 0 7px 7px)`;
  // Ends just outside the shell, so the shadow is there on the last frame too.
  const to = "inset(0 -18px -18px -18px round 0 0 18px 18px)";
  revealing = [shell.animate({ clipPath: [from, to] }, { duration: REVEAL_MS, easing: "cubic-bezier(.25, .46, .45, .94)" })];
  for (const el of shell.querySelectorAll(":scope > :not(.toast)")) {
    revealing.push(el.animate({ opacity: [0, 1], transform: ["translateY(-4px)", "none"] },
      { duration: REVEAL_MS - 30, delay: 30, easing: "ease-out", fill: "backwards" }));
  }
}
function openHint({ hotkey, handle }) {
  if (hotkey) return t(handle ? "bar.hint.hotkeyHandle" : "bar.hint.hotkey", { hotkey });
  return t(handle ? "bar.hint.handle" : "bar.hint.tray");
}

// ---------- events ----------
window.manager.onDataChanged(applyData);
window.manager.onLaunch(() => setTimeout(() => st.shown && render({ strip: false }), LOADING_MAX_MS + 1000));
watchUsage(() => { if (st.shown) render({ strip: false }); });
// Git, of what the menu shows (git-ui.js): the chosen project's repository afresh whenever the menu opens or another
// tile is chosen, and those of the other tiles when they have no status yet or an old one - the chosen one first, as
// only so many are named at a time.
function getShownGit(all) {
  const cur = tiles.find(tile => tile.key === st.tile);
  const wants = tile => tile.kind === "project" && gitNeedsLook(tile.p.path, git, tile !== cur ? (all ? GIT_SEEN_MS : Infinity) : all ? 0 : Infinity);
  return [cur, ...tiles.filter(tile => tile !== cur)].filter(tile => tile && wants(tile)).map(tile => ({ node: "", path: tile.p.path }));
}
watchGit(() => { if (st.shown) render(); }, { shown: getShownGit, isLooking: () => st.shown });
window.manager.onBarEvent(ev => {
  if (ev.type === "show") {
    st.shown = true; st.opened++; st.tile = ""; st.row = -1; st.confirm = ""; st.del = ""; st.dir = ""; q.value = "";
    $("hotkey").textContent = openHint(ev);
    setKeyboardRows(false);
    model = remodel();
    render();
    $("strip").scrollLeft = 0; updateNav();
    $("shell").classList.add("in");
    window.dayUi?.reset();
    reveal(ev.origin, ev.motion);
    pollLive();
    window.limitsUi?.refresh();
    if (ev.mode === "hotkey") q.focus();
  }
  if (ev.type === "hide") { st.shown = false; reveal(null); $("shell").classList.remove("in"); q.blur(); }
  if (ev.type === "focus") { q.focus(); q.select(); }
});

q.addEventListener("input", () => setQuery(q.value));
// The command centre's field: Enter sends what was typed, the menu goes and the window shows the centre.
const cmd = $("cmd");
cmd.addEventListener("keydown", async e => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const line = cmd.value.trim();
  if (!line) return;
  cmd.value = "";
  try {
    await window.manager.centreSend(line);
    toast(t("bar.command.sent"));
    hide();
  } catch (err) { toast(err.message, true); }
});
$("openManager").addEventListener("click", () => window.manager.barCommand("open-manager"));
// F5 scans now (main scans by itself every few minutes); the result comes back as "data:changed".
async function refresh() {
  try {
    await Promise.all([window.manager.getData(), window.manager.refreshLimits()]);
  } catch (e) {
    toast(e.message, true);
  }
}
$("hiddenToggle").addEventListener("click", () => { hidden.reveal = !hidden.reveal; applyHidden(); });
$("navL").addEventListener("click", () => $("strip").scrollBy({ left: -$("strip").clientWidth * 0.7 }));
$("navR").addEventListener("click", () => $("strip").scrollBy({ left: $("strip").clientWidth * 0.7 }));
$("strip").addEventListener("scroll", updateNav);
// The mouse wheel scrolls the strip sideways.
$("strip").addEventListener("wheel", e => {
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
  e.preventDefault();
  $("strip").scrollLeft += e.deltaY;
}, { passive: false });

// Pointing at a tile switches the project immediately (no hover delay, by the user's choice).
$("strip").addEventListener("mouseover", e => {
  const tile = e.target.closest(".tile");
  if (tile) selectTile(tile.dataset.key);
});

document.addEventListener("click", e => {
  const btn = e.target.closest("button[data-act]");
  if (btn) { e.stopPropagation(); return act(btn.dataset.act, btn); }
  const row = e.target.closest(".row:not(.dir)");
  if (row) openSession(rows[getRowIndex(row)]?.s).catch(err => toast(err.message, true));
});
$("rows").addEventListener("mousemove", e => {
  setKeyboardRows(false);
  const i = getRowIndex(e.target.closest(".row"));
  if (i >= 0 && i !== st.row) { st.row = i; markSelected(); syncPreview(); }
});

document.addEventListener("keydown", e => {
  if (e.target === cmd && e.key !== "Escape") return; // the command field keeps its keys
  const inQ = e.target === q;
  if (e.key === "F5") { e.preventDefault(); refresh(); return; }
  if (e.key === "Escape") {
    e.preventDefault();
    if (st.confirm || st.del) { st.confirm = ""; st.del = ""; render({ strip: false }); }
    else if (q.value) setQuery("");
    else hide();
    return;
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); moveRow(e.key === "ArrowDown" ? 1 : -1); return; }
  // Left/right switch projects, unless the caret still has room to move inside the search text.
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const left = e.key === "ArrowLeft";
    const caretFree = inQ && q.value && (left ? q.selectionStart > 0 : q.selectionEnd < q.value.length);
    if (!caretFree) { e.preventDefault(); moveTile(left ? -1 : 1); }
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    if (st.confirm) return act("resume-anyway", e.target);
    if (st.del) return;
    return activateRow();
  }
  // Typing anywhere goes to the search box.
  if (!inQ && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) q.focus();
});

window.manager.getData({ cached: true }).then(applyData).catch(() => {});
pollLive(true);
setInterval(pollLive, 2000);
window.terminals.onWorkspace(w => { setDeck(w); if (st.shown) render({ strip: false }); });
window.terminals.getWorkspace().then(setDeck).catch(() => {});
