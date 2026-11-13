// Markdown preview for the text editor: editor, split, or preview only.
//
// The preview shows untrusted content, so it is built in three layers:
//   1. markdown-it with raw HTML disabled: HTML in the source is shown as
//      text, never parsed; javascript:/vbscript:/data: links are refused.
//   2. DOMPurify with a short allow-list of tags and attributes.
//   3. Links are made inert (no href) and images are kept only when their
//      data is embedded in the document itself; nothing is ever fetched.
// Underneath, the frame's CSP and sandbox would block scripts and network
// access even if all three were bypassed.
import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import { el } from "./common.js";

const PREVIEW_LIMIT = 2_000_000; // characters
const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const VIEWS = ["editor", "split", "preview"];

const SANITIZE = {
  RETURN_DOM_FRAGMENT: true,
  ALLOWED_TAGS: [
    "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "code", "em", "strong", "s", "del",
    "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "a", "img", "span", "sup", "sub",
  ],
  ALLOWED_ATTR: ["href", "title", "src", "alt", "start", "class"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};
const AUTO_DIRECTION = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "TH", "BLOCKQUOTE"]);

const purifier = DOMPurify(window);
purifier.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName === "A") {
    const target = node.getAttribute("href") || "";
    node.removeAttribute("href");
    if (target) node.setAttribute("title", `${target} (links are not opened)`);
    node.setAttribute("class", "inert-link");
  } else if (node.nodeName === "IMG") {
    if (!EMBEDDED_IMAGE.test(node.getAttribute("src") || "")) {
      const placeholder = node.ownerDocument.createElement("span");
      placeholder.className = "image-placeholder";
      placeholder.textContent = `[image: ${node.getAttribute("alt") || "no description"}]`;
      placeholder.title = "Only images embedded in the document are shown; files and web addresses are never loaded.";
      node.replaceWith(placeholder);
    }
  } else if (AUTO_DIRECTION.has(node.nodeName)) {
    node.setAttribute("dir", "auto"); // right-to-left paragraphs read right-to-left
  }
});

export function setupMarkdown(state, ui) {
  const markdown = new MarkdownIt({ html: false, linkify: true, typographer: false });
  const preview = el("div", { id: "preview", class: "markdown-body", tabindex: "0", "aria-label": "Rendered preview" });
  ui.panes.append(preview);
  // Nothing in the preview may navigate, whatever it turns out to contain.
  preview.addEventListener("click", (event) => event.preventDefault());
  preview.addEventListener("auxclick", (event) => event.preventDefault());

  let view = "editor";
  let stale = true;
  let timer = 0;

  function render() {
    stale = false;
    const doc = state.view.state.doc;
    if (doc.length > PREVIEW_LIMIT) {
      preview.replaceChildren(el("p", { class: "notice", text: "The preview is turned off for Markdown files larger than 2 MB." }));
      return;
    }
    preview.replaceChildren(purifier.sanitize(markdown.render(doc.toString()), SANITIZE));
  }

  function schedule() {
    stale = true;
    if (view === "editor") return; // rendered when the preview is next shown
    clearTimeout(timer);
    timer = setTimeout(render, state.view.state.doc.length > 200_000 ? 600 : 150);
  }

  function setView(next) {
    if (!VIEWS.includes(next)) return;
    view = next;
    ui.panes.className = `view-${view}`;
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.view === view));
    if (view !== "editor" && stale) render();
    if (view !== "preview") state.view.requestMeasure();
  }

  const buttons = VIEWS.map((name) =>
    el("button", {
      class: "tool",
      type: "button",
      "data-view": name,
      "aria-pressed": "false",
      text: name[0].toUpperCase() + name.slice(1),
      onclick: () => setView(name),
    })
  );
  ui.extra.append(el("div", { class: "segmented", role: "group", "aria-label": "Layout" }, buttons));

  // Keep the preview roughly where the editor is.
  const scroller = state.view.scrollDOM;
  scroller.addEventListener("scroll", () => {
    if (view !== "split") return;
    const range = scroller.scrollHeight - scroller.clientHeight;
    if (range > 0) preview.scrollTop = (scroller.scrollTop / range) * (preview.scrollHeight - preview.clientHeight);
  });

  state.hooks.push(schedule);
  setView(state.view.state.doc.length > PREVIEW_LIMIT ? "editor" : "split");

  return {
    setView,
    view: () => view,
    render,
    html: () => preview.innerHTML,
    text: () => preview.textContent,
  };
}
