// Conversion backend (main process).
//
// The Convert screen never touches files itself. For each input it asks
// this module to (1) pre-flight the file exactly as "Open" does, (2) run an
// office conversion in the sandboxed engine, and/or (3) write a result into
// an output folder the user approved. Conversions that need no engine run
// in a sandboxed frame; their results come back here as bytes to be
// validated and written. Inputs are only ever read; outputs never replace
// an existing file.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { atomicWrite } = require("./server.js");

const WRITER = ["docx", "docm", "dotx", "dotm", "doc", "dot", "odt", "ott", "rtf", "txt", "html", "htm"];
const CALC = ["xlsx", "xlsm", "xltx", "xltm", "xlsb", "xls", "xlt", "ods", "ots", "csv", "tsv"];
const IMPRESS = ["pptx", "pptm", "potx", "potm", "ppsx", "ppsm", "ppt", "pps", "pot", "odp", "otp"];
const IMAGES = ["png", "jpg", "jpeg", "webp"];

const LABELS = {
  docx: "Word document (.docx)", doc: "Word 97-2003 (.doc)", odt: "OpenDocument text (.odt)", rtf: "Rich text (.rtf)",
  txt: "Plain text (.txt)", html: "Web page (.html)", pdf: "PDF (.pdf)", xlsx: "Excel workbook (.xlsx)",
  xls: "Excel 97-2003 (.xls)", ods: "OpenDocument spreadsheet (.ods)", csv: "CSV (.csv)",
  pptx: "PowerPoint (.pptx)", ppt: "PowerPoint 97-2003 (.ppt)", odp: "OpenDocument presentation (.odp)",
  png: "PNG image (.png)", jpg: "JPEG image (.jpg)", webp: "WebP image (.webp)",
};
// Every extension a conversion may produce; nothing else can be written.
const OUTPUT_EXTENSIONS = new Set(Object.keys(LABELS));

/** What a file can be converted to. `route` says who does the work. */
function targetsFor(ext) {
  const engine = (list) => list.filter((t) => t !== ext).map((t) => ({ id: t, ext: t, label: LABELS[t], route: "engine" }));
  if (WRITER.includes(ext)) return { group: "document", targets: engine(["docx", "doc", "odt", "rtf", "txt", "html", "pdf"].filter((t) => !(t === "html" && ext === "htm"))) };
  if (CALC.includes(ext)) return { group: "spreadsheet", targets: engine(["xlsx", "xls", "ods", "csv", "pdf"]) };
  if (IMPRESS.includes(ext)) {
    return {
      group: "presentation",
      targets: [...engine(["pptx", "ppt", "odp", "pdf"]), { id: "png", ext: "png", label: "PNG images, one per slide", route: "slides" }],
    };
  }
  if (ext === "md" || ext === "markdown") {
    return {
      group: "markdown",
      targets: [
        { id: "html", ext: "html", label: LABELS.html, route: "markdown" },
        { id: "docx", ext: "docx", label: LABELS.docx, route: "markdown" },
        { id: "pdf", ext: "pdf", label: LABELS.pdf, route: "markdown" },
      ],
    };
  }
  if (IMAGES.includes(ext)) {
    const self = ext === "jpeg" ? "jpg" : ext;
    return {
      group: "image",
      targets: [
        ...["png", "jpg", "webp"].filter((t) => t !== self).map((t) => ({ id: t, ext: t, label: LABELS[t], route: "image" })),
        { id: "pdf", ext: "pdf", label: "PDF, one per image", route: "image-pdf" },
        { id: "pdf-combined", ext: "pdf", label: "One PDF with all images", route: "images-pdf", combine: true },
      ],
    };
  }
  if (ext === "pdf") {
    return {
      group: "pdf",
      targets: [
        { id: "merge", ext: "pdf", label: "Merge into one PDF", route: "pdf-merge", combine: true },
        { id: "split", ext: "pdf", label: "Split into one PDF per page", route: "pdf-split" },
        { id: "pages", ext: "pdf", label: "Extract or reorder pages…", route: "pdf-pages", needsPages: true },
      ],
    };
  }
  return { group: null, targets: [] };
}

/** Facts about an input that decide whether a conversion loses something. */
function factsFor(buf, info) {
  const facts = { sheets: null, alpha: false, tracked: false, macros: false };
  const f = info.fingerprint;
  if (f) {
    if (typeof f.sheets === "number") facts.sheets = f.sheets;
    else if (/^(ods|ots)$/.test(info.ext) && typeof f.tables === "number") facts.sheets = f.tables;
    facts.tracked = Boolean(f.trackedInsertions || f.trackedDeletions || f.trackedChanges);
    facts.macros = Boolean(f.macros);
  }
  if (info.kind === "image") {
    if (info.meta.format === "png") facts.alpha = buf.length > 25 && (buf[25] === 4 || buf[25] === 6 || buf.includes("tRNS"));
    if (info.meta.format === "webp") facts.alpha = buf.toString("latin1", 12, 16) === "VP8X" ? Boolean(buf[20] & 0x10) : buf.toString("latin1", 12, 16) === "VP8L";
  }
  return facts;
}

class Converter {
  /**
   * @param {object} deps
   * @param {import("./server.js").LocalServer} deps.server
   * @param {() => Promise<import("./engine.js").Engine>} deps.engine  resolves when the engine is ready
   * @param {import("./inspector.js").Inspector} deps.inspector
   */
  constructor(deps) {
    Object.assign(this, deps);
    this.approvedDirs = new Set();
    this.activeRequest = null; // the engine conversion in flight, if any
  }

  /** Abort the engine conversion that is running now (the Convert screen's Cancel). */
  cancel() {
    this.activeRequest?.destroy(new Error("Cancelled."));
    this.activeRequest = null;
  }

  async runEngine(engine, source, sourceName, target) {
    try {
      return await engine.convert(source, sourceName, target, (request) => (this.activeRequest = request));
    } finally {
      this.activeRequest = null;
    }
  }

  approve(dir) {
    this.approvedDirs.add(path.resolve(dir));
  }

  /** Pre-flight an input and say what it can become. Nothing is converted yet. */
  async plan(filePath) {
    filePath = path.resolve(String(filePath));
    const name = path.basename(filePath);
    const info = await this.inspector.file(filePath);
    if (!info.ok) return { ok: false, path: filePath, name, error: info.error };
    const { group, targets } = targetsFor(info.ext);
    if (!targets.length) return { ok: false, path: filePath, name, error: `.${info.ext} files cannot be converted.` };
    let facts;
    try {
      facts = factsFor(fs.readFileSync(filePath), info);
    } catch (err) {
      return { ok: false, path: filePath, name, error: `The file cannot be read (${err.code || err.message}).` };
    }
    const entry = this.server.register(filePath, info);
    this.approve(path.dirname(filePath)); // converting "next to the original" is always allowed
    return {
      ok: true,
      id: entry.id,
      path: filePath,
      dir: path.dirname(filePath),
      name,
      stem: name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name,
      ext: info.ext,
      kind: info.kind,
      meta: info.meta || null,
      group,
      targets,
      facts,
      warnings: info.warnings,
      fileUrl: this.server.fileUrl(entry),
    };
  }

  release(ids) {
    for (const id of ids) this.server.unregister(String(id));
  }

  /**
   * Convert with the office engine. The source is a planned input (`id`) or
   * bytes produced by the sandboxed frame (`bytes` + `ext`), which are
   * pre-flighted like any other input before the engine sees them.
   * With `outDir` the result is written and its path returned; without, the
   * bytes are returned (used for slides -> PDF -> PNG).
   */
  async engineConvert({ id, bytes, ext, target, outDir, name }) {
    if (!OUTPUT_EXTENSIONS.has(target)) return { ok: false, error: "Unsupported target format." };
    let source;
    let sourceName;
    if (id) {
      const entry = this.server.files.get(String(id));
      if (!entry) return { ok: false, error: "The input is no longer available." };
      source = await fs.promises.readFile(entry.path);
      sourceName = `input.${path.extname(entry.name).slice(1)}`;
    } else {
      source = Buffer.from(bytes);
      const check = await this.inspector.buffer(source, String(ext));
      if (!check.ok) return { ok: false, error: check.error };
      sourceName = `input.${check.ext}`;
    }
    let engine;
    try {
      engine = await this.engine();
    } catch (err) {
      return { ok: false, error: `The office engine is not available: ${err.message}` };
    }
    let out;
    try {
      if (/\.html?$/.test(sourceName) && target === "odt") {
        // Straight from HTML the engine writes its "web" flavour of
        // OpenDocument, which is not a real .odt; going through DOCX is.
        source = await this.runEngine(engine, source, sourceName, "docx");
        sourceName = "input.docx";
      }
      out = await this.runEngine(engine, source, sourceName, target);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (!outDir) return { ok: true, bytes: out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) };
    return this.write({ outDir, name, bytes: out });
  }

  /** Validate a conversion result and write it as a new file. */
  async write({ outDir, name, bytes }) {
    const dir = path.resolve(String(outDir));
    if (!this.approvedDirs.has(dir)) return { ok: false, error: "The output folder was not chosen by the user." };
    const base = path.basename(String(name));
    const ext = path.extname(base).slice(1).toLowerCase();
    if (!base || base !== String(name) || base.startsWith(".") || !OUTPUT_EXTENSIONS.has(ext)) {
      return { ok: false, error: "Invalid output file name." };
    }
    const data = Buffer.from(bytes);
    if (data.length === 0) return { ok: false, error: "The conversion produced an empty file." };
    const check = await this.inspector.buffer(data, ext);
    if (!check.ok) return { ok: false, error: `The converted file did not pass validation: ${check.error}` };
    const stem = base.slice(0, base.length - ext.length - 1);
    let target = path.join(dir, base);
    try {
      for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${stem} (${i}).${ext}`);
      atomicWrite(target, data);
    } catch (err) {
      return { ok: false, error: `The file could not be written (${err.code || err.message}).` };
    }
    return { ok: true, path: target, size: data.length };
  }
}

module.exports = { Converter, targetsFor, OUTPUT_EXTENSIONS };
