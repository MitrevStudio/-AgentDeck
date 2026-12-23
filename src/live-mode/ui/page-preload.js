// Bridge of Live Mode's hidden audio page only: commands in; the SDP offer, the sound levels and the state out.
// Nothing else of the application is reachable from that page, and no key ever comes here.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("liveModePage", {
  onCommand: cb => ipcRenderer.on("livemode-page:command", (_e, msg) => cb(msg)),
  offer: msg => ipcRenderer.send("livemode-page:offer", msg),
  levels: msg => ipcRenderer.send("livemode-page:levels", msg),
  state: msg => ipcRenderer.send("livemode-page:state", msg),
  devices: msg => ipcRenderer.send("livemode-page:devices", msg)
});
