// The descriptions of Live Mode's tools for a conversation with a phone (tools/index.js, audioOnly), where the user
// sees nothing and speaks into a microphone that is not this computer's. The areas write them for the window; here is
// what differs, a phrase at a time: [what the area wrote, what a phone's session gets]. The window's stay as they are,
// to the byte (prompt caching). A phrase that is not there any more is a programmer's mistake and stops the start.
const ON_COMPUTER = "on the computer, where the user is not now";

const BY_EAR = {
  start_session: [["in a terminal of AgentDeck the user can see", "in a terminal of AgentDeck on the computer"]],
  read_session: [["Tell the user a short summary; the whole text is on the right.", "Tell the user a short summary, and offer the details: what you do not say, they do not know."]],
  wait_for_session: [["Waits until a session has answered (or needs the user, or ended) and returns its answer. Only when the user wants to wait now: answers are announced by themselves. Default 2 minutes.",
    "Gives a session at most four seconds to answer (or to need the user, or to end) and returns its answer; one that needs longer is returned as working. Only when the answer is about to come: the user is told every answer by itself, as soon as it is there."]],
  show_session: [["Brings a running session's terminal in front of the user, in AgentDeck's window when it runs there.",
    `Brings a running session's terminal to the front ${ON_COMPUTER}. It tells the user nothing: read_session does.`]],
  show_project: [["Shows the project in AgentDeck's window:", `Shows the project in AgentDeck's window ${ON_COMPUTER}:`]],
  show_terminal: [["Shows a terminal in AgentDeck's window and gives it the focus:", `Shows a terminal in AgentDeck's window ${ON_COMPUTER}, and gives it the focus:`]],
  show_window: [["Brings AgentDeck's window in front of the user.", `Brings AgentDeck's window to the front ${ON_COMPUTER}.`]],
  git_diff: [["when the user asks to hear or see the changes themselves", "when the user asks to hear the changes themselves"]],
  git_clone_to_computer: [["in a terminal the user sees", "in a terminal"]],
  clone_project_to_computer: [["in a terminal there that shows here", "in a terminal there"]],
  show_pairing_code: [["Shows this computer's pairing code on the screen, in Settings → Computers,", `Shows this computer's pairing code in Settings → Computers ${ON_COMPUTER},`]],
  new_pairing_code: [["and shows it on the screen in Settings → Computers", `and shows it in Settings → Computers ${ON_COMPUTER}`]],
  invite_phone: [["where the one-time QR code for the phone is made and shown", `where the one-time QR code for the phone is made - ${ON_COMPUTER}, so somebody has to be there to go on`]],
  open_port: [["Use it for \"open the dev server\", \"show me port 3000 of Studio\".", "The browser opens there, not on the user's phone."]],
  start_meeting_recording: [["It records the room. Live Mode stays on, so tell the user that this conversation - their words to you and your voice - will be in the recording and its transcript.",
    "It records the room the computer is in, not this phone conversation: the user is not in it unless they are there."]],
  set_microphone: [["Chooses the microphone for dictation, voice commands and Live Mode,", "Chooses the computer's microphone, for dictation, voice commands and Live Mode there (the phone's own is not touched),"]],
  open_voice_history: [["where the user can play, copy and redo records", `${ON_COMPUTER}, where records are played, copied and redone`]],
  read_aloud: [["In Live Mode you are the voice: the app's own reader stays silent (it would talk over you into the open microphone), so this gives the text back and you say it - as it is when the user asked to hear it whole, else shortly. Outside Live Mode the app's reader reads it.",
    "The user is on a phone and does not hear the computer, so nothing is played there: this gives the text back and you say it - as it is when the user asked to hear it whole, else shortly."]],
  open_settings: [["Opens the Settings window,", `Opens the Settings window ${ON_COMPUTER},`]],
  open_meeting_settings: [["Opens the Settings window", `Opens the Settings window ${ON_COMPUTER},`]],
  describe_screen: [["Use it before acting on \"this\", \"here\" or \"what I am looking at\".", "The user is not at it now: use it when they ask what is open there."]],
  search_palette: [["and reports the first results as the user sees them", "and reports the first results"], ["To search without showing anything use search_sessions.", "To search for the user use search_sessions."]],
  show_git_panel: [["To hear what changed use git_status / git_diff; this is for the user to look.", "To tell the user what changed use git_status / git_diff."]]
};

function swap(name, text, pairs) {
  for (const [from, to] of pairs) {
    if (!text.includes(from)) throw new Error(`Live Mode tool ${name}: by-ear.js changes words that are not in its description any more`);
    text = text.replace(from, () => to);
  }
  return text;
}
// A tool as an area wrote it -> the same with its description for a phone.
function byEar(tool) {
  if (!Object.hasOwn(BY_EAR, tool?.name)) return tool;
  return { ...tool, description: swap(tool.name, tool.description, BY_EAR[tool.name]) };
}

module.exports = { byEar, BY_EAR };
