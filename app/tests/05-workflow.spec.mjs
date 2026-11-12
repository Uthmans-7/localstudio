// App behaviour: tabs, recent files, save-as, PDF export, discard semantics.
import fs from "node:fs";
import path from "node:path";
import { close, corpus, edit, expect, keep, open, snapshot, tabState, test, waitFor, workCopy } from "./helpers.mjs";

async function waitForFile(file, timeout = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fs.existsSync(file) && fs.statSync(file).size > 0) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${file}`);
}

test("several documents open side by side in tabs, and reopening focuses the existing tab", async ({ ctx }) => {
  const files = ["complex.docx", "complex.xlsx", "complex.pptx", "minimal.pdf"].map((n) =>
    workCopy(ctx, path.join(corpus, "generated", n), `tabs-${n}`)
  );
  const ids = [];
  for (const file of files) {
    const { result, tab } = await open(ctx, file);
    expect(tab.loaded).toBe(true);
    ids.push(result.id);
  }
  let snap = await snapshot(ctx);
  expect(snap.tabs.map((t) => t.kind)).toEqual(["office", "office", "office", "pdf"]);
  expect(snap.activeId).toBe(ids[3]);

  const again = await ctx.page.evaluate((p) => window.lsTest.openPath(p), files[0]);
  expect(again.existing).toBe(true);
  snap = await snapshot(ctx);
  expect(snap.tabs).toHaveLength(4);
  expect(snap.activeId).toBe(ids[0]);

  await expect(ctx.page.locator("#tabs .tab")).toHaveCount(4);
  await expect(ctx.page.locator("#save-btn")).toBeEnabled();
  for (const id of ids) await close(ctx, id);
  await expect(ctx.page.locator("#tabs .tab")).toHaveCount(0);
  await expect(ctx.page.locator("#save-btn")).toBeDisabled();
});

test("recent files are remembered and listed on the home screen", async ({ ctx }) => {
  const recents = await ctx.page.evaluate(() => window.localstudio.getRecents());
  expect(recents.length).toBeGreaterThanOrEqual(4);
  expect(recents[0].name).toMatch(/^tabs-/);
  await expect(ctx.page.locator("#recents .recent").first()).toBeVisible();
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.userData, "recent.json"), "utf8"));
  expect(stored.length).toBe(recents.length);
});

test("export to PDF writes a PDF and leaves the document open and unchanged", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "complex.docx"), "export-src.docx");
  const before = fs.readFileSync(file);
  const { result } = await open(ctx, file);
  const target = path.join(ctx.work, "exported.pdf");
  const chosen = await ctx.page.evaluate(([id, t]) => window.lsTest.saveAs(id, "export", t), [result.id, target]);
  expect(chosen.ok).toBe(true);
  await waitForFile(target);
  expect(fs.readFileSync(target).subarray(0, 5).toString()).toBe("%PDF-");
  expect(fs.readFileSync(file).equals(before)).toBe(true);
  expect((await tabState(ctx, result.id)).path).toBe(file);
  keep("export", target, "complex.docx.pdf");
  await close(ctx, result.id);
});

for (const [source, targetName, magic] of [
  ["complex.xlsx", "exported-sheet.pdf", "%PDF-"],
  ["complex.pptx", "exported-deck.pdf", "%PDF-"],
]) {
  test(`export ${source} to PDF`, async ({ ctx }) => {
    const { result } = await open(ctx, workCopy(ctx, path.join(corpus, "generated", source), `exp-${source}`));
    const target = path.join(ctx.work, targetName);
    await ctx.page.evaluate(([id, t]) => window.lsTest.saveAs(id, "export", t), [result.id, target]);
    await waitForFile(target);
    expect(fs.readFileSync(target).subarray(0, 5).toString()).toBe(magic);
    keep("export", target, `${source}.pdf`);
    await close(ctx, result.id);
  });
}

test("save as another format writes the new file and continues in it", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "complex.docx"), "saveas-src.docx");
  const before = fs.readFileSync(file);
  const { result } = await open(ctx, file);
  await edit(ctx, result.id, file, "SAVEAS-MARKER");
  const target = path.join(ctx.work, "saved-as.odt");
  await ctx.page.evaluate(([id, t]) => window.lsTest.saveAs(id, "saveas", t), [result.id, target]);
  await waitForFile(target);
  await ctx.page.waitForFunction(
    (t) => window.lsTest.snapshot().tabs.some((tab) => tab.path === t && tab.loaded),
    target,
    { timeout: 90_000 }
  );
  const snap = await snapshot(ctx);
  expect(snap.tabs.some((t) => t.path === file)).toBe(false);
  // The original is untouched: the edit went only into the new file.
  expect(fs.readFileSync(file).equals(before)).toBe(true);
  expect(fs.readFileSync(target).subarray(0, 2).toString()).toBe("PK");
  keep("saveas", target, "complex.odt");
  await close(ctx, snap.tabs.find((t) => t.path === target).id);
});

test("closing with 'Don't Save' leaves the file byte-identical", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "complex.xlsx"), "discard.xlsx");
  const before = fs.readFileSync(file);
  const { result } = await open(ctx, file);
  await edit(ctx, result.id, file);
  await close(ctx, result.id, "discard");
  // Give the engine time to perform its exit-save, which must be ignored.
  await new Promise((r) => setTimeout(r, 6000));
  expect(fs.readFileSync(file).equals(before)).toBe(true);
});

test("closing with 'Save' writes the change", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "native.odt"), "close-save.odt");
  const before = fs.readFileSync(file);
  const { result } = await open(ctx, file);
  await edit(ctx, result.id, file);
  expect(await close(ctx, result.id, "save")).toBe(true);
  expect(fs.readFileSync(file).equals(before)).toBe(false);
  keep("saveas", file, "close-save.odt");
});

test("the modified indicator follows edits and saves", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(corpus, "generated", "rtl_urdu_arabic.docx"), "dirty.docx");
  const { result, tab } = await open(ctx, file);
  expect(tab.dirty).toBe(false);
  await edit(ctx, result.id, file);
  await expect(ctx.page.locator("#tabs .tab.is-dirty")).toHaveCount(1);
  await ctx.page.evaluate((id) => window.lsTest.save(id), result.id);
  await waitFor(ctx, result.id, "!tab.dirty");
  await expect(ctx.page.locator("#tabs .tab.is-dirty")).toHaveCount(0);
  await close(ctx, result.id);
});
