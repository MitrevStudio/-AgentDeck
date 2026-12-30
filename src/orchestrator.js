// The command centre: a Claude Code session of AgentDeck's own that takes what the user says (a voice command,
// voice/command-runner.js) or types (the edge menu's command field, or its own terminal) - "отвори DEMO и ми кажи
// колко тикета са отворени" - and does it with the tools AgentDeck serves it over MCP: the projects and sessions,
// starting a session on a prompt, typing into a running one, waiting for its answer and reading it, showing things
// in the window - on this computer and on the ones paired with it (the mesh). It runs in a terminal tab of its own in the "orchestrator" space (the card above the projects in the
// sidebar), in a folder of its own under userData with the CLAUDE.md written here; its transcript is the history,
// and the next start resumes it.
//
// MCP: Streamable HTTP on 127.0.0.1, JSON answers only (no event stream), behind a bearer token. Port and token are
// kept in orchestrator/mcp.json, which Claude Code reads through --mcp-config, so a session that outlived a restart
// of AgentDeck finds the server again on the same port. Any other MCP client given that address and token - a Claude
// Code session of the user that has the server added - gets the same tools; SERVER_INSTRUCTIONS tells it what they
// are for. main.js adds the server to Claude Code's user configuration on every start (claude-mcp.js).
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { isObj, normPath } = require("./shared/util");
const { liveStatus } = require("./shared/live-status");
const { createSendText, TEXT_MAX } = require("./host/send-text");

const SPACE = "orchestrator";
const SESSION_NAME = "AgentDeck";
const AGENTS = ["Claude", "Codex", "OpenCode"];
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 1024 * 1024;
const POLL_MS = 1500;
const READY_WAIT_MS = 45000;    // a Claude Code just started takes a while before it reads its input
const STARTED_WAIT_MS = 30000;  // for a new session to register itself (live.js)
const SETTLE_MS = 20000;        // a session idle this long after a wait began has nothing more to say
const STALE_MS = 6000;          // a "waiting" told this soon after an answer went in may be of before it
const DEFAULT_WAIT_S = 600, MAX_WAIT_S = 1800;
const ANSWER_WAIT_MS = 30 * 60 * 1000;
const NOTIFY_CHARS = 240;
const STATUSES = ["working", "idle", "waiting", "stopped"];
// What the command centre does only once the user allows it in its terminal (Claude Code asks): it acts on every
// paired computer, and what a session or a file says must not be enough to end work or carry files around.
const ASKED = new Set(["stop_session", "copy_file"]);
const FILES_LISTED = 200;
const FILE_TEXT_MAX = 256 * 1024;
const TAIL_BYTES = 256 * 1024; // of a transcript, for what a waiting session waits on (one files.read piece)
// What the server says of itself to whoever connects (MCP "instructions"): a session that is not the command centre
// has no CLAUDE.md of it.
const SERVER_INSTRUCTIONS = "AgentDeck is the user's launcher for AI coding sessions (Claude Code, Codex, OpenCode) on this computer and "
  + "on the computers paired with it. Through these tools you can see the computers, their projects and their sessions "
  + "(list_computers, list_projects, list_sessions - with status \"waiting\": those blocked on the user and on what), read what a "
  + "session last said (read_session), start a session of any agent on a prompt (start_session), type into a running one or answer "
  + "what it waits for (send_to_session), wait for its answer (wait_for_session), end one (stop_session), and look at a computer's "
  + "files, read a text file there and copy a file or folder between two computers - a picture from another computer "
  + "is copied to this one and opened here (list_files, read_file, copy_file). Use "
  + "them when the user asks about, or wants something done in, a session, a project or a computer other than your own - "
  + "\"see how X is going on <computer>\". Starting, stopping or typing into a session, and copying a file, acts in the user's name: only when they asked for it, "
  + "and a waiting session is answered only with what the user said to answer - say what it waits for and ask them first.";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const str = (v, max = 4000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
// A path as it was given: a name may end in a space, and a cut one would be another file's.
const pathArg = v => (typeof v === "string" && v.length <= 4096 ? v : "");
const clampInt = (v, min, max, fallback) => (Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
const iso = ms => (ms ? new Date(ms).toISOString() : null);
const clip = (s, n) => { const f = String(s ?? "").replace(/\s+/g, " ").trim(); return f.length > n ? f.slice(0, n - 1) + "…" : f; };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
// What a waiting Claude session waits on, read from the end of its transcript: the tool calls of its turn that have
// no result yet - a question with its options (AskUserQuestion), or a tool whose use needs the user's leave. The
// live status says only that it waits ("input needed"), and the messages hold no tool calls.
function pendingFrom(tail) {
  const uses = new Map();
  for (const line of String(tail).split("\n")) {
    if (!line.includes("\"type\":\"user\"") && !line.includes("\"tool_use\"")) continue;
    let x;
    try { x = JSON.parse(line); } catch { continue; } // the first line of a tail is rarely whole
    const c = x?.message?.content;
    if (x?.type === "user" && !(Array.isArray(c) && c.some(b => b?.type === "tool_result"))) { uses.clear(); continue; } // a new prompt: a new turn
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type === "tool_use" && x.type === "assistant" && typeof b.id === "string") uses.set(b.id, b);
      else if (b?.type === "tool_result") uses.delete(b.tool_use_id);
    }
  }
  return [...uses.values()].slice(-3).map(b => (b.name === "AskUserQuestion" && Array.isArray(b.input?.questions)
    ? { asks: b.input.questions.slice(0, 4).map(q => ({ question: clip(q?.question, 500), options: (Array.isArray(q?.options) ? q.options : []).slice(0, 8).map((o, i) => `${i + 1}. ${clip(o?.label, 120)}`), severalAllowed: q?.multiSelect === true || undefined })) }
    : { wantsToUse: String(b.name || ""), with: clip(JSON.stringify(b.input ?? {}), 600) }));
}
// A promise of the first truthy answer of `check` (asked every POLL_MS), or null once `ms` passed.
async function waitFor(check, ms) {
  const from = Date.now();
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() - from > ms) return null;
    await sleep(POLL_MS);
  }
}

// What the orchestrator is told (its CLAUDE.md). Rewritten on every start, so it follows the app.
function instructions() {
  return `# AgentDeck command centre

You are the command centre of AgentDeck, a Windows launcher for AI coding sessions (Claude Code, Codex, OpenCode).
The user talks to you by voice (a raw speech-to-text transcript, in Bulgarian, English or both, with names possibly
misheard) or by typing. You do not do the work yourself: you open projects, start sessions on a prompt, type into
running sessions, wait for their answers and report back - all through the \`agentdeck\` tools.

## How to act

- Answer in the language the user used. Be brief: what you did, and what came back. No preamble, no sign-off.
- Find the project the user names with list_projects. Speech recognition misspells names: pick the closest one.
  When two fit about equally, ask which.
- The projects and sessions of the computers paired with this one are in the same lists, each with its computer.
  The user names a computer ("on the laptop", "на лаптопа") when they mean one: list_computers has the names, and
  the tools take it as \`computer\`. A project named without one is this computer's when it has it. An offline
  computer cannot be reached: say so.
- "Open X and tell me ...", "ask X ...": start_session in X with a clear prompt in the user's language that asks for
  a concise answer, then wait_for_session and report the answer in your own words, short. Pass the user's request on
  faithfully; do not add tasks of your own.
- "Open X and do ...": start_session in X with the task as the user said it (cleaned up, not reworded), then tell the
  user it runs. Wait for it only when the user wants the result.
- "Open the session about ...", "continue ...": list_sessions in that project, then show_session for one that runs,
  or send_to_session for one open in an AgentDeck tab. A stopped session cannot be continued from here: say so, and
  offer a new session.
- A session that waits on the user (status "waiting") needs them, not you: say what it waits for (\`pending\`: the
  question and its numbered options, or the tool it wants to use), or show_session. "What is waiting?": list_sessions with status "waiting", then a
  short numbered summary. Answer one with send_to_session only with what the user told you to answer.
- A file from one computer to another: list_files to find it when the path is not whole, then copy_file. It
  only copies: a file to be moved is copied, then a session on its computer removes the original. What a text file says: read_file.
- stop_session only when the user said to stop that session.
- Only session ids and project paths the tools returned exist; never make one up. Never start a session in a project
  the user did not name.
- You have no shell and no file tools on purpose: delegate to a session.
`;
}

// The project named or pointed at; the names may come misspelled from speech recognition, so a part of one counts.
// opts: norm(path); isOwn(cwd) - a folder left out; node - "" (the default) for this computer's projects, a node id for
// the projects of that computer as the registry lists them (their paths are compared as written there).
function resolveProjectIn(data, text, { norm, isOwn = () => false, node = "" } = {}) {
  const q = str(text, 1000);
  if (!q) throw new Error("project is required: a name or a path from list_projects");
  const projects = (data.registry?.projects || []).filter(p => (node ? p.node === node : !p.node && !isOwn(p.path)));
  const low = q.toLowerCase();
  const same = node ? (x, y) => normPath(x) === normPath(y) : (x, y) => norm(x) === norm(y);
  // Another computer's path is in its own syntax (C:\work\app or /home/x/app): its last folder by either separator.
  const base = p => (node ? String(p.path).split(/[\\/]/).filter(Boolean).at(-1) || "" : path.basename(p.path)).toLowerCase();
  const tries = [
    p => same(p.path, q),
    p => p.name.toLowerCase() === low,
    p => base(p) === low,
    p => p.name.toLowerCase().includes(low) || base(p).includes(low)
  ];
  for (const fits of tries) {
    const hits = projects.filter(fits);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`Several projects match "${q}": ${hits.map(p => `${p.name} (${p.path})`).join(", ")}. Pass the path.`);
  }
  throw new Error(`No project matches "${q}". Use list_projects and pass a name or a path from it.`);
}

// The command centre's tools, for whoever serves them: the MCP server below, and Live Mode (live-mode/tools), which
// calls some of them in-process. deps: liveSessions(); findTranscript(id); data(); preview(session, opts); norm(path);
// launchNew(agent, cwd, prompt); focusSession({agent, id}); showSpace(key); isOwn(cwd) - the command centre's own
// folder, left out of everything; sendText: { tabOfSession, typeLine } (host/send-text.js). For the paired computers
// and files as well: those createOrchestrator names below; without computers() the tools know this computer only and
// name none in their answers (Live Mode reaches the others its own way: live-mode/remote.js).
// -> { tools: [{ name, description, inputSchema, run }], and the parts by name }.
function createCentreTools(deps) {
  const isOwn = cwd => Boolean(deps.isOwn?.(cwd));
  const tabOf = id => deps.sendText.tabOfSession(id), typeLine = (id, line) => deps.sendText.typeLine(id, line);
  const on = place => (deps.computers ? { computer: place.name } : {});
  const inFolder = (cwd, n) => typeof cwd === "string" && (deps.norm(cwd) === n || deps.norm(cwd).startsWith(n + "/"));
  // A session whose subagent still works is working, though its own turn is over (shared/live-status.js).
  const statusOf = l => { const s = liveStatus(l); return !l ? "stopped" : s === "busy" ? "working" : s === "idle" ? "idle" : s === "waiting" ? "waiting" : "starting"; };
  // The computers the tools reach: this one (node "": its own scan and live sessions) and the paired ones
  // (deps.computers(): the last list and live status each sent over the mesh, kept in main.js). A paired computer's
  // projects are those the registry here keeps of it (mesh/projects.js): named, and removed, as the user sees them.
  // Its live list (host/index.js liveAgents) also holds stand-ins for agent terminals without a session yet
  // (`unlinked`): no sessions, so the tools pass them by.
  // When each session was last typed into from here: a status told right after is of before the answer (a paired
  // computer's arrives up to a few seconds late), and a command just allowed has no result in the transcript yet, so
  // it looks like the question it was a moment ago.
  const sentAt = new Map();
  const justSent = id => Date.now() - (sentAt.get(id) || 0) < STALE_MS;
  const sent = id => { sentAt.delete(id); sentAt.set(id, Date.now()); if (sentAt.size > 200) sentAt.delete(sentAt.keys().next().value); };
  const NO_DATA = { registry: { projects: [] }, sessions: [] };
  const others = () => (deps.computers?.() || []).map(c => ({ node: c.id, name: String(c.name || c.id.slice(0, 8)), online: Boolean(c.online),
    data: isObj(c.data) ? c.data : NO_DATA, live: (Array.isArray(c.live) ? c.live : []).filter(l => isObj(l) && !l.unlinked) }));
  const liveIn = async node => (node === "" ? deps.liveSessions() : others().find(c => c.node === node)?.live || []);
  const onlineNow = node => node === "" || Boolean(others().find(c => c.node === node)?.online);
  const mine = (node, cwd) => node === "" && isOwn(cwd); // the command centre's own folder and session
  async function places() {
    const [data, live] = await Promise.all([deps.data(), deps.liveSessions()]);
    const registry = data.registry?.projects || [];
    return [{ node: "", name: deps.selfName?.() || "this computer", online: true, data, live }, ...others()].map(c => ({ ...c,
      sessions: Array.isArray(c.data.sessions) ? c.data.sessions : [],
      projects: registry.filter(p => (p.node || "") === c.node && !mine(c.node, p.path)) }));
  }
  const projectOf = (place, cwd) => place.projects.filter(p => inFolder(cwd, deps.norm(p.path))).sort((a, b) => b.path.length - a.path.length)[0] || null;
  // The computer named ("here" and this computer's own name: this one), or null when none was.
  function resolveComputer(all, text) {
    const q = str(text, 200), low = q.toLowerCase();
    if (!q) return null;
    if (["here", "this", "this computer", "local", all[0].name.toLowerCase()].includes(low)) return all[0];
    for (const fits of [c => c.name.toLowerCase() === low || c.node === q, c => c.name.toLowerCase().includes(low)]) {
      const hits = all.slice(1).filter(fits);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`Several computers match "${q}": ${hits.map(c => c.name).join(", ")}.`);
    }
    throw new Error(`No computer matches "${q}". Use list_computers and pass a name from it.`);
  }
  // The project named or pointed at, with its computer (`place`); the names may come misspelled from speech
  // recognition, so a part of one counts. With no computer named, a project here goes before its namesakes elsewhere.
  function resolveProject(all, text, computer) {
    const q = str(text, 1000);
    if (!q) throw new Error("project is required: a name or a path from list_projects");
    const c = resolveComputer(all, computer);
    const projects = (c ? [c] : all).flatMap(place => place.projects.map(p => ({ ...p, place })));
    const low = q.toLowerCase();
    const label = p => `${p.name} (${p.path}${p.place.node ? ` on ${p.place.name}` : ""})`;
    // A path may be another computer's, in its own syntax: its last folder by either separator.
    const base = p => (String(p.path).split(/[\\/]/).filter(Boolean).at(-1) || "").toLowerCase();
    const tries = [
      p => deps.norm(p.path) === deps.norm(q),
      p => p.name.toLowerCase() === low,
      p => base(p) === low,
      p => p.name.toLowerCase().includes(low) || base(p).includes(low)
    ];
    for (const fits of tries) {
      let hits = projects.filter(fits);
      if (hits.length > 1 && hits.filter(p => !p.place.node).length === 1) hits = hits.filter(p => !p.place.node);
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) throw new Error(`Several projects match "${q}": ${hits.map(label).join(", ")}. Pass the path${c ? "" : " and the computer"}.`);
    }
    throw new Error(`No project matches "${q}"${c ? ` on ${c.name}` : ""}. Use list_projects and pass a name or a path from it.`);
  }
  // The session and the computer it is on: this one first, then the paired ones as they last listed theirs.
  async function locate(id, computer) {
    if (!id) throw new Error("session is required: a sessionId from list_sessions or start_session");
    const every = await places(), c = resolveComputer(every, computer);
    const all = c ? [c] : every;
    for (const place of all) {
      const s = place.sessions.find(x => x.id === id);
      if (s) return { place, s };
      const l = place.live.find(x => x.id === id);
      if (l) return { place, s: { agent: l.agent, id, cwd: l.cwd, file: place.node ? "" : deps.findTranscript(id) } };
    }
    const file = all[0].node ? "" : deps.findTranscript(id);
    if (file) return { place: all[0], s: { agent: "Claude", id, cwd: "", file } };
    throw new Error(`No session ${id}${c ? ` on ${c.name}` : ""}.`);
  }
  // The end of a session's transcript, here or on its computer (its files.*: one piece, the last); "" when it cannot
  // be read. Then what the session waits on (pendingFrom).
  async function transcriptTail(place, s) {
    const file = s.file || (place.node ? "" : deps.findTranscript(s.id));
    if (!file) return "";
    try {
      if (place.node) {
        const st = await deps.fileCall(place.node, "stat", { path: file });
        const pos = Math.max(0, st.size - TAIL_BYTES);
        const piece = await deps.fileCall(place.node, "read", { path: file, pos, len: st.size - pos, size: st.size, mtime: st.mtime });
        return Buffer.from(String(piece?.data || ""), "base64").toString("utf8");
      }
      const fh = await fs.promises.open(file, "r");
      try {
        const size = (await fh.stat()).size, pos = Math.max(0, size - TAIL_BYTES);
        const buf = Buffer.alloc(size - pos);
        await fh.read(buf, 0, buf.length, pos);
        return buf.toString("utf8");
      } finally { await fh.close(); }
    } catch { return ""; }
  }
  const pendingOf = async (place, s, l) => {
    if (l?.status !== "waiting" || s.agent !== "Claude" || !onlineNow(place.node)) return undefined;
    const p = pendingFrom(await transcriptTail(place, s));
    return p.length ? p : undefined;
  };
  const offline = place => new Error(`${place.name} is offline: its sessions cannot be reached now.`);

  async function listComputers() {
    return (await places()).map(c => ({ name: c.name, here: c.node === "", online: c.online, projects: c.projects.length,
      running: c.online ? c.live.filter(l => !mine(c.node, l.cwd)).length : 0 }));
  }
  async function listProjects({ computer } = {}) {
    const all = await places();
    const c = resolveComputer(all, computer);
    return (c ? [c] : all).flatMap(place => place.projects.map(p => {
      const n = deps.norm(p.path);
      const sessions = place.sessions.filter(s => inFolder(s.cwd, n));
      return { name: p.name, path: p.path, ...(deps.computers ? { computer: place.name, online: place.online } : {}), sessions: sessions.length,
        lastActivity: iso(Math.max(0, ...sessions.map(s => s.updatedAt || 0))),
        running: place.online ? place.live.filter(l => inFolder(l.cwd, n)).length : 0 };
    }));
  }
  async function listSessions({ project, computer, status, limit }) {
    const all = await places();
    const p = project ? resolveProject(all, project, computer) : null;
    const c = p ? p.place : resolveComputer(all, computer);
    const n = p ? deps.norm(p.path) : "";
    const rows = (c ? [c] : all).flatMap(place => {
      const liveBy = new Map(place.live.map(l => [l.id, l]));
      const known = new Set(place.sessions.map(s => s.id));
      // Running without a transcript yet: nothing sent so far.
      const fresh = place.live.filter(l => !known.has(l.id)).map(l => ({ agent: l.agent, id: l.id, cwd: l.cwd, title: "", prompt: "", updatedAt: l.startedAt }));
      return [...place.sessions, ...fresh].filter(s => !mine(place.node, s.cwd) && (!n || inFolder(s.cwd, n))).map(s => ({ s, place, l: liveBy.get(s.id) }));
    });
    const stateOf = ({ place, l }) => (place.online ? statusOf(l) : "offline");
    return Promise.all(rows.filter(r => !STATUSES.includes(status) || stateOf(r) === status)
      .sort((a, b) => (b.s.updatedAt || 0) - (a.s.updatedAt || 0)).slice(0, clampInt(limit, 1, 50, 15)).map(async ({ s, place, l }) => ({
        sessionId: s.id, agent: s.agent, ...on(place), project: projectOf(place, s.cwd)?.name || null, folder: s.cwd || null,
        title: s.title || "(new, nothing sent yet)", firstPrompt: clip(s.prompt, 160) || null, lastActivity: iso(s.updatedAt),
        status: stateOf({ place, l }), waitingFor: (place.online && l?.status === "waiting" && l.waitingFor) || undefined,
        // Asked for by name: what each waits on, as its transcript has it.
        pending: status === "waiting" ? await pendingOf(place, s, l) : undefined,
        inAgentDeckTab: place.node ? Boolean(place.online && l?.term) : Boolean(tabOf(s.id))
      })));
  }
  async function startSession({ project, computer, prompt, agent }) {
    const p = resolveProject(await places(), project, computer);
    const { node } = p.place;
    const a = AGENTS.includes(agent) ? agent : "Claude";
    const text = str(prompt, TEXT_MAX);
    if (!text) throw new Error("prompt is required");
    const since = Date.now();
    const before = new Set((await liveIn(node)).map(x => x.id));
    // On another computer the terminal opens there (mesh/serve.js terminals.open) and shows in a pane here.
    let term = "";
    if (node) {
      if (!onlineNow(node)) throw offline(p.place);
      term = await deps.remoteLaunch(node, { cwd: p.path, kind: "prompt", agent: a, prompt: text });
    } else {
      await deps.launchNew(a, p.path, text);
    }
    // Codex and OpenCode register once they work on the prompt (codex-live.js, opencode-live.js).
    const l = await waitFor(async () => (await liveIn(node)).find(x => x.agent === a && (node ? x.term === term : !before.has(x.id) && inFolder(x.cwd, deps.norm(p.path)) && x.startedAt >= since - 5000)), STARTED_WAIT_MS);
    return { started: true, agent: a, project: p.name, ...on(p.place), sessionId: l?.id || null,
      note: l ? "wait_for_session with this sessionId brings its answer." : "The session has not registered yet; list_sessions will show it." };
  }
  // The session ends, its conversation stays: the terminal it runs in is closed on its computer; one that runs
  // outside AgentDeck's terminals is ended as the window's "Stop" ends it (host/launch.js stopSession: Claude only).
  async function stopSession({ session, computer }) {
    const id = str(session, 200);
    const { place, s } = await locate(id, computer);
    if (mine(place.node, s.cwd)) throw new Error("That is the command centre itself.");
    if (!onlineNow(place.node)) throw offline(place);
    const l = (await liveIn(place.node)).find(x => x.id === id);
    const term = place.node ? l?.term : tabOf(id)?.id;
    if (!l && !term) return { stopped: false, sessionId: id, computer: place.name, reason: "It is not running." };
    try {
      if (term) await deps.stopTerminal(term, id); else await deps.stopSession(place.node, s.agent, id);
    } catch (e) {
      throw e?.code === "stopUnsupported" ? new Error(`A ${s.agent} session outside AgentDeck's terminals cannot be stopped from here.`) : new Error(e?.message || e?.code || String(e));
    }
    return { stopped: true, sessionId: id, computer: place.name, note: "Its conversation stays and can be resumed by the user." };
  }
  // ---------- files, on any computer and between two (file-transfers.js) ----------
  // A text file's content, whole or not at all: a picture or another binary is one to copy (copy_file).
  async function readFile({ computer, path: file }) {
    const all = await places();
    const c = resolveComputer(all, computer) || all[0];
    const p = pathArg(file);
    if (!p.trim()) throw new Error("path is required: a whole path, as list_files gives it");
    if (!onlineNow(c.node)) throw offline(c);
    let buf;
    try { buf = await deps.fileRead(c.node, p, FILE_TEXT_MAX); } catch (e) {
      throw e?.code === "tooBig" ? new Error(`The file is over ${FILE_TEXT_MAX / 1024} KB: copy_file it instead.`) : e?.code === "notFile" ? new Error("That is a folder: list_files.") : e;
    }
    if (buf.includes(0)) throw new Error("Not a text file: copy_file it to this computer and open the copy.");
    return { computer: c.name, path: p, bytes: buf.length, text: buf.toString("utf8") };
  }
  async function listFiles({ computer, path: dir, filter, after }) {
    const all = await places();
    const c = resolveComputer(all, computer) || all[0];
    if (!onlineNow(c.node)) throw offline(c);
    const r = await deps.fileCall(c.node, "list", { path: pathArg(dir), limit: FILES_LISTED, ...(str(filter, 200) ? { filter: str(filter, 200) } : {}), ...(str(after, 600) ? { after: str(after, 600) } : {}) });
    return { computer: c.name, path: r.path || "(the drives)", parent: r.parent ?? undefined, home: r.home || undefined, next: r.next || undefined,
      entries: (r.entries || []).map(e => ({ name: e.name, folder: e.dir || undefined, size: e.dir ? undefined : e.size, modified: iso(e.mtime) || undefined })) };
  }
  // A file or a folder of one computer into a folder of another, through this one; nothing is written over (a taken
  // name gets " (2)") and nothing is taken away: what is checked here and deleted there a moment later may have
  // changed in between, so a source is never deleted from here.
  async function copyFile({ from_computer, path: file, to_computer, folder, timeoutSeconds }) {
    const all = await places();
    const src = resolveComputer(all, from_computer) || all[0], dst = resolveComputer(all, to_computer) || all[0];
    const from = pathArg(file), into = pathArg(folder);
    if (!from.trim() || !into.trim()) throw new Error("path and folder are required: whole paths, as list_files gives them");
    if (src.node === dst.node) throw new Error(`Both are ${src.name}: copying inside one computer is a task for a session there.`);
    for (const c of [src, dst]) if (!onlineNow(c.node)) throw offline(c);
    const id = (await deps.fileSend({ node: src.node, path: from }, { node: dst.node, folder: into })).id;
    const limit = clampInt(timeoutSeconds, 5, MAX_WAIT_S, DEFAULT_WAIT_S) * 1000;
    const row = await waitFor(() => { const r = deps.fileRows().find(x => x.id === id); return !r || !["queued", "running"].includes(r.state) ? r || { state: "unknown" } : null; }, limit);
    const out = r => ({ state: r.state, from: `${src.name}: ${from}`, to: r.path ? `${dst.name}: ${r.path}` : dst.name, bytes: r.bytes, files: r.count || undefined, skipped: r.skipped || undefined });
    if (!row) return { ...out(deps.fileRows().find(x => x.id === id) || {}), state: "running", timedOut: true, note: "Still copying; it goes on in AgentDeck's Files queue." };
    if (row.state !== "done") return { ...out(row), error: row.error || undefined, failedOn: row.failedAt === "from" ? src.name : row.failedAt === "to" ? dst.name : undefined };
    return out(row);
  }
  async function sendToSession({ session, computer, text }) {
    const id = str(session, 200), line = str(text, TEXT_MAX).replace(/\s*\n\s*/g, " ").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    if (!line) throw new Error("text is required");
    const tab = resolveComputer(await places(), computer)?.node ? null : tabOf(id);
    const TAKEN = "The prompt it waited on took the answer as typed; wait_for_session brings what follows.";
    if (tab) {
      const how = await typeLine(tab.id, line);
      sent(id);
      return { sent: true, sessionId: id, note: how === "taken" ? TAKEN : "wait_for_session brings the answer." };
    }
    const place = await locate(id, computer).then(x => x.place, () => null);
    if (!place?.node) throw new Error("That session is not open in an AgentDeck tab, so nothing can be typed into it. Running elsewhere: ask the user to move it here; stopped: start_session with a new prompt.");
    // On another computer: typed there by its own AgentDeck (mesh/serve.js terminals.send), into the terminal the
    // session runs in.
    if (!onlineNow(place.node)) throw offline(place);
    const l = (await liveIn(place.node)).find(x => x.id === id);
    if (!l?.term) throw new Error(`That session does not run in an AgentDeck terminal on ${place.name}, so nothing can be typed into it. Stopped: start_session with a new prompt.`);
    try {
      await deps.remoteCall(place.node, "terminals.send", { id: l.term, text: line, session: id });
      sent(id);
    } catch (e) {
      // An AgentDeck there that does not know yet that a choice takes its answer without Enter (host/send-text.js)
      // says the agent stopped, where it most likely went on working: said as it is, not as sent for sure.
      if (e?.code === "agentStopped" && l.status === "waiting" && /^[1-9]$/.test(line)) { sent(id); return { sent: true, unconfirmed: true, sessionId: id, computer: place.name, note: "The AgentDeck on that computer is older and could not confirm that the prompt took the answer; wait_for_session or read_session shows whether it did." }; }
      throw e?.code === "agentNotReady" ? new Error("The agent is not ready (it still works, or it stopped); nothing was sent.") : e;
    }
    return { sent: true, sessionId: id, computer: place.name, note: "wait_for_session brings the answer." };
  }
  async function readSession({ session, computer, count }) {
    const id = str(session, 200);
    const { place, s } = await locate(id, computer);
    if (!onlineNow(place.node)) throw offline(place);
    const l = (await liveIn(place.node)).find(x => x.id === id) || null;
    const pv = place.node ? await deps.remoteCall(place.node, "sessions.preview", { agent: s.agent, id, textMax: TEXT_MAX }) : await deps.preview(s, { textMax: TEXT_MAX });
    const n = clampInt(count, 1, 6, 2);
    return { sessionId: id, agent: s.agent, ...on(place), status: statusOf(l), waitingFor: l?.waitingFor || undefined, pending: await pendingOf(place, s, l),
      messages: (pv?.messages || []).slice(-n).map(m => ({ role: m.role, at: iso(m.at), text: m.text })) };
  }
  // Until the session answered (idle after working, or waiting on the user), ended, or the time ran out.
  async function waitForSession({ session, computer, timeoutSeconds }) {
    const id = str(session, 200);
    const limit = clampInt(timeoutSeconds, 5, MAX_WAIT_S, DEFAULT_WAIT_S) * 1000;
    const from = Date.now();
    let sawWork = false;
    const where = await locate(id, computer).catch(() => null);
    const node = where?.place.node || "";
    const done = async (status, extra = {}) => {
      let r = { sessionId: id, status, messages: [] };
      try { r = await readSession({ session: id, computer, count: 2 }); } catch {}
      return { ...r, status, ...extra };
    };
    for (;;) {
      if (!onlineNow(node)) return done("offline", { note: "Its computer went offline; read_session once it is back." });
      const l = (await liveIn(node)).find(x => x.id === id);
      const waited = Date.now() - from;
      if (!l) {
        if (sawWork || waited > SETTLE_MS) return done("ended", { note: "The session is not running any more." });
      } else if (liveStatus(l) === "busy") {
        sawWork = true;
      } else if (l.status === "waiting") {
        if (justSent(id) && waited < limit) { await sleep(POLL_MS); continue; }
        // "Waiting" with nothing unanswered in the transcript is a status not caught up yet - of a session just
        // answered, on another computer above all, whose word comes a moment later: looked at again, for a while.
        if (where && l.agent === "Claude" && waited < Math.min(SETTLE_MS, limit) && !await pendingOf(where.place, where.s, l)) { await sleep(POLL_MS); continue; }
        return done("waiting", { waitingFor: l.waitingFor || "", note: "The session needs the user: show_session and tell them." });
      } else if (l.status === "idle" && (sawWork || waited > SETTLE_MS)) {
        return done("idle");
      }
      if (waited > limit) return done(l ? statusOf(l) : "unknown", { timedOut: true, note: "Still working when the time ran out; wait_for_session again, or read_session later." });
      await sleep(POLL_MS);
    }
  }
  async function showProject({ project, computer }) {
    const p = resolveProject(await places(), project, computer);
    deps.showSpace(p.place.node ? deps.projectKey({ node: p.place.node, path: p.path }) : deps.norm(p.path));
    return { shown: p.name, ...on(p.place) };
  }
  async function showSession({ session, computer }) {
    const id = str(session, 200);
    const { place, s } = await locate(id, computer);
    if (!place.node) {
      const r = await deps.focusSession({ agent: s.agent, id: s.id });
      return { shown: Boolean(r?.ok), reason: r?.reason || undefined };
    }
    // One of another computer: the terminal it runs in there, in a pane here.
    if (!onlineNow(place.node)) return { shown: false, reason: `${place.name} is offline.` };
    const l = (await liveIn(place.node)).find(x => x.id === id);
    if (!l?.term) return { shown: false, reason: `It does not run in an AgentDeck terminal on ${place.name}.` };
    await deps.showTerminal(l.term);
    return { shown: true, computer: place.name };
  }

  const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
  const ANY_COMPUTER = { type: "string", description: "A computer's name from list_computers; this computer when left out" };
  const PROJECT = { type: "string", description: "A project name or path from list_projects" };
  const COMPUTER = { type: "string", description: "A computer's name from list_computers, or \"here\"; needed only when the project's name is on several computers" };
  const SESSION = { type: "string", description: "Its sessionId" };
  const ITS_COMPUTER = { type: "string", description: "The session's computer, from list_sessions; needed only when the same sessionId is on several" };
  const TOOLS = [
    { name: "list_computers", description: "This computer and the ones paired with it: name, whether it is online, how many projects it has and how many sessions run on it now.",
      inputSchema: obj({}), run: listComputers },
    { name: "list_projects", description: "The user's projects on this computer and the paired ones: name, folder, computer, how many sessions each has, when it was last active and how many sessions run in it now. Optionally only those of one computer.",
      inputSchema: obj({ computer: { type: "string", description: "A computer's name from list_computers, or \"here\"" } }), run: listProjects },
    { name: "list_sessions", description: "Recent sessions on every computer, newest first, with their computer and status (working, idle, waiting on the user, stopped; offline when the computer is). Optionally only those of one project or one computer.",
      inputSchema: obj({ project: PROJECT, computer: COMPUTER, status: { type: "string", enum: STATUSES, description: "Only sessions in this state - \"waiting\": those blocked on the user, each with what it waits for" },
        limit: { type: "integer", description: "At most this many (default 15)" } }), run: listSessions },
    { name: "start_session", description: "Starts a new agent session in a project, on the computer the project is on, on the given prompt and answers with its sessionId once it registered. The session opens in AgentDeck for the user to see.",
      inputSchema: obj({ project: PROJECT, computer: COMPUTER, prompt: { type: "string", description: "What the session should do, in the user's language" },
        agent: { type: "string", enum: AGENTS, description: "Claude unless the user names another" } }, ["project", "prompt"]), run: startSession },
    { name: "send_to_session", description: "Types a message into a session that runs in an AgentDeck tab, on this computer or a paired one, and sends it (Enter). Only while the session is idle or waiting on the user. For one that waits on a choice (a question's options or a permission: its `pending` in read_session) the text is the answer: the option's number alone, which the prompt takes at once.",
      inputSchema: obj({ session: SESSION, computer: ITS_COMPUTER, text: { type: "string" } }, ["session", "text"]), run: sendToSession },
    { name: "wait_for_session", description: "Waits until the session has answered (or needs the user, or ended) and returns its last messages. Default 10 minutes.",
      inputSchema: obj({ session: SESSION, computer: ITS_COMPUTER, timeoutSeconds: { type: "integer", description: "5 to 1800" } }, ["session"]), run: waitForSession },
    { name: "read_session", description: "The last messages of a session on any computer (the user's prompts and the agent's replies, no tool output), newest last.",
      inputSchema: obj({ session: SESSION, computer: ITS_COMPUTER, count: { type: "integer", description: "1 to 6 messages (default 2)" } }, ["session"]), run: readSession },
    { name: "stop_session", description: "Ends a running session on any computer (its terminal closes). Its conversation stays and can be resumed. Only when the user asked to stop it.",
      inputSchema: obj({ session: SESSION, computer: ITS_COMPUTER }, ["session"]), run: stopSession },
    { name: "read_file", description: "The text of a file on any computer (at most " + FILE_TEXT_MAX / 1024 + " KB). A picture or another binary file: copy_file it to this computer and open the copy there.",
      inputSchema: obj({ computer: ANY_COMPUTER, path: { type: "string", description: "The whole path of the file there" } }, ["path"]), run: readFile },
    { name: "list_files", description: "The files and folders in a folder of a computer (at most " + FILES_LISTED + ", folders first). With no path: its drives, and its home folder.",
      inputSchema: obj({ computer: ANY_COMPUTER, path: { type: "string", description: "A whole path on that computer" }, filter: { type: "string", description: "Only names that hold this text" }, after: { type: "string", description: "The `next` of the answer before, for the entries after it" } }), run: listFiles },
    { name: "copy_file", description: "Copies a file or a folder from one computer into a folder of another and waits until it arrived (default 10 minutes). Nothing is written over, and the source stays where it is.",
      inputSchema: obj({ from_computer: ANY_COMPUTER, path: { type: "string", description: "The whole path of the file or folder there" }, to_computer: ANY_COMPUTER,
        folder: { type: "string", description: "The whole path of the folder it goes into" },
        timeoutSeconds: { type: "integer", description: "5 to 1800" } }, ["path", "folder"]), run: copyFile },
    { name: "show_project", description: "Shows the project in AgentDeck's window.",
      inputSchema: obj({ project: PROJECT, computer: COMPUTER }, ["project"]), run: showProject },
    { name: "show_session", description: "Brings a running session's terminal in front of the user.",
      inputSchema: obj({ session: SESSION, computer: ITS_COMPUTER }, ["session"]), run: showSession }
  ];
  return { tools: TOOLS, statusOf, listProjects, listSessions, startSession, sendToSession, readSession, waitForSession, showProject, showSession };
}

// deps: userData, version; terminals (terminals.js); workspace (workspace.js); liveSessions(); findTranscript(id);
// data() -> the scan ({registry, sessions}); preview(session, opts) (session-preview.js); norm(path);
// openTerminal(cwd, command, meta) -> terminal id (the terminal only; the orchestrator places it);
// launchNew(agent, cwd, prompt); focusSession({agent, id}); showSpace(key); showTab(id);
// balloon(text, {onClick}); managerInFront(); t.
// The paired computers (all optional; without them the tools know this computer only): selfName(); computers() ->
// [{id, name, online, data, live}] - each one's last sessions.list and live.list; remoteCall(node, method, params)
// (mesh/links.js call); remoteLaunch(node, {cwd, kind, agent, prompt}) -> the id of the terminal opened there;
// projectKey({node, path}) -> its space; showTerminal(id) - a terminal of another computer in a pane here.
// Files (file-transfers.js; node "" is this computer): fileCall(node, method, params) - one computer's files.*;
// fileSend(from: {node, path}, to: {node, folder}) -> the queue's row; fileRows() -> the queue;
// fileRead(node, path, max) -> a whole file's bytes ("tooBig" above max).
// Stopping: stopTerminal(id) - a terminal on whatever computer it is; stopSession(node, agent, id) - a session
// that runs in none of AgentDeck's.
function createOrchestrator(deps) {
  const dir = path.join(deps.userData, "orchestrator");
  const mcpFile = path.join(dir, "mcp.json"), stateFile = path.join(dir, "state.json"), claudeMd = path.join(dir, "CLAUDE.md");
  let server = null, port = 0, token = "";
  let state = { sessionId: "" };
  let answerWatch = null; // the tab id whose next answer is announced

  const isOwn = cwd => typeof cwd === "string" && deps.norm(cwd) === deps.norm(dir);
  const getTab = () => deps.terminals.getTabs().find(x => isOwn(x.cwd) && !x.exited) || null;
  // Typing into a session's tab (host/send-text.js), shared with a peer's terminals.send.
  const { tabOfSession: tabOf, isReady, typeLine } = createSendText({ terminals: deps.terminals, liveSessions: (...a) => deps.liveSessions(...a) });
  const saveState = () => fs.writeFileSync(stateFile, JSON.stringify(state));

  // ---------- the server ----------
  function listen(p) {
    return new Promise((resolve, reject) => {
      const s = http.createServer(handleRequest);
      s.once("error", e => { s.close(); reject(e); });
      s.listen(p, "127.0.0.1", () => { server = s; resolve(s.address().port); });
    });
  }
  // The server as an MCP client is told of it: mcp.json for the command centre, claude-mcp.js for the user's sessions.
  const serverEntry = () => ({ type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } });
  async function start() {
    fs.mkdirSync(dir, { recursive: true });
    const saved = readJson(stateFile);
    state = { sessionId: typeof saved?.sessionId === "string" ? saved.sessionId : "" };
    const mcp = readJson(mcpFile)?.mcpServers?.agentdeck;
    const auth = String(mcp?.headers?.Authorization || "");
    let savedPort = 0;
    try { savedPort = Number(new URL(mcp.url).port) || 0; } catch {}
    token = /^Bearer [0-9a-f]{48}$/.test(auth) ? auth.slice(7) : crypto.randomBytes(24).toString("hex");
    // The old port taken by another program: a client that still has the old address would hand that program the
    // token, so the token is not kept.
    port = await listen(savedPort).catch(() => { token = crypto.randomBytes(24).toString("hex"); return listen(0); });
    fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { agentdeck: serverEntry() } }, null, 2));
    fs.writeFileSync(claudeMd, instructions());
  }
  function stop() {
    answerWatch = null;
    server?.close();
    server = null;
  }
  function answer(res, code, body) {
    const text = JSON.stringify(body);
    res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  }
  const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  function handleRequest(req, res) {
    if (req.headers.authorization !== `Bearer ${token}`) return answer(res, 401, { error: "unauthorized" });
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }); return res.end(); }
    const chunks = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) req.destroy(); else chunks.push(c);
    });
    req.on("end", async () => {
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return answer(res, 400, rpcError(null, -32700, "parse error")); }
      const replies = (await Promise.all((Array.isArray(msg) ? msg : [msg]).map(handleMessage))).filter(Boolean);
      if (!replies.length) { res.writeHead(202); return res.end(); }
      answer(res, 200, Array.isArray(msg) ? replies : replies[0]);
    });
  }
  async function handleMessage(m) {
    if (!isObj(m) || m.jsonrpc !== "2.0") return rpcError(null, -32600, "invalid request");
    if (m.id === undefined) return null; // a notification
    const reply = result => ({ jsonrpc: "2.0", id: m.id, result });
    switch (m.method) {
      case "initialize": {
        const v = m.params?.protocolVersion;
        return reply({ protocolVersion: PROTOCOLS.includes(v) ? v : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: "agentdeck", version: deps.version }, instructions: SERVER_INSTRUCTIONS });
      }
      case "ping": return reply({});
      case "tools/list": return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const tool = TOOLS.find(x => x.name === m.params?.name);
        if (!tool) return rpcError(m.id, -32602, `unknown tool ${m.params?.name}`);
        try {
          const out = await tool.run(isObj(m.params.arguments) ? m.params.arguments : {});
          return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 1) }] });
        } catch (e) {
          return reply({ content: [{ type: "text", text: e?.message || String(e) }], isError: true });
        }
      }
      default: return rpcError(m.id, -32601, `unknown method ${m.method}`);
    }
  }

  // ---------- the tools (createCentreTools above) ----------
  const TOOLS = createCentreTools({ ...deps, isOwn, sendText: { tabOfSession: tabOf, typeLine } }).tools;

  // ---------- the orchestrator's own terminal ----------
  function command() {
    const resume = state.sessionId && deps.findTranscript(state.sessionId) ? ["--resume", state.sessionId] : [];
    return ["claude", "--name", SESSION_NAME, "--restricted", "--strict-mcp-config", "--mcp-config", mcpFile, "--allowedTools", TOOLS.filter(x => !ASKED.has(x.name)).map(x => `mcp__agentdeck__${x.name}`).join(","), ...resume];
  }
  // The terminal, running or opened now; `place`: into its space as a tab (not while a saved layout puts it back).
  async function open(place = true) {
    const running = getTab();
    if (running) return running.id;
    const args = command();
    const id = await deps.openTerminal(dir, args, { title: deps.t("centre.title"), agent: "Claude", sessionId: args.includes("--resume") ? state.sessionId : "" });
    if (place) deps.workspace.addTab(SPACE, id);
    return id;
  }
  // terminals.js changed: the session the terminal got (tab-links.js) is remembered for the next start.
  function terminalsChanged() {
    const tab = getTab();
    if (tab?.sessionId && tab.sessionId !== state.sessionId) {
      state.sessionId = tab.sessionId;
      try { saveState(); } catch (e) { console.error("Saving the command centre's session failed:", e.message); }
    }
  }
  // What the user said or typed goes into the terminal (started first when it does not run), and the window shows
  // it. Its answer is announced when the window is not in front.
  async function send(text) {
    const line = str(text, TEXT_MAX).replace(/\s*\n\s*/g, " ");
    if (!line) return { ok: false };
    const started = !getTab();
    const id = await open();
    deps.showTab(id);
    // It waits on a permission or a question: a text and its Enter would answer that instead.
    const own = getTab()?.sessionId;
    if (own && (await deps.liveSessions({ fresh: true })).find(x => x.id === own)?.status === "waiting") throw new Error(deps.t("centre.waiting"));
    if (!await waitFor(() => isReady(id), READY_WAIT_MS)) throw new Error("The command centre did not become ready. Check its terminal and try again.");
    await typeLine(id, line);
    watchAnswer(id);
    return { ok: true, started };
  }
  async function watchAnswer(tabId) {
    const mark = answerWatch = {};
    const from = Date.now();
    let sawWork = false, toldWaiting = false;
    while (answerWatch === mark && Date.now() - from < ANSWER_WAIT_MS) {
      await sleep(POLL_MS);
      const tab = deps.terminals.getTabs().find(x => x.id === tabId);
      if (!tab || tab.exited || !tab.sessionId) continue;
      const l = (await deps.liveSessions()).find(x => x.id === tab.sessionId);
      if (liveStatus(l) === "busy") { sawWork = true; toldWaiting = false; continue; }
      if (l?.status === "waiting" && sawWork && !toldWaiting) {
        toldWaiting = true;
        if (!deps.managerInFront()) deps.balloon(deps.t("centre.waiting"), { onClick: () => deps.showTab(tabId) });
        continue;
      }
      if (!sawWork || !l || l.status !== "idle") continue;
      if (answerWatch !== mark) return;
      answerWatch = null;
      if (deps.managerInFront()) return;
      try {
        const pv = await deps.preview({ agent: "Claude", id: tab.sessionId, file: deps.findTranscript(tab.sessionId) }, { textMax: TEXT_MAX });
        const last = (pv?.messages || []).filter(m => m.role === "assistant").at(-1);
        if (last?.text) deps.balloon(clip(last.text, NOTIFY_CHARS), { onClick: () => deps.showTab(tabId) });
      } catch (e) { console.error("Reading the command centre's answer failed:", e.message); }
      return;
    }
  }

  return { SPACE, dir, start, stop, serverEntry, isOwn, getTab, open, send, terminalsChanged, instructions };
}

module.exports = { createOrchestrator, createCentreTools, resolveProject: resolveProjectIn, SPACE, pendingFrom };
