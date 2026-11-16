// Captures the README screenshots from a real session of the app.
//
//   cd app && npm run screenshots
//
// Uses copies of the test corpus in a temporary directory (originals are
// never touched) and a throwaway profile, forces the light theme, and writes
// docs/screenshots/*.png. sandbox-proof.png renders the real output of
// tools/sandbox-proof/run.mjs, which this script runs first.
import { _electron, chromium } from "@playwright/test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { electronArgs } from "./run.mjs";
import { corpus, edit, exportPdf, open, repoRoot, save, viewerFrame, waitFor } from "../tests/helpers.mjs";

const outDir = path.join(repoRoot, "docs", "screenshots");
const only = process.argv.slice(2);
const wanted = (name) => only.length === 0 || only.includes(name);

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  if (wanted("sandbox-proof")) await sandboxProof();
  const appShots = ["editor-docx", "save-report", "markdown", "pdf", "convert", "home"];
  if (appShots.some(wanted)) await appScreens();
}

// ------------------------------------------------------------ the app ----

async function appScreens() {
  // Short path: the engine's Unix sockets live below it.
  const base = fs.mkdtempSync(path.join(os.homedir(), ".cache", "ls-shots-"));
  // Documents live apart from the profile so the paths shown on screen do
  // not include the user's home directory.
  const docs = fs.mkdtempSync(path.join(os.tmpdir(), "localstudio-demo-"));
  const work = path.join(docs, "Documents");
  fs.mkdirSync(work, { recursive: true });
  const copy = (rel, name = path.basename(rel)) => {
    const dest = path.join(work, name);
    fs.copyFileSync(path.join(corpus, rel), dest);
    return dest;
  };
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
  let page;
  try {
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = "light";
    });
    page = await app.firstWindow();
    // A headless window does not take the size main.js asks for.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1400, 900));
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.waitForFunction(() => window.lsTest, null, { timeout: 30_000 });
    await page.waitForFunction(() => window.lsTest.snapshot().engine.state === "ready", null, { timeout: 150_000 });
    const ctx = { app, page, work, base };
    const shot = async (name) => {
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(outDir, `${name}.png`) });
      console.log(`  wrote docs/screenshots/${name}.png`);
    };
    const opened = async (file) => {
      const { result, tab } = await open(ctx, file);
      if (!result.ok || tab.failed) throw new Error(`could not open ${file}: ${result.error || tab.error}`);
      if (tab.kind === "office") await closeWelcome(page);
      return result.id;
    };

    // A Word document in the editor. Office tiles arrive after "loaded".
    const report = copy("generated/complex.docx", "Quarterly report.docx");
    if (wanted("editor-docx") || wanted("pdf") || wanted("home")) {
      const id = await opened(report);
      await page.waitForTimeout(5000);
      if (wanted("editor-docx")) await shot("editor-docx");
      // Used for the PDF screenshot: a real multi-element page.
      await exportPdf(ctx, id, path.join(work, "Quarterly report.pdf"));
      await page.evaluate((i) => window.lsTest.closeTab(i, "discard"), id);
    }

    // A PDF with a free-text annotation, added as a user does. Captured
    // straight after the export: in a headless window, a pdf.js frame
    // opened after other documents may never finish its first render
    // (it waits for animation frames); a visible window does not stall.
    if (wanted("pdf") || wanted("home")) {
      const id = await opened(path.join(work, "Quarterly report.pdf"));
      const frame = await viewerFrame(ctx, id);
      // pdf.js marks a page data-loaded once it has finished drawing it; the
      // annotation tools are enabled only after that.
      const rendered = () => frame.locator('.page[data-loaded="true"]').first().waitFor({ timeout: 60_000 });
      await rendered();
      // The thumbnail sidebar opens by default; give the page the room. Done
      // after the first render: resizing mid-render can leave it unfinished.
      await frame.evaluate(() => {
        const toggle = document.getElementById("viewsManagerToggleButton");
        if (toggle?.getAttribute("aria-expanded") === "true") toggle.click();
      });
      await page.waitForTimeout(800);
      await rendered();
      await frame.locator("#editorFreeTextButton:not([disabled])").waitFor({ timeout: 60_000 });
      await page.waitForTimeout(800);
      await frame.locator("#editorFreeTextButton").click({ timeout: 60_000 });
      const box = await frame.locator(".page").first().boundingBox();
      await page.mouse.click(box.x + box.width * 0.55, box.y + 70);
      await page.keyboard.type("Checked — figures match the ledger.");
      await page.keyboard.press("Escape");
      await waitFor(ctx, id, "tab.dirty");
      await frame.locator("#editorNone, #editorFreeTextButton").first().click().catch(() => {});
      if (wanted("pdf")) await shot("pdf");
      await page.evaluate((i) => window.lsTest.closeTab(i, "discard"), id);
    }

    // A save the engine could not reproduce exactly: the loss report banner.
    if (wanted("save-report") || wanted("home")) {
      const file = copy("real/chartex.docx", "Charts.docx");
      const id = await opened(file);
      await page.waitForTimeout(3000);
      await edit(ctx, id, file, " ");
      await save(ctx, id);
      await waitFor(ctx, id, "tab.banners.some((b) => b.kind === 'warn')");
      await page.waitForTimeout(3000);
      if (wanted("save-report")) await shot("save-report");
      await page.evaluate((i) => window.lsTest.closeTab(i, "discard"), id);
    }

    // Markdown opens in split view.
    if (wanted("markdown") || wanted("home")) {
      const md = path.join(work, "Release notes.md");
      fs.writeFileSync(md, MARKDOWN);
      const id = await opened(md);
      await viewerFrame(ctx, id);
      if (wanted("markdown")) await shot("markdown");
      await page.evaluate((i) => window.lsTest.closeTab(i, "discard"), id);
    }

    // A finished batch on the Convert screen, after a lossy warning.
    if (wanted("convert")) {
      const dest = path.join(work, "Converted");
      fs.mkdirSync(dest);
      const files = [
        copy("generated/complex.xlsx", "Budget 2026.xlsx"),
        copy("generated/complex.docx", "Proposal.docx"),
        copy("generated/complex.pptx", "Kick-off.pptx"),
        copy("images/photo.png", "Site photo.png"),
      ];
      await page.evaluate(() => window.lsTest.activate("convert"));
      await page.evaluate(() => window.lsTest.convert.clear());
      await page.evaluate((f) => window.lsTest.convert.addFiles(f), files);
      await page.evaluate((d) => window.lsTest.convert.setOutDir(d), dest);
      const rows = page.locator("#cv-rows tr");
      await rows.nth(files.length - 1).waitFor();
      await rows.nth(0).locator("select").selectOption("csv");
      await rows.nth(1).locator("select").selectOption("pdf");
      await rows.nth(2).locator("select").selectOption("pdf");
      await rows.nth(3).locator("select").selectOption("webp");
      await page.locator("#cv-start").click();
      await page.locator("#cv-warnings").waitFor({ state: "visible" });
      await page.waitForFunction(() => document.querySelector("#cv-start")?.textContent === "Convert anyway");
      await page.locator("#cv-start").click();
      await page.waitForFunction((n) => document.querySelectorAll("#cv-rows tr .cv-status.done").length === n, files.length, {
        timeout: 120_000,
      });
      await shot("convert");
    }

    // Home screen with the files above in the recent list.
    if (wanted("home")) {
      await page.evaluate(() => window.lsTest.activate(null));
      await shot("home");
    }
  } catch (err) {
    // What the window showed when a step failed; nothing in it is private
    // beyond the corpus copies.
    const failure = path.join(os.tmpdir(), "localstudio-screenshots-failure.png");
    if (await page?.screenshot({ path: failure }).then(() => true, () => false)) {
      console.error(`The window at the moment of failure: ${failure}`);
    }
    throw err;
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(docs, { recursive: true, force: true });
  }
}

/**
 * Collabora shows a "what's new" slideshow on the first document of each
 * engine version (it cannot be turned off outside its home mode). Close it
 * the way a user would, through its own close button.
 */
async function closeWelcome(page) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const frame = page.frames().find((f) => f.url().includes("/welcome/welcome.html"));
    if (frame) {
      // Same as clickInEditor() in the tests: a new frame may not receive
      // synthetic mouse input yet, so click the element itself.
      await frame.evaluate(() => document.getElementById("welcome-close")?.click()).catch(() => {});
      await page.waitForTimeout(800);
      if (!page.frames().some((f) => f.url().includes("/welcome/welcome.html") && !f.isDetached())) break;
    }
    await page.waitForTimeout(300);
  }
  // On the first document it is followed by an onboarding tour; skip it.
  const tourDeadline = Date.now() + 6000;
  while (Date.now() < tourDeadline) {
    const editor = page.frames().find((f) => f.url().includes("/cool.html"));
    const skipped = await editor
      ?.evaluate(() => {
        const button = document.getElementById("onboarding-skip-button");
        if (!button?.offsetParent) return false;
        button.click();
        return true;
      })
      .catch(() => false);
    if (skipped) return;
    await page.waitForTimeout(300);
  }
}

const MARKDOWN = `# Release notes

LocalStudio **0.2.0** is a polish release. Everything below runs offline.

## What's new

- CSV and TSV files open without an import dialog; *Import options…*
  is there when the guess is wrong.
- A running conversion batch can be **cancelled**.
- Saving \`.doc\`, \`.xls\` and \`.ppt\` files now reports anything the
  engine could not keep.

## Checks before release

| Suite | Result |
|---|---|
| End-to-end | 317 passed |
| Output verification | 141 passed |

> Originals are never modified by Convert; outputs get a new name if
> the file already exists.

\`\`\`bash
cd app && npm run fetch-engine && npm start
\`\`\`
`;

// ----------------------------------------------- sandbox proof output ----

async function sandboxProof() {
  console.log("Running tools/sandbox-proof/run.mjs (about a minute)…");
  const run = spawnSync(process.execPath, [path.join(repoRoot, "tools", "sandbox-proof", "run.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${run.stdout}${run.stderr}`.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
  if (run.status !== 0) throw new Error(`sandbox proof kit failed (exit ${run.status}):\n${output}`);
  // The per-canary log above the summary is long; the summary says it all.
  const all = output.split("\n");
  const start = all.findIndex((line) => line.trim() === "RESULT");
  const summary = all.slice(start, all.findIndex((line, i) => i > start && /^PASS/.test(line)) + 1);
  const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  if (start < 0 || summary.length < 2) throw new Error(`unexpected proof kit output:\n${output}`);
  const lines = ["…", ...summary].map((line) => {
    const cls = /^PASS/.test(line) ? "pass" : /0 requests/.test(line) ? "ok" : /\d+ requests?/.test(line) && !/skipped/.test(line) ? "hit" : "";
    return `<span class="${cls}">${escape(line)}</span>`;
  });
  const html = `<!doctype html><meta charset="utf-8"><style>
    body { margin: 0; background: #e9ebef; padding: 24px; font: 14px/1.45 "DejaVu Sans Mono", monospace; }
    .win { background: #1e2127; color: #d7dae0; border-radius: 8px; box-shadow: 0 4px 18px #0003; overflow: hidden; }
    .bar { background: #2c313a; color: #9aa0aa; padding: 7px 14px; font-size: 12px; }
    pre { margin: 0; padding: 14px 18px; white-space: pre-wrap; font: inherit; }
    .prompt { color: #98c379; } .ok { color: #98c379; } .hit { color: #e5c07b; } .pass { color: #98c379; font-weight: bold; }
  </style><div class="win"><div class="bar">Terminal</div><pre><span class="prompt">$ node tools/sandbox-proof/run.mjs</span>
${lines.join("\n")}</pre></div>`;
  // The full Chromium build ("chromium" channel), not the separate headless
  // shell, which `npx playwright install` may not have fetched.
  const browser = await chromium.launch({ channel: "chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 400 } });
    await page.setContent(html);
    await page.locator(".win").screenshot({ path: path.join(outDir, "sandbox-proof.png") });
  } finally {
    await browser.close();
  }
  console.log("  wrote docs/screenshots/sandbox-proof.png");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
