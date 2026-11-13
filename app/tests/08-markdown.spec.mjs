// Markdown: split view, live preview, plain-text saving, and a hostile file.
import fs from "node:fs";
import path from "node:path";
import { close, corpus, expect, keep, open, save, snapshot, test, trap, viewerFrame, waitFor, workCopy } from "./helpers.mjs";

const readme = path.join(corpus, "text", "readme.md");
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("opens in split view; the layout toggles between editor, split and preview", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, readme, "views.md"));
  expect(tab.info.preview).toBe(true);
  const frame = await viewerFrame(ctx, result.id);
  const visible = async () => ({
    view: await frame.evaluate(() => window.lsViewer.markdown().view()),
    editor: await frame.locator("#editor").isVisible(),
    preview: await frame.locator("#preview").isVisible(),
  });
  expect(await visible()).toEqual({ view: "split", editor: true, preview: true });
  await expect(frame.locator("#preview h1")).toHaveText("Project notes");
  await expect(frame.locator("#preview table td").first()).toHaveText("Pens");
  await expect(frame.locator("#preview pre code.language-json")).toContainText('"ok": true');

  await frame.locator("button", { hasText: /^Preview$/ }).click();
  expect(await visible()).toEqual({ view: "preview", editor: false, preview: true });
  await frame.locator("button", { hasText: /^Editor$/ }).click();
  expect(await visible()).toEqual({ view: "editor", editor: true, preview: false });
  await frame.locator("button", { hasText: /^Split$/ }).click();
  expect(await visible()).toEqual({ view: "split", editor: true, preview: true });
  await close(ctx, result.id);
});

test("the preview follows edits, and saving writes plain Markdown", async ({ ctx }) => {
  const file = workCopy(ctx, readme, "live.md");
  const original = fs.readFileSync(file, "utf8");
  const { result } = await open(ctx, file);
  const frame = await viewerFrame(ctx, result.id);
  const addition = "\n\n## Added heading\n\nNew *paragraph* with اردو متن.\n";
  await frame.evaluate((t) => window.lsViewer.append(t), addition);
  await expect(frame.locator("#preview h2", { hasText: "Added heading" })).toBeVisible();
  await expect(frame.locator("#preview em", { hasText: "paragraph" })).toBeVisible();
  await waitFor(ctx, result.id, "tab.dirty");
  expect(fs.readFileSync(file, "utf8")).toBe(original);

  // Editing while the preview is hidden still updates it when it is shown again.
  await frame.locator("button", { hasText: /^Editor$/ }).click();
  await frame.evaluate(() => window.lsViewer.append("\n\nHidden edit."));
  await frame.locator("button", { hasText: /^Preview$/ }).click();
  await expect(frame.locator("#preview p", { hasText: "Hidden edit." })).toBeVisible();

  const saved = await save(ctx, result.id);
  expect(saved.losses).toEqual([]);
  const onDisk = fs.readFileSync(file, "utf8");
  expect(onDisk).toBe(`${original}${addition}\n\nHidden edit.`);
  expect(onDisk).not.toMatch(/<h2|<p>|<em>/); // the source, not the rendering
  keep("text", file, "live.md");
  await close(ctx, result.id);
});

test("right-to-left paragraphs in the preview are right-to-left", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, readme, "rtl.md"));
  const frame = await viewerFrame(ctx, result.id);
  const urdu = frame.locator("#preview p", { hasText: "اردو زبان" });
  await expect(urdu).toHaveAttribute("dir", "auto");
  expect(await urdu.evaluate((node) => getComputedStyle(node).direction)).toBe("rtl");
  expect(await frame.locator("#preview p").first().evaluate((node) => getComputedStyle(node).direction)).toBe("ltr");
  await close(ctx, result.id);
});

test("only images embedded in the document are shown", async ({ ctx }) => {
  const file = path.join(ctx.work, "images.markdown");
  fs.writeFileSync(
    file,
    `# Images\n\n![embedded](data:image/png;base64,${PNG_1X1})\n\n![relative](./picture.png)\n\n![absolute](/etc/hostname)\n\n` +
      `![file](file:///etc/passwd)\n\n![svg](data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=)\n`
  );
  const { result, tab } = await open(ctx, file);
  expect(tab.info.language).toBe("Markdown");
  const frame = await viewerFrame(ctx, result.id);
  await expect(frame.locator("#preview img")).toHaveCount(1);
  expect(await frame.locator("#preview img").evaluate((img) => img.complete && img.naturalWidth)).toBe(1);
  await expect(frame.locator("#preview .image-placeholder")).toHaveText(["[image: relative]", "[image: absolute]"]);
  // file: and SVG data addresses are refused by the parser and stay as literal text.
  await expect(frame.locator("#preview")).toContainText("![file](file:///etc/passwd)");
  await expect(frame.locator("#preview")).toContainText("![svg](data:image/svg+xml;base64,");
  await close(ctx, result.id);
});

test("a hostile Markdown file runs nothing, loads nothing, and navigates nowhere", async ({ ctx }) => {
  const listener = await trap();
  try {
    const file = path.join(ctx.work, "hostile.md");
    const source = fs.readFileSync(path.join(corpus, "malformed", "injection.md"), "utf8").replaceAll("__PORT__", String(listener.port));
    fs.writeFileSync(file, source);
    const tabsBefore = (await snapshot(ctx)).tabs.length;
    const { result, tab } = await open(ctx, file);
    expect(tab.loaded).toBe(true);
    const frame = await viewerFrame(ctx, result.id);
    await expect(frame.locator("#preview p", { hasText: "Visible paragraph after the attacks." })).toBeVisible();

    const audit = await frame.evaluate(() => {
      const preview = document.querySelector("#preview");
      const all = [...preview.querySelectorAll("*")];
      return {
        pwned: window.__pwned ?? null,
        active: all.filter((n) => /^(SCRIPT|IFRAME|STYLE|FORM|INPUT|BUTTON|SVG|MATH|OBJECT|EMBED|LINK|META|BASE|IMG)$/i.test(n.nodeName)).map((n) => n.nodeName),
        handlers: all.flatMap((n) => [...n.attributes].filter((a) => /^on/i.test(a.name)).map((a) => a.name)),
        urls: all.flatMap((n) => [...n.attributes].filter((a) => ["href", "src", "action", "style", "srcdoc", "data"].includes(a.name)).map((a) => a.name)),
        bodyVisible: getComputedStyle(document.body).display !== "none",
        links: preview.querySelectorAll("a").length,
      };
    });
    expect(audit).toEqual({ pwned: null, active: [], handlers: [], urls: [], bodyVisible: true, links: audit.links });
    expect(audit.links).toBeGreaterThan(0);

    // The hostile markup is displayed as text, not interpreted.
    await expect(frame.locator("#preview")).toContainText("<script>window.__pwned = 1");
    await expect(frame.locator("#preview")).toContainText("[js link](javascript:window.__pwned=5)");

    // Clicking every link does nothing at all.
    const urlBefore = frame.url();
    for (const link of await frame.locator("#preview a").all()) {
      await link.click({ force: true });
      await link.click({ force: true, button: "middle" });
    }
    await ctx.page.waitForTimeout(500);
    expect(frame.url()).toBe(urlBefore);
    expect(await frame.evaluate(() => window.__pwned ?? null)).toBe(null);
    expect(await ctx.page.evaluate(() => window.__pwned ?? null)).toBe(null);
    expect((await snapshot(ctx)).tabs.length).toBe(tabsBefore + 1);
    expect(ctx.app.windows()).toHaveLength(1);
    expect(listener.hits).toEqual([]);

    // Saving it back changes nothing about the file.
    await frame.evaluate(() => window.lsViewer.append("\n"));
    await waitFor(ctx, result.id, "tab.dirty");
    await save(ctx, result.id);
    expect(fs.readFileSync(file, "utf8")).toBe(`${source}\n`);
    expect(listener.hits).toEqual([]);
    await close(ctx, result.id);
  } finally {
    await listener.close();
  }
});

test("very large Markdown opens in the editor with the preview turned off", async ({ ctx }) => {
  const file = path.join(ctx.work, "big.md");
  fs.writeFileSync(file, "# Big\n\n" + "Lorem ipsum dolor sit amet, **consectetur** adipiscing elit.\n\n".repeat(40_000));
  expect(fs.statSync(file).size).toBeGreaterThan(2_000_000);
  const { result } = await open(ctx, file);
  const frame = await viewerFrame(ctx, result.id);
  expect(await frame.evaluate(() => window.lsViewer.markdown().view())).toBe("editor");
  await frame.locator("button", { hasText: /^Preview$/ }).click();
  await expect(frame.locator("#preview .notice")).toContainText("turned off");
  await close(ctx, result.id);
});
