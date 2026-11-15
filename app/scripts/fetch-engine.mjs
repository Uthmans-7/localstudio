#!/usr/bin/env node
// Download, verify and unpack the pinned office engine and pdf.js viewer.
//
// Everything is pinned by SHA-256 in engine.lock.json. Nothing here needs
// root: the engine's .deb packages are unpacked with `dpkg-deb -x` into
// app/engine/, and pdf.js into app/vendor/pdfjs/. After this step the app
// never touches the network again.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(fs.readFileSync(path.join(appDir, "engine.lock.json"), "utf8"));
const cacheDir = path.join(appDir, ".cache");
const engineDir = path.join(appDir, "engine");
const pdfjsDir = path.join(appDir, "vendor", "pdfjs");

function sha256(file) {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buf = Buffer.allocUnsafe(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length)) > 0) hash.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return hash.digest("hex");
}

async function download(url, dest, expected) {
  if (fs.existsSync(dest) && sha256(dest) === expected) return;
  process.stdout.write(`  fetching ${path.basename(dest)} ... `);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  fs.writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
  const actual = sha256(`${dest}.part`);
  if (actual !== expected) {
    fs.rmSync(`${dest}.part`);
    throw new Error(`checksum mismatch for ${url}\n  expected ${expected}\n  actual   ${actual}`);
  }
  fs.renameSync(`${dest}.part`, dest);
  console.log("ok");
}

function have(cmd) {
  try {
    execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function fetchEngine() {
  const marker = path.join(engineDir, "VERSION");
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === lock.engine.version) {
    console.log(`engine ${lock.engine.version} already present`);
    return;
  }
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("the bundled engine is currently available for Linux x86-64 only");
  }
  if (!have("dpkg-deb")) throw new Error("dpkg-deb is required to unpack the engine");
  console.log(`engine: ${lock.engine.name} ${lock.engine.version}`);
  fs.mkdirSync(cacheDir, { recursive: true });
  for (const pkg of lock.engine.packages) {
    await download(lock.engine.baseUrl + pkg.file, path.join(cacheDir, pkg.file), pkg.sha256);
  }
  fs.rmSync(engineDir, { recursive: true, force: true });
  fs.mkdirSync(engineDir, { recursive: true });
  for (const pkg of lock.engine.packages) {
    execFileSync("dpkg-deb", ["-x", path.join(cacheDir, pkg.file), engineDir]);
  }
  fs.writeFileSync(marker, `${lock.engine.version}\n`);
  console.log(`engine unpacked into ${path.relative(appDir, engineDir)}/`);
}

async function fetchPdfjs() {
  const marker = path.join(pdfjsDir, "VERSION");
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === lock.pdfjs.version) {
    console.log(`pdf.js ${lock.pdfjs.version} already present`);
    return;
  }
  if (!have("unzip")) throw new Error("unzip is required to unpack pdf.js");
  fs.mkdirSync(cacheDir, { recursive: true });
  const zip = path.join(cacheDir, `pdfjs-${lock.pdfjs.version}.zip`);
  await download(lock.pdfjs.url, zip, lock.pdfjs.sha256);
  fs.rmSync(pdfjsDir, { recursive: true, force: true });
  fs.mkdirSync(pdfjsDir, { recursive: true });
  execFileSync("unzip", ["-q", "-o", zip, "-x", "*.map", "-d", pdfjsDir]);
  // The demo document is not needed and must not be loaded by default.
  fs.rmSync(path.join(pdfjsDir, "web", "compressed.tracemonkey-pldi-09.pdf"), { force: true });
  fs.writeFileSync(marker, `${lock.pdfjs.version}\n`);
  console.log(`pdf.js unpacked into ${path.relative(appDir, pdfjsDir)}/`);
}

try {
  // --pdfjs-only: for CI and for trying the viewers without the 286 MB engine.
  if (!process.argv.includes("--pdfjs-only")) await fetchEngine();
  await fetchPdfjs();
} catch (err) {
  console.error(`fetch-engine failed: ${err.message}`);
  process.exit(1);
}
