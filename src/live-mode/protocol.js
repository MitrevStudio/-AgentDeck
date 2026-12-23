// Live Mode's wire format with OpenAI's Live API (gpt-live-1.1): the body that creates a session, the events the
// application sends, the events the service sends, and the limits both sides have. Pure: no I/O, no clock, no state
// outside what a caller makes with createDeduper() / createCallBook() / createIds().
//
// Everything here follows .tmp/live-mode/research/live-api-reference.md. Where the docs say nothing, the parser
// answers { kind: "unknown" } and never throws.

const SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
const SOCKET_URL = "wss://api.openai.com/v1/live/sessions";

// The settings of Live Mode, each with its default. normalizeSettings() brings whatever was saved into range.
const DEFAULTS = Object.freeze({
  model: "gpt-live-1.1",            // the voice model
  backendModel: "gpt-6-luna",       // the Responses model that runs the tools (the docs name several: keep it a setting)
  // Reasoning effort of the backend. "low": the backend picks tools and resolves names, which the deployment checklist
  // calls routing ("Use low when the job is mostly extraction, routing, classification"), and the delegation guide's
  // latency advice is "Use lower reasoning effort when it completes the task reliably" (gpt-6-luna's own default is
  // medium). "default" leaves the model's own default (nothing sent).
  backendEffort: "low",
  // text.verbosity of the backend: its result is one to three spoken sentences ("Lower verbosity means fewer output
  // tokens, so the model generates less and returns output faster" - deployment checklist). "default": not sent.
  backendVerbosity: "low",
  voice: "marin",                   // fixed for a session
  idleTimeoutS: 30,                 // seconds without speech before standby; 0 = never standby (5..60 otherwise)
  vadThreshold: 0.5,                // how sure the service must be that it hears speech to wake (0..1)
  maxMinutes: 60,                   // Live Mode switches itself off after this long; 0 = no cap
  // Standby still bills: a session this many minutes in standby (with no standby, idleTimeoutS 0: this long without
  // any activity) is ended as End ends it. 0 = never (1..60 otherwise).
  standbyEndMinutes: 5,
  // Several calls in one backend response ("Run independent work concurrently ... parallel_tool_calls lets a model
  // request multiple calls" - delegation guide, Reduce backend latency). Every call is admitted and confirmed on its
  // own (tools/index.js), and the engine answers each call before one response.create (createCallBook).
  parallelToolCalls: true,
  toolExposure: "areas",            // which tools the backend starts with: "areas" (a core set, the rest opened by area),
                                    // "dispatch" (a core set, the rest called by name), "all" (every tool up front)
  store: false,                     // keep a recording at OpenAI (needed only for forking)
  announceQuietMs: 1500,            // how long both sides must be silent before an arrival is announced
  microphoneDeviceId: "",           // the recorder's saved microphone
  microphoneName: "",
  activeUsdPerMinute: 0.05,         // for the spend shown; the bill is OpenAI's
  standbyUsdPerMinute: 0.02
});

const LIMITS = Object.freeze({
  appendTokens: 500,       // one session.*.append
  inputMessages: 128,      // session.input
  inputTokens: 8192,
  instructionsTokens: 16384,
  eventId: 512,
  idleMin: 5,
  idleMax: 60,
  toolOutputChars: 24000   // ours: a tool result is read by the backend model, not shown
});

const TOOL_EXPOSURES = Object.freeze(["areas", "all", "dispatch"]);

const VOICES = Object.freeze(["alloy", "ash", "ballad", "beacon", "bossa", "brise", "calandria", "cedar", "cinder", "compas", "coral",
  "delta", "destello", "echo", "flitz", "gleam", "halo", "harema", "hornero", "juni", "luciernaga", "marin", "meridian", "nira", "noeul",
  "nuri", "pearl", "quartz", "ripple", "sage", "shida", "shimmer", "sillage", "stone", "tempo", "verse", "vesper", "willow"]);

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const num = (v, fallback) => (Number.isFinite(Number(v)) && v !== "" && v !== null ? Number(v) : fallback);
const str = v => (typeof v === "string" ? v : "");
const isObject = v => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function normalizeSettings(raw) {
  const s = isObject(raw) ? raw : {};
  const idle = Math.round(num(s.idleTimeoutS, DEFAULTS.idleTimeoutS));
  const standbyEnd = Math.round(num(s.standbyEndMinutes, DEFAULTS.standbyEndMinutes));
  const id = v => (/^[A-Za-z0-9][\w.:-]{0,127}$/.test(str(v).trim()) ? str(v).trim() : "");
  return {
    model: id(s.model) || DEFAULTS.model,
    backendModel: id(s.backendModel) || DEFAULTS.backendModel,
    // gpt-6-luna takes none, low, medium, high, xhigh, max; "minimal" is refused by GPT-6 models, and the checklist
    // says "When migrating from minimal ... start with low". "default" sends nothing. An empty value (what was saved
    // before there was a default; no screen sets it) takes the default.
    backendEffort: s.backendEffort === "minimal" ? "low"
      : ["none", "low", "medium", "high", "xhigh", "default"].includes(s.backendEffort) ? s.backendEffort : DEFAULTS.backendEffort,
    backendVerbosity: ["low", "medium", "high", "default"].includes(s.backendVerbosity) ? s.backendVerbosity : DEFAULTS.backendVerbosity,
    // A custom voice is an id of the user's own; a built-in one is a name from the list.
    voice: id(s.voice) || DEFAULTS.voice,
    idleTimeoutS: idle <= 0 ? 0 : clamp(idle, LIMITS.idleMin, LIMITS.idleMax),
    vadThreshold: clamp(num(s.vadThreshold, DEFAULTS.vadThreshold), 0, 1),
    maxMinutes: clamp(Math.round(num(s.maxMinutes, DEFAULTS.maxMinutes)), 0, 24 * 60),
    standbyEndMinutes: standbyEnd <= 0 ? 0 : clamp(standbyEnd, 1, 60),
    parallelToolCalls: typeof s.parallelToolCalls === "boolean" ? s.parallelToolCalls : DEFAULTS.parallelToolCalls,
    toolExposure: TOOL_EXPOSURES.includes(s.toolExposure) ? s.toolExposure : DEFAULTS.toolExposure,
    store: s.store === true,
    announceQuietMs: clamp(Math.round(num(s.announceQuietMs, DEFAULTS.announceQuietMs)), 300, 15000),
    microphoneDeviceId: str(s.microphoneDeviceId),
    microphoneName: str(s.microphoneName),
    activeUsdPerMinute: clamp(num(s.activeUsdPerMinute, DEFAULTS.activeUsdPerMinute), 0, 100),
    standbyUsdPerMinute: clamp(num(s.standbyUsdPerMinute, DEFAULTS.standbyUsdPerMinute), 0, 100)
  };
}

// ---------- tokens ----------

// An estimate that errs upward, because an append over the limit is refused and the docs do not say how. Latin text
// runs near four characters a token and is counted at three; Cyrillic runs near two and is counted at 4/3; anything
// else outside ASCII (CJK, emoji, symbols) is counted at two tokens a character.
function estimateTokens(text) {
  let cost = 0;
  for (const ch of String(text ?? "")) {
    const c = ch.codePointAt(0);
    if (c < 0x80) cost += (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x20 ? 1 / 3 : 1;
    else if (c >= 0x400 && c <= 0x52f) cost += 0.75;
    else if (c < 0x400) cost += 1;
    else cost += 2;
  }
  return Math.ceil(cost - 1e-9) || 0;
}

// The longest head of `text` that fits, cut at the best boundary there is: a paragraph, a sentence, a word, and
// only then the middle of a word.
function cutToFit(text, maxTokens) {
  if (estimateTokens(text) <= maxTokens) return text.length;
  const chars = Array.from(text);
  let lo = 1, hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(chars.slice(0, mid).join("")) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const head = chars.slice(0, lo).join("");
  const floor = Math.floor(head.length / 3); // a boundary in the first third would leave a sliver
  for (const boundary of [/\n\s*\n/g, /[.!?…]["')\]]*\s+/g, /\n/g, /[,;:]\s+/g, /\s+/g]) {
    let last = -1;
    for (const m of head.matchAll(boundary)) last = m.index + m[0].length;
    if (last > floor) return last;
  }
  return head.length;
}

// Text for session.*.append in pieces of at most maxTokens each. Nothing is dropped; the pieces are trimmed.
function splitText(text, maxTokens = LIMITS.appendTokens) {
  const max = Math.max(1, Math.floor(maxTokens));
  const out = [];
  let rest = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  while (rest) {
    const at = Math.max(1, cutToFit(rest, max));
    const piece = rest.slice(0, at).trim();
    if (piece) out.push(piece);
    rest = rest.slice(at).trim();
  }
  return out;
}

// The head of a text that fits, with a mark when something was cut.
function clipTokens(text, maxTokens) {
  const s = String(text ?? "").trim();
  if (estimateTokens(s) <= maxTokens) return s;
  return `${s.slice(0, cutToFit(s, Math.max(1, maxTokens - 2))).trim()}…`;
}

// ---------- session ----------

// The toolbox's tools as Responses function tools (flat shape: type, name, description, parameters).
function toFunctionTools(tools) {
  return (Array.isArray(tools) ? tools : []).filter(t => t && typeof t.name === "string" && t.name).map(t => {
    const tool = { type: "function", name: t.name, description: str(t.description) };
    tool.parameters = isObject(t.parameters) ? t.parameters : { type: "object", properties: {}, additionalProperties: false };
    if (typeof t.strict === "boolean") tool.strict = t.strict;
    return tool;
  });
}

// session.input: earlier turns for a session that replaces a lost one. `history` is [{ role, text }], oldest first.
// The newest turns win; neighbours of one speaker are joined; at most 128 messages and maxTokens estimated tokens.
function buildInput(history, { maxMessages = LIMITS.inputMessages, maxTokens = LIMITS.inputTokens, preface = "" } = {}) {
  const joined = [];
  for (const h of Array.isArray(history) ? history : []) {
    const role = h?.role === "assistant" || h?.role === "developer" ? h.role : h?.role === "user" ? "user" : "";
    const text = str(h?.text).replace(/\s+/g, " ").trim();
    if (!role || !text) continue;
    const prev = joined[joined.length - 1];
    if (prev && prev.role === role && role !== "developer") prev.text += ` ${text}`;
    else joined.push({ role, text });
  }
  let budget = Math.max(0, Math.floor(maxTokens));
  const kept = [];
  const head = str(preface).trim();
  if (head) budget -= estimateTokens(head) + 4;
  const room = Math.max(0, Math.floor(maxMessages) - (head ? 1 : 0));
  for (let i = joined.length - 1; i >= 0 && kept.length < room && budget > 8; i--) {
    // One long turn must not push everything before it out: it keeps its end, which is the fresher part.
    const share = Math.min(budget - 4, 1200);
    let text = joined[i].text;
    if (estimateTokens(text) > share) {
      const chars = Array.from(text);
      let from = chars.length - 1;
      while (from > 0 && estimateTokens(chars.slice(from - 1).join("")) <= share - 1) from--;
      text = `…${chars.slice(from).join("").trim()}`;
    }
    budget -= estimateTokens(text) + 4;
    kept.unshift({ role: joined[i].role, text });
  }
  const message = (role, text) => ({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
  const out = kept.map(m => message(m.role, m.text));
  if (head) out.unshift(message("developer", head));
  return out;
}

// The `session` object of POST /v1/live/sessions (and of session.start on the primary WebSocket).
// o: { model, instructions, voice, input, backend: { model, instructions, tools, toolChoice, parallelToolCalls,
//      effort, verbosity }, store, idleTimeoutS, vadThreshold, quietDataChannel, audioFormat }
//  - wake_policy / idle_timeout_s exist for WebRTC (and SIP) only and go together: no timeout, no standby.
//  - quietDataChannel: the page's data channel carries no events at all (the sideband in main has them).
//  - audioFormat is for the WebSocket transport only; WebRTC negotiates it in the SDP and must not send one.
function buildSession(o = {}) {
  const session = { model: str(o.model) || DEFAULTS.model };
  if (str(o.instructions)) session.instructions = o.instructions;
  if (Array.isArray(o.input) && o.input.length) session.input = o.input;
  const voice = isObject(o.voice) ? o.voice : str(o.voice) || DEFAULTS.voice;
  session.audio = { output: { voice: typeof voice === "string" && !VOICES.includes(voice) ? { id: voice } : voice } };
  if (isObject(o.audioFormat)) session.audio.format = o.audioFormat;
  const b = isObject(o.backend) ? o.backend : {};
  const responses = { model: str(b.model) || DEFAULTS.backendModel };
  if (str(b.instructions)) responses.instructions = b.instructions;
  responses.tools = toFunctionTools(b.tools);
  responses.tool_choice = b.toolChoice ?? "auto";
  responses.parallel_tool_calls = b.parallelToolCalls === true;
  // "default" (or nothing) leaves the backend model's own value: the field is not sent.
  if (str(b.effort) && b.effort !== "default") responses.reasoning = { effort: b.effort };
  if (str(b.verbosity) && b.verbosity !== "default") responses.text = { verbosity: b.verbosity };
  session.delegation = { type: "responses", responses };
  session.store = o.store === true;
  const idle = Math.round(Number(o.idleTimeoutS) || 0);
  if (idle > 0) {
    session.wake_policy = { type: "speech", vad_threshold: clamp(num(o.vadThreshold, DEFAULTS.vadThreshold), 0, 1) };
    session.idle_timeout_s = clamp(idle, LIMITS.idleMin, LIMITS.idleMax);
  }
  if (o.quietDataChannel) session.client = { data_channel: { allowed_client_events: [], allowed_server_events: [] } };
  return session;
}

// The JSON body of POST /v1/live/sessions for WebRTC: the session and the page's SDP offer in one request.
function buildCreateBody(o = {}) {
  if (!str(o.sdp).trim()) throw new Error("an SDP offer is required");
  return { session: buildSession({ ...o, audioFormat: null }), transport: { type: "webrtc", sdp: o.sdp } };
}

// What the service answers with (HTTP 201): { session: { id }, transport: { type: "webrtc", sdp } }.
function parseCreateResponse(json) {
  const id = str(json?.session?.id);
  const sdp = str(json?.transport?.sdp);
  // Opaque, but it becomes part of a URL: anything that is not a plain token is refused rather than encoded.
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Error("the service returned no usable session id");
  if (!sdp.trim()) throw new Error("the service returned no SDP answer");
  return { id, sdp };
}

const attachUrl = id => {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(str(id))) throw new Error("bad session id");
  return `${SESSIONS_URL.replace(/^https:/, "wss:")}/${id}/attach`;
};

// An error body of the HTTP API: { error: { message, type, code, param } }.
function parseHttpError(status, bodyText) {
  let error = null;
  try { error = JSON.parse(bodyText)?.error; } catch {}
  return {
    status: Number(status) || 0,
    code: str(error?.code) || str(error?.type),
    message: str(error?.message).slice(0, 400),
    // The key or the project is refused, or the request itself is wrong: the same request again fails the same way.
    fatal: [400, 401, 403, 404, 422].includes(Number(status))
  };
}

// ---------- client events ----------

// Event ids for what the application sends; the service returns them as client_event_id.
function createIds(prefix = "ad") {
  let n = 0;
  const stem = String(prefix).replace(/[^\w-]/g, "").slice(0, 40) || "ad";
  return kind => `${stem}_${String(kind || "evt").replace(/[^\w-]/g, "").slice(0, 40)}_${++n}`;
}

const withId = (event, id) => (id ? { ...event, event_id: String(id).slice(0, LIMITS.eventId) } : event);

// Only the Responses settings can change in a running session; the type stays, or the update is refused.
const sessionUpdate = (responses, id) => withId({ type: "session.update", session: { delegation: { type: "responses", responses: { ...responses } } } }, id);
// The backend's tools replaced in a running session (the whole list: what is not in it is gone). The guide: "Send
// session.update with changes in session.delegation.responses to update the backend model, instructions, tools,
// tool_choice ... Omitted settings keep their current values." The answer is session.updated with client_event_id;
// the settings are validated after it (error responses_validation_failed, "not rolled back").
const toolsUpdate = (tools, id) => sessionUpdate({ tools: toFunctionTools(tools) }, id);
const sessionStart = (session, id) => withId({ type: "session.start", session }, id);

// With Responses delegation the id of an append must be null (a non-null one is refused).
function append(kind, content, id) {
  const text = String(content ?? "");
  if (estimateTokens(text) > LIMITS.appendTokens) throw new Error(`session.${kind}.append is limited to ${LIMITS.appendTokens} tokens: split the text first`);
  return withId({ type: `session.${kind}.append`, delegation_id: null, content: text }, id);
}
const commentaryAppend = (content, id) => append("commentary", content, id); // spoken, paraphrased
const thinkingAppend = (content, id) => append("thinking", content, id);     // silent context
const instructionsAppend = (content, id) => append("instructions", content, id); // behaviour; may interrupt speech

const inputMute = (on, id) => withId({ type: on ? "session.input_audio.mute" : "session.input_audio.unmute" }, id);

// A tool's result for the backend. `output` is a string; anything else is serialised, and a result too long for a
// model to read is cut with a note the model can see.
function toolOutputText(value) {
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value === undefined ? null : value); } catch { text = JSON.stringify({ error: "the result could not be serialised" }); }
  }
  if (text.length <= LIMITS.toolOutputChars) return text;
  return JSON.stringify({ truncated: true, note: "The result was too long and was cut.", head: text.slice(0, LIMITS.toolOutputChars - 200) });
}
const functionCallOutput = (callId, output, id) =>
  withId({ type: "response.item.create", item: { type: "function_call_output", call_id: String(callId), output: toolOutputText(output) } }, id);

// A typed message for the backend (the engine sends typed text there; the docs also allow typed input to GPT-Live
// through session.thinking.append with delegation_id: null, which the engine does not use).
const userMessage = (text, id) =>
  withId({ type: "response.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: String(text ?? "") }] } }, id);

const responseCreate = id => withId({ type: "response.create" }, id);
const sessionClose = id => withId({ type: "session.close" }, id);

// ---------- server events ----------

const ACKS = new Set(["session.input_audio.muted", "session.input_audio.unmuted", "session.instructions.appended",
  "session.thinking.appended", "session.commentary.appended"]);
// Known and of no use here: reflected audio (large, and without an event_id), fixtures, telephony, Decisions.
const QUIET = new Set(["session.output_audio.delta", "session.input_audio.append", "session.output_audio.fixture.playing",
  "session.output_audio.fixture.played", "transport.ringing", "transport.answered", "transport.failed", "transport.dtmf.received",
  "transport.dtmf.sent", "decision.event", "decision.item.created", "decision.item.deleted"]);
const RESPONSE_ENDS = new Set(["response.completed", "response.failed", "response.incomplete", "response.cancelled"]);
const CLOSE_REASONS = new Set(["close_requested", "expired", "content", "remote_hangup", "connection_lost"]);

function usageOf(usage, contextWindow) {
  const n = v => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    seconds: n(usage?.seconds), activeSeconds: n(usage?.active_seconds), pausedSeconds: n(usage?.paused_seconds),
    contextRatio: n(contextWindow?.usage_ratio)
  };
}

// A Responses usage object → { input, cached, output, reasoning } (null where the service gave nothing).
function backendUsageOf(usage) {
  const n = v => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    input: n(usage?.input_tokens), cached: n(usage?.input_tokens_details?.cached_tokens),
    output: n(usage?.output_tokens), reasoning: n(usage?.output_tokens_details?.reasoning_tokens)
  };
}

function sessionOf(session) {
  return {
    id: str(session?.id), model: str(session?.model),
    // Unix seconds at which the service ends the session; the docs give no fixed length.
    expiresAt: Number.isFinite(session?.expires_at) ? session.expires_at : null
  };
}

// A finished function call inside a response.event: the only place that has call_id, name and arguments together.
function functionCallOf(inner) {
  const item = inner?.item;
  if (inner?.type !== "response.output_item.done" || item?.type !== "function_call") return null;
  const callId = str(item.call_id), name = str(item.name);
  if (!callId || !name) return null;
  let args = {}, badArguments = false;
  const raw = typeof item.arguments === "string" ? item.arguments : "";
  if (raw.trim()) {
    try { args = JSON.parse(raw); } catch { badArguments = true; }
    if (!isObject(args)) { args = {}; badArguments = true; }
  }
  return { callId, name, args, badArguments, itemId: str(item.id) };
}

// One message of the sideband (or of the data channel) → { kind, type, eventId, ... }. Never throws.
//   started | updated      { session: { id, model, expiresAt } }
//   closed                 { reason, known, usage, session }
//   paused | resumed
//   usage                  { usage: { seconds, activeSeconds, pausedSeconds, contextRatio } }
//   transcript             { who: "user" | "assistant", delta, startMs, endMs }
//   delegation             { delegation: { id, target, responseId } }
//   response               { delegationId, inner, responseId, status, call?, ended, started, textDelta? }
//   error                  { error: { code, message, type, param, clientEventId } }
//   ack                    { clientEventId }
//   info                   { code }
//   quiet                  known, nothing to do
//   unknown                a type the docs do not have (or had not yet)
//   invalid                not JSON, or no type
function parseEvent(raw) {
  let e = raw;
  if (typeof raw === "string" || (raw && typeof raw === "object" && typeof raw.byteLength === "number")) {
    try { e = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")); } catch { return { kind: "invalid", type: "", eventId: "" }; }
  }
  if (!isObject(e) || typeof e.type !== "string" || !e.type) return { kind: "invalid", type: "", eventId: "" };
  const base = { type: e.type, eventId: str(e.event_id) };
  switch (e.type) {
    case "session.started": return { ...base, kind: "started", session: sessionOf(e.session) };
    case "session.updated": return { ...base, kind: "updated", session: sessionOf(e.session), clientEventId: str(e.client_event_id) };
    case "session.closed":
      return { ...base, kind: "closed", reason: str(e.reason), known: CLOSE_REASONS.has(e.reason), usage: usageOf(e.usage), session: sessionOf(e.session) };
    case "session.paused": return { ...base, kind: "paused" };
    case "session.resumed": return { ...base, kind: "resumed" };
    case "session.usage.updated": return { ...base, kind: "usage", usage: usageOf(e.usage, e.context_window) };
    case "session.input_transcript.delta":
    case "session.output_transcript.delta":
      return {
        ...base, kind: "transcript", who: e.type === "session.input_transcript.delta" ? "user" : "assistant", delta: str(e.delta),
        startMs: Number.isFinite(e.start_ms) ? e.start_ms : null, endMs: Number.isFinite(e.end_ms) ? e.end_ms : null
      };
    case "session.delegation.created":
      return { ...base, kind: "delegation", delegation: { id: str(e.delegation?.id), target: str(e.delegation?.target), responseId: str(e.delegation?.response_id) } };
    case "response.event": {
      const inner = isObject(e.event) ? e.event : {};
      const type = str(inner.type);
      const out = {
        ...base, kind: "response", delegationId: str(e.delegation_id), inner: type,
        responseId: str(inner.response?.id), status: str(inner.response?.status),
        started: type === "response.created", ended: RESPONSE_ENDS.has(type), failed: type === "response.failed" || type === "response.incomplete"
      };
      const call = functionCallOf(inner);
      if (call) out.call = call;
      // The backend's token use, on the end of a response (the docs: "read the backend response's usage from nested
      // response.completed events"): what the log needs to show the cache at work.
      if (out.ended && isObject(inner.response?.usage)) out.usage = backendUsageOf(inner.response.usage);
      if (type === "response.output_text.delta") out.textDelta = str(inner.delta);
      return out;
    }
    case "error":
      return {
        ...base, kind: "error",
        error: {
          code: str(e.error?.code), message: str(e.error?.message), type: str(e.error?.type), param: str(e.error?.param),
          clientEventId: str(e.error?.client_event_id)
        }
      };
    case "info": return { ...base, kind: "info", code: str(e.code) };
    default:
      if (ACKS.has(e.type)) return { ...base, kind: "ack", clientEventId: str(e.client_event_id) };
      if (QUIET.has(e.type)) return { ...base, kind: "quiet" };
      return { ...base, kind: "unknown" };
  }
}

// The sideband replays the last three seconds on every attach, with the original event ids. seen(id) says whether
// an id was met before and remembers it; an event without an id is never a repeat.
function createDeduper(capacity = 4000) {
  const ids = new Set();
  return {
    seen(eventId) {
      if (!eventId) return false;
      if (ids.has(eventId)) return true;
      ids.add(eventId);
      if (ids.size > capacity) ids.delete(ids.values().next().value);
      return false;
    },
    get size() { return ids.size; }
  };
}

// Which function calls of which backend response still owe a result. The rule of the API: a result for every call,
// then one response.create; a response.create while a result is missing is refused (function_call_outputs_required).
// Calls are grouped by the delegation they came in (response.event's delegation_id; "" for a response the
// application started itself, such as a typed message).
function createCallBook() {
  const groups = new Map(); // delegationId → { open: Set<callId>, ended, continued, calls }
  const known = new Set();  // every call id ever taken: a call runs once, whatever is replayed
  const group = key => {
    const k = key || "";
    if (!groups.has(k)) groups.set(k, { open: new Set(), ended: false, continued: false, calls: 0 });
    return groups.get(k);
  };
  return {
    // A backend response began (again): what follows belongs to a new round.
    started(delegationId) {
      const g = group(delegationId);
      g.ended = false; g.continued = false;
      if (!g.open.size) g.calls = 0; // calls still running belong to the round that is being continued
    },
    // → false when this call id was taken before.
    add(delegationId, callId) {
      if (!callId || known.has(callId)) return false;
      known.add(callId);
      const g = group(delegationId);
      g.open.add(callId); g.calls++; g.continued = false;
      return true;
    },
    // The call's result went out.
    settle(delegationId, callId) { group(delegationId).open.delete(callId); },
    // The backend response reached its end: no further call can come in this round.
    ended(delegationId) { group(delegationId).ended = true; },
    // → true once: every call of the round has its result, the round is over and it had calls to answer.
    // `force` skips waiting for the end of the round (the event that marks it may never come).
    shouldContinue(delegationId, force = false) {
      const g = group(delegationId);
      if (g.continued || g.open.size || !g.calls || !(g.ended || force)) return false;
      g.continued = true;
      return true;
    },
    // The service refused a response.create: the next shouldContinue() may answer true again.
    refused(delegationId) { group(delegationId).continued = false; },
    open(delegationId) { return delegationId === undefined ? [...groups.values()].reduce((n, g) => n + g.open.size, 0) : group(delegationId).open.size; },
    // Rounds that started and have not ended, or still owe results.
    busy() { return [...groups.values()].some(g => g.open.size > 0); },
    keys() { return [...groups.keys()]; },
    clear() { groups.clear(); }
  };
}

module.exports = {
  SESSIONS_URL, SOCKET_URL, DEFAULTS, LIMITS, VOICES, TOOL_EXPOSURES, normalizeSettings,
  estimateTokens, splitText, clipTokens,
  toFunctionTools, buildInput, buildSession, buildCreateBody, parseCreateResponse, attachUrl, parseHttpError,
  createIds, sessionStart, sessionUpdate, toolsUpdate, commentaryAppend, thinkingAppend, instructionsAppend, inputMute,
  toolOutputText, functionCallOutput, userMessage, responseCreate, sessionClose,
  parseEvent, createDeduper, createCallBook
};
