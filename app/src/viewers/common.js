// Shared plumbing for the built-in viewers.
//
// A viewer page runs in an <iframe sandbox="allow-scripts">: an opaque
// origin with no access to the shell, to storage, or (by CSP) to the
// network. Its only channel is postMessage with the shell that framed it.

const shellOrigin = new URL(location.href).origin;

export function post(message, transfer = []) {
  window.parent.postMessage(message, shellOrigin, transfer);
}

/** Register handlers by message type and announce that the page is ready. */
export function connect(handlers) {
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== shellOrigin) return;
    const message = event.data;
    if (!message || typeof message.type !== "string") return;
    try {
      handlers[message.type]?.(message);
    } catch (err) {
      post({ type: "failed", message: String(err?.message || err) });
    }
  });
  post({ type: "ready" });
}

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== false && value != null) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children);
  return node;
}

export const cspNonce = document.querySelector('meta[name="csp-nonce"]')?.content || "";
