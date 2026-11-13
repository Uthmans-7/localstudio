# Third-party notices

LocalStudio is a desktop shell around independent open-source components.
They are used **unmodified**; each keeps its own licence, notices and
branding. LocalStudio is not affiliated with or endorsed by Collabora, The
Document Foundation, Mozilla or Microsoft.

| Component | Version | Role | Licence | Where the licence text lives after `npm run fetch-engine` |
|---|---|---|---|---|
| Collabora Online Development Edition (CODE) — `coolwsd` and web UI | 26.04.6.1 | Editor server and editing UI | MPL-2.0 | `app/engine/usr/share/doc/coolwsd/`, `app/engine/usr/share/coolwsd/` |
| Collabora Office core (LibreOffice technology) | 26.04.6 | Layout, calculation, import/export filters | MPL-2.0; parts LGPL-3.0+, Apache-2.0 and others | `app/engine/opt/collaboraoffice/LICENSE`, `LICENSE.html`, `NOTICE`, `*-sbom.spdx.json` |
| Fonts shipped inside the engine: Carlito, Caladea, Liberation Sans/Serif/Mono/Narrow, Noto (incl. Noto Nastaliq Urdu, Noto Naskh Arabic), Amiri, DejaVu, Linux Libertine, Open Sans, and others | — | Metric-compatible replacements for Calibri, Cambria, Arial, Times New Roman, Courier New; script coverage | SIL OFL 1.1, Apache-2.0, Bitstream Vera and others | listed in the engine `LICENSE`/`NOTICE`; fonts in `app/engine/opt/collaboraoffice/share/fonts/truetype/` |
| pdf.js | 6.5.438 | PDF viewer | Apache-2.0 | `app/vendor/pdfjs/LICENSE` (+ `web/*/LICENSE*` for bundled CMaps, fonts and WASM codecs) |
| Electron (Chromium, Node.js) | 45.x | Application shell | MIT; Chromium and Node.js licences | `LICENSE.electron.txt`, `LICENSES.chromium.html` beside the executable |
| fflate | 0.8.x | ZIP inspection | MIT | `app/node_modules/fflate/LICENSE` |
| bubblewrap (system package, not bundled) | — | Engine sandbox | LGPL-2.0+ | your distribution |

Development and test tooling only (not shipped): Playwright (Apache-2.0),
electron-builder (MIT), python-docx (MIT), openpyxl (MIT), python-pptx (MIT),
odfpy (Apache-2.0/GPL/LGPL), lxml (BSD), defusedxml (PSF), Pillow (HPND),
pypdfium2 (Apache-2.0/BSD), oletools (BSD), pytest (MIT), ruff (MIT).

## Obligations and how they are met

- **MPL-2.0 (Collabora Online, Collabora Office core).** The components are
  redistributed as the unmodified upstream binary packages, fetched from
  Collabora's repository by checksum (`app/engine.lock.json`). Their licence
  texts and notices ship with them. Source: <https://github.com/CollaboraOnline/online>
  and <https://gerrit.collaboraoffice.com/> (core). LocalStudio's own code is
  a separate work that talks to the engine over HTTP (WOPI).
- **Branding and trademarks.** "Collabora", "Collabora Online" and "CODE" are
  trademarks of Collabora Ltd; "LibreOffice" is a trademark of The Document
  Foundation. The editor's own branding, About box and welcome screen are
  left exactly as shipped. LocalStudio does not present itself as either
  product. CODE is Collabora's unsupported development edition.
- **Apache-2.0 (pdf.js).** Shipped unmodified with its `LICENSE`.
- **Font licences (OFL etc.).** Fonts are shipped unmodified inside the
  engine package under their original names.

## Test corpus

`test-files/real/` contains sample documents from the Apache POI project's
`test-data` directory (Apache-2.0, <https://github.com/apache/poi>), used
unmodified for testing only.
