// Promise wrapper around the inspection worker thread.
"use strict";

const path = require("node:path");
const { Worker } = require("node:worker_threads");

const TIMEOUT_MS = 60_000;

class Inspector {
  constructor() {
    this.seq = 0;
    this.waiting = new Map();
    this.spawn();
  }

  spawn() {
    this.worker = new Worker(path.join(__dirname, "worker.js"), {
      resourceLimits: { maxOldGenerationSizeMb: 2048 },
    });
    this.worker.on("message", ({ seq, result }) => this.settle(seq, result));
    this.worker.on("error", (err) => this.failAll(`The file checker crashed (${err.message}).`));
    this.worker.on("exit", (code) => {
      if (code !== 0) this.failAll("The file checker stopped unexpectedly.");
      if (!this.closed) this.spawn();
    });
  }

  settle(seq, result) {
    const entry = this.waiting.get(seq);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.waiting.delete(seq);
    entry.resolve(result);
  }

  failAll(message) {
    for (const seq of [...this.waiting.keys()]) this.settle(seq, { ok: false, error: message });
  }

  request(message, transfer) {
    return new Promise((resolve) => {
      const seq = ++this.seq;
      const timer = setTimeout(() => {
        // A file that takes this long to check is treated as hostile.
        this.settle(seq, { ok: false, error: "Checking the file took too long; it was blocked." });
        this.worker.terminate();
      }, TIMEOUT_MS);
      this.waiting.set(seq, { resolve, timer });
      this.worker.postMessage({ seq, ...message }, transfer);
    });
  }

  /** Validate a file on disk. */
  file(filePath) {
    return this.request({ op: "file", filePath });
  }

  /** Validate bytes the engine just produced (copied, so the caller keeps its buffer). */
  buffer(buf, ext) {
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return this.request({ op: "buffer", buffer: copy.buffer, ext }, [copy.buffer]);
  }

  close() {
    this.closed = true;
    return this.worker.terminate();
  }
}

module.exports = { Inspector };
