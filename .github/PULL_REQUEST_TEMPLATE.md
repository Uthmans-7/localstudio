**What this changes and why**

**How it was tested**
- [ ] `npm run lint` and `uv run ruff check tools tests`
- [ ] The affected end-to-end suites (`npx playwright test tests/NN-…`)
- [ ] The full suite and `uv run pytest`, if the engine, save path, pre-flight or IPC changed
- [ ] New behaviour has a test; hostile-input changes assert zero requests with `trap()`

**Architecture rules** (`CLAUDE.md`)
- [ ] The engine stays sandboxed and reaches files only through WOPI
- [ ] Viewer frames stay `sandbox="allow-scripts"` and are given bytes, not paths or URLs
- [ ] Writes to user files go through `LocalServer.commit()`; conversions through `Converter.write()`
- [ ] No new network access anywhere

**Docs**
- [ ] `docs/known-limitations.md` if a user could trip over it
- [ ] `docs/decision.md` and `THIRD-PARTY-NOTICES.md` for any new dependency (with licence)

**Licence**
- [ ] I am contributing this under MPL-2.0
