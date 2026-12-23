// The tools every Live Mode session has: the user's yes or no to one of the few critical actions (the toolbox's gate), the way
// to the tools that are not in the session's list (open_tools, use_tool), and the
// stage on the right - cards the model picks from the app's own catalogue (DESIGN.md, Contract 5). show and dismiss
// only pass on to deps.stage, which fills the cards with the app's data; nothing the model writes is drawn as HTML.
const { obj, AREAS, OPEN_TOOL, DISPATCH_TOOL } = require("./index");
const { parseKey } = require("../watcher");

// The catalogue: each view with the props it must have (the stage checks the rest and fills `data`).
const VIEWS = {
  session_list: [], answer_card: ["sessionKey"], summary_card: ["title", "markdown"], choice: ["prompt", "options"], confirm: ["confirmationId"],
  task_progress: ["sessionKeys"], diff_summary: [], table: ["columns", "rows"], notice: ["tone", "text"]
};
const MODES = ["replace", "add"];
const ID = { type: "string", minLength: 1, maxLength: 64 };

module.exports = deps => {
  const stage = () => {
    if (!deps.stage) throw new Error("The stage is not available.");
    return deps.stage;
  };
  // The stage, the watcher and answers.js know a session by its key ("<node>|<agent>:<id>"); the other tools give
  // the model a sessionId and a title. Whatever it passes becomes the key here: a key stays, anything else is looked
  // up as the session tools do (find.session), and a session nobody knows is the tool's error.
  const keyOf = async said => {
    const k = String(said ?? "").trim();
    if (!k || !deps.find || parseKey(k)) return k;
    try {
      return deps.find.keyOfSession(await deps.find.session(k));
    } catch (e) {
      // A card only shows: a title shared by several sessions is not a question for the user, the model has the ids.
      if (/^Several /.test(String(e?.message))) throw new Error("Several sessions have that title. Pass each session's sessionId (from list_sessions) instead of its title.");
      throw e;
    }
  };
  return [
    { name: "confirm_action", area: "core", risk: "act", returnsUntrusted: false,
      description: "Runs a critical action that answered needs_confirmation, once the user agreed to it. Ask the user once, in one short sentence, with the text you were given; when they agree in any words (\"yes\", \"да\", \"потвърждавам\", \"давай\", \"yes, stop it\"), call this. The user must have answered after the question" + (deps.audioOnly ? "" : " (or pressed the Yes button of the card)") + ". The id is good for 2 minutes.",
      parameters: obj({ id: { ...ID, description: "The id from needs_confirmation" } }, ["id"]),
      run: ({ id }, ctx) => deps.gate.confirm(id, ctx) },
    { name: "cancel_action", area: "core", risk: "act", returnsUntrusted: false,
      description: "Drops an action that waits for the user's confirmation, when they declined or changed their mind.",
      parameters: obj({ id: { ...ID, description: "The id from needs_confirmation" } }, ["id"]),
      run: ({ id }) => deps.gate.cancel(id) },
    { name: "show", area: "core", risk: "act", returnsUntrusted: false,
      description: "Shows a card on the right side of Live Mode. You pass ids and filters; the app fills the card with its own data and keeps it up to date. A sessionKey is a session's sessionId from list_sessions (a title only when it is unique - several sessions can share one). Views: session_list {filter?, project?, sessionKeys?, highlight?}; answer_card {sessionKey, title?}; summary_card {title, markdown, sessionKeys?}; choice {prompt, options: [{id, label, hint?}], sessionKey?}; confirm {confirmationId} (only the id of a confirmation that waits - the app shows that card by itself and writes its words); task_progress {sessionKeys, title?}; diff_summary {project or sessionKey, scope?: working (not staged) | staged}; table {columns (up to 6), rows (up to 20)}; notice {tone, text}. Pass the id of a card to update it.",
      parameters: obj({
        id: { ...ID, description: "A card shown before, to update it; omit for a new card" },
        view: { type: "string", enum: Object.keys(VIEWS) },
        props: { type: "object", description: "What the view takes (see the description)" },
        mode: { type: "string", enum: MODES, description: "replace (the default): instead of what is shown; add: beside it" }
      }, ["view"]),
      async run({ id, view, props = {}, mode = "replace" }) {
        for (const key of VIEWS[view]) if (props[key] === undefined) throw new Error(`The view ${view} needs props.${key}.`);
        if (view === "diff_summary" && props.project === undefined && props.sessionKey === undefined) throw new Error("The view diff_summary needs props.project or props.sessionKey.");
        // Only what the card can list: the changes not committed yet (working) or the staged ones. A branch's whole
        // change against its base is git_compare's, not a card's.
        if (view === "diff_summary" && props.scope !== undefined && !["working", "staged"].includes(props.scope)) throw new Error(`diff_summary takes scope "working" (changes not staged: changed and untracked files) or "staged" (what the next commit takes). For a whole branch use git_compare.`);
        // A confirm card is the application's: it shows only a confirmation the toolbox itself made and still holds,
        // in the application's words - the model cannot make one of its own.
        if (view === "confirm" && (typeof props.confirmationId !== "string" || !deps.gate.get(props.confirmationId))) throw new Error("There is no such confirmation waiting. A confirm card is shown by the application itself when a tool answers needs_confirmation.");
        if (typeof props.sessionKey === "string") props = { ...props, sessionKey: await keyOf(props.sessionKey) };
        if (Array.isArray(props.sessionKeys)) props = { ...props, sessionKeys: await Promise.all(props.sessionKeys.slice(0, 50).map(keyOf)) };
        const shown = await stage().show({ ...(id ? { id } : {}), view, props, mode });
        return { shown: true, id: shown?.id ?? id ?? null, view };
      } },
    { name: "dismiss", area: "core", risk: "act", returnsUntrusted: false,
      description: "Takes a card off the right side of Live Mode. The card of a confirmation that still waits for the user stays: cancel_action drops the action and its card.",
      parameters: obj({ id: { ...ID, description: "The card's id, as show answered it" } }, ["id"]),
      async run({ id }) {
        const r = await stage().dismiss({ id });
        if (r?.kept) return { dismissed: false, id, note: "That card asks the user for a confirmation that still waits: it stays until they answer. cancel_action drops the action." };
        return { dismissed: r === undefined ? true : Boolean(r?.dismissed ?? r?.ok ?? r), id };
      } },
    // The two tools of the progressive exposure (index.js, "which tools the backend model is given"). open_tools
    // changes what the toolbox's exposure holds; the engine sends the session its new tool list before the result
    // goes back, and answers with exposure.result() again if the service refused the list.
    { name: OPEN_TOOL, area: "core", risk: "read", returnsUntrusted: false, maxResultBytes: 22 * 1024,
      description: `Makes the tools of one capability area available and answers with their names. Your tool list holds only the most used tools; everything else AgentDeck can do is behind an area (the instructions say what each area is for): ${AREAS.filter(a => a !== "core").join(", ")}. Whenever the user asks for something you have no tool for, call this with the closest area BEFORE answering - never say that something is not possible or not supported until you have opened the area it would be in and looked. Then carry on with the request in the same turn. Opening an area that is already open is harmless.`,
      parameters: obj({ area: { type: "string", minLength: 1, maxLength: 40, description: "The area's name" } }, ["area"]),
      run({ area }) {
        const x = deps.toolbox.exposure;
        const opened = x.open(area);
        return x.result(opened.area, opened.closed);
      } },
    { name: DISPATCH_TOOL, area: "core", risk: "act", returnsUntrusted: false,
      description: `Calls a tool by its name with its arguments, for a tool that open_tools named and that is not in your tool list. The tool's own rules apply: its arguments are checked against its schema, and a dangerous one answers needs_confirmation exactly as if called directly. Prefer calling a tool directly whenever it is in your tool list.`,
      parameters: obj({
        name: { type: "string", minLength: 1, maxLength: 64, description: "The tool's name, as open_tools gave it" },
        args: { type: "object", description: "The tool's arguments, as its parameters say" }
      }, ["name"]),
      // Never reached: the toolbox turns a call of this tool into the call of the tool it names (index.js call()).
      run() { throw new Error("use_tool takes { name, args }."); } },
    // Only in a conversation with a phone that can wait without a session (engine.js rest, watch.js).
    ...(deps.audioOnly && deps.standBy ? [{ name: "stand_by", area: "core", risk: "act", returnsUntrusted: false, when: deps.canRest,
      description: "Lets the conversation rest, at no cost, until a session answers or needs the user; the phone then wakes up and they are told. Call it when the user says to wait, to be quiet for now, or to wake them when something is done - never by yourself. wake_for: mine (the sessions given work by voice in this conversation; what it is at first) or all (any session).",
      parameters: obj({ wake_for: { type: "string", enum: ["mine", "all"], description: "Omit unless the user says for which" } }),
      run({ wake_for }) {
        const working = deps.standBy(wake_for);
        return { resting: true, sessions_working: working, note: `Return one short sentence and nothing more: ${working || wake_for === "all" ? "you will wake them with the answer" : "nothing works for them now, so nothing will wake them; a tap brings you back"}. The conversation rests after it.` };
      } }] : [])
  ];
};
module.exports.VIEWS = VIEWS;
