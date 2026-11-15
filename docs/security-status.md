# Security status of the bundled engine

Last reviewed: **2026-11-15**. Re-run this review whenever LibreOffice or
Collabora publish advisories, and before every release
(`uv run python tools/check_engine_updates.py` shows whether a newer build
exists).

## Result

| | |
|---|---|
| Pinned engine | Collabora Online Development Edition (CODE) **26.04.6.1**, core packages 26.04.6-1 (`app/engine.lock.json`) |
| Built | 4–7 November 2026 (package changelog and file dates) |
| Newest published build | **the same** — Collabora's repository index was last updated 7 November 2026 |
| Action taken | **No bump possible.** Nothing newer exists to move to |
| Test suite | Unchanged engine, so no re-run was triggered by this review; the suite is run at the end of the release round |

**What is and is not established.** The pinned build post-dates every
advisory below by one to five months, and Collabora's core tracks
LibreOffice's fixes. But I could **not confirm from Collabora's own
sources** that each fix is present in this exact build: their source browser
did not answer, the package changelog carries no security notes, and
Collabora publishes no per-CVE statement for CODE. Treat "fixed in the
engine" as *likely, not verified*. What is verified is the second column
of the table below: what each issue could do **inside this app's
containment** even if it were unfixed.

## Advisories reviewed

| Advisory | What it is | Upstream fix | Exposure in LocalStudio even if unfixed |
|---|---|---|---|
| **CVE-2026-63277** (5 Oct 2026) | Calc loads a remote Java database (JDBC) driver through an external data link when a spreadsheet is opened; code execution without a macro warning. Needs Java | LibreOffice 26.2.5 / 26.8.0 | **Not reachable.** The bundled engine contains no Java runtime or JDBC connector (verified: no such libraries in the package), and the engine has no network to fetch a driver from |
| **CVE-2026-63266** (Oct 2026) | Arbitrary file write | 26.2.5 / 26.8.0 | **Contained.** The engine sees a read-only system, a read-only copy of itself, and one writable state directory. It cannot see the home directory at all |
| **CVE-2026-63270** (Oct 2026) | Leak of environment variables and INI file contents | 26.2.5 / 26.8.0 | **Contained.** The engine is started with an emptied environment and has no network to send anything over |
| Rest of the October 2026 batch (CVE-2026-63272 … 63279, 50593) | Further file-write and buffer-overflow issues | 26.2.5 / 26.8.0 | As the two rows above |
| **CVE-2026-8358** (15 Jun 2026) | Heap buffer overflow in Calc's tracked-changes import | 26.2.4 | **Contained, not prevented.** Memory corruption could give an attacker control of the one document process. That process is inside bubblewrap (no network, no home directory) and Landlock |
| **CVE-2026-6040** (15 Jun 2026) | Use-after-free in ODF number-format parsing | 26.2.3 / 25.8.7 | As above |
| CVE-2026-110447 (Oct 2026, exploited) | Command injection in the *Nextcloud* "built-in CODE server" app (`proxy.php`) | Nextcloud app 26.4.303 | **Not applicable.** That component is not part of this app; standalone Collabora Online is not affected |

"Contained" means: a successful exploit would run as an unprivileged user in
a sandbox with no network, no view of the user's files, and write access
only to the engine's own state directory. From there it could still (a)
alter the content of **the document being edited**, which the user would
then save, and (b) attack the app's WOPI endpoint, which accepts only
registered document ids with their per-document tokens. It could not read
other files, phone home, or persist outside the state directory.

## Settings that matter for this table

All in `app/src/main/engine.js`, and each covered by a test in
`app/tests/06-security.spec.mjs` or the sandbox proof kit:

- `--unshare-net` — private network namespace with loopback only
- `--clearenv`, read-only `/usr` and engine, no `/home`
- `security.enable_macros_execution=false`
- `net.lok_allow.host` set to an unresolvable name — no external data hosts
- Landlock per document process (`security.capabilities=false`)

## Not covered by this review

- The app's own code (Electron shell, WOPI host, viewers) has had **no
  independent security audit**.
- pdf.js 6.5.438, Electron 45 / Chromium, and the bundled JavaScript
  libraries were not re-checked against advisories in this round.
- UTIF.js (TIFF decoder) has had no release since 2022.

## Sources

- <https://www.libreoffice.org/security/>
- <https://thehackernews.com/2026/10/libreoffice-and-openoffice-flaws-let.html>
- <https://www.heise.de/en/news/Warning-of-code-smuggling-vulnerability-updates-coming-11477394.html>
- <https://cs.libreoffice.org/about-us/security/advisories/cve-2026-8358/>
- <https://cs.libreoffice.org/about-us/security/advisories/cve-2026-6040/>
- <https://ubuntu.com/security/notices/USN-8534-1>
- <https://github.com/CollaboraOnline/online/security>
- <https://www.collaboraonline.com/code-26-04-release-notes/>
- Package index: <https://www.collaboraoffice.com/repos/CollaboraOnline/CODE-deb/Packages>
