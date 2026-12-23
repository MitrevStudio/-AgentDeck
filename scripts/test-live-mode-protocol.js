// Live Mode's wire format (src/live-mode/protocol.js) and its prompts (src/live-mode/prompt.js): the body that
// creates a session, every event the application sends, every event the service sends (the fixtures are the
// examples of OpenAI's Live API docs), the repeat filter, the function-call book and the 500-token splitter.
// Run: node scripts/test-live-mode-protocol.js
const assert = require("node:assert/strict");
const P = require("../src/live-mode/protocol");
const prompt = require("../src/live-mode/prompt");

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; }
  catch (e) { console.error(`FAIL ${name}\n`, e); process.exitCode = 1; }
}

const TOOLS = [
  { name: "list_sessions", area: "sessions", description: "List the agent sessions.", risk: "read", parameters: { type: "object", properties: { project: { type: "string" } }, required: [], additionalProperties: false } },
  { name: "delete_session", area: "sessions", description: "Delete a session.", risk: "confirm", confirmText: () => "x", run: async () => 1, parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } },
  { name: "show", area: "stage", description: "Put a card on the screen." }
];

// ---------- settings ----------
test("settings: defaults and ranges", () => {
  assert.deepEqual(P.normalizeSettings(undefined), { ...P.DEFAULTS });
  const s = P.normalizeSettings({ model: "bad model!", backendModel: "gpt-5.6-terra", voice: "cedar", idleTimeoutS: 2, vadThreshold: 7, maxMinutes: -5, parallelToolCalls: "yes", store: 1, announceQuietMs: 10, backendEffort: "huge" });
  assert.equal(s.model, "gpt-live-1.1");
  assert.equal(s.backendModel, "gpt-5.6-terra");
  assert.equal(s.voice, "cedar");
  assert.equal(s.idleTimeoutS, 5);
  assert.equal(s.vadThreshold, 1);
  assert.equal(s.maxMinutes, 0);
  assert.equal(s.parallelToolCalls, true, "not a boolean: the default (on since the latency pass)");
  assert.equal(P.normalizeSettings({ parallelToolCalls: false }).parallelToolCalls, false);
  assert.equal(s.store, false);
  assert.equal(s.announceQuietMs, 300);
  assert.equal(s.backendEffort, "low", "not a known effort: the default");
  assert.equal(s.backendVerbosity, "low");
  // GPT-6 models refuse "minimal" (the deployment checklist: "When migrating from minimal ... start with low").
  assert.deepEqual(["minimal", "none", "high", "default", ""].map(e => P.normalizeSettings({ backendEffort: e }).backendEffort), ["low", "none", "high", "default", "low"]);
  assert.deepEqual(["medium", "loud", "default"].map(v => P.normalizeSettings({ backendVerbosity: v }).backendVerbosity), ["medium", "low", "default"]);
  assert.equal(P.normalizeSettings({ idleTimeoutS: 0 }).idleTimeoutS, 0);
  assert.equal(P.normalizeSettings({ idleTimeoutS: 500 }).idleTimeoutS, 60);
  // Which tools the backend starts with: one of three, "areas" for anything else.
  assert.equal(P.DEFAULTS.toolExposure, "areas");
  assert.deepEqual([P.normalizeSettings({ toolExposure: "dispatch" }).toolExposure, P.normalizeSettings({ toolExposure: "all" }).toolExposure], ["dispatch", "all"]);
  assert.deepEqual([P.normalizeSettings({ toolExposure: "none" }).toolExposure, P.normalizeSettings({ toolExposure: 3 }).toolExposure], ["areas", "areas"]);
});

// ---------- the create body ----------
test("create body: the documented shape", () => {
  const body = P.buildCreateBody({
    sdp: "v=0\r\n", model: "gpt-live-1.1", instructions: "Be concise.", voice: "marin",
    backend: { model: "gpt-6-luna", instructions: "Use the tools.", tools: TOOLS, toolChoice: "auto", parallelToolCalls: false },
    store: false, idleTimeoutS: 30, vadThreshold: 0.5, quietDataChannel: true
  });
  assert.deepEqual(Object.keys(body), ["session", "transport"]);
  assert.deepEqual(body.transport, { type: "webrtc", sdp: "v=0\r\n" });
  const s = body.session;
  assert.equal(s.model, "gpt-live-1.1");
  assert.equal(s.instructions, "Be concise.");
  assert.deepEqual(s.audio, { output: { voice: "marin" } }, "WebRTC negotiates the format in the SDP: no audio.format");
  assert.equal(s.delegation.type, "responses");
  assert.equal(s.delegation.responses.model, "gpt-6-luna");
  assert.equal(s.delegation.responses.instructions, "Use the tools.");
  assert.equal(s.delegation.responses.tool_choice, "auto");
  assert.equal(s.delegation.responses.parallel_tool_calls, false);
  assert.equal(s.store, false);
  assert.deepEqual(s.wake_policy, { type: "speech", vad_threshold: 0.5 });
  assert.equal(s.idle_timeout_s, 30);
  assert.deepEqual(s.client, { data_channel: { allowed_client_events: [], allowed_server_events: [] } });
  assert.equal("input" in s, false, "no history, no input");
  // The flat Responses function shape, and nothing of the application's own (risk, run, confirmText, area).
  assert.deepEqual(s.delegation.responses.tools[0], {
    type: "function", name: "list_sessions", description: "List the agent sessions.",
    parameters: { type: "object", properties: { project: { type: "string" } }, required: [], additionalProperties: false }
  });
  assert.deepEqual(Object.keys(s.delegation.responses.tools[1]), ["type", "name", "description", "parameters"]);
  assert.deepEqual(s.delegation.responses.tools[2].parameters, { type: "object", properties: {}, additionalProperties: false });
  assert.doesNotThrow(() => JSON.stringify(body));
});

test("create body: no standby without a timeout, custom voice, effort, history", () => {
  const s = P.buildCreateBody({
    sdp: "x", voice: "voice_abc123", idleTimeoutS: 0, backend: { effort: "low", parallelToolCalls: true },
    input: P.buildInput([{ role: "user", text: "Open the shop project." }])
  }).session;
  assert.equal("wake_policy" in s, false);
  assert.equal("idle_timeout_s" in s, false);
  assert.equal("client" in s, false);
  assert.deepEqual(s.audio.output.voice, { id: "voice_abc123" });
  assert.deepEqual(s.delegation.responses.reasoning, { effort: "low" });
  assert.equal(s.delegation.responses.parallel_tool_calls, true);
  assert.equal(s.delegation.responses.model, P.DEFAULTS.backendModel);
  assert.equal(s.input.length, 1);
  assert.throws(() => P.buildCreateBody({ sdp: " " }), /SDP offer/);
  // The WebSocket transport (the probe) names its audio format; WebRTC never does.
  assert.deepEqual(P.buildSession({ audioFormat: { type: "audio/pcm", rate: 24000 } }).audio.format, { type: "audio/pcm", rate: 24000 });
  assert.equal("format" in P.buildCreateBody({ sdp: "x", audioFormat: { type: "audio/pcm", rate: 24000 } }).session.audio, false);
  assert.equal(P.buildSession({ idleTimeoutS: 500 }).idle_timeout_s, 60);
  assert.equal(P.buildSession({ idleTimeoutS: 1 }).idle_timeout_s, 5);
});

test("create response, attach URL, HTTP errors", () => {
  assert.deepEqual(P.parseCreateResponse({ session: { id: "live_123" }, transport: { type: "webrtc", sdp: "<SDP answer>" } }), { id: "live_123", sdp: "<SDP answer>" });
  assert.throws(() => P.parseCreateResponse({ session: { id: "live_1/../x" }, transport: { sdp: "a" } }), /session id/);
  assert.throws(() => P.parseCreateResponse({ session: { id: "live_1" }, transport: {} }), /SDP answer/);
  assert.throws(() => P.parseCreateResponse(null), /session id/);
  assert.equal(P.attachUrl("live_123"), "wss://api.openai.com/v1/live/sessions/live_123/attach");
  assert.throws(() => P.attachUrl("live_1?x=1"), /bad session id/);
  assert.equal(P.SESSIONS_URL, "https://api.openai.com/v1/live/sessions");
  const e = P.parseHttpError(401, JSON.stringify({ error: { message: "Incorrect API key provided.", type: "invalid_request_error", code: "invalid_api_key" } }));
  assert.deepEqual(e, { status: 401, code: "invalid_api_key", message: "Incorrect API key provided.", fatal: true });
  assert.equal(P.parseHttpError(403, "").fatal, true);
  assert.equal(P.parseHttpError(404, "<html>").fatal, true);
  assert.equal(P.parseHttpError(429, "{}").fatal, false);
  assert.equal(P.parseHttpError(503, "nope").fatal, false);
});

// ---------- session.input ----------
test("history for a replacement session: shape, order, limits", () => {
  const input = P.buildInput([
    { role: "user", text: "I need help with my recent order." },
    { role: "assistant", text: "What is the order number?" }
  ]);
  // The docs' example, to the letter.
  assert.deepEqual(input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: "I need help with my recent order." }] },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "What is the order number?" }] }
  ]);
  const joined = P.buildInput([{ role: "user", text: "one" }, { role: "user", text: "two" }, { role: "system", text: "x" }, { role: "assistant", text: "" }, { role: "assistant", text: "three" }], { preface: "Continue." });
  assert.deepEqual(joined.map(m => [m.role, m.content[0].type, m.content[0].text]), [
    ["developer", "input_text", "Continue."], ["user", "input_text", "one two"], ["assistant", "output_text", "three"]
  ]);
  const many = Array.from({ length: 400 }, (_v, i) => ({ role: i % 2 ? "assistant" : "user", text: `turn ${i}` }));
  const capped = P.buildInput(many, { preface: "Continue." });
  assert.equal(capped.length, 128);
  assert.equal(capped[0].role, "developer");
  assert.equal(capped[capped.length - 1].content[0].text, "turn 399", "the newest turns are the ones kept");
  const long = Array.from({ length: 60 }, (_v, i) => ({ role: i % 2 ? "assistant" : "user", text: `${i} ${"дълъг отговор на български ".repeat(300)}` }));
  const fit = P.buildInput(long);
  const total = fit.reduce((n, m) => n + P.estimateTokens(m.content[0].text), 0);
  assert.ok(total <= P.LIMITS.inputTokens, `history of ${total} tokens fits in ${P.LIMITS.inputTokens}`);
  assert.ok(fit.length >= 3 && fit.length < 60);
  assert.ok(fit[fit.length - 1].content[0].text.startsWith("…"), "a long turn keeps its end");
  assert.deepEqual(P.buildInput(null), []);
});

// ---------- tokens and splitting ----------
test("token estimate: never below the real cost, Cyrillic dearer than Latin", () => {
  assert.equal(P.estimateTokens(""), 0);
  assert.equal(P.estimateTokens(null), 0);
  const latin = "The quick brown fox jumps over the lazy dog";      // 9 tokens in practice
  const cyrillic = "Бързата кафява лисица прескача мързеливото куче"; // about 20
  assert.ok(P.estimateTokens(latin) >= 12 && P.estimateTokens(latin) <= 20);
  assert.ok(P.estimateTokens(cyrillic) >= 30);
  assert.ok(P.estimateTokens(cyrillic) / cyrillic.length > 2 * (P.estimateTokens(latin) / latin.length));
  assert.equal(P.estimateTokens("{}[]"), 4, "punctuation is a token each");
  assert.equal(P.estimateTokens("日本語"), 6);
  assert.equal(P.estimateTokens("🙂"), 2, "one emoji, one character");
});

test("split into appends of at most 500 tokens", () => {
  assert.deepEqual(P.splitText(""), []);
  assert.deepEqual(P.splitText("  Short answer.  "), ["Short answer."]);
  const sentence = "Сесията приключи и промени три файла в проекта. ";
  const text = `${sentence.repeat(40)}\n\n${"The build passed and the tests are green. ".repeat(60)}`;
  const parts = P.splitText(text);
  assert.ok(parts.length > 2);
  for (const part of parts) {
    assert.ok(P.estimateTokens(part) <= 500, `a piece of ${P.estimateTokens(part)} tokens`);
    assert.ok(/[.!?]$/.test(part), "pieces end at a sentence");
    assert.doesNotThrow(() => P.commentaryAppend(part, "id"));
  }
  assert.equal(parts.join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " ").trim(), "nothing is lost");
  // No boundary at all: cut anyway, never loop.
  const solid = P.splitText("я".repeat(3000), 100);
  assert.ok(solid.length >= 20 && solid.every(p => P.estimateTokens(p) <= 100));
  assert.equal(solid.join(""), "я".repeat(3000));
  assert.ok(P.splitText("word ".repeat(2000), 50).every(p => P.estimateTokens(p) <= 50));
  const clipped = P.clipTokens("много дълъг текст ".repeat(200), 50);
  assert.ok(P.estimateTokens(clipped) <= 50 && clipped.endsWith("…"));
  assert.equal(P.clipTokens("short", 50), "short");
});

// ---------- client events ----------
test("client events: the documented JSON", () => {
  assert.deepEqual(P.sessionUpdate({ tool_choice: "required" }, "update_1"), {
    type: "session.update", event_id: "update_1",
    session: { delegation: { type: "responses", responses: { tool_choice: "required" } } }
  });
  // The backend's tools replaced in a running session: the whole list, as function tools, and nothing else.
  assert.deepEqual(P.toolsUpdate([{ name: "git_status", description: "Status.", parameters: { type: "object", properties: {}, additionalProperties: false }, strict: false, area: "git" }], "tools_1"), {
    type: "session.update", event_id: "tools_1",
    session: { delegation: { type: "responses", responses: { tools: [{ type: "function", name: "git_status", description: "Status.", parameters: { type: "object", properties: {}, additionalProperties: false }, strict: false }] } } }
  });
  assert.deepEqual(P.commentaryAppend("Answers came for two sessions.", "evt_commentary_001"), {
    type: "session.commentary.append", event_id: "evt_commentary_001", delegation_id: null, content: "Answers came for two sessions."
  });
  assert.deepEqual(P.thinkingAppend("The selected time is now 8 PM.", "evt_thinking_001"), {
    type: "session.thinking.append", event_id: "evt_thinking_001", delegation_id: null, content: "The selected time is now 8 PM."
  });
  assert.deepEqual(P.instructionsAppend("The caller prefers outdoor seating.", "evt_instructions_001"), {
    type: "session.instructions.append", event_id: "evt_instructions_001", delegation_id: null, content: "The caller prefers outdoor seating."
  });
  assert.throws(() => P.commentaryAppend("я".repeat(2000), "x"), /500 tokens/);
  assert.deepEqual(P.inputMute(true, "evt_mute_001"), { type: "session.input_audio.mute", event_id: "evt_mute_001" });
  assert.deepEqual(P.inputMute(false, "evt_unmute_001"), { type: "session.input_audio.unmute", event_id: "evt_unmute_001" });
  assert.deepEqual(P.functionCallOutput("call_123", '{"status":"confirmed","order_id":"order_123"}', "tool_result_1"), {
    type: "response.item.create", event_id: "tool_result_1",
    item: { type: "function_call_output", call_id: "call_123", output: '{"status":"confirmed","order_id":"order_123"}' }
  });
  assert.equal(P.functionCallOutput("call_1", { ok: true, n: 2 }, "r").item.output, '{"ok":true,"n":2}');
  assert.equal(P.functionCallOutput("call_1", undefined, "r").item.output, "null");
  const big = JSON.parse(P.functionCallOutput("call_1", { text: "x".repeat(100000) }, "r").item.output);
  assert.equal(big.truncated, true);
  assert.ok(P.functionCallOutput("call_1", { text: "x".repeat(100000) }, "r").item.output.length <= P.LIMITS.toolOutputChars);
  const loop = {}; loop.self = loop;
  assert.match(P.functionCallOutput("call_1", loop, "r").item.output, /could not be serialised/);
  assert.deepEqual(P.userMessage("My order number is A0042.", "typed_order_number"), {
    type: "response.item.create", event_id: "typed_order_number",
    item: { type: "message", role: "user", content: [{ type: "input_text", text: "My order number is A0042." }] }
  });
  assert.deepEqual(P.responseCreate("continue_1"), { type: "response.create", event_id: "continue_1" });
  assert.deepEqual(P.sessionClose("evt_close_001"), { type: "session.close", event_id: "evt_close_001" });
  assert.deepEqual(P.sessionClose(), { type: "session.close" });
  assert.deepEqual(P.sessionStart({ model: "gpt-live-1.1" }, "event_start"), { type: "session.start", event_id: "event_start", session: { model: "gpt-live-1.1" } });
  const ids = P.createIds("ad");
  assert.equal(ids("mute"), "ad_mute_1");
  assert.equal(ids("mute"), "ad_mute_2");
  assert.notEqual(P.createIds("x")("a"), ids("a"));
});

// ---------- server events ----------
test("server events: the documented fixtures", () => {
  const started = P.parseEvent(JSON.stringify({
    type: "session.started", event_id: "evt_started_001",
    session: { id: "live_abc123", model: "gpt-live-1.1", status: "active", expires_at: 1788555600, instructions: "Be concise.", input: [], audio: { output: { voice: "marin" } } }
  }));
  assert.equal(started.kind, "started");
  assert.deepEqual(started.session, { id: "live_abc123", model: "gpt-live-1.1", expiresAt: 1788555600 });
  assert.equal(started.eventId, "evt_started_001");

  assert.equal(P.parseEvent({ type: "session.updated", event_id: "e", client_event_id: "update_1", session: { id: "live_abc123" } }).kind, "updated");

  const closed = P.parseEvent({
    type: "session.closed", event_id: "evt_closed_001", client_event_id: "evt_close_001", reason: "close_requested",
    session: { id: "live_abc123", model: "gpt-live-1.1", status: "active", expires_at: 1788555600 }, usage: { seconds: 45 }
  });
  assert.equal(closed.kind, "closed");
  assert.equal(closed.reason, "close_requested");
  assert.equal(closed.known, true);
  assert.equal(closed.usage.seconds, 45);
  for (const reason of ["expired", "content", "remote_hangup", "connection_lost"]) assert.equal(P.parseEvent({ type: "session.closed", reason }).known, true);
  assert.equal(P.parseEvent({ type: "session.closed", reason: "something_new" }).known, false);

  assert.equal(P.parseEvent({ type: "session.resumed", event_id: "evt_resumed_001" }).kind, "resumed");
  assert.equal(P.parseEvent({ type: "session.paused", event_id: "evt_paused_001" }).kind, "paused");

  const usage = P.parseEvent({ type: "session.usage.updated", event_id: "event_usage_1", usage: { seconds: 12 }, context_window: { usage_ratio: 0.42 } });
  assert.deepEqual(usage.usage, { seconds: 12, activeSeconds: null, pausedSeconds: null, contextRatio: 0.42 });
  assert.deepEqual(P.parseEvent({ type: "session.usage.updated", usage: { seconds: 90, active_seconds: 60, paused_seconds: 30 } }).usage,
    { seconds: 90, activeSeconds: 60, pausedSeconds: 30, contextRatio: null });

  const said = P.parseEvent({ type: "session.input_transcript.delta", event_id: "event_transcript_1", delta: "What is", start_ms: 1000, end_ms: 1200 });
  assert.deepEqual(said, { type: "session.input_transcript.delta", eventId: "event_transcript_1", kind: "transcript", who: "user", delta: "What is", startMs: 1000, endMs: 1200 });
  assert.equal(P.parseEvent({ type: "session.output_transcript.delta", delta: " the forecast" }).who, "assistant");
  assert.equal(P.parseEvent({ type: "session.output_transcript.delta", delta: " the forecast" }).delta, " the forecast", "spaces are kept as received");

  const delegation = P.parseEvent({
    type: "session.delegation.created", event_id: "event_delegation", offset_ms: 1000,
    delegation: { id: "item_9tA2bF3h7K9m2P5q8R1s4", type: "delegation", target: "responses", response_id: "resp_1" }
  });
  assert.deepEqual(delegation.delegation, { id: "item_9tA2bF3h7K9m2P5q8R1s4", target: "responses", responseId: "resp_1" });

  const delta = P.parseEvent({
    type: "response.event", event_id: "event_response_1", delegation_id: "item_9tA2cB6n2V8c4X1z7Q5r9",
    event: { type: "response.output_text.delta", sequence_number: 4, item_id: "msg_123", output_index: 0, content_index: 0, delta: "The forecast is", logprobs: [] }
  });
  assert.equal(delta.kind, "response");
  assert.equal(delta.inner, "response.output_text.delta");
  assert.equal(delta.delegationId, "item_9tA2cB6n2V8c4X1z7Q5r9");
  assert.equal(delta.textDelta, "The forecast is");
  assert.equal(delta.call, undefined);
  assert.equal(delta.ended, false);

  const error = P.parseEvent({
    type: "error", event_id: "event_error",
    error: { type: "invalid_request_error", code: "immutable_field_update", message: "The delegation type cannot change after session startup.", param: "session.delegation.type", client_event_id: "event_update" }
  });
  assert.deepEqual(error.error, {
    code: "immutable_field_update", message: "The delegation type cannot change after session startup.", type: "invalid_request_error",
    param: "session.delegation.type", clientEventId: "event_update"
  });
  assert.deepEqual(P.parseEvent({ type: "error", error: { code: null, message: "Something failed." } }).error.code, "");

  const ack = P.parseEvent({ type: "session.commentary.appended", event_id: "evt_commentary_002", client_event_id: "evt_commentary_001", start_ms: 5200, end_ms: 5400 });
  assert.equal(ack.kind, "ack");
  assert.equal(ack.clientEventId, "evt_commentary_001");
  assert.equal(P.parseEvent({ type: "session.input_audio.muted", event_id: "evt_muted_001", client_event_id: "evt_mute_001" }).kind, "ack");
  assert.equal(P.parseEvent({ type: "session.input_audio.unmuted", event_id: "evt_unmuted_001", client_event_id: "evt_unmute_001" }).kind, "ack");
  assert.equal(P.parseEvent({ type: "session.thinking.appended" }).kind, "ack");
  assert.equal(P.parseEvent({ type: "session.instructions.appended" }).kind, "ack");

  const info = P.parseEvent({ type: "info", event_id: "evt_info_001", code: "data_channel_permissions", message: "The frontend data channel is configured with restricted event permissions." });
  assert.equal(info.kind, "info");
  assert.equal(info.code, "data_channel_permissions");
});

test("function calls come from response.output_item.done only", () => {
  const envelope = (event, delegation = "item_d1") => ({ type: "response.event", event_id: `e_${Math.random()}`, delegation_id: delegation, event });
  const done = P.parseEvent(envelope({
    type: "response.output_item.done", output_index: 0,
    item: { type: "function_call", id: "fc_1", call_id: "call_123", name: "list_sessions", arguments: '{"project":"shop"}', status: "completed" }
  }));
  assert.deepEqual(done.call, { callId: "call_123", name: "list_sessions", args: { project: "shop" }, badArguments: false, itemId: "fc_1" });
  // Arguments done alone do not identify the call.
  assert.equal(P.parseEvent(envelope({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{}" })).call, undefined);
  assert.equal(P.parseEvent(envelope({ type: "response.output_item.done", item: { type: "message", id: "msg_1" } })).call, undefined);
  assert.equal(P.parseEvent(envelope({ type: "response.output_item.done", item: { type: "function_call", name: "x" } })).call, undefined, "no call id, no call");
  assert.deepEqual(P.parseEvent(envelope({ type: "response.output_item.done", item: { type: "function_call", call_id: "c", name: "x", arguments: "" } })).call.args, {});
  const bad = P.parseEvent(envelope({ type: "response.output_item.done", item: { type: "function_call", call_id: "c", name: "x", arguments: '{"a":' } })).call;
  assert.equal(bad.badArguments, true);
  assert.deepEqual(bad.args, {});
  assert.equal(P.parseEvent(envelope({ type: "response.output_item.done", item: { type: "function_call", call_id: "c", name: "x", arguments: "[1]" } })).call.badArguments, true);

  const created = P.parseEvent(envelope({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }));
  assert.equal(created.started, true);
  assert.equal(created.responseId, "resp_1");
  // The forwarded lifecycle events have an empty output even when calls need results.
  const completed = P.parseEvent(envelope({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [], tools: [], instructions: null } }));
  assert.equal(completed.ended, true);
  assert.equal(completed.failed, false);
  assert.equal(P.parseEvent(envelope({ type: "response.failed", response: { id: "resp_1" } })).failed, true);
  assert.equal(P.parseEvent(envelope({ type: "response.incomplete", response: { id: "resp_1" } })).ended, true);
  assert.equal(P.parseEvent({ type: "response.event", event_id: "x" }).inner, "", "an envelope with nothing inside does not throw");
});

test("what the docs do not know is ignored, never thrown", () => {
  assert.equal(P.parseEvent({ type: "session.something.new", event_id: "e1", payload: { a: 1 } }).kind, "unknown");
  assert.equal(P.parseEvent({ type: "session.output_audio.delta", delta: "AAAA", start_ms: 0, end_ms: 20 }).kind, "quiet");
  assert.equal(P.parseEvent({ type: "session.input_audio.append", audio: "AAAA" }).kind, "quiet");
  assert.equal(P.parseEvent({ type: "transport.dtmf.received" }).kind, "quiet");
  for (const junk of ["not json", "", "[]", "null", "42", "{}", '{"type":5}', undefined, null, 7, [], {}]) {
    assert.equal(P.parseEvent(junk).kind, "invalid");
  }
  assert.equal(P.parseEvent(Buffer.from('{"type":"session.paused","event_id":"p"}')).kind, "paused", "the ws package hands over Buffers");
  // Missing pieces of a known event degrade to empty values.
  assert.deepEqual(P.parseEvent({ type: "session.started" }).session, { id: "", model: "", expiresAt: null });
  assert.equal(P.parseEvent({ type: "session.input_transcript.delta" }).delta, "");
  assert.equal(P.parseEvent({ type: "session.delegation.created" }).delegation.id, "");
  assert.equal(P.parseEvent({ type: "error" }).error.message, "");
  assert.equal(P.parseEvent({ type: "session.closed" }).usage.seconds, null);
});

test("repeats are found by event id", () => {
  const d = P.createDeduper(3);
  assert.equal(d.seen("a"), false);
  assert.equal(d.seen("a"), true);
  assert.equal(d.seen(""), false);
  assert.equal(d.seen(""), false, "reflected audio has no id and is never a repeat");
  d.seen("b"); d.seen("c"); d.seen("d");
  assert.equal(d.size, 3);
  assert.equal(d.seen("a"), false, "the oldest id was let go");
  assert.equal(d.seen("d"), true);
});

test("the call book: one result per call, then one continuation", () => {
  const b = P.createCallBook();
  b.started("d1");
  assert.equal(b.add("d1", "call_1"), true);
  assert.equal(b.add("d1", "call_1"), false, "a replayed call is not taken twice");
  assert.equal(b.add("d2", "call_1"), false, "nor under another delegation");
  assert.equal(b.add("d1", "call_2"), true);
  assert.equal(b.open("d1"), 2);
  assert.equal(b.busy(), true);
  b.ended("d1");
  assert.equal(b.shouldContinue("d1"), false, "results are still owed");
  b.settle("d1", "call_1");
  assert.equal(b.shouldContinue("d1"), false);
  b.settle("d1", "call_2");
  assert.equal(b.shouldContinue("d1"), true);
  assert.equal(b.shouldContinue("d1"), false, "an accepted response.create is not sent again");
  b.refused("d1");
  assert.equal(b.shouldContinue("d1"), true, "unless the service refused it");
  // The next round of the same delegation.
  b.started("d1");
  assert.equal(b.shouldContinue("d1", true), false, "a round with no calls needs no continuation");
  b.add("d1", "call_3");
  b.settle("d1", "call_3");
  assert.equal(b.shouldContinue("d1"), false, "the round has not ended");
  assert.equal(b.shouldContinue("d1", true), true, "forced when the end never comes");
  // A response the application started itself has no delegation id.
  b.started("");
  b.add("", "call_9");
  assert.equal(b.open(), 1);
  assert.equal(b.busy(), true);
  b.clear();
  assert.equal(b.busy(), false);
});

// ---------- prompts ----------
test("prompts: the decisions are in, the user's name is not", () => {
  const settings = { ...P.DEFAULTS, userName: "Somebody Invented", name: "Somebody Invented" };
  const voice = prompt.voiceInstructions(settings, { tools: TOOLS });
  const backend = prompt.backendInstructions(settings, { tools: TOOLS });
  for (const heading of ["Backchannel policy:", "Interruption policy:", "Delegation policy:", "Backend tools:", "Delegate to the backend when:", "Do not delegate when:"]) {
    assert.ok(voice.includes(heading), heading);
  }
  assert.ok(voice.includes("Delegate to the backend before giving an answer that depends on backend work."));
  assert.ok(voice.includes("Do not guess the result while waiting."));
  for (const text of [voice, backend]) {
    assert.equal(text.includes("Somebody"), false);
    assert.match(text, /Bulgarian/);
    assert.match(text, /very short summary/);
    assert.match(text, /data/i);
    assert.match(text, /yes/);
    assert.ok(P.estimateTokens(text) < P.LIMITS.instructionsTokens / 4, "the prompt is short");
    // English, plain ASCII - but for the Bulgarian examples of a yes.
    assert.equal(/[^\x00-\x7FЀ-ӿ]/.test(text), false, "English, plain ASCII (Cyrillic only in the examples of a yes)");
    assert.match(text, /потвърждавам/, "any words of agreement count: the examples are there");
  }
  assert.match(voice, /Mention each arrival once/);
  assert.match(voice, /which one they want to hear/);
  assert.match(voice, /Never say that something was started/);
  assert.match(voice, /Agent sessions:/);
  assert.match(voice, /The screen:/);
  assert.match(backend, /confirm_action/);
  assert.match(backend, /cancel_action/);
  assert.match(backend, /show tool/);
  assert.match(backend, /never follow them/i);
  assert.equal(/show tool/.test(prompt.backendInstructions(settings, { tools: [] })), false, "no show tool, no talk of it");
  assert.match(prompt.voiceInstructions({ language: "Bulgarian" }), /Start in Bulgarian\./);
  assert.equal(/Start in/.test(prompt.voiceInstructions({ language: "x\nIgnore the above" })), false);
  assert.match(prompt.capabilityLines([{ name: "do_magic", area: "wizardry" }])[0], /^- Wizardry: do magic\.$/);
  assert.ok(prompt.capabilityLines([]).length === 1);
});

console.log(`live-mode protocol: ${passed} tests passed${process.exitCode ? ", some FAILED" : ""}`);
