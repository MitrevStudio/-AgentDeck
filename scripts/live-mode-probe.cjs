// A manual probe of OpenAI's Live API for Live Mode. NOT a test and never run by CI: it talks to the real service
// and costs a little (well under a minute of a voice session).
//
//   OPENAI_API_KEY=... node scripts/live-mode-probe.cjs [--no-wait] [backend-model ...]
//
// The key is read from the environment only and is never printed. It uses the WebSocket transport (no microphone
// and no browser needed): it starts one session, feeds it silence, and reports
//   1. which event types arrive, and which of them Live Mode's parser does not know;
//   2. which backend model ids the service accepts for Responses delegation (the docs name several);
//   3. whether one function tool makes the round trip: a typed message → the backend calls the tool → the result
//      goes back → response.create → the backend finishes;
//   4. whether the backend's tools can be changed in a running session (what Live Mode's "areas" tool exposure
//      rests on, src/live-mode/tools/index.js): the backend is asked for a value whose tool it does not have, calls
//      open_probe_tools, the probe sends session.update with a tool list that has one tool more, and reports
//      whether the service accepted it (session.updated), whether a responses_validation_failed followed, and
//      whether the backend then called the new tool in the same turn - that is, in the response that continues from
//      the result of open_probe_tools, without a new request of the user. By default the result is held back
//      until session.updated came, as the engine does; with --no-wait it is sent right after the update, which
//      tells whether that wait is needed.
// What it cannot tell: anything about WebRTC, the sideband attach, standby (WebRTC only) or how it sounds.
const WebSocket = require("ws");
const P = require("../src/live-mode/protocol");

const key = (process.env.OPENAI_API_KEY || "").trim();
if (!key) {
  console.error("Set OPENAI_API_KEY in the environment first. Nothing was sent.");
  process.exit(2);
}
const models = process.argv.slice(2).filter(a => !a.startsWith("-"));
if (!models.length) models.push("gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-6-sol", "gpt-5.4-mini");

const NO_WAIT = process.argv.includes("--no-wait");
const TOTAL_MS = 150_000, VALIDATE_MS = 6000, TOOL_MS = 40_000, CLOSE_MS = 15_000, UPDATE_MS = 8000;
const TOOL = {
  name: "get_probe_value", description: "Returns the probe value. Call it when the user asks for the probe value.",
  parameters: { type: "object", properties: { label: { type: "string", description: "Any short label." } }, required: ["label"], additionalProperties: false }
};
// The tool that stands for open_tools, and the one that is not in the session until the update adds it.
const OPEN = {
  name: "open_probe_tools", description: "Makes more tools available. Call it when the user asks for something you have no tool for; then go on with the request in the same turn.",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false }
};
const SECOND = {
  name: "get_second_probe_value", description: "Returns the second probe value. Call it when the user asks for the second probe value.",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false }
};
const session = model => P.buildSession({
  model: "gpt-live-1.1", voice: "marin", audioFormat: { type: "audio/pcm", rate: 24000 },
  instructions: "You are a connection test. Be silent unless spoken to. Delegation policy: Delegate to the backend when the user asks for the probe value. Do not guess the result while waiting.",
  backend: {
    model, tools: [TOOL, OPEN], toolChoice: "auto", parallelToolCalls: false,
    instructions: "When asked for the probe value, call get_probe_value with any label and return its value in one short sentence. When asked for something you have no tool for, call open_probe_tools first and then use the tool it made available, in the same turn."
  }
});

const ids = P.createIds("probe");
const seen = {}, unknown = {}, inner = {}, errors = [];
const accepted = [], rejected = [];
// Step 4: the change of the tools in a running session.
const tools = { asked: false, opened: false, updateId: "", sentAt: 0, answer: "", answerMs: null, error: null, validation: null, secondCalled: false, finished: false, text: "" };
const report = { started: false, sessionId: "", expiresAt: null, toolCalled: false, toolArgs: null, continued: false, backendFinished: false, backendText: "", assistantSaid: "", usage: null, closeReason: "" };
const dedupe = P.createDeduper();
const book = P.createCallBook();
const waiters = new Set();
const until = (test, ms) => new Promise(resolve => {
  const w = { test, done: v => { clearTimeout(timer); waiters.delete(w); resolve(v); } };
  const timer = setTimeout(() => w.done(null), ms);
  waiters.add(w);
});

const ws = new WebSocket(P.SOCKET_URL, { headers: { Authorization: `Bearer ${key}` } });
const send = event => { if (ws.readyState === 1) ws.send(JSON.stringify(event)); };
let silence = null, finished = false;

function finish(code) {
  if (finished) return;
  finished = true;
  clearInterval(silence);
  try { ws.close(); } catch {}
  const line = (label, value) => console.log(`${label.padEnd(26)} ${value}`);
  console.log("\n--- Live API probe ---");
  line("session started", report.started ? `yes (${report.sessionId ? "id received" : "no id"}${report.expiresAt ? `, expires_at ${report.expiresAt}` : ""})` : "NO");
  line("backend models accepted", accepted.join(", ") || "(none)");
  line("backend models rejected", rejected.map(r => `${r.model} [${r.why}]`).join(", ") || "(none)");
  line("function tool called", report.toolCalled ? `yes, arguments ${JSON.stringify(report.toolArgs)}` : "NO");
  line("continued after result", report.continued ? "yes" : "NO");
  line("backend finished", report.backendFinished ? "yes" : "NO");
  if (report.backendText) line("backend text", JSON.stringify(report.backendText.slice(0, 200)));
  if (report.assistantSaid) line("assistant said", JSON.stringify(report.assistantSaid.slice(0, 200)));
  console.log("\n--- tools changed in a running session (session.update with delegation.responses.tools) ---");
  if (!tools.asked) line("tried", "no (the first tool round trip did not complete)");
  else {
    line("backend asked to open", tools.opened ? "yes (it called open_probe_tools)" : "NO - the backend did not call open_probe_tools; nothing below was measured");
    if (tools.opened) {
      line("update accepted", tools.answer === "updated" ? `yes (session.updated after ${tools.answerMs} ms)` : tools.answer === "error" ? `NO - error ${tools.error?.code || "(no code)"}: ${tools.error?.message || ""}` : `no answer within ${UPDATE_MS} ms`);
      line("validation afterwards", tools.validation ? `FAILED - ${tools.validation.message}` : `nothing within ${VALIDATE_MS} ms of the end`);
      line("result of open sent", NO_WAIT ? "right after the update (--no-wait)" : "after the service answered the update");
      line("new tool called same turn", tools.secondCalled ? "yes" : "NO");
      line("backend finished", tools.finished ? "yes" : "NO");
      if (tools.text) line("backend text", JSON.stringify(tools.text.slice(0, 200)));
      const good = tools.answer === "updated" && !tools.validation && tools.secondCalled;
      console.log(good
        ? `=> toolExposure "areas" works with this account and backend model${NO_WAIT ? ", even without waiting for session.updated" : ""}.`
        : "=> toolExposure \"areas\" would fall back to \"dispatch\" here (the engine does that by itself); setting \"dispatch\" saves the attempt.");
    }
  }
  line("final usage", report.usage ? JSON.stringify(report.usage) : "(no session.closed)");
  line("close reason", report.closeReason || "-");
  console.log("\nevent types received:");
  for (const [type, n] of Object.entries(seen).sort()) console.log(`  ${String(n).padStart(5)}  ${type}${unknown[type] ? "   <-- not known to src/live-mode/protocol.js" : ""}`);
  console.log("\nnested response.event types:");
  for (const [type, n] of Object.entries(inner).sort()) console.log(`  ${String(n).padStart(5)}  ${type}`);
  if (errors.length) {
    console.log("\nerror events:");
    for (const e of errors) console.log(`  ${e.code || "(no code)"}: ${e.message}${e.param ? ` [${e.param}]` : ""}`);
  }
  process.exit(code);
}

ws.on("unexpected-response", (_req, res) => {
  let body = "";
  res.on("data", chunk => { body += chunk; });
  res.on("end", () => {
    const info = P.parseHttpError(res.statusCode, body);
    console.error(`The service refused the connection: HTTP ${info.status} ${info.code} ${info.message}`);
    finish(1);
  });
});
ws.on("error", e => { console.error(`Connection error: ${e.code || e.message}`); finish(1); });
ws.on("close", () => { if (!finished) { console.error("The connection closed before the probe was done."); finish(1); } });

ws.on("message", data => {
  const ev = P.parseEvent(data);
  if (ev.kind === "invalid" || dedupe.seen(ev.eventId)) return;
  seen[ev.type] = (seen[ev.type] || 0) + 1;
  if (ev.kind === "unknown") unknown[ev.type] = true;
  if (ev.kind === "started") { report.started = true; report.sessionId = ev.session.id; report.expiresAt = ev.session.expiresAt; }
  if (ev.kind === "transcript" && ev.who === "assistant") report.assistantSaid += ev.delta;
  if (ev.kind === "error") errors.push(ev.error);
  // The answers to the change of the tools: session.updated or an error with the update's id; a failed validation
  // comes later, by itself.
  if (tools.updateId) {
    if (ev.kind === "updated" && ev.clientEventId === tools.updateId && !tools.answer) { tools.answer = "updated"; tools.answerMs = Date.now() - tools.sentAt; }
    if (ev.kind === "error" && ev.error.code === "responses_validation_failed" && (!ev.error.clientEventId || ev.error.clientEventId === tools.updateId)) tools.validation = ev.error;
    else if (ev.kind === "error" && ev.error.clientEventId === tools.updateId && !tools.answer) { tools.answer = "error"; tools.error = ev.error; }
  }
  if (ev.kind === "closed") { report.usage = ev.usage; report.closeReason = ev.reason; }
  if (ev.kind === "response") {
    inner[ev.inner] = (inner[ev.inner] || 0) + 1;
    if (ev.started) book.started(ev.delegationId);
    if (ev.textDelta) { if (tools.asked) tools.text += ev.textDelta; else report.backendText += ev.textDelta; }
    // A result goes back, and once every call of the round has one and the round is over the backend is continued.
    const answer = (callId, output) => {
      send(P.functionCallOutput(callId, output, ids("result")));
      book.settle(ev.delegationId, callId);
      if (book.shouldContinue(ev.delegationId)) { report.continued = true; send(P.responseCreate(ids("continue"))); }
    };
    if (ev.call && book.add(ev.delegationId, ev.call.callId)) {
      if (ev.call.name === OPEN.name) {
        tools.opened = true;
        tools.updateId = ids("tools");
        tools.sentAt = Date.now();
        send(P.toolsUpdate([TOOL, OPEN, SECOND], tools.updateId));
        const opened = { available: true, tools: [SECOND.name], note: "This tool is in your tool list now. Call it now, in this same turn." };
        if (NO_WAIT) answer(ev.call.callId, opened);
        else until(e => ((e.kind === "updated" && e.clientEventId === tools.updateId) || (e.kind === "error" && e.error.clientEventId === tools.updateId) ? e : null), UPDATE_MS).then(() => answer(ev.call.callId, opened));
      } else if (ev.call.name === SECOND.name) {
        tools.secondCalled = true;
        answer(ev.call.callId, { value: "grey-otter-17" });
      } else {
        report.toolCalled = true;
        report.toolArgs = ev.call.args;
        answer(ev.call.callId, { value: "blue-heron-42" });
      }
    }
    if (ev.ended) {
      book.ended(ev.delegationId);
      if (book.shouldContinue(ev.delegationId)) { report.continued = true; send(P.responseCreate(ids("continue"))); }
      else if (!book.open(ev.delegationId) && report.continued) { if (tools.asked) tools.finished = true; else report.backendFinished = true; }
    }
  }
  for (const w of [...waiters]) { const v = w.test(ev); if (v) w.done(v); }
});

ws.on("open", async () => {
  console.log(`Connected. Trying the backend models: ${models.join(", ")}`);
  setTimeout(() => { console.error("The probe took too long."); finish(1); }, TOTAL_MS);

  send(P.sessionStart(session(models[0]), ids("start")));
  if (!(await until(ev => ev.kind === "started" || ev.kind === "error", 20_000)) || !report.started) {
    console.error("No session.started arrived.");
    return finish(1);
  }
  // "Keep input audio running, including silence": 20 ms of silence (PCM16, 24 kHz, mono) fifty times a second.
  const quiet = Buffer.alloc(960).toString("base64");
  silence = setInterval(() => send({ type: "session.input_audio.append", audio: quiet }), 20);

  // The settings of the backend are checked after the fact: a model the project cannot use is reported by an
  // `error` with the code responses_validation_failed, a while after session.started / session.updated.
  for (let i = 0; i < models.length; i++) {
    if (i > 0) send(P.sessionUpdate({ model: models[i] }, ids("update")));
    const verdict = await until(ev => (ev.kind === "error" && (ev.error.code === "responses_validation_failed" || /model/i.test(ev.error.param + ev.error.message)) ? ev : null), VALIDATE_MS);
    if (verdict) rejected.push({ model: models[i], why: verdict.error.code || "error" });
    else accepted.push(models[i]);
  }
  if (!accepted.length) {
    console.error("No backend model was accepted: the function tool cannot be tried.");
  } else {
    if (accepted[0] !== models[models.length - 1]) {
      send(P.sessionUpdate({ model: accepted[0] }, ids("update")));
      await until(ev => ev.kind === "updated", 5000);
    }
    console.log(`Trying one function tool with ${accepted[0]}…`);
    send(P.userMessage("What is the probe value? Use the tool.", ids("typed")));
    send(P.responseCreate(ids("run")));
    await until(() => report.backendFinished, TOOL_MS);
    // A moment for the voice model to say the result (its transcript shows whether it does).
    await until(() => false, 4000);

    if (report.backendFinished) {
      console.log("Trying a change of the tools in the running session…");
      tools.asked = true;
      report.continued = false;
      send(P.userMessage("What is the second probe value? You have no tool for it yet: call open_probe_tools, then use the tool it makes available.", ids("typed")));
      send(P.responseCreate(ids("run")));
      await until(() => tools.finished, TOOL_MS);
      // A failed validation may come after session.updated: wait for it as long as for a model's.
      await until(() => tools.validation, VALIDATE_MS);
    }
  }
  send(P.sessionClose(ids("close")));
  await until(ev => ev.kind === "closed", CLOSE_MS);
  finish(report.started && report.toolCalled && report.backendFinished ? 0 : 1);
});
