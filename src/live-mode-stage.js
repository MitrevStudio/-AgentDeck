// Live Mode's stage: the cards the assistant picks through its `show` tool, drawn from a private catalogue of nine
// views (.tmp/live-mode/DESIGN.md, Contract 5). Two halves in one dual-use file:
//   - normalizeView() and parseMarkdown(): pure, no DOM - they decide what a view description may hold (known view
//     names only, sizes capped, every value a plain string or number) and are tested in Node
//     (scripts/test-live-mode-stage.js);
//   - createStage(): turns a normalised view into elements. What the model or a session wrote only ever reaches the
//     page through textContent: there is no HTML sink, no link, no image and no attribute of the text's own making.
//     Markdown becomes a list of blocks first (parseMarkdown) and the elements are made here from that list.
// The page loads it as a classic script (window.liveModeStage) before live-mode-view.js.
(() => {
  const VIEWS = ["session_list", "answer_card", "summary_card", "choice", "confirm", "task_progress", "diff_summary", "table", "notice"];
  const LIMITS = {
    id: 120, title: 120, label: 80, hint: 140, prompt: 300, notice: 300, confirm: 400, cell: 160,
    summary: 2000, answer: 24000, options: 6, columns: 6, rows: 20, sessions: 30, files: 40, keys: 20, stack: 6
  };
  const TONES = ["info", "success", "warn", "error"];
  const STATUSES = ["busy", "idle", "waiting", "done", "failed", "gone"];
  const CONFIRM_STATES = ["pending", "granted", "cancelled", "expired"];
  // As main names them (live-mode/engine.js): "confirmed" once carried out, "unknown" for one it no longer holds.
  const CONFIRM_ALIASES = { confirmed: "granted", unknown: "expired" };

  // ---------- plain values ----------
  const isObj = v => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const list = v => (Array.isArray(v) ? v : []);
  // Only what can be shown as text: a string, a number, a boolean. Control characters go; a line stays one line.
  function text(v, max, multiline = false) {
    if (typeof v === "number" && Number.isFinite(v)) v = String(v);
    else if (typeof v === "boolean") v = String(v);
    if (typeof v !== "string") return "";
    let s = v.replace(/\r\n?/g, "\n");
    s = multiline
      ? s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\n{4,}/g, "\n\n\n").replace(/^\n+|\s+$/g, "")
      : s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
  }
  const count = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.min(Math.floor(Number(v)), 9_999_999) : 0);
  const pick = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
  const keys = v => [...new Set(list(v).map(k => text(k, LIMITS.id)).filter(Boolean))].slice(0, LIMITS.keys);

  // A session as the watcher's snapshot has it (Contract 2), reduced to what a row shows.
  function session(v) {
    if (!isObj(v)) return null;
    const key = text(v.key, LIMITS.id);
    if (!key) return null;
    return {
      key, title: text(v.title, LIMITS.title), project: text(v.project, LIMITS.label), agent: text(v.agent, 24),
      computer: text(v.computer ?? v.nodeName, LIMITS.label), status: pick(v.status, STATUSES, "idle"),
      waitingFor: text(v.waitingFor, LIMITS.hint), detail: text(v.detail, LIMITS.hint), unheard: v.unheard === true
    };
  }
  const sessions = v => list(v).map(session).filter(Boolean).slice(0, LIMITS.sessions);
  // The options of a question: an option with no id of its own answers by its place in the list as it was sent.
  function options(v) {
    const seen = new Set(), out = [];
    list(v).forEach((o, i) => {
      const label = text(isObj(o) ? o.label : o, LIMITS.label);
      const id = (isObj(o) && text(o.id, LIMITS.id)) || String(i + 1);
      if (!label || seen.has(id) || out.length >= LIMITS.options) return;
      seen.add(id);
      out.push({ id, label, hint: isObj(o) ? text(o.hint, LIMITS.hint) : "" });
    });
    return out;
  }

  // ---------- the nine views ----------
  const NORMALIZERS = {
    session_list(p, d) {
      return {
        props: { filter: pick(p.filter, ["all", "busy", "idle", "waiting", "unheard"], "all"), project: text(p.project, LIMITS.label), sessionKeys: keys(p.sessionKeys), highlight: text(p.highlight, LIMITS.id), title: text(p.title, LIMITS.title) },
        data: { items: sessions(d.items) }
      };
    },
    answer_card(p, d) {
      const sessionKey = text(p.sessionKey, LIMITS.id);
      if (!sessionKey) return null;
      // Main sends { session, answer: { markdown, at, truncated } | null, question: { prompt, detail, options } | null };
      // the same fields at the top of data are read as well.
      const of = session(d.session), answer = isObj(d.answer) ? d.answer : d, q = isObj(d.question) ? d.question : null;
      const asked = q ? { prompt: text(q.prompt, LIMITS.prompt), detail: text(q.detail, LIMITS.confirm), options: options(q.options) } : null;
      return {
        props: { sessionKey, title: text(p.title, LIMITS.title) },
        data: {
          title: text(d.title, LIMITS.title) || of?.title || "", project: text(d.project, LIMITS.label) || of?.project || "", agent: text(d.agent, 24) || of?.agent || "",
          markdown: text(answer.markdown, LIMITS.answer, true), at: count(answer.at), truncated: answer.truncated === true, reading: d.reading === true,
          loaded: typeof answer.markdown === "string" || d.answer === null, question: asked?.prompt ? asked : null
        }
      };
    },
    summary_card(p, d) {
      const markdown = text(p.markdown, LIMITS.summary, true);
      if (!markdown) return null;
      return { props: { title: text(p.title, LIMITS.title), markdown, sessionKeys: keys(p.sessionKeys) }, data: { sessions: sessions(d.sessions) } };
    },
    choice(p, d) {
      const prompt = text(p.prompt, LIMITS.prompt), choices = options(p.options);
      if (!prompt || !choices.length) return null;
      const chosen = text(d.chosen, LIMITS.id);
      return { props: { prompt, options: choices, sessionKey: text(p.sessionKey, LIMITS.id) }, data: { session: session(d.session), chosen: choices.some(o => o.id === chosen) ? chosen : "" } };
    },
    // The question is the app's own, written from the real action (data.text): a confirm card never shows the model's words.
    confirm(p, d) {
      const confirmationId = text(p.confirmationId, LIMITS.id), question = text(d.text, LIMITS.confirm);
      if (!confirmationId || !question) return null;
      return { props: { confirmationId }, data: { text: question, detail: text(d.detail, LIMITS.confirm), state: pick(CONFIRM_ALIASES[d.state] || d.state, CONFIRM_STATES, "pending") } };
    },
    task_progress(p, d) {
      const sessionKeys = keys(p.sessionKeys), items = sessions(d.items ?? d.sessions);
      if (!sessionKeys.length && !items.length) return null;
      return { props: { sessionKeys, title: text(p.title, LIMITS.title) }, data: { items } };
    },
    diff_summary(p, d) {
      const project = text(p.project, LIMITS.label), sessionKey = text(p.sessionKey, LIMITS.id);
      if (!project && !sessionKey) return null;
      const all = list(d.files).filter(isObj).map(f => ({ path: text(f.path, 260), added: count(f.added), removed: count(f.removed), status: text(f.status, 12) })).filter(f => f.path);
      const files = all.slice(0, LIMITS.files);
      return {
        // "working": what is not staged yet (changed and untracked files); "staged": what the next commit takes. A
        // branch's whole change is no card's (main's show tool declines it).
        props: { project, sessionKey, scope: pick(p.scope, ["working", "staged"], "working") },
        data: {
          project: text(d.project, LIMITS.label) || project || session(d.session)?.project || "", branch: text(d.branch, LIMITS.label), files, loaded: Array.isArray(d.files),
          added: count(d.added) || files.reduce((n, f) => n + f.added, 0), removed: count(d.removed) || files.reduce((n, f) => n + f.removed, 0),
          more: count(d.more) + (all.length - files.length)
        }
      };
    },
    table(p, d) {
      const columns = list(p.columns).map((c, i) => (isObj(c)
        ? { key: text(c.key, LIMITS.label) || String(i), label: text(c.label ?? c.key, LIMITS.label) }
        : { key: String(i), label: text(c, LIMITS.label) })).slice(0, LIMITS.columns);
      if (!columns.length) return null;
      const source = list(Array.isArray(d.rows) ? d.rows : p.rows);
      const rows = source.slice(0, LIMITS.rows).map(r => {
        const cells = Array.isArray(r) ? r : isObj(r) ? (Array.isArray(r.cells) ? r.cells : columns.map(c => r[c.key])) : [r];
        return { id: isObj(r) ? text(r.id, LIMITS.id) : "", cells: columns.map((_c, i) => text(cells[i], LIMITS.cell)) };
      });
      return { props: { title: text(p.title, LIMITS.title), columns, rows, more: Math.max(0, source.length - rows.length) }, data: {} };
    },
    notice(p) {
      const body = text(p.text, LIMITS.notice);
      return body ? { props: { tone: pick(p.tone === "warning" ? "warn" : p.tone, TONES, "info"), text: body }, data: {} } : null;
    }
  };

  // { id, view, props, data } as it may be drawn, or null: an unknown view, or one without what it needs, is nothing.
  function normalizeView(desc, fallbackId = "") {
    if (!isObj(desc) || typeof desc.view !== "string" || !Object.hasOwn(NORMALIZERS, desc.view)) return null;
    const id = text(desc.id, LIMITS.id) || text(fallbackId, LIMITS.id);
    if (!id) return null;
    const out = NORMALIZERS[desc.view](isObj(desc.props) ? desc.props : {}, isObj(desc.data) ? desc.data : {});
    return out ? { id, view: desc.view, props: out.props, data: out.data } : null;
  }
  // An update names what changed: its props and data go over the shown view's raw ones, and the whole is checked again.
  const mergeView = (raw, patch) => ({ ...raw, props: { ...(isObj(raw.props) ? raw.props : {}), ...(isObj(patch?.props) ? patch.props : {}) },
    data: { ...(isObj(raw.data) ? raw.data : {}), ...(isObj(patch?.data) ? patch.data : {}) } });

  // ---------- Markdown, as a list of blocks ----------
  // The subset agents' answers use: headings, paragraphs, lists, quotes, fenced code, rules, pipe tables; inline code,
  // bold and italic. A link is its label followed by its address as text (nothing to click, nothing to disguise), an
  // image is its alternative text, and HTML is the characters it is written with.
  const INLINE = /(`+)(?!`)(.+?)(?<!`)\1(?!`)|\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__|(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])|!\[([^\]]*)\]\([^)\n]*\)|\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?[^)\n]*\)|\\([!-/:-@[-`{-~])/g;
  function inline(source) {
    const spans = [];
    const push = (s, style) => {
      if (!s) return;
      const last = spans.at(-1);
      if (last && !style && !last.style) last.text += s;
      else spans.push(style ? { text: s, style } : { text: s });
    };
    let at = 0;
    for (const m of source.matchAll(INLINE)) {
      push(source.slice(at, m.index));
      at = m.index + m[0].length;
      const [, , code, bold, bold2, italic, alt, label, url, escaped] = m;
      if (code != null) push(/^ .*\S.* $/.test(code) ? code.slice(1, -1) : code, "code");
      else if (bold ?? bold2) push(bold ?? bold2, "bold");
      else if (italic) push(italic, "italic");
      else if (alt != null) push(alt);
      else if (label) { push(label); if (url && url !== label) push(` (${url})`, "dim"); }
      else push(escaped);
    }
    push(source.slice(at));
    return spans;
  }
  const cells = line => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(c => inline(c.trim().replace(/\\\|/g, "|")));
  const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
  function parseMarkdown(source) {
    const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
    const blocks = [];
    let para = [];
    const flush = () => { if (para.length) { blocks.push({ type: "para", spans: inline(para.join("\n")) }); para = []; } };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        flush();
        const body = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
        blocks.push({ type: "code", text: body.join("\n") });
        continue;
      }
      if (!line.trim()) { flush(); continue; }
      const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) { flush(); blocks.push({ type: "heading", level: Math.min(3, heading[1].length), spans: inline(heading[2]) }); continue; }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); blocks.push({ type: "rule" }); continue; }
      if (line.includes("|") && TABLE_RULE.test(lines[i + 1] || "") && (lines[i + 1] || "").includes("-")) {
        flush();
        const head = cells(line), rows = [];
        for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) rows.push(cells(lines[i]).slice(0, head.length));
        i--;
        blocks.push({ type: "table", head, rows });
        continue;
      }
      const item = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/.exec(line);
      if (item) {
        flush();
        const ordered = /\d/.test(item[2]), last = blocks.at(-1);
        const into = last?.type === "list" && last.ordered === ordered && last.open ? last : { type: "list", ordered, items: [], open: true };
        if (into !== last) blocks.push(into);
        into.items.push({ depth: Math.min(3, Math.floor(item[1].replace(/\t/g, "  ").length / 2)), spans: inline(item[3]) });
        continue;
      }
      const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
      if (quote) { flush(); blocks.push({ type: "quote", spans: inline(quote[1]) }); continue; }
      // A line that goes on under a list item belongs to it.
      const last = blocks.at(-1);
      if (!para.length && last?.type === "list" && last.open && /^\s+\S/.test(line) && lines[i - 1]?.trim()) {
        last.items.at(-1).spans.push(...inline(` ${line.trim()}`));
        continue;
      }
      if (last?.type === "list") last.open = false;
      para.push(line.trim());
    }
    flush();
    for (const b of blocks) delete b.open;
    return blocks;
  }

  const pure = { VIEWS, LIMITS, normalizeView, mergeView, parseMarkdown };
  if (typeof module === "object" && module.exports) { module.exports = pure; return; }

  // ---------- page: elements ----------
  // An element with a class and, at most, text. The one way anything written elsewhere gets on the page.
  function el(tag, cls = "", content = "") {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (content) node.textContent = content;
    return node;
  }
  // One of the app's own icons (common.js ICONS): fixed markup, picked by a name written in this file.
  function glyph(name) {
    const span = el("span", "lm-ico");
    if (Object.hasOwn(ICONS, name)) span.innerHTML = icon(name);
    return span;
  }
  function button(cls, label, name = "") {
    const b = el("button", cls);
    b.type = "button";
    const mark = name && glyph(name).firstChild;
    if (mark) b.append(mark);
    b.append(el("span", "", label));
    return b;
  }
  function spans(parent, parts) {
    for (const s of parts) {
      if (!s.style) parent.append(document.createTextNode(s.text));
      else parent.append(el({ code: "code", bold: "b", italic: "i", dim: "span" }[s.style], s.style === "dim" ? "lm-md-url" : "", s.text));
    }
    return parent;
  }
  function markdown(source) {
    const box = el("div", "lm-md");
    for (const b of parseMarkdown(source)) {
      if (b.type === "heading") box.append(spans(el(`h${b.level + 2}`), b.spans));
      else if (b.type === "para") box.append(spans(el("p"), b.spans));
      else if (b.type === "quote") box.append(spans(el("blockquote"), b.spans));
      else if (b.type === "code") box.append(el("pre", "", b.text || " "));
      else if (b.type === "rule") box.append(el("hr"));
      else if (b.type === "list") {
        const ul = el(b.ordered ? "ol" : "ul");
        for (const item of b.items) { const li = spans(el("li"), item.spans); if (item.depth) li.dataset.depth = String(item.depth); ul.append(li); }
        box.append(ul);
      } else if (b.type === "table") {
        const wrap = el("div", "lm-table-wrap"), table = el("table"), head = el("tr");
        for (const c of b.head) head.append(spans(el("th"), c));
        table.append(head);
        for (const r of b.rows) { const tr = el("tr"); for (const c of r) tr.append(spans(el("td"), c)); table.append(tr); }
        wrap.append(table); box.append(wrap);
      }
    }
    return box;
  }
  // A session's row, as the strip and three of the views show it: its state, its title, where it is.
  function sessionRow(s, { tag = "div", highlight = false } = {}) {
    const row = el(tag, `lm-sess ${s.status}${s.unheard ? " unheard" : ""}${highlight ? " on" : ""}`);
    if (tag === "button") row.type = "button";
    row.dataset.key = s.key;
    row.append(el("span", `lm-dot ${s.status}`));
    const name = el("span", "lm-sess-name");
    name.append(el("span", "lm-sess-title", s.title || t("liveMode.session.untitled")));
    const where = [s.project, s.computer].filter(Boolean).join(" · ");
    name.append(el("span", "lm-sess-sub", s.status === "waiting" && s.waitingFor ? s.waitingFor : s.detail || where));
    row.append(name);
    if (s.unheard) { const mark = el("span", "lm-unheard", t("liveMode.session.unheard")); row.append(mark); }
    row.append(el("span", `lm-sess-state ${s.status}`, t(`liveMode.session.${s.status}`)));
    return row;
  }

  const KIND = {
    session_list: ["stack", "liveMode.view.sessions"], answer_card: ["file", "liveMode.view.answer"], summary_card: ["book", "liveMode.view.summary"],
    choice: ["more", "liveMode.view.choice"], confirm: ["alert", "liveMode.view.confirm"], task_progress: ["pulse", "liveMode.view.progress"],
    diff_summary: ["branch", "liveMode.view.diff"], table: ["equal", "liveMode.view.table"], notice: ["alert", "liveMode.view.notice"]
  };

  // root: the element the cards go in. onAction({ viewId, action, value }): what the user did on a card.
  const ANSWERED_MS = 3000; // an answered confirm card stays this long
  function createStage(root, { onAction = () => {}, onChange = () => {} } = {}) {
    const cards = new Map(); // id -> { raw, view, el, local }
    let serial = 0;
    const act = (viewId, action, value = "") => { try { onAction({ viewId, action, value }); } catch { /* the page's own handler */ } };
    const pending = c => c.view.view === "confirm" && c.view.data.state === "pending" && !c.local.answer;
    // main's answer to a click: { ok, handled, error } (live-mode/index.js action()). Not done: ok false, or handled
    // false (nothing carried it out), or no answer at all.
    const accepted = r => isObj(r) && r.ok !== false && r.handled !== false;
    // A click main must accept (an option, Yes, No): the card shows it is on its way, and what it chose only once main
    // took it. A refusal puts the card back as it was, with the reason on it. An answer that comes after the card
    // went, or after it began to ask something else (its gen), changes nothing.
    function request(c, action, value, done) {
      if (c.local.busy) return;
      const id = c.view.id, gen = c.gen;
      c.local.busy = { action, value }; c.local.error = "";
      draw(c);
      let answer;
      try { answer = onAction({ viewId: id, action, value }); } catch { answer = null; }
      Promise.resolve(answer).catch(() => null).then(r => {
        if (cards.get(id) !== c || c.gen !== gen) return;
        c.local.busy = null;
        if (accepted(r)) done();
        else c.local.error = text(isObj(r) ? r.error : "", LIMITS.notice) || t("liveMode.card.refused");
        draw(c);
      });
    }
    // The reason a click was not taken, on the card itself.
    const refusal = c => (c.local.error ? el("p", "lm-card-error", c.local.error) : null);

    // The options of a question as buttons, each with its number; one answer, then they rest. While main has a click
    // to answer, they all rest and the one clicked says so.
    function optionList(v, c, choices, chosen) {
      const box = el("div", "lm-options"), busy = c.local.busy?.action === "choose" ? c.local.busy.value : "";
      if (busy) box.setAttribute("aria-busy", "true");
      choices.forEach((o, i) => {
        const b = el("button", `lm-option${o.id === chosen ? " on" : chosen ? " off" : ""}${o.id === busy ? " busy" : ""}`);
        b.type = "button"; b.disabled = Boolean(chosen || busy);
        b.dataset.option = o.id;
        b.append(el("kbd", "", String(i + 1)));
        const label = el("span", "lm-option-text");
        label.append(el("span", "lm-option-label", o.label));
        if (o.hint) label.append(el("span", "lm-option-hint", o.hint));
        b.append(label);
        if (o.id === chosen) b.append(glyph("check"));
        else if (o.id === busy) b.append(el("span", "spinner"));
        b.addEventListener("click", () => request(c, "choose", o.id, () => { c.local.chosen = o.id; }));
        box.append(b);
      });
      return box;
    }

    const BODY = {
      session_list(v, c, body) {
        if (!v.data.items.length) return body.append(el("p", "lm-none", t("liveMode.sessions.empty")));
        const rows = el("div", "lm-rows");
        for (const s of v.data.items) {
          const row = sessionRow(s, { tag: "button", highlight: s.key === v.props.highlight });
          row.addEventListener("click", () => act(v.id, "focus", s.key));
          rows.append(row);
        }
        body.append(rows);
      },
      answer_card(v, c, body, foot) {
        const where = [v.data.agent, v.data.project].filter(Boolean).join(" · ");
        if (where) body.append(el("p", "lm-source", where));
        if (!v.data.loaded) body.append(el("p", "lm-none", t("liveMode.answer.loading")));
        else if (v.data.markdown) body.append(markdown(v.data.markdown));
        else if (!v.data.question) body.append(el("p", "lm-none", t("liveMode.answer.none")));
        if (v.data.truncated) body.append(el("p", "lm-hint", t("liveMode.answer.truncated")));
        // What the session is asking, under what it said: its options answer as a question card's do.
        const q = v.data.question;
        if (q) {
          const ask = el("div", "lm-asked");
          ask.append(el("p", "lm-prompt", q.prompt));
          if (q.detail) ask.append(el("p", "lm-source", q.detail));
          if (q.options.length) {
            ask.append(optionList(v, c, q.options, c.local.chosen || ""));
            if (c.local.busy) ask.append(el("p", "lm-hint", t("liveMode.card.sending")));
          }
          const why = refusal(c);
          if (why) ask.append(why);
          body.append(ask);
        }
        const open = button("btn sm", t("liveMode.answer.open"), "open"), read = button("btn sm", t(v.data.reading ? "liveMode.answer.stop" : "liveMode.answer.read"), v.data.reading ? "stop" : "speaker");
        open.addEventListener("click", () => act(v.id, "open", v.props.sessionKey));
        read.addEventListener("click", () => act(v.id, v.data.reading ? "stop-reading" : "read", v.props.sessionKey));
        foot.append(open, read);
      },
      summary_card(v, c, body, foot) {
        body.append(markdown(v.props.markdown));
        for (const s of v.data.sessions) {
          const chip = button("lm-chip", s.title || s.project || s.key);
          chip.addEventListener("click", () => act(v.id, "open", s.key));
          foot.append(chip);
        }
      },
      choice(v, c, body) {
        if (v.data.session) body.append(el("p", "lm-source", [v.data.session.title, v.data.session.project].filter(Boolean).join(" · ")));
        body.append(el("p", "lm-prompt", v.props.prompt));
        const chosen = v.data.chosen || c.local.chosen || "";
        body.append(optionList(v, c, v.props.options, chosen), el("p", "lm-hint", t(c.local.busy ? "liveMode.card.sending" : chosen ? "liveMode.choice.chosen" : "liveMode.choice.hint")));
        const why = refusal(c);
        if (why) body.append(why);
      },
      confirm(v, c, body, foot) {
        body.append(el("p", "lm-prompt", v.data.text));
        if (v.data.detail) body.append(el("p", "lm-source", v.data.detail));
        const why = refusal(c);
        if (why) body.append(why);
        const state = v.data.state !== "pending" ? v.data.state : c.local.answer || "pending";
        if (state !== "pending") {
          // Answered (confirmed, cancelled, expired): the outcome shows for a moment, then the card goes - main takes
          // it off too (engine.js retire); this is for a page main's word does not reach.
          if (!c.retire) { c.retire = setTimeout(() => { if (cards.get(v.id) === c) remove(v.id); }, ANSWERED_MS); c.retire?.unref?.(); }
          return foot.append(el("span", `lm-result ${state}`, t(`liveMode.confirm.${state}`)));
        }
        const busy = c.local.busy?.action || "";
        const yes = button(`btn sm danger-solid${busy === "yes" ? " busy" : ""}`, t("liveMode.confirm.yes"), "check"), no = button(`btn sm${busy === "no" ? " busy" : ""}`, t("liveMode.confirm.no"));
        yes.disabled = no.disabled = Boolean(busy);
        yes.addEventListener("click", () => request(c, "yes", v.props.confirmationId, () => { c.local.answer = "granted"; }));
        no.addEventListener("click", () => request(c, "no", v.props.confirmationId, () => { c.local.answer = "cancelled"; }));
        foot.append(no, yes, el("span", "lm-hint", t(busy ? "liveMode.card.sending" : "liveMode.confirm.hint")));
      },
      task_progress(v, c, body) {
        const items = v.data.items, done = items.filter(s => s.status !== "busy" && s.status !== "waiting").length;
        if (!items.length) return body.append(el("p", "lm-none", t("liveMode.answer.loading")));
        const meter = el("div", "lm-meter"), fill = el("span");
        fill.style.width = `${Math.round((done / items.length) * 100)}%`;
        meter.append(fill);
        body.append(el("p", "lm-source", t("liveMode.progress.count", { done: I18N.formatNumber(done), total: I18N.formatNumber(items.length) })), meter);
        const rows = el("div", "lm-rows");
        for (const s of items) {
          const row = sessionRow(s);
          if (s.status === "busy") {
            const stop = button("btn sm ghost", t("liveMode.progress.cancel"), "stop");
            stop.addEventListener("click", () => act(v.id, "cancel", s.key));
            row.append(stop);
          }
          rows.append(row);
        }
        body.append(rows);
      },
      diff_summary(v, c, body, foot) {
        const d = v.data;
        const head = el("p", "lm-diff-head");
        head.append(el("b", "", d.project), el("span", "lm-source", [d.branch, t(v.props.scope === "staged" ? "liveMode.diff.scope.staged" : "liveMode.diff.scope.unstaged")].filter(Boolean).join(" · ")));
        body.append(head);
        if (!d.loaded) body.append(el("p", "lm-none", t("liveMode.answer.loading")));
        else if (!d.files.length) body.append(el("p", "lm-none", t("liveMode.diff.clean")));
        else {
          const total = el("p", "lm-diff-total");
          // The lines only when they were counted: "+0 −0" beside changed files would be a wrong word.
          total.append(el("span", "", tn("liveMode.diff.files", d.files.length + d.more)));
          if (d.added || d.removed) total.append(el("span", "lm-add", `+${I18N.formatNumber(d.added)}`), el("span", "lm-del", `−${I18N.formatNumber(d.removed)}`));
          const files = el("div", "lm-files");
          for (const f of d.files) {
            const row = el("div", "lm-file"), cut = f.path.lastIndexOf("/") + 1;
            const name = el("span", "lm-file-path");
            name.append(el("span", "lm-file-dir", f.path.slice(0, cut)), el("span", "", f.path.slice(cut)));
            row.append(el("span", "lm-file-status", f.status), name, el("span", "lm-add", f.added ? `+${f.added}` : ""), el("span", "lm-del", f.removed ? `−${f.removed}` : ""));
            files.append(row);
          }
          body.append(total, files);
          if (d.more) body.append(el("p", "lm-hint", t("liveMode.diff.more", { n: I18N.formatNumber(d.more) })));
        }
        const open = button("btn sm", t("liveMode.diff.open"), "branch");
        open.addEventListener("click", () => act(v.id, "open", v.props.project || v.props.sessionKey));
        foot.append(open);
      },
      table(v, c, body) {
        const wrap = el("div", "lm-table-wrap"), table = el("table"), head = el("tr");
        for (const col of v.props.columns) head.append(el("th", "", col.label));
        table.append(head);
        for (const r of v.props.rows) {
          const tr = el("tr");
          for (const cell of r.cells) tr.append(el("td", "", cell));
          if (r.id) {
            tr.className = "lm-row-link"; tr.tabIndex = 0; tr.setAttribute("role", "button");
            tr.addEventListener("click", () => act(v.id, "row", r.id));
            tr.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(v.id, "row", r.id); } });
          }
          table.append(tr);
        }
        wrap.append(table); body.append(wrap);
        if (v.props.more) body.append(el("p", "lm-hint", t("liveMode.table.more", { n: I18N.formatNumber(v.props.more) })));
      },
      notice(v, c, body) { body.append(el("p", "lm-notice-text", v.props.text)); }
    };

    function draw(c) {
      const v = c.view, [iconName, kindKey] = KIND[v.view];
      const card = c.el;
      card.className = `lm-card lm-${v.view.replace(/_/g, "-")}${v.view === "notice" ? ` ${v.props.tone}` : ""}${pending(c) ? " pending" : ""}`;
      card.replaceChildren();
      const head = el("header", "lm-card-head"), body = el("div", "lm-card-body"), foot = el("footer", "lm-card-foot");
      const title = v.props.title || (v.view === "answer_card" ? v.data.title : "");
      head.append(glyph(iconName), el("span", "lm-kind", t(kindKey)));
      if (title) head.append(el("span", "lm-card-title", title));
      const close = el("button", "icon-btn lm-dismiss");
      close.type = "button"; close.title = t("liveMode.view.dismiss"); close.setAttribute("aria-label", t("liveMode.view.dismiss"));
      close.append(glyph("x"));
      close.addEventListener("click", () => { remove(v.id); act(v.id, "dismiss", ""); });
      head.append(el("span", "grow"), close);
      BODY[v.view](v, c, body, foot);
      card.append(head, body);
      if (foot.childNodes.length) card.append(foot);
    }
    function remove(id) {
      const c = cards.get(id);
      if (!c) return;
      if (c.retire) { clearTimeout(c.retire); c.retire = null; }
      c.el.remove(); cards.delete(id); onChange(cards.size);
    }
    // mode "replace" (the default) clears the stage for the new card, "add" puts it on top of the others. A question
    // the app still waits on (a pending confirm) is never cleared by another card, only by its own answer or dismiss.
    function show(desc, mode = "replace") {
      const raw = isObj(desc) ? desc : {};
      const view = normalizeView(raw, `view-${++serial}`);
      if (!view) return null;
      const shown = cards.get(view.id);
      if (shown) { shown.raw = raw; shown.view = view; shown.local = {}; shown.gen++; draw(shown); return view.id; }
      if (mode !== "add") for (const [id, c] of [...cards]) if (!pending(c)) remove(id);
      // The same question asked again: the new card takes the old one's place, never a second one beside it.
      if (view.view === "confirm") for (const [id, c] of [...cards]) if (c.view.view === "confirm" && c.view.data.text === view.data.text) remove(id);
      const c = { raw, view, el: el("article"), local: {}, gen: 0 };
      c.el.dataset.id = view.id;
      cards.set(view.id, c);
      draw(c);
      root.prepend(c.el);
      const extra = [...cards.values()].filter(x => !pending(x) && x !== c);
      while (cards.size > LIMITS.stack && extra.length) remove(extra.shift().view.id);
      onChange(cards.size);
      return view.id;
    }
    function update(patch) {
      const c = cards.get(text(patch?.id, LIMITS.id));
      // An update of a card this page never saw (it joined late) is that card, whole.
      if (!c) return show(patch, "add");
      // Main sends the whole card each time (engine.js publicView): one with its view is the card as it is now, put in
      // place of what was shown - never merged into it, or a reused id would keep drawing the old kind of card and
      // its old props. A patch without a view (no sender of main's) names only what changed.
      const raw = typeof patch?.view === "string" ? patch : mergeView(c.raw, patch), view = normalizeView(raw);
      // What it became cannot be shown: the card goes rather than stay with what is no longer true.
      if (!view) { remove(c.view.id); return null; }
      // Another kind of card, or another question on it: what the user did on the old one (an option chosen, a click
      // on its way, a refusal) is not about this one.
      if (view.view !== c.view.view || identity(view) !== identity(c.view)) { c.local = {}; c.gen++; }
      c.raw = raw; c.view = view;
      if (view.view === "confirm" && view.data.state !== "pending") c.local = {};
      draw(c);
      return view.id;
    }
    // What a card asks, for the cards that ask something: a new one is a new question.
    function identity(v) {
      const q = v.view === "answer_card" ? v.data.question : v.view === "choice" ? { prompt: v.props.prompt, options: v.props.options, session: v.props.sessionKey } : null;
      if (v.view === "confirm") return v.props.confirmationId;
      if (v.view === "answer_card") return JSON.stringify([v.props.sessionKey, q && [q.prompt, q.options.map(o => [o.id, o.label])]]);
      return q ? JSON.stringify([q.prompt, q.options.map(o => [o.id, o.label]), q.session]) : "";
    }
    const dismiss = id => remove(text(isObj(id) ? id.id : id, LIMITS.id));
    function clear() { for (const id of [...cards.keys()]) remove(id); }

    return {
      show, update, dismiss, clear,
      // A `view` event of Contract 3: { op, view, mode? }.
      apply(ev) {
        if (ev?.op === "show") return show(ev.view, ev.mode || ev.view?.mode);
        if (ev?.op === "update") return update(ev.view);
        if (ev?.op === "dismiss") return dismiss(ev.view ?? ev.id);
        return null;
      },
      // The whole stage again from a snapshot, oldest first.
      reset(views) { clear(); for (const v of list(views)) show(v, "add"); },
      // The newest question still open answered by the number of its option (the keyboard's 1-6).
      pick(n) {
        const open = x => !x.local.chosen && (x.view.view === "choice" ? !x.view.data.chosen : x.view.view === "answer_card" && x.view.data.question?.options.length);
        const c = [...cards.values()].reverse().find(open);
        const b = c?.el.querySelectorAll(".lm-option")[n - 1];
        const usable = Boolean(b) && !b.disabled;
        if (usable) b.click();
        return usable;
      },
      get size() { return cards.size; }
    };
  }

  window.liveModeStage = { ...pure, createStage, el, glyph, sessionRow };
})();
