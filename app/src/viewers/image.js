// Image viewer: zoom, fit, rotate, pan, and page navigation for TIFF.
//
// PNG, JPEG, GIF, WebP and SVG are shown with an <img> element fed from an
// in-memory blob. In an <img>, SVG is rendered as a picture only: the
// browser does not run its scripts or event handlers and does not load
// anything it refers to. TIFF, which browsers cannot show, is decoded to
// pixels by UTIF.js and painted on a canvas, one page at a time.
import UTIF from "utif";
import { connect, el, post } from "./common.js";

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
const LABEL = { png: "PNG", jpg: "JPEG", gif: "GIF", webp: "WebP", svg: "SVG", tif: "TIFF" };
const ZOOM_STEP = 1.25;
const MIN_SCALE = 0.02;
const MAX_SCALE = 32;
const MAX_SIDE = 16_384; // largest on-screen side, in CSS pixels
const SVG_FALLBACK_SIZE = 512; // for SVG files that declare no size

const state = {
  format: "",
  width: 0,
  height: 0,
  scale: 1,
  fit: true,
  rotation: 0,
  page: 0,
  pages: 1,
  node: null, // the <img> or <canvas> on screen
  tiff: null, // { bytes, ifds }
  maxPixels: 0,
};
const ui = {};

// ------------------------------------------------------------- layout ----

const rotated = () => (state.rotation % 180 === 0 ? [state.width, state.height] : [state.height, state.width]);

function fitScale() {
  const [w, h] = rotated();
  if (!w || !h) return 1;
  return Math.min((ui.stage.clientWidth - 24) / w, (ui.stage.clientHeight - 24) / h, 1);
}

function clampScale(scale) {
  const limit = MAX_SIDE / Math.max(state.width, state.height, 1);
  return Math.max(MIN_SCALE, Math.min(scale, MAX_SCALE, Math.max(limit, MIN_SCALE)));
}

function layout() {
  if (!state.node) return;
  if (state.fit) state.scale = clampScale(fitScale());
  const [w, h] = rotated();
  const shownW = w * state.scale;
  const shownH = h * state.scale;
  ui.sizer.style.width = `${Math.max(shownW, ui.stage.clientWidth)}px`;
  ui.sizer.style.height = `${Math.max(shownH, ui.stage.clientHeight)}px`;
  state.node.style.width = `${state.width * state.scale}px`;
  state.node.style.height = `${state.height * state.scale}px`;
  state.node.style.transform = `translate(-50%, -50%) rotate(${state.rotation}deg)`;
  // Crisp pixels when magnified, smooth when reduced.
  state.node.style.imageRendering = state.scale >= 3 && state.format !== "svg" ? "pixelated" : "auto";
  ui.stage.classList.toggle("pannable", shownW > ui.stage.clientWidth || shownH > ui.stage.clientHeight);
  renderReadout();
}

function renderReadout() {
  ui.zoom.textContent = `${Math.round(state.scale * 100)}%`;
  ui.fit.setAttribute("aria-pressed", String(state.fit));
  ui.pager.hidden = state.pages < 2;
  ui.page.textContent = `Page ${state.page + 1} of ${state.pages}`;
  ui.prev.disabled = state.page === 0;
  ui.next.disabled = state.page >= state.pages - 1;
  ui.status.textContent = [
    LABEL[state.format] || state.format.toUpperCase(),
    state.format === "svg" && !state.declaredSize ? "scalable (no fixed size)" : `${state.width.toLocaleString()} × ${state.height.toLocaleString()} px`,
    state.pages > 1 ? `${state.pages} pages` : null,
    state.rotation ? `rotated ${state.rotation}°` : null,
  ]
    .filter(Boolean)
    .join("  ·  ");
}

/** Zoom while keeping the middle of the view in the middle. */
function setScale(scale) {
  const stage = ui.stage;
  const cx = (stage.scrollLeft + stage.clientWidth / 2) / stage.scrollWidth;
  const cy = (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight;
  state.fit = false;
  state.scale = clampScale(scale);
  layout();
  stage.scrollLeft = cx * stage.scrollWidth - stage.clientWidth / 2;
  stage.scrollTop = cy * stage.scrollHeight - stage.clientHeight / 2;
}

const actions = {
  zoomIn: () => setScale(state.scale * ZOOM_STEP),
  zoomOut: () => setScale(state.scale / ZOOM_STEP),
  actual: () => setScale(1),
  fit: () => {
    state.fit = true;
    layout();
  },
  rotate: (delta) => {
    state.rotation = (((state.rotation + delta) % 360) + 360) % 360;
    layout();
  },
  setPage: (index) => {
    if (state.tiff && index >= 0 && index < state.pages && index !== state.page) showTiffPage(index);
  },
  panBy: (dx, dy) => ui.stage.scrollBy(dx, dy),
};

// ------------------------------------------------------------ loading ----

function mount(node, width, height) {
  state.node?.remove();
  state.node = node;
  state.width = width;
  state.height = height;
  node.id = "image";
  node.draggable = false;
  ui.sizer.append(node);
  layout();
}

function showBrowserImage(bytes, format) {
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  const url = URL.createObjectURL(new Blob([bytes], { type: MIME[format] }));
  img.addEventListener("error", () => {
    URL.revokeObjectURL(url);
    post({ type: "failed", message: "The image is damaged or uses a variant that cannot be displayed." });
  });
  img.addEventListener("load", () => {
    state.declaredSize = img.naturalWidth > 0 && img.naturalHeight > 0;
    const width = img.naturalWidth || SVG_FALLBACK_SIZE;
    const height = img.naturalHeight || SVG_FALLBACK_SIZE;
    if (width * height > state.maxPixels && format !== "svg") {
      post({ type: "failed", message: "The image is too large to display safely." });
      return;
    }
    mount(img, width, height);
    post({ type: "loaded", info: { format, width, height, pages: 1 } });
  });
  img.src = url;
}

function openTiff(bytes) {
  const ifds = UTIF.decode(bytes).filter((ifd) => ifd.t256 && ifd.t257); // pages that have a size
  if (!ifds.length) throw new Error("The TIFF file contains no images.");
  state.tiff = { bytes, ifds };
  state.pages = ifds.length;
  showTiffPage(0);
  post({ type: "loaded", info: { format: "tif", width: state.width, height: state.height, pages: state.pages } });
}

function showTiffPage(index) {
  const { bytes, ifds } = state.tiff;
  const ifd = ifds[index];
  const width = Number(ifd.t256[0]);
  const height = Number(ifd.t257[0]);
  if (!(width > 0 && height > 0)) throw new Error(`Page ${index + 1} of the TIFF file is damaged.`);
  if (width * height > state.maxPixels) {
    throw new Error(`Page ${index + 1} is too large to display safely (${width} × ${height} pixels).`);
  }
  UTIF.decodeImage(bytes, ifd, ifds);
  const rgba = UTIF.toRGBA8(ifd);
  ifd.data = null; // decoded pixels are not kept once painted
  if (!rgba || rgba.length !== width * height * 4) throw new Error(`Page ${index + 1} of the TIFF file could not be decoded.`);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), width, height), 0, 0);
  state.page = index;
  mount(canvas, width, height);
}

function guarded(run) {
  try {
    run();
  } catch (err) {
    const message = err instanceof Error && /TIFF|Page \d/.test(err.message) ? err.message : "The image is damaged and could not be decoded.";
    if (state.node && state.tiff) {
      // A later page failed: keep showing the current one and say so.
      ui.status.textContent = message;
    } else {
      post({ type: "failed", message });
    }
  }
}

const handlers = {
  init(message) {
    state.format = message.meta.format;
    state.maxPixels = message.meta.maxPixels;
    document.title = message.name;
    if (state.format === "tif") guarded(() => openTiff(message.bytes));
    else showBrowserImage(message.bytes, state.format);
  },
  command(message) {
    if (message.name === "focus") ui.stage.focus();
  },
};

// --------------------------------------------------------------- page ----

function tool(label, title, onclick, extra = {}) {
  return el("button", { class: "tool", type: "button", title, "aria-label": title, text: label, onclick, ...extra });
}

function buildPage() {
  ui.zoom = el("span", { class: "readout", title: "Zoom" });
  ui.fit = tool("Fit", "Fit to window (0)", actions.fit, { "aria-pressed": "true" });
  ui.prev = tool("‹", "Previous page (Page Up)", () => actions.setPage(state.page - 1));
  ui.next = tool("›", "Next page (Page Down)", () => actions.setPage(state.page + 1));
  ui.page = el("span", { class: "readout" });
  ui.pager = el("div", { class: "tools", hidden: true }, [ui.prev, ui.page, ui.next]);
  const tools = el("div", { class: "tools" }, [
    tool("−", "Zoom out (-)", actions.zoomOut),
    ui.zoom,
    tool("+", "Zoom in (+)", actions.zoomIn),
    ui.fit,
    tool("100%", "Actual size (1)", actions.actual),
    tool("⟲", "Rotate left (Shift+R)", () => actions.rotate(-90)),
    tool("⟳", "Rotate right (R)", () => actions.rotate(90)),
  ]);
  ui.sizer = el("div", { id: "sizer" });
  ui.stage = el("div", { id: "stage", tabindex: "0", "aria-label": "Image" }, [ui.sizer]);
  ui.status = el("div", { id: "status", role: "status" });
  document.body.append(el("div", { id: "toolbar" }, [tools, ui.pager]), ui.stage, ui.status);

  new ResizeObserver(layout).observe(ui.stage);

  // Drag to pan.
  let drag = null;
  ui.stage.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    drag = { x: event.clientX, y: event.clientY, left: ui.stage.scrollLeft, top: ui.stage.scrollTop };
    ui.stage.setPointerCapture(event.pointerId);
    ui.stage.classList.add("dragging");
  });
  ui.stage.addEventListener("pointermove", (event) => {
    if (!drag) return;
    ui.stage.scrollLeft = drag.left - (event.clientX - drag.x);
    ui.stage.scrollTop = drag.top - (event.clientY - drag.y);
  });
  const endDrag = () => {
    drag = null;
    ui.stage.classList.remove("dragging");
  };
  ui.stage.addEventListener("pointerup", endDrag);
  ui.stage.addEventListener("pointercancel", endDrag);

  ui.stage.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) return; // plain wheel scrolls
      event.preventDefault();
      setScale(state.scale * (event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP));
    },
    { passive: false }
  );

  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const keys = {
      "+": actions.zoomIn,
      "=": actions.zoomIn,
      "-": actions.zoomOut,
      0: actions.fit,
      1: actions.actual,
      r: () => actions.rotate(90),
      R: () => actions.rotate(-90),
      PageDown: () => actions.setPage(state.page + 1),
      PageUp: () => actions.setPage(state.page - 1),
    };
    const run = keys[event.key];
    if (run) {
      event.preventDefault();
      guarded(run);
    }
  });
}

// Used by the end-to-end tests; harmless otherwise (this frame is sandboxed).
window.lsViewer = {
  ...actions,
  setPage: (index) => guarded(() => actions.setPage(index)),
  state: () => {
    const box = state.node?.getBoundingClientRect();
    return {
      format: state.format,
      width: state.width,
      height: state.height,
      scale: state.scale,
      fit: state.fit,
      rotation: state.rotation,
      page: state.page,
      pages: state.pages,
      element: state.node?.nodeName || null,
      shown: box ? { width: Math.round(box.width), height: Math.round(box.height) } : null,
      viewport: { width: ui.stage.clientWidth, height: ui.stage.clientHeight },
      scroll: { left: Math.round(ui.stage.scrollLeft), top: Math.round(ui.stage.scrollTop) },
      status: ui.status.textContent,
    };
  },
  /** RGBA of one pixel of the current TIFF page. */
  pixel: (x, y) => (state.node?.nodeName === "CANVAS" ? [...state.node.getContext("2d").getImageData(x, y, 1, 1).data] : null),
};

buildPage();
connect(handlers);
