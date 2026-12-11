// The app's own `Files` plugin (docs/FILES.md 5.1; android/.../FilesPlugin.java, ios/App/App/FilesPlugin.swift): a file
// of the phone's that receives a download's bytes - in Downloads (Android) or through the system's "Save to Files /
// Share" sheet (iOS), or a temporary one for the system's viewer (a PDF) - so that 50 MB never sit in the page's
// memory. In the repository like Forward, SecureStore and Phone - no dependency. Apart from files.js, which is written
// against the plugin's contract and nothing of Capacitor, so that it runs in Node against a fake
// (scripts/test-mobile-files.js).
//
// nativeFiles() -> the plugin as files.js takes it, or null where there is none: a browser (npm run dev), or an app
// whose native part is older than the page. With null nothing is downloaded and no PDF opened ("update the app"); text
// and pictures are still looked at, and uploading works.
// What files.js takes: the plugin's five calls and `noKeep` - "" while a file can be kept on this phone, else the code
// of why not ("needsAndroid10": an Android older than 10, where Downloads takes a permission the app does not ask
// for). The plugin is asked once (canKeep() -> { keep, reason }), the first time it is wanted - main.js wants it as
// the app starts, so the answer is there long before a file is. A native part without canKeep keeps files as before.
import { Capacitor, registerPlugin } from "@capacitor/core";

const Files = registerPlugin("Files");
// What the system shows of the app's files is put away - the viewer, and the "Save to Files" sheet of a file being
// kept, which then answers `cancelled` (iOS: they are views above the page, which the app's lock cannot cover -
// main.js). A native part without the call, or with nothing to close, is as good.
export const closePreviews = () => {
  if (!Capacitor.isNativePlatform?.() || Capacitor.getPlatform?.() !== "ios" || !Capacitor.isPluginAvailable?.("Files")) return;
  Promise.resolve().then(() => Files.closePreviews()).catch(() => {});
};
// openGate(wait): before the system's viewer is asked for, wait() is awaited (main.js: the app is in front and not
// locked) - a file whose bytes came while the app was away or locked is not shown over the lock. files.js asks
// through `ready`, and looks at its Stop again afterwards: what was given up meanwhile is not shown at all.
// `sheet`: keeping a file shows a sheet of the system's too (an iPhone), so finish waits the same way.
let gate = null;
export const openGate = wait => { gate = wait; };
const native = {
  begin: args => Files.begin(args),
  write: args => Files.write(args),
  finish: args => Files.finish(args),
  ready: async () => { if (gate) await gate(); },
  get sheet() { return Capacitor.getPlatform?.() === "ios"; },
  open: args => Files.open(args),
  cancel: args => Files.cancel(args),
  noKeep: ""
};
let asked = false;
function ask() {
  if (asked) return;
  asked = true;
  Promise.resolve().then(() => Files.canKeep()).then(r => {
    if (r?.keep === false) native.noKeep = typeof r.reason === "string" && r.reason ? r.reason : "needsAndroid10";
  }).catch(() => {});
}
export function nativeFiles() {
  if (!Capacitor.isNativePlatform?.() || !Capacitor.isPluginAvailable?.("Files")) return null;
  ask();
  return native;
}
