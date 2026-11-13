// Built-in text/code editor: open, edit, save byte-exactly; encodings, line
// endings, validation, conflicts, large files, hostile input, isolation.
import fs from "node:fs";
import path from "node:path";
import {
  answerDialogs, close, corpus, dialogLog, expect, keep, open, save, snapshot, tabState, test, trySave,
  viewerFrame, waitFor, workCopy,
} from "./helpers.mjs";

const textDir = path.join(corpus, "text");
const URDU = "یہ ترمیم ہے";

/** How each corpus file is stored: [encoding, BOM bytes, line ending, language shown, text appended by the test]. */
const FILES = {
  "sample.json": ["utf8", "", "\n", "JSON", null],
  "config.yaml": ["utf8", "", "\n", "YAML", `note: "${URDU}"`],
  "data.xml": ["utf8", "", "\n", "XML", `<!-- ${URDU} -->`],
  "settings.toml": ["utf8", "", "\n", "TOML", `note = "${URDU}"`],
  "app.ini": ["utf8", "", "\n", "INI", `note=${URDU}`],
  "notes.txt": ["utf8", "", "\n", "Plain text", URDU],
  "service.log": ["utf8", "", "\n", "Log", `2026-11-13T10:01:00Z WARN ${URDU}`],
  "readme.md": ["utf8", "", "\n", "Markdown", `\n${URDU}`],
  "crlf.json": ["utf8", "", "\r\n", "JSON", null],
  "crlf_rtl.txt": ["utf8", "", "\r\n", "Plain text", URDU],
  "bom.yaml": ["utf8", "efbbbf", "\n", "YAML", `note: "${URDU}"`],
  "utf16le_bom.txt": ["utf16le", "fffe", "\r\n", "Plain text", URDU],
  "utf16be_bom.xml": ["utf16be", "feff", "\n", "XML", `<!-- ${URDU} -->`],
  "latin1.txt": ["latin1", "", "\n", "Plain text", "Übergröße naïve"],
  "classic_mac.txt": ["utf8", "", "\r", "Plain text", "delta"],
  "empty.log": ["utf8", "", "\n", "Log", "first line"],
};

// Independent of the app's own codec: Windows-1252 via the platform decoder.
const CP1252 = new Map([...new TextDecoder("windows-1252").decode(Uint8Array.from({ length: 256 }, (_, i) => i))].map((ch, i) => [ch, i]));
function encodeAs(text, encoding) {
  if (encoding === "utf16be") return Buffer.from(text, "utf16le").swap16();
  if (encoding === "latin1") return Buffer.from([...text].map((ch) => CP1252.get(ch)));
  return Buffer.from(text, encoding);
}
function decodeAs(buf, encoding) {
  if (encoding === "utf16be") return Buffer.from(buf).swap16().toString("utf16le");
  if (encoding === "latin1") return new TextDecoder("windows-1252").decode(buf);
  return buf.toString(encoding);
}

const inFrame = async (ctx, id, fn, arg) => (await viewerFrame(ctx, id)).evaluate(fn, arg);
const append = (ctx, id, text) => inFrame(ctx, id, (t) => window.lsViewer.append(t), text);

for (const [name, [encoding, bomHex, eol, language, addition]] of Object.entries(FILES)) {
  test(`edit + save keeps bytes, encoding and line endings: ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(textDir, name), `t-${name}`);
    const original = fs.readFileSync(file);
    const bom = Buffer.from(bomHex, "hex");
    const { result, tab } = await open(ctx, file);
    expect(result.ok, result.error).toBe(true);
    expect(result.kind).toBe("text");
    expect(tab.loaded && !tab.failed, tab.error || "").toBe(true);
    expect(tab.info.language).toBe(language);

    // What the editor shows is exactly what is on disk.
    const shown = await inFrame(ctx, result.id, () => window.lsViewer.getText());
    expect(encodeAs(shown, encoding).equals(original.subarray(bom.length))).toBe(true);

    // JSON files get a structural edit that keeps them valid; the rest get a line appended.
    let expectedText;
    if (addition === null) {
      expectedText = shown.replace('"name": "LocalStudio"', `"name": "LocalStudio", "note": "${URDU}"`);
      await inFrame(ctx, result.id, (t) => window.lsViewer.setText(t), expectedText);
    } else {
      expectedText = `${shown}${shown === "" ? "" : eol}${addition}`;
      await append(ctx, result.id, `${shown === "" ? "" : "\n"}${addition}`);
    }
    await waitFor(ctx, result.id, "tab.dirty");
    // Nothing is written until the user saves.
    expect(fs.readFileSync(file).equals(original)).toBe(true);

    const saved = await save(ctx, result.id);
    const onDisk = fs.readFileSync(file);
    expect(onDisk.equals(Buffer.concat([bom, encodeAs(expectedText, encoding)]))).toBe(true);
    expect(decodeAs(onDisk.subarray(bom.length), encoding)).toContain(addition ?? URDU);
    expect(saved.verified).toBe(true);
    expect(saved.losses).toEqual([]);
    expect(fs.readFileSync(saved.backupPath).equals(original)).toBe(true);
    expect((await tabState(ctx, result.id)).dirty).toBe(false);
    expect((await dialogLog(ctx)).length).toBe(0);
    keep("text", file, name);
    await close(ctx, result.id);
  });
}

test("editor features: line numbers, highlighting, search, word wrap toggle", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(textDir, "sample.json"), "features.json"));
  const frame = await viewerFrame(ctx, result.id);
  let state = await frame.evaluate(() => window.lsViewer.state());
  expect(state.lineNumbers).toBe(true);
  expect(state.highlighted).toBe(true);
  expect(state.wrap).toBe(false);
  expect(await frame.evaluate(() => window.lsViewer.countMatches("localstudio"))).toBe(1);

  await frame.locator("button", { hasText: "Wrap" }).click();
  expect((await frame.evaluate(() => window.lsViewer.state())).wrap).toBe(true);
  await expect(frame.locator(".cm-lineWrapping")).toHaveCount(1);
  await frame.locator("button", { hasText: "Wrap" }).click();
  await expect(frame.locator(".cm-lineWrapping")).toHaveCount(0);

  await frame.locator("button", { hasText: "Find" }).click();
  await expect(frame.locator(".cm-search")).toBeVisible();
  await frame.locator(".cm-search input[name=search]").fill("values");
  await frame.locator(".cm-search button[name=next]").click();
  expect(await frame.evaluate(() => window.lsViewer.selection())).toBe("values");
  state = await frame.evaluate(() => window.lsViewer.state());
  expect(state.dirty).toBe(false);
  await close(ctx, result.id);
});

test("right-to-left lines are laid out right-to-left", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(textDir, "notes.txt"), "rtl.txt"));
  const frame = await viewerFrame(ctx, result.id);
  const directions = await frame.evaluate(() =>
    [...document.querySelectorAll(".cm-line")].map((line) => [line.textContent.slice(0, 6), getComputedStyle(line).unicodeBidi])
  );
  expect(directions.every(([, bidi]) => bidi === "plaintext")).toBe(true);
  // Urdu text hugs the right edge of its line, English text the left edge.
  const measure = () => frame.evaluate(() => {
    const side = (line) => {
      const range = document.createRange();
      range.selectNodeContents(line);
      const text = range.getBoundingClientRect();
      const box = line.getBoundingClientRect();
      return box.right - text.right < text.left - box.left ? "right" : "left";
    };
    const lines = [...document.querySelectorAll(".cm-line")];
    return { english: side(lines[0]), urdu: side(lines.find((l) => /^[\u0600-\u06ff]/.test(l.textContent))) };
  });
  await expect.poll(measure, { timeout: 5000 }).toEqual({ english: "left", urdu: "right" });
  await close(ctx, result.id);
});

const INVALID = {
  "sample.json": ['{"a": 1,}', /JSON|Unexpected|Expected/i],
  "config.yaml": ["a: [1, 2\nb: {", /flow|sequence|collection|expected/i],
  "data.xml": ["<a><b></a>", /mismatch|tag|error/i],
  "settings.toml": ['title = "x"\ntitle = "y"\n= 3', /invalid|duplicate|expected|redefin/i],
};

for (const [name, [broken, message]] of Object.entries(INVALID)) {
  test(`syntax errors are reported on save but can be saved anyway: ${name}`, async ({ ctx }) => {
    const file = workCopy(ctx, path.join(textDir, name), `invalid-${name}`);
    const original = fs.readFileSync(file);
    const { result } = await open(ctx, file);
    await inFrame(ctx, result.id, (t) => window.lsViewer.setText(t), broken);
    await waitFor(ctx, result.id, "tab.dirty");

    await answerDialogs(ctx, [1]); // Cancel
    const cancelled = await trySave(ctx, result.id);
    expect(cancelled.ok).toBe(false);
    expect(cancelled.canceled).toBe(true);
    const [dialog] = await dialogLog(ctx);
    expect(dialog.message).toMatch(/syntax errors/);
    expect(dialog.detail).toMatch(message);
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect((await tabState(ctx, result.id)).dirty).toBe(true);

    await answerDialogs(ctx, [0]); // Save Anyway
    const saved = await trySave(ctx, result.id);
    expect(saved.ok).toBe(true);
    expect(saved.problems.length).toBeGreaterThan(0);
    expect(fs.readFileSync(file).toString("utf8")).toBe(broken);
    await dialogLog(ctx);
    await close(ctx, result.id);
  });
}

test("valid files and types without a checker save without any prompt", async ({ ctx }) => {
  for (const name of ["sample.json", "app.ini", "service.log"]) {
    const file = workCopy(ctx, path.join(textDir, name), `noprompt-${name}`);
    const { result } = await open(ctx, file);
    await append(ctx, result.id, name.endsWith(".json") ? "\n" : "\n{{{ not json");
    await waitFor(ctx, result.id, "tab.dirty");
    await save(ctx, result.id);
    expect(await dialogLog(ctx)).toEqual([]);
    await close(ctx, result.id);
  }
});

test("a file changed on disk is not overwritten without asking", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(textDir, "notes.txt"), "conflict.txt");
  const { result } = await open(ctx, file);
  await append(ctx, result.id, "\nmine");
  await waitFor(ctx, result.id, "tab.dirty");
  const external = Buffer.from("written by another program\n");
  fs.writeFileSync(file, external);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));

  await answerDialogs(ctx, [1]); // Cancel
  const cancelled = await trySave(ctx, result.id);
  expect(cancelled.ok).toBe(false);
  expect((await dialogLog(ctx))[0].message).toMatch(/changed by another program/);
  expect(fs.readFileSync(file).equals(external)).toBe(true);

  await answerDialogs(ctx, [0]); // Overwrite
  const saved = await trySave(ctx, result.id);
  expect(saved.ok).toBe(true);
  expect(fs.readFileSync(file).toString()).toMatch(/mine$/);
  // The backup holds the other program's version, so nothing is lost.
  expect(fs.readFileSync(saved.backupPath).equals(external)).toBe(true);
  await dialogLog(ctx);

  // A second save, with no further outside change, does not ask again.
  await append(ctx, result.id, "\nagain");
  await save(ctx, result.id);
  expect(await dialogLog(ctx)).toEqual([]);
  await close(ctx, result.id);
});

test("closing with 'Don't Save' leaves a text file untouched; 'Save' writes it", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(textDir, "app.ini"), "close.ini");
  const original = fs.readFileSync(file);
  let { result } = await open(ctx, file);
  await append(ctx, result.id, "\nextra=1");
  await waitFor(ctx, result.id, "tab.dirty");
  await expect(ctx.page.locator("#tabs .tab.is-dirty")).toHaveCount(1);
  await close(ctx, result.id, "discard");
  expect(fs.readFileSync(file).equals(original)).toBe(true);

  ({ result } = await open(ctx, file));
  await append(ctx, result.id, "\nextra=2");
  await waitFor(ctx, result.id, "tab.dirty");
  expect(await close(ctx, result.id, "save")).toBe(true);
  expect(fs.readFileSync(file).toString()).toMatch(/extra=2$/);
});

test("Save As writes a new file, continues in it, and leaves the original alone", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(textDir, "crlf.json"), "saveas-src.json");
  const original = fs.readFileSync(file);
  const { result } = await open(ctx, file);
  const text = await inFrame(ctx, result.id, () => window.lsViewer.getText());
  await inFrame(ctx, result.id, (t) => window.lsViewer.setText(t), text.replace("LocalStudio", "Copy"));
  const target = path.join(ctx.work, "saveas-copy.json");
  const outcome = await ctx.page.evaluate(([id, t]) => window.lsTest.saveAs(id, "saveas", t), [result.id, target]);
  expect(outcome.ok).toBe(true);
  await ctx.page.waitForFunction((t) => window.lsTest.snapshot().tabs.some((tab) => tab.path === t && tab.loaded), target);
  expect(fs.readFileSync(file).equals(original)).toBe(true);
  const copy = fs.readFileSync(target).toString();
  expect(copy).toContain('"name": "Copy"');
  expect(copy.includes("\r\n") && !/[^\r]\n/.test(copy)).toBe(true); // still CRLF
  const snap = await snapshot(ctx);
  expect(snap.tabs.some((t) => t.path === file)).toBe(false);
  await close(ctx, snap.tabs.find((t) => t.path === target).id);
});

test("mixed line endings are flagged and normalised to the dominant style on save", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(textDir, "mixed_eol.txt"), "mixed.txt");
  const { result, tab } = await open(ctx, file);
  expect(tab.banners.map((b) => b.message).join(" ")).toMatch(/mixes line endings.*CRLF/);
  await append(ctx, result.id, "\nfive");
  await waitFor(ctx, result.id, "tab.dirty");
  const saved = await save(ctx, result.id);
  expect(fs.readFileSync(file).toString()).toBe("one\r\ntwo\r\nthree\r\nfour\r\n\r\nfive");
  expect(saved.losses).toEqual([]);
  await close(ctx, result.id);
});

test("text that no longer fits its legacy encoding is saved as UTF-8, and the change is reported", async ({ ctx }) => {
  const file = workCopy(ctx, path.join(textDir, "latin1.txt"), "latin1-urdu.txt");
  const { result, tab } = await open(ctx, file);
  expect(tab.banners.map((b) => b.message).join(" ")).toMatch(/Windows-1252/);
  await append(ctx, result.id, `\n${URDU}`);
  await waitFor(ctx, result.id, "tab.dirty");
  const saved = await save(ctx, result.id);
  expect(fs.readFileSync(file).toString("utf8")).toContain(`Café déjà vu — façade\nSecond line: £5\n\n${URDU}`);
  expect(saved.losses).toEqual([{ feature: "text encoding", before: "windows-1252", after: "utf-8" }]);
  const banners = (await tabState(ctx, result.id)).banners.map((b) => b.message).join(" ");
  expect(banners).toMatch(/cannot store.*UTF-8/);
  await close(ctx, result.id);
});

test("a 100 MB log opens read-only, stays responsive, and cannot be modified", async ({ ctx }) => {
  const file = path.join(ctx.work, "huge.log");
  const fd = fs.openSync(file, "w");
  let lines = 0;
  for (let written = 0; written < 100 * 1024 * 1024; ) {
    let chunk = "";
    for (let i = 0; i < 20000; i++, lines++) {
      chunk += `2026-11-13T10:00:00Z INFO  worker-${lines % 16} request id=${String(lines).padStart(8, "0")} path=/api/v1/items/${lines % 977} status=200\n`;
    }
    written += fs.writeSync(fd, chunk);
  }
  fs.closeSync(fd);
  const stat = fs.statSync(file);
  expect(stat.size).toBeGreaterThan(100 * 1024 * 1024);

  const started = Date.now();
  const { result, tab } = await open(ctx, file);
  const openMs = Date.now() - started;
  expect(tab.loaded).toBe(true);
  expect(openMs).toBeLessThan(15_000);
  expect(tab.info.readOnly).toBe(true);
  expect(tab.info.lines).toBe(lines + 1);
  expect(tab.banners.map((b) => b.message).join(" ")).toMatch(/read-only/);
  await expect(ctx.page.locator("#save-btn")).toBeDisabled();

  const frame = await viewerFrame(ctx, result.id);
  // Virtualised: only the visible lines exist in the page.
  expect(await frame.evaluate(() => document.querySelectorAll(".cm-line").length)).toBeLessThan(300);
  expect((await frame.evaluate(() => window.lsViewer.state())).highlighted).toBe(false);

  // Jump to the end and read the last line.
  const last = await frame.evaluate(async () => {
    const scroller = document.querySelector(".cm-scroller");
    scroller.scrollTop = scroller.scrollHeight;
    await new Promise((r) => setTimeout(r, 400));
    const all = [...document.querySelectorAll(".cm-line")].map((l) => l.textContent).filter(Boolean);
    return all[all.length - 1];
  });
  expect(last).toContain(`id=${String(lines - 1).padStart(8, "0")}`);

  // Search the whole file while measuring the longest stall of the page.
  const search = await frame.evaluate(async () => {
    let worst = 0;
    let lastTick = performance.now();
    let running = true;
    const tick = () => {
      const now = performance.now();
      worst = Math.max(worst, now - lastTick);
      lastTick = now;
      if (running) setTimeout(tick);
    };
    tick();
    const t0 = performance.now();
    const rare = await window.lsViewer.largeFind().search("id=00700000");
    const common = await window.lsViewer.largeFind().search("worker-7 request");
    running = false;
    return { rare, common, ms: Math.round(performance.now() - t0), worst: Math.round(worst), selected: window.lsViewer.selection() };
  });
  expect(search.rare).toBe(1);
  expect(search.common).toBe(Math.floor((lines + 8) / 16));
  expect(search.selected).toBe("worker-7 request");
  expect(search.worst).toBeLessThan(250);
  expect(search.ms).toBeLessThan(10_000);
  test.info().annotations.push({ type: "large-log", description: JSON.stringify({ openMs, lines, ...search }) });

  // Typing does nothing, and the app refuses to save.
  await frame.locator(".cm-content").click();
  await ctx.page.keyboard.type("hello");
  expect((await tabState(ctx, result.id)).dirty).toBe(false);
  expect((await trySave(ctx, result.id)).ok).toBe(false);
  await close(ctx, result.id);
  const after = fs.statSync(file);
  expect(after.size).toBe(stat.size);
  expect(after.mtimeMs).toBe(stat.mtimeMs);
});

test("a 12 MB file is editable (without highlighting) and saves correctly", async ({ ctx }) => {
  const file = path.join(ctx.work, "medium.json");
  const rows = [];
  for (let i = 0; rows.length < 150_000; i++) rows.push(`  {"id": ${i}, "name": "item-${i}", "tags": ["a", "b", "c"], "ok": true}`);
  fs.writeFileSync(file, `[\n${rows.join(",\n")}\n]\n`);
  expect(fs.statSync(file).size).toBeGreaterThan(10 * 1024 * 1024);
  const { result, tab } = await open(ctx, file);
  expect(tab.info.readOnly).toBe(false);
  expect((await inFrame(ctx, result.id, () => window.lsViewer.state())).highlighted).toBe(false);
  await append(ctx, result.id, "\n");
  await waitFor(ctx, result.id, "tab.dirty");
  const saved = await save(ctx, result.id);
  expect(saved.losses).toEqual([]);
  const text = fs.readFileSync(file, "utf8");
  expect(text.endsWith("]\n\n")).toBe(true);
  expect(JSON.parse(text)).toHaveLength(150_000);
  await close(ctx, result.id);
});

const REJECTED = {
  "binary.txt": /binary data/,
  "png_renamed.md": /content is a PNG image/,
  "odd_utf16.txt": /odd number of bytes/,
  "utf32.txt": /UTF-32/,
  "bad_bom.json": /claims to be UTF-8/,
};
for (const [name, message] of Object.entries(REJECTED)) {
  test(`not really text, blocked before opening: ${name}`, async ({ ctx }) => {
    const { result } = await open(ctx, workCopy(ctx, path.join(corpus, "malformed", name)));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(message);
  });
}

test("the editor frame is isolated: no shell access, no storage, strict CSP", async ({ ctx }) => {
  const { result } = await open(ctx, workCopy(ctx, path.join(textDir, "notes.txt"), "isolated.txt"));
  const frame = await viewerFrame(ctx, result.id);
  const probe = await frame.evaluate(async () => {
    const attempt = (fn) => {
      try {
        return String(fn());
      } catch (err) {
        return `blocked:${err.name}`;
      }
    };
    let network = "reached";
    try {
      await fetch("/app/index.html");
    } catch {
      network = "blocked";
    }
    // Code injection routes a page script could use (not the debugger's own eval).
    setTimeout("window.__probeEval = 1", 0);
    const inline = document.createElement("script");
    inline.textContent = "window.__probeInline = 1";
    document.body.append(inline);
    const button = document.createElement("button");
    button.setAttribute("onclick", "window.__probeAttr = 1");
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const evaluated = window.__probeEval || window.__probeInline || window.__probeAttr ? "ran" : "blocked";
    return {
      origin: self.origin,
      bridge: typeof window.localstudio,
      parentBridge: attempt(() => typeof window.parent.localstudio),
      parentDom: attempt(() => window.parent.document.title),
      storage: attempt(() => typeof localStorage.length),
      network,
      evaluated,
    };
  });
  expect(probe).toEqual({
    origin: "null",
    bridge: "undefined",
    parentBridge: "blocked:SecurityError",
    parentDom: "blocked:SecurityError",
    storage: "blocked:SecurityError",
    network: "blocked",
    evaluated: "blocked",
  });
  const sandbox = await ctx.page.evaluate((id) => window.lsTest.frameOf(id).getAttribute("sandbox"), result.id);
  expect(sandbox).toBe("allow-scripts");
  const headers = await ctx.page.evaluate(async () => {
    const res = await fetch("/viewers/text.html");
    return { csp: res.headers.get("content-security-policy"), shellPath: (await fetch("/app/viewers/text.html")).status };
  });
  expect(headers.csp).toMatch(/default-src 'none'/);
  expect(headers.csp).toMatch(/sandbox allow-scripts/);
  expect(headers.csp).not.toMatch(/unsafe/);
  expect(headers.shellPath).toBe(404);
  await close(ctx, result.id);
});

test("text files appear in recent files and need no office engine", async ({ ctx }) => {
  const { result, tab } = await open(ctx, workCopy(ctx, path.join(textDir, "notes.txt"), "noengine.txt"));
  expect(result.kind).toBe("text");
  expect(tab.viewer).toBe(true);
  const recents = await ctx.page.evaluate(() => window.localstudio.getRecents());
  expect(recents[0].name).toBe("noengine.txt");
  await expect(ctx.page.locator("#recents .recent .kind.text").first()).toHaveText("T");
  await close(ctx, result.id);
});
