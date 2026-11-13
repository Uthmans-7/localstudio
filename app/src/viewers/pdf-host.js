// Host script for pdf.js inside a sandboxed frame.
//
// pdf.js's stock viewer page is served unmodified except that this script
// is loaded first. It adapts the viewer to a frame that has an opaque
// origin (no storage, no same-origin worker, no parent access, no
// downloads) and connects it to the shell through the same small message
// protocol the other built-in viewers use:
//
//   shell -> frame   init {bytes, name}      the document to show
//                    get-content {requestId} "give me the bytes to save"
//                    saved                   "your bytes are on disk"
//   frame -> shell   ready, loaded {info}, dirty {dirty}, failed {message}
//                    content {requestId, bytes, problems}
//                    request {action}        "the user pressed Save here"
//
// The frame never learns a file path and can never write anything itself:
// it can only hand bytes to the shell, which decides whether and where to
// save them. A future PDF editor (page reorder/rotate/delete, text and
// image edits, form filling, signing) would be another script behind this
// same protocol: bytes in, bytes out.
import { connect, post } from "./common.js";

// Storage does not exist for an opaque origin; pdf.js only needs it for
// preferences and view history, so an in-memory stand-in is enough.
function memoryStorage() {
  const items = new Map();
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
  };
}
for (const name of ["localStorage", "sessionStorage"]) {
  try {
    Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
  } catch {
    /* pdf.js will run without stored preferences */
  }
}

const assets = new URL("../", location.href); // .../pdfjs/
const HIDDEN_CONTROLS = ["printButton", "secondaryPrint", "secondaryOpenFile", "openFile", "viewBookmark"];
let app = null;
let dirty = false;

// pdf.js announces itself before it starts; this is the moment to set options.
document.addEventListener("webviewerloaded", () => {
  const options = window.PDFViewerApplicationOptions;
  options.set("defaultUrl", ""); // never load a document by URL
  options.set("disablePreferences", true);
  options.set("disableHistory", true);
  options.set("enableScripting", false); // JavaScript inside PDFs is never run
  options.set("isEvalSupported", false);
  options.set("externalLinkTarget", 0);
  options.set("enableSignatureEditor", false); // would need persistent storage
  options.set("cMapUrl", new URL("web/cmaps/", assets).href);
  options.set("standardFontDataUrl", new URL("web/standard_fonts/", assets).href);
  options.set("wasmUrl", new URL("web/wasm/", assets).href);
  options.set("iccUrl", new URL("web/iccs/", assets).href);
  start().catch((err) => post({ type: "failed", message: `The PDF viewer could not start (${err.message}).` }));
});

function setDirty(next) {
  if (dirty === next) return;
  dirty = next;
  post({ type: "dirty", dirty });
}

async function start() {
  app = window.PDFViewerApplication;
  // No web worker: one cannot be started from another origin's URL by an
  // opaque origin, so pdf.js parses on this frame's own thread ("fake
  // worker"). The frame is a separate process, so the app stays responsive.
  await app.initializedPromise;

  for (const id of HIDDEN_CONTROLS) document.getElementById(id)?.setAttribute("hidden", "");
  // The viewer's own Save/Download buttons ask the shell to save.
  const requestSave = async () => post({ type: "request", action: "save" });
  app.downloadOrSave = requestSave;
  app.download = requestSave;
  app.save = requestSave;

  app.eventBus.on("documentloaded", () => {
    app.pdfLinkService.externalLinkEnabled = false; // links are shown, never followed
    post({ type: "loaded", info: { pages: app.pagesCount } });
  });
  app.eventBus.on("documenterror", (event) => {
    post({ type: "failed", message: `This PDF could not be displayed (${event.message || "invalid or damaged file"}).` });
  });
  // pdf.js sets this flag whenever annotations or form values change.
  setInterval(() => setDirty(Boolean(app._annotationStorageModified)), 300);

  connect({
    async init(message) {
      document.title = message.name;
      // A frame in its own process is told its size a moment after it
      // starts; laying pages out before then would give them zero width.
      for (let i = 0; i < 200 && !(window.innerWidth > 0 && window.innerHeight > 0); i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      try {
        await app.open({ data: new Uint8Array(message.bytes) });
        app._docFilename = message.name;
      } catch (err) {
        post({ type: "failed", message: `This PDF could not be displayed (${err?.message || "invalid or damaged file"}).` });
      }
    },
    async "get-content"(message) {
      try {
        app.pdfViewer._layerProperties?.annotationEditorUIManager?.commitOrRemove?.();
        const data = await app.pdfDocument.saveDocument();
        const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        post({ type: "content", requestId: message.requestId, bytes, problems: [], note: null }, [bytes]);
      } catch (err) {
        post({ type: "content", requestId: message.requestId, error: `The PDF could not be prepared for saving (${err.message}).` });
      }
    },
    saved() {
      app.pdfDocument?.annotationStorage.resetModified();
      setDirty(false);
    },
    command(message) {
      if (message.name === "focus") document.getElementById("viewerContainer")?.focus();
    },
  });
}

// Used by the end-to-end tests; harmless otherwise (this frame is sandboxed).
window.lsViewer = {
  state: () => ({
    pages: app?.pagesCount ?? 0,
    dirty,
    scripting: Boolean(app?.pdfScriptingManager?.ready),
    annotations: app?.pdfDocument?.annotationStorage.size ?? 0,
  }),
  setEditorMode: (mode) => app.eventBus.dispatch("switchannotationeditormode", { source: window, mode }),
};
