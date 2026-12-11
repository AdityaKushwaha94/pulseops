import { contextBridge, ipcRenderer } from "electron";

const api: PulseOpsMini = {
  onData: (callback) => {
    if (typeof callback !== "function") return;
    ipcRenderer.on("pulseops:mini-data", (_event, payload) => callback(payload));
  },
  open: () => ipcRenderer.send("pulseops:mini-open"),
  quit: () => ipcRenderer.send("pulseops:mini-quit")
};

contextBridge.exposeInMainWorld("pulseOpsMini", Object.freeze(api));
