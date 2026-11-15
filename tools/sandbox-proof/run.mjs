#!/usr/bin/env node
// Sandbox proof kit runner.
//
// Opens benign "canary" documents — files that ask the application to
// contact a web address — in LocalStudio and in uncontained controls, and
// reports which requests actually arrived at a listener on this machine.
//
//   node tools/sandbox-proof/run.mjs            # headless
//   node tools/sandbox-proof/run.mjs --show     # visible windows, slower (for recording)
//
// Exit status: 0 when LocalStudio made no request and at least one control
// did; 1 otherwise.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const appDir = path.join(repo, "app");
const { _electron } = await import(path.join(appDir, "node_modules/playwright/index.mjs"));
const { electronArgs, sandboxUsable } = await import(path.join(appDir, "scripts/run.mjs"));

const show = process.argv.includes("--show");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, show ? ms * 2 : ms));
const say = (text = "") => process.stdout.write(`${text}\n`);

// ------------------------------------------------------------ listener ----

let subject = "idle";
const hits = [];
const listener = http.createServer((req, res) => {
  hits.push({ subject, path: req.url, method: req.method });
  say(`      ↳ request received: ${req.method} ${req.url}`);
  res.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
  res.end("canary");
});
await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
const port = listener.address().port;
const hitsFor = (name) => hits.filter((hit) => hit.subject === name);

// ------------------------------------------------------------- canaries ----

const work = fs.mkdtempSync(path.join(os.homedir(), ".cache", "ls-proof-"));
const canaryDir = path.join(work, "canaries");
execFileSync("uv", ["run", "python", path.join(here, "make_canaries.py"), "--port", String(port), "--out", canaryDir], { cwd: repo, stdio: "ignore" });
const canaries = fs.readdirSync(canaryDir).sort().map((name) => path.join(canaryDir, name));
say(`Listener: http://127.0.0.1:${port}   Canaries: ${canaries.map((c) => path.basename(c)).join(", ")}\n`);

const results = [];
async function measure(name, description, run) {
  subject = name;
  say(`▶ ${description}`);
  let note = "";
  try {
    note = (await run()) || "";
  } catch (err) {
    note = `could not run: ${err.message.split("\n")[0]}`;
  }
  await pause(1200);
  const received = hitsFor(name);
  results.push({ name, description, requests: received.length, paths: [...new Set(received.map((h) => h.path))].sort(), note });
  say(`    ${received.length} request${received.length === 1 ? "" : "s"}${note ? ` (${note})` : ""}\n`);
  subject = "idle";
}

// -------------------------------------------------------------- controls ----

await measure("self-check", "Control 1 — the listener itself (one direct request)", async () => {
  await fetch(`http://127.0.0.1:${port}/self-check`);
});

await measure("plain-browser", "Control 2 — an ordinary browser window opening canary.html and canary.svg", async () => {
  const electron = (await import(path.join(appDir, "node_modules/electron/index.js"))).default;
  const args = [path.join(here, "control-browser.cjs"), path.join(canaryDir, "canary.html"), path.join(canaryDir, "canary.svg")];
  if (!sandboxUsable()) args.unshift("--no-sandbox");
  if (!show) args.unshift("--ozone-platform=headless");
  spawnSync(electron, args, { stdio: "ignore", timeout: 60_000, env: { ...process.env, SANDBOX_PROOF_SHOW: show ? "1" : "0" } });
});

const soffice = ["soffice", "libreoffice"].map((cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).stdout.toString().trim()).find(Boolean);
if (soffice) {
  await measure("stock-libreoffice", `Control 3 — stock LibreOffice (${soffice}) rendering each canary`, async () => {
    const profile = `file://${path.join(work, "lo-profile")}`;
    for (const file of canaries.filter((c) => /\.(docx|xlsx|odt|html|svg|pdf)$/.test(c))) {
      spawnSync(soffice, [`-env:UserInstallation=${profile}`, "--headless", "--convert-to", "pdf", "--outdir", path.join(work, "lo-out"), file], { stdio: "ignore", timeout: 90_000 });
    }
  });
} else {
  results.push({ name: "stock-libreoffice", description: "Control 3 — stock LibreOffice", requests: null, paths: [], note: "not installed; install LibreOffice to include this control" });
  say("▶ Control 3 — stock LibreOffice: not installed, skipped\n");
}

// ----------------------------------------------------------- LocalStudio ----

const userData = path.join(work, "data");
const app = await _electron.launch({
  args: electronArgs(show ? [] : ["--ozone-platform=headless"]),
  cwd: appDir,
  env: { ...process.env, LOCALSTUDIO_TEST: "1", LOCALSTUDIO_USER_DATA: userData, ...(show ? { LOCALSTUDIO_SHOW: "1" } : {}) },
  timeout: 60_000,
});
const page = await app.firstWindow();
await page.waitForFunction(() => window.lsTest && window.lsTest.snapshot().engine.state !== "starting", null, { timeout: 150_000 });
const engineState = await page.evaluate(() => window.lsTest.snapshot().engine.state);

for (const file of canaries) {
  const name = path.basename(file);
  await measure(`localstudio-open:${name}`, `LocalStudio — opening ${name}`, async () => {
    const opened = await page.evaluate((p) => window.lsTest.openPath(p), file);
    if (!opened.ok) return `blocked before opening: ${opened.error}`;
    await page.waitForFunction((id) => {
      const tab = window.lsTest.snapshot().tabs.find((t) => t.id === id);
      return tab && (tab.loaded || tab.failed);
    }, opened.id, { timeout: 90_000 });
    await pause(2500);
    // Click in the middle of the document, as a curious reader would.
    const box = await page.locator("#stage").boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
    await pause(1500);
    const tab = await page.evaluate((id) => window.lsTest.snapshot().tabs.find((t) => t.id === id), opened.id);
    await page.evaluate((id) => window.lsTest.closeTab(id, "discard"), opened.id);
    return tab.failed ? `shown as failed: ${tab.error}` : "opened and displayed";
  });
}

const convertible = canaries.filter((c) => /\.(docx|xlsx|odt|html|md)$/.test(c));
await measure("localstudio-convert", `LocalStudio — converting ${convertible.map((c) => path.basename(c)).join(", ")} to PDF`, async () => {
  const outDir = path.join(work, "converted");
  fs.mkdirSync(outDir);
  await page.evaluate(() => window.lsTest.activate("convert"));
  await page.evaluate((files) => window.lsTest.convert.addFiles(files), convertible);
  await page.evaluate((dir) => window.lsTest.convert.setOutDir(dir), outDir);
  await page.evaluate(() => window.lsTest.convert.setTarget("all", "pdf"));
  let run = await page.evaluate(() => window.lsTest.convert.start());
  if (!run.started) run = await page.evaluate(() => window.lsTest.convert.start());
  await pause(1500);
  const done = (run.results || []).filter((r) => r.status === "done").length;
  return `${done} of ${convertible.length} converted`;
});
await app.close();
listener.close();

// ---------------------------------------------------------------- report ----

const local = results.filter((r) => r.name.startsWith("localstudio"));
const localRequests = local.reduce((sum, r) => sum + r.requests, 0);
const controlRequests = results.filter((r) => ["plain-browser", "stock-libreoffice"].includes(r.name)).reduce((sum, r) => sum + (r.requests || 0), 0);

say("─".repeat(78));
say("RESULT");
for (const r of results) {
  const count = r.requests === null ? "skipped" : `${r.requests} request${r.requests === 1 ? "" : "s"}`;
  say(`  ${count.padEnd(12)} ${r.description}`);
  for (const p of r.paths.slice(0, 12)) say(`               ${p}`);
}
say("─".repeat(78));
say(`Uncontained controls made ${controlRequests} request${controlRequests === 1 ? "" : "s"}; LocalStudio made ${localRequests}. (Engine state: ${engineState}.)`);
const verdict = localRequests === 0 && controlRequests > 0;
say(verdict ? "PASS: the canaries are live, and LocalStudio let none of them out." : localRequests ? "FAIL: LocalStudio let a request out." : "INCONCLUSIVE: no control produced a request, so this run proves nothing.");

const report = { date: new Date().toISOString(), port, engineState, verdict, controlRequests, localRequests, results };
fs.writeFileSync(path.join(here, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
say(`Report written to tools/sandbox-proof/report.json`);
if (!process.argv.includes("--keep")) fs.rmSync(work, { recursive: true, force: true });
process.exit(verdict ? 0 : 1);
