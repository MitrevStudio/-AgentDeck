// "Agent setup" on the right of the terminals: what Claude Code, Codex and OpenCode load in the project shown now -
// skills, commands, subagents, hooks, MCP servers, plugins - each agent's in two groups, the project's and the global
// ones (host/agent-setup.js, docs/AGENT-SETUP.md). Read on the computer the project is on (main: agentSetup:get, over
// the mesh for another computer's). View only: nothing here writes to an agent's files.
//
// Nothing polls: the list is read when the panel opens, when the shown project changes (renderer.js and
// workspace-ui.js call sync()) and on the refresh button. Whether the panel is open and its width are kept in
// localStorage, as the sidebar's width is. Uses renderer.js's built, ws, watchSplitter and the helpers of common.js.
(() => {
  const OPEN_KEY = "agentdeck.agentSetupOpen", WIDTH_KEY = "agentdeck.agentSetupWidth";
  // The panel's and the terminals' least widths and a dividing line's: the same numbers as in styles.css
  // (main.setup-open), so a drag stops where the layout does.
  const MIN_W = 240, MIN_WORK = 360, LINE_W = 5, STEP = 16;
  const AGENT_NAMES = { Claude: "Claude Code", Codex: "Codex", OpenCode: "OpenCode" };
  const AGENT_ICONS = { Claude: "agentClaude", Codex: "agentCodex", OpenCode: "agentOpenCode" };
  const KINDS = ["skill", "command", "agent", "hook", "mcp", "plugin", "error"];
  const KIND_ICONS = { skill: "book", command: "terminal", agent: "layers", hook: "bolt", mcp: "power", plugin: "stack", error: "alert" };

  const main = document.querySelector("main");
  const panel = $("agentSetup"), body = $("agentSetupBody"), button = $("agentSetupBtn"), splitter = $("agentSetupSplitter");
  if (!panel || !window.manager?.getAgentSetup) { if (button) button.hidden = true; return; }

  let open = false;
  let shown = null;    // { key, node, path, name } of the project the panel stands for
  let state = null;    // { key, loading, result, error }
  let turn = 0;
  // Folded sections: "<agent>" and "<agent>/<group>", as the user left them in this window.
  const folded = new Map();

  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch {} }
  };

  // ---------- which project ----------
  // The focused pane's project (the deepest one its folder is in, on its computer), else the shown space's.
  function shownProject() {
    const term = getTerminal(getShownTab()?.focus);
    if (term && term.id !== getCentreTerm()?.id) {
      const list = built.projects.filter(p => (p.node || "") === (term.node || ""));
      const owner = !term.node && ownerProject(list, normPath(term.cwd));
      if (owner) return owner;
    }
    return built.projects.find(p => p.n === ws.activeSpace) || null;
  }
  const isOnline = node => !node || getNode(node)?.status === "online";
  const keyOf = p => (p ? `${p.node || ""}|${p.path}|${isOnline(p.node) ? 1 : 0}` : "");

  // ---------- reading ----------
  async function load() {
    const project = shown;
    const mine = ++turn;
    if (!project) { state = null; draw(); return; }
    if (!isOnline(project.node)) { state = { key: project.key, error: t("agentSetup.offline", { node: nodeNameOf(project.node) }) }; draw(); return; }
    state = { key: project.key, loading: true, result: state?.key === project.key ? state.result : null };
    draw();
    let answer;
    try { answer = await window.manager.getAgentSetup(project.node, project.path); } catch (e) { answer = { error: "failed", message: e.message }; }
    if (mine !== turn || project !== shown) return;
    if (answer?.error) {
      const error = answer.error === "update" ? t("agentSetup.update", { node: nodeNameOf(project.node) })
        : answer.error === "offline" ? t("agentSetup.offline", { node: nodeNameOf(project.node) })
          : t("agentSetup.failed", { message: answer.message || answer.error });
      state = { key: project.key, error };
    } else state = { key: project.key, result: answer.value };
    draw();
  }
  function sync() {
    if (!open) return;
    const p = shownProject(), key = keyOf(p);
    if (key === (shown?.key || "")) { // no project has the key "", and stays as drawn
      if (shown && p.name !== shown.name) { shown.name = p.name; drawHead(); }
      return;
    }
    shown = p && { key, node: p.node || "", path: p.path, name: p.name };
    load();
  }

  // ---------- drawing ----------
  const levelText = level => (level.startsWith("plugin:") ? t("agentSetup.level.plugin", { name: level.slice(7) }) : t(`agentSetup.level.${level}`));
  function marks(it) {
    const out = [];
    if (it.overrides?.length) out.push(`<span class="as-mark win">${esc(t("agentSetup.wins"))}</span>`);
    if (!["project", "user"].includes(it.level)) out.push(`<span class="as-mark">${esc(levelText(it.level))}</span>`);
    if (it.disabled) out.push(`<span class="as-mark off">${esc(t("agentSetup.off"))}</span>`);
    if (it.untrusted) out.push(`<span class="as-mark off">${esc(t("agentSetup.untrusted"))}</span>`);
    if (it.deprecated) out.push(`<span class="as-mark">${esc(t("agentSetup.deprecated"))}</span>`);
    return out.join("");
  }
  function rowName(it) {
    if (it.kind === "hook") return it.matcher ? `${it.event} · ${it.matcher}` : it.event;
    return it.name;
  }
  function rowDetail(it) {
    if (it.kind === "mcp") return [it.transport, it.description].filter(Boolean).join(" · ");
    if (it.kind === "plugin" && it.version) return [it.version, it.description].filter(Boolean).join(" · ");
    return it.description || "";
  }
  function tip(it) {
    const lines = [rowName(it)];
    const detail = rowDetail(it);
    if (detail) lines.push(detail);
    lines.push(t("agentSetup.tip.level", { level: levelText(it.level) }));
    if (it.envKeys?.length) lines.push(t("agentSetup.tip.env", { keys: it.envKeys.join(", ") }));
    if (it.headerKeys?.length) lines.push(t("agentSetup.tip.headers", { keys: it.headerKeys.join(", ") }));
    if (it.overrides?.length) lines.push(t("agentSetup.tip.overrides", { list: it.overrides.map(o => `${levelText(o.level)} (${o.file})`).join("; ") }));
    if (it.untrusted) lines.push(t("agentSetup.tip.untrusted"));
    if (it.blockedBy) lines.push(t("agentSetup.tip.blocked", { file: it.blockedBy }));
    if (it.file) lines.push(t("agentSetup.tip.file", { file: it.file }));
    return lines.join("\n");
  }
  const row = it => `<div class="as-row${it.disabled || it.untrusted ? " dim" : ""}${it.kind === "error" ? " err" : ""}" title="${esc(tip(it))}"><span class="as-icon">${icon(KIND_ICONS[it.kind] || "file")}</span><span class="as-name">${esc(rowName(it))}</span>${marks(it)}<small class="as-desc">${esc(rowDetail(it))}</small></div>`;
  function group(agent, name, items) {
    const id = `${agent}/${name}`;
    const isOpen = folded.has(id) ? !folded.get(id) : items.length > 0;
    const kinds = KINDS.map(k => [k, items.filter(i => i.kind === k)]).filter(([, list]) => list.length);
    const inner = items.length ? kinds.map(([k, list]) => `<div class="as-kind">${esc(t(`agentSetup.kind.${k}`))} <span class="as-n">${list.length}</span></div>${list.map(row).join("")}`).join("")
      : `<div class="as-none">${esc(t("agentSetup.nothing"))}</div>`;
    return `<details class="as-group" data-fold="${esc(id)}"${isOpen ? " open" : ""}><summary><span class="git-chevron">${icon("right")}</span><span>${esc(t(`agentSetup.group.${name}`))}</span><span class="git-count">${items.length}</span></summary>${inner}</details>`;
  }
  function agentSection(a) {
    const total = a.project.length + a.global.length;
    const isOpen = folded.has(a.agent) ? !folded.get(a.agent) : total > 0;
    const inner = total ? group(a.agent, "project", a.project) + group(a.agent, "global", a.global) : `<div class="as-none">${esc(t("agentSetup.nothing"))}</div>`;
    return `<details class="as-agent" data-fold="${esc(a.agent)}"${isOpen ? " open" : ""}><summary><span class="git-chevron">${icon("right")}</span>${icon(AGENT_ICONS[a.agent] || "terminal")}<strong>${esc(AGENT_NAMES[a.agent] || a.agent)}</strong><span class="grow"></span><span class="git-count">${total}</span></summary>${inner}</details>`;
  }
  function drawHead() {
    const where = $("agentSetupWhere");
    if (!shown) { where.textContent = ""; where.title = ""; return; }
    where.textContent = shown.node ? t("agentSetup.where.remote", { name: shown.name, node: nodeNameOf(shown.node) }) : shown.name;
    where.title = shown.path;
  }
  function draw() {
    drawHead();
    $("agentSetupRefresh").disabled = !shown || Boolean(state?.loading);
    $("agentSetupRefresh").classList.toggle("spin", Boolean(state?.loading));
    let html;
    if (!shown) html = `<div class="as-note">${esc(t("agentSetup.noProject"))}</div>`;
    else if (state?.error) html = `<div class="as-note err">${icon("alert")}<span>${esc(state.error)}</span></div>`;
    else if (!state?.result) html = `<div class="as-note">${esc(t("agentSetup.loading"))}</div>`;
    else {
      const r = state.result;
      html = r.agents.map(agentSection).join("") + `<div class="as-foot">${esc(t("agentSetup.readOnly"))} · ${esc(t("agentSetup.readAt", { time: I18N.formatTime(r.at, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) }))}</div>`;
    }
    const top = body.scrollTop;
    body.innerHTML = html;
    body.scrollTop = top;
  }
  // A section folded or opened by hand stays so (in this window) until the app restarts.
  body.addEventListener("toggle", e => {
    const d = e.target;
    if (d instanceof HTMLDetailsElement && d.dataset.fold) folded.set(d.dataset.fold, !d.open);
  }, true);

  // ---------- open, close, width ----------
  function setOpen(next, remember = true) {
    open = next;
    panel.hidden = splitter.hidden = !open;
    main.classList.toggle("setup-open", open);
    button.setAttribute("aria-pressed", String(open));
    button.classList.toggle("on", open);
    if (remember) store.set(OPEN_KEY, open ? "1" : null);
    if (open) { shown = null; draw(); sync(); } else { turn++; }
  }
  button.addEventListener("click", () => setOpen(!open));
  $("agentSetupClose").addEventListener("click", () => setOpen(false));
  $("agentSetupRefresh").addEventListener("click", () => { if (shown) load(); });
  panel.addEventListener("keydown", e => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); button.focus(); } });

  const setWidth = px => { main.style.setProperty("--setup-w", `${px}px`); store.set(WIDTH_KEY, String(px)); };
  const resetWidth = () => { main.style.removeProperty("--setup-w"); store.set(WIDTH_KEY, null); };
  function getWidth(ev, step = 0) {
    const box = main.getBoundingClientRect(), side = document.querySelector("main > .side").getBoundingClientRect();
    const width = ev ? box.right - ev.clientX : panel.getBoundingClientRect().width + step;
    return Math.round(Math.max(MIN_W, Math.min(width, box.right - side.right - MIN_WORK - 2 * LINE_W)));
  }
  watchSplitter(splitter, getWidth, setWidth, resetWidth, { ArrowLeft: STEP, ArrowRight: -STEP });
  const savedWidth = Number(store.get(WIDTH_KEY));
  if (savedWidth > 0) main.style.setProperty("--setup-w", `${savedWidth}px`);

  // isOpen, setOpen: for the interface driven by name (Live Mode, live-mode-view.js).
  window.agentSetupUi = { sync, toggle: () => setOpen(!open), isOpen: () => open, setOpen: next => { if (Boolean(next) !== open) setOpen(Boolean(next)); } };
  setOpen(store.get(OPEN_KEY) === "1", false);
})();
