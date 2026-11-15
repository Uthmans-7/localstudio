# Sandbox proof kit

A repeatable demonstration that documents opened in LocalStudio cannot
reach the network, using **benign canary files** — no exploits.

## What it does

1. Starts a small web listener on this machine (`127.0.0.1`, random port).
2. Generates seven canary documents. Each uses ordinary features that make
   an application contact a web address when the file is opened:

   | File | Features that ask for a request |
   |---|---|
   | `canary.docx` | remote template, linked picture, `INCLUDEPICTURE` field, hyperlink |
   | `canary.xlsx` | `WEBSERVICE()`, `FILTERXML(WEBSERVICE())`, external workbook reference, web query with refresh-on-load, `HYPERLINK()` |
   | `canary.odt` | linked picture, linked section, hyperlink |
   | `canary.pdf` | JavaScript `submitForm` / `launchURL` / `getURL` on open, link and submit-form actions |
   | `canary.html` | stylesheet, script, `fetch()`, CSS `@import` and background, image, iframe, form, link |
   | `canary.md` | remote image, link, raw HTML image and script |
   | `canary.svg` | CSS `@import`, embedded remote image, script |

   Every address names its feature (for example `/docx/remote-template.dotx`),
   so the listener's log shows exactly what got out.
3. Opens the canaries in **controls** that contain nothing, to show the
   canaries are live:
   - an ordinary browser window (Electron with default settings) opening
     `canary.html` and `canary.svg`;
   - **stock LibreOffice**, if `soffice` is installed, rendering each file.
4. Opens every canary in **LocalStudio**, waits, clicks in the document,
   closes it; then converts the office, HTML and Markdown canaries to PDF.
5. Prints which requests arrived for each, and writes `report.json`.

The run passes only if at least one control produced requests **and**
LocalStudio produced none.

## Run it

```bash
# once, from the repository root
cd app && npm install && npm run fetch-engine && cd ..
uv sync

node tools/sandbox-proof/run.mjs            # headless, about a minute
node tools/sandbox-proof/run.mjs --show     # visible windows, slower: use this for a recording
node tools/sandbox-proof/run.mjs --keep     # keep the generated canaries (path is printed)
```

To include the LibreOffice control, install LibreOffice first
(`sudo apt install libreoffice`); the script finds `soffice` on its own.

Example output (this repository's development machine, 2026-11-15, where
LibreOffice is **not** installed, so that control was skipped):

```
  1 request    Control 1 — the listener itself (one direct request)
  4 requests   Control 2 — an ordinary browser window opening canary.html and canary.svg
               /html/css-import.css
               /html/image.png
               /html/script-src.js
               /html/stylesheet.css
  skipped      Control 3 — stock LibreOffice
  0 requests   LocalStudio — opening canary.docx
  0 requests   LocalStudio — opening canary.html
  ...
  0 requests   LocalStudio — converting canary.docx, canary.html, canary.md, canary.odt, canary.xlsx to PDF
Uncontained controls made 4 requests; LocalStudio made 0.
PASS: the canaries are live, and LocalStudio let none of them out.
```

## Recording a demo

1. Install LibreOffice so that the office-document control runs.
2. In one terminal: `node tools/sandbox-proof/run.mjs --show`.
3. The script prints `↳ request received: GET /…` live as each request
   arrives, then the summary table. Windows stay open long enough to see.
4. Optionally run with `--keep`, then open a canary by hand in stock
   LibreOffice and in LocalStudio side by side while
   `python3 -m http.server` (or the script's listener) logs requests.

## What this does and does not prove

- **Does:** with these features, in this configuration, nothing a document
  asks for leaves LocalStudio — neither from the office engine (which has
  no network at all), nor from the viewer frames, nor during conversion.
- **Does not:** prove the absence of bugs. It exercises documented
  features, not memory-corruption exploits. The containment argument for
  those is the design (engine in a network-less sandbox with no view of
  your files), described in `SECURITY.md`; it has not been independently
  audited.
- A control that makes **zero** requests does not mean the control is
  "safe": applications differ in which of these features they honour, and
  some ask first. What matters is the comparison in one run. I have not
  run the stock LibreOffice control myself, so I make no claim about what
  it will show on your machine.
- The same canaries run as part of the test suite
  (`app/tests/13-canaries.spec.mjs`), so a regression fails CI.
