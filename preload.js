const { contextBridge, ipcRenderer } = require("electron");

// Runs in the shell page and in every clock iframe (card.html?p=<provider id>).
// Each card only hears about, and only refreshes, its own provider.
const provider = new URLSearchParams(location.search).get("p");
contextBridge.exposeInMainWorld("clock", {
  provider,
  ready: () => ipcRenderer.send("card-ready", provider),
  onUsage: (cb) => ipcRenderer.on("usage", (_e, id, u) => { if (id === provider) cb(u); }),
  onLayout: (cb) => ipcRenderer.on("layout", (_e, l) => cb(l)),
  refresh: () => ipcRenderer.send("refresh", provider),
  menu: () => ipcRenderer.send("menu"),
  quit: () => ipcRenderer.send("quit"),
  dragStart: () => ipcRenderer.send("drag-start"),
  dragMove: (dx, dy) => ipcRenderer.send("drag-move", dx, dy),
});
