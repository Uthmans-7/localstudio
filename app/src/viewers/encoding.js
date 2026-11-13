// Decoding and encoding text exactly as it was found on disk.

const BOMS = { "utf-8": [0xef, 0xbb, 0xbf], "utf-16le": [0xff, 0xfe], "utf-16be": [0xfe, 0xff] };

let cp1252Reverse = null;
function cp1252Table() {
  if (!cp1252Reverse) {
    cp1252Reverse = new Map();
    const all = new Uint8Array(256).map((_, i) => i);
    const decoded = new TextDecoder("windows-1252").decode(all);
    for (let i = 0; i < 256; i++) cp1252Reverse.set(decoded.charCodeAt(i), i);
  }
  return cp1252Reverse;
}

/** @returns {string} the text, without a byte-order mark */
export function decode(bytes, meta) {
  const skip = meta.bom ? BOMS[meta.encoding].length : 0;
  const view = skip ? bytes.subarray(skip) : bytes;
  return new TextDecoder(meta.encoding, { ignoreBOM: true }).decode(view);
}

/**
 * @returns {{bytes: Uint8Array, encoding: string, note: string|null}}
 * `encoding` differs from `meta.encoding` only when the text can no longer
 * be represented in the original encoding.
 */
export function encode(text, meta) {
  let encoding = meta.encoding;
  let note = null;
  let body;
  if (encoding === "windows-1252") {
    const table = cp1252Table();
    body = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const byte = table.get(text.charCodeAt(i));
      if (byte === undefined) {
        body = null;
        break;
      }
      body[i] = byte;
    }
    if (!body) {
      encoding = "utf-8";
      note = "The text now contains characters that Windows-1252 cannot store, so it will be saved as UTF-8.";
    }
  }
  if (encoding === "utf-8") {
    body = new TextEncoder().encode(text);
  } else if (encoding === "utf-16le" || encoding === "utf-16be") {
    body = new Uint8Array(text.length * 2);
    const data = new DataView(body.buffer);
    const little = encoding === "utf-16le";
    for (let i = 0; i < text.length; i++) data.setUint16(i * 2, text.charCodeAt(i), little);
  }
  const bom = meta.bom && encoding === meta.encoding ? BOMS[encoding] : [];
  const bytes = new Uint8Array(bom.length + body.length);
  bytes.set(bom, 0);
  bytes.set(body, bom.length);
  return { bytes, encoding, note };
}

export const ENCODING_LABELS = {
  "utf-8": "UTF-8",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
  "windows-1252": "Windows-1252",
};
export const EOL_LABELS = { "\n": "LF", "\r\n": "CRLF", "\r": "CR" };
