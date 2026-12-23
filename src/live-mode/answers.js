// What a session said, for Live Mode: the whole answer of its last turn (everything since the last prompt the user
// typed - not the preview's few messages), the question it waits on with its options when they can be known, and
// the same text made fit for speaking (speakable).
//
// Where it comes from:
//   - a session of this computer: its transcript (host/session-preview.js lastTurn) - Claude Code, Codex, OpenCode;
//   - a session of a paired computer: that computer's "sessions.preview" (mesh/serve.js), which gives at most 6
//     messages of at most 16000 characters and no tool calls - so a long turn comes without its start
//     (truncated: true) and a question comes as its `waitingFor` line only.
//
// The question (only while the session is "waiting", which only Claude Code reports):
//   - Claude Code's AskUserQuestion call is in the transcript with its questions and options: `question` and
//     `options` ([{ index, key, label, description }], key: the digit that picks it in Claude Code's list) are read
//     from there. Claude Code draws further choices of its own under them ("type something else"): not in the
//     transcript, so not here. With several questions in one call, or one that takes several answers, they are all
//     in ask.questions and `options` belongs to the first.
//   - a permission (a tool call with no result yet) gives the tool and what it would do (ask.tool, ask.detail);
//     a plan to approve (ExitPlanMode) gives the plan (ask.detail). The choices Claude Code draws for those are not
//     written anywhere but on the screen: options is null, ask.why says so. Nothing is scraped from the terminal.
//   - anything else, and every remote session: the `waitingFor` text alone, options null.
// ask.expect ({ waitingFor, statusAt }) is what input.js choose() takes to tell that the prompt it answers is still
// the one that was read out.
const { liveStatus } = require("../shared/live-status");
const { lastTurn } = require("../host/session-preview");
const { toRef } = require("./watcher");

const MAX = 20000;
const SPEAK_MAX = 4000;
const REMOTE_TEXT_MAX = 16000; // mesh/serve.js PREVIEW_TEXT_MAX
const DETAIL_MAX = 600;

const clip = (s, max) => (s.length > max ? `${s.slice(0, max)}…` : s);
const str = v => (typeof v === "string" ? v : "");

// ---------- speech ----------
const FILE_EXT = /\.[A-Za-z][A-Za-z0-9]{0,5}$/;
// A path said whole is noise: its last part is what the listener knows it by. Only what is surely a path - it
// starts at a drive, a root or the home, or ends in a file name with an extension; "and/or" stays.
function shortenPaths(s) {
  return s.replace(/(?<![\w/\\.:-])((?:[A-Za-z]:[\\/]|~[\\/]|\.{0,2}[\\/])?[\w.@+-]+(?:[\\/][\w.@+-]+)+)[\\/]?(?::\d+(?::\d+)?)?/g, (all, p) => {
    const dots = /\.+$/.exec(p)?.[0] || ""; // the sentence's own full stop
    if (dots) p = p.slice(0, -dots.length);
    const rooted = /^(?:[A-Za-z]:[\\/]|~[\\/]|\.{0,2}[\\/])/.test(p);
    const name = p.split(/[\\/]/).filter(Boolean).at(-1) || "";
    return name && (rooted || FILE_EXT.test(name)) ? name + dots : all;
  });
}
const endSentence = s => (/[.!?:;…]$/.test(s) ? s : `${s}.`);
const isTableRow = line => /^\s*\|.*\|\s*$/.test(line) || /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);

// Markdown, as the agents write it, to plain text for a voice: code blocks and tables are left out with a short
// word in their place, links become their text, headings and list items sentences, paths their last part.
// { max: characters, cut at a sentence's end; markers: { code, table } - the words left in place of those }.
function speakable(markdown, { max = SPEAK_MAX, markers = {} } = {}) {
  const code = markers.code ?? "code omitted", table = markers.table ?? "table omitted";
  const out = [];
  let fence = "", inTable = false;
  for (const raw of str(markdown).replace(/\r\n?/g, "\n").split("\n")) {
    const f = /^\s*(```+|~~~+)/.exec(raw);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = "";
      continue;
    }
    if (f) { fence = f[1]; out.push(`(${code})`); continue; }
    if (isTableRow(raw)) {
      if (!inTable) out.push(`(${table})`);
      inTable = true;
      continue;
    }
    inTable = false;
    let line = raw.trim();
    if (!line || /^([-*_])(\s*\1){2,}$/.test(line)) continue; // empty, a rule
    line = line.replace(/^>+\s*/, "");
    const block = /^(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d{1,3}[.)]\s+)/.exec(line);
    if (block) line = line.slice(block[0].length);
    line = line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
      .replace(/https?:\/\/([^\s/)>\]]+)[^\s)>\]]*?([.,;:!?]?)(?=[\s)>\]]|$)/g, "$1$2")
      .replace(/<\/?[A-Za-z][^>]*>/g, "")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
      .replace(/(?<![\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, "$1")
      .replace(/(?<![\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g, "$1")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/#+\s*$/, "");
    line = shortenPaths(line).replace(/\s+/g, " ").trim();
    if (!line) continue;
    out.push(block ? endSentence(line) : line);
  }
  // The same word twice in a row (two code blocks) is said once.
  const text = out.filter((x, i) => !(x === out[i - 1] && /^\(.*\)$/.test(x))).join(" ").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max), end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  return `${(end > max / 2 ? head.slice(0, end + 1) : head.slice(0, Math.max(0, head.lastIndexOf(" ")) || max)).trim()} …`;
}

// ---------- the question ----------
const WHY_SCREEN = "Claude Code draws the choices of this prompt on the screen only; they are not in its transcript.";
const WHY_REMOTE = "A paired computer sends the text the session waits for, not its tool calls.";
const WHY_NONE = "Nothing in the transcript tells what the session asks.";
// What a tool call would do, in a line.
function detailOf(input) {
  if (!input || typeof input !== "object") return "";
  for (const k of ["command", "file_path", "path", "notebook_path", "url", "pattern", "query", "description", "prompt", "plan"]) {
    if (typeof input[k] === "string" && input[k].trim()) return clip(input[k].trim(), DETAIL_MAX);
  }
  try { return clip(JSON.stringify(input), DETAIL_MAX); } catch { return ""; }
}
function questionsOf(input) {
  return (Array.isArray(input?.questions) ? input.questions : []).filter(q => q && typeof q.question === "string" && q.question.trim()).map(q => ({
    question: q.question.trim(), header: str(q.header), multiSelect: q.multiSelect === true,
    options: (Array.isArray(q.options) ? q.options : []).filter(o => o && typeof o.label === "string" && o.label.trim())
      .map((o, i) => ({ index: i + 1, key: String(i + 1), label: o.label.trim(), description: str(o.description).trim() }))
  }));
}
// pending: the tool calls with no result yet (lastTurn), or null when they cannot be read (a remote session);
// live: the session's live entry. -> { question, options, ask } - nothing unless the session is waiting.
function readQuestion(pending, live) {
  if (!live || live.status !== "waiting") return null;
  const waitingFor = str(live.waitingFor).trim();
  const expect = { waitingFor: str(live.waitingFor), statusAt: Number(live.statusAt) || 0 };
  const base = { kind: "unknown", tool: "", detail: "", questions: [], why: "", expect };
  if (!Array.isArray(pending)) return { question: waitingFor, options: null, ask: { ...base, why: WHY_REMOTE } };
  const asked = pending.findLast(c => c.name === "AskUserQuestion" && questionsOf(c.input).length);
  // A plain question only when nothing else is open beside it: with another tool call still without its result, the
  // prompt on the screen may be that call's permission, and an answer typed into it would approve it. The tools take
  // kind "question" as the one case where answering needs no yes of the user (tools/index.js approvalOf).
  if (asked && pending.some(c => c.name !== "AskUserQuestion")) return { question: waitingFor, options: null, ask: { ...base, why: WHY_SCREEN } };
  if (asked) {
    const questions = questionsOf(asked.input), q = questions[0];
    return { question: q.question, options: q.options.length ? q.options : null,
      ask: { ...base, kind: "question", tool: asked.name, questions, multiSelect: q.multiSelect, why: q.options.length ? "" : WHY_SCREEN } };
  }
  const plan = pending.findLast(c => c.name === "ExitPlanMode");
  if (plan) return { question: waitingFor, options: null, ask: { ...base, kind: "plan", tool: plan.name, detail: detailOf(plan.input), why: WHY_SCREEN } };
  // One call still open: that is the one asking. Several (parallel calls, some still running): the one the
  // waiting text names, else unknown.
  const named = pending.filter(c => c.name && waitingFor.toLowerCase().includes(c.name.toLowerCase()));
  const call = pending.length === 1 ? pending[0] : named.length === 1 ? named[0] : null;
  if (call) return { question: waitingFor || `${call.name}: ${detailOf(call.input)}`, options: null, ask: { ...base, kind: "permission", tool: call.name, detail: detailOf(call.input), why: WHY_SCREEN } };
  return { question: waitingFor, options: null, ask: { ...base, why: pending.length ? WHY_SCREEN : WHY_NONE } };
}

// ---------- the answer ----------
// host: host/index.js (sessions, findTranscript, liveSessions); links: mesh/links.js (call) - only for the sessions
// of paired computers.
function createAnswers({ host, links = null } = {}) {
  const localSession = (agent, id) => host.sessions?.get?.()?.sessions?.find(x => x.agent === agent && x.id === id)
    ?? { agent, id, file: agent === "Claude" ? host.findTranscript?.(id) || "" : "" };

  async function localTurn(r, max) {
    const [turn, live] = await Promise.all([
      lastTurn(localSession(r.agent, r.id), { openCodeDb: host.sessions?.OPENCODE_DB, max }),
      host.liveSessions().then(list => list.find(l => l.agent === r.agent && l.id === r.id) || null, () => null)
    ]);
    return { turn, live, pending: turn ? turn.pending : [] };
  }
  // The preview's messages back to the last prompt: the turn, as far as its window reaches.
  async function remoteTurn(r, max) {
    if (!links) throw new Error("No link to other computers.");
    const [pv, list] = await Promise.all([
      links.call(r.node, "sessions.preview", { agent: r.agent, id: r.id, textMax: REMOTE_TEXT_MAX }),
      links.call(r.node, "live.list").catch(() => [])
    ]);
    const live = (Array.isArray(list) ? list : []).find(l => l.agent === r.agent && l.id === r.id && !l.unlinked) || null;
    if (!pv || !Array.isArray(pv.messages)) return { turn: null, live, pending: null };
    const from = pv.messages.findLastIndex(m => m.role === "user");
    const said = pv.messages.slice(from + 1).filter(m => m.role === "assistant" && typeof m.text === "string");
    const turn = {
      at: said.at(-1)?.at || 0, prompt: from >= 0 ? str(pv.messages[from].text) : "", parts: said.map(m => m.text),
      cut: said.some(m => m.cut), more: from < 0 && (pv.more === true || pv.messages.length > 0)
    };
    // The newest is kept, as for a local one.
    let size = 0;
    for (let i = turn.parts.length - 1; i >= 0; i--) {
      const room = max - size;
      if (room <= 0) { turn.parts.splice(0, i + 1); turn.cut = true; break; }
      if (turn.parts[i].length > room) { turn.parts[i] = turn.parts[i].slice(-room); turn.cut = true; }
      size += turn.parts[i].length;
    }
    return { turn, live, pending: null };
  }

  // sessionRef: a watcher key ("<node>|<agent>:<id>") or { node?, agent, id }. max: characters of the answer kept
  // (the newest when it is longer). Resolves to
  //   { key, node, agent, id, status ("busy" | "idle" | "waiting" | "running" | "stopped"),
  //     markdown (the turn's texts, as written), text (speakable(markdown)), final (the last of those texts alone),
  //     parts (how many texts), prompt (what the user asked), at (ms, of the last text; 0: none),
  //     truncated (the answer is longer than what is here),
  //     question?, options?, ask? } - the last three only while the session waits on the user (above).
  // Throws when the session cannot be named or its computer cannot be asked.
  async function last(sessionRef, { max = MAX, speakMax = SPEAK_MAX, markers } = {}) {
    const r = toRef(sessionRef);
    if (!r) throw new Error("No such session.");
    const limit = Number.isInteger(max) && max > 0 ? max : MAX;
    const { turn, live, pending } = r.node ? await remoteTurn(r, limit) : await localTurn(r, limit);
    const parts = turn?.parts || [];
    const markdown = parts.join("\n\n");
    const q = readQuestion(pending, live);
    return {
      key: r.key, node: r.node, agent: r.agent, id: r.id, status: live ? liveStatus(live) || "running" : "stopped",
      markdown, text: speakable(markdown, { max: speakMax, markers }), final: parts.at(-1) || "", parts: parts.length,
      prompt: clip(str(turn?.prompt), DETAIL_MAX), at: turn?.at || 0, truncated: Boolean(turn && (turn.cut || turn.more)),
      ...(q || {})
    };
  }

  return { last, speakable };
}

module.exports = { createAnswers, speakable, readQuestion, MAX, SPEAK_MAX, REMOTE_TEXT_MAX };
