// Shared helpers for the end-to-end tests: one app instance per test file,
// working on copies of the corpus so originals are never modified.
import { _electron, expect, test as base } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { electronArgs } from "../scripts/run.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const corpus = path.join(repoRoot, "test-files");
export const outRoot = path.join(repoRoot, "test-out");

export function corpusFiles(folder) {
  return fs
    .readdirSync(path.join(corpus, folder))
    .filter((name) => !name.endsWith(".png"))
    .sort()
    .map((name) => path.join(corpus, folder, name));
}

export const test = base.extend({
  ctx: [
    async ({}, use) => {
      // Short path: the engine's Unix sockets live below it.
      const base = fs.mkdtempSync(path.join(os.homedir(), ".cache", "ls-e2e-"));
      const work = path.join(base, "work");
      fs.mkdirSync(work, { recursive: true });
      const headless = process.env.LOCALSTUDIO_SHOW === "1" ? [] : ["--ozone-platform=headless"];
      const app = await _electron.launch({
        args: electronArgs(headless),
        env: {
          ...process.env,
          LOCALSTUDIO_TEST: "1",
          LOCALSTUDIO_USER_DATA: path.join(base, "data"),
          LOCALSTUDIO_TEST_DOWNLOADS: work,
        },
        timeout: 60_000,
      });
      const page = await app.firstWindow();
      await page.waitForFunction(() => window.lsTest, null, { timeout: 30_000 });
      await page.waitForFunction(() => window.lsTest.snapshot().engine.state !== "starting", null, { timeout: 150_000 });
      const ctx = { app, page, work, base, userData: path.join(base, "data") };
      await use(ctx);
      await app.close().catch(() => {});
      fs.rmSync(base, { recursive: true, force: true });
    },
    { scope: "worker" },
  ],
});

export { expect };

/** Copy a corpus file into the scratch directory and return the copy's path. */
export function workCopy(ctx, source, name = path.basename(source)) {
  const dest = path.join(ctx.work, name);
  fs.copyFileSync(source, dest);
  return dest;
}

export const snapshot = (ctx) => ctx.page.evaluate(() => window.lsTest.snapshot());

export async function tabState(ctx, id) {
  return (await snapshot(ctx)).tabs.find((t) => t.id === id);
}

/** Open a file and wait until it is loaded or has failed. */
export async function open(ctx, filePath, timeout = 150_000) {
  const result = await ctx.page.evaluate((p) => window.lsTest.openPath(p), filePath);
  if (!result.ok) return { result, tab: null };
  const deadline = Date.now() + timeout;
  for (;;) {
    const tab = await tabState(ctx, result.id);
    if (tab.loaded || tab.failed) return { result, tab };
    if (Date.now() > deadline) throw new Error(`timed out opening ${filePath}`);
    // Text formats (CSV, TXT) make the engine ask for import options, exactly
    // as a user would see; accept the detected defaults.
    await clickInEditor(ctx, result.id, ".jsdialog-window #ok-button");
    await ctx.page.waitForTimeout(250);
  }
}

/** Click a visible element inside a document's editor frame, as a user would. */
export async function clickInEditor(ctx, id, selector) {
  const frame = ctx.page.frames().find((f) => f.url().includes(id));
  if (!frame) return false;
  return frame
    .evaluate((sel) => {
      const node = document.querySelector(sel);
      if (!node || !node.offsetParent) return false;
      node.click();
      return true;
    }, selector)
    .catch(() => false);
}

async function editorPermission(ctx, id) {
  const frame = ctx.page.frames().find((f) => f.url().includes(id));
  return frame?.evaluate(() => window.app?.map?._permission).catch(() => null);
}

/**
 * CSV and TXT open read-only in the engine, with an Edit button and a
 * "this format cannot store formatting" confirmation. Go through both.
 */
export async function enterEditMode(ctx, id) {
  const deadline = Date.now() + 30_000;
  while ((await editorPermission(ctx, id)) !== "edit") {
    if (Date.now() > deadline) throw new Error("could not switch the document to edit mode");
    const frame = ctx.page.frames().find((f) => f.url().includes(id));
    await frame?.evaluate(() => document.querySelector("#mobile-edit-button")?.click()).catch(() => {});
    await ctx.page.waitForTimeout(300);
    await clickInEditor(ctx, id, "#modal-dialog-switch-to-edit-mode-modal-nobutton-button");
    await ctx.page.waitForTimeout(300);
  }
}

/** Export through the app; confirms the engine's PDF options dialog. */
export async function exportPdf(ctx, id, target, timeout = 90_000) {
  const chosen = await ctx.page.evaluate(([i, t]) => window.lsTest.saveAs(i, "export", t), [id, target]);
  expect(chosen.ok, JSON.stringify(chosen)).toBe(true);
  const deadline = Date.now() + timeout;
  while (!(fs.existsSync(target) && fs.statSync(target).size > 0)) {
    if (Date.now() > deadline) throw new Error(`timed out exporting ${target}`);
    await clickInEditor(ctx, id, ".jsdialog-window #ok-button");
    await ctx.page.waitForTimeout(250);
  }
}

export const close = (ctx, id, mode = "discard") =>
  ctx.page.evaluate(([i, m]) => window.lsTest.closeTab(i, m), [id, mode]);

export async function waitFor(ctx, id, predicateSource, timeout = 60_000) {
  // Evaluated here, not in the page: the app's CSP forbids eval there.
  const predicate = new Function("tab", `return (${predicateSource})`);
  const deadline = Date.now() + timeout;
  for (;;) {
    const tab = await tabState(ctx, id);
    if (tab && predicate(tab)) return tab;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${predicateSource}`);
    await ctx.page.waitForTimeout(150);
  }
}

export const uno = (ctx, id, command, args) =>
  ctx.page.evaluate(([i, c, a]) => window.lsTest.uno(i, c, a), [id, command, args]);

export const str = (value) => ({ type: "string", value });

/** Make one real edit through the engine, appropriate to the document type. */
export async function edit(ctx, id, filePath, marker = "LS-EDIT-MARKER") {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (["csv", "tsv"].includes(ext)) await enterEditMode(ctx, id);
  if (["xlsx", "xlsm", "xls", "xlsb", "ods", "csv", "tsv"].includes(ext)) {
    await uno(ctx, id, ".uno:GoToCell", { ToPoint: str("$Z$1") });
    await uno(ctx, id, ".uno:EnterString", { StringName: str(marker) });
  } else if (["pptx", "ppt", "odp"].includes(ext)) {
    await uno(ctx, id, ".uno:InsertPage");
  } else {
    await uno(ctx, id, ".uno:InsertText", { Text: str(marker) });
  }
  return waitFor(ctx, id, "tab.dirty");
}

/** Save through the app and return the verification payload. */
export async function save(ctx, id) {
  const result = await ctx.page.evaluate((i) => window.lsTest.save(i), id);
  expect(result.ok, `save failed: ${JSON.stringify(result)}`).toBe(true);
  return result;
}

export function keep(sub, filePath, name = path.basename(filePath)) {
  const dir = path.join(outRoot, sub);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(filePath, path.join(dir, name));
}

// ------------------------------------------------ built-in viewers ----

/** The Playwright frame of a tab's sandboxed viewer. */
export async function viewerFrame(ctx, id) {
  const handle = await ctx.page.evaluateHandle((i) => window.lsTest.frameOf(i), id);
  const element = handle.asElement();
  const frame = await element.contentFrame();
  // A frame in a freshly started process needs a moment before the browser
  // routes mouse input into it; wait until a pointer movement arrives.
  const box = await element.boundingBox();
  await frame.evaluate(() => {
    if (window.__inputReady !== undefined) return;
    window.__inputReady = false;
    document.addEventListener("mousemove", () => (window.__inputReady = true), { capture: true, once: true });
  });
  for (let i = 0; box && i < 100; i++) {
    await ctx.page.mouse.move(box.x + box.width / 2 + (i % 5), box.y + box.height / 2 + (i % 3));
    if (await frame.evaluate(() => window.__inputReady)) break;
    await ctx.page.waitForTimeout(50);
  }
  await handle.dispose();
  return frame;
}

/** Queue answers for the app's confirmation dialogs (0 = first button). */
export const answerDialogs = (ctx, answers) => ctx.page.evaluate((a) => window.lsTest.answerDialogs(a), answers);

/** Confirmation dialogs shown since the last call. */
export const dialogLog = (ctx) => ctx.page.evaluate(() => window.lsTest.dialogLog());

/** Run the app's Save for a tab and return its result without asserting. */
export const trySave = (ctx, id) => ctx.page.evaluate((i) => window.lsTest.save(i), id);

/** Count requests to a throwaway local HTTP listener; nothing in the app may ever reach it. */
export async function trap() {
  const http = await import("node:http");
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.end("x");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, hits, close: () => new Promise((resolve) => server.close(resolve)) };
}
