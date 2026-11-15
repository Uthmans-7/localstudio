// Launch polish: CSV/TSV import without a dialog, "Import options…",
// cancelling a conversion batch, and loss reports for legacy binary files.
import fs from "node:fs";
import path from "node:path";
import { close, corpus, edit, enterEditMode, expect, open, save, snapshot, tabState, test, trap, uno, str, waitFor, workCopy } from "./helpers.mjs";

/** Open without any test-side dialog handling: what a user gets. */
async function openPlain(ctx, file, options) {
  const result = await ctx.page.evaluate(([p, o]) => window.lsTest.openPath(p, undefined, o), [file, options]);
  expect(result.ok, result.error).toBe(true);
  return result;
}
const loaded = (ctx, id, timeout = 30_000) =>
  ctx.page.waitForFunction((i) => window.lsTest.snapshot().tabs.find((t) => t.id === i)?.loaded, id, { timeout });
const editorFrame = (ctx, id) => ctx.page.frames().find((f) => f.url().includes(id));

const SAMPLES = {
  "urdu.csv": "نام,شہر,رقم\nاحمد,لاہور,1200\nفاطمہ,کراچی,3400\n",
  "semicolon.csv": 'name;qty;note\npens;10;"a;b"\npaper;4;x\n',
  "tabs.tsv": "name\tqty\npens\t10\n",
  "crlf.csv": "a,b\r\n1,2\r\n",
};
for (const [name, text] of Object.entries(SAMPLES)) {
  test(`CSV/TSV opens without the import dialog and keeps its characters, separator and quoting: ${name}`, async ({ ctx }) => {
    const file = path.join(ctx.work, name);
    fs.writeFileSync(file, text);
    const result = await openPlain(ctx, file);
    await loaded(ctx, result.id);
    await expect(editorFrame(ctx, result.id).locator(".jsdialog-window", { hasText: "Text Import" })).toHaveCount(0);
    expect(fs.readFileSync(file, "utf8")).toBe(text); // opening changes nothing
    await expect(ctx.page.locator("#import-btn")).toBeVisible();

    // Write into the first free cell of row 1 and save: everything else must come back unchanged.
    const separator = name.endsWith(".tsv") ? "\t" : name.startsWith("semicolon") ? ";" : ",";
    const eol = name === "crlf.csv" ? "\r\n" : "\n";
    const rows = text.split(eol).filter(Boolean);
    const column = String.fromCharCode(65 + rows[0].split(separator).length); // next free column
    await enterEditMode(ctx, result.id);
    await uno(ctx, result.id, ".uno:GoToCell", { ToPoint: str(`$${column}$1`) });
    await uno(ctx, result.id, ".uno:EnterString", { StringName: str("MARK") });
    await waitFor(ctx, result.id, "tab.dirty");
    await save(ctx, result.id);
    const saved = fs.readFileSync(file, "utf8");
    // Known limitation: the engine always writes CSV with LF line endings.
    const expected = rows.map((row, i) => `${row}${separator}${i === 0 ? "MARK" : ""}`).join("\n") + "\n";
    expect(saved).toBe(expected);
    await close(ctx, result.id);
  });
}

test("CSV injection: formula-looking cells stay text and reach nothing", async ({ ctx }) => {
  const listener = await trap();
  try {
    const base = `http://127.0.0.1:${listener.port}`;
    const rows = [
      "label,value",
      "sum,=1+1",
      `link,"=HYPERLINK(""${base}/hyperlink"",""click"")"`,
      "cmd,=cmd|' /C calc'!A0",
      "at,@SUM(1+1)",
      "plus,+1+1",
      "minus,-1+1",
      `web,"=WEBSERVICE(""${base}/webservice"")"`,
      `dde,"=DDE(""cmd"";""/C calc"";""x"")"`,
      `image,"=IMAGE(""${base}/image.png"")"`,
    ];
    const text = `${rows.join("\n")}\n`;
    const file = path.join(ctx.work, "injection.csv");
    fs.writeFileSync(file, text);
    const result = await openPlain(ctx, file);
    await loaded(ctx, result.id);
    await ctx.page.waitForTimeout(1500);
    await enterEditMode(ctx, result.id);
    await uno(ctx, result.id, ".uno:GoToCell", { ToPoint: str("$C$1") });
    await uno(ctx, result.id, ".uno:EnterString", { StringName: str("MARK") });
    await waitFor(ctx, result.id, "tab.dirty");
    await save(ctx, result.id);
    // Had any cell been evaluated, its result (2, an error, a link label) would be written instead of its text.
    const saved = fs.readFileSync(file, "utf8").split("\n");
    expect(saved[0]).toBe("label,value,MARK");
    expect(saved.slice(1, rows.length).map((line) => line.replace(/,$/, ""))).toEqual(rows.slice(1));
    await ctx.page.waitForTimeout(500);
    expect(listener.hits).toEqual([]);
    await close(ctx, result.id);
  } finally {
    await listener.close();
  }
});

test("'Import options…' reopens the file with the engine's import dialog", async ({ ctx }) => {
  const file = path.join(ctx.work, "options.csv");
  fs.writeFileSync(file, "a;b\n1;2\n");
  const first = await openPlain(ctx, file);
  await loaded(ctx, first.id);
  await ctx.page.locator("#import-btn").click();
  await ctx.page.waitForFunction((p) => {
    const tab = window.lsTest.snapshot().tabs.find((t) => t.path === p);
    return tab && tab.id !== undefined;
  }, file);
  const reopened = (await snapshot(ctx)).tabs.find((t) => t.path === file);
  expect(reopened.id).not.toBe(first.id);
  const frame = editorFrame(ctx, reopened.id);
  const ok = frame.locator(".jsdialog-window #ok-button");
  await expect(ok).toBeVisible({ timeout: 30_000 });
  await expect(frame.locator("body")).toContainText("Separator Options");
  await ctx.page.waitForTimeout(1500);
  await expect(ok).toBeVisible(); // it waits for the user this time
  expect((await tabState(ctx, reopened.id)).loaded).toBe(false);
  await ok.click();
  await loaded(ctx, reopened.id);
  await close(ctx, reopened.id);
  // Other file types do not show the action.
  const { result } = await open(ctx, workCopy(ctx, path.join(corpus, "generated", "complex.xlsx"), "noimport.xlsx"));
  await expect(ctx.page.locator("#import-btn")).toBeHidden();
  await close(ctx, result.id);
});

test("a running conversion batch can be cancelled; finished files stay, the rest are skipped", async ({ ctx }) => {
  const outDir = path.join(ctx.work, "cancel-out");
  fs.mkdirSync(outDir);
  const files = Array.from({ length: 8 }, (_, i) => workCopy(ctx, path.join(corpus, "generated", "complex.pptx"), `deck-${i + 1}.pptx`));
  await ctx.page.evaluate(() => window.lsTest.activate("convert"));
  await ctx.page.evaluate(() => window.lsTest.convert.clear());
  await ctx.page.evaluate((f) => window.lsTest.convert.addFiles(f), files);
  await ctx.page.evaluate((d) => window.lsTest.convert.setOutDir(d), outDir);
  await ctx.page.evaluate(() => window.lsTest.convert.setTarget("all", "png"));
  await ctx.page.locator("#cv-start").click(); // lossy warning
  await expect(ctx.page.locator("#cv-cancel")).toBeHidden();
  await ctx.page.locator("#cv-start").click(); // go
  await expect(ctx.page.locator("#cv-cancel")).toBeVisible();
  await expect(ctx.page.locator("#cv-rows tr .cv-status.done")).toHaveCount(1, { timeout: 60_000 });
  // The button shifts as rows update, so press it without waiting for it to hold still.
  await ctx.page.locator("#cv-cancel").dispatchEvent("click");
  await expect(ctx.page.locator("#cv-start")).toHaveText("Convert", { timeout: 60_000 });
  await expect(ctx.page.locator("#cv-cancel")).toBeHidden();

  const results = await ctx.page.evaluate(() => window.lsTest.convert.snapshot());
  const count = (status) => results.filter((r) => r.status === status).length;
  expect(count("done")).toBeGreaterThanOrEqual(1);
  expect(count("cancelled")).toBeGreaterThanOrEqual(4);
  expect(count("done") + count("cancelled")).toBe(8);
  expect(count("failed")).toBe(0);
  await expect(ctx.page.locator("#cv-summary")).toContainText("cancelled");
  // Exactly the finished decks have their four slides; nothing partial is left behind.
  const written = fs.readdirSync(outDir);
  expect(written.length).toBe(count("done") * 4);
  expect(written.every((f) => /^deck-\d-slide-0[1-4]\.png$/.test(f))).toBe(true);
  for (const file of files) expect(fs.existsSync(file)).toBe(true);

  // The converter works again straight away, for both routes.
  await ctx.page.evaluate(() => window.lsTest.convert.clear());
  await ctx.page.evaluate((f) => window.lsTest.convert.addFiles(f), [files[0], workCopy(ctx, path.join(corpus, "images", "photo.png"), "after-cancel.png")]);
  await ctx.page.evaluate(() => {
    window.lsTest.convert.setTarget(0, "pdf");
    window.lsTest.convert.setTarget(1, "webp");
  });
  let run = await ctx.page.evaluate(() => window.lsTest.convert.start());
  if (!run.started) run = await ctx.page.evaluate(() => window.lsTest.convert.start());
  expect(run.results.map((r) => r.status)).toEqual(["done", "done"]);
  expect((await snapshot(ctx)).engine.state).toBe("ready");
});

test("cancelling during a long engine conversion aborts it", async ({ ctx }) => {
  const big = path.join(corpus, "generated", "large.xlsx");
  test.skip(!fs.existsSync(big), "run tools/make_corpus.py to generate the large workbook");
  const outDir = path.join(ctx.work, "cancel-engine");
  fs.mkdirSync(outDir);
  await ctx.page.evaluate(() => window.lsTest.activate("convert"));
  await ctx.page.evaluate(() => window.lsTest.convert.clear());
  await ctx.page.evaluate((f) => window.lsTest.convert.addFiles(f), [workCopy(ctx, big, "big.xlsx")]);
  await ctx.page.evaluate((d) => window.lsTest.convert.setOutDir(d), outDir);
  await ctx.page.evaluate(() => window.lsTest.convert.setTarget(0, "ods"));
  const running = ctx.page.evaluate(() => window.lsTest.convert.start());
  await expect(ctx.page.locator("#cv-rows tr .cv-status.running")).toHaveCount(1);
  await ctx.page.waitForTimeout(700);
  const started = Date.now();
  await ctx.page.locator("#cv-cancel").click();
  const outcome = await running;
  expect(outcome.results[0].status).toBe("cancelled");
  expect(Date.now() - started).toBeLessThan(5000); // did not wait for the conversion to finish
  expect(fs.readdirSync(outDir)).toEqual([]);
});

const LEGACY = {
  "SampleDoc.doc": [],
  "SampleSS.xls": [],
  "SampleShow.ppt": [],
  "WithThreeCharts.xls": [],
  "table-merges.doc": [],
};
for (const [name, knownLosses] of Object.entries(LEGACY)) {
  test(`legacy binary files get a loss report after saving: ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(corpus, "real", name), `legacy-${name}`);
    const original = fs.readFileSync(file);
    const { result, tab } = await open(ctx, file);
    expect(result.canVerify).toBe(true);
    expect(tab.loaded).toBe(true);
    await edit(ctx, result.id, file);
    const saved = await save(ctx, result.id);
    expect(saved.error).toBeFalsy();
    expect(saved.verified).toBe(true);
    expect(saved.viaConversion).toBe(true);
    expect(saved.losses.map((l) => l.feature).sort()).toEqual(knownLosses);
    expect(fs.readFileSync(file).readUInt32BE(0)).toBe(0xd0cf11e0); // still the legacy format
    expect(fs.readFileSync(saved.backupPath).equals(original)).toBe(true);
    // A second save compares against the same original, not against the first save.
    await edit(ctx, result.id, file, "SECOND");
    const again = await save(ctx, result.id);
    expect(again.verified).toBe(true);
    await close(ctx, result.id);
  });
}

test("the window and package carry the application icon and version", async ({ ctx }) => {
  const info = await ctx.page.evaluate(() => window.localstudio.getState());
  expect(info.appVersion).toBe("0.2.0");
  const res = await ctx.page.evaluate(async () => {
    const r = await fetch("/app/icon.png");
    return { status: r.status, type: r.headers.get("content-type"), size: (await r.arrayBuffer()).byteLength };
  });
  expect(res.status).toBe(200);
  expect(res.type).toBe("image/png");
  expect(res.size).toBeGreaterThan(2000);
});
