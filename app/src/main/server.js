// Loopback servers that connect the three parts of the app.
//
//   uiServer   (TCP 127.0.0.1:random)  -> shell UI, pdf.js viewer, PDF bytes
//   wopiServer (Unix socket)           -> WOPI host used only by the engine
//
// WOPI is the engine's sole route to user files: it can read and write only
// documents the user opened, only through this process, and only with the
// per-document token. The engine never sees a path.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { compareFingerprints, compareTextMeta } = require("./inspect.js");

const MAX_UPLOAD = 600 << 20;
const LEGACY_TO_OOXML = { doc: "docx", dot: "docx", xls: "xlsx", xlt: "xlsx", ppt: "pptx", pps: "pptx", pot: "pptx" };
const MAX_BACKUPS = 40;
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".gif": "image/gif", ".wasm": "application/wasm", ".pdf": "application/pdf",
  ".ttf": "font/ttf", ".pfb": "application/octet-stream", ".bcmap": "application/octet-stream",
  ".icc": "application/octet-stream", ".ftl": "text/plain; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8", ".cur": "image/x-icon", ".ico": "image/x-icon",
};

function tokensEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Decode the UTF-7 that WOPI uses for file-name headers. */
function decodeUtf7(value) {
  return String(value || "").replace(/\+([A-Za-z0-9+/]*)-?/g, (_, b64) => {
    if (b64 === "") return "+";
    const bytes = Buffer.from(b64, "base64");
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
    return out;
  });
}

function atomicWrite(target, data) {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.localstudio-${crypto.randomBytes(4).toString("hex")}`);
  let mode = 0o644;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    /* new file */
  }
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

class LocalServer {
  /**
   * @param {object} opts
   * @param {string} opts.wopiSocket   Unix socket path for the WOPI host
   * @param {string} opts.appRoot      directory served at /app/
   * @param {string} opts.pdfjsRoot    directory served at /pdfjs/
   * @param {string} opts.backupsDir   where pre-save copies are kept
   * @param {(buf: Buffer, ext: string) => Promise<object>} opts.inspect
   * @param {(event: string, payload: object) => void} opts.emit
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.files = new Map();
    this.port = 0;
    this.engineOrigin = "";
    this.wopiBaseInside = "";
  }

  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(preferredPort = 0) {
    this.uiServer = http.createServer((req, res) => this.guard(req, res, () => this.handleUi(req, res)));
    this.wopiServer = http.createServer((req, res) => this.guard(req, res, () => this.handleWopi(req, res)));
    fs.rmSync(this.wopiSocket, { force: true });
    const listen = (port) =>
      new Promise((resolve, reject) => {
        this.uiServer.once("error", reject);
        this.uiServer.listen(port, "127.0.0.1", () => {
          this.uiServer.removeListener("error", reject);
          resolve();
        });
      });
    try {
      await listen(preferredPort);
    } catch (err) {
      if (err.code !== "EADDRINUSE" || !preferredPort) throw err;
      await listen(0);
    }
    this.port = this.uiServer.address().port;
    await new Promise((resolve, reject) => {
      this.wopiServer.once("error", reject);
      this.wopiServer.listen(this.wopiSocket, resolve);
    });
    fs.chmodSync(this.wopiSocket, 0o600);
  }

  stop() {
    this.uiServer?.close();
    this.wopiServer?.close();
    fs.rmSync(this.wopiSocket, { force: true });
  }

  guard(req, res, handler) {
    Promise.resolve()
      .then(handler)
      .catch((err) => {
        const status = err.status || 500;
        if (status === 500) console.error("[server]", err);
        if (!res.headersSent) res.writeHead(status, { "Content-Type": "text/plain" });
        res.end(status === 500 ? "internal error" : err.message);
      });
  }

  // ------------------------------------------------------- registry ----

  register(filePath, info) {
    const id = crypto.randomBytes(12).toString("hex");
    const original = path.basename(filePath);
    const stem = original.includes(".") ? original.slice(0, original.lastIndexOf(".")) : original;
    const entry = {
      id,
      path: filePath,
      token: crypto.randomBytes(32).toString("base64url"),
      // The engine picks its import filter from this name; `info.ext` is the
      // content-verified extension, which may differ from the one on disk.
      name: `${stem}.${info.ext}`,
      kind: info.kind,
      baseline: info.fingerprint || null,
      meta: info.meta || null, // text: encoding and line endings; images: format
      loadedMtimeMs: null, // viewer-opened files: mtime when the bytes were handed out
      backupPath: null,
      pending: null, // {path, mode: "saveas"|"export"} set just before Action_SaveAs
      discardExitSave: true,
    };
    this.files.set(id, entry);
    return entry;
  }

  unregister(id) {
    // Keep the entry briefly: the engine may still issue its exit-save call.
    const entry = this.files.get(id);
    if (!entry) return;
    entry.closed = true;
    setTimeout(() => this.files.delete(id), 30_000).unref();
  }

  editorUrl(entry, editorPath) {
    const wopiSrc = `${this.wopiBaseInside}/wopi/files/${entry.id}`;
    const params = new URLSearchParams({ WOPISrc: wopiSrc, access_token: entry.token, lang: "en-US" });
    return `${this.engineOrigin}${editorPath}?${params}`;
  }

  /** URL of a built-in viewer page (text/Markdown editor or image viewer). */
  viewerUrl(entry) {
    const page = entry.kind === "image" ? "image" : entry.meta?.mode === "html" ? "html" : "text";
    return `${this.origin}/viewers/${page}.html`;
  }

  /** Token-protected URL the shell uses to read the file's bytes. */
  fileUrl(entry) {
    return `${this.origin}/file/${entry.id}?t=${entry.token}`;
  }

  /** pdf.js's viewer page; like the other viewers it is given bytes, not a URL. */
  pdfUrl() {
    return `${this.origin}/pdfjs/web/viewer.html`;
  }

  // ------------------------------------------------------------- UI ----

  async handleUi(req, res) {
    if (req.headers.host !== `127.0.0.1:${this.port}`) throw Object.assign(new Error("bad host"), { status: 403 });
    if (req.method !== "GET" && req.method !== "HEAD") throw Object.assign(new Error("method"), { status: 405 });
    const url = new URL(req.url, this.origin);
    const file = /^\/(pdf|file)\/([0-9a-f]{24})$/.exec(url.pathname);
    if (file) {
      const entry = this.files.get(file[2]);
      if (!entry || !tokensEqual(url.searchParams.get("t"), entry.token)) {
        throw Object.assign(new Error("forbidden"), { status: 403 });
      }
      const mtimeMs = (await fs.promises.stat(entry.path)).mtimeMs;
      const data = await fs.promises.readFile(entry.path);
      entry.loadedMtimeMs = mtimeMs;
      res.writeHead(200, {
        "Content-Type": file[1] === "pdf" ? "application/pdf" : "application/octet-stream",
        "Content-Length": data.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(data);
      return;
    }
    let root;
    let rel;
    const viewer = url.pathname.startsWith("/viewers/");
    if (viewer) [root, rel] = [path.join(this.appRoot, "viewers"), url.pathname.slice(9)];
    else if (url.pathname.startsWith("/app/viewers/")) throw Object.assign(new Error("not found"), { status: 404 });
    else if (url.pathname.startsWith("/app/")) [root, rel] = [this.appRoot, url.pathname.slice(5)];
    else if (url.pathname.startsWith("/pdfjs/")) [root, rel] = [this.pdfjsRoot, url.pathname.slice(7)];
    else throw Object.assign(new Error("not found"), { status: 404 });
    const target = path.resolve(root, decodeURIComponent(rel));
    if (target !== root && !target.startsWith(root + path.sep)) throw Object.assign(new Error("forbidden"), { status: 403 });
    let data;
    try {
      data = await fs.promises.readFile(target);
    } catch {
      throw Object.assign(new Error("not found"), { status: 404 });
    }
    const headers = {
      "Content-Type": MIME[path.extname(target).toLowerCase()] || "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    if (url.pathname.startsWith("/pdfjs/")) {
      // pdf.js runs in a sandboxed frame (opaque origin), so its own modules,
      // fonts and character maps are cross-origin fetches of these public,
      // static library files. Nothing else on this server allows that.
      headers["Access-Control-Allow-Origin"] = "*";
      headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
      if (url.pathname === "/pdfjs/web/viewer.html") {
        const html = data.toString("utf8");
        if (!html.includes("<head>")) throw new Error("unexpected pdf.js viewer page");
        data = Buffer.from(html.replace("<head>", '<head>\n<script src="/viewers/dist/pdf-host.js"></script>'));
        headers["Content-Length"] = data.length;
        // The frame may load pdf.js's own files and nothing else: no other
        // path on this server, no other host. Inline styles are needed by
        // pdf.js's text and annotation layers.
        const lib = `${this.origin}/pdfjs/`;
        headers["Content-Security-Policy"] =
          `default-src 'none'; script-src ${lib} ${this.origin}/viewers/dist/pdf-host.js 'wasm-unsafe-eval'; ` +
          `style-src ${lib} 'unsafe-inline'; img-src ${lib} blob: data:; font-src ${lib} blob: data:; connect-src ${lib}; ` +
          `base-uri 'none'; form-action 'none'; frame-ancestors ${this.origin}; sandbox allow-scripts`;
      }
    } else if (viewer) {
      // Viewer pages render untrusted content. They are framed with
      // sandbox="allow-scripts" (an opaque origin: no access to the shell,
      // no storage) and may load nothing except their own script and style
      // and in-memory images. No network, no frames, no forms, no eval.
      headers["Content-Security-Policy"] =
        `default-src 'none'; script-src ${this.origin}/viewers/; style-src ${this.origin}/viewers/ 'nonce-NONCE'; ` +
        `img-src blob: data:; base-uri 'none'; form-action 'none'; frame-ancestors ${this.origin}; sandbox allow-scripts`;
      if (target.endsWith(".html")) {
        const nonce = crypto.randomBytes(18).toString("base64");
        data = Buffer.from(data.toString("utf8").replaceAll("__CSP_NONCE__", nonce));
        headers["Content-Length"] = data.length;
        headers["Content-Security-Policy"] = headers["Content-Security-Policy"].replace("NONCE", nonce);
        // The HTML preview keeps a document's inline style attributes (its
        // <style> elements are re-inserted with the nonce). CSS can load
        // nothing here: there is no network permission to load it with.
        if (target.endsWith("html.html")) headers["Content-Security-Policy"] += "; style-src-attr 'unsafe-inline'";
        // The conversion worker rasterises PDFs with pdf.js, so it may load
        // pdf.js's own library files (and nothing else) like the PDF viewer.
        if (target.endsWith("convert.html")) {
          const lib = `${this.origin}/pdfjs/`;
          headers["Content-Security-Policy"] = headers["Content-Security-Policy"]
            .replace("script-src ", `script-src ${lib}build/ 'wasm-unsafe-eval' `)
            .replace("img-src ", `connect-src ${lib}; font-src ${lib} blob: data:; img-src `);
        }
      } else {
        headers["Content-Security-Policy"] = "default-src 'none'";
      }
    } else if (url.pathname.startsWith("/app/")) {
      headers["Content-Security-Policy"] =
        `default-src 'self'; frame-src 'self' ${this.engineOrigin}; img-src 'self' data:; ` +
        "style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'";
    }
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : data);
  }

  // ----------------------------------------------------------- WOPI ----

  async handleWopi(req, res) {
    const url = new URL(req.url, "http://wopi.invalid");
    if (process.env.LOCALSTUDIO_DEBUG) {
      console.error(`[wopi] ${req.method} ${url.pathname} override=${req.headers["x-wopi-override"] || "-"}`);
    }
    const match = /^\/wopi\/files\/([0-9a-f]{24})(\/contents)?$/.exec(url.pathname);
    const entry = match && this.files.get(match[1]);
    const auth = req.headers.authorization || "";
    const token = url.searchParams.get("access_token") || (auth.startsWith("Bearer ") ? auth.slice(7) : "");
    if (!entry || !tokensEqual(token, entry.token)) throw Object.assign(new Error("unauthorized"), { status: 401 });
    const json = (status, body) => {
      const data = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": data.length });
      res.end(data);
    };

    if (match[2] && req.method === "GET") {
      const data = await fs.promises.readFile(entry.path);
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
      res.end(data);
      return;
    }
    if (match[2] && req.method === "POST") {
      return this.putFile(entry, req, json);
    }
    if (req.method === "GET") {
      return json(200, this.checkFileInfo(entry));
    }
    if (req.method === "POST") {
      const override = String(req.headers["x-wopi-override"] || "").toUpperCase();
      if (override === "PUT_RELATIVE") return this.putRelative(entry, req, json);
      return json(200, {}); // LOCK / UNLOCK / REFRESH_LOCK: single user, nothing to do
    }
    throw Object.assign(new Error("method"), { status: 405 });
  }

  checkFileInfo(entry) {
    const stat = fs.statSync(entry.path);
    let writable = true;
    try {
      fs.accessSync(entry.path, fs.constants.W_OK);
      fs.accessSync(path.dirname(entry.path), fs.constants.W_OK);
    } catch {
      writable = false;
    }
    return {
      BaseFileName: entry.name,
      Size: stat.size,
      Version: String(stat.mtimeMs),
      LastModifiedTime: stat.mtime.toISOString(),
      OwnerId: "local",
      UserId: "local",
      UserFriendlyName: os.userInfo().username,
      UserCanWrite: writable,
      UserCanNotWriteRelative: false,
      SupportsUpdate: true,
      SupportsLocks: false,
      SupportsRename: false,
      PostMessageOrigin: this.origin,
      HideUserList: "desktop,tablet,mobile",
      EnableOwnerTermination: false,
      DisablePrint: false,
      DisableExport: false,
      EnableShare: false,
      IsAnonymousUser: false,
    };
  }

  async putFile(entry, req, json) {
    const body = await readBody(req, MAX_UPLOAD);
    const flag = (name) => String(req.headers[name] || "").toLowerCase() === "true";
    // Desktop semantics: the file on disk changes only when the user saves.
    // The engine also saves on timers and when a document is closed; those
    // writes are acknowledged but not applied.
    if (flag("x-cool-wopi-isautosave") || (flag("x-cool-wopi-isexitsave") && entry.discardExitSave) || entry.closed) {
      return json(200, { LastModifiedTime: fs.statSync(entry.path).mtime.toISOString() });
    }
    const expected = req.headers["x-cool-wopi-timestamp"];
    const changed = Boolean(expected) && expected !== fs.statSync(entry.path).mtime.toISOString();
    if (body.length === 0) throw Object.assign(new Error("refusing to save an empty document"), { status: 400 });
    const result = this.commit(entry, body, { changed, force: entry.allowOverwrite });
    if (result.conflict) {
      // File changed on disk since the engine loaded it: let the editor ask.
      entry.allowOverwrite = true;
      return json(409, { COOLStatusCode: 1010 });
    }
    entry.allowOverwrite = false;
    json(200, { LastModifiedTime: result.mtime.toISOString() });
  }

  /**
   * The one place a user's file is overwritten, for the engine and for the
   * built-in editors alike: refuse if the file changed on disk (unless
   * forced), back up the current file once per session, write atomically,
   * then verify the result in the background.
   */
  commit(entry, body, { changed, force }) {
    if (changed && !force) return { conflict: true };
    if (!entry.backupPath) entry.backupPath = this.backup(entry.path);
    atomicWrite(entry.path, body);
    const stat = fs.statSync(entry.path);
    entry.loadedMtimeMs = stat.mtimeMs;
    this.verifyAfterSave(entry, body);
    return { conflict: false, mtime: stat.mtime };
  }

  /** Save from a built-in editor (text/Markdown). */
  saveBytes(id, body, force) {
    const entry = this.files.get(id);
    if (!entry || entry.closed) return { ok: false, error: "The document is no longer open." };
    if (!["text", "pdf"].includes(entry.kind)) return { ok: false, error: "This document type cannot be saved here." };
    if (entry.meta?.readOnly) return { ok: false, error: "This document is read-only." };
    if (body.length > MAX_UPLOAD) return { ok: false, error: "The document is too large to save." };
    let stat;
    try {
      stat = fs.statSync(entry.path);
    } catch {
      stat = null; // deleted or moved: recreate it, there is nothing to conflict with
    }
    const changed = Boolean(stat) && entry.loadedMtimeMs !== null && stat.mtimeMs !== entry.loadedMtimeMs;
    try {
      const result = this.commit(entry, body, { changed, force: Boolean(force) });
      return result.conflict ? { ok: false, conflict: true } : { ok: true };
    } catch (err) {
      return { ok: false, error: `The file could not be written (${err.code || err.message}).` };
    }
  }

  /** Write a copy to a new path chosen by the user ("Save As" from a built-in editor). */
  saveCopy(id, body, target) {
    const entry = this.files.get(id);
    if (!entry || entry.closed) return { ok: false, error: "The document is no longer open." };
    if (!["text", "pdf"].includes(entry.kind)) return { ok: false, error: "This document type cannot be saved here." };
    try {
      atomicWrite(target, body);
    } catch (err) {
      return { ok: false, error: `The file could not be written (${err.code || err.message}).` };
    }
    return { ok: true, path: target };
  }

  backup(filePath) {
    try {
      fs.mkdirSync(this.backupsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dest = path.join(this.backupsDir, `${stamp}__${path.basename(filePath)}`);
      fs.copyFileSync(filePath, dest);
      const all = fs.readdirSync(this.backupsDir).sort();
      for (const old of all.slice(0, Math.max(0, all.length - MAX_BACKUPS))) {
        fs.rmSync(path.join(this.backupsDir, old), { force: true });
      }
      return dest;
    } catch (err) {
      console.error("[server] backup failed:", err.message);
      return null;
    }
  }

  async verifyAfterSave(entry, body) {
    const payload = { id: entry.id, path: entry.path, backupPath: entry.backupPath, verified: false, losses: [] };
    const legacyExt = path.extname(entry.name).slice(1).toLowerCase();
    try {
      if (entry.kind === "text") {
        // Text: the bytes written are exactly the editor's; confirm that what
        // is on disk is still text and kept its encoding and line endings.
        const result = await this.inspect(body, path.extname(entry.name).slice(1));
        if (!result.ok) {
          payload.error = `The saved file did not pass validation: ${result.error}`;
        } else {
          payload.verified = true;
          payload.losses = compareTextMeta(entry.meta, result.meta);
        }
      } else if (LEGACY_TO_OOXML[legacyExt] && this.convert && entry.backupPath) {
        // Legacy binary formats cannot be inspected directly. Convert the
        // file as it was before the first save, and the file just written,
        // to their OOXML equivalents and compare those.
        const ooxml = LEGACY_TO_OOXML[legacyExt];
        const fingerprintOf = async (bytes) => {
          const converted = await this.convert(bytes, `compare.${legacyExt}`, ooxml);
          const result = await this.inspect(converted, ooxml);
          return result.ok ? result.fingerprint : null;
        };
        entry.legacyBaseline ??= await fingerprintOf(await fs.promises.readFile(entry.backupPath));
        const after = await fingerprintOf(body);
        if (entry.legacyBaseline && after) {
          payload.verified = true;
          payload.viaConversion = true;
          payload.losses = compareFingerprints(entry.legacyBaseline, after);
        }
      } else if (entry.kind === "pdf") {
        // No content comparison for PDF: confirm only that a PDF was written.
        const result = await this.inspect(body, "pdf");
        if (!result.ok) payload.error = `The saved file did not pass validation: ${result.error}`;
      } else if (entry.baseline) {
        const result = await this.inspect(body, path.extname(entry.name).slice(1));
        if (!result.ok) {
          payload.error = `The saved file did not pass validation: ${result.error}`;
        } else if (result.fingerprint) {
          payload.verified = true;
          payload.losses = compareFingerprints(entry.baseline, result.fingerprint);
        }
      }
    } catch (err) {
      payload.error = `Verification failed: ${err.message}`;
    }
    this.emit("file-saved", payload);
  }

  async putRelative(entry, req, json) {
    const body = await readBody(req, MAX_UPLOAD);
    if (body.length === 0) throw Object.assign(new Error("empty document"), { status: 400 });
    const pending = entry.pending;
    entry.pending = null;
    let target;
    if (pending) {
      target = pending.path;
    } else {
      // "Save as" started from inside the editor: keep it next to the original.
      const suggested = decodeUtf7(req.headers["x-wopi-suggestedtarget"] || req.headers["x-wopi-relativetarget"]);
      const stem = path.basename(entry.path, path.extname(entry.path));
      let name = path.basename(suggested.replace(/\\/g, "/")) || `${stem}-copy${path.extname(entry.path)}`;
      if (name.startsWith(".")) name = stem + name;
      target = path.join(path.dirname(entry.path), name);
      for (let i = 1; fs.existsSync(target); i++) {
        const ext = path.extname(name);
        target = path.join(path.dirname(entry.path), `${path.basename(name, ext)} (${i})${ext}`);
      }
    }
    atomicWrite(target, body);
    const mode = pending?.mode || (path.extname(target).toLowerCase() === path.extname(entry.path).toLowerCase() ? "saveas" : "export");
    this.emit("file-saved-as", { id: entry.id, path: target, mode });
    json(200, {
      Name: path.basename(target),
      Url: `${this.wopiBaseInside}/wopi/files/${entry.id}?access_token=${entry.token}`,
    });
  }
}

module.exports = { LocalServer, decodeUtf7, atomicWrite };
