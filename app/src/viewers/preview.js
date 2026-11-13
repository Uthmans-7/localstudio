// Rendered preview for Markdown and HTML: editor, split, or preview only.
//
// Both previews show untrusted content and are built in layers:
//   1. Markdown: markdown-it with raw HTML disabled (HTML in the source is
//      shown as text) and javascript:/vbscript:/file:/data: links refused.
//      HTML: parsed by DOMPurify only; the source is never handed to the
//      page's own parser as markup.
//   2. DOMPurify with an allow-list; no scripts, frames, forms, plugins,
//      media, or elements that load things (link, meta, base).
//   3. Links are made inert (no href). Images are kept only when their data
//      is embedded in the document. CSS loses @import and every url() that
//      is not an embedded image. Nothing is ever fetched.
// Underneath, the frame's CSP and sandbox block scripts and network access
// even if all three were bypassed.
import DOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
import { cspNonce, el } from "./common.js";

const PREVIEW_LIMIT = 2_000_000; // characters
const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const VIEWS = ["editor", "split", "preview"];
const AUTO_DIRECTION = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "TD", "TH", "BLOCKQUOTE"]);

/** Remove everything from CSS that could load a resource. */
export function cleanCss(css) {
  return String(css)
    .replace(/@import\b[^;]*(;|$)/gi, "")
    .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (match, quote, target) => (EMBEDDED_IMAGE.test(target.trim()) ? match : "none"))
    .replace(/(?:image-set|-webkit-image-set|src)\s*\([^)]*\)/gi, "none")
    .replace(/expression\s*\(|-moz-binding|behavior\s*:/gi, "");
}

function inertLink(node) {
  const target = node.getAttribute("href") || "";
  node.removeAttribute("href");
  node.removeAttribute("target");
  if (target) node.setAttribute("title", `${target} (links are not opened)`);
  node.classList.add("inert-link");
}

function embeddedImageOrPlaceholder(node) {
  if (EMBEDDED_IMAGE.test(node.getAttribute("src") || "")) return;
  const placeholder = node.ownerDocument.createElement("span");
  placeholder.className = "image-placeholder";
  placeholder.textContent = `[image: ${node.getAttribute("alt") || "no description"}]`;
  placeholder.title = "Only images embedded in the document are shown; files and web addresses are never loaded.";
  node.replaceWith(placeholder);
}

// ----------------------------------------------------------- Markdown ----

const markdownPurifier = DOMPurify(window);
markdownPurifier.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName === "A") inertLink(node);
  else if (node.nodeName === "IMG") embeddedImageOrPlaceholder(node);
  else if (AUTO_DIRECTION.has(node.nodeName)) node.setAttribute("dir", "auto");
});
const MARKDOWN_RULES = {
  RETURN_DOM_FRAGMENT: true,
  ALLOWED_TAGS: [
    "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "code", "em", "strong", "s", "del",
    "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "a", "img", "span", "sup", "sub",
  ],
  ALLOWED_ATTR: ["href", "title", "src", "alt", "start", "class"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

function markdownRenderer() {
  const markdown = new MarkdownIt({ html: false, linkify: true, typographer: false });
  return (preview, text) => {
    preview.classList.add("markdown-body");
    preview.replaceChildren(markdownPurifier.sanitize(markdown.render(text), MARKDOWN_RULES));
  };
}

// --------------------------------------------------------------- HTML ----

const htmlPurifier = DOMPurify(window);
htmlPurifier.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName === "A" || node.nodeName === "AREA") inertLink(node);
  else if (node.nodeName === "IMG") embeddedImageOrPlaceholder(node);
  else if (node.nodeName === "STYLE") {
    node.textContent = cleanCss(node.textContent);
    node.setAttribute("nonce", cspNonce); // allowed by the frame's CSP; its rules stay inside the shadow root
  }
  if (node.hasAttribute?.("style")) node.setAttribute("style", cleanCss(node.getAttribute("style")));
  for (const attribute of ["src", "href", "xlink:href", "background", "poster", "data", "action", "formaction", "ping", "srcset", "longdesc", "cite", "usemap"]) {
    if (node.nodeName !== "IMG" && node.hasAttribute?.(attribute)) node.removeAttribute(attribute);
  }
});
const HTML_RULES = {
  RETURN_DOM_FRAGMENT: true,
  USE_PROFILES: { html: true },
  FORCE_BODY: true, // keep <style> elements that come before any content
  FORBID_TAGS: [
    "form", "input", "button", "textarea", "select", "option", "optgroup", "datalist", "output", "label", "fieldset",
    "audio", "video", "source", "track", "picture", "map", "link", "meta", "base", "dialog", "template", "slot",
    "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "marquee",
  ],
  FORBID_ATTR: ["srcset", "action", "formaction", "ping", "background", "poster", "autofocus", "contenteditable", "tabindex", "name"],
  ALLOW_DATA_ATTR: false,
};

function htmlRenderer() {
  let root = null;
  return (preview, text) => {
    // A shadow root keeps the document's own styles from reaching the
    // viewer's interface, and the viewer's from reaching the document.
    if (!root) {
      preview.classList.add("html-body");
      root = preview.attachShadow({ mode: "open" });
    }
    const page = el("div", { class: "page" });
    page.append(htmlPurifier.sanitize(text, HTML_RULES));
    const base = el("style", { nonce: cspNonce });
    base.textContent =
      ":host { display: block; contain: content; background: #fff; color: #111; } " +
      ".page { padding: 16px 24px 40px; font: 16px/1.5 serif; overflow-wrap: anywhere; } " +
      ".inert-link { color: #1553a8; text-decoration: underline; cursor: default; } " +
      ".image-placeholder { padding: 0.1em 0.5em; border: 1px dashed #999; border-radius: 4px; color: #666; font-size: 0.9em; }";
    root.replaceChildren(base, page);
  };
}

// ------------------------------------------------------------- common ----

/** @param {"markdown"|"html"} kind */
export function setupPreview(state, ui, kind) {
  const paint = kind === "html" ? htmlRenderer() : markdownRenderer();
  const preview = el("div", { id: "preview", tabindex: "0", "aria-label": "Rendered preview" });
  ui.panes.append(preview);
  // Nothing in the preview may navigate, whatever it turns out to contain.
  for (const type of ["click", "auxclick", "submit"]) preview.addEventListener(type, (event) => event.preventDefault());

  let view = "editor";
  let stale = true;
  let timer = 0;

  function render() {
    stale = false;
    const doc = state.view.state.doc;
    if (doc.length > PREVIEW_LIMIT) {
      const notice = el("p", { class: "notice", text: "The preview is turned off for files larger than 2 MB." });
      (preview.shadowRoot || preview).replaceChildren(notice);
      return;
    }
    paint(preview, doc.toString());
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

  const content = () => preview.shadowRoot || preview;
  return {
    setView,
    view: () => view,
    render,
    html: () => content().innerHTML,
    text: () => content().textContent,
  };
}
