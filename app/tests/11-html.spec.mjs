// HTML: source editor with a sanitised preview; hostile pages do nothing.
import fs from "node:fs";
import path from "node:path";
import { close, corpus, expect, keep, open, save, snapshot, test, trap, viewerFrame, waitFor, workCopy } from "./helpers.mjs";

const page = path.join(corpus, "text", "page.html");
/** Run a function against the preview's shadow root. */
const inPreview = (frame, fn, arg) => frame.evaluate(([source, a]) => new Function("root", "arg", `return (${source})(root, arg)`)(document.querySelector("#preview").shadowRoot, a), [fn.toString(), arg]);

test("opens with source and rendered preview side by side; the document's own styles apply", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, page, "view.html"));
  expect(result.kind).toBe("text");
  expect(tab.info).toMatchObject({ language: "HTML", preview: true });
  const frame = await viewerFrame(ctx, result.id);
  expect(new URL(frame.url()).pathname).toBe("/viewers/html.html");
  expect(await frame.evaluate(() => window.lsViewer.preview().view())).toBe("split");
  await expect(frame.locator("#editor .cm-content")).toContainText("<h1 id=\"top\">Sample page</h1>");
  await expect(frame.locator("#preview h1")).toHaveText("Sample page"); // locators pierce the shadow root
  await expect(frame.locator("#preview td").first()).toHaveText("Pens");
  // Colours from the page's <style> element and from an inline style attribute.
  expect(await frame.locator("#preview h1").evaluate((n) => getComputedStyle(n).color)).toBe("rgb(31, 95, 191)");
  const urdu = frame.locator("#preview p[dir=rtl]");
  expect(await urdu.evaluate((n) => [getComputedStyle(n).color, getComputedStyle(n).direction])).toEqual(["rgb(0, 120, 60)", "rtl"]);
  // The embedded image is shown; the link is displayed but inert.
  expect(await frame.locator("#preview img").evaluate((img) => img.complete && img.naturalWidth)).toBe(1);
  expect(await frame.locator("#preview a").evaluate((a) => [a.hasAttribute("href"), a.title])).toEqual([false, "https://example.com/page (links are not opened)"]);

  for (const [name, editor, preview] of [["Preview", false, true], ["Editor", true, false], ["Split", true, true]]) {
    await frame.locator("button", { hasText: new RegExp(`^${name}$`) }).click();
    expect([await frame.locator("#editor").isVisible(), await frame.locator("#preview").isVisible()]).toEqual([editor, preview]);
  }
  await close(ctx, result.id);
});

for (const [name, encoding] of [["page.html", "utf8"], ["legacy.htm", "latin1"]]) {
  test(`source edits update the preview and are saved as-is: ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(corpus, "text", name), `edit-${name}`);
    const original = fs.readFileSync(file);
    const { result } = await open(ctx, file);
    const frame = await viewerFrame(ctx, result.id);
    const addition = "\n<p class=\"added\">Added <script>ignored()</script>paragraph</p>";
    await frame.evaluate((t) => window.lsViewer.append(t), addition);
    await expect(frame.locator("#preview p.added")).toHaveText("Added paragraph");
    await waitFor(ctx, result.id, "tab.dirty");
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    const saved = await save(ctx, result.id);
    expect(saved.losses).toEqual([]);
    const eol = name === "legacy.htm" ? "\r\n" : "\n";
    // Exactly the source that was typed, script tag included: nothing is sanitised on disk.
    expect(fs.readFileSync(file).equals(Buffer.concat([original, Buffer.from(addition.replace("\n", eol), encoding)]))).toBe(true);
    expect(fs.readFileSync(saved.backupPath).equals(original)).toBe(true);
    keep("text", file, name);
    await close(ctx, result.id);
  });
}

test("a hostile HTML page runs nothing, loads nothing, submits nothing, and cannot restyle the viewer", async ({ ctx }) => {
  const listener = await trap();
  try {
    const file = path.join(ctx.work, "hostile.html");
    const source = fs.readFileSync(path.join(corpus, "malformed", "hostile.html"), "utf8").replaceAll("__PORT__", String(listener.port));
    fs.writeFileSync(file, source);
    const { result, tab } = await open(ctx, file);
    expect(tab.loaded).toBe(true);
    const frame = await viewerFrame(ctx, result.id);
    await expect(frame.locator("#preview p", { hasText: "Last paragraph after the attacks." })).toBeVisible();
    await expect(frame.locator("#preview h1")).toHaveText("Hostile HTML");

    const audit = await inPreview(frame, (root) => {
      const all = [...root.querySelectorAll("*")];
      const css = [...root.querySelectorAll("style")].map((s) => s.textContent).join("\n") + all.map((n) => n.getAttribute("style") || "").join("\n");
      return {
        active: [...new Set(all.filter((n) => /^(SCRIPT|IFRAME|FRAME|OBJECT|EMBED|FORM|INPUT|BUTTON|VIDEO|AUDIO|SOURCE|PICTURE|LINK|META|BASE|SVG|MATH|TEMPLATE|NOSCRIPT|MARQUEE)$/i.test(n.nodeName)).map((n) => n.nodeName))],
        handlers: all.flatMap((n) => [...n.attributes].filter((a) => /^on/i.test(a.name)).map((a) => a.name)),
        loaders: all.flatMap((n) => [...n.attributes].filter((a) => ["href", "src", "srcset", "action", "formaction", "ping", "background", "poster", "data", "srcdoc"].includes(a.name)).map((a) => `${n.nodeName}.${a.name}`)),
        remoteCss: /@import|https?:|url\((?!\s*['"]?data:)/i.test(css),
        images: root.querySelectorAll("img").length,
      };
    });
    expect(audit).toEqual({ active: [], handlers: [], loaders: [], remoteCss: false, images: 0 });

    // The page's CSS tried to hide the viewer's toolbar and status bar and to cover everything.
    await expect(frame.locator("#toolbar")).toBeVisible();
    await expect(frame.locator("#status")).toBeVisible();
    await expect(frame.locator("#editor")).toBeVisible();
    await frame.locator("button", { hasText: /^Editor$/ }).click(); // still clickable: nothing covers it
    await frame.locator("button", { hasText: /^Split$/ }).click();
    // Harmless styling from the same stylesheet still applies.
    expect(await frame.locator("#preview h1").evaluate((n) => getComputedStyle(n).color)).toBe("rgb(200, 0, 0)");

    // Click everything that looks clickable.
    const urlBefore = frame.url();
    for (const target of await frame.locator("#preview a, #preview summary, #preview h1").all()) {
      await target.click({ force: true }).catch(() => {});
      await target.hover({ force: true }).catch(() => {});
    }
    await ctx.page.waitForTimeout(1500); // longer than the meta refresh
    expect(frame.url()).toBe(urlBefore);
    expect(frame.childFrames()).toHaveLength(0);
    expect(await frame.evaluate(() => window.__pwned ?? null)).toBe(null);
    expect(await ctx.page.evaluate(() => window.__pwned ?? null)).toBe(null);
    expect(ctx.app.windows()).toHaveLength(1);
    expect((await snapshot(ctx)).tabs.filter((t) => t.name === "hostile.html")).toHaveLength(1);
    expect(listener.hits).toEqual([]);

    // The source is shown, and saved, exactly as written.
    await expect(frame.locator("#editor .cm-content")).toContainText("<script>window.__pwned = 2;");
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

test("the HTML frame is sandboxed like the other viewers", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, page, "sandbox.html"));
  const frame = await viewerFrame(ctx, result.id);
  const probe = await frame.evaluate(() => {
    const attempt = (fn) => {
      try {
        return String(fn());
      } catch (err) {
        return `blocked:${err.name}`;
      }
    };
    return { origin: self.origin, parent: attempt(() => typeof window.parent.localstudio), storage: attempt(() => typeof localStorage.length) };
  });
  expect(probe).toEqual({ origin: "null", parent: "blocked:SecurityError", storage: "blocked:SecurityError" });
  const csp = await ctx.page.evaluate(async () => (await fetch("/viewers/html.html")).headers.get("content-security-policy"));
  expect(csp).toMatch(/default-src 'none'/);
  expect(csp).toMatch(/sandbox allow-scripts/);
  expect(csp).not.toMatch(/script-src[^;]*unsafe|connect-src|frame-src/);
  await expect(ctx.page.locator("#tabs .tab .kind.text")).toHaveText("H");
  await close(ctx, result.id);
});
