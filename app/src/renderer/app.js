// LocalStudio shell UI: tabs, home screen, and the conversation with each
// document frame (the office editor via postMessage, pdf.js via its API).
"use strict";

const ls = window.localstudio;
const $ = (id) => document.getElementById(id);
const SAVE_TIMEOUT_MS = 180_000;

const state = {
  engine: { state: "starting", message: "" },
  engineOrigin: "",
  tabs: [],
  activeId: null, // null = home
  testMode: false,
};

// ------------------------------------------------------------- utils ----

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children) node.append(child);
  return node;
}

function toast(text, ms = 4000) {
  const node = el("div", { class: "toast", text });
  $("toasts").append(node);
  setTimeout(() => node.remove(), ms);
}

function kindOf(name) {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (["docx", "docm", "dotx", "dotm", "doc", "dot", "odt", "ott", "rtf", "fodt"].includes(ext)) return ["word", "W"];
  if (["xlsx", "xlsm", "xltx", "xltm", "xlsb", "xls", "xlt", "ods", "ots", "csv", "tsv", "fods"].includes(ext)) return ["sheet", "X"];
  if (["pptx", "pptm", "potx", "potm", "ppsx", "ppsm", "ppt", "pps", "pot", "odp", "otp", "fodp"].includes(ext)) return ["slides", "P"];
  if (ext === "pdf") return ["pdf", "P"];
  if (["md", "markdown"].includes(ext)) return ["text", "M"];
  if (["html", "htm"].includes(ext)) return ["text", "H"];
  if (["txt", "log", "json", "yaml", "yml", "xml", "toml", "ini"].includes(ext)) return ["text", "T"];
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "tif", "tiff"].includes(ext)) return ["image", "I"];
  return ["other", "?"];
}

/** Tabs whose content the user can change and must be asked about before closing. */
const editable = (tab) => tab.kind === "office" || tab.kind === "pdf" || (tab.kind === "text" && !tab.meta?.readOnly);

const activeTab = () => state.tabs.find((t) => t.id === state.activeId) || null;
const tabById = (id) => state.tabs.find((t) => t.id === id) || null;

// ----------------------------------------------------------- banners ----

function addBanner(tab, kind, message, extra = {}) {
  tab.banners.push({ kind, message, ...extra });
  renderBanners();
}

function renderBanners() {
  const host = $("banners");
  host.replaceChildren();
  const tab = activeTab();
  if (!tab) return;
  tab.banners.forEach((banner, index) => {
    const msg = el("div", { class: "msg", text: banner.message });
    if (banner.items?.length) {
      msg.append(el("ul", {}, banner.items.map((item) => el("li", { text: item }))));
    }
    const row = el("div", { class: `banner ${banner.kind}` }, [msg]);
    if (banner.reveal) {
      row.append(el("button", { class: "link", text: "Show backup", onclick: () => ls.showInFolder(banner.reveal) }));
    }
    row.append(
      el("button", {
        class: "link",
        text: "Dismiss",
        onclick: () => {
          tab.banners.splice(index, 1);
          renderBanners();
        },
      })
    );
    host.append(row);
  });
}

// -------------------------------------------------------------- tabs ----

function renderChrome() {
  $("home-tab").classList.toggle("active", state.activeId === null);
  $("home").classList.toggle("active", state.activeId === null);
  $("convert-tab").classList.toggle("active", state.activeId === "convert");
  $("convert").classList.toggle("active", state.activeId === "convert");
  for (const tab of state.tabs) {
    const active = tab.id === state.activeId;
    tab.button.classList.toggle("active", active);
    tab.button.classList.toggle("is-dirty", tab.dirty);
    tab.button.setAttribute("aria-selected", String(active));
    tab.view.classList.toggle("active", active);
  }
  const tab = activeTab();
  const office = tab?.kind === "office" && tab.loaded && !tab.failed;
  const builtIn = ["text", "pdf"].includes(tab?.kind) && tab.loaded && !tab.failed;
  $("save-btn").disabled = !(office || (builtIn && !tab.meta?.readOnly));
  $("saveas-btn").disabled = !(office || builtIn);
  $("export-btn").disabled = !office;
  // CSV/TSV are imported with detected settings; this reopens with the engine's import dialog.
  $("import-btn").hidden = !(tab?.kind === "office" && /\.(csv|tsv)$/i.test(tab.name));
  document.title = tab ? `${tab.dirty ? "• " : ""}${tab.name} — LocalStudio` : "LocalStudio";
  renderBanners();
}

function activate(id) {
  state.activeId = id;
  renderChrome();
  const tab = activeTab();
  if (tab?.kind === "office" && tab.loaded) post(tab, "Grab_Focus");
  if (tab?.viewer && tab.loaded) viewerPost(tab, { type: "command", name: "focus" });
}

function cycle(step) {
  const order = [null, "convert", ...state.tabs.map((t) => t.id)];
  const index = order.indexOf(state.activeId);
  activate(order[(index + step + order.length) % order.length]);
}

function createTab(info, position = state.tabs.length) {
  const [kindClass, letter] = kindOf(info.name);
  const tab = {
    id: info.id,
    kind: info.kind,
    path: info.path,
    name: info.name,
    dirty: false,
    loaded: false,
    failed: false,
    banners: [],
    openedAt: performance.now(),
    loadMs: null,
    lastSave: null,
    saveWaiters: [],
  };
  const close = el("button", { class: "close", title: "Close tab (Ctrl+W)", "aria-label": `Close ${info.name}` });
  close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  close.addEventListener("click", (event) => {
    event.stopPropagation();
    closeTab(tab.id);
  });
  tab.button = el("div", { class: "tab", role: "tab", tabindex: "0", title: info.path, onclick: () => activate(tab.id) }, [
    el("span", { class: `kind ${kindClass}`, text: letter }),
    el("span", { class: "title", text: info.name }),
    el("span", { class: "dirty", title: "Unsaved changes" }),
    close,
  ]);
  tab.button.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") activate(tab.id);
  });
  tab.button.addEventListener("auxclick", (event) => {
    if (event.button === 1) closeTab(tab.id);
  });
  tab.viewer = ["text", "image", "pdf"].includes(info.kind);
  tab.ext = info.ext || "";
  tab.meta = info.meta || null;
  tab.fileUrl = info.fileUrl || null;
  tab.requests = new Map();
  // Built-in viewers render untrusted content, so their frame is sandboxed:
  // an opaque origin that cannot reach this page, its bridge, or storage.
  tab.frame = tab.viewer
    ? el("iframe", { src: info.url, title: info.name, sandbox: "allow-scripts" })
    : el("iframe", { src: info.url, title: info.name, allow: "clipboard-read; clipboard-write; fullscreen" });
  tab.view = el("section", { class: "view" }, [tab.frame]);

  state.tabs.splice(position, 0, tab);
  $("tabs").insertBefore(tab.button, $("tabs").children[position] || null);
  $("stage").append(tab.view);
  for (const warning of info.warnings || []) addBanner(tab, "warn", warning);
  return tab;
}

async function openPath(filePath, position, options) {
  const existing = state.tabs.find((t) => t.path === filePath);
  if (existing) {
    activate(existing.id);
    return { ok: true, id: existing.id, existing: true };
  }
  const info = await ls.openPath(filePath, options);
  if (!info.ok) {
    toast(`Could not open ${info.name || filePath}: ${info.error}`, 9000);
    return info;
  }
  const tab = createTab(info, position);
  activate(tab.id);
  refreshRecents();
  return info;
}

async function openDialog() {
  for (const filePath of await ls.openDialog()) await openPath(filePath);
}

function removeTab(tab) {
  const index = state.tabs.indexOf(tab);
  if (index < 0) return;
  state.tabs.splice(index, 1);
  tab.button.remove();
  tab.view.remove();
  for (const waiter of tab.saveWaiters.splice(0)) waiter({ ok: false, error: "closed" });
  ls.closeFile(tab.id);
  if (state.activeId === tab.id) {
    const next = state.tabs[index] || state.tabs[index - 1];
    activate(next ? next.id : null);
  } else {
    renderChrome();
  }
}

/** @param {"ask"|"save"|"discard"} mode */
async function closeTab(id, mode = "ask") {
  const tab = tabById(id);
  if (!tab) return true;
  if (editable(tab) && tab.dirty && mode !== "discard") {
    let choice = mode === "save" ? 0 : 1;
    if (mode === "ask") {
      activate(tab.id);
      choice = await ls.confirm({
        message: `Save changes to "${tab.name}"?`,
        detail: "Your changes will be lost if you don't save them.",
        buttons: ["Save", "Don't Save", "Cancel"],
        cancelId: 2,
      });
    }
    if (choice === 2) return false;
    if (choice === 0) {
      const result = await save(tab);
      if (!result.ok) {
        toast(`"${tab.name}" could not be saved; the tab was kept open.`, 8000);
        return false;
      }
    }
  }
  removeTab(tab);
  return true;
}

async function quit() {
  const dirty = state.tabs.filter((t) => editable(t) && t.dirty);
  if (dirty.length) {
    const choice = await ls.confirm({
      message: `You have unsaved changes in ${dirty.length} document${dirty.length > 1 ? "s" : ""}.`,
      detail: dirty.map((t) => t.name).join("\n"),
      buttons: ["Save All and Quit", "Quit Without Saving", "Cancel"],
      cancelId: 2,
    });
    if (choice === 2) return;
    if (choice === 0) {
      for (const tab of dirty) {
        const result = await save(tab);
        if (!result.ok) {
          activate(tab.id);
          toast(`"${tab.name}" could not be saved; quit cancelled.`, 8000);
          return;
        }
      }
    }
  }
  ls.quitNow();
}

// ------------------------------------------------------ office frame ----

function post(tab, MessageId, Values) {
  tab.frame.contentWindow?.postMessage(JSON.stringify({ MessageId, SendTime: Date.now(), Values }), state.engineOrigin);
}

window.addEventListener("message", (event) => {
  const tab = state.tabs.find((t) => t.frame.contentWindow === event.source);
  if (!tab) return;
  if (tab.viewer) {
    if (event.origin === "null") onViewerMessage(tab, event.data); // sandboxed frames have an opaque origin
    return;
  }
  if (event.origin !== state.engineOrigin) return;
  let msg;
  try {
    msg = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
  } catch {
    return;
  }
  const values = msg.Values || {};
  switch (msg.MessageId) {
    case "App_LoadingStatus":
      if (values.Status === "Frame_Ready") {
        post(tab, "Host_PostmessageReady");
      } else if (values.Status === "Document_Loaded") {
        tab.loaded = true;
        tab.loadMs = Math.round(performance.now() - tab.openedAt);
        renderChrome();
      } else if (values.Status === "Failed") {
        failTab(tab, "The engine could not open this document.");
      }
      break;
    case "Action_Load_Resp":
      if (values.success === false) failTab(tab, values.errorMsg || "The engine could not open this document.");
      break;
    case "Doc_ModifiedStatus":
      tab.dirty = Boolean(values.Modified);
      renderChrome();
      break;
    case "Action_Save_Resp":
      if (values.success === false) {
        const text = `Saving failed${values.errorMsg ? `: ${values.errorMsg}` : "."}`;
        addBanner(tab, "error", text);
        for (const waiter of tab.saveWaiters.splice(0)) waiter({ ok: false, error: text });
      } else if (values.result === "unmodified") {
        for (const waiter of tab.saveWaiters.splice(0)) waiter({ ok: true, unmodified: true });
      }
      break;
    case "LS_Fatal":
      // Sent by the watchdog the main process injects into the editor frame.
      if (tab.loaded) {
        addBanner(tab, "error", "The editor lost its connection to the engine. Reopen the document to continue; unsaved changes may be lost.");
        tab.loaded = false;
        renderChrome();
      } else {
        failTab(tab, "The engine could not open this document (it may be damaged or in an unsupported variant).");
      }
      break;
    case "UI_Close":
      closeTab(tab.id);
      break;
    default:
      break;
  }
});

function failTab(tab, message) {
  if (tab.failed) return;
  tab.failed = true;
  tab.error = message;
  addBanner(tab, "error", `${tab.name}: ${message} The file was not changed.`);
  renderChrome();
}

function save(tab) {
  if (tab.kind === "text" || tab.kind === "pdf") return saveFromViewer(tab);
  if (tab.kind === "image") return Promise.resolve({ ok: false, error: "Images are view-only." });
  if (!tab.loaded || tab.failed) return Promise.resolve({ ok: false, error: "not loaded" });
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), SAVE_TIMEOUT_MS);
    const finish = (result) => {
      clearTimeout(timer);
      tab.saveWaiters = tab.saveWaiters.filter((w) => w !== finish);
      resolve(result);
    };
    tab.saveWaiters.push(finish);
    post(tab, "Action_Save", { DontTerminateEdit: true, DontSaveIfUnmodified: false, Notify: true });
  });
}

async function saveAs(tab, mode, forcedPath) {
  if ((tab.kind === "text" || tab.kind === "pdf") && mode === "saveas") return saveFromViewer(tab, { as: true, forcedPath });
  if (tab.kind !== "office" || !tab.loaded || tab.failed) return { ok: false, error: "not available" };
  const target = await ls.chooseTarget(tab.id, mode, forcedPath);
  if (!target.ok) return target;
  post(tab, "Action_SaveAs", { Filename: target.fileName, Notify: true });
  return target;
}

ls.on("file-saved", (payload) => {
  const tab = tabById(payload.id);
  if (!tab) return;
  tab.lastSave = payload;
  tab.dirty = false;
  if (payload.error) {
    addBanner(tab, "error", payload.error, { reveal: payload.backupPath });
  } else if (payload.losses.length) {
    addBanner(
      tab,
      "warn",
      "Saved — but the saved file contains less of the following than when it was opened. " +
        "If you did not remove these yourself, the engine dropped them. The original is in the backups folder.",
      {
        items: payload.losses.map((l) => `${l.feature}: ${l.before} → ${l.after}`),
        reveal: payload.backupPath,
      }
    );
  } else {
    toast(payload.verified ? `Saved ${tab.name} — content check passed` : `Saved ${tab.name}`);
  }
  for (const waiter of tab.saveWaiters.splice(0)) waiter({ ok: true, ...payload });
  renderChrome();
});

ls.on("file-saved-as", async (payload) => {
  const tab = tabById(payload.id);
  const name = payload.path.slice(payload.path.lastIndexOf("/") + 1);
  if (tab) tab.lastSaveAs = payload;
  if (payload.mode === "export" || !tab) {
    toast(`Exported ${name}`);
    return;
  }
  // "Save As" in the same family: continue working on the new file.
  const position = state.tabs.indexOf(tab);
  removeTab(tab);
  await openPath(payload.path, position);
  toast(`Saved as ${name}`);
});

// ------------------------------------------------- built-in viewers ----

function viewerPost(tab, message, transfer = []) {
  // "*" because a sandboxed frame has no addressable origin; the frame was
  // created here and every incoming message is matched to it by identity.
  tab.frame.contentWindow?.postMessage(message, "*", transfer);
}

async function initViewer(tab) {
  try {
    const response = await fetch(tab.fileUrl, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    viewerPost(tab, { type: "init", name: tab.name, ext: tab.ext, meta: tab.meta, bytes }, [bytes]);
  } catch (err) {
    failTab(tab, `The file could not be read (${err.message}).`);
  }
}

function onViewerMessage(tab, message) {
  if (!message || typeof message.type !== "string") return;
  switch (message.type) {
    case "ready":
      tab.loaded = false;
      initViewer(tab);
      break;
    case "loaded":
      tab.loaded = true;
      tab.loadMs = Math.round(performance.now() - tab.openedAt);
      tab.info = message.info || {};
      tab.pages = tab.info.pages || null;
      renderChrome();
      break;
    case "dirty":
      tab.dirty = Boolean(message.dirty);
      renderChrome();
      break;
    case "failed":
      failTab(tab, String(message.message || "This file could not be displayed."));
      break;
    case "request":
      // The frame can only ask; what happens is decided here, as if the user
      // had used the app's own Save button.
      if (message.action === "save") save(tab);
      else if (message.action === "save-as") saveAs(tab, "saveas");
      break;
    case "content": {
      const resolve = tab.requests.get(message.requestId);
      tab.requests.delete(message.requestId);
      resolve?.(message);
      break;
    }
    default:
      break;
  }
}

function requestContent(tab, validate) {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      tab.requests.delete(requestId);
      reject(new Error("The editor did not respond."));
    }, 60_000);
    tab.requests.set(requestId, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    viewerPost(tab, { type: "get-content", requestId, validate });
  });
}

/** Save from a built-in editor (text, Markdown, PDF) through the app's one save path. */
async function saveFromViewer(tab, { as = false, forcedPath } = {}) {
  if (!tab.loaded || tab.failed) return { ok: false, error: "not loaded" };
  if (!as && tab.meta?.readOnly) return { ok: false, error: "read-only" };
  let content;
  try {
    content = await requestContent(tab, true);
  } catch (err) {
    addBanner(tab, "error", err.message);
    return { ok: false, error: err.message };
  }
  if (content.error) {
    addBanner(tab, "error", content.error);
    return { ok: false, error: content.error };
  }
  if (content.problems.length) {
    const choice = await ls.confirm({
      message: `"${tab.name}" has syntax errors.`,
      detail: `${content.problems.join("\n")}\n\nYou can save it anyway.`,
      buttons: ["Save Anyway", "Cancel"],
      cancelId: 1,
    });
    if (choice !== 0) return { ok: false, canceled: true, problems: content.problems };
  }
  if (content.note) addBanner(tab, "warn", content.note);
  const bytes = new Uint8Array(content.bytes);
  // Registered before anything is written: the "file-saved" event that
  // carries the verification result resolves it.
  const saved = new Promise((resolve) => tab.saveWaiters.push(resolve));

  if (as) {
    const result = await ls.saveFileAs(tab.id, bytes, forcedPath);
    if (!result.ok) {
      tab.saveWaiters.length = 0;
      if (!result.canceled) addBanner(tab, "error", result.error || "The file could not be saved.");
      return result;
    }
    if (result.path) {
      // Continue working in the new file.
      const position = state.tabs.indexOf(tab);
      removeTab(tab);
      await openPath(result.path, position);
      toast(`Saved as ${result.path.slice(result.path.lastIndexOf("/") + 1)}`);
      return { ...result, problems: content.problems };
    }
  }

  let result = as ? { ok: true } : await ls.saveFile(tab.id, bytes, false);
  if (result.conflict) {
    const choice = await ls.confirm({
      message: `"${tab.name}" was changed by another program after you opened it.`,
      detail: "Saving will replace those changes with yours. A backup of the file as it is now will be kept.",
      buttons: ["Overwrite", "Cancel"],
      cancelId: 1,
    });
    result = choice === 0 ? await ls.saveFile(tab.id, bytes, true) : { ok: false, canceled: true };
  }
  if (!result.ok) {
    tab.saveWaiters.length = 0;
    if (!result.canceled) addBanner(tab, "error", result.error || "The file could not be saved.");
    return result;
  }
  viewerPost(tab, { type: "saved" });
  return { ...(await saved), problems: content.problems };
}

// -------------------------------------------------------------- home ----

async function refreshRecents() {
  const recents = await ls.getRecents();
  const list = $("recents");
  list.replaceChildren();
  for (const item of recents) {
    const [kindClass, letter] = kindOf(item.name);
    const button = el(
      "button",
      {
        class: `recent${item.exists ? "" : " missing"}`,
        title: item.exists ? item.path : `${item.path} (not found)`,
        onclick: () => openPath(item.path),
      },
      [
        el("span", { class: `kind ${kindClass}`, text: letter }),
        el("span", { class: "names" }, [
          el("span", { class: "name", text: item.name }),
          el("span", { class: "dir", text: item.dir }),
        ]),
      ]
    );
    list.append(el("li", {}, [button]));
  }
  $("no-recents").hidden = recents.length > 0;
  $("clear-recents").hidden = recents.length === 0;
}

function renderEngine() {
  const node = $("engine-status");
  const { state: s, message, version } = state.engine;
  node.className = `status ${s}`;
  node.textContent =
    s === "ready"
      ? `Office engine ready (LibreOffice technology, Collabora Online ${version}). Running offline in a sandbox.`
      : s === "starting"
        ? "Starting the office engine… (PDFs can be opened right away)"
        : s === "crashed"
          ? message
          : `The office engine could not start. PDFs still work.\n${message}`;
}

ls.on("engine-state", (engine) => {
  const wasCrashed = state.engine.state === "crashed";
  state.engine = engine;
  renderEngine();
  if (engine.state === "crashed") {
    for (const tab of state.tabs.filter((t) => t.kind === "office")) {
      addBanner(tab, "error", "The office engine stopped. Unsaved changes in this tab may be lost; it will reload when the engine is back.");
    }
  } else if (engine.state === "ready" && wasCrashed) {
    for (const tab of state.tabs.filter((t) => t.kind === "office")) {
      tab.loaded = false;
      tab.dirty = false;
      tab.frame.src = tab.frame.src;
    }
    renderChrome();
  }
});

// ---------------------------------------------------------- commands ----

const commands = {
  open: openDialog,
  save: () => activeTab() && save(activeTab()),
  "save-as": () => activeTab() && saveAs(activeTab(), "saveas"),
  "export-pdf": () => activeTab() && saveAs(activeTab(), "export"),
  "close-tab": () => state.activeId && closeTab(state.activeId),
  "next-tab": () => cycle(1),
  "prev-tab": () => cycle(-1),
  home: () => activate(null),
  quit,
  licenses: showLicenses,
};

ls.on("menu-command", (name) => commands[name]?.());
ls.on("open-paths", async (paths) => {
  for (const filePath of paths) await openPath(filePath);
});
ls.on("toast", ({ text }) => toast(text));

function showLicenses() {
  const id = "licenses";
  if (!tabById(id)) {
    const tab = createTab({ id, kind: "page", path: "Licenses and notices", name: "Licenses", url: "licenses.html", warnings: [] });
    tab.loaded = true;
  }
  activate(id);
}

$("home-tab").addEventListener("click", () => activate(null));
$("open-btn").addEventListener("click", openDialog);
$("open-big").addEventListener("click", openDialog);
$("save-btn").addEventListener("click", commands.save);
$("saveas-btn").addEventListener("click", commands["save-as"]);
$("export-btn").addEventListener("click", commands["export-pdf"]);
$("import-btn").addEventListener("click", async () => {
  const tab = activeTab();
  if (!tab) return;
  const { path: filePath } = tab;
  const position = state.tabs.indexOf(tab);
  if (await closeTab(tab.id)) await openPath(filePath, position, { importOptions: true });
});
$("clear-recents").addEventListener("click", async () => {
  await ls.clearRecents();
  refreshRecents();
});

window.addEventListener("dragover", (event) => {
  event.preventDefault();
  $("dropzone").classList.add("over");
});
window.addEventListener("dragleave", () => $("dropzone").classList.remove("over"));
window.addEventListener("drop", async (event) => {
  event.preventDefault();
  $("dropzone").classList.remove("over");
  const paths = [...(event.dataTransfer?.files || [])].map((file) => ls.pathForFile(file)).filter(Boolean);
  // Files dropped on the Convert screen are queued for conversion, not opened.
  if (state.activeId === "convert") await window.lsConvert.addFiles(paths);
  else for (const filePath of paths) await openPath(filePath);
});

// ------------------------------------------------------------- start ----

(async () => {
  const initial = await ls.getState();
  state.engine = initial.engine;
  state.engineOrigin = initial.engineOrigin;
  state.testMode = initial.testMode;
  renderEngine();
  await refreshRecents();
  renderChrome();
  if (state.testMode) {
    // Automation surface used by the end-to-end tests.
    window.lsTest = {
      snapshot: () => ({
        engine: state.engine,
        activeId: state.activeId,
        tabs: state.tabs.map((t) => ({
          id: t.id, kind: t.kind, path: t.path, name: t.name, dirty: t.dirty, loaded: t.loaded,
          failed: t.failed, error: t.error || null, loadMs: t.loadMs, pages: t.pages || null,
          banners: t.banners.map((b) => ({ kind: b.kind, message: b.message, items: b.items || [] })),
          lastSave: t.lastSave, lastSaveAs: t.lastSaveAs || null,
          viewer: Boolean(t.viewer), info: t.info || null, meta: t.meta || null,
        })),
      }),
      openPath,
      activate,
      closeTab,
      save: (id) => save(tabById(id)),
      saveAs: (id, mode, forcedPath) => saveAs(tabById(id), mode, forcedPath),
      frameOf: (id) => tabById(id)?.frame,
      convert: window.lsConvert,
      answerDialogs: (answers) => ls.testControl({ answers }),
      dialogLog: () => ls.testControl({}),
      uno: (id, Command, Args) => post(tabById(id), "Send_UNO_Command", { Command, Args }),
      post: (id, messageId, values) => post(tabById(id), messageId, values),
    };
  }
  for (const filePath of initial.initialPaths) await openPath(filePath);
})();
