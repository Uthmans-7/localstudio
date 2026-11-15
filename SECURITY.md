# Security

LocalStudio exists to let you open documents you do not trust. This page
says what that claim covers, what it does not, and how to report a problem.

**Status: unaudited.** The design below is the author's. No independent
security review has been done. Treat it as defence in depth that has been
tested, not as a guarantee.

## Threat model

**Attacker:** someone who can get you to open, edit or convert a file they
made — an office document, PDF, HTML/Markdown/text file or image.

**What they want:** to run code on your machine, read your other files,
learn that you opened the file (tracking), or silently alter the file you
save.

**Not in scope:** an attacker who already runs programs as you, physical
access, a compromised operating system, or a malicious build of this app.

## What is protected, and by what

| Asset | Protection | Evidence |
|---|---|---|
| Your other files | The office engine runs in bubblewrap with a read-only system, **no view of `/home`**, and one writable state directory. It reaches documents only through the app's WOPI endpoint (a `0600` Unix socket), which serves only files you opened, each with its own 256-bit token. Viewer frames are handed bytes and never a path | `app/tests/06-security.spec.mjs` |
| Your network identity (tracking, exfiltration) | The engine has its own network namespace with loopback only. Viewer frames have a `default-src 'none'` policy and an opaque origin. The UI process cancels every request not addressed to the app's own two loopback ports | Sandbox proof kit (`tools/sandbox-proof/`), `13-canaries`, hostile-file tests: zero requests |
| Code execution from document features | Macros are disabled in the engine; JavaScript in PDFs is never run; HTML, Markdown and SVG are sanitised or rendered as inert pictures; links are never followed | `08`, `09`, `10`, `11` test suites |
| Malformed and oversized files | Every input is pre-flighted in a worker thread before anything parses it: real type by content, ZIP directory limits, zip-bomb ratios, path-traversal names, XML entity declarations, image dimensions, size caps | `02-malformed`, `07`, `09` |
| The file you save | One save path: refuse if the file changed on disk, keep a backup, write atomically, then compare the result with what was opened and report anything that went missing. Nothing is written until you save | `03-roundtrip`, `05-workflow`, `07`, `10` |
| The app's own shell | Frames cannot reach the shell page or its bridge (opaque origin; the office editor is a different origin). The shell page allows only its own scripts, no eval, no inline script | `06`, `07`, `10`, `11` isolation probes |

## What is NOT protected

Be clear-eyed about these before relying on the app.

1. **Unaudited.** See above.
2. **Memory-corruption bugs in the engine are contained, not prevented.**
   A crafted document that exploits LibreOffice-core code can take over
   its document process. That process has no network and cannot see your
   files, but it *can* change the content of the document being edited
   (which you might then save) and can attack the WOPI endpoint, the
   bubblewrap/Landlock boundary, or the kernel. A sandbox escape there is
   a full compromise.
3. **The UI process parses untrusted data too.** PDFs (pdf.js), images
   (Chromium's decoders, UTIF.js), text, Markdown and HTML are handled in
   sandboxed frames inside Chromium renderer processes. A Chromium or V8
   exploit delivered through such a file is limited only by Chromium's own
   sandbox. **In development mode on Ubuntu 24.04+ that sandbox is off**
   (`--no-sandbox`) unless you configure the helper as `npm start`
   explains; the installed `.deb` is intended to enable it, which is
   unverified.
4. **Loopback is shared with other local programs.** The app's UI server
   and the engine's proxy listen on `127.0.0.1`. Any program running as
   you — including a web page in your browser, to the extent browsers
   allow requests to localhost — can connect. File bytes require an
   unguessable per-document token; the WOPI endpoint is not on TCP at
   all. But the editor's static assets and the engine's HTTP interface
   (including its converter endpoint) are reachable locally while the app
   runs. A local process could, for example, ask the engine to convert a
   file *it* supplies. It cannot use that to read your documents.
5. **Other programs running as you** can read the app's data directory
   (backups, recent-file list, engine state) and the files themselves.
   The app does not encrypt anything.
6. **The engine's fixes are not individually verified.** The pinned build
   is the newest Collabora publishes, but Collabora issues no per-CVE
   statement for it. See `docs/security-status.md`.
7. **Third-party code is bundled unmodified and trusted as shipped:**
   Collabora CODE, pdf.js, Electron/Chromium, and the JavaScript
   libraries listed in `THIRD-PARTY-NOTICES.md`. UTIF.js (TIFF) has had no
   release since 2022.
8. **Supply chain at setup time.** `npm install` trusts the npm registry.
   `npm run fetch-engine` downloads the engine over HTTPS and verifies
   SHA-256 against `app/engine.lock.json` — that protects against a
   tampered download, not against a bad lock file in a malicious fork.
9. **Content-level deception is out of scope:** a document can still lie
   to you (phishing text, misleading formulas, a link shown as text).
10. **Denial of service:** a hostile file can make its own tab slow or
    fail. It should not take down the app; report it if it does.
11. **Linux only, bubblewrap required.** Without bubblewrap the engine
    does not start. On kernels without Landlock, per-document isolation
    inside the sandbox is absent (the outer sandbox remains).

## Engine update policy

- The engine is pinned by file name and SHA-256 in `app/engine.lock.json`
  and never updates itself.
- `uv run python tools/check_engine_updates.py` reports whether Collabora
  has published a newer build. Run it at least monthly and whenever
  LibreOffice (<https://www.libreoffice.org/security/>) or Collabora
  (<https://github.com/CollaboraOnline/online/security>) publish
  advisories.
- When a newer build exists: update the lock file from the repository's
  `Packages` index, run `npm run fetch-engine`, run **both** test suites
  and the sandbox proof kit, update `docs/security-status.md`, release.
- If an advisory affects the pinned build and **no fixed build exists**,
  say so at the top of the README and in `docs/security-status.md`, with
  what the containment does and does not cover for that issue. Do not
  stay silent.
- pdf.js and Electron are pinned the same way (`engine.lock.json`,
  `package-lock.json`) and should be bumped on their own advisories.

## Reporting a vulnerability

Please report privately first.

- Preferred: GitHub's **private vulnerability reporting** on this
  repository (*Security → Report a vulnerability*).
- Or e-mail the maintainer at the address in the repository profile, with
  "LocalStudio security" in the subject.

<!-- Maintainer: enable private vulnerability reporting in the repository
     settings and, if you want an e-mail route, put the address here before
     publishing. -->

Include: the version or commit, your OS and distribution, the file or
steps that trigger it (a minimal sample is ideal), and what you observed.
If the issue is in the engine, pdf.js or Chromium rather than in this
app, please also report it upstream; we will still track it here and
adjust the pin or the containment.

What to expect: this is a volunteer project without a security team.
The aim is to acknowledge within a week and to fix or publicly document
confirmed issues within 90 days, sooner when a fix is simple. Credit is
given unless you prefer otherwise. There is no bounty.

Particularly welcome: a document that makes a request reach the network
(extend `tools/sandbox-proof/`), anything that lets a viewer frame or the
engine read a file it was not given, a way to write outside the save
path, or a bypass of the pre-flight checks.
