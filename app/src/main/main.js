// LocalStudio main process: window, menus, IPC, and lifecycle of the
// loopback servers and the sandboxed office engine.
"use strict";

const { app, BrowserWindow, Menu, dialog, ipcMain, session, shell, webFrameMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { Converter } = require("./convert.js");
const { Engine } = require("./engine.js");
const { Inspector } = require("./inspector.js");
const { FAMILIES, SUPPORTED } = require("./inspect.js");
const { LocalServer } = require("./server.js");

const TEST_MODE = process.env.LOCALSTUDIO_TEST === "1";
const MAX_RECENTS = 15;

if (process.env.LOCALSTUDIO_USER_DATA) app.setPath("userData", process.env.LOCALSTUDIO_USER_DATA);
app.setName("LocalStudio");

const resourcesDir = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, "../..");
const paths = {
  engine: path.join(resourcesDir, "engine"),
  pdfjs: path.join(resourcesDir, "vendor", "pdfjs"),
  renderer: path.resolve(__dirname, "../renderer"),
  initScript: path.resolve(__dirname, "../sandbox/init.js"),
};

let win = null;
let server = null;
let engine = null;
let inspector = null;
let converter = null;
let engineState = { state: "starting", message: "" };
let engineReady = null;
let quitting = false;

// ----------------------------------------------------------- helpers ----

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function setEngineState(state, message = "") {
  engineState = { state, message, version: engine?.version || "" };
  send("engine-state", engineState);
}

function recentsFile() {
  return path.join(app.getPath("userData"), "recent.json");
}

function loadRecents() {
  try {
    const list = JSON.parse(fs.readFileSync(recentsFile(), "utf8"));
    return Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function addRecent(filePath) {
  const list = [filePath, ...loadRecents().filter((p) => p !== filePath)].slice(0, MAX_RECENTS);
  try {
    fs.writeFileSync(recentsFile(), JSON.stringify(list, null, 2));
  } catch (err) {
    console.error("[main] could not store recent files:", err.message);
  }
  if (!TEST_MODE) app.addRecentDocument(filePath);
}

function recentsForUi() {
  return loadRecents().map((p) => ({ path: p, name: path.basename(p), dir: path.dirname(p), exists: fs.existsSync(p) }));
}

function documentPathsFromArgv(argv) {
  return argv
    .slice(1)
    .filter((arg) => !arg.startsWith("-") && SUPPORTED.includes(path.extname(arg).slice(1).toLowerCase()))
    .map((arg) => path.resolve(arg))
    .filter((p) => fs.existsSync(p));
}

// ------------------------------------------------------------ engine ----

function startEngine() {
  setEngineState("starting");
  engineReady = (async () => {
    engine.onExit = (code, signal, tail) => {
      if (quitting) return;
      console.error(`[main] engine exited unexpectedly (code=${code}, signal=${signal})\n${tail}`);
      setEngineState("crashed", "The office engine stopped unexpectedly. Restarting…");
      setTimeout(() => {
        if (!quitting) startEngine().catch(() => {});
      }, 1000);
    };
    await engine.start(server.origin);
    server.engineOrigin = engine.origin;
    server.wopiBaseInside = engine.wopiBaseInside;
    setEngineState("ready");
  })();
  engineReady.catch((err) => {
    console.error("[main] engine failed:", err.message);
    setEngineState("failed", err.message);
  });
  return engineReady;
}

// --------------------------------------------------------------- IPC ----

const LEGACY_BINARY = ["doc", "dot", "xls", "xlt", "ppt", "pps", "pot"];

async function openPath(filePath, options = {}) {
  filePath = path.resolve(String(filePath));
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (!SUPPORTED.includes(ext)) {
    return { ok: false, path: filePath, error: `.${ext || "?"} files are not supported.` };
  }
  const info = await inspector.file(filePath);
  if (!info.ok) return { ok: false, path: filePath, name: path.basename(filePath), error: info.error };

  if (info.kind === "office") {
    try {
      await engineReady;
    } catch (err) {
      return { ok: false, path: filePath, error: err.message };
    }
  }
  const entry = server.register(filePath, info);
  entry.importOptions = Boolean(options.importOptions); // show the CSV import dialog instead of using defaults
  addRecent(filePath);
  const builtIn = ["text", "image", "pdf"].includes(info.kind);
  return {
    ok: true,
    id: entry.id,
    kind: info.kind,
    ext: info.ext,
    path: filePath,
    name: path.basename(filePath),
    warnings: info.warnings,
    canVerify: Boolean(info.fingerprint) || info.kind === "text" || (info.kind === "office" && LEGACY_BINARY.includes(info.ext)),
    meta: info.meta || null,
    // Built-in viewers get the bytes from the shell, not from a URL of their own.
    fileUrl: builtIn ? server.fileUrl(entry) : null,
    url:
      info.kind === "pdf"
        ? server.pdfUrl()
        : builtIn
          ? server.viewerUrl(entry)
          : server.editorUrl(entry, engine.editorPath),
  };
}

function filtersFor(entry, mode) {
  const ext = path.extname(entry.name).slice(1).toLowerCase();
  if (mode === "export") return [{ name: "PDF", extensions: ["pdf"] }];
  const groups = [
    [["docx", "docm", "dotx", "dotm", "doc", "dot", "odt", "ott", "rtf", "txt", "fodt"], ["docx", "odt", "doc", "rtf", "txt"]],
    [["xlsx", "xlsm", "xltx", "xltm", "xlsb", "xls", "xlt", "ods", "ots", "csv", "tsv", "fods"], ["xlsx", "ods", "xls", "csv"]],
    [["pptx", "pptm", "potx", "potm", "ppsx", "ppsm", "ppt", "pps", "pot", "odp", "otp", "fodp"], ["pptx", "odp", "ppt"]],
  ];
  const targets = groups.find(([members]) => members.includes(ext))?.[1] || [ext];
  const ordered = [ext, ...targets.filter((t) => t !== ext)].filter((t) => t !== "xlsb");
  return ordered.map((t) => ({ name: `${t.toUpperCase()} (*.${t})`, extensions: [t] }));
}

async function chooseTarget(id, mode, forcedPath) {
  const entry = server.files.get(id);
  if (!entry) return { ok: false, error: "The document is no longer open." };
  let target = forcedPath;
  if (!target) {
    const stem = path.basename(entry.path, path.extname(entry.path));
    const filters = filtersFor(entry, mode);
    const result = await dialog.showSaveDialog(win, {
      title: mode === "export" ? "Export as PDF" : "Save As",
      defaultPath: path.join(path.dirname(entry.path), `${stem}.${filters[0].extensions[0]}`),
      filters,
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    target = result.filePath;
    if (!path.extname(target)) target += `.${filters[0].extensions[0]}`;
  }
  entry.pending = { path: target, mode };
  return { ok: true, fileName: path.basename(target) };
}

/** "Save As" for the built-in editors: ask where, then write a copy atomically. */
async function saveFileAs(id, bytes, forcedPath) {
  const entry = server.files.get(id);
  if (!entry) return { ok: false, error: "The document is no longer open." };
  let target = forcedPath;
  if (!target) {
    const ext = path.extname(entry.path).slice(1) || "txt";
    const result = await dialog.showSaveDialog(win, {
      title: "Save As",
      defaultPath: entry.path,
      filters: [
        { name: `${ext.toUpperCase()} (*.${ext})`, extensions: [ext] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    target = result.filePath;
    if (!path.extname(target)) target += `.${ext}`;
  }
  if (path.resolve(target) === entry.path) return server.saveBytes(id, Buffer.from(bytes), true);
  return server.saveCopy(id, Buffer.from(bytes), path.resolve(target));
}

// Test mode only: native dialogs cannot be driven, so confirmations are
// answered from a queue and recorded.
const testDialogs = { answers: [], log: [] };

function registerIpc() {
  const fromShell = (event) => event.senderFrame === win.webContents.mainFrame;
  const handle = (channel, fn) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromShell(event)) throw new Error("forbidden");
      return fn(...args);
    });

  handle("get-state", () => ({
    engine: engineState,
    engineOrigin: engine.origin,
    recents: recentsForUi(),
    appVersion: app.getVersion(),
    initialPaths: documentPathsFromArgv(process.argv),
    testMode: TEST_MODE,
  }));
  handle("open-dialog", async () => {
    const result = await dialog.showOpenDialog(win, {
      title: "Open",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Documents", extensions: SUPPORTED },
        { name: "Word processing", extensions: [...FAMILIES.word, "doc", "dot", "odt", "ott", "rtf"] },
        { name: "Spreadsheets", extensions: [...FAMILIES.sheet, "xlsb", "xls", "xlt", "ods", "ots", "csv", "tsv"] },
        { name: "Presentations", extensions: [...FAMILIES.slides, "ppt", "pps", "odp", "otp"] },
        { name: "PDF", extensions: ["pdf"] },
        { name: "Text, code and Markdown", extensions: FAMILIES.code },
        { name: "Images", extensions: FAMILIES.image },
      ],
    });
    return result.canceled ? [] : result.filePaths;
  });
  handle("open-path", (filePath, options) => openPath(filePath, { importOptions: Boolean(options?.importOptions) }));
  handle("convert-cancel", () => converter.cancel());
  handle("close-file", (id) => server.unregister(String(id)));
  handle("choose-target", (id, mode, forcedPath) =>
    chooseTarget(String(id), mode === "export" ? "export" : "saveas", TEST_MODE ? forcedPath : undefined)
  );
  handle("get-recents", () => recentsForUi());
  handle("clear-recents", () => {
    fs.rmSync(recentsFile(), { force: true });
    if (!TEST_MODE) app.clearRecentDocuments();
    return [];
  });
  handle("show-in-folder", (filePath) => {
    const known = [...server.files.values()].some((f) => f.path === filePath || f.backupPath === filePath);
    if (known) shell.showItemInFolder(filePath);
  });
  // ---- Convert screen
  handle("convert-add", async () => {
    const result = await dialog.showOpenDialog(win, { title: "Add files to convert", properties: ["openFile", "multiSelections"] });
    return result.canceled ? [] : result.filePaths;
  });
  handle("convert-plan", (filePath) => converter.plan(filePath));
  handle("convert-release", (ids) => converter.release(Array.isArray(ids) ? ids : []));
  handle("convert-engine", (request) => converter.engineConvert(request || {}));
  handle("convert-write", (request) => converter.write(request || {}));
  handle("convert-choose-dir", async (forcedPath) => {
    let dir = TEST_MODE ? forcedPath : undefined;
    if (!dir) {
      const result = await dialog.showOpenDialog(win, { title: "Choose output folder", properties: ["openDirectory", "createDirectory"] });
      if (result.canceled || !result.filePaths[0]) return null;
      dir = result.filePaths[0];
    }
    converter.approve(dir);
    return path.resolve(dir);
  });
  handle("convert-reveal", (filePath) => {
    if (converter.approvedDirs.has(path.dirname(path.resolve(String(filePath))))) shell.showItemInFolder(path.resolve(String(filePath)));
  });
  handle("save-file", (id, bytes, force) => server.saveBytes(String(id), Buffer.from(bytes), Boolean(force)));
  handle("save-file-as", (id, bytes, forcedPath) => saveFileAs(String(id), bytes, TEST_MODE ? forcedPath : undefined));
  handle("test-control", (command) => {
    if (!TEST_MODE) throw new Error("forbidden");
    if (Array.isArray(command?.answers)) testDialogs.answers.push(...command.answers.map(Number));
    return testDialogs.log.splice(0);
  });
  handle("confirm", async (options) => {
    if (TEST_MODE) {
      testDialogs.log.push({ message: String(options.message || ""), detail: String(options.detail || "") });
      return testDialogs.answers.length ? testDialogs.answers.shift() : 0;
    }
    const result = await dialog.showMessageBox(win, {
      type: "question",
      message: String(options.message || ""),
      detail: String(options.detail || ""),
      buttons: (options.buttons || ["OK", "Cancel"]).map(String),
      defaultId: 0,
      cancelId: Number(options.cancelId ?? 1),
      noLink: true,
    });
    return result.response;
  });
  handle("quit-now", () => {
    quitting = true;
    app.quit();
  });
}

// ------------------------------------------------------------ window ----

function hardenSession() {
  const allowed = () => new Set([server.origin, engine.origin].filter(Boolean));
  const isLocal = (url) => {
    try {
      const u = new URL(url);
      if (["devtools:", "blob:", "data:", "about:", "chrome-extension:"].includes(u.protocol)) return true;
      const origin = `${u.protocol === "ws:" ? "http:" : u.protocol}//${u.host}`;
      return allowed().has(origin);
    } catch {
      return false;
    }
  };
  // Nothing in the app may talk to anything but the two loopback origins.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isLocal(details.url) });
  });
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const clipboard = ["clipboard-read", "clipboard-sanitized-write"].includes(permission);
    callback(clipboard && isLocal(details.requestingUrl || wc.getURL()));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, origin) => {
    return ["clipboard-read", "clipboard-sanitized-write"].includes(permission) && allowed().has(origin);
  });
  session.defaultSession.on("will-download", (event, item) => {
    const dir = process.env.LOCALSTUDIO_TEST_DOWNLOADS;
    if (TEST_MODE && dir) item.setSavePath(path.join(dir, item.getFilename()));
    item.once("done", (e, state) => {
      if (state === "completed") send("toast", { text: `Saved ${path.basename(item.getSavePath())}` });
    });
  });
  app.on("web-contents-created", (event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (e, url) => {
      if (!isLocal(url)) e.preventDefault();
    });
    contents.on("will-frame-navigate", (e) => {
      if (!isLocal(e.url)) e.preventDefault();
    });
    contents.on("will-attach-webview", (e) => e.preventDefault());
  });
}

function buildMenu() {
  const cmd = (name) => () => send("menu-command", name);
  const template = [
    {
      label: "&File",
      submenu: [
        { label: "Open…", accelerator: "CmdOrCtrl+O", click: cmd("open") },
        { type: "separator" },
        { label: "Save", accelerator: "CmdOrCtrl+S", click: cmd("save") },
        { label: "Save As…", accelerator: "CmdOrCtrl+Shift+S", click: cmd("save-as") },
        { label: "Export as PDF…", accelerator: "CmdOrCtrl+Shift+E", click: cmd("export-pdf") },
        { type: "separator" },
        { label: "Close Tab", accelerator: "CmdOrCtrl+W", click: cmd("close-tab") },
        { label: "Quit", accelerator: "CmdOrCtrl+Q", click: () => win?.close() },
      ],
    },
    {
      label: "&View",
      submenu: [
        { label: "Next Tab", accelerator: "Ctrl+Tab", click: cmd("next-tab") },
        { label: "Previous Tab", accelerator: "Ctrl+Shift+Tab", click: cmd("prev-tab") },
        { label: "Home", accelerator: "Alt+Home", click: cmd("home") },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    {
      label: "&Help",
      submenu: [
        { label: "Licenses and Notices", click: cmd("licenses") },
        { label: "Open Backups Folder", click: () => shell.openPath(server.backupsDir) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// The editor reports a failed document load only inside its own frame. This
// watchdog, injected by the main process, forwards that state to the shell so
// the tab can show it and the app never waits forever on a broken file.
const EDITOR_WATCHDOG = `(() => {
  if (window.__localstudioWatch) return;
  window.__localstudioWatch = true;
  const started = Date.now();
  const timer = setInterval(() => {
    const map = window.app && window.app.map;
    if (map && map._fatal) {
      clearInterval(timer);
      window.parent.postMessage(JSON.stringify({ MessageId: "LS_Fatal", Values: {} }), "*");
    } else if (Date.now() - started > 6 * 3600 * 1000) {
      clearInterval(timer);
    }
  }, 400);
})()`;

// CSV and TSV: the editor asks for import options in a dialog whose defaults
// are already the safe ones (detected character set, separator and quoting;
// formulas NOT evaluated). Unless the user asked for the options, confirm
// it for them, making sure "Evaluate formulas" is off first.
const CSV_DEFAULT_IMPORT = `(() => {
  if (window.__localstudioCsv) return;
  window.__localstudioCsv = true;
  const started = Date.now();
  const timer = setInterval(() => {
    const dialog = [...document.querySelectorAll(".jsdialog-window")].find((d) => /Text Import|Separator Options/i.test(d.textContent));
    if (dialog) {
      for (const label of dialog.querySelectorAll("label")) {
        if (/^Evaluate formulas$/i.test(label.textContent.trim())) {
          const box = label.control || (label.htmlFor && document.getElementById(label.htmlFor));
          if (box && box.checked) box.click();
        }
      }
      const ok = dialog.querySelector("#ok-button");
      if (ok) {
        ok.click();
        clearInterval(timer);
      }
    } else if (Date.now() - started > 120000) {
      clearInterval(timer);
    }
  }, 120);
})()`;

function watchEditorFrames(contents) {
  contents.on("did-frame-finish-load", (event, isMainFrame, processId, routingId) => {
    if (isMainFrame) return;
    const frame = webFrameMain.fromId(processId, routingId);
    if (!frame || !engine || !frame.url.startsWith(`${engine.origin}/browser/`)) return;
    if (frame.parent !== contents.mainFrame) return;
    frame.executeJavaScript(EDITOR_WATCHDOG).catch(() => {});
    const id = /wopi%2Ffiles%2F([0-9a-f]{24})/.exec(frame.url)?.[1];
    const entry = id && server.files.get(id);
    if (entry && /\.(csv|tsv)$/i.test(entry.name) && !entry.importOptions) {
      frame.executeJavaScript(CSV_DEFAULT_IMPORT).catch(() => {});
    }
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    show: !TEST_MODE || process.env.LOCALSTUDIO_SHOW === "1",
    backgroundColor: "#f4f5f7",
    title: "LocalStudio",
    icon: path.resolve(__dirname, "../renderer/icon.png"),
    webPreferences: {
      preload: path.resolve(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  win.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    send("menu-command", "quit");
  });
  win.on("closed", () => {
    win = null;
  });
  watchEditorFrames(win.webContents);
  win.loadURL(`${server.origin}/app/index.html`);
}

// --------------------------------------------------------- lifecycle ----

if (!app.requestSingleInstanceLock() && !TEST_MODE) {
  app.quit();
} else {
  app.on("second-instance", (event, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const files = documentPathsFromArgv(argv);
    if (files.length) send("open-paths", files);
  });

  app.whenReady().then(async () => {
    const userData = app.getPath("userData");
    const runDir = path.join(userData, "engine");
    fs.mkdirSync(runDir, { recursive: true });
    inspector = new Inspector();
    engine = new Engine({
      engineDir: paths.engine,
      runDir,
      nodeBinary: process.execPath,
      initScript: app.isPackaged ? path.join(process.resourcesPath, "sandbox-init.js") : paths.initScript,
      log: (line) => console.error(`[engine] ${line}`),
    });
    server = new LocalServer({
      wopiSocket: engine.wopiSocket,
      appRoot: paths.renderer,
      pdfjsRoot: paths.pdfjs,
      backupsDir: path.join(userData, "backups"),
      inspect: (buf, ext) => inspector.buffer(buf, ext),
      // Used to compare legacy binary files before and after a save.
      convert: async (buf, name, target) => {
        await engineReady;
        return engine.convert(buf, name, target);
      },
      emit: send,
    });
    // Stable loopback ports keep the web origins stable between launches, so
    // the editor and pdf.js remember their preferences.
    const portsFile = path.join(userData, "ports.json");
    let ports = {};
    try {
      ports = JSON.parse(fs.readFileSync(portsFile, "utf8"));
    } catch {
      /* first run */
    }
    converter = new Converter({
      server,
      inspector,
      engine: async () => {
        await engineReady;
        return engine;
      },
    });
    await server.start(Number(ports.ui) || 0);
    await engine.listen(Number(ports.engine) || 0);
    fs.writeFileSync(portsFile, JSON.stringify({ ui: server.port, engine: engine.port }));
    server.engineOrigin = engine.origin;
    server.wopiBaseInside = engine.wopiBaseInside;
    hardenSession();
    registerIpc();
    buildMenu();
    startEngine().catch(() => {});
    createWindow();
  });

  app.on("window-all-closed", () => {
    quitting = true;
    app.quit();
  });

  app.on("before-quit", () => {
    quitting = true;
  });

  app.on("will-quit", (event) => {
    if (!engine?.child && !inspector) return;
    event.preventDefault();
    const eng = engine;
    const insp = inspector;
    engine = null;
    inspector = null;
    Promise.allSettled([eng?.stop(), insp?.close()]).finally(() => {
      server?.stop();
      app.exit(0);
    });
  });
}
