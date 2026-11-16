<p align="center"><img src="app/build/icon.png" width="96" alt=""></p>

# LocalStudio

**Edit documents you don't trust, without trusting them.**

LocalStudio is a desktop app for Linux that opens, edits, saves and
converts office documents, PDFs, text, Markdown, HTML and images — fully
offline, with the code that parses your files locked in a sandbox that has
no network and cannot see your other files.

> **Status: 0.2.0, early and unaudited.** It is tested (see below) but has
> had no independent security review, and installing the package has not
> been verified by the author. Read [Limitations](#limitations-read-this)
> and [SECURITY.md](SECURITY.md) before relying on it.

<!-- Screenshots: regenerate with `cd app && npm run screenshots` (docs/screenshots/README.md). -->
| | |
|---|---|
| ![Editing a Word document](docs/screenshots/editor-docx.png) | ![Convert screen](docs/screenshots/convert.png) |
| ![What the app tells you after a save that lost something](docs/screenshots/save-report.png) | ![Sandbox proof kit output](docs/screenshots/sandbox-proof.png) |

## What makes it different

**1. The engine is contained.** Office files are handled by the
LibreOffice core (via Collabora Online, unmodified). In LocalStudio it runs
inside a bubblewrap sandbox with its own network namespace — loopback
only — a read-only system, and **no view of your home directory**. It can
reach a document only through a private socket, only for files you opened.
PDFs, HTML, Markdown and images are shown in browser frames with an opaque
origin, no network permission and no access to the app. Macros, PDF
JavaScript and links never run or open.

You can check this yourself: `node tools/sandbox-proof/run.mjs` opens
benign "canary" files that ask for network requests in LocalStudio and in
uncontained programs, and shows which requests got out
([details](tools/sandbox-proof/README.md)).

**2. Saving is safe, and honest.** Nothing is written until you press
Save. Every save keeps a backup, refuses to overwrite a file that changed
on disk without asking, writes atomically, and then **compares what was
saved with what you opened and tells you what went missing** — "charts:
6 → 4" — instead of losing it silently.

**3. An offline converter.** Batch-convert between Word, Excel, PowerPoint,
OpenDocument, PDF, images and Markdown; merge, split and reorder PDFs.
Originals are never modified, existing files are never overwritten, and
lossy conversions are announced before they run. Nothing is uploaded
anywhere, because nothing in the app can reach the network.

## What it handles

| | Open | Edit and save | Convert to |
|---|---|---|---|
| Word, RTF, ODT (`docx doc rtf odt`) | ✓ | ✓ | each other, TXT, HTML, PDF |
| Excel, ODS, CSV (`xlsx xls ods csv`; `xlsb` view-only) | ✓ | ✓ formulas calculate | each other, PDF |
| PowerPoint, ODP (`pptx ppt odp`) | ✓ | ✓ | each other, PDF, PNG per slide |
| PDF | ✓ | annotate, fill forms | merge, split, extract/reorder pages |
| Text and code (`txt log json yaml xml toml ini`) | ✓ | ✓ encoding and line endings kept; syntax check on save | — |
| Markdown, HTML | ✓ sanitised preview | ✓ as source | Markdown → HTML, DOCX, PDF |
| Images (`png jpg webp gif svg tiff`) | ✓ zoom, rotate, TIFF pages | view only | PNG ↔ JPEG ↔ WebP, → PDF |

## Limitations (read this)

The full list is in [docs/known-limitations.md](docs/known-limitations.md).
The ones that matter most:

- **Not audited.** The threat model and its gaps are in
  [SECURITY.md](SECURITY.md). A memory-corruption exploit in the engine is
  *contained*, not prevented; the UI process relies on Chromium's sandbox.
- **Linux x86-64 only.** No Windows or macOS build.
- **Layout is LibreOffice's, not Microsoft's.** Close, with metric-
  compatible fonts bundled, but complex Word layouts can differ.
- **Some content is dropped on save** by the engine: chartsheets, some
  newer chart types, slide animations, images inside comments. The app
  reports it and keeps the original — it cannot prevent it.
- **PDF content cannot be edited** (only annotated). **PDF → Word is not
  offered**, on purpose: the result would look converted but not be
  editable.
- **CSV is saved with LF line endings**; mixed-encoding legacy text is
  treated as Windows-1252.
- **Printing is untested**, and switched off in the PDF viewer.
- The office engine is Collabora's **development edition (CODE)**: no
  vendor support, and it shows Collabora's branding and a "what's new"
  pop-up once per version.
- About 650 MB of memory with nothing open; ~1.5 GB on disk.

## Install and run

There are **no prebuilt downloads** (see [Releases](#releases)). You build
it yourself; it takes a few minutes.

Requirements: Linux x86-64, `bubblewrap`, `dpkg-deb`, `unzip` (standard on
Debian/Ubuntu desktops), Node.js 22+, and [`uv`](https://docs.astral.sh/uv/)
for the Python tooling. Internet access is needed **once**, for setup.

```bash
git clone <this repository> && cd localstudio/app
npm install             # Electron, test and build tools, viewer libraries
npm run fetch-engine    # downloads the engine (286 MB) and pdf.js, verifies SHA-256
npm start               # or: npm start -- /path/to/file.docx
```

After `fetch-engine`, the app never uses the network again.

On Ubuntu 24.04 and later, `npm start` warns that Chromium's own sandbox
cannot start for an unpackaged app and runs the interface with
`--no-sandbox`. Either run the one-time `sudo` command it prints, or build
and install the package:

```bash
npm run dist                                   # → app/dist/localstudio_0.2.0_amd64.deb
sudo apt install ./dist/localstudio_0.2.0_amd64.deb
```

## Using it

- **Open:** `Ctrl+O`, the `+` button, drag a file onto the window, or pick
  from recent files. Each file opens in a tab.
- **Save** `Ctrl+S` · **Save As** `Ctrl+Shift+S` · **Export as PDF**
  `Ctrl+Shift+E` · **Close tab** `Ctrl+W` · **Switch tabs** `Ctrl+Tab`.
- After saving, a toast says the content check passed, or a yellow banner
  lists what the saved file has less of than the original, with a link to
  the backup (*Help → Open Backups Folder*).
- **CSV** opens with detected settings and never evaluates formulas;
  *Import options…* lets you choose them. Press the editor's *Edit* button
  to change the file.
- **Text and code:** *Wrap* and *Find* are in the editor's toolbar. A
  syntax error in JSON/YAML/XML/TOML is reported on save; you can save
  anyway. Files over 20 MB open read-only.
- **Markdown and HTML:** *Editor / Split / Preview*. The preview never
  runs scripts or loads anything; the source is saved exactly as typed.
- **PDF:** *Save* writes annotations and form entries into the file.
- **Images:** `+` `-` zoom, `0` fit, `1` actual size, `R` rotate, drag to
  pan, `Page Up/Down` for TIFF pages.
- **Convert:** the *Convert* tab. Add files, choose a target for each and
  an output folder. *Cancel* stops a running batch.

## Tests

```bash
uv sync
cd app && npx playwright test          # 317 end-to-end tests in the real app (~7 min)
cd .. && uv run pytest                 # 141 checks of the files that run saved
node tools/sandbox-proof/run.mjs       # canary documents must reach nothing
```

The end-to-end tests drive the real application headlessly: every corpus
file is opened; edits are saved and compared byte-for-byte or feature-by-
feature; every conversion pair runs; hostile files (zip bombs, XXE,
script-laden HTML/SVG/PDF, CSV injection) must be blocked or inert and
make **zero** network requests. `pytest` then re-opens what was saved with
independent libraries. CI runs lint and the suites that need no engine;
the engine suites are run locally before a release
([CONTRIBUTING.md](CONTRIBUTING.md)).

## Releases

LocalStudio is published as **source plus a script that fetches the
engine**, not as ready-made packages. The reasons:

- The office engine is Collabora's CODE build. A package containing it
  would have us redistributing Collabora-branded binaries under our name.
  Their licence (MPL-2.0) allows redistribution, but their trademarks are
  theirs, and CODE is explicitly their *unsupported development edition*.
  Fetching it from Collabora's own repository, unmodified and
  checksum-verified, keeps that relationship clear: you get their engine
  from them.
- You can see exactly what you run: `app/engine.lock.json` pins every
  package by SHA-256.
- A security fix in the engine reaches you by editing one file and
  re-running a script, not by waiting for us to rebuild a 380 MB package.

If you redistribute a build yourself, keep the bundled components
unmodified with their notices (`THIRD-PARTY-NOTICES.md`), and do not
present it as a Collabora or LibreOffice product.

## How it works

```
Electron shell ── loopback ──► sandboxed viewer frames (PDF, text, Markdown, HTML, images, converter)
      │                         given bytes, return bytes; no network, no storage, no app access
      └── Unix sockets ──► bubblewrap sandbox: Collabora Online + LibreOffice core
                            no network, no /home; files only via the app's WOPI endpoint
```

[docs/architecture.md](docs/architecture.md) has the detail;
[docs/decision.md](docs/decision.md) records why each piece was chosen
(including the measured comparison with ONLYOFFICE in
[docs/benchmarks.md](docs/benchmarks.md)).

## Project documents

| | |
|---|---|
| [SECURITY.md](SECURITY.md) | Threat model, what is not protected, engine update policy, reporting |
| [docs/security-status.md](docs/security-status.md) | The pinned engine against published advisories |
| [docs/known-limitations.md](docs/known-limitations.md) | Everything a user can trip over |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [CLAUDE.md](CLAUDE.md) | How to work on it; rules that must not be broken |
| [docs/HANDOFF.md](docs/HANDOFF.md) | Current state, open issues, planned features |
| [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) | Bundled components and their licences |

## Licence and credits

LocalStudio's own code is licensed under the
[Mozilla Public License 2.0](LICENSE).

It stands on other people's work, bundled unmodified under their own
licences: **Collabora Online** and the **LibreOffice** core (MPL-2.0 and
others), **pdf.js** (Apache-2.0), **Electron**, **CodeMirror**,
**markdown-it**, **DOMPurify**, **pdf-lib**, **UTIF.js**, and the fonts
shipped with the engine. LocalStudio is not affiliated with or endorsed by
Collabora, The Document Foundation, Mozilla or Microsoft; their names and
marks belong to them.
