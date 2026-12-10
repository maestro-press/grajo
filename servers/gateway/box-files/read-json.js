/**
 * Every Box JSON page Crow reads goes through this one helper, WHILE it streams.
 *
 * A Box answer is somebody else's data (a file name, a folder with a hundred thousand entries, an
 * account's whole search index), and a page is buffered into memory before it is parsed. So a page is
 * capped in BYTES as it arrives — the read is abandoned at the chunk that crosses the cap rather than
 * finished and thrown away — and a page over the cap is one fixed refusal (`read_too_large`), never a
 * partial parse and never an out-of-memory. The owner's mounts and a bot's door use the same helper:
 * the cap is not a bot rule, it is a rule about reading somebody else's JSON.
 *
 * BoxFilesError is imported lazily inside the helper's callers (`./mcp.js`, `./approve.js`, `./tasks.js`
 * all already import it), so this module stays free of the client's own imports.
 */
import { BoxFilesError } from "./client.js";

/**
 * The cap on ONE Box JSON page (4 MiB). A page of file/folder metadata is a few KiB; a page that
 * needs more than this is not something Crow should be holding in memory to answer a tool call.
 */
export const BOX_JSON_MAX_BYTES = 4 * 1024 * 1024;

/** One chunk of a body, as bytes (a fake Response in a test may hand back whatever it likes). */
const asBuffer = (value) => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.from(String(value ?? ""), "utf8");
};

/**
 * Read `response` as JSON, under a byte cap enforced WHILE the body streams.
 *
 * @param {Response|object} response
 * @param {{maxBytes?: number}} [opts]
 * @returns {Promise<any>} the parsed body
 * @throws {BoxFilesError} `read_too_large` past the cap, `request_failed` for a body that is not JSON
 */
export async function readJsonCapped(response, { maxBytes = BOX_JSON_MAX_BYTES } = {}) {
  const cap = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : BOX_JSON_MAX_BYTES;
  const body = response ? response.body : null;
  let text;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- one stream, one chunk at a time (by design)
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = asBuffer(value);
        total += chunk.byteLength;
        if (total > cap) {
          try { await reader.cancel(); } catch { /* already gone */ }
          throw new BoxFilesError("read_too_large");
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* already released */ }
    }
    text = Buffer.concat(chunks, total).toString("utf8");
  } else if (typeof response?.text === "function") {
    text = await response.text();
    if (asBuffer(text).byteLength > cap) throw new BoxFilesError("read_too_large");
  } else if (typeof response?.arrayBuffer === "function") {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > cap) throw new BoxFilesError("read_too_large");
    text = buffer.toString("utf8");
  } else {
    throw new BoxFilesError("request_failed");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BoxFilesError("request_failed");
  }
}