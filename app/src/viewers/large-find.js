// Find bar for large, read-only files.
//
// CodeMirror's own search walks the document a character at a time, which
// freezes the viewer for seconds on a 100 MB log. This scans line by line
// with native string search, in short slices between which the page stays
// responsive, and keeps the match positions so stepping through them is
// instant.
import { EditorView } from "@codemirror/view";
import { el } from "./common.js";

const SLICE_MS = 24;
const MAX_MATCHES = 1_000_000;

export function createLargeFind(view, toolbar) {
  let matches = [];
  let capped = false;
  let current = -1;
  let job = 0;
  let scanning = false;
  let needleLength = 0;

  const input = el("input", { type: "search", class: "find-input", placeholder: "Find", "aria-label": "Find in file", spellcheck: "false" });
  const matchCase = el("button", { class: "tool", type: "button", "aria-pressed": "false", title: "Match case", text: "Aa" });
  const prev = el("button", { class: "tool", type: "button", title: "Previous match (Shift+Enter)", text: "‹" });
  const next = el("button", { class: "tool", type: "button", title: "Next match (Enter)", text: "›" });
  const readout = el("span", { class: "readout", "aria-live": "polite" });
  toolbar.append(el("div", { class: "find-bar", role: "search" }, [input, matchCase, prev, next, readout]));

  function render() {
    const total = `${matches.length.toLocaleString()}${capped ? "+" : ""}`;
    if (!input.value) readout.textContent = "";
    else if (scanning) readout.textContent = `searching… ${total}`;
    else if (!matches.length) readout.textContent = "no matches";
    else readout.textContent = `${(current + 1).toLocaleString()} of ${total}`;
    prev.disabled = next.disabled = matches.length === 0;
  }

  function show(index) {
    if (!matches.length) return;
    current = (index + matches.length) % matches.length;
    const from = matches[current];
    view.dispatch({
      selection: { anchor: from, head: from + needleLength },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
    render();
  }

  /** @returns {Promise<number>} number of matches found (for tests) */
  async function search(query, caseSensitive = matchCase.getAttribute("aria-pressed") === "true") {
    const mine = ++job;
    matches = [];
    capped = false;
    current = -1;
    needleLength = query.length;
    scanning = Boolean(query);
    render();
    if (!query) return 0;

    const needle = caseSensitive ? query : query.toLowerCase();
    const lines = view.state.doc.iterLines();
    let offset = 0;
    let sliceStart = performance.now();
    for (let step = lines.next(); !step.done; step = lines.next()) {
      const line = caseSensitive ? step.value : step.value.toLowerCase();
      for (let at = line.indexOf(needle); at !== -1; at = line.indexOf(needle, at + needle.length)) {
        matches.push(offset + at);
        if (matches.length >= MAX_MATCHES) break;
      }
      if (matches.length >= MAX_MATCHES) {
        capped = true;
        break;
      }
      offset += step.value.length + 1;
      if (performance.now() - sliceStart > SLICE_MS) {
        render();
        await new Promise((resolve) => setTimeout(resolve));
        if (mine !== job) return matches.length; // superseded by a newer query
        sliceStart = performance.now();
      }
    }
    scanning = false;
    if (matches.length) {
      // Start from the first match at or after the cursor.
      const cursor = view.state.selection.main.from;
      let lo = 0;
      let hi = matches.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (matches[mid] < cursor) lo = mid + 1;
        else hi = mid;
      }
      show(lo % matches.length);
    } else {
      render();
    }
    return matches.length;
  }

  let debounce = 0;
  input.addEventListener("input", () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => search(input.value), 250);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      show(current + (event.shiftKey ? -1 : 1));
    } else if (event.key === "Escape") {
      view.focus();
    }
  });
  matchCase.addEventListener("click", () => {
    matchCase.setAttribute("aria-pressed", String(matchCase.getAttribute("aria-pressed") !== "true"));
    search(input.value);
  });
  prev.addEventListener("click", () => show(current - 1));
  next.addEventListener("click", () => show(current + 1));
  render();

  return {
    focus: () => {
      input.focus();
      input.select();
    },
    search: (query, caseSensitive = false) => {
      input.value = query;
      return search(query, caseSensitive);
    },
    next: () => show(current + 1),
    state: () => ({ matches: matches.length, capped, current, scanning }),
  };
}
