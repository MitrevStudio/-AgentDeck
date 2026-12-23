// Live Mode tools: the meetings of this computer's projects - what is recorded now and what is being processed, a
// project's meetings, recording one (start, stop, discard, a screenshot), reading its summary or transcript,
// transcribing and summarising it, its name, its sizes, deleting it or its audio, and the meetings' settings.
//
// deps.meetings: the in-process table of meetings/app.js (`createMeetingsApp(...).api`) - the very functions the
// window's IPC runs (meetings/ipc.js), named as its channels in camelCase: state(), list(project), sizes(project),
// devices({ thumbnails }), start(project, { title, microphone, monitors, windows }), stop(), discard(), screenshot(),
// recover(), discardRecoverable(key), open(project, id), options(), estimate(project, id, options),
// transcribe(project, id, options), retry(project, id), summarize(project, id, options), cancel(project, id),
// compress(project, id), rename(project, id, title), remove(project, id), removeAudio(project, id),
// removeScreen(project, id, file), copyPath(project, id), settings(pane). A project is given by its folder; each
// rejects with a coded error the toolbox puts into words (errors.<code>).
//
// The microphone: a meeting is captured by a hidden page of its own (meetings/capture/capture.js: getUserMedia with
// the raw signal, and the system sound as a loopback), Live Mode by another one. Windows shares a microphone between
// captures, so both run - but then the recording holds the conversation with the assistant too: what the user says
// to it on the microphone's track, what it answers on the system sound's. start_meeting_recording says so, and the
// model tells the user. Where the microphone cannot be opened, the recorder's own refusal comes back with that hint.
//
// The app has no pause for a recording (stop ends and saves it), and a meeting is shown in the window by the window
// itself - neither is a tool. Asked first (risk "confirm"): discarding the recording in progress, deleting a
// meeting or its audio, discarding what a crash left. Transcribing and summarising spend the user's API credit (paid:
// true): they run at once and their descriptions make the model say so. The meeting a confirmation is about is kept by its id (resolve): after the yes that
// meeting is acted on, and only while it is still there.
const { obj } = require("./index");
const { safeName } = require("../safe");

const PROJECT = { type: "string", minLength: 1, maxLength: 1000, description: "A project's name (a part of it will do) or its path, from list_projects. This computer's projects only" };
const MEETING = { type: "string", minLength: 1, maxLength: 200, description: "A meeting's id from list_meetings, its title (a part will do), or \"latest\"" };
const PROVIDER = { type: "string", maxLength: 40, description: "OpenAI, Gemini or Soniox; omit for the one in Settings" };
const MODEL = { type: "string", maxLength: 100, description: "A model id from get_meeting_settings; omit for the provider's saved one" };
const LATEST = new Set(["latest", "last", "newest", "the latest", "the last one", "most recent"]);
const TEXT_MAX = 16000;
const iso = ms => (Number.isFinite(ms) && ms ? new Date(ms).toISOString() : null);
const minutes = ms => (Number.isFinite(ms) ? Math.round(ms / 6000) / 10 : null);
const low = s => String(s ?? "").trim().toLowerCase();
const clip = (s, n) => { const f = String(s ?? "").replace(/\s+/g, " ").trim(); return f.length > n ? f.slice(0, n - 1) + "…" : f; };
const clampInt = (v, min, max, fallback) => (Number.isInteger(v) ? Math.min(max, Math.max(min, v)) : fallback);
const mb = bytes => Math.round(bytes / 104857.6) / 10;
const clock = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const usd = n => Math.round(n * 1000) / 1000;

module.exports = deps => {
  const { find, t } = deps;
  const timing = { settleMs: 1500, ...(deps.timing || {}) };
  function api() {
    if (!deps.meetings) throw new Error("Meetings are not available here.");
    return deps.meetings;
  }
  // A code of the meetings in the user's language, else as it is.
  const words = code => { const key = `errors.${code}`, said = t(key); return typeof said === "string" && said && !said.startsWith(key) ? said : code; };
  const folder = async project => find.project(project, "");
  const row = m => (m.broken ? { id: m.id, broken: true, note: "Its meeting.json cannot be read; it can only be deleted." }
    : { id: m.id, title: m.title || "(untitled)", startedAt: iso(m.startedAt), minutes: minutes(m.durationMs), state: m.state, problem: m.error ? words(m.error.code) : undefined });
  const named = m => (m.broken ? m.id : m.title || m.id);
  // One of a project's meetings by its id (or the start of it), its title, or "latest". -> { p, m }.
  async function meeting(project, said) {
    const p = await folder(project);
    const list = (await api().list(p.path)).meetings || [];
    const q = low(said);
    if (LATEST.has(q)) {
      const first = list.find(m => !m.broken);
      if (!first) throw new Error(`The project ${p.name} has no meetings.`);
      return { p, m: first };
    }
    for (const fits of [m => m.id === said, m => q.length >= 6 && low(m.id).startsWith(q), m => !m.broken && low(m.title) === q, m => !m.broken && m.title && low(m.title).includes(q)]) {
      const hits = list.filter(fits);
      if (hits.length === 1) return { p, m: hits[0] };
      if (hits.length > 1) throw new Error(`Several meetings match "${said}": ${hits.slice(0, 8).map(m => `${named(m)} [${m.id}]`).join("; ")}. Ask the user which one.`);
    }
    throw new Error(`No meeting of ${p.name} matches "${said}". Use list_meetings and pass an id from it.`);
  }
  // The project a folder of the meetings' state belongs to, by its name.
  const projectName = async dir => {
    const reg = await find.registry().catch(() => ({ projects: [] }));
    return find.projectOf(reg, dir, "")?.name || String(dir || "").split(/[\\/]/).filter(Boolean).pop() || "";
  };
  // { provider, model } for a run, or undefined to leave it to the settings. A provider named alone takes its saved model.
  function choice(options, provider, model) {
    if (provider === undefined && model === undefined) return undefined;
    const name = provider === undefined ? options.provider : (options.providers.find(x => low(x.name) === low(provider))?.name);
    const known = options.providers.find(x => x.name === name);
    if (!known) throw new Error(`${provider} cannot do this. It can be done with: ${options.providers.map(x => x.name).join(", ")}.`);
    if (model !== undefined && !known.models.some(x => x.id === model)) throw new Error(`${name} has no model ${clip(model, 60)} for this. Its models: ${known.models.map(x => x.id).join(", ")}.`);
    return { provider: name, model: model ?? known.model };
  }
  // A job that takes minutes: what refuses at once (no key, no audio, already running) is said now, the rest goes on
  // by itself and shows in meetings_state.
  async function begin(promise) {
    let failed = null;
    const run = promise.then(() => ({ done: true }), e => { failed = e; return { done: true }; });
    const first = await Promise.race([run, new Promise(r => setTimeout(() => r({ done: false }), timing.settleMs))]);
    if (failed) throw failed;
    return first.done;
  }
  // A meeting as a confirmation keeps it, and the same meeting when the yes comes (never the spoken title again).
  const recordOf = async (project, said) => { const { p, m } = await meeting(project, said); return { path: p.path, project: p.name, id: m.id, title: named(m) }; };
  async function still(r) {
    if (!r || typeof r.id !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
    const m = ((await api().list(r.path)).meetings || []).find(x => x.id === r.id);
    if (!m) throw new Error(`The meeting ${safeName(r.title, 80)} is not there any more. Nothing was done.`);
    return { p: { path: r.path, name: r.project }, m };
  }
  // The meeting a call is about: the one found once (resolve), else the one named.
  const target = (r, project, said) => (r ? still(r) : meeting(project, said));

  return [
    { name: "meetings_state", area: "meetings", risk: "read", returnsUntrusted: "names", source: "meeting",
      description: "What the meetings are doing now: whether one is being recorded (project, title, minutes so far, screenshots, warnings), which meetings are being transcribed, summarised or compressed, and recordings a crash left behind. Also whether this computer can record at all.",
      parameters: obj({}),
      async run() {
        const s = await api().state();
        const rec = s.status?.recording;
        const job = async j => ({ project: await projectName(j.project), meetingId: j.id, step: j.step, done: j.done, total: j.total });
        return {
          canRecord: s.capabilities?.supported !== false, why: s.capabilities?.code ? words(s.capabilities.code) : undefined,
          phase: s.status?.phase || "idle",
          recording: rec ? { project: rec.name || await projectName(rec.project), meetingId: rec.id, title: rec.title || "(untitled)", minutes: minutes(rec.elapsedMs),
            screenshots: rec.screens, microphone: rec.microphone || null, screens: rec.monitors, windows: (rec.windows || []).map(w => w.title),
            warnings: (rec.warnings || []).map(w => words(w.code)) } : null,
          processing: await Promise.all((s.jobs || []).map(job)),
          compressing: await Promise.all((s.compressions || []).map(job)),
          leftByACrash: (s.recoverable || []).map(r => ({ key: r.key, project: r.name, meetingId: r.id, startedAt: iso(r.startedAt), minutes: minutes(r.durationMs), kind: r.kind, problem: r.code ? words(r.code) : undefined })),
          screenshotKey: s.shortcut || null
        };
      } },
    { name: "list_meetings", area: "meetings", risk: "read", returnsUntrusted: "names", source: "meeting",
      description: "A project's meetings, newest first: id, title, when it started, minutes, and its state (recording, recorded, processing, transcribed, ready = has a summary, failed).",
      parameters: obj({ project: PROJECT, limit: { type: "integer", minimum: 1, maximum: 50, description: "At most this many (default 15)" } }, ["project"]),
      async run({ project, limit }) {
        const p = await folder(project);
        const list = (await api().list(p.path)).meetings || [];
        return { project: p.name, count: list.length, meetings: list.slice(0, clampInt(limit, 1, 50, 15)).map(row) };
      } },
    { name: "meeting_sizes", area: "meetings", risk: "read", returnsUntrusted: "names", source: "meeting",
      description: "How much disk space a project's meetings take, each and together, in megabytes. read_meeting gives one meeting's audio and screenshots apart.",
      parameters: obj({ project: PROJECT }, ["project"]),
      async run({ project }) {
        const p = await folder(project);
        const [sizes, list] = await Promise.all([api().sizes(p.path), api().list(p.path)]);
        const rows = (list.meetings || []).filter(m => sizes[m.id] !== undefined).map(m => ({ id: m.id, title: named(m), megabytes: mb(sizes[m.id]) }));
        return { project: p.name, totalMegabytes: mb(Object.values(sizes).reduce((a, b) => a + b, 0)), meetings: rows.sort((a, b) => b.megabytes - a.megabytes).slice(0, 40) };
      } },
    { name: "list_meeting_devices", area: "meetings", risk: "read", returnsUntrusted: "names", source: "meeting",
      description: "What a recording can take: the microphones, the screens (by number; screenshots are taken of the chosen ones) and the windows open now. For start_meeting_recording when the user wants something other than the default microphone and the main screen.",
      parameters: obj({}),
      async run() {
        const d = await api().devices({ thumbnails: false });
        return {
          microphones: (d.microphones || []).map(m => ({ name: m.label || m.deviceId, isDefault: m.isDefault === true })).slice(0, 20),
          screens: (d.displays || []).map(x => ({ number: x.monitor, name: x.label || "", main: x.primary === true, size: `${x.width}x${x.height}` })),
          windows: (d.windows || []).map(w => clip(w.title, 80)).slice(0, 40)
        };
      } },
    { name: "start_meeting_recording", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Starts recording a meeting for a project: the microphone and the computer's sound, with screenshots of the chosen screens or windows on the screenshot key. By default the system's microphone and the main screen. One recording at a time, Windows only. It records the room. Live Mode stays on, so tell the user that this conversation - their words to you and your voice - will be in the recording and its transcript.",
      parameters: obj({
        project: PROJECT, title: { type: "string", maxLength: 200, description: "The meeting's title; omit for none" },
        microphone: { type: "string", maxLength: 200, description: "A microphone's name (a part will do) from list_meeting_devices; omit for the system's default" },
        screens: { type: "array", maxItems: 16, items: { type: "integer", minimum: 1, maximum: 64 }, description: "Screen numbers from list_meeting_devices; omit for the main screen" },
        windows: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Titles (parts will do) of open windows to take screenshots of" }
      }, ["project"]),
      // What will be recorded, found once: the project's folder, the microphone, the screens and the windows.
      async resolve({ project, title = "", microphone, screens, windows = [] }) {
        const p = await folder(project);
        const d = await api().devices({ thumbnails: false });
        const one = (list, said, nameOf, what) => {
          const q = low(said);
          const hits = list.filter(x => low(nameOf(x)) === q), near = hits.length ? hits : list.filter(x => low(nameOf(x)).includes(q));
          if (near.length === 1) return near[0];
          throw new Error(near.length ? `Several ${what}s match "${said}": ${near.slice(0, 6).map(x => clip(nameOf(x), 60)).join("; ")}. Ask the user which one.`
            : `No ${what} matches "${said}". list_meeting_devices lists them.`);
        };
        const mic = microphone === undefined ? null : one(d.microphones || [], microphone, m => m.label || m.deviceId, "microphone");
        const shown = (windows || []).map(said => one(d.windows || [], said, w => w.title, "window"));
        let displays;
        if (screens) {
          displays = screens.map(n => { const x = (d.displays || []).find(s => s.monitor === n); if (!x) throw new Error(`There is no screen ${n}. list_meeting_devices lists them.`); return x; });
        } else displays = shown.length ? [] : [(d.displays || []).find(x => x.primary) || (d.displays || [])[0]].filter(Boolean);
        if (!displays.length && !shown.length) throw new Error("No screen was found to take screenshots of.");
        return { path: p.path, project: p.name, title: title.trim(), mic: mic ? { deviceId: mic.deviceId, label: mic.label || mic.deviceId } : null,
          displays: displays.map(x => ({ id: x.id, monitor: x.monitor })), windows: shown.map(w => ({ id: w.id, title: clip(w.title, 80) })) };
      },
      async run(_args, _ctx, r) {
        if (!r || typeof r.path !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
        const p = { path: r.path, name: r.project }, title = r.title, mic = r.mic, displays = r.displays, shown = r.windows;
        try {
          await api().start(p.path, { title: title.trim(), microphone: mic ? mic.deviceId : "default", monitors: [...new Set(displays.map(x => x.id))], windows: [...new Set(shown.map(w => w.id))] });
        } catch (e) {
          // The one refusal that may be Live Mode's doing: said with what to do about it.
          if (e?.code === "meetingsMicUnavailable" && !deps.audioOnly) throw new Error(`${words(e.code)} Live Mode may be holding it: turn Live Mode off and start the recording from the Meetings view.`);
          throw e;
        }
        const s = await api().state().catch(() => null);
        return { recording: true, project: p.name, meetingId: s?.status?.recording?.id || null, title: title.trim() || null,
          microphone: mic ? mic.label : "the system's default", screens: displays.map(x => x.monitor), windows: shown.map(w => clip(w.title, 80)),
          screenshotKey: s?.shortcut || null,
          note: deps.audioOnly ? "It records the room of the computer, not this phone conversation. stop_meeting_recording ends and saves it."
            : "Live Mode is still on: this conversation is recorded with the meeting. stop_meeting_recording ends and saves it." };
      } },
    { name: "stop_meeting_recording", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Ends the recording in progress and saves the meeting (its audio is compressed afterwards by itself). Nothing is transcribed until asked.",
      parameters: obj({}),
      async run() {
        const before = (await api().state().catch(() => null))?.status?.recording;
        if (!await api().stop()) throw new Error(words("meetingsNotRecording"));
        return { stopped: true, saved: true, project: before?.name || null, meetingId: before?.id || null, minutes: minutes(before?.elapsedMs),
          note: "transcribe_meeting makes its transcript and summary (paid)." };
      } },
    { name: "discard_meeting_recording", area: "meetings", risk: "confirm", returnsUntrusted: false,
      description: "Throws away the recording in progress: nothing of it is kept.",
      parameters: obj({}),
      async resolve() {
        const rec = (await api().state()).status?.recording;
        if (!rec) throw new Error(words("meetingsNotRecording"));
        return { id: rec.id || "", title: rec.title || rec.id || "", project: rec.name || "", minutes: minutes(rec.elapsedMs) };
      },
      confirmText: (_args, _deps, r) => t("liveMode.confirm.discardRecording", { title: r.title, project: r.project, minutes: r.minutes }),
      async run(_args, _ctx, r) {
        // The recording the user was asked about, not one that began since.
        const rec = (await api().state()).status?.recording;
        if (!rec) throw new Error(words("meetingsNotRecording"));
        if (r && (rec.id || "") !== r.id) throw new Error("Another recording is in progress now than the one the user was asked about. Nothing was discarded; ask anew.");
        if (!await api().discard()) throw new Error(words("meetingsNotRecording"));
        return { discarded: true };
      } },
    { name: "take_meeting_screenshot", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Takes a screenshot of the recording's screens and windows now, as the screenshot key does: it is kept with the meeting at this moment of it.",
      parameters: obj({}),
      async run() {
        await api().screenshot();
        const rec = (await api().state().catch(() => null))?.status?.recording;
        return { taken: true, screenshots: rec?.screens ?? null, atMinutes: minutes(rec?.elapsedMs) };
      } },
    { name: "read_meeting", area: "meetings", risk: "read", returnsUntrusted: true, source: "meeting",
      description: "One meeting: its state, length, what it was transcribed and summarised with, its size, its screenshots, and - with part - the text of its summary or its transcript, up to max characters. Tell the user a short version; ask for the transcript only when they want what was said.",
      parameters: obj({
        project: PROJECT, meeting: MEETING,
        part: { type: "string", enum: ["summary", "transcript", "details"], description: "Which text to read (default summary; details: none)" },
        max: { type: "integer", minimum: 200, maximum: TEXT_MAX, description: "At most this many characters of the text (default 4000)" }
      }, ["project", "meeting"]),
      maxResultBytes: 72 * 1024,
      async run({ project, meeting: said, part = "summary", max }) {
        const { p, m } = await meeting(project, said);
        const o = await api().open(p.path, m.id);
        const d = o.meeting || {};
        const out = { project: p.name, ...row({ ...m, ...d }) };
        if (!d.broken) {
          out.audio = d.audio ? { microphone: d.audio.mic, systemSound: d.audio.system, uncompressedStillThere: o.raw === true } : undefined;
          out.transcribedWith = d.transcription ? `${d.transcription.provider} ${d.transcription.model}${d.transcription.failed ? " (parts failed)" : ""}` : null;
          out.summarisedWith = d.summary ? `${d.summary.provider} ${d.summary.model}` : null;
          out.screenshots = (d.screens || []).slice(0, 30).map(s => ({ file: s.file, at: clock(s.atMs), of: Number.isInteger(s.monitor) ? `screen ${s.monitor}` : `window ${s.window}` }));
          out.screenshotCount = (d.screens || []).length;
        }
        if (o.size) out.megabytes = { all: mb(o.size.bytes), audio: mb(o.size.audio), screenshots: mb(o.size.screens) };
        out.has = { summary: Boolean(o.summary?.text), transcript: Boolean(o.transcript?.text) };
        if (part !== "details") {
          const doc = part === "transcript" ? o.transcript : o.summary;
          const limit = clampInt(max, 200, TEXT_MAX, 4000);
          if (!doc) out.note = part === "transcript" ? "It has no transcript yet; transcribe_meeting makes one." : "It has no summary yet; summarize_meeting (or transcribe_meeting) makes one.";
          else if (doc.tooLarge) out.note = `Its ${part} is too large to read here.`;
          else if (doc.code) out.note = words(doc.code);
          else {
            out[part] = doc.text.length > limit ? doc.text.slice(0, limit) + "…" : doc.text;
            if (doc.text.length > limit) Object.assign(out, { truncated: true, characters: doc.text.length });
          }
        }
        return out;
      } },
    { name: "rename_meeting", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Gives a meeting another title.",
      parameters: obj({ project: PROJECT, meeting: MEETING, title: { type: "string", minLength: 1, maxLength: 200 } }, ["project", "meeting", "title"]),
      async run({ project, meeting: said, title }) {
        const { p, m } = await meeting(project, said);
        if (!title.trim()) throw new Error("title must not be empty.");
        await api().rename(p.path, m.id, title.trim());
        return { renamed: named(m), title: title.trim(), meetingId: m.id };
      } },
    { name: "copy_meeting_path", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Puts the path of a meeting's summary (or its transcript, or its folder) on the clipboard, for the user to give to an agent.",
      parameters: obj({ project: PROJECT, meeting: MEETING }, ["project", "meeting"]),
      async run({ project, meeting: said }) {
        const { p, m } = await meeting(project, said);
        const target = await api().copyPath(p.path, m.id);
        return { copied: true, file: String(target || "").split(/[\\/]/).pop() || null };
      } },
    { name: "get_meeting_settings", area: "meetings", risk: "read", returnsUntrusted: false,
      description: "The meetings' settings: which provider and model transcribe and summarise, the other models each provider offers, the languages a meeting can be said to be in, whether each provider's API key is set (never the key), and the screenshot key. set_voice_model changes the models (tasks meetingTranscription and meetingSummary).",
      parameters: obj({}),
      async run() {
        const [o, s] = await Promise.all([api().options(), api().state().catch(() => null)]);
        const task = x => ({ provider: x.provider, model: x.model, providers: x.providers.map(y => ({ name: y.name, model: y.model, models: y.models.map(z => z.id) })) });
        return { transcription: task(o.transcription), summary: task(o.summary), languages: o.languages,
          apiKeySet: Object.fromEntries(Object.entries(o.keys || {}).map(([name, has]) => [name, has === true])), screenshotKey: s?.shortcut || null,
          note: "API keys and the screenshot key are typed in Settings: open_meeting_settings." };
      } },
    { name: "open_meeting_settings", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Opens the Settings window on the Meetings tab, or on Models (where the API keys are typed) with pane: models.",
      parameters: obj({ pane: { type: "string", enum: ["meetings", "models"] } }),
      async run({ pane = "meetings" }) {
        if (await api().settings(pane) === false) throw new Error("The Settings window is not available on this computer.");
        return { opened: pane };
      } },
    { name: "estimate_meeting_cost", area: "meetings", risk: "read", returnsUntrusted: false,
      description: "What transcribing and summarising a meeting would cost, as a range in US dollars, with the models that would do it. Say it to the user before transcribe_meeting when the meeting is long.",
      parameters: obj({ project: PROJECT, meeting: MEETING, transcriptionProvider: PROVIDER, transcriptionModel: MODEL, summaryProvider: PROVIDER, summaryModel: MODEL }, ["project", "meeting"]),
      async run({ project, meeting: said, transcriptionProvider, transcriptionModel, summaryProvider, summaryModel }) {
        const { p, m } = await meeting(project, said);
        const o = await api().options();
        const e = await api().estimate(p.path, m.id, { transcription: choice(o.transcription, transcriptionProvider, transcriptionModel), summary: choice(o.summary, summaryProvider, summaryModel) });
        if (!e) return { known: false, note: "Its length or its audio is not known, so no estimate can be made." };
        const part = x => ({ with: `${x.provider} ${x.model}`, requests: x.requests, usd: x.cost ? { min: usd(x.cost.min), max: usd(x.cost.max) } : null });
        return { known: true, minutes: minutes(m.durationMs), transcription: part(e.transcription), summary: part(e.summary),
          usd: e.cost ? { min: usd(e.cost.min), max: usd(e.cost.max) } : null, note: e.cost ? "An estimate; the bill is the provider's." : "The price of a chosen model is not known." };
      } },
    { name: "transcribe_meeting", area: "meetings", risk: "act", returnsUntrusted: false, paid: true,
      description: "Makes a meeting's transcript and then its summary, with the models of Settings unless others are named. This is a paid API call on the user's key: say that it costs money (estimate_meeting_cost gives the range) as you start it. It runs for minutes in the background; meetings_state shows it, read_meeting the result. again: true pays for a new run of what is already done.",
      parameters: obj({
        project: PROJECT, meeting: MEETING,
        languages: { type: "array", maxItems: 11, items: { type: "string", minLength: 2, maxLength: 8 }, description: "The languages spoken, as codes (bg, en, ...) from get_meeting_settings; omit to detect" },
        transcriptionProvider: PROVIDER, transcriptionModel: MODEL, summaryProvider: PROVIDER, summaryModel: MODEL,
        again: { type: "boolean", description: "Do it anew though it was done (paid again)" }
      }, ["project", "meeting"]),
      resolve: ({ project, meeting: said }) => recordOf(project, said),
      async run({ project, meeting: said, languages, transcriptionProvider, transcriptionModel, summaryProvider, summaryModel, again }, _ctx, r) {
        const { p, m } = await target(r, project, said);
        const o = await api().options();
        const options = { transcription: choice(o.transcription, transcriptionProvider, transcriptionModel), summary: choice(o.summary, summaryProvider, summaryModel), languages, again: again === true };
        const done = await begin(api().transcribe(p.path, m.id, options));
        return { started: true, finished: done, project: p.name, meetingId: m.id, title: named(m), paid: true,
          note: done ? "It is done: read_meeting reads the summary." : "It runs in the background: meetings_state shows how far it is, cancel_meeting_processing stops it." };
      } },
    { name: "summarize_meeting", area: "meetings", risk: "act", returnsUntrusted: false, paid: true,
      description: "Writes (or with again: true rewrites) the summary of a meeting that has a transcript. A paid API call on the user's key, smaller than a transcription: say so as you start it.",
      parameters: obj({ project: PROJECT, meeting: MEETING, summaryProvider: PROVIDER, summaryModel: MODEL, again: { type: "boolean", description: "Write it anew though there is one (paid again)" } }, ["project", "meeting"]),
      resolve: ({ project, meeting: said }) => recordOf(project, said),
      async run({ project, meeting: said, summaryProvider, summaryModel, again }, _ctx, r) {
        const { p, m } = await target(r, project, said);
        const summary = summaryProvider === undefined && summaryModel === undefined ? undefined : choice((await api().options()).summary, summaryProvider, summaryModel);
        const done = await begin(api().summarize(p.path, m.id, { summary, again: again === true }));
        return { started: true, finished: done, project: p.name, meetingId: m.id, title: named(m), paid: true,
          note: done ? "It is done: read_meeting reads it." : "It runs in the background: meetings_state shows it." };
      } },
    { name: "retry_meeting_processing", area: "meetings", risk: "act", returnsUntrusted: false, paid: true,
      description: "Goes on with a meeting's transcription and summary where they failed, were cancelled or were interrupted, with the same models. Only what has no answer yet is asked - and paid - again.",
      parameters: obj({ project: PROJECT, meeting: MEETING }, ["project", "meeting"]),
      resolve: ({ project, meeting: said }) => recordOf(project, said),
      async run({ project, meeting: said }, _ctx, r) {
        const { p, m } = await target(r, project, said);
        const done = await begin(api().retry(p.path, m.id));
        return { started: true, finished: done, project: p.name, meetingId: m.id, title: named(m), paid: true };
      } },
    { name: "cancel_meeting_processing", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Stops the transcription or the summary of a meeting that is being processed. What was answered so far is kept, and retry_meeting_processing goes on from there.",
      parameters: obj({ project: PROJECT, meeting: MEETING }, ["project", "meeting"]),
      async run({ project, meeting: said }) {
        const { p, m } = await meeting(project, said);
        const was = await api().cancel(p.path, m.id);
        return { cancelled: was !== false, meetingId: m.id, title: named(m) };
      } },
    { name: "compress_meeting_audio", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Compresses a meeting's audio that was left as recorded (it normally happens by itself after the recording).",
      parameters: obj({ project: PROJECT, meeting: MEETING }, ["project", "meeting"]),
      async run({ project, meeting: said }) {
        const { p, m } = await meeting(project, said);
        const done = await begin(api().compress(p.path, m.id));
        return { started: true, finished: done, meetingId: m.id, title: named(m) };
      } },
    { name: "remove_meeting_audio", area: "meetings", risk: "confirm", returnsUntrusted: false,
      description: "Deletes a meeting's audio (to the Recycle Bin) and keeps its transcript, summary and screenshots. It cannot be transcribed again afterwards.",
      parameters: obj({ project: PROJECT, meeting: MEETING }, ["project", "meeting"]),
      resolve: ({ project, meeting: said }) => recordOf(project, said),
      confirmText: (_args, _deps, r) => t("liveMode.confirm.removeMeetingAudio", { title: r.title, project: r.project }),
      async run(_args, _ctx, r) {
        const { p, m } = await still(r);
        await api().removeAudio(p.path, m.id);
        return { removedAudio: true, meetingId: m.id, title: named(m) };
      } },
    { name: "remove_meeting_screenshot", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Deletes one screenshot of a meeting (to the Recycle Bin) and its links in the transcript and the summary. file: its name from read_meeting.",
      parameters: obj({ project: PROJECT, meeting: MEETING, file: { type: "string", minLength: 1, maxLength: 120, description: "The screenshot's file name from read_meeting" } }, ["project", "meeting", "file"]),
      resolve: ({ project, meeting: said }) => recordOf(project, said),
      async run({ file }, _ctx, r) {
        const { p, m } = await still(r);
        await api().removeScreen(p.path, m.id, file);
        return { removed: file, meetingId: m.id };
      } },
    { name: "remove_meeting", area: "meetings", risk: "confirm", returnsUntrusted: false,
      description: "Deletes a whole meeting - audio, transcript, summary, screenshots - to the Recycle Bin.",
      parameters: obj({ project: PROJECT, meeting: MEETING }, ["project", "meeting"]),
      resolve: ({ project, meeting: said }) => recordOf(project, said),
      confirmText: (_args, _deps, r) => t("liveMode.confirm.removeMeeting", { title: r.title, project: r.project }),
      async run(_args, _ctx, r) {
        const { p, m } = await still(r);
        await api().remove(p.path, m.id);
        return { removed: true, meetingId: m.id, title: named(m) };
      } },
    { name: "recover_meeting_recordings", area: "meetings", risk: "act", returnsUntrusted: false,
      description: "Takes up again what a crash or a failed compression left of recordings (meetings_state lists it under leftByACrash): each becomes a meeting with what was recorded.",
      parameters: obj({}),
      async run() {
        await api().recover();
        const left = (await api().state().catch(() => null))?.recoverable || [];
        return { recovered: true, stillLeft: left.length };
      } },
    { name: "discard_recoverable_recording", area: "meetings", risk: "confirm", returnsUntrusted: false,
      description: "Throws away what a crash left of one recording, by its key from meetings_state (leftByACrash). It cannot be brought back.",
      parameters: obj({ key: { type: "string", minLength: 1, maxLength: 200, description: "The key from meetings_state" } }, ["key"]),
      async resolve({ key }) {
        const left = ((await api().state()).recoverable || []).find(r => r.key === key);
        if (!left) throw new Error("There is no such leftover recording. meetings_state lists them.");
        return { key, project: left.name || "", minutes: minutes(left.durationMs), startedAt: iso(left.startedAt) || "" };
      },
      confirmText: (_args, _deps, r) => t("liveMode.confirm.discardRecoverable", { project: r.project, minutes: r.minutes, startedAt: r.startedAt }),
      async run(_args, _ctx, r) {
        if (!r || typeof r.key !== "string") throw new Error("This runs only on the user's confirmation. Call the tool again so they are asked.");
        const key = r.key;
        if (!((await api().state()).recoverable || []).some(x => x.key === key)) throw new Error("That leftover recording is not there any more. Nothing was done.");
        await api().discardRecoverable(key);
        return { discarded: true };
      } }
  ];
};
