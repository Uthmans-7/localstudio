# LocalStudio

A desktop app that opens, edits and saves office documents, PDFs, text,
Markdown and images entirely on your own machine. No cloud, no uploads, no
Microsoft Office.

- **Office:** DOCX/DOC/RTF/ODT · XLSX/XLS/XLSB(view)/ODS/CSV · PPTX/PPT/ODP
- **PDF:** view, annotate and fill forms in a sandboxed viewer; save in place
- **HTML:** source editor with a sanitised preview
- **Convert:** documents, spreadsheets, presentations, images, Markdown and
  PDFs (merge / split / reorder) — offline, originals untouched
- **Text and code:** TXT, LOG, JSON, YAML, XML, TOML, INI — highlighting,
  search, syntax check on save, encoding and line endings preserved
- **Markdown:** editor with live, sanitised preview
- **Images (view only):** PNG, JPEG, WebP, GIF, SVG, TIFF (multi-page)
- **Engine:** LibreOffice core via Collabora Online (CODE 26.04), unmodified,
  running locally in a network-less sandbox · PDFs via pdf.js · text,
  Markdown and images via small built-in viewers that need no engine
- **Safety:** files are validated before the engine sees them; every save
  keeps a backup and checks the saved file for dropped content
- **Platform:** Linux x86-64 (Windows is future work, see `docs/decision.md`)

Read `docs/known-limitations.md` before trusting it with important files.

## Requirements

- Linux x86-64 with `bubblewrap`, `dpkg-deb`, `unzip` (standard on
  Debian/Ubuntu desktops)
- Node.js 20+ and npm
- For the tooling and Python tests: [`uv`](https://docs.astral.sh/uv/)
- ~1.5 GB disk; internet access **once**, for setup

## Install and run (development)

```bash
cd app
npm install             # Electron, Playwright, electron-builder, viewer libraries
npm run fetch-engine    # downloads + verifies the engine (286 MB) and pdf.js
npm start               # builds the viewers, then starts; or: npm start -- /path/to/file.docx
```

After `fetch-engine` the app never needs the network again.

On Ubuntu 24.04+ `npm start` prints a warning that the Chromium sandbox could
not start and runs the UI with `--no-sandbox`. To enable it, run the `sudo
chown … && sudo chmod 4755 …` command it prints, once. The installed `.deb`
does not need this.

## Use

- **Open:** `Ctrl+O`, the `+` button, drag a file onto the home screen, or
  pick from Recent files. Each file opens in a tab.
- **Save** `Ctrl+S` · **Save As** `Ctrl+Shift+S` · **Export as PDF**
  `Ctrl+Shift+E` · **Close tab** `Ctrl+W` · **Switch tabs** `Ctrl+Tab`
- After a save, a toast says "content check passed", or a yellow banner lists
  what the saved file has less of than the original, with a link to the
  backup. Backups: *Help → Open Backups Folder*.
- CSV opens read-only; press the editor's *Edit* button to change it.
- **Text and code:** *Wrap* and *Find* (`Ctrl+F`) are in the editor's own
  toolbar. Saving a JSON/YAML/XML/TOML file with a syntax error asks first
  and lets you save anyway. Files over 20 MB open read-only.
- **Markdown:** switch between *Editor*, *Split* and *Preview*. Links in the
  preview are shown but never opened.
- **HTML:** like Markdown — source on the left, a sanitised rendering on the
  right. Scripts never run and nothing is fetched; the source is saved
  exactly as typed.
- **PDF:** *Save* writes annotations and form entries into the file (a
  backup is kept); *Save As* writes a copy. JavaScript inside PDFs and links
  are disabled.
- **Convert:** open the *Convert* tab, add files, pick a target for each
  and an output folder, then *Convert*. If a conversion would lose
  something (for example a multi-sheet workbook to CSV) the app lists what
  and asks again. Two or more PDFs default to *Merge*; use the arrows to
  set their order.
- **Images:** `+` `-` zoom, `0` fit, `1` actual size, `R` rotate, drag to
  pan, `Ctrl`+wheel to zoom, `Page Up/Down` for TIFF pages.

## Test

```bash
uv sync                               # Python tooling
uv run python tools/make_corpus.py    # regenerates large + hostile files
cd app && npm test                    # 302 end-to-end tests in the real app
cd .. && uv run pytest                # verifies the files the app saved
```

`npm test` runs headless. Set `LOCALSTUDIO_SHOW=1` to watch it. It writes
saved and converted files to `test-out/`, which `pytest` then re-opens with
independent libraries (formula values, edit markers, feature counts, macro
source, encodings, page counts and order, image sizes).

Other tooling:

```bash
./tools/fetch_real_samples.sh                       # re-download MS Office samples
uv run python tools/fingerprint.py a.docx b.docx    # what did b lose vs a?
uv run python tools/bench_engines.py collabora      # engine benchmark (needs Docker)
uv run ruff check tools tests
```

## Build and package

```bash
cd app
npm run dist        # → app/dist/localstudio_0.1.0_amd64.deb  (~380 MB)
sudo apt install ./dist/localstudio_0.1.0_amd64.deb
```

The package contains the engine and pdf.js, depends on `bubblewrap`, and
installs to `/opt/LocalStudio` with file associations. `npx electron-builder
--linux dir` produces an unpacked build in `app/dist/linux-unpacked/` for
quick checks. `npm run dist:appimage` builds an AppImage, which on Ubuntu
24.04+ needs `--no-sandbox` (same restriction as development mode).

## Updating the engine

Edit `app/engine.lock.json` (package file names and SHA-256 values from
Collabora's `Packages` index, and the pdf.js release), run `npm run
fetch-engine`, then the full test suite. Do this when LibreOffice/Collabora
security advisories are published.

## Repository layout

```
app/            Electron app (src/, scripts/, tests/, engine.lock.json)
                src/viewers/ is bundled into src/renderer/viewers/dist/
tools/          Python: corpus generator, fingerprinting, benchmark harness
tests/          pytest: tooling + verification of files saved by the app
test-files/     corpus: real/ (MS Office samples), generated/, text/, images/,
                malformed/
docs/           research.md, decision.md, benchmarks.md, architecture.md,
                known-limitations.md
THIRD-PARTY-NOTICES.md
```

## Licences

LocalStudio's own code: MPL-2.0. Bundled components keep their own licences
and branding — see `THIRD-PARTY-NOTICES.md` and *Help → Licenses and Notices*.
