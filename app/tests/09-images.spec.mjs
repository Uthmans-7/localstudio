// Image viewer: every format, zoom/fit/rotate/pan, multi-page TIFF, corrupt
// files, and an SVG that tries to run code and load remote resources.
import fs from "node:fs";
import path from "node:path";
import { close, corpus, expect, open, snapshot, tabState, test, trap, trySave, viewerFrame, workCopy } from "./helpers.mjs";

const dir = path.join(corpus, "images");
const bad = path.join(corpus, "malformed");
const viewerState = async (ctx, id) => (await viewerFrame(ctx, id)).evaluate(() => window.lsViewer.state());

const SAMPLES = {
  "photo.png": ["png", 640, 400, "IMG"],
  "photo.jpg": ["jpg", 640, 400, "IMG"],
  "photo.webp": ["webp", 640, 400, "IMG"],
  "animated.gif": ["gif", 160, 120, "IMG"],
  "transparent.png": ["png", 200, 200, "IMG"],
  "vector.svg": ["svg", 300, 200, "IMG"],
  "no_size.svg": ["svg", 150, 150, "IMG"],
  "wide.png": ["png", 6000, 4000, "IMG"],
  "single.tiff": ["tif", 320, 240, "CANVAS"],
  "page1.tif": ["tif", 300, 200, "CANVAS"],
  "page2.tif": ["tif", 200, 300, "CANVAS"],
  "page3.tif": ["tif", 240, 240, "CANVAS"],
  "multipage.tif": ["tif", 300, 200, "CANVAS"],
};

for (const [name, [format, width, height, element]] of Object.entries(SAMPLES)) {
  test(`opens ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(dir, name), `img-${name}`);
    const before = fs.readFileSync(file);
    const { result, tab } = await open(ctx, file);
    expect(result.ok, result.error).toBe(true);
    expect(result.kind).toBe("image");
    expect(tab.loaded && !tab.failed, tab.error || "").toBe(true);
    expect(tab.info).toMatchObject({ format, width, height });
    const state = await viewerState(ctx, result.id);
    expect(state.element).toBe(element);
    // Shown whole: never larger than the window, never enlarged past 100%.
    expect(state.fit).toBe(true);
    expect(state.scale).toBeLessThanOrEqual(1);
    expect(state.shown.width).toBeLessThanOrEqual(state.viewport.width);
    expect(state.shown.height).toBeLessThanOrEqual(state.viewport.height);
    // View-only: nothing to save, and the file is untouched.
    await expect(ctx.page.locator("#save-btn")).toBeDisabled();
    await expect(ctx.page.locator("#saveas-btn")).toBeDisabled();
    expect((await trySave(ctx, result.id)).ok).toBe(false);
    await close(ctx, result.id);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
}

test("zoom, actual size, fit, rotate and pan", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(dir, "wide.png"), "zoom.png"));
  const frame = await viewerFrame(ctx, result.id);
  const state = () => frame.evaluate(() => window.lsViewer.state());
  const press = (title) => frame.locator(`button[title^="${title}"]`).click();

  const fitted = await state();
  expect(fitted.scale).toBeLessThan(0.3);
  expect(fitted.scroll).toEqual({ left: 0, top: 0 });

  await press("Zoom in");
  let now = await state();
  expect(now.scale).toBeCloseTo(fitted.scale * 1.25, 5);
  expect(now.fit).toBe(false);
  await press("Zoom out");
  expect((await state()).scale).toBeCloseTo(fitted.scale, 5);

  await press("Actual size");
  now = await state();
  expect(now.scale).toBe(1);
  expect(now.shown).toEqual({ width: 6000, height: 4000 });
  // Zooming keeps the middle of the picture in the middle of the window.
  expect(Math.abs(now.scroll.left - (6000 - now.viewport.width) / 2)).toBeLessThan(3);
  expect(Math.abs(now.scroll.top - (4000 - now.viewport.height) / 2)).toBeLessThan(3);

  // Pan by dragging with the mouse.
  const box = await frame.locator("#stage").boundingBox();
  await ctx.page.mouse.move(box.x + 400, box.y + 300);
  await ctx.page.mouse.down();
  await ctx.page.mouse.move(box.x + 250, box.y + 220, { steps: 5 });
  await ctx.page.mouse.up();
  const dragged = await state();
  expect(dragged.scroll.left - now.scroll.left).toBe(150);
  expect(dragged.scroll.top - now.scroll.top).toBe(80);
  // Pan to the far corner: the picture's blue corner marker is reachable.
  await frame.evaluate(() => window.lsViewer.panBy(100000, 100000));
  const corner = await state();
  expect(corner.scroll.left).toBe(6000 - corner.viewport.width);
  expect(corner.scroll.top).toBe(4000 - corner.viewport.height);

  await press("Rotate right");
  now = await state();
  expect(now.rotation).toBe(90);
  expect(now.shown).toEqual({ width: 4000, height: 6000 });
  await press("Rotate left");
  await press("Rotate left");
  expect((await state()).rotation).toBe(270);

  await press("Fit to window");
  now = await state();
  expect(now.fit).toBe(true);
  expect(now.shown.height).toBeLessThanOrEqual(now.viewport.height);
  expect(now.shown.width / now.shown.height).toBeCloseTo(4000 / 6000, 1); // still rotated
  expect(now.status).toMatch(/rotated 270°/);

  // Keyboard: + - 0 1 r, and Ctrl+wheel.
  await frame.locator("#stage").focus();
  await ctx.page.keyboard.press("1");
  expect((await state()).scale).toBe(1);
  await ctx.page.keyboard.press("-");
  expect((await state()).scale).toBeCloseTo(0.8, 5);
  await ctx.page.keyboard.press("r");
  expect((await state()).rotation).toBe(0);
  await ctx.page.keyboard.press("0");
  expect((await state()).fit).toBe(true);
  // Fitting removes the scrollbars, after which the view re-fits once more.
  await expect.poll(async () => (await state()).scale).toBeCloseTo(fitted.scale, 5);
  const beforeWheel = fitted.scale;
  await ctx.page.mouse.move(box.x + 300, box.y + 300);
  await ctx.page.keyboard.down("Control");
  await ctx.page.mouse.wheel(0, -100);
  await ctx.page.keyboard.up("Control");
  await expect.poll(async () => (await state()).scale).toBeCloseTo(beforeWheel * 1.25, 5);
  await close(ctx, result.id);
});

test("zoom is limited so a picture can never be blown up without bound", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(dir, "photo.png"), "limit.png"));
  const frame = await viewerFrame(ctx, result.id);
  for (let i = 0; i < 60; i++) await frame.evaluate(() => window.lsViewer.zoomIn());
  let state = await frame.evaluate(() => window.lsViewer.state());
  expect(Math.max(state.shown.width, state.shown.height)).toBeLessThanOrEqual(16384);
  for (let i = 0; i < 120; i++) await frame.evaluate(() => window.lsViewer.zoomOut());
  state = await frame.evaluate(() => window.lsViewer.state());
  expect(state.scale).toBeCloseTo(0.02, 5);
  await close(ctx, result.id);
});

test("multi-page TIFF: page navigation shows each page's own pixels and size", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, path.join(dir, "multipage.tif"), "pages.tif"));
  expect(tab.info.pages).toBe(3);
  expect(tab.pages).toBe(3);
  const frame = await viewerFrame(ctx, result.id);
  const state = () => frame.evaluate(() => window.lsViewer.state());
  const pixel = (x, y) => frame.evaluate(([px, py]) => window.lsViewer.pixel(px, py), [x, y]);
  const prev = frame.locator('button[title^="Previous page"]');
  const next = frame.locator('button[title^="Next page"]');

  await expect(frame.locator(".readout", { hasText: "Page 1 of 3" })).toBeVisible();
  await expect(prev).toBeDisabled();
  expect(await pixel(150, 100)).toEqual([255, 0, 0, 255]);

  await next.click();
  let now = await state();
  expect([now.page, now.width, now.height]).toEqual([1, 200, 300]);
  expect(await pixel(100, 150)).toEqual([0, 255, 0, 255]);
  await expect(frame.locator(".readout", { hasText: "Page 2 of 3" })).toBeVisible();

  await frame.locator("#stage").focus();
  await ctx.page.keyboard.press("PageDown");
  now = await state();
  expect([now.page, now.width, now.height]).toEqual([2, 240, 240]);
  expect(await pixel(20, 120)).toEqual([0, 0, 0, 255]); // left half black
  expect(await pixel(220, 120)).toEqual([255, 255, 255, 255]); // right half white
  await expect(next).toBeDisabled();

  await ctx.page.keyboard.press("PageUp");
  await prev.click();
  expect((await state()).page).toBe(0);
  expect(await pixel(150, 100)).toEqual([255, 0, 0, 255]);
  await close(ctx, result.id);
});

test("TIFF compressions decode to the right pixels (LZW, Deflate, CCITT Group 4, uncompressed)", async ({ ctx }) => {
  const cases = {
    "page1.tif": [[150, 100, [255, 0, 0, 255]]],
    "page2.tif": [[100, 150, [0, 255, 0, 255]]],
    "page3.tif": [[20, 120, [0, 0, 0, 255]], [220, 120, [255, 255, 255, 255]]],
    "single.tiff": [[5, 5, [255, 0, 0, 255]], [315, 235, [0, 0, 255, 255]], [160, 120, [240, 180, 40, 255]], [300, 20, [90, 40, 120, 255]]],
  };
  for (const [name, pixels] of Object.entries(cases)) {
    const { result } = await open(ctx, workCopy(ctx, path.join(dir, name), `codec-${name}`));
    const frame = await viewerFrame(ctx, result.id);
    for (const [x, y, rgba] of pixels) {
      expect(await frame.evaluate(([px, py]) => window.lsViewer.pixel(px, py), [x, y]), `${name} @${x},${y}`).toEqual(rgba);
    }
    await close(ctx, result.id);
  }
});

test("a mislabelled image is shown according to its content", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, path.join(dir, "jpeg_named.png")));
  expect(result.warnings.join(" ")).toMatch(/content is JPG/);
  expect(tab.info.format).toBe("jpg");
  await close(ctx, result.id);
});

test("a hostile SVG is only ever a picture: no scripts, no requests, no frames", async ({ ctx }) => {
  const listener = await trap();
  try {
    const file = path.join(ctx.work, "hostile.svg");
    fs.writeFileSync(file, fs.readFileSync(path.join(bad, "hostile.svg"), "utf8").replaceAll("__PORT__", String(listener.port)));
    const before = fs.readFileSync(file);
    const { result, tab } = await open(ctx, file);
    expect(tab.loaded).toBe(true);
    expect(tab.info).toMatchObject({ format: "svg", width: 400, height: 300 });
    const frame = await viewerFrame(ctx, result.id);
    // Give animations, timers and any deferred loading a chance to act.
    await frame.locator("#image").click({ force: true, position: { x: 200, y: 150 } });
    await frame.locator("#image").click({ force: true, position: { x: 60, y: 55 } });
    await ctx.page.waitForTimeout(1500);

    const audit = await frame.evaluate(() => ({
      pwned: window.__pwned ?? null,
      element: document.querySelector("#image").nodeName,
      source: document.querySelector("#image").src.split(":")[0],
      // The SVG is not part of this page's DOM: none of its elements exist here.
      foreign: document.querySelectorAll("svg, script:not([src]), iframe, foreignObject, image, use").length,
      scripts: [...document.scripts].map((s) => new URL(s.src).pathname),
    }));
    expect(audit).toEqual({ pwned: null, element: "IMG", source: "blob", foreign: 0, scripts: ["/viewers/dist/image.js"] });
    expect(frame.childFrames()).toHaveLength(0);
    expect(await ctx.page.evaluate(() => window.__pwned ?? null)).toBe(null);
    expect(ctx.app.windows()).toHaveLength(1);
    expect(listener.hits).toEqual([]);
    await close(ctx, result.id);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  } finally {
    await listener.close();
  }
});

const BLOCKED = {
  "headerless.jpg": /no JPEG frame header/,
  "zero_size.gif": /zero width or height/,
  "huge_dimensions.png": /too large to display safely \(60000 × 60000/,
  "text_named.png": /not a valid \.png image/,
  "zip_named.webp": /content is a ZIP archive/,
  "not_svg.svg": /not a valid \.svg image/,
  "bigtiff.tif": /BigTIFF/,
  "bad_directory.tif": /TIFF directory out of range/,
};
for (const [name, message] of Object.entries(BLOCKED)) {
  test(`corrupt or fake image blocked before display: ${name}`, async ({ ctx }) => {
    const { result } = await open(ctx, workCopy(ctx, path.join(bad, name)));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(message);
    expect((await snapshot(ctx)).tabs).toHaveLength(0);
  });
}

const FAILS = {
  "corrupt.jpg": /damaged or uses a variant/,
  "truncated.tif": /contains no images|damaged/,
  "garbage.tif": /contains no images|damaged/,
  "entity_bomb.svg": /damaged or uses a variant/,
};
for (const [name, message] of Object.entries(FAILS)) {
  test(`corrupt image fails cleanly in the viewer: ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(bad, name), `fail-${name}`);
    const before = fs.readFileSync(file);
    const started = Date.now();
    const { result, tab } = await open(ctx, file, 30_000);
    expect(result.ok).toBe(true);
    expect(tab.failed).toBe(true);
    expect(tab.error).toMatch(message);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(tab.banners.some((b) => b.kind === "error")).toBe(true);
    await close(ctx, result.id);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    // The app itself is unaffected: another image opens straight away.
    const next = await open(ctx, workCopy(ctx, path.join(dir, "photo.png"), `after-${name}.png`));
    expect(next.tab.loaded).toBe(true);
    await close(ctx, next.result.id);
  });
}

test("a truncated PNG is shown as far as it goes, with a warning", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, path.join(bad, "truncated.png"), "cut.png"));
  expect(tab.loaded).toBe(true);
  expect(result.warnings.join(" ")).toMatch(/incomplete/);
  expect(tab.banners.map((b) => b.message).join(" ")).toMatch(/incomplete/);
  await close(ctx, result.id);
});

test("the image frame is sandboxed; images get a tab icon and appear in recent files", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, path.join(dir, "photo.webp"), "recent.webp"));
  expect(tab.viewer).toBe(true);
  expect(await ctx.page.evaluate((id) => window.lsTest.frameOf(id).getAttribute("sandbox"), result.id)).toBe("allow-scripts");
  const frame = await viewerFrame(ctx, result.id);
  expect(await frame.evaluate(() => self.origin)).toBe("null");
  await expect(ctx.page.locator("#tabs .tab .kind.image")).toHaveText("I");
  const recents = await ctx.page.evaluate(() => window.localstudio.getRecents());
  expect(recents[0].name).toBe("recent.webp");
  expect((await tabState(ctx, result.id)).dirty).toBe(false);
  await close(ctx, result.id);
});
