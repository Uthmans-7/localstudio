// Convert screen: drop files, choose a target format and an output folder.
//
// This page orchestrates only. Inputs are pre-flighted by the main process;
// office conversions run in the sandboxed engine; everything else runs in a
// sandboxed worker frame that is handed bytes and returns bytes; results
// are validated and written by the main process as new files.
"use strict";

/* global ls, el, $, toast, state, activate, renderChrome */

const cv = {
  items: [],
  outDir: null,
  running: false,
  confirmed: false, // lossy conversions were acknowledged for this run
  cancelled: false, // the user pressed Cancel during this run
  frame: null,
  ready: null,
  requests: new Map(),
};

// -------------------------------------------------------- worker frame ----

function workerFrame() {
  if (!cv.ready) {
    cv.ready = new Promise((resolve) => {
      cv.frameReady = resolve;
      cv.frame = el("iframe", { src: "/viewers/convert.html", sandbox: "allow-scripts", class: "worker-frame", title: "Conversion worker", "aria-hidden": "true", tabindex: "-1" });
      document.body.append(cv.frame);
    });
  }
  return cv.ready;
}

window.addEventListener("message", (event) => {
  if (!cv.frame || event.source !== cv.frame.contentWindow || event.origin !== "null") return;
  const message = event.data;
  if (message?.type === "ready") cv.frameReady();
  else if (message?.type === "progress") cv.onProgress?.(message);
  else if (message?.type === "result") {
    const settle = cv.requests.get(message.requestId);
    cv.requests.delete(message.requestId);
    settle?.(message);
  }
});

/** Run one job in the worker frame. @returns {Promise<{ok, outputs?, error?}>} */
async function inWorker(op, args, transfer = []) {
  await workerFrame();
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      cv.requests.delete(requestId);
      resolve({ ok: false, error: "The conversion took too long and was stopped." });
      // A stuck worker is discarded; the next job starts a fresh one.
      cv.frame?.remove();
      cv.frame = cv.ready = null;
    }, 180_000);
    cv.requests.set(requestId, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    cv.frame.contentWindow.postMessage({ type: "job", requestId, op, args }, "*", transfer);
  });
}

// ---------------------------------------------------------------- model ----

const targetOf = (item) => item.plan?.targets?.find((t) => t.id === item.target) || null;

function defaultTarget(plan) {
  const preferred = { document: "pdf", spreadsheet: "pdf", presentation: "pdf", markdown: "html", pdf: "split" }[plan.group];
  return (plan.targets.find((t) => t.id === preferred) || plan.targets[0]).id;
}

/** Things a conversion will lose, in plain words. */
function lossyWarnings(item) {
  const target = targetOf(item);
  if (!item.plan?.ok || !target) return [];
  const { facts, group, ext } = item.plan;
  const out = [];
  const say = (text) => out.push(`${item.name} → ${target.ext.toUpperCase()}: ${text}`);
  if (target.id === "csv") {
    if (facts.sheets > 1) say(`only the first of ${facts.sheets} sheets is written; the others are left out.`);
    else if (facts.sheets === null && group === "spreadsheet" && ext !== "csv" && ext !== "tsv") say("if the workbook has several sheets, only the first is written.");
    say("formulas become plain values; formatting, charts and images are lost.");
  }
  if (target.id === "txt") say("all formatting, images and tables are lost; only the text remains.");
  if (target.id === "html" && group === "document") say("page layout, headers and footers are not kept.");
  if (["doc", "xls", "ppt"].includes(target.id)) say("this older format cannot store some newer features, which may be lost.");
  if (target.id === "jpg") say(facts.alpha ? "transparent areas become white, and JPEG compression loses some detail." : "JPEG compression loses some detail.");
  if (target.id === "webp" && group === "image") say("WebP is written with lossy compression.");
  if (target.route === "slides") say("each slide becomes a picture; text and shapes are no longer editable, and notes are left out.");
  if (target.route === "markdown" && target.id !== "html") say("images referenced by file or web address are not included.");
  if (facts.macros && group !== "markdown") say("macros are not carried over.");
  if (facts.tracked && ["txt", "html", "pdf"].includes(target.id)) say("tracked changes are not kept as reviewable changes.");
  return out;
}

/** "3,1,5-7" -> [3,1,5,6,7]; null when the text is not a valid page list. */
function parsePages(text) {
  const pages = [];
  for (const part of String(text).split(",")) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 1 || to < 1 || Math.abs(to - from) > 5000) return null;
    for (let page = from; from <= to ? page <= to : page >= to; page += from <= to ? 1 : -1) pages.push(page);
  }
  return pages.length ? pages : null;
}

async function addFiles(paths) {
  for (const filePath of paths) {
    if (cv.items.some((item) => item.path === filePath)) continue;
    const item = { path: filePath, name: filePath.slice(filePath.lastIndexOf("/") + 1), plan: null, target: null, pages: "", status: "checking", message: "Checking…", outputs: [] };
    cv.items.push(item);
    renderConvert();
    const plan = await ls.convert.plan(filePath);
    item.plan = plan;
    if (plan.ok) {
      item.target = defaultTarget(plan);
      item.status = "ready";
      item.message = "";
      if (!cv.outDir) cv.outDir = plan.dir;
    } else {
      item.status = "blocked";
      item.message = plan.error;
    }
    renderConvert();
  }
  // Two or more PDFs are most likely there to be merged.
  const pdfs = cv.items.filter((i) => i.plan?.ok && i.plan.group === "pdf" && i.status === "ready");
  if (pdfs.length > 1 && pdfs.every((i) => i.target === "split")) for (const i of pdfs) i.target = "merge";
  cv.confirmed = false;
  renderConvert();
}

function removeItem(item) {
  if (item.plan?.ok) ls.convert.release([item.plan.id]);
  cv.items = cv.items.filter((i) => i !== item);
  cv.confirmed = false;
  renderConvert();
}

function clearItems() {
  ls.convert.release(cv.items.filter((i) => i.plan?.ok).map((i) => i.plan.id));
  cv.items = [];
  cv.confirmed = false;
  renderConvert();
}

// ------------------------------------------------------------- running ----

const readInput = async (item) => (await fetch(item.plan.fileUrl, { cache: "no-store" })).arrayBuffer();

function setStatus(items, status, message) {
  for (const item of [].concat(items)) {
    item.status = status;
    item.message = message;
  }
  renderConvert();
}

/** Write worker outputs as files; returns the list of written paths. */
async function writeOutputs(outputs, stem, ext) {
  const written = [];
  for (const output of outputs) {
    const result = await ls.convert.write({ outDir: cv.outDir, name: `${stem}${output.suffix || ""}.${ext}`, bytes: new Uint8Array(output.bytes) });
    if (!result.ok) throw new Error(result.error);
    written.push(result.path);
  }
  return written;
}

/** Convert one item (or one combined group). Throws with a user-facing message. */
async function runJob(items, target) {
  const first = items[0];
  const stem = first.plan.stem;
  const unwrap = (result) => {
    if (!result.ok) throw new Error(result.error);
    return result;
  };
  switch (target.route) {
    case "engine":
      return [unwrap(await ls.convert.engine({ id: first.plan.id, target: target.ext, outDir: cv.outDir, name: `${stem}.${target.ext}` })).path];
    case "slides": {
      const pdf = unwrap(await ls.convert.engine({ id: first.plan.id, target: "pdf" }));
      cv.onProgress = ({ done, total }) => setStatus(first, "running", `Rendering slide ${done} of ${total}…`);
      const result = unwrap(await inWorker("pdf-render", { bytes: pdf.bytes }, [pdf.bytes]));
      cv.onProgress = null;
      return writeOutputs(result.outputs, stem, "png");
    }
    case "markdown": {
      const html = unwrap(await inWorker("markdown-html", { bytes: await readInput(first), meta: first.plan.meta, title: stem }));
      if (target.id === "html") return writeOutputs(html.outputs, stem, "html");
      return [unwrap(await ls.convert.engine({ bytes: new Uint8Array(html.outputs[0].bytes), ext: "html", target: target.ext, outDir: cv.outDir, name: `${stem}.${target.ext}` })).path];
    }
    case "image":
      return writeOutputs(unwrap(await inWorker("image", { bytes: await readInput(first), format: first.plan.ext, to: target.ext })).outputs, stem, target.ext);
    case "image-pdf":
    case "images-pdf": {
      const images = [];
      for (const item of items) images.push({ bytes: await readInput(item), format: item.plan.ext });
      return writeOutputs(unwrap(await inWorker("images-pdf", { images })).outputs, items.length > 1 ? `${stem}-images` : stem, "pdf");
    }
    case "pdf-merge": {
      const files = [];
      for (const item of items) files.push(await readInput(item));
      return writeOutputs(unwrap(await inWorker("pdf-merge", { files })).outputs, `${stem}-merged`, "pdf");
    }
    case "pdf-split":
      return writeOutputs(unwrap(await inWorker("pdf-split", { bytes: await readInput(first) })).outputs, stem, "pdf");
    case "pdf-pages":
      return writeOutputs(unwrap(await inWorker("pdf-pages", { bytes: await readInput(first), order: parsePages(first.pages) })).outputs, `${stem}-pages`, "pdf");
    default:
      throw new Error("Unknown conversion.");
  }
}

/** @returns {Promise<{started: boolean, warnings?: string[], problems?: string[], results?: object[]}>} */
async function startConversion() {
  if (cv.running) return { started: false, problems: ["A conversion is already running."] };
  const ready = cv.items.filter((item) => item.plan?.ok && ["ready", "done", "failed", "cancelled"].includes(item.status));
  const problems = [];
  if (!ready.length) problems.push("Add at least one file that can be converted.");
  if (!cv.outDir) problems.push("Choose an output folder.");
  for (const item of ready) {
    const target = targetOf(item);
    if (!target) problems.push(`${item.name}: choose a target format.`);
    else if (target.needsPages && !parsePages(item.pages)) problems.push(`${item.name}: enter the pages to keep, for example 3,1,5-7.`);
  }
  if (ready.filter((i) => i.target === "merge").length === 1) problems.push("Merging needs at least two PDF files.");
  if (problems.length) {
    $("cv-summary").textContent = problems.join(" ");
    return { started: false, problems };
  }
  const warnings = ready.flatMap(lossyWarnings);
  if (warnings.length && !cv.confirmed) {
    cv.confirmed = true; // the next press of the button goes ahead
    renderConvert();
    return { started: false, warnings };
  }

  // One job per file, except "combine" targets, which take all their files together.
  const jobs = [];
  const groups = new Map();
  for (const item of ready) {
    const target = targetOf(item);
    if (target.combine) {
      if (!groups.has(target.id)) {
        groups.set(target.id, { items: [], target });
        jobs.push(groups.get(target.id));
      }
      groups.get(target.id).items.push(item);
    } else {
      jobs.push({ items: [item], target });
    }
  }

  cv.running = true;
  cv.cancelled = false;
  for (const item of ready) Object.assign(item, { status: "queued", message: "Waiting…", outputs: [] });
  renderConvert();
  for (const job of jobs) {
    if (cv.cancelled) {
      setStatus(job.items, "cancelled", "Cancelled");
      continue;
    }
    setStatus(job.items, "running", "Converting…");
    try {
      const written = await runJob(job.items, job.target);
      for (const item of job.items) item.outputs = written;
      // A job that finished writing before Cancel took effect keeps its result.
      setStatus(job.items, "done", written.length === 1 ? "Done" : `Done — ${written.length} files`);
    } catch (err) {
      cv.onProgress = null;
      if (cv.cancelled) setStatus(job.items, "cancelled", "Cancelled");
      else setStatus(job.items, "failed", err.message || "The conversion failed.");
    }
  }
  cv.running = false;
  cv.confirmed = false;
  const failed = ready.filter((i) => i.status === "failed").length;
  const skipped = ready.filter((i) => i.status === "cancelled").length;
  const files = new Set(ready.flatMap((i) => i.outputs)).size;
  $("cv-summary").textContent = `${files} file${files === 1 ? "" : "s"} written to ${cv.outDir}${failed ? ` · ${failed} could not be converted` : ""}${skipped ? ` · ${skipped} cancelled` : ""}`;
  renderConvert();
  return { started: true, results: convertSnapshot() };
}

/** Stop the running batch: abort the job in flight and skip the rest. Files already written stay. */
function cancelConversion() {
  if (!cv.running || cv.cancelled) return;
  cv.cancelled = true;
  ls.convert.cancel(); // an engine conversion in flight
  // A worker job in flight: discard the worker; a fresh one is created on demand.
  for (const settle of cv.requests.values()) settle({ ok: false, error: "Cancelled" });
  cv.requests.clear();
  cv.frame?.remove();
  cv.frame = cv.ready = null;
  renderConvert();
}

// ----------------------------------------------------------- rendering ----

const convertSnapshot = () =>
  cv.items.map((i) => ({
    name: i.name, path: i.path, ok: Boolean(i.plan?.ok), group: i.plan?.group || null, target: i.target, status: i.status,
    message: i.message, outputs: [...i.outputs], targets: (i.plan?.targets || []).map((t) => t.id), facts: i.plan?.facts || null,
  }));

function renderConvert() {
  const rows = $("cv-rows");
  rows.replaceChildren();
  cv.items.forEach((item, index) => {
    const select = el("select", { "aria-label": `Convert ${item.name} to`, onchange: (event) => {
      item.target = event.target.value;
      cv.confirmed = false;
      renderConvert();
    } });
    for (const target of item.plan?.targets || []) select.append(el("option", { value: target.id, text: target.label, selected: target.id === item.target }));
    select.disabled = cv.running || !item.plan?.ok;
    const choice = el("td", {}, item.plan?.ok ? [select] : [el("span", { class: "muted", text: "—" })]);
    if (targetOf(item)?.needsPages) {
      choice.append(el("input", { type: "text", class: "pages", value: item.pages, placeholder: "e.g. 3,1,5-7", "aria-label": `Pages of ${item.name}`, disabled: cv.running,
        oninput: (event) => (item.pages = event.target.value) }));
    }
    const result = el("td", { class: `cv-status ${item.status}` }, [el("span", { text: item.message })]);
    for (const output of item.outputs.slice(0, 3)) {
      result.append(el("button", { class: "link", text: output.slice(output.lastIndexOf("/") + 1), title: `Show ${output} in its folder`, onclick: () => ls.convert.reveal(output) }));
    }
    if (item.outputs.length > 3) result.append(el("span", { class: "muted", text: `and ${item.outputs.length - 3} more` }));
    const move = (delta) => () => {
      const to = index + delta;
      if (to < 0 || to >= cv.items.length) return;
      cv.items.splice(to, 0, cv.items.splice(index, 1)[0]);
      renderConvert();
    };
    rows.append(el("tr", {}, [
      el("td", { class: "cv-name", title: item.path }, [el("span", { text: item.name })]),
      choice,
      result,
      el("td", { class: "cv-tools" }, [
        el("button", { class: "link", text: "↑", title: "Move up", "aria-label": `Move ${item.name} up`, disabled: cv.running || index === 0, onclick: move(-1) }),
        el("button", { class: "link", text: "↓", title: "Move down", "aria-label": `Move ${item.name} down`, disabled: cv.running || index === cv.items.length - 1, onclick: move(1) }),
        el("button", { class: "link", text: "Remove", "aria-label": `Remove ${item.name}`, disabled: cv.running, onclick: () => removeItem(item) }),
      ]),
    ]));
  });
  $("cv-table").hidden = cv.items.length === 0;
  $("cv-empty").hidden = cv.items.length > 0;
  $("cv-clear").hidden = cv.items.length === 0 || cv.running;
  $("cv-dir").textContent = cv.outDir || "not chosen";
  const convertible = cv.items.some((i) => i.plan?.ok);
  const warnings = cv.items.filter((i) => i.plan?.ok).flatMap(lossyWarnings);
  const box = $("cv-warnings");
  box.hidden = !(cv.confirmed && warnings.length && !cv.running);
  box.replaceChildren(el("strong", { text: "These conversions lose something:" }), el("ul", {}, warnings.map((w) => el("li", { text: w }))));
  const start = $("cv-start");
  start.disabled = cv.running || !convertible;
  start.textContent = cv.running ? "Converting…" : cv.confirmed && warnings.length ? "Convert anyway" : "Convert";
  for (const id of ["cv-add", "cv-choose"]) $(id).disabled = cv.running;
  $("cv-cancel").hidden = !cv.running;
  $("cv-cancel").disabled = cv.cancelled;
  $("cv-cancel").textContent = cv.cancelled ? "Cancelling…" : "Cancel";
}

$("cv-add").addEventListener("click", async () => addFiles(await ls.convert.add()));
$("cv-clear").addEventListener("click", clearItems);
$("cv-choose").addEventListener("click", async () => {
  const dir = await ls.convert.chooseDir();
  if (dir) cv.outDir = dir;
  renderConvert();
});
$("cv-start").addEventListener("click", startConversion);
$("cv-cancel").addEventListener("click", cancelConversion);
$("convert-tab").addEventListener("click", () => activate("convert"));
$("open-convert").addEventListener("click", () => activate("convert"));
renderConvert();

// Exposed to app.js (drag and drop) and to the end-to-end tests.
window.lsConvert = {
  addFiles,
  start: startConversion,
  cancel: cancelConversion,
  snapshot: convertSnapshot,
  clear: clearItems,
  setTarget: (which, id) => {
    for (const item of which === "all" ? cv.items : [cv.items[which]]) if (item?.plan?.targets.some((t) => t.id === id)) item.target = id;
    cv.confirmed = false;
    renderConvert();
  },
  setPages: (index, text) => {
    cv.items[index].pages = text;
    renderConvert();
  },
  setOutDir: async (dir) => {
    cv.outDir = await ls.convert.chooseDir(dir);
    renderConvert();
  },
  warnings: () => cv.items.flatMap(lossyWarnings),
  parsePages,
};
