// Pre-flight validation and feature fingerprinting of untrusted documents.
//
// Nothing in here trusts the file: ZIP metadata is parsed by hand and checked
// against hard limits before anything is inflated, inflation is streamed with
// a byte cap, and XML is never parsed — only scanned — so entity expansion
// and external entities cannot be triggered in this process.
"use strict";

const { isUtf8 } = require("node:buffer");
const fs = require("node:fs");
const path = require("node:path");
const { Inflate } = require("fflate");

const LIMITS = {
  fileBytes: 512 << 20, // largest file we will hand to the engine
  zipEntries: 10_000,
  partBytes: 400 << 20, // declared size of one part
  totalBytes: 1 << 30, // declared size of the whole package
  ratio: 200, // total declared / file size, enforced above ratioFloor
  ratioFloor: 64 << 20,
  prologBytes: 4096,
  scanPartBytes: 256 << 20, // fingerprint: per part
  scanTotalBytes: 512 << 20, // fingerprint: per package
  // Built-in viewers (text/code, Markdown, images)
  textBytes: 256 << 20, // largest text file that will be opened at all
  textEditBytes: 20 << 20, // above this, text opens read-only
  textHighlightBytes: 5 << 20, // above this, no syntax highlighting or validation
  imageBytes: 256 << 20,
  svgBytes: 32 << 20,
  imagePixels: 120_000_000, // width x height; ~480 MB once decoded to RGBA
};

const FAMILIES = {
  word: ["docx", "docm", "dotx", "dotm"],
  sheet: ["xlsx", "xlsm", "xltx", "xltm"],
  slides: ["pptx", "pptm", "potx", "potm", "ppsx", "ppsm"],
  xlsb: ["xlsb"],
  odf: ["odt", "ott", "ods", "ots", "odp", "otp", "odg"],
  ole: ["doc", "dot", "xls", "xlt", "ppt", "pps", "pot"],
  text: ["csv", "tsv", "rtf", "fodt", "fods", "fodp"],
  pdf: ["pdf"],
  // Opened by the built-in viewers, never by the office engine.
  code: ["txt", "log", "json", "yaml", "yml", "xml", "toml", "ini", "md", "markdown", "html", "htm"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "tif", "tiff"],
};
const ODF_MIME = {
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.text-template": "ott",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.spreadsheet-template": "ots",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "application/vnd.oasis.opendocument.presentation-template": "otp",
  "application/vnd.oasis.opendocument.graphics": "odg",
};
const SUPPORTED = Object.values(FAMILIES).flat();

class Rejected extends Error {}

function familyOf(ext) {
  return Object.keys(FAMILIES).find((f) => FAMILIES[f].includes(ext)) || null;
}

// ---------------------------------------------------------------- ZIP ----

/** Parse the central directory without inflating anything. */
function readZipDirectory(buf) {
  const minEocd = 22;
  let eocd = -1;
  for (let i = buf.length - minEocd; i >= Math.max(0, buf.length - minEocd - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Rejected("The file is damaged or incomplete (no ZIP directory found).");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    throw new Rejected("ZIP64 packages are not accepted for office documents.");
  }
  if (count > LIMITS.zipEntries) throw new Rejected(`The package has too many parts (${count}).`);
  if (cdOffset + cdSize > buf.length) throw new Rejected("The file is damaged (ZIP directory out of range).");

  const entries = [];
  const seenOffsets = new Set();
  let total = 0;
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Rejected("The file is damaged (bad ZIP directory entry).");
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const offset = buf.readUInt32LE(pos + 42);
    const name = buf.toString("utf8", pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.startsWith("/") || name.includes("\\") || name.split("/").includes("..") || name.includes("\0")) {
      throw new Rejected("The package contains a part with an unsafe path and was blocked.");
    }
    if (flags & 0x1) throw new Rejected("Encrypted ZIP entries are not supported.");
    if (method !== 0 && method !== 8) throw new Rejected("The package uses an unsupported compression method.");
    if (size > LIMITS.partBytes) throw new Rejected("The package contains an oversized part (possible zip bomb).");
    if (seenOffsets.has(offset)) throw new Rejected("The package has overlapping parts (possible zip bomb).");
    seenOffsets.add(offset);
    total += size;
    if (total > LIMITS.totalBytes) throw new Rejected("The package expands to more than 1 GB (possible zip bomb).");
    entries.push({ name, method, compressedSize, size, offset });
  }
  if (total > LIMITS.ratioFloor && total / buf.length > LIMITS.ratio) {
    throw new Rejected("The package has an extreme compression ratio (possible zip bomb).");
  }
  return entries;
}

/** Inflate one part, never producing more than `cap` bytes. */
function readPart(buf, entry, cap, stopEarly = false) {
  const at = entry.offset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) {
    throw new Rejected("The file is damaged (bad ZIP local header).");
  }
  const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  const end = start + entry.compressedSize;
  if (end > buf.length) throw new Rejected("The file is damaged (part extends past end of file).");
  const raw = buf.subarray(start, end);
  if (entry.method === 0) return raw.subarray(0, Math.min(raw.length, cap));

  const chunks = [];
  let produced = 0;
  let overflow = false;
  const inflater = new Inflate((chunk) => {
    produced += chunk.length;
    if (produced > cap) overflow = true;
    chunks.push(chunk);
  });
  try {
    const step = 64 << 10;
    for (let i = 0; i < raw.length && !overflow; i += step) {
      inflater.push(raw.subarray(i, Math.min(i + step, raw.length)), i + step >= raw.length);
    }
  } catch {
    if (!stopEarly || produced === 0) throw new Rejected("The file is damaged (a part could not be decompressed).");
  }
  if (overflow && !stopEarly) {
    throw new Rejected("A part expands beyond its declared size (possible zip bomb).");
  }
  const out = Buffer.concat(chunks);
  return out.subarray(0, Math.min(out.length, cap));
}

function checkXmlProlog(buf, entry, isOoxml) {
  const head = readPart(buf, entry, LIMITS.prologBytes, true).toString("latin1");
  if (/<!ENTITY/i.test(head) || (isOoxml && /<!DOCTYPE/i.test(head))) {
    throw new Rejected("The document declares XML entities (DTD), which office files never need. It was blocked.");
  }
}

function inspectZip(buf, ext) {
  const entries = readZipDirectory(buf);
  const byName = new Map(entries.map((e) => [e.name, e]));
  let detected = null;
  let isOoxml = false;
  if (byName.has("[Content_Types].xml")) {
    isOoxml = true;
    if (byName.has("word/document.xml")) detected = "word";
    else if (byName.has("xl/workbook.xml")) detected = "sheet";
    else if (byName.has("xl/workbook.bin")) detected = "xlsb";
    else if (byName.has("ppt/presentation.xml")) detected = "slides";
  } else if (byName.has("mimetype")) {
    const mime = readPart(buf, byName.get("mimetype"), 256).toString("latin1").trim();
    if (ODF_MIME[mime]) detected = "odf";
    if (detected) {
      const odfExt = ODF_MIME[mime];
      if (familyOf(ext) !== "odf") ext = odfExt;
    }
  }
  if (!detected) throw new Rejected("This is a ZIP archive but not a recognisable office document.");

  for (const entry of entries) {
    if (/\.(xml|rels|vml)$/i.test(entry.name)) checkXmlProlog(buf, entry, isOoxml);
  }
  const warnings = [];
  if (detected !== "odf" && familyOf(ext) !== detected) {
    const actual = FAMILIES[detected][0];
    warnings.push(`The file extension is .${ext} but the content is ${actual.toUpperCase()}; opening it as .${actual}.`);
    ext = actual;
  }
  if (entries.some((e) => /vbaProject\.bin$/i.test(e.name))) {
    warnings.push("This document contains macros. Macros are disabled and will not run.");
  }
  let fingerprint = null;
  try {
    fingerprint = fingerprintZip(buf, entries, detected);
  } catch (err) {
    if (!(err instanceof Rejected)) throw err;
    warnings.push("The document is too large to verify after saving.");
  }
  return { ext, warnings, fingerprint };
}

// -------------------------------------------------------- fingerprint ----

const count = (text, regex) => (text.match(regex) || []).length;
const textBytes = (text, regex) => {
  let total = 0;
  for (const m of text.matchAll(regex)) total += m[1].length;
  return total;
};
const parts = (entries, regex) => entries.filter((e) => regex.test(e.name));

const LABELS = {
  paragraphs: "paragraphs", text: "text", tables: "tables", drawings: "drawings/shapes",
  images: "images", charts: "charts", chartsheets: "chart sheets", smartart: "SmartArt diagrams",
  macros: "macro projects", embedded: "embedded objects", comments: "comments",
  trackedInsertions: "tracked insertions", trackedDeletions: "tracked deletions",
  fields: "fields", hyperlinks: "hyperlinks", footnotes: "footnote references",
  headers: "headers", footers: "footers", sheets: "sheets", hiddenSheets: "hidden sheets",
  definedNames: "named ranges", formulas: "formulas", mergedCells: "merged cells",
  conditionalFormats: "conditional-formatting rules", dataValidations: "data-validation rules",
  cells: "cells with content", pivotTables: "pivot tables", tableObjects: "tables (list objects)",
  slides: "slides", shapes: "shapes", pictures: "pictures", notes: "speaker notes",
  animations: "animated slides", transitions: "slide transitions",
  trackedChanges: "tracked changes",
};

function fingerprintZip(buf, entries, kind) {
  let budget = LIMITS.scanTotalBytes;
  const read = (entry) => {
    if (entry.size > LIMITS.scanPartBytes || entry.size > budget) throw new Rejected("too large to scan");
    budget -= entry.size;
    return readPart(buf, entry, LIMITS.scanPartBytes).toString("latin1");
  };
  const get = (name) => {
    const entry = entries.find((e) => e.name === name);
    return entry ? read(entry) : "";
  };
  const f = {};
  const add = (key, n) => {
    if (n) f[key] = (f[key] || 0) + n;
  };

  if (kind === "word") {
    const doc = get("word/document.xml");
    add("paragraphs", count(doc, /<w:p[ >/]/g));
    add("text", textBytes(doc, /<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g));
    add("tables", count(doc, /<w:tbl>/g));
    add("drawings", count(doc, /<w:drawing>/g));
    add("trackedInsertions", count(doc, /<w:ins /g));
    add("trackedDeletions", count(doc, /<w:del /g));
    add("fields", count(doc, /<w:fldSimple |<w:instrText[ >]/g));
    add("hyperlinks", count(doc, /<w:hyperlink /g));
    add("footnotes", count(doc, /<w:footnoteReference /g));
    add("comments", count(get("word/comments.xml"), /<w:comment /g));
    for (const [key, re] of [["headers", /^word\/header\d*\.xml$/], ["footers", /^word\/footer\d*\.xml$/]]) {
      for (const e of parts(entries, re)) {
        if (textBytes(read(e), /<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)) add(key, 1);
      }
    }
    add("images", parts(entries, /^word\/media\//).length);
    add("charts", parts(entries, /^word\/charts\/chart[^/]*\.xml$/).length);
    add("smartart", parts(entries, /^word\/diagrams\/data[^/]*\.xml$/).length);
    add("embedded", parts(entries, /^word\/embeddings\//).length);
  } else if (kind === "sheet") {
    const wb = get("xl/workbook.xml");
    add("sheets", count(wb, /<(?:\w+:)?sheet /g));
    add("hiddenSheets", count(wb, /<(?:\w+:)?sheet [^>]*state="(?:hidden|veryHidden)"/g));
    add("definedNames", count(wb, /<(?:\w+:)?definedName [^>]*name="(?!_xlnm\.)/g));
    for (const e of parts(entries, /^xl\/worksheets\/sheet[^/]*\.xml$/)) {
      const xml = read(e);
      add("formulas", count(xml, /<(?:\w+:)?f[ >/]/g));
      add("cells", count(xml, /<(?:\w+:)?(?:v|is)>/g));
      add("mergedCells", count(xml, /<(?:\w+:)?mergeCell /g));
      add("conditionalFormats", count(xml, /<(?:\w+:)?cfRule /g));
      add("dataValidations", count(xml, /<(?:\w+:)?dataValidation /g));
      add("hyperlinks", count(xml, /<(?:\w+:)?hyperlink /g));
      add("headers", count(xml, /<(?:\w+:)?oddHeader>[^<]/g));
      add("footers", count(xml, /<(?:\w+:)?oddFooter>[^<]/g));
    }
    for (const e of parts(entries, /^xl\/comments.*\.xml$/)) add("comments", count(read(e), /<(?:\w+:)?comment /g));
    add("charts", parts(entries, /^xl\/charts\/chart[^/]*\.xml$/).length);
    add("chartsheets", parts(entries, /^xl\/chartsheets\/sheet/).length);
    add("images", parts(entries, /^xl\/media\//).length);
    add("pivotTables", parts(entries, /^xl\/pivotTables\/pivotTable/).length);
    add("tableObjects", parts(entries, /^xl\/tables\/table[^/]*\.xml$/).length);
  } else if (kind === "slides") {
    for (const e of parts(entries, /^ppt\/slides\/slide[^/]*\.xml$/)) {
      const xml = read(e);
      add("slides", 1);
      add("shapes", count(xml, /<p:sp>/g));
      add("pictures", count(xml, /<p:pic>/g));
      add("tables", count(xml, /<a:tbl>/g));
      add("text", textBytes(xml, /<a:t>([^<]*)<\/a:t>/g));
      add("transitions", count(xml, /<p:transition[ >/]/g));
      if (/<p:timing>\s*<p:/.test(xml)) add("animations", 1);
    }
    for (const e of parts(entries, /^ppt\/notesSlides\/notesSlide[^/]*\.xml$/)) {
      if (textBytes(read(e), /<a:t>([^<]*)<\/a:t>/g)) add("notes", 1);
    }
    add("images", parts(entries, /^ppt\/media\//).length);
    add("charts", parts(entries, /^ppt\/charts\/chart[^/]*\.xml$/).length);
    add("smartart", parts(entries, /^ppt\/diagrams\/data[^/]*\.xml$/).length);
    add("comments", parts(entries, /^ppt\/comments\//).length);
  } else if (kind === "odf") {
    const xml = get("content.xml");
    add("paragraphs", count(xml, /<text:[ph][ >/]/g));
    add("tables", count(xml, /<table:table /g));
    add("images", count(xml, /<draw:image /g));
    add("embedded", count(xml, /<draw:object /g));
    add("comments", count(xml, /<office:annotation[ >]/g));
    add("trackedChanges", count(xml, /<text:changed-region /g));
    add("formulas", count(xml, / table:formula="/g));
    add("dataValidations", count(xml, /<table:content-validation /g));
    add("conditionalFormats", count(xml, /<calcext:conditional-format /g));
    add("pivotTables", count(xml, /<table:data-pilot-table /g));
    add("slides", count(xml, /<draw:page /g));
    add("mergedCells", count(xml, /<table:covered-table-cell[ />]/g));
    const styles = get("styles.xml");
    add("headers", count(styles, /<style:header[ >]/g));
    add("footers", count(styles, /<style:footer[ >]/g));
  } else {
    return null;
  }
  if (kind !== "odf") add("macros", parts(entries, /vbaProject\.bin$/i).length);
  return f;
}

/** Features whose count dropped between two fingerprints. */
function compareFingerprints(before, after) {
  const losses = [];
  if (!before || !after) return losses;
  for (const [key, old] of Object.entries(before)) {
    const now = after[key] || 0;
    const dropped = key === "text" ? now < old * 0.98 : now < old;
    if (dropped) losses.push({ feature: LABELS[key] || key, before: old, after: now });
  }
  return losses;
}

// ------------------------------------------------------------ entry ------

function looksBinary(buf) {
  const sample = buf.subarray(0, 64 << 10);
  if (sample.length >= 2 && ((sample[0] === 0xff && sample[1] === 0xfe) || (sample[0] === 0xfe && sample[1] === 0xff))) {
    return false; // UTF-16 with BOM
  }
  return sample.includes(0);
}

// ------------------------------------------------ text and images ------

const BINARY_MAGIC = [
  ["ZIP archive", [0x50, 0x4b, 0x03, 0x04]],
  ["PDF", [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ["PNG image", [0x89, 0x50, 0x4e, 0x47]],
  ["JPEG image", [0xff, 0xd8, 0xff]],
  ["GIF image", [0x47, 0x49, 0x46, 0x38]],
  ["legacy Office document", [0xd0, 0xcf, 0x11, 0xe0]],
  ["gzip archive", [0x1f, 0x8b, 0x08]],
  ["program", [0x7f, 0x45, 0x4c, 0x46]],
  ["TIFF image", [0x49, 0x49, 0x2a, 0x00]],
  ["TIFF image", [0x4d, 0x4d, 0x00, 0x2a]],
];

function magicName(buf) {
  for (const [name, bytes] of BINARY_MAGIC) {
    if (buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b)) return name;
  }
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF") return "RIFF media file";
  return null;
}

/** Guess UTF-16 without a BOM from where the zero bytes fall. */
function sniffUtf16(buf) {
  const n = Math.min(buf.length & ~1, 8192);
  if (n < 4) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) even++;
    if (buf[i + 1] === 0) odd++;
  }
  const pairs = n / 2;
  if (odd / pairs > 0.4 && even / pairs < 0.05) return "utf-16le";
  if (even / pairs > 0.4 && odd / pairs < 0.05) return "utf-16be";
  return null;
}

/** Count line-ending styles; works on bytes or UTF-16 code units. */
function countLineEndings(buf, start, encoding) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  if (encoding.startsWith("utf-16")) {
    const le = encoding === "utf-16le";
    const unit = (i) => (le ? buf[i] | (buf[i + 1] << 8) : (buf[i] << 8) | buf[i + 1]);
    const end = buf.length - 1;
    for (let i = start; i < end; i += 2) {
      const c = unit(i);
      if (c === 0x0d) {
        if (i + 2 < end && unit(i + 2) === 0x0a) {
          crlf++;
          i += 2;
        } else cr++;
      } else if (c === 0x0a) lf++;
    }
  } else {
    for (let i = start; i < buf.length; i++) {
      const c = buf[i];
      if (c === 0x0d) {
        if (buf[i + 1] === 0x0a) {
          crlf++;
          i++;
        } else cr++;
      } else if (c === 0x0a) lf++;
    }
  }
  return { crlf, lf, cr };
}

const EOL_NAMES = { "\r\n": "CRLF (Windows)", "\n": "LF (Unix)", "\r": "CR (classic Mac)" };

function inspectText(buf, ext) {
  if (buf.length > LIMITS.textBytes) {
    throw new Rejected(`Text files larger than ${LIMITS.textBytes >> 20} MB are not opened.`);
  }
  const magic = magicName(buf);
  if (magic) throw new Rejected(`This file is not text: its content is a ${magic}.`);

  const warnings = [];
  let encoding = "utf-8";
  let bom = 0;
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0 && buf[3] === 0) {
    throw new Rejected("UTF-32 text is not supported.");
  } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    bom = 3;
  } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    [encoding, bom] = ["utf-16le", 2];
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    [encoding, bom] = ["utf-16be", 2];
  } else {
    const hasNul = buf.subarray(0, 64 << 10).includes(0);
    const utf16 = hasNul ? sniffUtf16(buf) : null;
    if (utf16) {
      encoding = utf16;
    } else if (hasNul) {
      throw new Rejected("This file is not text (it contains binary data).");
    } else if (!isUtf8(buf)) {
      encoding = "windows-1252";
      warnings.push("This file is not valid UTF-8; it is shown and saved as Windows-1252 (Western European).");
    }
  }
  if (encoding === "utf-8" && bom && !isUtf8(buf)) {
    throw new Rejected("The file is damaged (it claims to be UTF-8 but is not).");
  }
  if (encoding.startsWith("utf-16") && buf.length % 2 !== 0) {
    throw new Rejected("The file is damaged (UTF-16 text with an odd number of bytes).");
  }

  const counts = countLineEndings(buf, bom, encoding);
  const ranked = [["\r\n", counts.crlf], ["\n", counts.lf], ["\r", counts.cr]].sort((a, b) => b[1] - a[1]);
  const eol = ranked[0][1] > 0 ? ranked[0][0] : "\n";
  const mixedEol = ranked[1][1] > 0;
  const readOnly = buf.length > LIMITS.textEditBytes;
  const highlight = buf.length <= LIMITS.textHighlightBytes;
  if (readOnly) {
    warnings.push(
      `This file is larger than ${LIMITS.textEditBytes >> 20} MB, so it is opened read-only without syntax highlighting.`
    );
  } else if (mixedEol) {
    warnings.push(`This file mixes line endings; saving will use ${EOL_NAMES[eol]} throughout.`);
  }
  return {
    ok: true,
    kind: "text",
    ext,
    warnings,
    fingerprint: null,
    meta: {
      mode: ext === "md" || ext === "markdown" ? "markdown" : ext === "html" || ext === "htm" ? "html" : "text",
      encoding,
      bom: bom > 0,
      eol,
      mixedEol,
      readOnly,
      highlight,
      size: buf.length,
    },
  };
}

/** Features of a text file that saving must not change. */
function compareTextMeta(before, after) {
  const losses = [];
  if (!before || !after) return losses;
  const name = (m) => `${m.encoding}${m.bom ? " with BOM" : ""}`;
  if (name(before) !== name(after)) losses.push({ feature: "text encoding", before: name(before), after: name(after) });
  if (before.eol !== after.eol && !before.mixedEol) {
    losses.push({ feature: "line endings", before: EOL_NAMES[before.eol], after: EOL_NAMES[after.eol] });
  }
  return losses;
}

function jpegSize(buf) {
  let pos = 2;
  while (pos + 9 < buf.length) {
    if (buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1];
    if (marker === 0xff) {
      pos++;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(pos + 5), width: buf.readUInt16BE(pos + 7) };
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      pos += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return null;
    pos += 2 + buf.readUInt16BE(pos + 2);
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30) return null;
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  }
  return null;
}

/** Identify an image by content and read its dimensions from the header. */
function sniffImage(buf) {
  const damaged = (what) => new Rejected(`The image is damaged (${what}).`);
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    if (buf.length < 33 || buf.toString("latin1", 12, 16) !== "IHDR") throw damaged("missing PNG header");
    return { format: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const size = jpegSize(buf);
    if (!size) throw damaged("no JPEG frame header");
    return { format: "jpg", ...size };
  }
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) {
    if (buf.length < 13) throw damaged("truncated GIF header");
    return { format: "gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    const size = webpSize(buf);
    if (!size) throw damaged("unreadable WebP header");
    return { format: "webp", ...size };
  }
  if (buf.length >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49) || (buf[0] === 0x4d && buf[1] === 0x4d))) {
    const le = buf[0] === 0x49;
    const version = le ? buf.readUInt16LE(2) : buf.readUInt16BE(2);
    if (version === 43) throw new Rejected("BigTIFF images are not supported.");
    if (version === 42) {
      const ifd = buf.length >= 8 ? (le ? buf.readUInt32LE(4) : buf.readUInt32BE(4)) : 0;
      if (ifd < 8 || ifd + 2 > buf.length) throw damaged("TIFF directory out of range");
      return { format: "tif", width: 0, height: 0 }; // per-page sizes are checked by the viewer
    }
  }
  return null;
}

function inspectImage(buf, ext) {
  if (buf.length === 0) throw new Rejected("The file is empty.");
  const warnings = [];
  const same = (a, b) => a === b || (["jpg", "jpeg"].includes(a) && ["jpg", "jpeg"].includes(b)) || (["tif", "tiff"].includes(a) && ["tif", "tiff"].includes(b));
  const raster = sniffImage(buf);
  if (raster) {
    if (buf.length > LIMITS.imageBytes) throw new Rejected(`Images larger than ${LIMITS.imageBytes >> 20} MB are not opened.`);
    if (raster.format !== "tif") {
      if (!raster.width || !raster.height) throw new Rejected("The image is damaged (zero width or height).");
      if (raster.width * raster.height > LIMITS.imagePixels) {
        throw new Rejected(
          `The image is too large to display safely (${raster.width} × ${raster.height} pixels; the limit is ${LIMITS.imagePixels / 1e6} megapixels).`
        );
      }
    }
    const tail = buf.subarray(Math.max(0, buf.length - 4096));
    const complete =
      (raster.format === "png" && tail.includes("IEND")) ||
      (raster.format === "jpg" && tail.includes(Buffer.from([0xff, 0xd9]))) ||
      (raster.format === "gif" && tail.includes(0x3b)) ||
      raster.format === "webp" ||
      raster.format === "tif";
    if (!complete) warnings.push("This image appears to be incomplete (the end of the file is missing); only part of it may be shown.");
    if (!same(raster.format, ext)) {
      warnings.push(`The file extension is .${ext} but the content is ${raster.format.toUpperCase()}; showing it as ${raster.format.toUpperCase()}.`);
      ext = raster.format;
    }
    return { ok: true, kind: "image", ext, warnings, fingerprint: null, meta: { ...raster, maxPixels: LIMITS.imagePixels } };
  }
  // Not a raster format we know: the only remaining possibility is SVG (text).
  const magic = magicName(buf);
  if (magic) throw new Rejected(`This file is not an image we can show: its content is a ${magic}.`);
  if (buf.length > LIMITS.svgBytes) throw new Rejected(`SVG files larger than ${LIMITS.svgBytes >> 20} MB are not opened.`);
  const head = buf.subarray(0, 256 << 10);
  let text = "";
  if (head[0] === 0xff && head[1] === 0xfe) text = head.toString("utf16le");
  else if (!head.includes(0) && isUtf8(buf)) text = head.toString("utf8");
  // An <svg> root element, after an optional prolog, comments and DOCTYPE.
  const isSvg = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^\[>]*(?:\[[\s\S]*?\])?\s*>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:[A-Za-z_][\w.-]*:)?svg[\s>/]/.test(text);
  if (!isSvg) throw new Rejected(`The file is not a valid .${ext} image (unrecognised content).`);
  if (ext !== "svg") {
    warnings.push(`The file extension is .${ext} but the content is SVG; showing it as SVG.`);
    ext = "svg";
  }
  return { ok: true, kind: "image", ext, warnings, fingerprint: null, meta: { format: "svg", width: 0, height: 0, maxPixels: LIMITS.imagePixels } };
}

/**
 * Validate a buffer that claims to be a document with extension `ext`.
 * @returns {{ok: true, kind: "office"|"pdf"|"text"|"image", ext: string, warnings: string[], fingerprint: object|null, meta?: object}
 *          | {ok: false, error: string}}
 */
function inspectBuffer(buf, ext) {
  try {
    ext = ext.toLowerCase();
    if (!SUPPORTED.includes(ext)) throw new Rejected(`.${ext} files are not supported.`);
    if (familyOf(ext) === "code") return inspectText(buf, ext);
    if (familyOf(ext) === "image") return inspectImage(buf, ext);
    if (buf.length === 0) throw new Rejected("The file is empty.");
    if (buf.length > LIMITS.fileBytes) throw new Rejected("The file is larger than 512 MB.");

    if (buf.subarray(0, 1024).includes("%PDF-")) {
      return { ok: true, kind: "pdf", ext: "pdf", warnings: ext === "pdf" ? [] : ["This file is actually a PDF."], fingerprint: null };
    }
    if (ext === "pdf") throw new Rejected("This is not a PDF file.");

    const family = familyOf(ext);
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
      const result = inspectZip(buf, ext);
      return { ok: true, kind: "office", ...result };
    }
    if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0 && buf.readUInt32BE(4) === 0xa1b11ae1) {
      const sane =
        buf.length >= 512 && buf.readUInt16LE(28) === 0xfffe && [9, 12].includes(buf.readUInt16LE(30));
      if (!sane) throw new Rejected("The file is damaged (invalid compound-document header).");
      const warnings = [];
      if (family !== "ole") {
        warnings.push("This file is password-protected or stored in a legacy container.");
      }
      return { ok: true, kind: "office", ext, warnings, fingerprint: null };
    }
    if (family === "text" || ext === "xls" || ext === "doc") {
      if (looksBinary(buf)) throw new Rejected(`The file is not a valid .${ext} document.`);
      const warnings = [];
      const head = buf.subarray(0, 16).toString("latin1");
      if (family !== "text") {
        if (head.startsWith("{\\rtf")) ext = "rtf";
        warnings.push(`This .${ext} file is stored as plain text; the engine will import it.`);
      }
      return { ok: true, kind: "office", ext, warnings, fingerprint: null };
    }
    throw new Rejected(`The file is not a valid .${ext} document (unrecognised content).`);
  } catch (err) {
    if (err instanceof Rejected) return { ok: false, error: err.message };
    if (err instanceof RangeError) return { ok: false, error: "The file is damaged." };
    throw err;
  }
}

function inspectFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, error: "The file does not exist or cannot be read." };
  }
  if (!stat.isFile()) return { ok: false, error: "Not a regular file." };
  if (stat.size > LIMITS.fileBytes) return { ok: false, error: "The file is larger than 512 MB." };
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    return { ok: false, error: `The file cannot be read (${err.code || err.message}).` };
  }
  return inspectBuffer(buf, path.extname(filePath).slice(1));
}

module.exports = { inspectFile, inspectBuffer, compareFingerprints, compareTextMeta, SUPPORTED, FAMILIES, LIMITS };
