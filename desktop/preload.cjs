"use strict";

const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
  const invoke = (action, value) => ipcRenderer.invoke("workbench:desktop-action", action, value);
  contextBridge.exposeInMainWorld("workbenchDesktop", {
    getState: () => invoke("state"),
    check: () => invoke("check"),
    install: (version) => invoke("install", version),
    later: (version) => invoke("later", version),
    skip: (version) => invoke("skip", version),
    restore: (version) => invoke("restore", version),
    openRelease: (version) => invoke("release", version),
    openHistory: () => invoke("history"),
    setAutoCheck: (enabled) => invoke("auto", enabled),
    setCloseBehavior: (behavior) => invoke("close-behavior", behavior),
    setMinimizeBehavior: (behavior) => invoke("minimize-behavior", behavior),
    setLogin: (enabled) => invoke("login", enabled),
    openData: () => invoke("open-data"),
    openUninstall: () => invoke("uninstall"),
    openPrograms: () => invoke("programs"),
    subscribe(callback) {
      const name = "workbench:desktop-state";
      const listener = (_event, state) => callback(state);
      ipcRenderer.on(name, listener);
      return () => { ipcRenderer.removeListener(name, listener); };
    },
  });
}
