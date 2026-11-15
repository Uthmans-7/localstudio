// Conversion worker: the conversions that need no office engine.
//
// It runs in the same kind of sandboxed frame as the viewers (opaque
// origin, no network beyond pdf.js's own library files, no storage, no
// access to the shell). The shell sends input bytes with a job; this page
// sends result bytes back. It never sees a path and writes nothing.
import { PDFDocument } from "@cantoo/pdf-lib";
import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import { connect, post } from "./common.js";
import { decode } from "./encoding.js";

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };
const MAX_PIXELS = 120_000_000;
const MAX_PAGES = 5000;
const SLIDE_WIDTH = 1920; // pixels, for slides -> PNG

class Failure extends Error {}

// ------------------------------------------------------------- images ----

async function decodeImage(bytes, format) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: MIME[format] }));
  } catch {
    throw new Failure("The image is damaged or uses a variant that cannot be read.");
  }
  if (bitmap.width * bitmap.height > MAX_PIXELS) throw new Failure("The image is too large to convert safely.");
  return bitmap;
}

async function encodeImage(bitmap, to) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d");
  if (to === "jpg") {
    // JPEG has no transparency: transparent areas become white.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({ type: MIME[to], quality: to === "png" ? undefined : 0.92 });
  if (blob.type !== MIME[to]) throw new Failure(`This system cannot write ${to.toUpperCase()} images.`);
  return blob.arrayBuffer();
}

async function convertImage({ bytes, format, to }) {
  return [{ bytes: await encodeImage(await decodeImage(bytes, format), to) }];
}

async function imagesToPdf({ images }) {
  const pdf = await PDFDocument.create();
  for (const { bytes, format } of images) {
    const bitmap = await decodeImage(bytes, format); // validates, and gives the size
    const embedded =
      format === "jpg" || format === "jpeg"
        ? await pdf.embedJpg(bytes).catch(async () => pdf.embedPng(await encodeImage(bitmap, "png")))
        : await pdf.embedPng(format === "png" ? bytes : await encodeImage(bitmap, "png")).catch(async () =>
            pdf.embedPng(await encodeImage(bitmap, "png"))
          );
    // One image pixel = 1/96 inch; a PDF point = 1/72 inch.
    const width = bitmap.width * 0.75;
    const height = bitmap.height * 0.75;
    pdf.addPage([width, height]).drawImage(embedded, { x: 0, y: 0, width, height });
  }
  return [{ bytes: (await pdf.save()).buffer }];
}

// ---------------------------------------------------------------- PDF ----

async function loadPdf(bytes) {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    if (pdf.getPageCount() > MAX_PAGES) throw new Failure(`PDFs with more than ${MAX_PAGES} pages are not processed.`);
    return pdf;
  } catch (err) {
    if (err instanceof Failure) throw err;
    if (/encrypt/i.test(err.message)) throw new Failure("The PDF is password-protected and cannot be processed.");
    throw new Failure("The PDF is damaged and cannot be processed.");
  }
}

async function buildPdf(parts) {
  const out = await PDFDocument.create();
  for (const { source, indices } of parts) {
    for (const page of await out.copyPages(source, indices)) out.addPage(page);
  }
  return (await out.save()).buffer;
}

async function mergePdfs({ files }) {
  const parts = [];
  for (const bytes of files) {
    const source = await loadPdf(bytes);
    parts.push({ source, indices: source.getPageIndices() });
  }
  return [{ bytes: await buildPdf(parts) }];
}

async function splitPdf({ bytes }) {
  const source = await loadPdf(bytes);
  const outputs = [];
  const digits = String(source.getPageCount()).length;
  for (const index of source.getPageIndices()) {
    outputs.push({ bytes: await buildPdf([{ source, indices: [index] }]), suffix: `-page-${String(index + 1).padStart(digits, "0")}` });
  }
  return outputs;
}

/** `order` is a list of 1-based page numbers; pages may repeat or be left out. */
async function pickPages({ bytes, order }) {
  const source = await loadPdf(bytes);
  const count = source.getPageCount();
  if (!Array.isArray(order) || !order.length) throw new Failure("No pages were chosen.");
  if (order.length > MAX_PAGES) throw new Failure("Too many pages were chosen.");
  for (const page of order) {
    if (!Number.isInteger(page) || page < 1 || page > count) throw new Failure(`Page ${page} does not exist (the PDF has ${count} pages).`);
  }
  return [{ bytes: await buildPdf([{ source, indices: order.map((page) => page - 1) }]) }];
}

/** Render every page to PNG with pdf.js (used for slides -> images). */
async function renderPdf({ bytes }) {
  const library = new URL("../pdfjs/", location.href);
  const pdfjs = await import(new URL("build/pdf.mjs", library).href);
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("build/pdf.worker.mjs", library).href; // loaded in-page: no worker here
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: new URL("web/cmaps/", library).href,
    standardFontDataUrl: new URL("web/standard_fonts/", library).href,
    wasmUrl: new URL("web/wasm/", library).href,
    iccUrl: new URL("web/iccs/", library).href,
    isEvalSupported: false,
    enableXfa: false,
    useWorkerFetch: false,
  });
  const pdf = await task.promise.catch(() => {
    throw new Failure("The PDF produced for the slides could not be read.");
  });
  try {
    if (pdf.numPages > MAX_PAGES) throw new Failure("Too many pages.");
    const outputs = [];
    const digits = Math.max(2, String(pdf.numPages).length);
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: SLIDE_WIDTH / base.width });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      // "print" intent renders in one go; "display" waits for animation
      // frames, which a hidden frame never receives.
      await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport, intent: "print" }).promise;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      outputs.push({ bytes: await blob.arrayBuffer(), suffix: `-slide-${String(number).padStart(digits, "0")}` });
      page.cleanup();
      post({ type: "progress", done: number, total: pdf.numPages });
    }
    return outputs;
  } finally {
    await task.destroy();
  }
}

// ----------------------------------------------------------- Markdown ----

const PAGE_STYLE =
  "body{max-width:46em;margin:2em auto;padding:0 1em;font:16px/1.6 system-ui,sans-serif;color:#1c2330}" +
  "h1,h2{border-bottom:1px solid #d3d7df;padding-bottom:.25em}code{font-family:monospace;background:#eef0f4;padding:.1em .3em;border-radius:4px}" +
  "pre{background:#eef0f4;padding:12px 14px;border-radius:6px;overflow:auto}pre code{background:none;padding:0}" +
  "blockquote{margin:1em 0;padding:0 1em;border-left:4px solid #d3d7df;color:#667085}" +
  "table{border-collapse:collapse}th,td{border:1px solid #d3d7df;padding:5px 12px}th{background:#eef0f4}img{max-width:100%}";

const escapeHtml = (text) => text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);

/** Markdown -> a standalone HTML document. Raw HTML in the source stays text; no script can result. */
function markdownToHtml({ bytes, meta, title }) {
  const source = decode(new Uint8Array(bytes), meta);
  const rendered = new MarkdownIt({ html: false, linkify: true, typographer: false }).render(source);
  const body = DOMPurify.sanitize(rendered, {
    ALLOWED_TAGS: [
      "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "code", "em", "strong", "s", "del",
      "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "a", "img", "sup", "sub",
    ],
    ALLOWED_ATTR: ["href", "title", "src", "alt", "start", "class"],
    ALLOW_DATA_ATTR: false,
  });
  const html =
    `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>${escapeHtml(title)}</title>\n` +
    `<style>${PAGE_STYLE}</style>\n</head>\n<body>\n${body}</body>\n</html>\n`;
  return [{ bytes: new TextEncoder().encode(html).buffer }];
}

// ---------------------------------------------------------------- jobs ----

const OPERATIONS = {
  image: convertImage,
  "images-pdf": imagesToPdf,
  "pdf-merge": mergePdfs,
  "pdf-split": splitPdf,
  "pdf-pages": pickPages,
  "pdf-render": renderPdf,
  "markdown-html": markdownToHtml,
};

connect({
  async job(message) {
    const { requestId, op, args } = message;
    try {
      const run = OPERATIONS[op];
      if (!run) throw new Failure("Unknown conversion.");
      const outputs = await run(args || {});
      post({ type: "result", requestId, ok: true, outputs }, outputs.map((o) => o.bytes));
    } catch (err) {
      const error = err instanceof Failure ? err.message : "The file could not be converted (it may be damaged).";
      post({ type: "result", requestId, ok: false, error });
    }
  },
});
