// "Session", the second part of the panel on the right of the terminals (the first is the project's agent setup,
// agent-setup-ui.js, which owns the panel: its button, its width, opening and closing it). What the session of the
// focused pane left behind: the pictures pasted into it and the ones it looked at, the files it wrote or changed, and
// the addresses named in it. It is read from the session's own transcript (host/session-items.js), so it is whole
// after a compaction; /clear starts another session, and this part then shows that one's. It follows the focus:
// another pane, or another session in the same pane, is asked for as soon as it is the one shown, and a session that
// is being worked in is asked again every few seconds (only what was appended is read). A pane's own button opens the
// panel at this part. Everything shown is the transcript's text: it is escaped, and a picture is drawn only from a
// data: address main made.
(() => {
  const PART_KEY = "agentdeck.rightPanelPart", TAB_KEY = "agentdeck.sessionItemsTab";
  const REFRESH_MS = 5000, PICTURES_KEPT = 80;
  const TABS = ["images", "files", "links"];
  const panel = $("agentSetup"), parts = $("panelTabs"), setupSec = $("agentSetupSec"), box = $("sessionItems");
  if (!panel || !box || !window.agentSetupUi || !window.manager?.getSessionItems) { if (parts) parts.hidden = true; return; }
  const read = key => { try { return localStorage.getItem(key) || ""; } catch { return ""; } };
  const keep = (key, v) => { try { localStorage.setItem(key, v); } catch { /* the panel still works */ } };
  let part = read(PART_KEY) === "session" ? "session" : "setup";
  let shownTab = TABS.includes(read(TAB_KEY)) ? read(TAB_KEY) : "images";
  let target = null;   // { node, agent, id, key, title } of the session shown, or { key } alone when there is none
  let items = null;    // its answer
  let state = "";      // "" | "loading" | "none" | "offline" | "update" | "failed"
  let ask = 0, timer = 0, sig = "";
  let asking = null;   // the target whose answer is awaited
  const pictures = new Map(); // "<session key>|<picture key or path>" -> a promise of its data: address ("" when gone)

  const targetOf = x => (x && (x.agent === "Claude" || x.agent === "Codex") && x.sessionId
    ? { node: x.node || "", agent: x.agent, id: x.sessionId, key: `${x.node || ""}|${x.agent}|${x.sessionId}`, title: getTermTitle(x) }
    : { key: x ? `-${x.agent || ""}` : "-" });
  const focused = () => { const tab = getShownTab(); return tab ? getTerminal(tab.focus) : null; };
  const active = () => !panel.hidden && part === "session";

  function setPart(next) {
    part = next;
    keep(PART_KEY, part);
    box.hidden = part !== "session";
    setupSec.hidden = part === "session";
    parts.querySelectorAll("[data-panel-tab]").forEach(b => {
      b.classList.toggle("on", b.dataset.panelTab === part);
      b.setAttribute("aria-selected", String(b.dataset.panelTab === part));
    });
  }
  // A pane's button: a terminal of an agent whose transcript can be read this way has one.
  window.getSessionItemsButtonHtml = x => {
    if (!x || (x.agent !== "Claude" && x.agent !== "Codex")) return "";
    const title = t("items.button"), on = active();
    return `<button class="icon-btn ${on ? "on" : ""}" data-ws="items" title="${esc(title)}" aria-label="${esc(title)}" aria-pressed="${on}">${icon("stack")}</button>`;
  };
  // The button of a pane: opens the panel at this part for it; of the pane it already shows, closes the panel.
  window.toggleSessionItems = wasFocused => {
    if (active() && wasFocused) return window.agentSetupUi.toggle();
    setPart("session");
    if (panel.hidden) window.agentSetupUi.toggle(); else sync(true);
  };
  // Called whenever the panes are drawn again: the focus, or the session of the focused pane, may be another.
  window.syncSessionItems = () => sync(false);
  parts.addEventListener("click", e => {
    const b = e.target.closest("[data-panel-tab]");
    if (b && b.dataset.panelTab !== part) { setPart(b.dataset.panelTab); sync(true); }
  });
  // The panel is opened and closed by agent-setup-ui.js: this part wakes and rests with it.
  new MutationObserver(() => sync(true)).observe(panel, { attributes: true, attributeFilter: ["hidden"] });

  function sync(redrawHeads) {
    if (!active()) { clearInterval(timer); timer = 0; target = null; if (redrawHeads) redrawPaneHeads(); return; }
    const next = targetOf(focused());
    if (!target || target.key !== next.key) {
      target = next; items = null; sig = ""; state = next.id ? "loading" : "none";
      render();
      if (next.id) load();
    } else if (next.title !== target.title) { target.title = next.title; const w = box.querySelector(".setup-where"); if (w) w.textContent = w.title = next.title || ""; }
    // One timer for as long as this part shows: this is called at every redraw of the panes, and must not put it off.
    // It asks again only once the last question is answered: a new one gives the earlier answer up, so with answers
    // slower than the timer (a computer through the relay) none would ever be drawn.
    timer ||= setInterval(() => { if (target?.id && !document.hidden && asking !== target) load(); }, REFRESH_MS);
    if (redrawHeads) redrawPaneHeads();
  }
  async function load() {
    const me = target, n = ++ask;
    let r, failed = false;
    asking = me;
    try { r = await window.manager.getSessionItems(me.node, me.agent, me.id); } catch { failed = true; }
    if (asking === me) asking = null;
    if (n !== ask || target !== me) return;
    // Main gives the lists or says why not; anything else is a failure, said as one.
    const lists = r && !r.error && TABS.every(name => Array.isArray(r[name]));
    const next = failed ? "failed" : !r ? "none" : r.error ? (r.error === "offline" || r.error === "update" ? r.error : "failed") : lists ? "" : "failed";
    const nextSig = next || `${r.images.length}:${r.images[0]?.key}:${r.images[0]?.at}|${r.files.length}:${r.files[0]?.at}:${r.files[0]?.n}|${r.links.length}:${r.links[0]?.at}`;
    if (nextSig === sig && next === state) return; // nothing new: what is shown (and scrolled) stays
    sig = nextSig; state = next; items = next ? null : r;
    // The same session with more in it: the list stays where it was scrolled to.
    const top = box.querySelector(".si-body")?.scrollTop || 0;
    render();
    if (top) box.querySelector(".si-body").scrollTop = top;
  }

  // ---------- drawing ----------
  const dirOf = p => p.replace(/[^\\/]+$/, "").replace(/[\\/]$/, "");
  const count = name => (items ? items[name].length : 0);
  function render() {
    const tabs = TABS.map(name => `<button type="button" role="tab" data-tab="${name}" aria-selected="${name === shownTab}" class="${name === shownTab ? "on" : ""}">${esc(t(`items.tab.${name}`))}<span class="n">${esc(count(name))}</span></button>`).join("");
    box.innerHTML = `<div class="side-sec-head"><h2>${esc(t("items.title"))}</h2><span class="setup-where" title="${esc(target?.title || "")}">${esc(target?.title || "")}</span>
      <span class="side-tools"><button class="icon-btn" type="button" data-si="close" title="${esc(t("common.close"))}" aria-label="${esc(t("common.close"))}">${icon("x")}</button></span></div>
      <div class="seg si-tabs" role="tablist">${tabs}</div><div class="si-body" role="tabpanel"></div>`;
    const body = box.querySelector(".si-body");
    if (state) {
      body.innerHTML = state === "loading" ? `<div class="si-note" role="status"><span class="spinner"></span>${esc(t("items.loading"))}</div>`
        : `<div class="si-note">${esc(t(`items.state.${state}`))}</div>`;
      return;
    }
    const list = items[shownTab];
    if (!list.length) { body.innerHTML = `<div class="si-note">${esc(t(`items.empty.${shownTab}`))}</div>`; return; }
    body.innerHTML = shownTab === "images" ? `<div class="si-grid">${list.map(imageHtml).join("")}</div>`
      : `<ul class="si-list">${list.map(shownTab === "files" ? fileHtml : linkHtml).join("")}</ul>`;
    if (shownTab === "images") body.querySelectorAll(".si-pic").forEach(el => watcher.observe(el));
  }
  const byWhom = from => t(from === "user" ? "items.from.user" : "items.from.session");
  function imageHtml(img, i) {
    const name = img.name || t(img.from === "user" ? "items.image.pasted" : "items.image.shown");
    return `<button type="button" class="si-pic" data-i="${i}" title="${esc(`${img.path || name}\n${byWhom(img.from)} · ${fullDate(img.at)}`)}">
      <span class="si-thumb"><span class="spinner"></span></span>
      <span class="si-name">${esc(name)}</span><span class="si-meta"><span class="si-from ${img.from === "user" ? "user" : ""}">${esc(byWhom(img.from))}</span>${esc(ago(img.at))}</span></button>`;
  }
  function fileHtml(f, i) {
    const what = t(f.op === "write" ? "items.file.written" : "items.file.edited") + (f.n > 1 ? ` ×${f.n}` : "");
    return `<li class="si-row" data-i="${i}"><button type="button" class="si-main" data-si="file" title="${esc(`${f.path}\n${what} · ${fullDate(f.at)}`)}">
      ${icon("file")}<span class="si-text"><span class="si-name">${esc(f.name)}</span><span class="si-sub">${esc(dirOf(f.path))}</span></span>
      <span class="si-meta">${esc(what)}<br>${esc(ago(f.at))}</span></button>
      <button type="button" class="icon-btn" data-si="copy" title="${esc(t("items.copyPath"))}" aria-label="${esc(t("items.copyPath"))}">${icon("copy")}</button></li>`;
  }
  function linkHtml(l, i) {
    let host = l.url, rest = "";
    try { const u = new URL(l.url); host = u.host; rest = `${u.pathname === "/" ? "" : u.pathname}${u.search}${u.hash}`; } catch { /* shown whole */ }
    return `<li class="si-row" data-i="${i}"><button type="button" class="si-main" data-si="link" title="${esc(`${l.url}\n${byWhom(l.from)} · ${fullDate(l.at)}`)}">
      ${icon("globe")}<span class="si-text"><span class="si-name">${esc(host)}</span><span class="si-sub">${esc(rest)}</span></span>
      <span class="si-meta">${esc(ago(l.at))}</span></button>
      <button type="button" class="icon-btn" data-si="copy" title="${esc(t("items.copyLink"))}" aria-label="${esc(t("items.copyLink"))}">${icon("copy")}</button></li>`;
  }

  // ---------- pictures ----------
  // A picture's data: address: from the transcript by its key, or - one only named by its path - from its file.
  function picture(me, img) {
    const key = `${me.key}|${img.key || img.path}`;
    if (pictures.has(key)) return pictures.get(key);
    const job = (img.key ? window.manager.getSessionImage(me.node, me.agent, me.id, img.key)
      : window.files.preview(me.node, img.path).then(r => (r?.value?.kind === "image" ? r.value.data : ""))).catch(() => "");
    pictures.set(key, job);
    if (pictures.size > PICTURES_KEPT) pictures.delete(pictures.keys().next().value);
    return job;
  }
  // A thumbnail is asked for when it comes into view.
  const watcher = new IntersectionObserver(seen => {
    for (const e of seen) {
      if (!e.isIntersecting) continue;
      watcher.unobserve(e.target);
      const el = e.target, me = target, img = items?.images[Number(el.dataset.i)];
      if (!img) continue;
      picture(me, img).then(data => {
        if (!el.isConnected) return;
        const thumb = el.querySelector(".si-thumb");
        if (!data) { el.classList.add("gone"); thumb.textContent = t("items.image.gone"); return; }
        thumb.innerHTML = "<img alt=\"\">";
        thumb.querySelector("img").src = data;
      });
    }
  }, { root: box, rootMargin: "200px" });

  // ---------- the preview (the Files dialog's own box: files-ui.js previewBox) ----------
  function showBox(title) {
    const d = previewBox(), body = d.querySelector(".fpv-body"), n = ++filesPreviewAsk;
    d.querySelector("h2").textContent = title;
    d.classList.add("loading");
    body.className = "fpv-body wait";
    body.innerHTML = `<div class="fpv-wait" role="status"><span class="spinner"></span><span>${esc(t("items.loading"))}</span></div>`;
    if (!d.open) d.showModal();
    return { d, body, current: () => n === filesPreviewAsk && d.open };
  }
  function fill(b, v) {
    b.d.classList.remove("loading");
    b.body.className = `fpv-body ${v.kind}`;
    if (v.kind === "image") { b.body.innerHTML = "<img alt=\"\">"; b.body.querySelector("img").src = v.data; }
    else if (v.kind === "markdown") b.body.innerHTML = `<div class="fpv-md">${markdownHtml(v.text)}</div>`;
    else { b.body.innerHTML = "<pre></pre>"; b.body.querySelector("pre").textContent = v.text; }
    b.body.scrollTop = 0;
  }
  async function openImage(img) {
    const name = img.name || t(img.from === "user" ? "items.image.pasted" : "items.image.shown");
    const b = showBox(name), data = await picture(target, img);
    if (!b.current()) return;
    if (!data) { b.d.close(); return toast(t("items.image.gone"), true); }
    fill(b, { kind: "image", data });
  }
  async function openFile(f) {
    const b = showBox(f.name);
    const r = await window.files.preview(target.node, f.path).catch(e => ({ error: "failed", message: e.message }));
    if (!b.current()) return;
    const v = r.value;
    if (!r.error && (v.kind === "image" || v.kind === "markdown" || v.kind === "text")) return fill(b, v);
    b.d.close();
    if (r.error) return toast(r.error === "notFound" ? t("items.file.gone", { name: f.name }) : r.message || t("items.state.failed"), true);
    if (v.kind === "pdf") return toast(t("files.preview.pdf", { name: f.name }));
    if (v.kind === "binary") return toast(t("files.preview.binary", { name: f.name }), true);
    toast(t("files.preview.tooBig", { name: f.name, size: sizeText(v.max) }), true);
  }

  box.addEventListener("click", e => {
    const tab = e.target.closest("[data-tab]");
    if (tab) { shownTab = tab.dataset.tab; keep(TAB_KEY, shownTab); return render(); }
    if (e.target.closest("[data-si='close']")) return window.agentSetupUi.toggle();
    if (!items) return;
    const pic = e.target.closest(".si-pic");
    if (pic) return openImage(items.images[Number(pic.dataset.i)]);
    const row = e.target.closest(".si-row"), act = e.target.closest("[data-si]")?.dataset.si;
    const it = row && items[shownTab][Number(row.dataset.i)];
    if (!it || !act) return;
    if (act === "copy") return window.manager.copyText(it.url || it.path).then(() => toast(t("items.copied")), err => toast(err.message, true));
    // Opened as a terminal's link is, where this AgentDeck opens those; else the address is put on the clipboard.
    if (act === "link") return typeof openTermLink === "function" ? openTermLink(it.url) : window.manager.copyText(it.url).then(() => toast(t("items.copied")), err => toast(err.message, true));
    if (act === "file") return openFile(it);
  });
  setPart(part);
  sync(false);
})();
