// Minimal, explicit bridge between the sandboxed shell UI and the main
// process. Only the top-level shell page gets this API; document frames
// (the editor and pdf.js) do not.
"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

const EVENTS = ["engine-state", "file-saved", "file-saved-as", "menu-command", "open-paths", "toast"];

contextBridge.exposeInMainWorld("localstudio", {
  getState: () => ipcRenderer.invoke("get-state"),
  openDialog: () => ipcRenderer.invoke("open-dialog"),
  openPath: (filePath, options) => ipcRenderer.invoke("open-path", filePath, options),
  closeFile: (id) => ipcRenderer.invoke("close-file", id),
  chooseTarget: (id, mode, forcedPath) => ipcRenderer.invoke("choose-target", id, mode, forcedPath),
  getRecents: () => ipcRenderer.invoke("get-recents"),
  clearRecents: () => ipcRenderer.invoke("clear-recents"),
  showInFolder: (filePath) => ipcRenderer.invoke("show-in-folder", filePath),
  convert: {
    add: () => ipcRenderer.invoke("convert-add"),
    plan: (filePath) => ipcRenderer.invoke("convert-plan", filePath),
    release: (ids) => ipcRenderer.invoke("convert-release", ids),
    engine: (request) => ipcRenderer.invoke("convert-engine", request),
    write: (request) => ipcRenderer.invoke("convert-write", request),
    chooseDir: (forcedPath) => ipcRenderer.invoke("convert-choose-dir", forcedPath),
    reveal: (filePath) => ipcRenderer.invoke("convert-reveal", filePath),
    cancel: () => ipcRenderer.invoke("convert-cancel"),
  },
  saveFile: (id, bytes, force) => ipcRenderer.invoke("save-file", id, bytes, force),
  saveFileAs: (id, bytes, forcedPath) => ipcRenderer.invoke("save-file-as", id, bytes, forcedPath),
  testControl: (command) => ipcRenderer.invoke("test-control", command),
  confirm: (options) => ipcRenderer.invoke("confirm", options),
  quitNow: () => ipcRenderer.invoke("quit-now"),
  pathForFile: (file) => webUtils.getPathForFile(file),
  on: (event, listener) => {
    if (!EVENTS.includes(event)) throw new Error(`unknown event: ${event}`);
    ipcRenderer.on(event, (_e, payload) => listener(payload));
  },
});
