// Worker thread: runs file validation and fingerprinting off the main thread,
// so a large or hostile file can never stall the UI or the WOPI host.
"use strict";

const { parentPort } = require("node:worker_threads");
const { inspectBuffer, inspectFile } = require("./inspect.js");

parentPort.on("message", ({ seq, op, filePath, buffer, ext }) => {
  let result;
  try {
    result = op === "file" ? inspectFile(filePath) : inspectBuffer(Buffer.from(buffer), ext);
  } catch (err) {
    result = { ok: false, error: `The file could not be checked (${err.message}).` };
  }
  parentPort.postMessage({ seq, result });
});
