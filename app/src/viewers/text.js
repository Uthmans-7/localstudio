// Text and code editor (CodeMirror 6) for the LocalStudio text viewer.
//
// The document lives only in this frame until the shell asks for its bytes
// to save. Encoding, byte-order mark and line endings are taken from the
// pre-flight check and reproduced exactly on save.
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, StreamLanguage, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { SearchCursor, highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Text } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { connect, cspNonce, el, post } from "./common.js";
import { ENCODING_LABELS, EOL_LABELS, decode, encode } from "./encoding.js";
import { createLargeFind } from "./large-find.js";
import { setupPreview } from "./preview.js";
import { canValidate, validate } from "./validate.js";

const LANGUAGES = {
  json: ["JSON", () => json()],
  xml: ["XML", () => xml()],
  yaml: ["YAML", () => yaml()],
  yml: ["YAML", () => yaml()],
  md: ["Markdown", () => markdown()],
  markdown: ["Markdown", () => markdown()],
  html: ["HTML", () => html()],
  htm: ["HTML", () => html()],
  toml: ["TOML", () => StreamLanguage.define(toml)],
  ini: ["INI", () => StreamLanguage.define(properties)],
  log: ["Log", null],
  txt: ["Plain text", null],
};

// Colours come from CSS variables so one style serves light and dark themes.
const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: "var(--hl-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--hl-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--hl-number)" },
  { tag: [t.propertyName, t.attributeName, t.definition(t.variableName)], color: "var(--hl-property)" },
  { tag: [t.tagName, t.typeName, t.className, t.namespace], color: "var(--hl-tag)" },
  { tag: [t.comment, t.meta, t.processingInstruction], color: "var(--hl-comment)", fontStyle: "italic" },
  { tag: t.heading, color: "var(--hl-tag)", fontWeight: "bold" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--hl-property)", textDecoration: "underline" },
  { tag: t.monospace, color: "var(--hl-string)" },
  { tag: t.invalid, color: "var(--hl-invalid)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--panel)", fontSize: "13.5px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--text)" },
  // Each line takes its direction from its own text, so Urdu and Arabic
  // lines read right-to-left next to left-to-right ones.
  ".cm-line": { unicodeBidi: "plaintext" },
  ".cm-gutters": { backgroundColor: "var(--bar)", color: "var(--muted)", border: "none", borderRight: "1px solid var(--line)" },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--active-line)", color: "var(--text)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: "var(--selection)" },
  ".cm-selectionMatch": { backgroundColor: "var(--match)" },
  ".cm-searchMatch": { backgroundColor: "var(--match)", outline: "1px solid var(--match-line)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--match-selected)" },
  ".cm-panels": { backgroundColor: "var(--bar)", color: "var(--text)", borderColor: "var(--line)" },
  ".cm-panels input, .cm-panels button": { font: "inherit" },
  ".cm-textfield": { backgroundColor: "var(--panel)", color: "var(--text)", border: "1px solid var(--line)" },
  ".cm-button": { backgroundImage: "none", backgroundColor: "var(--panel)", color: "var(--text)", border: "1px solid var(--line)" },
});

const state = {
  view: null,
  meta: null,
  ext: "",
  name: "",
  language: "Plain text",
  wrap: false,
  dirty: false,
  markdown: null, // preview controller, Markdown and HTML files only
  largeFind: null, // replaces CodeMirror's search for large read-only files
  hooks: [], // called with the editor after every document change (Markdown preview)
};
const wrapping = new Compartment();
const ui = {};

function setDirty(dirty) {
  if (state.dirty === dirty) return;
  state.dirty = dirty;
  post({ type: "dirty", dirty });
}

function renderStatus() {
  const { meta, view } = state;
  const parts = [
    `${ENCODING_LABELS[meta.encoding]}${meta.bom ? " with BOM" : ""}`,
    EOL_LABELS[meta.eol],
    state.language,
    `${view.state.doc.lines.toLocaleString()} lines`,
  ];
  if (meta.readOnly) parts.push("Read-only (large file)");
  ui.status.textContent = parts.join("  ·  ");
}

function setWrap(on) {
  state.wrap = on;
  state.view.dispatch({ effects: wrapping.reconfigure(on ? EditorView.lineWrapping : []) });
  ui.wrap.setAttribute("aria-pressed", String(on));
}

function buildEditor(text) {
  const { meta, ext } = state;
  const [label, language] = LANGUAGES[ext] || LANGUAGES.txt;
  state.language = label;
  state.wrap = !meta.readOnly && ["txt", "md", "markdown", "html", "htm"].includes(ext);

  const extensions = [
    lineNumbers(),
    highlightSpecialChars(),
    drawSelection(),
    meta.readOnly
      ? keymap.of([{ key: "Mod-f", run: () => (state.largeFind.focus(), true) }, ...defaultKeymap])
      : [search({ top: true }), keymap.of([...searchKeymap, ...defaultKeymap])],
    wrapping.of(state.wrap ? EditorView.lineWrapping : []),
    EditorView.perLineTextDirection.of(true),
    EditorView.cspNonce.of(cspNonce),
    EditorState.readOnly.of(meta.readOnly),
    EditorView.contentAttributes.of({ "aria-label": state.name, spellcheck: "false" }),
    theme,
    EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      setDirty(true);
      renderStatus();
      for (const hook of state.hooks) hook(update.view);
    }),
  ];
  if (!meta.readOnly) {
    extensions.push(
      history(),
      keymap.of([...historyKeymap, indentWithTab]),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      highlightSelectionMatches(),
      indentOnInput(),
      bracketMatching()
    );
  }
  if (meta.highlight && language) {
    extensions.push(language(), syntaxHighlighting(highlightStyle));
  }

  state.view = new EditorView({
    parent: ui.editor,
    state: EditorState.create({ doc: Text.of(text.split(/\r\n?|\n/)), extensions }),
  });
  ui.wrap.setAttribute("aria-pressed", String(state.wrap));
  if (meta.readOnly) {
    ui.find.hidden = true;
    state.largeFind = createLargeFind(state.view, ui.tools);
  }
}

function openFind() {
  if (state.largeFind) state.largeFind.focus();
  else openSearchPanel(state.view);
}

/** The document as text, with the file's own line endings. */
function currentText() {
  const doc = state.view.state.doc;
  return doc.sliceString(0, doc.length, state.meta.eol);
}

function countMatches(query, limit = 100_000) {
  const cursor = new SearchCursor(state.view.state.doc, query, 0, undefined, (s) => s.toLowerCase());
  let count = 0;
  while (count < limit && !cursor.next().done) count++;
  return count;
}

const handlers = {
  init(message) {
    state.meta = message.meta;
    state.ext = message.ext;
    state.name = message.name;
    document.title = message.name;
    const text = decode(new Uint8Array(message.bytes), state.meta);
    buildEditor(text);
    renderStatus();
    if (state.meta.mode !== "text") state.markdown = setupPreview(state, ui, state.meta.mode);
    post({
      type: "loaded",
      info: {
        lines: state.view.state.doc.lines,
        language: state.language,
        readOnly: state.meta.readOnly,
        preview: Boolean(state.markdown),
      },
    });
    state.view.focus();
  },

  "get-content"(message) {
    const text = currentText();
    const problems = message.validate && state.meta.highlight && canValidate(state.ext) ? validate(state.ext, text) : [];
    const { bytes, note } = encode(text, state.meta);
    post({ type: "content", requestId: message.requestId, bytes: bytes.buffer, problems, note }, [bytes.buffer]);
  },

  saved() {
    setDirty(false);
  },

  command(message) {
    if (message.name === "find") openFind();
    else if (message.name === "toggle-wrap") setWrap(!state.wrap);
    else if (message.name === "focus") state.view?.focus();
  },
};

function buildPage() {
  ui.wrap = el("button", { class: "tool", type: "button", "aria-pressed": "false", title: "Wrap long lines", text: "Wrap", onclick: () => setWrap(!state.wrap) });
  ui.find = el("button", { class: "tool", type: "button", title: "Find and replace (Ctrl+F)", text: "Find", onclick: openFind });
  ui.tools = el("div", { class: "tools" }, [ui.wrap, ui.find]);
  ui.extra = el("div", { class: "tools extra" });
  ui.editor = el("div", { id: "editor" });
  ui.panes = el("div", { id: "panes", class: "view-editor" }, [ui.editor]);
  ui.status = el("div", { id: "status", role: "status" });
  document.body.append(el("div", { id: "toolbar" }, [ui.tools, ui.extra]), ui.panes, ui.status);
}

// Used by the end-to-end tests; harmless otherwise (this frame is sandboxed).
window.lsViewer = {
  getText: () => currentText(),
  setText: (text) =>
    state.view.dispatch({ changes: { from: 0, to: state.view.state.doc.length, insert: text.split(/\r\n?|\n/).join("\n") } }),
  append: (text) => state.view.dispatch({ changes: { from: state.view.state.doc.length, insert: text } }),
  countMatches,
  selection: () => {
    const range = state.view.state.selection.main;
    return state.view.state.sliceDoc(range.from, range.to);
  },
  largeFind: () => state.largeFind,
  markdown: () => state.markdown,
  preview: () => state.markdown,
  setWrap,
  state: () => ({
    dirty: state.dirty,
    wrap: state.wrap,
    language: state.language,
    lines: state.view.state.doc.lines,
    readOnly: state.view.state.readOnly,
    highlighted: Boolean(document.querySelector(".cm-content span[class]")),
    searchOpen: Boolean(document.querySelector(".cm-search")),
    lineNumbers: Boolean(document.querySelector(".cm-lineNumbers")),
    visibleLines: document.querySelectorAll(".cm-line").length,
    meta: state.meta,
  }),
  ui,
};

buildPage();
connect(handlers);
