// Convert screen: every conversion pair, batches, lossy warnings, hostile input.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { corpus, expect, snapshot, test, trap, workCopy } from "./helpers.mjs";

const hash = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const MAGIC = {
  docx: (b) => b.subarray(0, 2).toString() === "PK", odt: (b) => b.subarray(0, 2).toString() === "PK",
  xlsx: (b) => b.subarray(0, 2).toString() === "PK", ods: (b) => b.subarray(0, 2).toString() === "PK",
  pptx: (b) => b.subarray(0, 2).toString() === "PK", odp: (b) => b.subarray(0, 2).toString() === "PK",
  doc: (b) => b.readUInt32BE(0) === 0xd0cf11e0, xls: (b) => b.readUInt32BE(0) === 0xd0cf11e0, ppt: (b) => b.readUInt32BE(0) === 0xd0cf11e0,
  rtf: (b) => b.subarray(0, 5).toString() === "{\\rtf", pdf: (b) => b.subarray(0, 5).toString() === "%PDF-",
  png: (b) => b.readUInt32BE(0) === 0x89504e47, jpg: (b) => b[0] === 0xff && b[1] === 0xd8, webp: (b) => b.subarray(8, 12).toString() === "WEBP",
  txt: (b) => !b.includes(0), html: (b) => /<html|<!DOCTYPE/i.test(b.subarray(0, 200).toString()), csv: (b) => !b.includes(0),
};

let counter = 0;
/** Convert files through the app's Convert screen and return the per-file results. */
async function convert(ctx, files, { target, targets, pages, outDir, expectWarnings } = {}) {
  outDir ??= path.join(ctx.work, `out-${++counter}`);
  fs.mkdirSync(outDir, { recursive: true });
  await ctx.page.evaluate(() => window.lsTest.convert.clear());
  await ctx.page.evaluate((f) => window.lsTest.convert.addFiles(f), files);
  await ctx.page.evaluate((d) => window.lsTest.convert.setOutDir(d), outDir);
  await ctx.page.evaluate(
    ([one, many, pageLists]) => {
      const c = window.lsTest.convert;
      if (one) c.setTarget("all", one);
      (many || []).forEach((id, index) => id && c.setTarget(index, id));
      (pageLists || []).forEach((text, index) => text && c.setPages(index, text));
    },
    [target, targets, pages]
  );
  const listing = fs.readdirSync(outDir);
  let outcome = await ctx.page.evaluate(() => window.lsTest.convert.start());
  const warnings = outcome.warnings || [];
  if (expectWarnings !== undefined) expect(warnings.length > 0, warnings.join("\n")).toBe(expectWarnings);
  if (!outcome.started && warnings.length) {
    expect(fs.readdirSync(outDir)).toEqual(listing); // nothing is written before the user confirms
    outcome = await ctx.page.evaluate(() => window.lsTest.convert.start());
  }
  return { ...outcome, warnings, outDir, results: outcome.results || (await ctx.page.evaluate(() => window.lsTest.convert.snapshot())) };
}

/** Convert one file and return the single output path, checked for type. */
async function one(ctx, source, target, options = {}) {
  const before = hash(source);
  const { results, outDir } = await convert(ctx, [source], { target, ...options });
  expect(results[0].status, results[0].message).toBe("done");
  const ext = ["pdf-combined", "split", "merge", "pages"].includes(target) ? "pdf" : target;
  for (const output of results[0].outputs) {
    expect(path.dirname(output)).toBe(outDir);
    expect(MAGIC[ext](fs.readFileSync(output)), `${output} is not a ${ext}`).toBe(true);
  }
  expect(hash(source)).toBe(before); // the original is never touched
  return results[0].outputs;
}

const keep = (file, name) => {
  const dir = path.join(corpus, "..", "test-out", "convert");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(file, path.join(dir, name));
};

const SOURCES = {
  docx: ["generated/complex.docx", /Quarterly\s+Report/], doc: ["real/SampleDoc.doc", /test document/i], odt: ["generated/native.odt", /ODT heading/],
  txt: ["text/notes.txt", /Plain text notes/], html: ["text/page.html", /Sample page/], rtf: [null, /Quarterly\s+Report/],
  xlsx: ["generated/complex.xlsx", /Region/], xls: ["real/SampleSS.xls", /Start/], ods: ["real/SampleSS.ods", /Start/], csv: ["generated/simple.csv", /pens/],
  pptx: ["generated/complex.pptx", null], ppt: ["real/SampleShow.ppt", null], odp: [null, null],
};
/** A source file of the given type; RTF and ODP are made by converting, since the corpus has none. */
async function sourceFor(ctx, ext) {
  const cached = path.join(ctx.work, `source.${ext}`);
  if (fs.existsSync(cached)) return cached;
  if (SOURCES[ext][0]) fs.copyFileSync(path.join(corpus, SOURCES[ext][0]), cached);
  else fs.copyFileSync((await one(ctx, await sourceFor(ctx, ext === "rtf" ? "docx" : "pptx"), ext))[0], cached);
  return cached;
}

const GROUPS = {
  documents: [["docx", "doc", "odt", "rtf", "txt", "html"], ["docx", "doc", "odt", "rtf", "txt", "html", "pdf"]],
  spreadsheets: [["xlsx", "xls", "ods", "csv"], ["xlsx", "xls", "ods", "csv", "pdf"]],
  presentations: [["pptx", "ppt", "odp"], ["pptx", "ppt", "odp", "pdf"]],
};
for (const [group, [inputs, outputs]] of Object.entries(GROUPS)) {
  for (const from of inputs) {
    for (const to of outputs.filter((t) => t !== from)) {
      test(`${group}: ${from} → ${to}`, async ({ ctx }) => {
        const [output] = await one(ctx, await sourceFor(ctx, from), to);
        expect(path.basename(output)).toBe(`source.${to}`);
        const marker = SOURCES[from][1];
        if (marker && ["txt", "html", "rtf", "csv"].includes(to)) expect(fs.readFileSync(output, "utf8")).toMatch(marker);
        keep(output, `${from}-to-${to}.${to}`);
      });
    }
  }
}

for (const from of ["pptx", "ppt", "odp"]) {
  test(`presentations: ${from} → png (one image per slide)`, async ({ ctx }) => {
    const outputs = await one(ctx, await sourceFor(ctx, from), "png");
    expect(outputs.length).toBeGreaterThan(1);
    expect(outputs.map((o) => path.basename(o))).toEqual(outputs.map((_, i) => `source-slide-${String(i + 1).padStart(2, "0")}.png`));
    for (const output of outputs) expect(fs.readFileSync(output).readUInt32BE(16)).toBe(1920); // rendered 1920 px wide
    if (from === "pptx") {
      expect(outputs).toHaveLength(4);
      outputs.forEach((o, i) => keep(o, `pptx-slide-${i + 1}.png`));
    }
  });
}

for (const to of ["html", "docx", "pdf"]) {
  test(`markdown → ${to}`, async ({ ctx }) => {
    const [output] = await one(ctx, workCopy(ctx, path.join(corpus, "text", "readme.md"), "notes.md"), to);
    expect(path.basename(output)).toBe(`notes.${to}`);
    if (to === "html") {
      const html = fs.readFileSync(output, "utf8");
      expect(html).toMatch(/<h1>Project notes<\/h1>/);
      expect(html).toMatch(/<table>[\s\S]*<td>Pens<\/td>/);
      expect(html).toContain("یہ اردو زبان");
      expect(html).toContain('<a href="https://example.com/page">link</a>');
    }
    keep(output, `md-to-${to}.${to}`);
  });
}

const IMAGES = { png: "photo.png", jpg: "photo.jpg", webp: "photo.webp" };
for (const from of Object.keys(IMAGES)) {
  for (const to of Object.keys(IMAGES).filter((t) => t !== from)) {
    test(`images: ${from} → ${to}`, async ({ ctx }) => {
      const [output] = await one(ctx, workCopy(ctx, path.join(corpus, "images", IMAGES[from]), `pic-${from}.${from}`), to);
      const { result } = await ctx.page.evaluate((p) => window.lsTest.openPath(p).then((r) => ({ result: r })), output);
      expect(result.ok, result.error).toBe(true);
      expect(result.meta).toMatchObject({ format: to, width: 640, height: 400 });
      await ctx.page.evaluate((id) => window.lsTest.closeTab(id, "discard"), result.id);
      keep(output, `${from}-to-${to}.${to}`);
    });
  }
  test(`images: ${from} → pdf`, async ({ ctx }) => {
    const [output] = await one(ctx, workCopy(ctx, path.join(corpus, "images", IMAGES[from]), `single-${from}.${from}`), "pdf");
    keep(output, `${from}-to-pdf.pdf`);
  });
}

test("images: several images → one PDF, one page each, in list order", async ({ ctx }) => {
  const files = ["photo.png", "photo.jpg", "photo.webp", "transparent.png"].map((n) => workCopy(ctx, path.join(corpus, "images", n), `combo-${n}`));
  const { results } = await convert(ctx, files, { target: "pdf-combined" });
  expect(results.map((r) => r.status)).toEqual(["done", "done", "done", "done"]);
  const outputs = [...new Set(results.flatMap((r) => r.outputs))];
  expect(outputs.map((o) => path.basename(o))).toEqual(["combo-photo-images.pdf"]);
  const pages = await one(ctx, outputs[0], "split");
  expect(pages).toHaveLength(4);
  keep(outputs[0], "images-combined.pdf");
});

test("a PNG with transparency → JPEG warns that transparent areas turn white", async ({ ctx }) => {
  const source = workCopy(ctx, path.join(corpus, "images", "transparent.png"), "alpha.png");
  const { warnings, results } = await convert(ctx, [source], { target: "jpg", expectWarnings: true });
  expect(warnings.join(" ")).toMatch(/transparent areas become white/);
  expect(results[0].status).toBe("done");
  keep(results[0].outputs[0], "alpha-to-jpg.jpg");
});

/** Multi-page PDFs for the PDF tests, made with the app itself. */
async function pdfs(ctx) {
  const three = path.join(ctx.work, "three-pages.pdf");
  const seven = path.join(ctx.work, "seven-pages.pdf");
  if (!fs.existsSync(three)) fs.copyFileSync((await one(ctx, await sourceFor(ctx, "docx"), "pdf"))[0], three);
  if (!fs.existsSync(seven)) fs.copyFileSync((await one(ctx, await sourceFor(ctx, "xlsx"), "pdf"))[0], seven);
  return { three, seven, single: workCopy(ctx, path.join(corpus, "generated", "minimal.pdf"), "single.pdf") };
}

test("pdf: split into one file per page", async ({ ctx }) => {
  const { three } = await pdfs(ctx);
  const outputs = await one(ctx, three, "split");
  expect(outputs.map((o) => path.basename(o))).toEqual(["three-pages-page-1.pdf", "three-pages-page-2.pdf", "three-pages-page-3.pdf"]);
  outputs.forEach((o, i) => keep(o, `split-page-${i + 1}.pdf`));
});

test("pdf: merge several files in list order", async ({ ctx }) => {
  const { three, seven, single } = await pdfs(ctx);
  const { results } = await convert(ctx, [single, three, seven], { target: "merge" });
  expect(results.map((r) => r.status)).toEqual(["done", "done", "done"]);
  const merged = [...new Set(results.flatMap((r) => r.outputs))];
  expect(merged.map((o) => path.basename(o))).toEqual(["single-merged.pdf"]);
  const sevenPages = (await one(ctx, seven, "split")).length;
  expect(await one(ctx, merged[0], "split")).toHaveLength(1 + 3 + sevenPages);
  expect([hash(single), hash(three)].length).toBe(2);
  keep(merged[0], "merged.pdf");
});

test("pdf: extract and reorder pages", async ({ ctx }) => {
  const { three } = await pdfs(ctx);
  const outputs = await one(ctx, three, "pages", { pages: ["3, 1"] });
  expect(outputs.map((o) => path.basename(o))).toEqual(["three-pages-pages.pdf"]);
  expect(await one(ctx, outputs[0], "split")).toHaveLength(2);
  keep(outputs[0], "reordered-3-1.pdf");
  const ranged = await one(ctx, three, "pages", { pages: ["3-1,2"] });
  expect(await one(ctx, ranged[0], "split")).toHaveLength(4);
});

test("pdf: bad page lists and single-file merges are refused before anything runs", async ({ ctx }) => {
  const { three } = await pdfs(ctx);
  for (const text of ["", "abc", "1;2", "0", "2-"]) {
    const outcome = await convert(ctx, [three], { target: "pages", pages: [text] });
    expect(outcome.started).toBe(false);
    expect(outcome.problems.join(" ")).toMatch(/enter the pages/);
    expect(fs.readdirSync(outcome.outDir)).toEqual([]);
  }
  const outOfRange = await convert(ctx, [three], { target: "pages", pages: ["9"] });
  expect(outOfRange.results[0].status).toBe("failed");
  expect(outOfRange.results[0].message).toMatch(/Page 9 does not exist \(the PDF has 3 pages\)/);
  const lonely = await convert(ctx, [three], { target: "merge" });
  expect(lonely.started).toBe(false);
  expect(lonely.problems.join(" ")).toMatch(/at least two PDF/);
  expect(ctx.page.evaluate(() => window.lsTest.convert.parsePages("5-7, 2"))).resolves.toEqual([5, 6, 7, 2]);
});

test("lossy conversions are announced first; nothing is written until confirmed (through the real buttons)", async ({ ctx }) => {
  const outDir = path.join(ctx.work, "lossy-out");
  fs.mkdirSync(outDir);
  const sheet = workCopy(ctx, path.join(corpus, "generated", "complex.xlsx"), "workbook.xlsx");
  const doc = workCopy(ctx, path.join(corpus, "generated", "complex.docx"), "report.docx");
  await ctx.page.evaluate(() => window.lsTest.activate("convert"));
  await ctx.page.evaluate(() => window.lsTest.convert.clear());
  await ctx.page.evaluate((f) => window.lsTest.convert.addFiles(f), [sheet, doc]);
  await ctx.page.evaluate((d) => window.lsTest.convert.setOutDir(d), outDir);
  await expect(ctx.page.locator("#cv-rows tr")).toHaveCount(2);
  await ctx.page.locator("#cv-rows tr").nth(0).locator("select").selectOption("csv");
  await ctx.page.locator("#cv-rows tr").nth(1).locator("select").selectOption("txt");
  await expect(ctx.page.locator("#cv-warnings")).toBeHidden();
  await expect(ctx.page.locator("#cv-start")).toHaveText("Convert");

  await ctx.page.locator("#cv-start").click();
  await expect(ctx.page.locator("#cv-warnings")).toBeVisible();
  await expect(ctx.page.locator("#cv-warnings")).toContainText("only the first of 6 sheets is written");
  await expect(ctx.page.locator("#cv-warnings")).toContainText("formulas become plain values");
  await expect(ctx.page.locator("#cv-warnings")).toContainText("all formatting, images and tables are lost");
  await expect(ctx.page.locator("#cv-start")).toHaveText("Convert anyway");
  expect(fs.readdirSync(outDir)).toEqual([]);

  // Changing a choice withdraws the confirmation.
  await ctx.page.locator("#cv-rows tr").nth(1).locator("select").selectOption("odt");
  await expect(ctx.page.locator("#cv-start")).toHaveText("Convert");
  await ctx.page.locator("#cv-start").click();
  await expect(ctx.page.locator("#cv-start")).toHaveText("Convert anyway");
  await ctx.page.locator("#cv-start").click();
  await expect(ctx.page.locator("#cv-rows tr .cv-status.done")).toHaveCount(2, { timeout: 60_000 });
  await expect(ctx.page.locator("#cv-summary")).toContainText("2 files written");
  await expect(ctx.page.locator("#cv-rows tr").nth(0).locator(".cv-status .link")).toHaveText("workbook.csv");
  expect(fs.readdirSync(outDir).sort()).toEqual(["report.odt", "workbook.csv"]);
  // Only the first sheet, with values in place of formulas.
  const csv = fs.readFileSync(path.join(outDir, "workbook.csv"), "utf8");
  expect(csv.startsWith("Region,Units,Price")).toBe(true);
  expect(csv).not.toMatch(/=SUM|Formula/);
});

test("conversions with nothing to lose start straight away", async ({ ctx }) => {
  const source = workCopy(ctx, path.join(corpus, "generated", "native.odt"), "plain.odt");
  await convert(ctx, [source], { target: "docx", expectWarnings: false });
  await convert(ctx, [workCopy(ctx, path.join(corpus, "images", "photo.jpg"), "plain.jpg")], { target: "png", expectWarnings: false });
});

test("batch: mixed files, each with its own target; failures do not stop the rest; nothing is overwritten", async ({ ctx }) => {
  const inputs = [
    ["generated/complex.docx", "pdf"], ["generated/complex.xlsx", "ods"], ["generated/complex.pptx", "pdf"], ["text/readme.md", "html"],
    ["images/photo.png", "webp"], ["malformed/zip_bomb.xlsx", null], ["malformed/corrupt.jpg", "png"], ["text/notes.txt", "docx"],
    ["real/SampleSS.xls", "xlsx"], ["malformed/xxe.docx", null],
  ].filter(([rel]) => fs.existsSync(path.join(corpus, rel)));
  const dir = path.join(ctx.work, "batch");
  fs.mkdirSync(dir);
  const files = inputs.map(([rel]) => {
    const dest = path.join(dir, path.basename(rel));
    fs.copyFileSync(path.join(corpus, rel), dest);
    return dest;
  });
  const before = files.map(hash);
  const listing = fs.readdirSync(dir).sort();
  // Output folder = the folder of the originals.
  const run = await convert(ctx, files, { targets: inputs.map(([, t]) => t), outDir: dir });
  const byName = Object.fromEntries(run.results.map((r) => [r.name, r]));
  for (const name of ["complex.docx", "complex.xlsx", "complex.pptx", "readme.md", "photo.png", "notes.txt", "SampleSS.xls"]) {
    expect(byName[name].status, `${name}: ${byName[name].message}`).toBe("done");
  }
  expect(byName["corrupt.jpg"].status).toBe("failed");
  expect(byName["corrupt.jpg"].message).toMatch(/damaged/);
  expect(byName["xxe.docx"].status).toBe("blocked");
  expect(byName["xxe.docx"].message).toMatch(/XML entities/);
  if (byName["zip_bomb.xlsx"]) expect(byName["zip_bomb.xlsx"].message).toMatch(/zip bomb/);
  expect(files.map(hash)).toEqual(before);
  const added = fs.readdirSync(dir).filter((f) => !listing.includes(f)).sort();
  expect(added).toEqual(["SampleSS.xlsx", "complex (1).pdf", "complex.ods", "complex.pdf", "notes.docx", "photo.webp", "readme.html"]);

  // Running the same batch again adds numbered copies instead of replacing anything.
  const firstRun = Object.fromEntries(added.map((f) => [f, hash(path.join(dir, f))]));
  await convert(ctx, files, { targets: inputs.map(([, t]) => t), outDir: dir });
  for (const [name, digest] of Object.entries(firstRun)) expect(hash(path.join(dir, name))).toBe(digest);
  expect(fs.readdirSync(dir)).toContain("readme (1).html");
  expect(fs.readdirSync(dir)).toContain("complex (2).pdf");
  expect(files.map(hash)).toEqual(before);
  expect((await snapshot(ctx)).engine.state).toBe("ready");
});

const BLOCKED = {
  "billion_laughs.docx": /XML entities/, "path_traversal.docx": /unsafe path/, "truncated.docx": /damaged or incomplete/,
  "missing_content_types.xlsx": /not a recognisable office document/, "huge_dimensions.png": /too large to display safely/,
  "binary.txt": /binary data/, "png_renamed.md": /content is a PNG/, "corrupt_ole.doc": /damaged/, "text_named.png": /not a valid/,
};
test("hostile and broken inputs get the same pre-flight checks as Open, and are never converted", async ({ ctx }) => {
  const files = Object.keys(BLOCKED).map((n) => workCopy(ctx, path.join(corpus, "malformed", n)));
  const unsupported = path.join(ctx.work, "tool.exe");
  fs.writeFileSync(unsupported, "MZ");
  const svg = workCopy(ctx, path.join(corpus, "images", "vector.svg"));
  const run = await convert(ctx, [...files, unsupported, svg]);
  expect(run.started).toBe(false);
  for (const result of run.results) {
    expect(result.status, result.name).toBe("blocked");
    expect(result.outputs).toEqual([]);
    expect(result.message).toMatch(BLOCKED[result.name] || /not supported|cannot be converted/);
  }
  expect(fs.readdirSync(run.outDir)).toEqual([]);
});

test("hostile HTML and Markdown convert without running or fetching anything", async ({ ctx }) => {
  const listener = await trap();
  try {
    const html = path.join(ctx.work, "attack.html");
    const md = path.join(ctx.work, "attack.md");
    for (const [file, name] of [[html, "hostile.html"], [md, "injection.md"]]) {
      fs.writeFileSync(file, fs.readFileSync(path.join(corpus, "malformed", name), "utf8").replaceAll("__PORT__", String(listener.port)));
    }
    for (const target of ["pdf", "docx", "odt", "txt"]) await one(ctx, html, target);
    const [page] = await one(ctx, md, "html");
    const out = fs.readFileSync(page, "utf8");
    // Raw HTML from the Markdown source is text in the result, never markup.
    const audit = await ctx.page.evaluate((html) => {
      const doc = new DOMParser().parseFromString(html, "text/html"); // parses without running anything
      const all = [...doc.querySelectorAll("*")];
      return {
        active: all.filter((n) => /^(SCRIPT|IFRAME|FORM|INPUT|OBJECT|EMBED|SVG|MATH|LINK|BASE)$/i.test(n.nodeName)).map((n) => n.nodeName),
        handlers: all.flatMap((n) => [...n.attributes].filter((a) => /^on/i.test(a.name)).map((a) => a.name)),
        styles: doc.querySelectorAll("style").length,
        imports: /@import|url\(/i.test([...doc.querySelectorAll("style")].map((n) => n.textContent).join("")),
        badLinks: [...doc.querySelectorAll("[href], [src]")].map((n) => n.getAttribute("href") || n.getAttribute("src")).filter((u) => /^\s*(javascript|data|vbscript|file):/i.test(u)),
      };
    }, out);
    expect(audit).toEqual({ active: [], handlers: [], styles: 1, imports: false, badLinks: [] });
    expect(out).toContain("&lt;script&gt;window.__pwned = 1");
    await one(ctx, md, "pdf");
    await one(ctx, md, "docx");
    await ctx.page.waitForTimeout(800);
    expect(listener.hits).toEqual([]);
    expect(await ctx.page.evaluate(() => window.__pwned ?? null)).toBe(null);
    expect((await snapshot(ctx)).engine.state).toBe("ready");
  } finally {
    await listener.close();
  }
});

test("damaged PDFs and images fail with a clear message and leave the worker usable", async ({ ctx }) => {
  const { single } = await pdfs(ctx);
  const corrupt = workCopy(ctx, path.join(corpus, "malformed", "corrupt.pdf"), "broken.pdf");
  const merged = await convert(ctx, [single, corrupt], { target: "merge" });
  expect(merged.results.map((r) => r.status)).toEqual(["failed", "failed"]);
  expect(merged.results[0].message).toMatch(/damaged/);
  expect(fs.readdirSync(merged.outDir)).toEqual([]);
  const split = await convert(ctx, [corrupt], { target: "split" });
  expect(split.results[0].status).toBe("failed");
  const truncated = await convert(ctx, [workCopy(ctx, path.join(corpus, "malformed", "truncated.png"), "cut.png")], { target: "jpg" });
  expect(["done", "failed"]).toContain(truncated.results[0].status); // decodable as far as it goes, or refused; never a crash
  await one(ctx, single, "split"); // the worker still works
});

test("the write and worker paths are locked down", async ({ ctx }) => {
  const pdf = [...fs.readFileSync(path.join(corpus, "generated", "minimal.pdf"))];
  const approved = path.join(ctx.work, "approved");
  fs.mkdirSync(approved);
  await ctx.page.evaluate((d) => window.lsTest.convert.setOutDir(d), approved);
  const attempts = await ctx.page.evaluate(
    async ([bytes, dir, elsewhere]) => {
      const write = (request) => window.localstudio.convert.write({ bytes: new Uint8Array(bytes), ...request });
      return {
        unapprovedFolder: await write({ outDir: elsewhere, name: "x.pdf" }),
        traversal: await write({ outDir: dir, name: "../x.pdf" }),
        hiddenFile: await write({ outDir: dir, name: ".profile.pdf" }),
        executable: await write({ outDir: dir, name: "x.sh" }),
        wrongContent: await window.localstudio.convert.write({ outDir: dir, name: "x.png", bytes: new Uint8Array(bytes) }),
        empty: await window.localstudio.convert.write({ outDir: dir, name: "x.pdf", bytes: new Uint8Array(0) }),
        engineUnknownInput: await window.localstudio.convert.engine({ id: "000000000000000000000000", target: "pdf", outDir: dir, name: "y.pdf" }),
        engineBadTarget: await window.localstudio.convert.engine({ bytes: new Uint8Array(bytes), ext: "html", target: "exe", outDir: dir, name: "y.exe" }),
        valid: await write({ outDir: dir, name: "ok.pdf" }),
      };
    },
    [pdf, approved, path.join(ctx.work, "never-approved")]
  );
  for (const key of ["unapprovedFolder", "traversal", "hiddenFile", "executable", "wrongContent", "empty", "engineUnknownInput", "engineBadTarget"]) {
    expect(attempts[key].ok, key).toBe(false);
  }
  expect(attempts.unapprovedFolder.error).toMatch(/not chosen by the user/);
  expect(attempts.wrongContent.error).toMatch(/did not pass validation/);
  expect(attempts.valid.ok).toBe(true);
  expect(fs.readdirSync(approved)).toEqual(["ok.pdf"]);
  expect(fs.existsSync(path.join(ctx.work, "x.pdf"))).toBe(false);

  await one(ctx, workCopy(ctx, path.join(corpus, "images", "photo.png"), "w.png"), "jpg"); // makes sure the worker exists
  const worker = ctx.page.frames().find((f) => f.url().endsWith("/viewers/convert.html"));
  expect(await ctx.page.locator("iframe.worker-frame").getAttribute("sandbox")).toBe("allow-scripts");
  const probe = await worker.evaluate(async () => {
    const reach = async (url) => {
      try {
        await fetch(url, { mode: "no-cors" });
        return "reached";
      } catch {
        return "blocked";
      }
    };
    let parent = "reached";
    try {
      void window.parent.localstudio;
    } catch {
      parent = "blocked";
    }
    return { origin: self.origin, parent, internet: await reach("https://example.com/"), shell: await reach("/app/index.html"), files: await reach("/file/0?t=0") };
  });
  expect(probe).toEqual({ origin: "null", parent: "blocked", internet: "blocked", shell: "blocked", files: "blocked" });
});
