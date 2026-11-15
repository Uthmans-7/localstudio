// Control for the sandbox proof kit: an ordinary, unrestricted browser
// window (Electron with default settings) that simply opens the files it is
// given. It shows what the canaries do when nothing contains them.
"use strict";

const { app, BrowserWindow } = require("electron");
const { pathToFileURL } = require("node:url");

const files = process.argv.slice(process.argv.indexOf(__filename) + 1).filter((arg) => !arg.startsWith("-"));
const show = process.env.SANDBOX_PROOF_SHOW === "1";

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 900, height: 650, show });
  for (const file of files) {
    await win.loadURL(pathToFileURL(file).href).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, show ? 4000 : 1500));
  }
  app.quit();
});
