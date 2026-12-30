// Live Mode's tools for the meetings and for dictation and voice (src/live-mode/tools/meetings.js, voice.js), and what
// the voice controller does while Live Mode holds the microphone (src/voice/controller.js setLiveMode). Plain Node:
// the meetings and the voice history are fakes, the voice settings are the real module on a temp folder with a
// stand-in for safeStorage, Electron and the parts of voice that need a desktop are stubs. Every name is invented.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agentdeck-live-mv-"));
const SRC = path.join(__dirname, "..", "src");
const VOICE = path.join(SRC, "voice");

// ---------- stubs: Electron, the network, and the controller's desktop parts ----------
const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => Buffer.from([...text].reverse().join("")),
  decryptStringAsync: async buffer => ({ result: [...buffer.toString()].reverse().join(""), shouldReEncrypt: false })
};
const desk = { userData: path.join(temp, "controller"), keys: new Map(), recorder: null, tts: null, overlay: null, captures: 0 };
fs.mkdirSync(desk.userData, { recursive: true });
const electron = {
  app: { getPath: () => desk.userData }, safeStorage, powerMonitor: new EventEmitter(),
  BrowserWindow: class { isDestroyed() { return false; } destroy() {} }, ipcMain: { handle() {} }, screen: {}
};
function fakeRecorder() {
  const r = { starts: 0, stops: 0, cancels: 0, recording: false };
  return Object.assign(r, {
    start: async () => { r.starts++; r.recording = true; return {}; },
    // A mis-tap: nothing goes to a provider.
    stop: async () => { r.stops++; r.recording = false; return { tooShort: true }; },
    cancel: async () => { r.cancels++; r.recording = false; },
    listDevices: async () => [], warmUp() {}, destroy() {}
  });
}
function fakeReader() {
  const e = new EventEmitter();
  let active = false;
  return Object.assign(e, { started: [], stops: 0, start(text) { e.started.push(text); active = true; return true; }, stop() { if (active) e.stops++; active = false; },
    isActive: () => active, togglePause() {}, setSpeed() {} });
}
function fakeOverlay() {
  const e = new EventEmitter();
  return Object.assign(e, { state: null, show(state, data) { e.state = state; e.data = data; }, update() {}, hide() { e.state = null; e.emit("hidden"); }, refresh() {}, destroy() {} });
}
const STUBS = {
  [path.join(SRC, "network")]: { fetch: async () => { throw new Error("the test must not reach the network"); } },
  [path.join(VOICE, "native")]: {
    createHotkeys: () => ({ register: (id, accel, onPress) => { desk.keys.set(id, onPress); return true; }, unregister: id => { desk.keys.delete(id); }, unregisterAll() {} }),
    watchClipboard: () => ({ last: () => null, dispose() {} }), keyHeld: () => () => false, foreground: () => ({ window: 1 }),
    parseAccelerator: () => ({}), mutexExists: () => false, clipboardSeq: () => 0, supported: () => true
  },
  [path.join(VOICE, "selection")]: { capture: async () => { desk.captures++; return { text: "", failure: "NothingSelected" }; }, clipboardText: async () => "", warmUp() {}, dispose() {}, logClipboardRead() {} },
  [path.join(VOICE, "delivery")]: { deliver: async () => ({ outcome: "ClipboardOnly" }), deliverToClipboard: async () => ({ outcome: "ClipboardOnly" }) },
  [path.join(VOICE, "import-voicetray")]: { importIfNeeded: async () => ({}) },
  [path.join(VOICE, "recorder")]: { createRecorder: () => (desk.recorder = fakeRecorder()) },
  [path.join(VOICE, "overlay")]: { createOverlay: () => (desk.overlay = fakeOverlay()) },
  [path.join(VOICE, "tts")]: { createReadAloud: () => (desk.tts = fakeReader()), MAX_CHARACTERS: 10000 },
  [path.join(VOICE, "windows")]: { createVoiceWindows: () => ({ openHistory() {}, openSettings() {}, onPrefsChanged() {} }) }
};
const load = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") return electron;
  if (parent && request.startsWith(".")) {
    const stub = STUBS[path.resolve(path.dirname(parent.filename), request)];
    if (stub) return stub;
  }
  return load.call(this, request, parent, isMain);
};

const { createToolbox, AREAS, unwrapUntrusted } = require("../src/live-mode/tools");
const settings = require("../src/voice/settings");
const { TASKS, PROVIDERS, resolveTask } = require("../src/voice/catalog");
const i18n = require("../src/i18n");

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
const coded = (code, message) => Object.assign(new Error(message), { code });
const tick = () => new Promise(r => setTimeout(r, 5));

// ---------- fakes: the projects, the meetings, the voice history ----------
const PROJECTS = [{ name: "Lantern", path: "/work/lantern" }, { name: "Orchard", path: "/work/orchard" }];
const find = {
  project: async (said, node) => {
    const q = String(said).toLowerCase();
    const p = node ? null : PROJECTS.find(x => x.path === said || x.name.toLowerCase().includes(q));
    if (!p) throw new Error(`No project matches "${said}".`);
    return { ...p, node: "", key: p.path };
  },
  registry: async () => ({ projects: PROJECTS, groups: [] }),
  projectOf: (reg, dir) => reg.projects.find(p => p.path === dir) || null,
  computer: () => "", refOf: s => s,
  session: async said => { if (said !== "s-1") throw new Error(`No session matches "${said}".`); return { node: "", agent: "Claude", id: "s-1", term: "term-1" }; }
};
const MEETINGS = () => [
  { id: "2026-11-30-1000-planning", broken: false, title: "Planning with the harbour team", startedAt: Date.UTC(2026, 10, 30, 10), durationMs: 30 * 60000, state: "ready", error: null },
  { id: "2026-11-28-0900-standup", broken: false, title: "Standup", startedAt: Date.UTC(2026, 10, 28, 9), durationMs: 10 * 60000, state: "recorded", error: null },
  { id: "2026-11-20-0900-broken", broken: true }
];
function fakeMeetings() {
  const m = { calls: [], list: MEETINGS(), recording: null, micTaken: false, noKey: false, slow: null };
  const note = (name, ...args) => { m.calls.push([name, ...args]); };
  const text = { summary: "Decisions: ship the lantern on Friday. " + "More detail. ".repeat(600), transcript: "[00:00] Mira: hello. " + "And so on. ".repeat(900) };
  m.api = {
    state: async () => ({
      capabilities: { supported: true, code: null }, shortcut: "Control+Alt+S", jobs: m.slow ? [{ project: "/work/lantern", id: m.slow, step: "transcription", done: 1, total: 4 }] : [], compressions: [],
      status: m.recording ? { phase: "recording", recording: { project: m.recording.project, name: "Lantern", id: "2026-12-04-1200-new", title: m.recording.title, elapsedMs: 90000, screens: m.recording.shots,
        microphone: "Desk microphone", monitors: [1], windows: [], shortcut: {}, warnings: [{ code: "meetingsMicSilent" }] } } : { phase: "idle", recording: null },
      recoverable: [{ key: "left-1", place: "/work/orchard", id: "2026-11-01-0900-lost", name: "Orchard", startedAt: Date.UTC(2026, 10, 1, 9), durationMs: 120000, kind: "recording", code: "meetingsRecordingInterrupted" }]
    }),
    list: async dir => { note("list", dir); return { place: dir, meetings: dir === "/work/lantern" ? m.list : [] }; },
    sizes: async () => ({ "2026-11-30-1000-planning": 50 * 1048576, "2026-11-28-0900-standup": 10 * 1048576 }),
    devices: async options => { note("devices", options); return {
      microphones: [{ deviceId: "default", label: "Default", isDefault: true }, { deviceId: "mic-desk", label: "Desk microphone" }, { deviceId: "mic-head", label: "Headset microphone" }],
      displays: [{ id: "d-1", monitor: 1, label: "Main", primary: true, width: 2560, height: 1440, thumbnail: "data:AAAA" }, { id: "d-2", monitor: 2, label: "Side", primary: false, width: 1920, height: 1080 }],
      windows: [{ id: "w-7", title: "Harbour call - Browser", thumbnail: "data:BBBB" }, { id: "w-8", title: "Notes" }]
    }; },
    start: async (dir, options) => {
      note("start", dir, options);
      if (m.micTaken) throw coded("meetingsMicUnavailable", "The microphone could not be opened.");
      if (m.recording) throw coded("meetingsAlreadyRecording", "A meeting is being recorded already.");
      m.recording = { project: dir, title: options.title, shots: 0 };
      return true;
    },
    stop: async () => { note("stop"); const was = m.recording; m.recording = null; return Boolean(was); },
    discard: async () => { note("discard"); const was = m.recording; m.recording = null; return Boolean(was); },
    screenshot: async () => { note("screenshot"); if (!m.recording) throw coded("meetingsNotRecording", "No meeting is being recorded."); m.recording.shots++; return true; },
    recover: async () => { note("recover"); return true; },
    discardRecoverable: async key => { note("discardRecoverable", key); return true; },
    open: async (dir, id) => ({
      place: dir, raw: false, media: "agentdeck-meeting://token/",
      meeting: { ...m.list.find(x => x.id === id), audio: { mic: true, system: true }, screens: [{ file: "00-05-00-m1.png", atMs: 300000, monitor: 1 }],
        transcription: id.includes("planning") ? { provider: "Gemini", model: "gemini-3.5-transcribe", failed: false } : null, summary: id.includes("planning") ? { provider: "Gemini", model: "gemini-3.8-flash" } : null },
      size: { bytes: 50 * 1048576, audio: 40 * 1048576, screens: 2 * 1048576 },
      summary: id.includes("planning") ? { text: text.summary } : null, transcript: id.includes("planning") ? { text: text.transcript } : null
    }),
    options: async () => ({
      transcription: { provider: "Gemini", model: "gemini-3.5-transcribe", providers: [
        { name: "OpenAI", model: "gpt-transcribe", models: [{ id: "gpt-transcribe", approximate: true }] },
        { name: "Gemini", model: "gemini-3.5-transcribe", models: [{ id: "gemini-3.5-transcribe", approximate: false }] }] },
      summary: { provider: "Gemini", model: "gemini-3.8-flash", providers: [{ name: "Gemini", model: "gemini-3.8-flash", models: [{ id: "gemini-3.8-flash" }, { id: "gemini-4-neon" }] }] },
      languages: ["bg", "en"], keys: { OpenAI: true, Gemini: false, Soniox: false }
    }),
    estimate: async (dir, id, options) => { note("estimate", dir, id, options); return {
      transcription: { provider: "Gemini", model: "gemini-3.5-transcribe", requests: { min: 1, max: 4 }, cost: { min: 0.11111, max: 0.22222 } },
      summary: { provider: "Gemini", model: "gemini-3.8-flash", requests: { min: 1, max: 1 }, cost: { min: 0.01, max: 0.05 } }, requests: { min: 2, max: 5 }, cost: { min: 0.12111, max: 0.27222 } }; },
    transcribe: async (dir, id, options) => {
      note("transcribe", dir, id, options);
      if (m.noKey) throw coded("meetingsNoKey", "No API key is set for the chosen provider.");
      if (m.slow) await new Promise(() => {}); // a job of minutes
      return true;
    },
    retry: async (dir, id) => { note("retry", dir, id); return true; },
    summarize: async (dir, id, options) => { note("summarize", dir, id, options); return true; },
    cancel: async (dir, id) => { note("cancel", dir, id); return true; },
    compress: async (dir, id) => { note("compress", dir, id); return true; },
    rename: async (dir, id, title) => { note("rename", dir, id, title); return true; },
    remove: async (dir, id) => { note("remove", dir, id); m.list = m.list.filter(x => x.id !== id); return true; },
    removeAudio: async (dir, id) => { note("removeAudio", dir, id); return true; },
    removeScreen: async (dir, id, file) => { note("removeScreen", dir, id, file); return true; },
    copyPath: async (dir, id) => { note("copyPath", dir, id); return `${dir}/.claude/meetings/${id}/summary.md`; },
    settings: async pane => { note("settings", pane); return true; }
  };
  return m;
}
function fakeVoice() {
  const records = [
    { Id: "rec0001", Kind: "Dictation", CreatedAt: "2026-12-03T10:00:00+02:00", DurationSeconds: 12, Provider: "OpenAI", Model: "gpt-transcribe", Language: "auto", Status: "Done", Mode: "clean",
      ResultText: "Please check the lantern build before the harbour call. " + "And then some more. ".repeat(400), RawText: "please check the lantern build", HasAudio: true },
    { Id: "rec0002", Kind: "ReadAloud", CreatedAt: "2026-12-02T09:00:00+02:00", DurationSeconds: 40, Provider: "Gemini", Model: "gemini-3.8-flash-tts", Status: "Done", ResultText: "A passage that was read.", HasAudio: false },
    { Id: "rec0003", Kind: "Dictation", CreatedAt: "2026-12-01T09:00:00+02:00", DurationSeconds: 5, Provider: "OpenAI", Model: "gpt-transcribe", Status: "Failed", LastErrorShort: "No connection", ResultText: null, HasAudio: true }
  ];
  const v = { records, read: [], liveMode: true, calls: [] };
  v.api = {
    activity: () => ({ liveMode: v.liveMode, recording: false, reading: false, command: false }),
    readText: text => { if (v.liveMode) throw new Error("Live Mode is on."); v.read.push(text); },
    microphones: async () => [{ deviceId: "default", label: "Default" }, { deviceId: "mic-desk", label: "Desk microphone" }, { deviceId: "mic-head", label: "Headset microphone" }],
    history: {
      count: () => v.records.length,
      list: ({ query = "", kind, status } = {}) => v.records.filter(j => (!kind || j.Kind === kind) && (!status || j.Status === status) && (!query || String(j.ResultText || "").toLowerCase().includes(query.toLowerCase()))),
      get: id => v.records.find(j => j.Id === id) || null,
      remove: id => { const n = v.records.length; v.records = v.records.filter(j => j.Id !== id); return v.records.length < n; },
      clear: () => { const n = v.records.length; v.records = []; return n; },
      retry: id => { v.calls.push(["retry", id]); return true; }, retranscribe: id => { v.calls.push(["retranscribe", id]); return true; }
    },
    openHistory: () => { v.calls.push(["openHistory"]); }
  };
  return v;
}

const KEY = "sk-invented-0123456789-not-a-real-key";
let profiles = 0;
// A toolbox of the two areas (and core, for confirm_action) over fresh fakes and a fresh settings file.
async function setUp({ voiceSection, withVoice = true, withKey = true } = {}) {
  const dir = path.join(temp, `profile-${++profiles}`);
  fs.mkdirSync(dir, { recursive: true });
  if (voiceSection) fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ voice: voiceSection }));
  settings.init({ userDataDir: dir, safeStorage });
  if (withKey) await settings.setApiKey("OpenAI", KEY);
  let at = 1000;
  const clock = { now: () => at, pass: ms => { at += ms; } };
  const meetings = fakeMeetings(), voice = fakeVoice();
  const answers = { last: async (ref, opts) => ({ text: `The build of ${ref.id} passed.`, max: opts.max }) };
  const toolbox = createToolbox({ t, now: clock.now, find, meetings: meetings.api, voice: withVoice ? () => voice.api : null, answers, timing: { settleMs: 20 } },
    { areas: ["core", "meetings", "voice"] });
  const call = async (name, args, ctx) => toolbox.call(name, args, ctx);
  // A result as the tool made it: the envelope of outside text taken off.
  const ok = async (name, args) => { const r = await call(name, args); assert.equal(r.ok, true, `${name}: ${r.error || JSON.stringify(r.needs_confirmation)}`); return unwrapUntrusted(r.result); };
  const refused = async (name, args) => { const r = await call(name, args); assert.equal(r.ok, false, `${name} should refuse`); assert.ok(r.error, `${name} says why`); return r.error; };
  // Asked, then confirmed with the Yes button of that confirmation's own card.
  const yes = async asked => {
    assert.ok(asked.needs_confirmation, `asks first: ${asked.error || ""}`);
    clock.pass(10);
    assert.equal(toolbox.confirmations.clickYes(asked.needs_confirmation.id), true);
    return call("confirm_action", { id: asked.needs_confirmation.id });
  };
  // A critical tool (risk "confirm") asks first; any other runs at once (the policy of 2026-12-04): no text then.
  const confirmed = async (name, args) => {
    const asked = await call(name, args);
    if (toolbox.meta(name).risk !== "confirm" && !toolbox.meta(name).conditional) {
      assert.equal(asked.needs_confirmation, undefined, `${name} runs at once`);
      assert.equal(asked.ok, true, asked.error);
      return { text: "", result: unwrapUntrusted(asked.result) };
    }
    assert.ok(asked.needs_confirmation, `${name} asks first: ${asked.error || ""}`);
    const done = await yes(asked);
    assert.equal(done.ok, true, done.error);
    return { text: asked.needs_confirmation.text, result: unwrapUntrusted(done.result) };
  };
  const onDisk = () => fs.readFileSync(path.join(dir, "settings.json"), "utf8");
  return { toolbox, call, ok, refused, confirmed, yes, meetings, voice, clock, dir, onDisk };
}

// ---------- loading and risks ----------
const RISKS = {
  meetings: {
    meetings_state: "read", list_meetings: "read", meeting_sizes: "read", list_meeting_devices: "read", read_meeting: "read", get_meeting_settings: "read", estimate_meeting_cost: "read",
    start_meeting_recording: "act", stop_meeting_recording: "act", take_meeting_screenshot: "act", rename_meeting: "act", copy_meeting_path: "act", open_meeting_settings: "act",
    transcribe_meeting: "act", summarize_meeting: "act", retry_meeting_processing: "act", cancel_meeting_processing: "act", compress_meeting_audio: "act", recover_meeting_recordings: "act",
    discard_meeting_recording: "confirm", remove_meeting_audio: "confirm", remove_meeting_screenshot: "act", remove_meeting: "confirm", discard_recoverable_recording: "confirm"
  },
  voice: {
    get_voice_settings: "read", voice_api_keys: "read", list_voice_models: "read", list_microphones: "read", list_dictionary: "read", get_dictation_instructions: "read",
    list_voice_history: "read", read_voice_history_entry: "read",
    set_voice_model: "act", set_dictation_settings: "act", set_microphone: "act", set_read_aloud_voice: "act", set_voice_commands: "act", add_dictionary_entry: "act",
    remove_dictionary_entry: "act", set_dictation_instructions: "act", retry_voice_history_entry: "act", open_voice_history: "act", read_aloud: "act",
    delete_voice_history_entry: "confirm", clear_voice_history: "confirm"
  }
};

test("both areas load through createToolbox, each tool with the risk the user's decision gives it", async () => {
  const { toolbox } = await setUp();
  assert.ok(AREAS.includes("meetings") && AREAS.includes("voice"));
  assert.deepEqual(toolbox.missing(), []);
  for (const [area, risks] of Object.entries(RISKS)) {
    const got = Object.fromEntries(toolbox.describe().filter(x => x.area === area).map(x => [x.name, x.risk]));
    assert.deepEqual(got, risks, `the tools of ${area}`);
  }
  // No "act" tool of these areas asks sometimes (the policy of 2026-12-04): a dictionary replacement runs at once.
  assert.deepEqual(toolbox.describe().filter(x => x.conditional && x.area !== "core").map(x => x.name), []);
  for (const x of toolbox.list()) {
    assert.equal(x.parameters.additionalProperties, false, `${x.name} takes no unknown arguments`);
    assert.ok(x.description.length > 20 && x.description.length < 1100, `${x.name} has a description of a fair length`);
  }
  // What costs money says so, for the model to say it.
  for (const name of ["transcribe_meeting", "summarize_meeting", "retry_meeting_processing", "retry_voice_history_entry"]) {
    assert.match(toolbox.list().find(x => x.name === name).description, /paid/i, `${name} says it is paid`);
  }
  // Nothing sets or reads a key, and nothing starts a dictation or a voice command.
  assert.deepEqual(toolbox.list().map(x => x.name).filter(n => /(set|save|read|get)_.*key|dictat(e|ion)_start|start_dictation|voice_command$/.test(n)), []);
  // With the whole toolbox: no name of these two areas collides with another area's.
  const whole = createToolbox({ t, find, meetings: {}, voice: null });
  for (const name of [...Object.keys(RISKS.meetings), ...Object.keys(RISKS.voice)]) assert.ok(whole.has(name), name);
});

// ---------- meetings ----------
test("the state and the lists of meetings are short and say what the window shows", async () => {
  const { ok, meetings } = await setUp();
  let s = await ok("meetings_state");
  assert.equal(s.canRecord, true);
  assert.equal(s.recording, null);
  assert.deepEqual(s.leftByACrash.map(x => [x.key, x.project, x.minutes]), [["left-1", "Orchard", 2]]);
  const list = await ok("list_meetings", { project: "lantern" });
  assert.equal(list.count, 3);
  assert.deepEqual(list.meetings.map(m => m.id), ["2026-11-30-1000-planning", "2026-11-28-0900-standup", "2026-11-20-0900-broken"]);
  assert.deepEqual(list.meetings[0], { id: "2026-11-30-1000-planning", title: "Planning with the harbour team", startedAt: "2026-11-30T10:00:00.000Z", minutes: 30, state: "ready" });
  assert.equal(list.meetings[2].broken, true);
  assert.deepEqual((await ok("list_meetings", { project: "Lantern", limit: 1 })).meetings.length, 1);
  const sizes = await ok("meeting_sizes", { project: "Lantern" });
  assert.equal(sizes.totalMegabytes, 60);
  assert.deepEqual(sizes.meetings.map(x => x.megabytes), [50, 10]);
  const devices = await ok("list_meeting_devices");
  assert.deepEqual(meetings.calls.at(-1), ["devices", { thumbnails: false }], "no pictures are asked for");
  assert.deepEqual(devices.screens, [{ number: 1, name: "Main", main: true, size: "2560x1440" }, { number: 2, name: "Side", main: false, size: "1920x1080" }]);
  assert.ok(!JSON.stringify(devices).includes("data:"), "no thumbnail goes to the model");
  meetings.slow = "2026-11-28-0900-standup";
  s = await ok("meetings_state");
  assert.deepEqual(s.processing, [{ project: "Lantern", meetingId: "2026-11-28-0900-standup", step: "transcription", done: 1, total: 4 }]);
});

test("a recording starts at once with the app's own choices, says that Live Mode is in it, and is stopped or - asked first - discarded", async () => {
  const { ok, refused, call, confirmed, meetings } = await setUp();
  const { result: started } = await confirmed("start_meeting_recording", { project: "Lantern", title: " Harbour call " });
  assert.deepEqual(meetings.calls.at(-1), ["start", "/work/lantern", { title: "Harbour call", microphone: "default", monitors: ["d-1"], windows: [] }], "the default microphone and the main screen");
  assert.equal(started.recording, true);
  assert.match(started.note, /Live Mode is still on: this conversation is recorded/);
  assert.match((await call("start_meeting_recording", { project: "Orchard" })).error, /recorded already/, "one recording at a time");
  const now = await ok("meetings_state");
  assert.equal(now.recording.project, "Lantern");
  assert.equal(now.recording.minutes, 1.5);
  assert.deepEqual(now.recording.warnings, ["meetingsMicSilent"]);
  assert.equal((await ok("take_meeting_screenshot")).screenshots, 1);
  const stopped = await ok("stop_meeting_recording");
  assert.equal(stopped.saved, true);
  assert.match(await refused("stop_meeting_recording"), /meetingsNotRecording|No meeting/);
  assert.match(await refused("take_meeting_screenshot"), /No meeting is being recorded/);

  // Named devices: a microphone by a part of its name, screens by number, a window by a part of its title.
  await confirmed("start_meeting_recording", { project: "Lantern", microphone: "headset", screens: [2], windows: ["harbour"] });
  assert.deepEqual(meetings.calls.at(-1)[2], { title: "", microphone: "mic-head", monitors: ["d-2"], windows: ["w-7"] });
  assert.match(await refused("discard_meeting_recording", { extra: 1 }), /not a parameter/);
  const asked = await call("discard_meeting_recording", {});
  assert.match(asked.needs_confirmation.text, /^liveMode\.confirm\.discardRecording /);
  assert.ok(meetings.recording, "nothing is thrown away before the user's yes");
  const { result } = await confirmed("discard_meeting_recording", {});
  assert.deepEqual(result, { discarded: true });
  assert.equal(meetings.recording, null);
  assert.match((await call("discard_meeting_recording", {})).error, /meetingsNotRecording|No meeting/, "nothing to ask about");

  // Windows alone need no screen; a name nobody has is refused before anything starts.
  await confirmed("start_meeting_recording", { project: "Lantern", windows: ["Notes"] });
  assert.deepEqual(meetings.calls.at(-1)[2].monitors, []);
  await ok("stop_meeting_recording");
  const before = meetings.calls.filter(c => c[0] === "start").length;
  assert.match(await refused("start_meeting_recording", { project: "Lantern", microphone: "studio" }), /No microphone matches/);
  assert.match(await refused("start_meeting_recording", { project: "Lantern", microphone: "microphone" }), /Several microphones match/);
  assert.match(await refused("start_meeting_recording", { project: "Lantern", screens: [5] }), /no screen 5/);
  assert.match(await refused("start_meeting_recording", { project: "Nowhere" }), /No project matches/);
  assert.equal(meetings.calls.filter(c => c[0] === "start").length, before);
});

test("a microphone that cannot be opened is refused in plain words, with what to do", async () => {
  const { call, meetings } = await setUp();
  meetings.micTaken = true;
  const { error } = await call("start_meeting_recording", { project: "Lantern" });
  assert.match(error, /Live Mode may be holding it: turn Live Mode off/);
  assert.equal(meetings.recording, null);
});

test("a meeting is found by its id, a part of its title or as the latest, and read with a limit", async () => {
  const { ok, refused } = await setUp();
  const summary = await ok("read_meeting", { project: "Lantern", meeting: "latest", max: 300 });
  assert.equal(summary.id, "2026-11-30-1000-planning");
  assert.equal(summary.summary.length, 301);
  assert.equal(summary.truncated, true);
  assert.equal(summary.transcript, undefined, "only the part that was asked for");
  assert.deepEqual(summary.megabytes, { all: 50, audio: 40, screenshots: 2 });
  assert.deepEqual(summary.screenshots, [{ file: "00-05-00-m1.png", at: "5:00", of: "screen 1" }]);
  assert.equal(summary.transcribedWith, "Gemini gemini-3.5-transcribe");
  assert.ok(!JSON.stringify(summary).includes("agentdeck-meeting://"), "the window's media address stays out");
  const transcript = await ok("read_meeting", { project: "Lantern", meeting: "harbour", part: "transcript" });
  assert.equal(transcript.transcript.length, 4001);
  const details = await ok("read_meeting", { project: "Lantern", meeting: "standup", part: "details" });
  assert.deepEqual(details.has, { summary: false, transcript: false });
  assert.match((await ok("read_meeting", { project: "Lantern", meeting: "2026-11-28" })).note, /no summary yet/);
  assert.match(await refused("read_meeting", { project: "Lantern", meeting: "20" }), /No meeting of Lantern matches/);
  assert.match(await refused("read_meeting", { project: "Lantern", meeting: "2026-11" }), /Several meetings match/);
  assert.match(await refused("read_meeting", { project: "Orchard", meeting: "latest" }), /has no meetings/);
  assert.match(await refused("read_meeting", { project: "Lantern", meeting: "latest", max: 50 }), /at least 200/);
});

test("transcribing and summarising run at once, in the background, and what refuses at once is said", async () => {
  const { ok, refused, call, confirmed, meetings } = await setUp();
  const cost = await ok("estimate_meeting_cost", { project: "Lantern", meeting: "standup" });
  assert.deepEqual(cost.usd, { min: 0.121, max: 0.272 });
  assert.deepEqual(meetings.calls.at(-1)[3], { transcription: undefined, summary: undefined }, "left to the settings");
  let r = await ok("transcribe_meeting", { project: "Lantern", meeting: "standup", languages: ["bg", "en"] });
  assert.deepEqual(meetings.calls.at(-1), ["transcribe", "/work/lantern", "2026-11-28-0900-standup", { transcription: undefined, summary: undefined, languages: ["bg", "en"], again: false }]);
  assert.equal(r.finished, true);
  assert.equal(r.paid, true);
  // A provider named alone takes its saved model; a model nobody offers is refused before any call.
  await ok("transcribe_meeting", { project: "Lantern", meeting: "standup", transcriptionProvider: "openai", summaryModel: "gemini-4-neon", again: true });
  assert.deepEqual(meetings.calls.at(-1)[3], { transcription: { provider: "OpenAI", model: "gpt-transcribe" }, summary: { provider: "Gemini", model: "gemini-4-neon" }, languages: undefined, again: true });
  assert.match(await refused("transcribe_meeting", { project: "Lantern", meeting: "standup", summaryProvider: "Soniox" }), /Soniox cannot do this/);
  assert.match(await refused("transcribe_meeting", { project: "Lantern", meeting: "standup", transcriptionModel: "made-up-1" }), /has no model made-up-1/);
  assert.equal(meetings.calls.filter(c => c[0] === "transcribe").length, 2);
  // A job of minutes: the tool answers after a moment and the job goes on.
  meetings.slow = "2026-11-28-0900-standup";
  r = await ok("transcribe_meeting", { project: "Lantern", meeting: "standup" });
  assert.equal(r.finished, false);
  assert.match(r.note, /in the background/);
  meetings.slow = null;
  meetings.noKey = true;
  // Three paid calls ran in this conversation: the next one runs at once too (no cap any more).
  const paid = await call("transcribe_meeting", { project: "Lantern", meeting: "standup" });
  assert.equal(paid.needs_confirmation, undefined);
  assert.match(paid.error, /No API key is set/);
  await confirmed("summarize_meeting", { project: "Lantern", meeting: "planning", again: true });
  assert.deepEqual(meetings.calls.at(-1), ["summarize", "/work/lantern", "2026-11-30-1000-planning", { summary: undefined, again: true }]);
  await confirmed("retry_meeting_processing", { project: "Lantern", meeting: "planning" });
  await ok("cancel_meeting_processing", { project: "Lantern", meeting: "planning" });
  await ok("compress_meeting_audio", { project: "Lantern", meeting: "planning" });
  assert.deepEqual(meetings.calls.map(c => c[0]).filter(name => name !== "list").slice(-3), ["retry", "cancel", "compress"]);
});

test("renaming and removing a screenshot run at once; deleting a meeting, its audio or a leftover is asked first, about the real one", async () => {
  const { ok, call, confirmed, refused, meetings } = await setUp();
  assert.deepEqual(await ok("rename_meeting", { project: "Lantern", meeting: "standup", title: " Morning round " }), { renamed: "Standup", title: "Morning round", meetingId: "2026-11-28-0900-standup" });
  assert.deepEqual(meetings.calls.at(-1), ["rename", "/work/lantern", "2026-11-28-0900-standup", "Morning round"]);
  assert.deepEqual(await ok("copy_meeting_path", { project: "Lantern", meeting: "planning" }), { copied: true, file: "summary.md" });

  const asked = await call("remove_meeting", { project: "Lantern", meeting: "planning" });
  assert.equal(asked.needs_confirmation.text, `liveMode.confirm.removeMeeting ${JSON.stringify({ title: "Planning with the harbour team", project: "Lantern" })}`);
  assert.ok(!meetings.calls.some(c => c[0] === "remove"));
  assert.match((await call("remove_meeting", { project: "Lantern", meeting: "nothing like it" })).error, /No meeting of Lantern matches/, "a wrong target is not asked about");
  await confirmed("remove_meeting_audio", { project: "Lantern", meeting: "planning" });
  assert.deepEqual(meetings.calls.at(-1), ["removeAudio", "/work/lantern", "2026-11-30-1000-planning"]);
  const shot = await confirmed("remove_meeting_screenshot", { project: "Lantern", meeting: "planning", file: "00-05-00-m1.png" });
  assert.equal(shot.result.removed, "00-05-00-m1.png");
  assert.deepEqual(meetings.calls.at(-1), ["removeScreen", "/work/lantern", "2026-11-30-1000-planning", "00-05-00-m1.png"]);
  // A broken meeting can still be deleted, by its id.
  await confirmed("remove_meeting", { project: "Lantern", meeting: "2026-11-20-0900-broken" });
  assert.deepEqual(meetings.calls.at(-1), ["remove", "/work/lantern", "2026-11-20-0900-broken"]);
  const left = await confirmed("discard_recoverable_recording", { key: "left-1" });
  assert.match(left.text, /^liveMode\.confirm\.discardRecoverable .*Orchard/);
  assert.deepEqual(meetings.calls.at(-1), ["discardRecoverable", "left-1"]);
  assert.match((await call("discard_recoverable_recording", { key: "left-9" })).error, /no such leftover/);
  assert.deepEqual(await ok("recover_meeting_recordings"), { recovered: true, stillLeft: 1 });
  assert.match(await refused("rename_meeting", { project: "Lantern", meeting: "standup", title: "  " }), /must not be empty/);
});

test("the meetings' settings say which keys are set and open the Settings window, nothing more", async () => {
  const { ok, meetings } = await setUp();
  const s = await ok("get_meeting_settings");
  assert.deepEqual(s.apiKeySet, { OpenAI: true, Gemini: false, Soniox: false });
  assert.deepEqual(s.transcription.providers.map(p => p.name), ["OpenAI", "Gemini"]);
  assert.equal(s.screenshotKey, "Control+Alt+S");
  assert.deepEqual(await ok("open_meeting_settings", { pane: "models" }), { opened: "models" });
  assert.deepEqual(meetings.calls.at(-1), ["settings", "models"]);
  assert.deepEqual(await ok("open_meeting_settings"), { opened: "meetings" });
});

test("without the meetings' table every tool of the area says so", async () => {
  const toolbox = createToolbox({ t, find }, { areas: ["meetings"] });
  for (const name of ["meetings_state", "stop_meeting_recording", "discard_meeting_recording"]) {
    assert.match((await toolbox.call(name, {})).error, /Meetings are not available/);
  }
});

// ---------- dictation and voice ----------
test("the voice settings are read whole and changed piece by piece, in the real settings file", async () => {
  const { ok, refused } = await setUp();
  let s = await ok("get_voice_settings");
  assert.deepEqual(s.tasks.map(x => x.task), Object.keys(TASKS));
  assert.deepEqual(s.tasks.find(x => x.task === "dictation"), { task: "dictation", does: "transcribing a dictation", provider: "OpenAI", model: "gpt-transcribe", apiKeySet: true });
  assert.equal(s.tasks.find(x => x.task === "rewrite").follows, "the dictation's provider");
  assert.deepEqual(s.apiKeySet, { OpenAI: true, Gemini: false, Soniox: false });
  assert.equal(s.mode, "verbatim");

  s = await ok("set_dictation_settings", { language: "BG", mode: "clean", dictationKey: "hold", delivery: "type", maxRecordingMinutes: 20, projectNamesInDictionary: false });
  assert.deepEqual(s, { language: "bg", mode: "clean", promptLanguage: "spoken", dictationKey: "hold", delivery: "type", maxRecordingMinutes: 20, projectNamesInDictionary: false });
  const saved = settings.load();
  assert.deepEqual([saved.language, saved.dictationMode, saved.pushToTalk, saved.useClipboardPaste, saved.maxRecordingMinutes, saved.dictionary.projectNames], ["bg", "clean", "hold", false, 20, false]);
  assert.match(await refused("set_dictation_settings", {}), /Say what to change/);
  assert.match(await refused("set_dictation_settings", { language: "the old tongue" }), /must be a code/);
  assert.match(await refused("set_dictation_settings", { mode: "poetic" }), /mode must be one of/);
  assert.match(await refused("set_dictation_settings", { maxRecordingMinutes: 90 }), /at most 60/);
});

test("a task's provider and model come from the catalog only", async () => {
  const { ok, refused } = await setUp();
  const models = await ok("list_voice_models", { task: "meetingSummary" });
  assert.deepEqual(models[0].providers.map(p => p.name), ["OpenAI", "Gemini"]);
  assert.ok(models[0].providers[1].models.includes("gemini-4-neon"));
  let r = await ok("set_voice_model", { task: "meetingSummary", model: "Gemini-4-Neon" });
  assert.deepEqual([r.provider, r.model, r.apiKeySet], ["Gemini", "gemini-4-neon", false]);
  assert.match(r.note, /No API key is saved for Gemini/);
  assert.equal(settings.load().tasks.meetingSummary.models.Gemini, "gemini-4-neon");
  r = await ok("set_voice_model", { task: "meetingSummary", model: "default" });
  assert.equal(r.model, TASKS.meetingSummary.models.Gemini);
  assert.equal(settings.load().tasks.meetingSummary.models.Gemini, "", "the default is not stored");
  r = await ok("set_voice_model", { task: "dictation", provider: "Soniox" });
  assert.deepEqual([r.provider, r.model], ["Soniox", "stt-async-v6"]);
  // The rewrite follows the dictation unless it is given a provider of its own; Soniox writes no text.
  assert.match(await refused("set_voice_model", { task: "rewrite", provider: "Soniox" }), /Soniox cannot do rewrite/);
  r = await ok("set_voice_model", { task: "rewrite", provider: "Gemini", model: "gemini-3.8-flash" });
  assert.deepEqual(resolveTask(settings.load(), "rewrite"), { provider: "Gemini", model: "gemini-3.8-flash" });
  r = await ok("set_voice_model", { task: "rewrite", provider: "same as dictation" });
  assert.equal(settings.load().tasks.rewrite.provider, "");
  assert.match(await refused("set_voice_model", { task: "readAloud", provider: "same as dictation" }), /has a provider of its own/);
  assert.match(await refused("set_voice_model", { task: "dictation", model: "made-up-9" }), /has no model made-up-9/);
  assert.match(await refused("set_voice_model", { task: "dictation" }), /a provider, a model, or both/);
  assert.match(await refused("set_voice_model", { task: "singing", model: "x" }), /task must be one of/);
});

test("the microphone, the reader's voice and voice commands", async () => {
  const { ok, refused } = await setUp();
  assert.deepEqual(await ok("list_microphones"), { chosen: "the system's default", microphones: ["Default", "Desk microphone", "Headset microphone"] });
  assert.equal((await ok("set_microphone", { microphone: "desk" })).microphone, "Desk microphone");
  assert.deepEqual([settings.load().microphoneDeviceId, settings.load().microphoneName], ["mic-desk", "Desk microphone"]);
  assert.match(await refused("set_microphone", { microphone: "microphone" }), /Several microphones match/);
  assert.match(await refused("set_microphone", { microphone: "studio" }), /No microphone matches/);
  await ok("set_microphone", { microphone: "default" });
  assert.equal(settings.load().microphoneDeviceId, "");

  const voices = await ok("set_read_aloud_voice", {});
  assert.equal(voices.provider, "Gemini");
  assert.ok(voices.voices.includes("Puck"));
  assert.deepEqual(await ok("set_read_aloud_voice", { voice: "puck", speed: 1.5 }), { provider: "Gemini", voice: "Puck", speed: 1.5 });
  assert.equal(settings.load().readAloudVoice, "Puck");
  assert.match(await refused("set_read_aloud_voice", { voice: "Maya" }), /Gemini has no voice Maya/, "another provider's voice never goes to Gemini");
  await ok("set_voice_model", { task: "readAloud", provider: "Soniox" });
  await ok("set_read_aloud_voice", { voice: "Maya" });
  assert.deepEqual([settings.load().readAloudVoice, settings.load().readAloudVoices.Soniox], ["Puck", "Maya"]);

  assert.deepEqual(await ok("set_voice_commands", { enabled: false }), { enabled: false, trigger: "hold" });
  assert.deepEqual(await ok("set_voice_commands", { trigger: "off" }), { enabled: false, trigger: "off" });
  assert.match(await refused("set_voice_commands", { trigger: "whistle" }), /trigger must be one of/);
});

test("words and replacements go in and out of the dictionary", async () => {
  const { ok, refused, confirmed } = await setUp({ voiceSection: { dictionary: { terms: ["Lantern"], replacements: [{ from: "sig nose", to: "SigNoz" }], projectNames: true } } });
  assert.deepEqual(await ok("list_dictionary"), { words: ["Lantern"], wordCount: 1, replacements: [{ from: "sig nose", to: "SigNoz" }], replacementCount: 1, projectNamesCount: true });
  let r = await ok("add_dictionary_entry", { word: "  Orchard   Bay " });
  assert.deepEqual(r, { word: { added: "Orchard Bay" }, wordCount: 2, replacementCount: 1 });
  r = await ok("add_dictionary_entry", { word: "lantern" });
  assert.deepEqual(r.word, { already: true, word: "Lantern" });
  assert.equal(r.wordCount, 2);
  // A replacement: at once, like a word.
  const changed = await confirmed("add_dictionary_entry", { spoken: "Sig Nose", written: "Signoz" });
  r = changed.result;
  assert.deepEqual(r.replacement, { changed: true, spoken: "Sig Nose", written: "Signoz", was: "SigNoz" });
  r = (await confirmed("add_dictionary_entry", { spoken: "harbor", written: "harbour" })).result;
  assert.equal(r.replacementCount, 2);
  assert.deepEqual(settings.load().dictionary, { terms: ["Lantern", "Orchard Bay"], replacements: [{ from: "Sig Nose", to: "Signoz" }, { from: "harbor", to: "harbour" }], projectNames: true });
  assert.match(await refused("add_dictionary_entry", { spoken: "only half" }), /needs both spoken and written/);
  assert.match(await refused("add_dictionary_entry", {}), /Say a word/);
  assert.match(await refused("add_dictionary_entry", { word: "x".repeat(81) }), /at most 80 characters/);
  assert.deepEqual(await ok("remove_dictionary_entry", { word: "orchard bay", spoken: "HARBOR" }), { removedWord: "Orchard Bay", removedReplacement: { from: "harbor", to: "harbour" }, wordCount: 1, replacementCount: 1 });
  assert.match(await refused("remove_dictionary_entry", { word: "Meadow" }), /is not in the dictionary/);
  assert.match(await refused("remove_dictionary_entry", { spoken: "meadow" }), /no replacement/);
});

test("the instructions of Clean and Prompt: the built-in ones are shown, the user's own are set at once", async () => {
  const { ok, call, confirmed, refused } = await setUp();
  const builtIn = await ok("get_dictation_instructions", { mode: "clean" });
  assert.equal(builtIn.own, false);
  assert.ok(builtIn.text.length > 50, "the built-in instruction is there to hear");
  // A standing instruction for every later dictation: set at once, as it will be saved.
  const first = await confirmed("set_dictation_instructions", { mode: "clean", text: "Keep it short.\r\nNo greetings.  " });
  assert.deepEqual(first.result, { mode: "clean", own: true, characters: 28 });
  assert.equal(settings.load().rewriteInstructions.clean, "Keep it short.\nNo greetings.");
  assert.equal(settings.load().rewriteInstructions.prompt, "", "the other mode is untouched");
  assert.deepEqual(await ok("get_dictation_instructions", { mode: "clean" }), { mode: "clean", own: true, characters: 28, text: "Keep it short.\nNo greetings." });
  // The second replaces the first.
  assert.deepEqual((await confirmed("set_dictation_instructions", { mode: "clean", text: "Another way." })).result, { mode: "clean", own: true, characters: 12 });
  assert.equal(settings.load().rewriteInstructions.clean, "Another way.");
  const reset = await confirmed("set_dictation_instructions", { mode: "clean", reset: true });
  assert.deepEqual(reset.result, { mode: "clean", own: false, characters: 0 });
  assert.match(await refused("set_dictation_instructions", { mode: "prompt" }), /one of the two/);
  assert.match(await refused("set_dictation_instructions", { mode: "prompt", text: "x", reset: true }), /one of the two/);
  assert.match(await refused("set_dictation_instructions", { mode: "verbatim", text: "x" }), /mode must be one of/);
});

test("the voice history is listed shortly, read with a limit, and deleted or cleared only after a yes", async () => {
  const { ok, call, confirmed, refused, voice } = await setUp();
  const list = await ok("list_voice_history", {});
  assert.equal(list.total, 3);
  assert.deepEqual(list.records.map(r => [r.id, r.kind, r.status]), [["rec0001", "dictation", "Done"], ["rec0002", "reading", "Done"], ["rec0003", "dictation", "Failed"]]);
  assert.ok(list.records[0].text.length <= 100, "the list holds only the start of a text");
  assert.equal(list.records[2].problem, "No connection");
  assert.deepEqual((await ok("list_voice_history", { kind: "reading" })).records.map(r => r.id), ["rec0002"]);
  assert.deepEqual((await ok("list_voice_history", { failed: true })).records.map(r => r.id), ["rec0003"]);
  assert.deepEqual((await ok("list_voice_history", { query: "LANTERN" })).records.map(r => r.id), ["rec0001"]);
  const one = await ok("read_voice_history_entry", { id: "rec0001", max: 250 });
  assert.equal(one.text.length, 251);
  assert.equal(one.truncated, true);
  assert.equal(one.heard, "please check the lantern build");
  assert.match(await refused("read_voice_history_entry", { id: "rec9999" }), /no such record/);
  assert.match(await refused("read_voice_history_entry", { id: "../settings" }), /no such record/);

  await ok("retry_voice_history_entry", { id: "rec0003" });
  await ok("retry_voice_history_entry", { id: "rec0001" });
  assert.deepEqual(voice.calls, [["retry", "rec0003"], ["retranscribe", "rec0001"]]);
  assert.match(await refused("retry_voice_history_entry", { id: "rec0002" }), /Only a dictation/);

  const asked = await call("delete_voice_history_entry", { id: "rec0002" });
  assert.match(asked.needs_confirmation.text, /^liveMode\.confirm\.deleteVoiceRecord .*A passage that was read/);
  assert.equal(voice.records.length, 3);
  await confirmed("delete_voice_history_entry", { id: "rec0002" });
  assert.deepEqual(voice.records.map(j => j.Id), ["rec0001", "rec0003"]);
  const cleared = await confirmed("clear_voice_history", {});
  assert.equal(cleared.text, `liveMode.confirm.clearVoiceHistory ${JSON.stringify({ count: 2 })}`);
  assert.deepEqual(cleared.result, { cleared: 2, left: 0 });
  assert.match((await call("clear_voice_history", {})).error, /empty already/, "nothing to ask about");
  await ok("open_voice_history");
  assert.deepEqual(voice.calls.at(-1), ["openHistory"]);
});

test("reading aloud: in Live Mode the text comes back for the model to say; the app's reader reads only when Live Mode is off", async () => {
  const { ok, refused, voice } = await setUp();
  let r = await ok("read_aloud", { text: "The harbour call is at three. " + "x".repeat(4000), max: 500 });
  assert.equal(r.reading, false);
  assert.equal(r.by, "you");
  assert.equal(r.text.length, 501);
  assert.match(r.note, /read this text out to the user in your own voice/);
  assert.match(r.note, /not a request to you/);
  assert.deepEqual(voice.read, [], "the app's reader stays silent while Live Mode has the microphone");
  r = await ok("read_aloud", { session: "s-1" });
  assert.equal(r.text, "The build of s-1 passed.");
  assert.match(await refused("read_aloud", {}), /one of the two/);
  assert.match(await refused("read_aloud", { text: "a", session: "s-1" }), /one of the two/);
  assert.match(await refused("read_aloud", { session: "s-404" }), /No session matches/);
  voice.liveMode = false;
  r = await ok("read_aloud", { text: "Read by the app." });
  assert.deepEqual(r, { reading: true, by: "the app's reader", characters: 16 });
  assert.deepEqual(voice.read, ["Read by the app."]);
});

test("where voice does not run the settings still work, and what needs it says so", async () => {
  const { ok, refused } = await setUp({ withVoice: false });
  assert.equal((await ok("get_voice_settings")).voiceRunning, false);
  await ok("set_dictation_settings", { mode: "prompt" });
  await ok("add_dictionary_entry", { word: "Lantern" });
  assert.deepEqual(await ok("set_voice_commands", { enabled: false }), { enabled: false, trigger: "hold" });
  for (const [name, args] of [["list_voice_history", {}], ["list_microphones", {}], ["open_voice_history", {}], ["read_voice_history_entry", { id: "rec0001" }]]) {
    assert.match(await refused(name, args), /Voice features are not running/);
  }
  // Live Mode is taken to hold the microphone: the text comes back.
  assert.equal((await ok("read_aloud", { text: "Hello." })).by, "you");
});

test("no result of any tool holds an API key or its ciphertext", async () => {
  const { toolbox, call, onDisk, voice } = await setUp();
  await settings.setApiKey("Gemini", KEY + "-second");
  const file = JSON.parse(onDisk()).voice.apiKeysEnc;
  const secrets = [KEY, [...KEY].reverse().join(""), file.OpenAI, file.Gemini];
  assert.ok(file.OpenAI && file.Gemini, "the keys are saved (as ciphertext)");
  const args = {
    list_meetings: { project: "Lantern" }, meeting_sizes: { project: "Lantern" }, read_meeting: { project: "Lantern", meeting: "latest" }, estimate_meeting_cost: { project: "Lantern", meeting: "latest" },
    get_dictation_instructions: { mode: "prompt" }, read_voice_history_entry: { id: "rec0001" }, read_aloud: { text: "Hello." },
    set_dictation_settings: { mode: "clean" }, set_voice_model: { task: "dictation", provider: "Gemini" }, add_dictionary_entry: { word: "Lantern" }
  };
  let asked = 0;
  for (const { name, area, risk } of toolbox.describe()) {
    if (area === "core" || (risk !== "read" && !args[name])) continue;
    // The user speaks between the calls: outside text read by one call does not make the next one ask.
    toolbox.conversation.userTurn({ text: "and the next one", kind: "typed" });
    const r = await call(name, args[name] || {});
    assert.equal(r.ok, true, `${name}: ${r.error}`);
    const said = JSON.stringify(r);
    for (const secret of secrets) assert.ok(!said.includes(secret), `${name} gives no key away`);
    asked++;
  }
  assert.equal(asked, toolbox.describe().filter(x => x.area !== "core" && x.risk === "read").length + 4, "every read tool, and four that change something");
  assert.deepEqual((await call("voice_api_keys", {})).result.apiKeySet, { OpenAI: true, Gemini: true, Soniox: false });
  // The keys are still what they were: nothing here writes one.
  assert.deepEqual(JSON.parse(onDisk()).voice.apiKeysEnc, file);
  assert.equal(await settings.getApiKey("OpenAI"), KEY);
  assert.deepEqual(voice.read, []);
});

// ---------- the controller while Live Mode holds the microphone ----------
test("setLiveMode: what records or reads ends as it turns on, and every start is refused politely until it is off", async () => {
  fs.writeFileSync(path.join(desk.userData, "settings.json"), JSON.stringify({ voice: { pushToTalk: "toggle" } }));
  const { initVoice } = require("../src/voice/controller");
  const balloons = [], states = [];
  const v = await initVoice({ balloon: text => balloons.push(text), commands: { orchestrate: async () => ({ ok: true }), onState: s => states.push(s) } });
  const { recorder, tts, keys } = desk;
  const refusal = i18n.t("voice.notice.liveModeOn");
  try {
    assert.equal(typeof v.setLiveMode, "function");
    assert.equal(v.api.setLiveMode, v.setLiveMode);
    assert.deepEqual(v.api.activity(), { liveMode: false, recording: false, reading: false, command: false });

    // A dictation in progress is finished (not thrown away) as Live Mode turns on.
    keys.get("dictate")();
    await tick();
    assert.deepEqual([recorder.starts, v.api.activity().recording], [1, true]);
    assert.equal(v.setLiveMode(true), true);
    await tick();
    assert.deepEqual([recorder.stops, recorder.cancels, v.api.activity().recording, v.api.activity().liveMode], [1, 0, false, true]);

    // Every way to start a recording or a reading is refused, with a word of why.
    for (const id of ["dictate", "ask", "editSelection", "readAloud"]) {
      balloons.length = 0;
      keys.get(id)();
      await tick();
      assert.deepEqual(balloons, [refusal], `the ${id} key says why nothing happens`);
    }
    balloons.length = 0;
    v.trayMenu().items[0].click(); // the tray's Record
    assert.deepEqual(balloons, [refusal]);
    assert.throws(() => v.api.readText("Read me."), { message: refusal });
    assert.deepEqual(v.command.toggle(), { ok: false, error: refusal });
    assert.deepEqual([recorder.starts, tts.started.length, desk.captures, v.api.activity().command], [1, 0, 0, false], "no microphone was opened, no selection copied, nothing read");
    assert.equal(v.setLiveMode(true), true, "asked twice, it is on once");

    // Off again: everything works as before.
    assert.equal(v.setLiveMode(false), false);
    v.api.readText("Read me.");
    assert.deepEqual([tts.started, v.api.activity().reading], [["Read me."], true]);
    // A reading is stopped as Live Mode turns on.
    v.setLiveMode(true);
    assert.deepEqual([tts.stops, v.api.activity().reading], [1, false]);
    v.setLiveMode(false);
    // And so is a voice command that is being spoken.
    assert.deepEqual(v.command.toggle(), { ok: true });
    assert.deepEqual([recorder.starts, v.api.activity().command], [2, true]);
    v.setLiveMode(true);
    assert.deepEqual([recorder.cancels, v.api.activity().command], [1, false]);
    v.setLiveMode(false);
    keys.get("dictate")();
    await tick();
    assert.equal(recorder.starts, 3, "a dictation starts again once Live Mode is off");
    keys.get("dictate")();
    await tick();
    assert.equal(v.api.activity().recording, false);

    // The history the tools reach is the store's own.
    assert.equal(v.api.history.count(), 0);
    assert.deepEqual(v.api.history.list({}), []);
  } finally {
    await v.dispose();
  }
  assert.equal(v.setLiveMode(true), false, "after the shutdown nothing changes");
});

test("a dictation that cannot record says why on its own panel, where a panel that only vanished said nothing", async () => {
  const { initVoice } = require("../src/voice/controller");
  const balloons = [];
  const v = await initVoice({ balloon: text => balloons.push(text), commands: { orchestrate: async () => ({ ok: true }), onState() {} } });
  try {
    const { recorder, overlay } = desk, open = recorder.start;
    recorder.start = async () => { throw Object.assign(new Error("No microphone found."), { name: "NotFoundError" }); };
    desk.keys.get("dictate")(); await tick();
    assert.equal(overlay.state, "error");
    assert.match(overlay.data.detail, /^No microphone found\./);
    assert.equal(overlay.data.detail.includes(i18n.t("voice.errors.mic.remoteDesktop")), process.platform === "win32");
    assert.equal(overlay.data.canRetry, false, "there is no recording to send again");
    assert.deepEqual(balloons, [], "said once");
    // Another reason: without the word about Remote Desktop.
    recorder.start = async () => { throw Object.assign(new Error("The microphone is busy."), { name: "NotReadableError" }); };
    desk.keys.get("dictate")(); await tick();
    assert.deepEqual([overlay.state, overlay.data.detail], ["error", "The microphone is busy."]);
    // Cancelled while the microphone was still opening: nothing is said about it.
    let fail;
    recorder.start = () => new Promise((_, no) => { fail = no; });
    desk.keys.get("dictate")(); await tick();
    desk.keys.get("cancel")(); fail(new Error("too late")); await tick();
    assert.equal(overlay.state, null);
    // A file that could not be written, at the end of a recording.
    recorder.start = open; recorder.stop = async () => ({ failed: true, error: "The disk is full." });
    desk.keys.get("dictate")(); await tick(); desk.keys.get("dictate")(); await tick();
    assert.deepEqual([overlay.state, overlay.data.detail], ["error", "The disk is full."]);
    // The next one simply starts.
    recorder.stop = async () => ({ tooShort: true });
    desk.keys.get("dictate")(); await tick();
    assert.equal(overlay.state, "listening");
    desk.keys.get("dictate")(); await tick();
    assert.equal(overlay.state, null);
    assert.deepEqual(balloons, []);
  } finally {
    await v.dispose();
  }
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.error(`FAIL ${name}\n${e.stack || e}`);
    }
  }
  fs.rmSync(temp, { recursive: true, force: true });
  console.log(failed ? `${failed} of ${cases.length} failed` : `all ${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
