# Decision

## Chosen stack

| Concern | Choice |
|---|---|
| Word / Excel / PowerPoint / OpenDocument / legacy / CSV engine | **LibreOffice core, via Collabora Online (CODE 26.04)** running locally |
| PDF viewing | **pdf.js** (Mozilla) — PDFs never reach the office engine |
| PDF export | the office engine's own PDF exporter |
| Desktop shell | **Electron** |
| Integration seam | **WOPI** over loopback (a ~200-line host inside the app) |
| Engine confinement | **bubblewrap** sandbox + Landlock, loopback-only, user's home not visible |
| Safety net | pre-flight file validation, backup-before-save, post-save loss check |
| Tooling / tests | Python (uv, pytest) + Playwright driving the real app |

## Why the LibreOffice core wins

Evidence is in `benchmarks.md`; background in `research.md`.

1. **It handles every required format as a first-class citizen.** OOXML, ODF,
   legacy binary and CSV all open *and save back in the same format*.
   ONLYOFFICE cannot write `.doc`/`.ppt` at all and treats ODF as a
   convert-in/convert-out format (it dropped ODS headers/footers in our run).
2. **It was more reliable on the corpus.** 60/62 files round-tripped vs 52/62;
   zero crashes vs one segfault in ONLYOFFICE's converter on an ordinary
   chart-and-table PPTX.
3. **It fails loudly on damaged files.** It rejected 9/12 malformed inputs;
   ONLYOFFICE's converter accepted 9/12 and in one case silently produced a
   gutted workbook. For "never silently lose content" this matters more than
   any single feature.
4. **Formulas calculate natively**, including a 450k-formula sheet, and large
   CSVs load 4× faster with a tenth of the memory.
5. **It can be embedded without touching engine internals.** Collabora speaks
   WOPI: the app answers three HTTP calls (file info, get bytes, put bytes).
   ONLYOFFICE embedding means either its whole server stack or a
   reverse-engineered serverless layer that upstream does not support.
6. **Licensing is simple.** MPL-2.0: we may ship it unmodified inside a
   differently-licensed app, with notices. ONLYOFFICE is AGPL-3.0 plus
   contested logo/trademark terms (the 2026 Euro-Office dispute) — a legal
   question mark we do not need.
7. **It runs rootless and sandboxed** on this machine today (verified).

## What we give up

- **Some OOXML-only features are dropped on save** (measured): chartsheets
  become normal sheets with a chart; newer "extended" chart types
  (sunburst/treemap/waterfall…) may be dropped; slide animations can be
  lost; images embedded inside comments are lost. ONLYOFFICE keeps
  animations and comment images. *Mitigation:* the app compares the saved
  file with the original after every save and tells the user exactly which
  feature classes shrank, and keeps a backup of the original so nothing is
  unrecoverable.
- **Layout is LibreOffice's, not Word's.** Close, with metric-compatible
  fonts, but complex Word layouts (floating tables, SmartArt) can differ more
  than they would in ONLYOFFICE.
- **Footprint.** ~790 MB engine on disk, ~500 MB RAM idle. ONLYOFFICE's
  converter is lighter (its editor is not).
- **Branding.** The editor UI is Collabora's and says "Collabora Online
  Development Edition"; we keep it as shipped.
- **Windows.** `coolwsd` is Linux-only. See "Windows later" below.

## Why not mix engines per format

Considered: ONLYOFFICE for OOXML, LibreOffice for ODF/legacy. Rejected for
now: two 1 GB engines, two UIs, two security surfaces, AGPL obligations, and
the unsupported embedding path — to recover a short list of features that the
post-save check already flags. PDF *is* split out to pdf.js because that is a
clear win (purpose-built, tiny, sandboxed).

## Why not just install Collabora Office / ONLYOFFICE Desktop

Both exist and are good. Collabora Office (desktop, Nov 2025) is in fact the
same architecture as chosen here. Building our own shell is still justified
by what it adds: one app for office files *and* PDFs, pre-flight validation
of untrusted files, a sandbox that hides the home directory from the engine,
backup-and-verify on every save, and no dependence on Flatpak. If none of
that matters to you, installing Collabora Office is the zero-effort
alternative.

## Desktop shell: Electron

- The Collabora front end is a canvas-heavy web app developed against
  Chromium. Electron ships Chromium, so rendering is identical on every Linux
  distro and on Windows. Tauri on Linux uses the distro's WebKitGTK, whose
  canvas behaviour and version vary — the main source of Tauri-on-Linux bug
  reports.
- Tauri's size advantage (~10 MB vs ~100 MB) is irrelevant next to a 790 MB
  engine.
- The app logic (WOPI host, process supervision, file validation) is
  natural in Node; Tauri would need Rust plus system WebKitGTK dev packages
  (not installable here without root).
- Native Qt/GTK + LibreOfficeKit would mean writing the whole editing UI.

Electron hardening used: `contextIsolation`, `sandbox`, no `nodeIntegration`,
a strict navigation/permission policy, and a preload with a minimal API.

## Windows later

The shell, WOPI host, validation, pdf.js viewer and tests are portable. The
engine is the work item. Options, in order of preference:

1. Bundle `coolwsd` inside WSL2 and talk to it over loopback (least code).
2. Use Collabora's own Windows build of the same core (their desktop app
   proves it exists) behind the same WOPI seam if/when it is packaged for
   embedding.
3. Drive stock LibreOffice for Windows through LibreOfficeKit with a thin
   custom tile front end (most work).

## Risks accepted

- We depend on Collabora's CODE packaging and on `bubblewrap` being present
  (it is on mainstream desktop distros).
- CODE is the "development edition"; a supported build needs a Collabora
  subscription.
- LibreOffice-core CVEs appear regularly; the pinned engine version must be
  bumped (`scripts/fetch-engine.mjs` pins versions and SHA-256 hashes).

## Built-in viewers: Markdown, text/code, images (added 2026-11-14)

These types do not need an office engine. They are handled by small viewers
that run in the UI, each in its own sandboxed frame.

### How they are hosted

| Decision | Reason |
|---|---|
| Each viewer is an `<iframe sandbox="allow-scripts">` served from the UI's loopback server | The frame gets an opaque origin: it cannot reach the shell page, the IPC bridge, cookies or storage. pdf.js was moved into the same model afterwards (see "PDF isolation" below). |
| The shell reads the file and hands the bytes to the frame with `postMessage` | The frame needs no network access at all, so its CSP is `default-src 'none'` plus its own script and style. No CORS exceptions. |
| Saving goes shell → IPC → `LocalServer.commit()` | One save path for everything: changed-on-disk check, backup, atomic write, post-save verification. The engine's WOPI `PutFile` now calls the same function. |
| Libraries are bundled with esbuild into two scripts | Fully offline, no runtime `node_modules`, and the build emits the licence text of every bundled package. |

### Library choices

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Code/text editor | **CodeMirror 6** (MIT, 6.x, active) | Monaco 0.57 (MIT) | CodeMirror handles right-to-left and mixed-direction lines, which Urdu/Arabic text needs; Monaco does not support RTL. CodeMirror is ~0.8 MB bundled against Monaco's ~99 MB package, needs no web workers (which a sandboxed opaque-origin frame cannot load from a URL), and only renders the visible lines, so a 100 MB file stays responsive. Monaco's advantage — IntelliSense-style language services — is not needed in a viewer/editor for config files. |
| Markdown parser | **markdown-it 15** (MIT) | marked 18, micromark 4 | markdown-it is CommonMark-compliant with tables and strikethrough built in, can turn raw HTML off entirely (`html: false`), and refuses `javascript:`, `vbscript:`, `file:` and non-image `data:` links by default. marked passes raw HTML through and leaves sanitising to the caller. micromark is equally safe but needs extensions for tables. |
| HTML sanitiser | **DOMPurify 3** (Apache-2.0/MPL-2.0) | relying on markdown-it alone | Defence in depth: the preview is built from a short allow-list of tags and attributes even though the parser already emits no raw HTML. The frame's CSP and sandbox are a third layer. |
| YAML check | **yaml 2** (ISC) | js-yaml 5 | YAML 1.2, precise line/column error messages, multi-document files. |
| TOML check | **smol-toml 1** (BSD-3-Clause) | @iarna/toml, toml | TOML 1.0 compliant and maintained; the others are unmaintained or pre-1.0. |
| JSON / XML check | built-in `JSON.parse` / `DOMParser` | — | No dependency. `DOMParser` neither runs scripts nor fetches external entities. |
| TIFF decoder | **UTIF.js 3.1** (MIT) | tiff (image-js) 7, geotiff 3 | UTIF decodes the compressions real-world TIFFs use, including CCITT Group 3/4 (scans and faxes), LZW, Deflate, PackBits and JPEG; `tiff` lacks CCITT and JPEG, `geotiff` is aimed at geospatial rasters and is 40× larger. **Trade-off:** UTIF's last release was in 2022. It is pure JavaScript (memory-safe), runs in the sandboxed frame, and page dimensions are capped before decoding, which bounds the risk. |
| PNG/JPEG/GIF/WebP/SVG | the browser's own decoders via `<img>` | canvas/WASM decoders, an SVG sanitiser | Nothing to bundle. For SVG, `<img>` is the safest route available: in image context the browser runs no scripts or event handlers and loads no external resources, so there is nothing to sanitise and nothing a sanitiser could miss. |

### Where `.txt` goes

`.txt` moved from the office engine to the text editor. In the engine a text
file opened read-only behind an import dialog and an edit confirmation, was
laid out as a word-processor page, and was re-encoded on save. The editor
opens it instantly, keeps encoding, byte-order mark and line endings exactly,
handles very large files, and works even when the engine is unavailable.
`.csv` stays with the engine because there it is a spreadsheet.

### Large text files

Measured on a 100 MB, 953,190-line log: opens in about 1.2 s, about 36 lines
exist in the page at any time, scrolling to any position takes about 30 ms,
and the app uses about 570 MB. CodeMirror's own search needed 8.6 s to reach
a distant match and froze the viewer while doing so, so files that open
read-only get a separate find bar that scans line by line in 24 ms slices:
a whole-file search takes 0.3–0.5 s with no pause longer than about 30 ms.

Thresholds (in `app/src/main/inspect.js`): syntax highlighting and
save-time validation up to 5 MB; editing up to 20 MB; read-only up to
256 MB; larger files are refused.

## PDF isolation and what a PDF editor would plug into (2026-11-14)

pdf.js used to run in a frame that shared the shell's origin, so script
inside it could reach the app's bridge through `window.parent`. It now runs
like the other viewers: `<iframe sandbox="allow-scripts">`, opaque origin,
bytes handed in by the shell, saving only by handing bytes back.

How the stock pdf.js viewer was made to work there, without modifying it:

| Problem in an opaque-origin frame | Solution |
|---|---|
| No `localStorage` (pdf.js stores preferences and history) | `pdf-host.js`, loaded before pdf.js, installs an in-memory stand-in |
| Cannot start a web worker from another origin's URL; module workers cannot be started from a blob either | No worker: pdf.js falls back to parsing on the frame's own thread. The frame is a separate process, so the app stays responsive; a very large PDF can make *its own tab* sluggish while loading |
| pdf.js's modules, fonts and character maps become cross-origin requests | `/pdfjs/` (public library files only) is served with `Access-Control-Allow-Origin: *`; the frame's CSP allows `/pdfjs/` and nothing else — no other path on the app's server, no other host |
| Downloads are blocked in a sandbox | The viewer's Save/Download buttons send `request {action: "save"}`; the shell runs its normal save |
| The page learns its size late | The document is opened only once the frame has a size |

Also turned off: JavaScript embedded in PDFs (`enableScripting: false`),
following links, printing from the viewer, and the signature tool (it needs
persistent storage).

### The channel

Seven message types, the same for text, Markdown, images and PDF:

| Direction | Message | Meaning |
|---|---|---|
| shell → frame | `init {bytes, name, ext, meta}` | here is the document (no path, no URL) |
| shell → frame | `get-content {requestId}` | give me the bytes to save |
| shell → frame | `saved` | your bytes are on disk |
| shell → frame | `command {name}` | focus, find… |
| frame → shell | `ready` / `loaded {info}` / `failed {message}` | lifecycle |
| frame → shell | `dirty {dirty}` | there are unsaved changes |
| frame → shell | `content {requestId, bytes, problems}` | the bytes asked for |
| frame → shell | `request {action}` | "the user pressed Save / Save As in here" — a request, not a command: the shell decides |

Everything that touches the disk stays in the main process:
`LocalServer.commit()` (changed-on-disk check, backup, atomic write,
verification) for Save, `saveCopy()` for Save As, with the target chosen in
a native dialog the frame cannot see or influence.

### What a future PDF editor plugs into

A PDF editor — page reorder/rotate/delete, text and image edits, form
filling, signing — is **another script inside the same frame, behind the
same messages**. It receives the bytes in `init`, edits them in memory with
a PDF library, reports `dirty`, and returns the edited bytes in `content`.
Concretely:

- **Page operations** can reuse `pdf-lib` (already bundled for the Convert
  screen's merge/split/reorder) on the bytes the frame holds, then reload
  pdf.js from the result.
- **Form filling and annotations** already work this way through pdf.js's
  own `saveDocument()`.
- **Signing with a certificate** needs a private key. The key must not
  enter the frame; that would be one new, narrow request type
  (`request {action: "sign", digest}` answered by the shell), not broader
  access.
- **Inserting an image** needs a file the user picks: again a request the
  shell answers with bytes, after its own dialog and pre-flight check.

The rule for any addition: the frame may *ask* the shell for a specific
thing and receive bytes; it never gets a path, a general file API, network
access, or the bridge.

## HTML viewing (2026-11-14)

`.html`/`.htm` open in the text editor with the same Editor / Split /
Preview layout as Markdown. Differences from the Markdown preview:

- The source is parsed **only by DOMPurify** (HTML profile, with forms,
  media, frames, plug-ins, `link`/`meta`/`base` and templates forbidden),
  never inserted into the page as markup.
- The result is placed in a **shadow root**, so the page's own `<style>`
  rules and inline styles can apply for fidelity but cannot reach the
  viewer's toolbar, and a `position: fixed` overlay cannot cover it.
- CSS is cleaned of `@import`, non-embedded `url()`, `image-set()` and
  font `src()`. Kept `<style>` elements are re-inserted with the page's CSP
  nonce; the HTML viewer page alone allows inline style *attributes*.
- Rendering HTML in the office engine or a real browser view was rejected:
  both would execute or fetch things the user did not ask for.

## Convert (2026-11-15)

A Convert screen turns one or many files into another format. Originals are
only ever read; results are new files in a folder the user chooses, and an
existing file is never replaced (a number is added to the name instead).

### Who does the work

| Conversion | Done by | Why there |
|---|---|---|
| Documents, spreadsheets, presentations between Word/Excel/PowerPoint/OpenDocument/RTF/TXT/HTML/CSV, and any of them to PDF | The office engine's converter endpoint, inside its bubblewrap sandbox | Same filters as editing, already measured in `benchmarks.md`; all 64 pairs work |
| Slides to PNG | Engine to PDF, then pdf.js rasterises every page in the sandboxed worker frame | The engine's own PNG export writes only the first slide |
| PNG / JPEG / WebP to each other | Browser decoders and canvas in the sandboxed worker frame | Nothing to bundle; untrusted images are decoded in a sandbox |
| Images to PDF; PDF merge, split, extract/reorder | `@cantoo/pdf-lib` in the sandboxed worker frame | See below |
| Markdown to HTML | markdown-it + DOMPurify in the worker frame | Same parser and rules as the preview; raw HTML stays text |
| Markdown to DOCX / PDF | That HTML, pre-flighted again, then the engine | Reuses two tested paths instead of adding a third |

Every input goes through the same pre-flight check as *Open* before
anything reads it. Every output is validated by the same checker before it
is written (an engine result that is not what its extension says is
refused), and can only be written into a folder the user picked in a native
dialog or the folder of an input.

### PDF library: `@cantoo/pdf-lib`

| Candidate | Licence | State | Verdict |
|---|---|---|---|
| **@cantoo/pdf-lib 2.11** | MIT | Released Sept 2026; maintained fork of pdf-lib | **Chosen.** Pure JavaScript, so it runs inside the sandboxed frame with no native code; copies pages between documents (merge, split, reorder) and embeds PNG/JPEG. Same API as pdf-lib, which is widely documented |
| pdf-lib 1.17 | MIT | Last release 2022 | Unmaintained original |
| @pdfme/pdf-lib 6 | MIT | Maintained | Fork tailored to pdfme's own product; smaller audience |
| MuPDF.js 1.28 | AGPL-3.0 | Very active, most capable | Licence would bind the whole app to AGPL terms |
| pdf.js | Apache-2.0 | Very active | Reads and renders; cannot write new PDFs from pages |
| jsPDF | MIT | Maintained | Creates PDFs; cannot take pages from existing ones |
| qpdf / pdfcpu (command-line) | Apache-2.0 | Maintained | Native binaries to ship and sandbox per platform |

Limit accepted: pdf-lib rewrites the files it produces (no incremental
update), refuses encrypted PDFs, and can drop document-level extras such as
bookmarks when copying pages.

### PDF to Word is deliberately left out

Converting PDF to an editable document means *reconstructing* structure
that a PDF does not contain: it stores positioned glyphs and shapes, not
paragraphs, tables, columns or reading order. The engine can import a PDF,
but as a drawing with one text box per line, which is not a usable Word
file; exporting that as DOCX would look like a conversion while silently
producing something uneditable, the opposite of this app's "no silent loss"
rule. Doing it properly needs layout analysis (and OCR for scans), which no
library that fits the offline, permissively-licensed constraints does well.
It is better absent than misleading.

### Lossy conversions

The app warns, and waits for a second confirmation, before conversions that
are known to drop something: a multi-sheet workbook to CSV (first sheet
only; values instead of formulas), anything to plain text, documents to
HTML (layout), any older binary format, PNG/WebP to JPEG (transparency,
compression), slides to images, Markdown with linked images to DOCX/PDF,
and files with macros or tracked changes going to formats that cannot hold
them. Changing any choice withdraws the confirmation.

## CSV import without a dialog (2026-11-15)

The engine asks for import settings in a dialog every time a CSV or TSV is
opened, and offers no supported host option to suppress it for an editing
session. Its defaults, however, are the right ones — measured: UTF-8
without a byte-order mark is detected (Urdu text intact), `;` and tab
separators and quoting are detected and written back, and formula-looking
cells (`=1+1`, `=WEBSERVICE(...)`, `@SUM`, `+1+1`, DDE) stay text. So the
main process, which already injects a small watchdog into the editor frame,
confirms that dialog with its defaults, first making sure "Evaluate
formulas" is off. *Import options…* reopens the file without that
confirmation. This drives the engine's own dialog through its own button;
it does not patch the engine. Detecting encoding and separator ourselves
was rejected: it would duplicate, and could disagree with, what the engine
then actually does.

## Loss reports for legacy binary formats (2026-11-15)

`.doc`, `.xls` and `.ppt` cannot be fingerprinted (they are not ZIP/XML).
After a save, the file as it was before the first save and the file just
written are each converted to DOCX/XLSX/PPTX by the engine and those two
are compared with the normal fingerprint. The comparison is indirect —
it sees what survives conversion — but it turns "no report at all" into a
real check, using only code paths that already existed.
