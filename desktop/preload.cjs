"use strict";

const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
  const invoke = (action, value) => ipcRenderer.invoke("workbench:desktop-action", action, value);
  contextBridge.exposeInMainWorld("workbenchDesktop", {
    getState: () => invoke("state"),
    check: () => invoke("check"),
    install: (version) => invoke("install", version),
    later: () => invoke("later"),
    openHistory: () => invoke("history"),
    setAutoCheck: (enabled) => invoke("auto", enabled),
    setCloseBehavior: (behavior) => invoke("close-behavior", behavior),
    subscribe(callback) {
      const name = "workbench:desktop-state";
      const listener = (_event, state) => callback(state);
      ipcRenderer.on(name, listener);
      return () => { ipcRenderer.removeListener(name, listener); };
    },
  });
}
