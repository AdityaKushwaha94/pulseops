import { contextBridge, ipcRenderer } from "electron";

const api: PulseOpsDesktop = {
  getConnection: () => ipcRenderer.invoke("pulseops:get-connection"),
  connect: (url) => ipcRenderer.invoke("pulseops:connect", url),
  startLocal: () => ipcRenderer.invoke("pulseops:start-local"),
  getLocalState: () => ipcRenderer.invoke("pulseops:local-state"),
  setThresholds: (value) => ipcRenderer.invoke("pulseops:set-thresholds", value),
  op: (name, args) => ipcRenderer.invoke("pulseops:op", name, args),
  showConnect: () => ipcRenderer.invoke("pulseops:show-connect"),
  onSample: (callback) => {
    if (typeof callback !== "function") return;
    ipcRenderer.on("pulseops:sample", (_event, payload) => callback(payload));
  }
};

contextBridge.exposeInMainWorld("pulseOpsDesktop", Object.freeze(api));
