# Handoff

For whoever continues this project. Read `CLAUDE.md` first (rules and
commands), then this. Last updated: 2026-11-15.

## What exists

| Area | State |
|---|---|
| Office files (DOCX/DOC/RTF/ODT, XLSX/XLS/XLSB-view/ODS/CSV, PPTX/PPT/ODP) | Open, edit, save in place via the sandboxed engine (Collabora CODE 26.04.6.1 = LibreOffice core). Backup + post-save loss report |
| PDF | pdf.js in a sandboxed frame. Annotate, fill forms, save in place / save a copy. No JS, no links, no printing |
| Text/code (txt, log, json, yaml, xml, toml, ini) | CodeMirror 6 editor, encoding and EOL preserved byte-exactly, syntax check on save, read-only above 20 MB |
| Markdown, HTML | Same editor + sanitised preview (Editor / Split / Preview) |
| Images (png, jpg, webp, gif, svg, tiff multi-page) | View only: zoom, fit, rotate, pan |
| Convert | Batch screen: engine pairs, images, images→PDF, PDF merge/split/reorder, Markdown→HTML/DOCX/PDF, slides→PNG. Lossy warnings, Cancel. Originals untouched |
| Packaging | `.deb` builds (`npm run dist`). **Installing it has never been verified** (no sudo in the dev environment) |
| Tests | See "Status at handoff" at the end of this file for exact counts |

Design documents, in reading order: `docs/decision.md` (why each choice;
appended chronologically), `docs/architecture.md`, `docs/benchmarks.md`
(measured engine comparison), `docs/known-limitations.md` (what users can
trip over), `docs/security-status.md` (engine vs advisories),
`SECURITY.md` (threat model), `docs/research.md` (initial survey).

## Open issues, most important first

1. **`.deb` install unverified.** Needs a human with sudo:
   `sudo apt install ./app/dist/localstudio_*.deb`, launch from the menu,
   open one file of each kind, check the Chromium sandbox is active
   (`chrome://sandbox` is unavailable; check the process has no
   `--no-sandbox`). electron-builder's postinst installs an AppArmor
   profile; if the app fails to start on Ubuntu 24.04+, that is the first
   suspect.
2. **No independent security review.** The threat model in `SECURITY.md`
   is the author's. The parts most worth a second pair of eyes:
   `server.js` (WOPI auth, `commit()`), `main.js` (IPC surface, request
   filter), `inspect.js` (ZIP parsing), `convert.js` (`write()`).
3. **Engine fixes are "likely, not verified"** for the 2026 advisories
   (`docs/security-status.md`). Collabora publishes no per-CVE statement
   for CODE. Re-run `tools/check_engine_updates.py` regularly and bump
   `app/engine.lock.json` (file names + SHA-256 from the repository's
   `Packages` index) when a new build appears, then run both suites.
4. **Printing** is untested everywhere and disabled in the PDF viewer.
5. **Password-protected files**: passed to the engine, never tested.
6. **Drag and drop** onto the home and Convert screens is wired but has no
   automated test (Playwright cannot synthesise OS file drops into
   Electron's `webUtils.getPathForFile`).
7. **pdf.js runs without a web worker** in its sandbox; very large PDFs
   make their own tab sluggish while loading.
8. **UTIF.js** (TIFF) is unmaintained since 2022; it is sandboxed and
   size-capped, but a maintained decoder with CCITT support would be
   better if one appears.
9. **Accessibility** has had no dedicated pass (keyboard reachability of
   the shell is fine; screen-reader behaviour of the embedded editor is
   whatever Collabora provides).
10. **Localisation:** UI strings are English only and inline in the code.
11. Engine memory: ~410 MB idle. Could start the engine lazily on first
    office file (PDF/text/image users never need it). Small change in
    `main.js`: call `startEngine()` from `openPath`/`Converter.engine()`
    instead of at launch; keep the status line truthful.

See `docs/known-limitations.md` for the full user-facing list (content the
engine drops on save, format caveats).

## Next planned features and how each should plug in

The rule for all of them: **new capability = new sandboxed code that
receives bytes and returns bytes, plus (if needed) one narrow new request
the shell answers.** Never a wider frame, never a path, never network.

### PDF editor (page reorder/rotate/delete, text and image edits, forms, sign)

- Lives in `app/src/viewers/pdf-host.js` (or a sibling module bundled
  into it), behind the existing protocol described in `decision.md`
  → "PDF isolation and what a PDF editor would plug into".
- **Page operations:** hold the current bytes in the frame; apply
  `@cantoo/pdf-lib` (already bundled for Convert — move the shared PDF
  helpers from `viewers/convert.js` into a module both import); reload
  pdf.js with `app.open({data})`; report `dirty`. Saving already works:
  `get-content` should return the edited bytes instead of
  `pdfDocument.saveDocument()` when page edits exist (apply annotations
  first with `saveDocument()`, then page operations on that result).
- **UI:** pdf.js already has a thumbnail sidebar; add controls there. Do
  not fork pdf.js's viewer; inject like `pdf-host.js` does today.
- **Text/image edits:** pdf.js's annotation editor covers adding. True
  editing of existing text needs a content-stream editor; no permissive
  JS library does this well. MuPDF does but is AGPL — a licence decision
  for the project owner, not a technical one. Document the choice in
  `decision.md`.
- **Insert image / attach file:** the frame cannot open files. Add
  `request {action: "pick-file", accept: [...]}`; the shell shows the
  native dialog, pre-flights the file with `inspect.js`, and answers with
  bytes in a new shell→frame message. Same pattern for anything else the
  frame needs from the user's disk.
- **Signing:** a private key must never enter the frame. The frame sends
  `request {action: "sign", digest}`; the main process signs (key from a
  file or the system keystore, chosen in a native dialog) and returns the
  signature. Visible "draw a signature" stamps are just image annotations.
- **Tests:** extend `app/tests/10-pdf.spec.mjs`; verify results with
  `pypdfium2` in `tests/` (page count, order, rotation, text).
- Undo/redo for page operations: keep a stack of byte snapshots in the
  frame (cap by size) — simplest correct design.

### OCR (scanned PDFs and images → searchable text)

- **Engine:** Tesseract compiled to WebAssembly (`tesseract.js`,
  Apache-2.0) runs fully offline and fits the sandbox model. Language
  data files (`*.traineddata`, ~10–25 MB each; Urdu and Arabic exist) must
  be **bundled** like pdf.js is (pinned + SHA-256 in `engine.lock.json`,
  served from a static path such as `/ocr/`), never downloaded at run time.
- **Where:** in the conversion worker frame (`viewers/convert.js`) as new
  operations: `ocr-image {bytes, lang}` → text / hOCR, and
  `ocr-pdf {bytes, lang}` → searchable PDF (render pages with pdf.js as
  `renderPdf` does, OCR each, add an invisible text layer with pdf-lib).
  The worker's CSP needs `/ocr/` added next to `/pdfjs/` and
  `'wasm-unsafe-eval'` (already there). Tesseract.js wants web workers;
  in an opaque-origin frame use its single-threaded mode or load the core
  directly (same constraint as pdf.js — see `CLAUDE.md` gotchas).
- **UI:** new targets in `convert.js` (`targetsFor`): images and PDFs →
  "Searchable PDF (OCR)" and "Text (OCR)", with a language selector.
  Long-running: report `progress` per page; the cancel button applies.
- **Tests:** generate images of known text with Pillow in
  `tools/make_corpus.py` (English, and Urdu/Arabic with the bundled Noto
  fonts), assert recognised text with a tolerance; assert zero network.
- Honest limits to document: accuracy on Nastaliq Urdu is poor in
  Tesseract; say so.

### Windows

- Portable already: Electron shell, `server.js`, `inspect.js`, viewers,
  converter worker, tests' structure.
- Not portable: `engine.js` (bubblewrap, Unix sockets, `.deb` packages).
  Options, cheapest first (details in `decision.md` → "Windows later"):
  1. **WSL2**: run the same sandboxed engine inside WSL; keep the relay
     design but over loopback TCP between Windows and WSL (Unix sockets
     do not cross). The WOPI host must then authenticate harder because
     it is TCP: keep the per-document token, bind to the WSL interface
     only, and add a per-session secret header.
  2. Collabora's own Windows build of the core behind the same WOPI seam,
     if/when it is packaged for embedding.
  3. Stock LibreOffice for Windows via LibreOfficeKit with a custom tile
     front end (large).
- Sandboxing on Windows has no bubblewrap. Use an AppContainer / low
  integrity job object with no network capability for the engine process;
  this is the hard part and must be designed before anything ships —
  **an unsandboxed Windows engine would break rule 1 and should not be
  released as LocalStudio.**
- Viewers (PDF/text/Markdown/HTML/images) and the non-engine conversions
  work on Windows without any of this: a "viewers + converter" Windows
  build that simply reports "office engine unavailable" is a legitimate
  first step.
- Also needed: `fetch-engine` for Windows artefacts, path handling
  (`path.sep`, drive letters) in `convert.js`/`server.js`, NSIS target in
  `package.json`, CI on `windows-latest`.

### Smaller ideas, already scoped

- Image conversion for GIF/TIFF/SVG inputs (decode paths exist in the
  image viewer: UTIF for TIFF, `<img>`→canvas for the others).
- PDF → PNG/JPEG pages (reuse `renderPdf` in the worker).
- Start the engine lazily (issue 11).
- "Reopen with import options" exists for CSV; the same idea for TXT
  encodings (choose encoding manually) in `viewers/text.js`.

## How to release

Source only: tag, publish source. Do **not** attach `.deb` files that
contain the engine — they would redistribute Collabora's branded CODE
build (see README "Releases"). Users run `npm run fetch-engine` and
`npm run dist` themselves.

Before tagging: `tools/check_engine_updates.py`, both test suites, update
"Last reviewed" in `docs/security-status.md`, update the counts below.

## Status at handoff

<!-- STATUS:BEGIN -->
- Version: **0.2.0** (2026-11-15).
- Last full run, from a clean state, on the commit that adds this text:
  **317 of 317 end-to-end tests passed** (`npx playwright test`, 6.2 min)
  and **141 Python checks passed, 7 skipped** (`uv run pytest`; the skips
  are binary/text formats with no package to fingerprint).
- `.deb` builds: `app/dist/localstudio_0.2.0_amd64.deb`, 383.6 MB. The
  unpacked build was launched and opened one file of each kind. **The
  package itself has never been installed.**
- Sandbox proof kit: PASS on the development machine (browser control 4
  requests, LocalStudio 0). The stock-LibreOffice control has never been
  run (not installed there).
- Engine: CODE 26.04.6.1, the newest published build as of 2026-11-15.

Launch-readiness round, all items landed:

1. Engine vs advisories → `docs/security-status.md`,
   `tools/check_engine_updates.py`. No bump was possible.
2. Sandbox proof kit → `tools/sandbox-proof/`, `app/tests/13-canaries.spec.mjs`.
3. `SECURITY.md`.
4. Icon, 0.2.0, CSV/TSV import without dialog + *Import options…*,
   Convert *Cancel*, loss reports for `.doc/.xls/.ppt`
   (`app/tests/14-polish.spec.mjs`).
5. `LICENSE` (MPL-2.0), `CONTRIBUTING.md`, `.github/` templates and CI.
6. Launch README.
7. `CLAUDE.md` and this file.

**Things the maintainer must do by hand before publishing** (placeholders
left on purpose):

- `.github/ISSUE_TEMPLATE/config.yml`: replace `OWNER/REPO`.
- `SECURITY.md`: enable GitHub private vulnerability reporting; add an
  e-mail address if wanted (see the HTML comment there).
- `app/package.json`: `homepage` is `https://example.invalid/localstudio`.
- **The CI workflow has never run on GitHub.** The same commands pass
  locally with the engine removed (88 tests), but Electron on a hosted
  runner may need extra system packages or flags; watch the first run.
- Install the `.deb` once and confirm it starts (open issue 1).

README screenshots are generated from a real session by
`cd app && npm run screenshots` (see `docs/screenshots/README.md`);
re-run it after visible UI changes.

Found during this round and worth knowing:

- The engine writes CSV with **LF** line endings regardless of the
  original (documented; not fixable without post-processing the bytes in
  `server.js` `putFile`, which would be a reasonable small feature:
  remember the original EOL at open and restore it for `.csv`/`.tsv`).
- CSV import relies on the engine's dialog having an `#ok-button` and a
  label "Evaluate formulas" (English UI is forced with `lang=en-US`). If
  an engine update changes that dialog, `14-polish` fails loudly: the
  file then simply shows the dialog again, which is safe.
- Legacy loss reports cost two extra engine conversions per save.
<!-- STATUS:END -->

