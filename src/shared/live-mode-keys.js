// Live Mode's keys in the manager window, as they are shown to the user: the list of shortcuts (keys-ui.js) and the
// Settings window's Live Mode tab (voice/windows.js) read them from here. The keys themselves are matched by their
// codes where they are handled (workspace-ui.js: KeyL; live-mode-view.js: KeyM), and the tooltips in i18n.js name
// them in their own words - a key that changes is changed there too.
// Loaded by the page as a classic script and by the main process as a module.
const LIVE_MODE_KEYS = Object.freeze({
  toggle: "Ctrl+Shift+L",   // starts the conversation, ends it from the whole view
  compact: "Ctrl+Shift+M",  // the small panel or the whole view
  mute: "M"                 // the microphone, while the whole view has the focus
});

if (typeof module === "object" && module.exports) {
  module.exports = { LIVE_MODE_KEYS };
}
