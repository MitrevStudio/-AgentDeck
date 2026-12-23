// Live Mode tools: what was spent and what was done - the tokens and API-equivalent cost of the sessions
// (host/usage.js), the Claude and Codex plan limits (host/limits.js), one day's work (day.js), the full-text search
// over the conversations (host/search.js), what each agent loads in a project (host/agent-setup.js) and how full a
// session's context is. All of it is read only, and every answer is short: totals, the top few rows, clipped
// snippets - never a transcript.
//
// summarize_day is the one that costs something: it runs `claude -p` over the day's digest, which spends tokens.
//
// For a test: deps.day (day.js), deps.readAgentSetup, deps.home.
const os = require("node:os");
const path = require("node:path");
const { obj } = require("./index");

const COMPUTER = { type: "string", maxLength: 80, description: "The name of a paired computer; omit for this computer" };
const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "A project's name (a part of it will do) or its path, from list_projects" };
const SESSION = { type: "string", minLength: 1, maxLength: 200, description: "A sessionId from list_sessions (or the session's title)" };
const DATE = { type: "string", minLength: 10, maxLength: 10, description: "A day as YYYY-MM-DD" };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PERIODS = { today: 1, yesterday: 1, week: 7, month: 30, all: 0 };
const KINDS = ["skill", "command", "agent", "hook", "mcp", "plugin"];
const HOUR = 3600 * 1000;

const iso = ms => (ms ? new Date(ms).toISOString() : null);
const clip = (s, n) => { const f = String(s ?? "").replace(/[\u0002\u0003]/g, "").replace(/\s+/g, " ").trim(); return f.length > n ? f.slice(0, n - 1) + "…" : f; };
const clampInt = (v, min, max, fallback) => (Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
const pad = v => String(v).padStart(2, "0");
const localDay = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const usd = v => (v == null ? null : Math.round(v * 100) / 100);
const windowName = w => (w.key === "five_hour" ? "5 hours" : w.key === "seven_day" ? "week"
  : w.durationMins ? `${w.label ? w.label + " " : ""}${w.durationMins >= 1440 ? `${Math.round(w.durationMins / 1440)} days` : `${Math.round(w.durationMins / 60)} hours`}` : String(w.key));

module.exports = deps => {
  const { host, find, app } = deps;
  const now = () => deps.now();
  const day = () => deps.day || require("../../day");
  const nodeOf = computer => (computer === undefined ? "" : find.computer(computer, { online: false }));
  const pushed = node => app?.remote?.nodes?.().find(n => n.id === node) || null;
  const dayOf = date => {
    if (date === undefined) return localDay(now());
    if (!DAY.test(date) || Number.isNaN(Date.parse(date))) throw new Error("date must be a day as YYYY-MM-DD.");
    return date;
  };

  // The usage summary of a computer: { models, sessions: [{ key, cwd, title, context }], rows, prices }.
  async function usageOf(node) {
    if (node) {
      const u = pushed(node)?.usage;
      if (!u?.rows) throw new Error(`The computer ${find.nodeName(node)} has not told its usage (it is not connected, or runs an older AgentDeck).`);
      return u;
    }
    const u = host.usage.get() || await host.usage.refresh();
    if (!u?.rows) throw new Error("The usage is not counted yet. Ask again in a moment.");
    return u;
  }
  // One limit window in words: how much is used, when it resets and whether it runs out before that.
  const windowOf = w => ({ window: windowName(w), usedPercent: Math.round(w.util ?? 0), resets: iso(w.resetsAt),
    runsOutBeforeReset: w.runsOut === true || undefined, fullAt: w.runsOut ? iso(w.fullAt) : undefined });
  const providerOf = p => (!p || p.installed === false ? { installed: false } : {
    installed: true, plan: p.plan || undefined, error: p.error || undefined, checked: iso(p.checkedAt || p.at),
    windows: (p.windows || []).slice(0, 6).map(windowOf),
    models: p.scoped?.length ? p.scoped.slice(0, 6).map(s => ({ model: s.name, usedPercent: Math.round(s.util || 0), resets: iso(s.resetsAt) })) : undefined
  });
  // The day's report (day.js): Claude sessions only, read in a worker thread.
  async function reportOf(date) {
    const [data, reg] = await Promise.all([host.sessions.data(), find.registry()]);
    return day().reportAsync({ date, sessions: data.sessions || [], projects: (reg.projects || []).filter(p => !p.node) });
  }
  const groupsOf = (rep, limit) => rep.groups.slice(0, limit).map(g => ({ ticket: g.ticket || undefined, project: g.project, minutes: g.minutes, sessions: g.sessions.length,
    titles: g.sessions.slice(0, 3).map(s => clip(s.title || s.prompts?.[0], 70)).filter(Boolean) }));

  return [
    { name: "get_usage", area: "usage", risk: "read", returnsUntrusted: "names", source: "session",
      description: "Tokens and API-equivalent cost of the agents' sessions (what the same work would cost through the API - not what a subscription bills), for a period: today, yesterday, the last 7 days (week), the last 30 (month) or all time, or from/to days. Totals, and with `by` the top rows per day, project, model, agent or session. Optionally one project's only.",
      parameters: obj({
        period: { type: "string", enum: Object.keys(PERIODS), description: "Default week" }, from: DATE, to: DATE,
        by: { type: "string", enum: ["day", "project", "model", "agent", "session"], description: "Break the total down" },
        project: PROJECT, computer: COMPUTER, limit: { type: "integer", minimum: 1, maximum: 31, description: "At most this many rows (default 8)" }
      }),
      async run({ period, from, to, by, project, computer, limit }) {
        const node = nodeOf(computer);
        const [u, reg] = await Promise.all([usageOf(node), find.registry()]);
        const today = localDay(now()), back = n => localDay(new Date(now()).setHours(12, 0, 0, 0) - n * 24 * HOUR);
        let first = "", last = today;
        if (from !== undefined || to !== undefined) { first = from === undefined ? "" : dayOf(from); last = to === undefined ? today : dayOf(to); }
        else if (period === "yesterday") first = last = back(1);
        else if (period === "today") first = today;
        else if (period === "all") first = "";
        else first = back((PERIODS[period] || 7) - 1);
        if (first && first > last) throw new Error("from must not be after to.");
        const p = project === undefined ? null : await find.project(project, node);
        const projectName = s => find.projectOf(reg, s.cwd, node)?.name || (s.cwd ? path.basename(String(s.cwd).replace(/[\\/]+$/, "")) : "") || "(no folder)";
        const nameOf = { day: r => r[1], model: r => u.models[r[2]] || "?", agent: r => String(u.sessions[r[0]]?.key || "").split(":")[0] || "?",
          project: r => projectName(u.sessions[r[0]] || {}), session: r => u.sessions[r[0]]?.key || "?" }[by];
        const total = { tokens: 0, cost: null, replies: 0 }, groups = new Map();
        const add = (a, r) => { a.tokens += r[3] + r[4] + r[5] + r[6]; if (r[7] != null) a.cost = (a.cost || 0) + r[7]; a.replies += r[8] || 0; };
        for (const r of u.rows) {
          if ((first && r[1] < first) || r[1] > last) continue;
          const s = u.sessions[r[0]];
          if (p && !(s && find.inFolder(s.cwd, p.path, node))) continue;
          add(total, r);
          if (!nameOf) continue;
          const key = nameOf(r);
          if (!groups.has(key)) groups.set(key, { tokens: 0, cost: null, replies: 0 });
          add(groups.get(key), r);
        }
        const shape = a => ({ tokens: a.tokens, costUsd: usd(a.cost), replies: a.replies });
        const max = clampInt(limit, 1, 31, 8);
        // Days in order, newest first; the rest by what they cost (by tokens where nothing is priced).
        const rows = [...groups].sort(by === "day" ? (a, b) => (a[0] < b[0] ? 1 : -1) : (a, b) => (b[1].cost || 0) - (a[1].cost || 0) || b[1].tokens - a[1].tokens);
        const label = key => {
          if (by !== "session") return { [by]: key };
          const s = u.sessions.find(x => x.key === key) || {};
          return { sessionId: String(key).split(":").slice(1).join(":"), agent: String(key).split(":")[0], title: clip(s.title, 70) || null, project: projectName(s) };
        };
        return { from: first || null, to: last, project: p ? p.name : undefined, computer: node ? find.nodeName(node) : undefined, total: shape(total),
          by: by || undefined, rows: by ? rows.slice(0, max).map(([key, a]) => ({ ...label(key), ...shape(a) })) : undefined,
          more: by && rows.length > max ? rows.length - max : undefined, pricesAsOf: u.prices?.asOf || undefined };
      } },
    { name: "refresh_usage", area: "usage", risk: "read", returnsUntrusted: false,
      description: "Counts the usage anew from the transcripts (the Refresh button of the Usage view). Only when the user says the figures look stale; get_usage is enough otherwise.",
      parameters: obj({}),
      async run() {
        const u = await host.usage.refresh({ full: true });
        return { refreshed: Boolean(u), at: iso(u?.at) };
      } },
    { name: "get_limits", area: "usage", risk: "read", returnsUntrusted: false,
      description: "The plan limits of Claude and of Codex: how many percent of each window (5 hours, week, a model's week) is used, when it resets, and whether at the present pace it runs out before the reset. refresh: true asks the services now.",
      parameters: obj({ refresh: { type: "boolean" }, computer: COMPUTER }),
      async run({ refresh, computer }) {
        const node = nodeOf(computer);
        let l;
        if (node) {
          l = pushed(node)?.limits;
          if (!l?.providers) throw new Error(`The computer ${find.nodeName(node)} has not told its limits.`);
        } else l = await host.limits.refresh(refresh === true);
        return { claude: providerOf(l?.providers?.claude), codex: providerOf(l?.providers?.codex), computer: node ? find.nodeName(node) : undefined };
      } },
    { name: "get_day_report", area: "usage", risk: "read", returnsUntrusted: "names", source: "session",
      description: "One day's work on this computer, from the Claude sessions: the active time in minutes, and per ticket or project the time and the sessions. Today unless a date is given. Free: it reads the transcripts and summarises nothing.",
      parameters: obj({ date: DATE, limit: { type: "integer", minimum: 1, maximum: 20, description: "At most this many groups (default 8)" } }),
      async run({ date, limit }) {
        const rep = await reportOf(dayOf(date)), max = clampInt(limit, 1, 20, 8);
        return { date: rep.date, minutes: rep.minutes, groups: groupsOf(rep, max), more: rep.groups.length > max ? rep.groups.length - max : undefined };
      } },
    { name: "summarize_day", area: "usage", risk: "act", returnsUntrusted: true, source: "session", paid: true,
      description: "Writes a short summary of what was done on a day (for a time log), from that day's Claude sessions. It spends tokens: it runs Claude (the haiku model) over the day's digest, and takes up to two minutes. Only when the user asks for a summary of the day; get_day_report gives the times for free.",
      parameters: obj({ date: DATE }),
      maxResultBytes: 24 * 1024,
      // The day, found once.
      resolve: ({ date }) => ({ date: dayOf(date) }),
      async run({ date }, _ctx, r) {
        const d = day(), rep = await reportOf(r?.date || dayOf(date));
        if (!rep.groups.length) return { date: rep.date, minutes: 0, summary: "", note: "Nothing was done in Claude sessions that day." };
        const claude = d.findClaude();
        if (!claude) throw new Error("Claude Code was not found on this computer, so the day cannot be summarised.");
        let language = "en";
        try { language = (app?.prefs || deps.prefs).get().language || "en"; } catch {}
        const text = String(await d.summarize(rep, { claude, language }) || "").trim();
        return { date: rep.date, minutes: rep.minutes, summary: text.length > 4000 ? text.slice(0, 4000) + "…" : text };
      } },
    { name: "search_sessions", area: "usage", risk: "read", returnsUntrusted: true, source: "search",
      description: "Full-text search over the conversations of this computer's Claude and Codex sessions: which sessions talk about something. Each hit is the session (id, title, project) and a short snippet around the match. read_session reads a session's last answer.",
      parameters: obj({ query: { type: "string", minLength: 1, maxLength: 500 }, limit: { type: "integer", minimum: 1, maximum: 20, description: "At most this many hits (default 8)" } }, ["query"]),
      async run({ query, limit }) {
        const q = query.trim();
        if (!q) throw new Error("query must not be empty.");
        const [hits, data, reg] = await Promise.all([host.search.query(q), host.sessions.data(), find.registry()]);
        const by = new Map((data.sessions || []).map(s => [`${s.agent}:${s.id}`, s]));
        const max = clampInt(limit, 1, 20, 8), list = Array.isArray(hits) ? hits : [];
        return { query: clip(q, 120), found: list.length, hits: list.slice(0, max).map(h => {
          const s = by.get(h.key) || {}, [agent, ...id] = String(h.key || "").split(":");
          return { sessionId: id.join(":"), agent, title: clip(s.title || s.prompt, 80) || null, project: find.projectOf(reg, s.cwd, "")?.name || null,
            lastActivity: iso(s.updatedAt), snippet: clip(h.snippet, 200) };
        }) };
      } },
    { name: "get_agent_setup", area: "usage", risk: "read", returnsUntrusted: true, source: "files",
      description: "What each agent (Claude, Codex, OpenCode) loads in a project: its skills, commands, subagents, hooks, MCP servers and plugins, from the project's files and from the user's own. Read only. Without `kind`: how many of each; with `kind` (and optionally `agent`): their names and what they are for.",
      parameters: obj({ project: PROJECT, computer: COMPUTER, agent: { type: "string", enum: ["Claude", "Codex", "OpenCode"] }, kind: { type: "string", enum: KINDS },
        limit: { type: "integer", minimum: 1, maximum: 40, description: "At most this many names (default 20)" } }, ["project"]),
      async run({ project, computer, agent, kind, limit }) {
        const node = nodeOf(computer);
        const p = await find.project(project, node);
        let setup;
        if (node) {
          if (!deps.links.online(node)) throw new Error(`The computer ${find.nodeName(node)} is not connected now.`);
          setup = await deps.links.call(node, "agentSetup.get", { dir: p.path }, { timeout: 30000 });
        } else setup = await (deps.readAgentSetup || require("../../host/agent-setup").readAgentSetup)(p.path, { home: deps.home || os.homedir() });
        const max = clampInt(limit, 1, 40, 20);
        // Only a name, what it is for and where it comes from: never a command line, an address or a file's text.
        const item = i => ({ name: clip(i.name, 60), about: clip(i.description, 90) || undefined, from: clip(i.level, 30) || undefined });
        const count = list => { const c = {}; for (const i of list || []) c[i.kind] = (c[i.kind] || 0) + 1; return c; };
        const agents = (setup?.agents || []).filter(a => !agent || a.agent === agent).map(a => {
          if (!kind) return { agent: a.agent, project: count(a.project), user: count(a.global) };
          const pick = (list, scope) => (list || []).filter(i => i.kind === kind).map(i => ({ ...item(i), scope }));
          const of = [...pick(a.project, "project"), ...pick(a.global, "user")];
          return { agent: a.agent, kind, count: of.length, items: of.slice(0, max), more: of.length > max ? of.length - max : undefined };
        });
        return { project: p.name, computer: node ? find.nodeName(node) : undefined, agents };
      } },
    { name: "get_session_context", area: "usage", risk: "read", returnsUntrusted: "names", source: "session",
      description: "How full a session's context window is: the tokens in it, the window's size and the percent used, and until when its prompt cache is warm (when the session reports it).",
      parameters: obj({ session: SESSION, computer: COMPUTER }, ["session"]),
      async run({ session, computer }) {
        const s = await find.session(session, computer === undefined ? undefined : find.computer(computer));
        const u = await usageOf(s.node || "");
        const c = (u.sessions || []).find(x => x.key === `${s.agent}:${s.id}`)?.context || null;
        const base = { sessionId: s.id, agent: s.agent, title: clip(s.title, 80) || null, project: s.project || null };
        if (!c || c.tokens == null) return { ...base, known: false, note: c?.status === "pending" ? "It was just compacted; the size is known after its next reply." : "The session has not reported its context yet." };
        const percent = c.percent ?? (c.window ? Math.round(c.tokens / c.window * 100) : null);
        return { ...base, known: true, tokens: c.tokens, window: c.window || null, usedPercent: percent, windowIsExact: c.exact === true || undefined, model: c.model || undefined,
          cacheWarmUntil: c.warmUntil ? iso(c.warmUntil) : undefined, measured: iso(c.at) };
      } }
  ];
};
