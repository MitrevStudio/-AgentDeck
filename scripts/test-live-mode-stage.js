// Live Mode's stage (src/live-mode-stage.js), the part with no DOM: what a view description from the `show` tool may
// hold before anything is drawn - known view names only, sizes capped, every value plain text - and the Markdown
// reader that turns an answer into a list of blocks. Also: every string the Live Mode view asks for exists in English
// and in Bulgarian, and the page never hands session or model text to an HTML sink. Plain Node: no Electron.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { VIEWS, LIMITS, normalizeView, mergeView, parseMarkdown } = require("../src/live-mode-stage");
const i18n = require("../src/i18n");

const src = f => fs.readFileSync(path.join(__dirname, "..", "src", f), "utf8");
const view = (name, props, data, id = "v1") => normalizeView({ id, view: name, props, data });
const plain = spans => spans.map(s => s.text).join("");

// ---------- the catalogue ----------
assert.deepEqual(VIEWS, ["session_list", "answer_card", "summary_card", "choice", "confirm", "task_progress", "diff_summary", "table", "notice"]);

// ---------- what is nothing ----------
for (const bad of [null, undefined, "notice", 7, [], {}, { view: "notice" }, { id: "a", view: "html", props: { html: "<b>x</b>" } },
  { id: "a", view: "Notice", props: { text: "x" } }, { id: "a", view: "constructor", props: {} }, { id: "a", view: "__proto__", props: {} },
  { id: "a", view: ["notice"], props: { text: "x" } }, { id: "a", view: "notice" }, { id: "a", view: "notice", props: { text: "   " } },
  { id: "a", view: "notice", props: "text" }, { id: { toString: () => "a" }, view: "notice", props: { text: "x" } }]) {
  assert.equal(normalizeView(bad), null, `nothing is drawn for ${JSON.stringify(bad)}`);
}
assert.equal(normalizeView({ view: "notice", props: { text: "x" } }, "view-1").id, "view-1", "a view with no id takes the one the stage gives it");
assert.equal(view("answer_card", {}), null, "an answer needs its session");
assert.equal(view("summary_card", { title: "Night run" }), null, "a summary needs its text");
assert.equal(view("choice", { prompt: "Which one?", options: [] }), null, "a question needs options");
assert.equal(view("choice", { options: [{ id: "a", label: "A" }] }), null, "and its prompt");
assert.equal(view("task_progress", {}), null);
assert.equal(view("diff_summary", {}), null);
assert.equal(view("table", { rows: [["a"]] }), null, "a table needs columns");

// ---------- text stays text ----------
const html = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
const notice = view("notice", { tone: "shout", text: `  ${html}\u0000\n second\tline ` });
assert.equal(notice.props.tone, "info", "an unknown tone is the plain one");
assert.equal(notice.props.text, `${html} second line`, "HTML is the characters it is written with, on one line, without control characters");
assert.equal(view("notice", { tone: "error", text: "x".repeat(900) }).props.text.length, LIMITS.notice);
assert.equal(view("notice", { text: 12 }).props.text, "12");
assert.equal(view("notice", { text: { toString: () => "<b>sneaky</b>" } }), null, "an object is not text");
assert.deepEqual(Object.keys(view("notice", { text: "x", html: "<b>", onclick: "y" }).props).sort(), ["text", "tone"], "only the view's own props survive");

// ---------- choice ----------
const choice = view("choice", { prompt: "Merge or rebase?", sessionKey: "|Claude:s1", options: [
  { label: "Merge" }, { id: "rebase", label: "Rebase", hint: "keeps the history straight" }, "Neither", { id: "rebase", label: "Twice" },
  { id: "x" }, null, { id: "e", label: "<i>Ask me later</i>" }, { label: "Six" }, { label: "Seven" }, { label: "Eight" }, { label: "Nine" }] }, { chosen: "nope" });
assert.deepEqual(choice.props.options.map(o => o.id), ["1", "rebase", "3", "e", "8", "9"], "an option with no id answers by its place; a repeated id and an empty label are dropped; six at most");
assert.equal(choice.props.options[1].hint, "keeps the history straight");
assert.equal(choice.props.options[3].label, "<i>Ask me later</i>");
assert.equal(choice.data.chosen, "", "an answer that is not one of the options is no answer");
assert.equal(view("choice", { prompt: "?", options: [{ id: "a", label: "A" }] }, { chosen: "a" }).data.chosen, "a");

// ---------- confirm: the app's words only ----------
assert.equal(view("confirm", { confirmationId: "c1", text: "Run the tests?" }), null, "the question of a confirm card is the app's (data), never the model's (props)");
const confirm = view("confirm", { confirmationId: "c1", text: "Run the tests?" }, { text: "Delete the session “Night run”?", state: "done" });
assert.equal(confirm.data.text, "Delete the session “Night run”?");
assert.equal(confirm.data.state, "pending", "an unknown state is still waiting");
assert.equal("text" in confirm.props, false);

// ---------- table ----------
const wide = view("table", { title: "Computers", columns: ["A", "B", "C", "D", "E", "F", "G", "H"],
  rows: Array.from({ length: 31 }, (_, i) => Array.from({ length: 9 }, (_c, j) => `${i}:${j}`)) });
assert.equal(wide.props.columns.length, 6, "six columns at most");
assert.equal(wide.props.rows.length, 20, "twenty rows at most");
assert.equal(wide.props.more, 11, "and the rest are counted");
assert.ok(wide.props.rows.every(r => r.cells.length === 6));
assert.equal(wide.props.rows[19].cells[5], "19:5");
const keyed = view("table", { columns: [{ key: "name", label: "Name" }, { key: "state" }], rows: [
  { id: "node-a", name: "StudioPc", state: "online", secret: "not a column" }, { name: "<b>WORK-02</b>" }, ["Pixel 8"], "bare", { id: 5, cells: ["x", { a: 1 }] }] });
assert.deepEqual(keyed.props.columns, [{ key: "name", label: "Name" }, { key: "state", label: "state" }]);
assert.deepEqual(keyed.props.rows, [{ id: "node-a", cells: ["StudioPc", "online"] }, { id: "", cells: ["<b>WORK-02</b>", ""] }, { id: "", cells: ["Pixel 8", ""] },
  { id: "", cells: ["bare", ""] }, { id: "5", cells: ["x", ""] }]);
assert.equal(view("table", { columns: ["A"], rows: [["old"]] }, { rows: [["live"]] }).props.rows[0].cells[0], "live", "the app's rows (data) come before the model's");

// ---------- the views the app fills ----------
const sessions = [{ key: "|Claude:s1", title: "Polish the manager UI", project: "agentdeck", agent: "Claude", status: "waiting", waitingFor: "Allow npm test?", unheard: true },
  { key: "node-a|Codex:s2", title: "Write the release notes", status: "exploded", unheard: "yes" }, { title: "no key" }, "text"];
const list = view("session_list", { filter: "everything", highlight: "|Claude:s1" }, { items: sessions });
assert.equal(list.props.filter, "all");
assert.deepEqual(list.data.items.map(s => [s.key, s.status, s.unheard]), [["|Claude:s1", "waiting", true], ["node-a|Codex:s2", "idle", false]]);
assert.equal(view("session_list", {}, { items: Array.from({ length: 80 }, (_, i) => ({ key: `k${i}` })) }).data.items.length, LIMITS.sessions);

const answer = view("answer_card", { sessionKey: "|Claude:s1" }, { title: "Polish the manager UI", markdown: "# Done\n\n<script>alert(1)</script>" });
assert.equal(answer.data.loaded, true);
assert.equal(answer.data.markdown, "# Done\n\n<script>alert(1)</script>", "an answer keeps its lines");
assert.equal(view("answer_card", { sessionKey: "|Claude:s1" }).data.loaded, false, "an answer the app has not filled in yet says so");
assert.equal(view("answer_card", { sessionKey: "|Claude:s1" }, { markdown: "y".repeat(90000) }).data.markdown.length, LIMITS.answer);
assert.equal(view("summary_card", { title: "Night run", markdown: "z".repeat(9000) }).props.markdown.length, LIMITS.summary);
// As main fills it (live-mode/engine.js): the session, its answer, and the question it waits on.
const filled = view("answer_card", { sessionKey: "node-a|Codex:s2" }, { session: sessions[0], answer: { markdown: "Done.", at: 1700000000000, truncated: true },
  question: { prompt: "Allow npm test?", detail: "<b>npm test</b>", options: [{ id: "1", label: "Yes" }, { id: "2", label: "No", hint: "and say why" }, { label: "" }] } });
assert.deepEqual([filled.data.title, filled.data.project, filled.data.agent, filled.data.markdown, filled.data.truncated, filled.data.loaded], ["Polish the manager UI", "agentdeck", "Claude", "Done.", true, true]);
assert.deepEqual(filled.data.question, { prompt: "Allow npm test?", detail: "<b>npm test</b>", options: [{ id: "1", label: "Yes", hint: "" }, { id: "2", label: "No", hint: "and say why" }] });
const unanswered = view("answer_card", { sessionKey: "|Claude:s1" }, { session: sessions[0], answer: null, question: null });
assert.deepEqual([unanswered.data.loaded, unanswered.data.markdown, unanswered.data.question], [true, "", null], "a session with no answer yet is not a card that loads for ever");
assert.equal(view("notice", { tone: "warning", text: "x" }).props.tone, "warn");
assert.equal(view("notice", { tone: "success", text: "x" }).props.tone, "success");
assert.equal(view("confirm", { confirmationId: "c1" }, { text: "Push agentdeck?", state: "confirmed" }).data.state, "granted");
assert.equal(view("confirm", { confirmationId: "c1" }, { text: "Push agentdeck?", state: "unknown" }).data.state, "expired", "a confirmation main no longer holds cannot be answered");
assert.equal(view("task_progress", { sessionKeys: ["|Claude:s1"] }, { sessions }).data.items.length, 2);
assert.equal(view("diff_summary", { sessionKey: "|Claude:s1" }, { session: sessions[0] }).data.project, "agentdeck");

const diff = view("diff_summary", { project: "agentdeck", scope: "everything" }, { branch: "feat/ui", files: [
  { path: "src/renderer.js", added: 12, removed: 3, status: "M" }, { path: "", added: 1 }, { path: "README.md", added: -4, removed: "x" }, "src/a.js"] });
assert.equal(diff.props.scope, "working");
assert.deepEqual(diff.data.files, [{ path: "src/renderer.js", added: 12, removed: 3, status: "M" }, { path: "README.md", added: 0, removed: 0, status: "" }]);
assert.deepEqual([diff.data.added, diff.data.removed, diff.data.more, diff.data.loaded], [12, 3, 0, true]);
const many = view("diff_summary", { sessionKey: "|Claude:s1" }, { files: Array.from({ length: 55 }, (_, i) => ({ path: `src/f${i}.js`, added: 1 })), more: 4 });
assert.deepEqual([many.data.files.length, many.data.more], [LIMITS.files, 19]);

const progress = view("task_progress", { sessionKeys: ["|Claude:s1", "|Claude:s1", 7, {}], title: "Tests in all three" }, { items: sessions });
assert.deepEqual(progress.props.sessionKeys, ["|Claude:s1", "7"]);
assert.equal(progress.data.items.length, 2);

// ---------- an update ----------
const raw = { id: "c1", view: "confirm", props: { confirmationId: "c1" }, data: { text: "Push agentdeck?" } };
const granted = normalizeView(mergeView(raw, { id: "c1", data: { state: "granted" } }));
assert.deepEqual([granted.data.text, granted.data.state], ["Push agentdeck?", "granted"], "an update changes what it names and keeps the rest");
assert.equal(normalizeView(mergeView(raw, { view: "notice", props: { text: "x" } })).view, "confirm", "an update does not turn a card into another view");

// ---------- Markdown ----------
const blocks = parseMarkdown(["# Result", "", "All **three** tests pass, see `npm test` and *the log*.", "second line", "",
  "- one", "- two with `code`", "  - nested", "", "1. first", "2) second", "", "> quoted", "", "```js", "const a = '<b>';", "**not bold**", "```", "", "---", "",
  "| File | Lines |", "| --- | ---: |", "| a.js | 12 |", "| b\\|c.js | 3 | extra |", "", "tail"].join("\r\n"));
assert.deepEqual(blocks.map(b => b.type), ["heading", "para", "list", "list", "quote", "code", "rule", "table", "para"]);
assert.equal(blocks[0].level, 1);
assert.deepEqual(blocks[1].spans, [{ text: "All " }, { text: "three", style: "bold" }, { text: " tests pass, see " }, { text: "npm test", style: "code" },
  { text: " and " }, { text: "the log", style: "italic" }, { text: ".\nsecond line" }]);
assert.deepEqual(blocks[2].items.map(i => [i.depth, plain(i.spans)]), [[0, "one"], [0, "two with code"], [1, "nested"]]);
assert.deepEqual([blocks[3].ordered, blocks[3].items.length], [true, 2]);
assert.equal(blocks[5].text, "const a = '<b>';\n**not bold**", "code is kept as written");
assert.deepEqual(blocks[7].head.map(plain), ["File", "Lines"]);
assert.deepEqual(blocks[7].rows.map(r => r.map(plain)), [["a.js", "12"], ["b|c.js", "3"]]);

// Links, images and HTML: nothing to click, nothing to load, nothing to run.
const risky = parseMarkdown('See [the docs](https://example.invalid/a?b=1 "title") and ![shot](https://example.invalid/pixel.png?d=secret) <a href="javascript:alert(1)">here</a> [x](javascript:alert(1))');
assert.deepEqual(risky.map(b => b.type), ["para"]);
assert.equal(plain(risky[0].spans), 'See the docs (https://example.invalid/a?b=1) and shot <a href="javascript:alert(1)">here</a> x (javascript:alert(1))');
assert.ok(risky[0].spans.every(s => [undefined, "dim"].includes(s.style)), "a link is its label and its address, as text");
assert.ok(!JSON.stringify(risky).includes("pixel.png"), "an image's address goes nowhere");
for (const b of parseMarkdown("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>")) assert.equal(b.type, "para");
const allowed = new Set(["heading", "para", "list", "quote", "code", "rule", "table"]);
const styles = new Set([undefined, "bold", "italic", "code", "dim"]);
const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { if ("style" in v) assert.ok(styles.has(v.style)); Object.values(v).forEach(walk); } };
for (const b of [...blocks, ...risky]) { assert.ok(allowed.has(b.type)); walk(b); }
assert.deepEqual(parseMarkdown(""), []);
assert.deepEqual(parseMarkdown(null), []);
assert.equal(plain(parseMarkdown("snake_case_name and 2 * 3 * 4 stay")[0].spans), "snake_case_name and 2 * 3 * 4 stay");
assert.equal(plain(parseMarkdown("`` Alt+` ``")[0].spans), "Alt+`");
assert.equal(parseMarkdown("```\nnever closed")[0].text, "never closed");

// ---------- the page: no HTML sink for what a session or the model wrote ----------
const stageText = src("live-mode-stage.js"), viewText = src("live-mode-view.js");
const sinks = text => [...text.replace(/\r/g, "").matchAll(/^.*(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|srcdoc|setHTML|createContextualFragment)\b.*$/gm)].map(m => m[0].trim());
assert.deepEqual(sinks(stageText), ["if (Object.hasOwn(ICONS, name)) span.innerHTML = icon(name);"], "the stage's one innerHTML is an icon of the app's own, by a known name");
assert.deepEqual(sinks(viewText).map(l => l.split("=")[0].trim()), ["entry.innerHTML", "view.innerHTML"], "the view's are its icon and its frame, built from the app's strings");
assert.ok(!/\b(?:img|iframe|a)\b["'`]/.test(stageText.replace(/el\("(?:article|aside)"/g, "")), "the stage makes no image, frame or link");
assert.ok(!/setAttribute\("(?:href|src|style|on\w+)"/.test(stageText + viewText));

// ---------- strings: English and Bulgarian ----------
const i18nText = src("i18n.js");
const used = new Set();
for (const text of [stageText, viewText, src("index.html"), src("keys-ui.js")]) {
  for (const m of text.matchAll(/["'`]((?:liveMode\.|keys\.liveMode)[\w.]*)["'`$]/g)) used.add(m[1]);
}
// Built from a state, a status or a scope at run time.
const STATES = ["off", "connecting", "reconnecting", "listening", "speaking", "working", "standby", "muted", "error", "unavailable"];
const built = { "liveMode.state.": STATES, "liveMode.hint.": STATES,
  "liveMode.session.": ["busy", "idle", "waiting", "done", "failed", "gone"], "liveMode.who.": ["user", "assistant"],
  "liveMode.activity.": ["running", "done", "failed", "needsConfirm"], "liveMode.confirm.": ["granted", "cancelled", "expired"],
  "liveMode.diff.scope.": ["working", "staged", "branch"], "liveMode.error.": ["noKey", "noAccess", "mic", "connection", "timeLimit"], "liveMode.phone.": ["on", "connecting", "standby", "away"] };
for (const [prefix, names] of Object.entries(built)) { used.delete(prefix); for (const n of names) used.add(prefix + n); }
used.delete("liveMode.diff.files"); used.add("liveMode.diff.files.one"); used.add("liveMode.diff.files.other");
// For the other parts of Live Mode (main's confirmations and announcements).
for (const k of ["deleteSession", "stopTerminal", "commit", "push", "pull", "deletePath", "forgetComputer", "approve", "quit", "installUpdate"]) used.add(`liveMode.confirm.${k}`);
used.add("liveMode.notice.answer"); used.add("liveMode.notice.waiting");
assert.ok(used.size > 90, "the view's strings were found");
for (const key of used) {
  assert.equal(i18nText.split(`"${key}":`).length - 1, 2, `${key}: one string in English and one in Bulgarian`);
  for (const lang of ["en", "bg"]) { i18n.setLanguage(lang); assert.notEqual(i18n.t(key), key, `${key} (${lang})`); }
}
// The strings main's side of Live Mode names (src/live-mode/, when it is there): each exists too.
const mainDir = path.join(__dirname, "..", "src", "live-mode");
const mainFiles = fs.existsSync(mainDir) ? fs.readdirSync(mainDir, { recursive: true }).filter(f => f.endsWith(".js")).map(f => path.join("live-mode", f)) : [];
const defined = new Set([...i18nText.matchAll(/"(liveMode\.[\w.]+)":/g)].map(m => m[1]));
for (const f of mainFiles) {
  for (const m of src(f).matchAll(/["'`](liveMode\.[\w.]*\w)["'`]/g)) assert.ok(defined.has(m[1]), `${m[1]} (${f}) has no string in src/i18n.js`);
}
// Every Live Mode string, whoever uses it: in both languages, with the same {placeholders}.
const holes = s => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(",");
for (const key of defined) {
  assert.equal(i18nText.split(`"${key}":`).length - 1, 2, `${key}: one string in English and one in Bulgarian`);
  i18n.setLanguage("en"); const en = i18n.t(key);
  i18n.setLanguage("bg"); const bg = i18n.t(key);
  assert.equal(holes(bg), holes(en), `${key}: the same placeholders in both languages`);
  assert.ok(!/[<>]/.test(en + bg), `${key}: no markup in a string`);
}
i18n.setLanguage("bg");
assert.equal(i18n.t("liveMode.confirm.deleteSession", { title: "Нощен цикъл", project: "demo" }), "Да изтрия ли сесията „Нощен цикъл“?");
i18n.setLanguage("en");
assert.equal(i18n.t("liveMode.confirm.stopTerminal", { name: "pwsh" }), "Stop the terminal “pwsh”? It ends for every device.");
assert.equal(i18n.tn("liveMode.diff.files", 1), "1 file");

console.log("live mode stage: ok");
