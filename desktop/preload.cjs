const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pulseOpsDesktop", Object.freeze({
  getConnection: () => ipcRenderer.invoke("pulseops:get-connection"),
  connect: (url) => ipcRenderer.invoke("pulseops:connect", url)
}));
