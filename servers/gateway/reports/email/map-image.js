/**
 * The report email's map picture: which PNG of a version's manifest may be mailed, and its bytes.
 *
 * WHY A `cid:` PART AND NOT A `data:` IMAGE. Gmail strips or blocks a `data:` image in HTML mail, so the
 * drawing arrives as inline MIME parts (`multipart/related`) that the html refers to by `cid:` — one part
 * per picture, which the send door builds (the owner confirmed both halves in a real Gmail inbox). The
 * layout writes the `<img>` lines AFTER it sanitises the body, and the send door builds the parts from the
 * bytes this module approves.
 *
 * WHICH PICTURE, AND WHOSE BYTES. A layered map block writes two assets for its section
 * (`layered-map-<blockId>.svg` and `.png`); `assembleDocument` carries both into the version's source, so
 * the artifacts store writes both blobs and records them in the version's `files_json` manifest as
 * `{path, key, contentType, size}`, where `key` IS the content address: `sha256/<64 hex characters of the
 * blob's own sha256>`. This module takes the FIRST manifest entry whose path matches
 * `^layered-map-[A-Za-z0-9_-]+\.png$` (declared `image/png`), then holds its bytes to every rule:
 *
 *   1. at most 300 KB, and a PNG by its magic bytes;
 *   2. `sha256(bytes)` === the manifest entry's key — ON EVERY SEND, including the first one, where the
 *      manifest is the exact text the artifacts store returned from its own INSERT (never a re-read of
 *      the row, which a contained bot can rewrite);
 *   3. on a resend, the manifest is the one the run's mail seal verified (`mail-seal.js`
 *      `verifyRunMail`), and the bytes are read from the content-addressed store at that key.
 *
 * Any failure is no image at all: the mail still goes, with the layout's fixed line in its text half and
 * no picture. Nothing here throws and nothing here reads a file, a URL or a row.
 *
 * THE `cid` is derived from the bytes themselves: `map-<first 16 hex of the sha256>@crow.invalid`, the one
 * shape `INLINE_IMAGE_CID_RE` (mail/adapter/interface.js) accepts. `alt` is the map's own title, read
 * back out of the document's `![<title>](layered-map-<blockId>.png)` line; the layout writes it into the
 * `<img>` (escaped there) after sanitising the body, which is why the body's own image line never reaches
 * a mail as an image (it has no `data:` source, so the sanitiser drops the whole tag).
 *
 * SEVERAL PICTURES, ONE MAIL. A grouped layered map writes one drawing per group
 * (`layered-map-<blockId>--<value>.png`, the group `value` from `^[A-Za-z0-9_-]{1,32}$`), so a version's
 * manifest can name a whole page of small maps beside the one ungrouped drawing. `emailImagesOf` answers
 * them as an ARRAY, in manifest order, at most `MAX_EMAIL_IMAGES` of them and at most
 * `MAX_EMAIL_IMAGES_BYTES` together: every entry passes every rule above on its own, a picture that fails
 * one is SKIPPED (the others still go), two identical PNGs keep the first only (one content address, one
 * `cid`, one part), and the walk STOPS at the first picture that would take the total past its cap. Each
 * entry carries `{cid, png, alt, path, group}` so the layout can place it by its marker. `emailImageOf`
 * is the first picture of a mail that may carry one, and answers it exactly as it always has.
 *
 * THE CAPS ARE THE MAIL LAYER'S. `MAX_EMAIL_IMAGES` and `MAX_EMAIL_IMAGES_BYTES` are defined and exported
 * by `mail/adapter/interface.js` (the gate that enforces them on the parts), imported here and re-exported
 * under the same names, so this module and that gate can never drift apart.
 */
import { createHash } from "node:crypto";
import { MAX_EMAIL_IMAGES, MAX_EMAIL_IMAGES_BYTES } from "../../mail/adapter/interface.js";

/** The one asset path a mail's picture may come from: the layered map block's own PNG. */
export const MAP_IMAGE_PATH_RE = /^layered-map-[A-Za-z0-9_-]+\.png$/;

/** The most bytes the inline part may carry (the plan's own 300 KB, the block's rendering cap). */
export const MAP_IMAGE_MAX_BYTES = 300_000;

/**
 * The most pictures one report mail may carry (the map's own drawing plus every group drawing) and the most
 * bytes they may carry together, re-exported from `mail/adapter/interface.js`, where the caps live.
 */
export { MAX_EMAIL_IMAGES, MAX_EMAIL_IMAGES_BYTES };

/** The domain every report picture's Content-ID sits under: reserved, so it names no real host. */
export const MAP_IMAGE_CID_DOMAIN = "crow.invalid";

/**
 * A group drawing's own asset name: `layered-map-<blockId>--<value>.png`. The value after `--` is the group
 * (`blocks/present/layered-map.js` `GROUP_VALUE_RE`), and it is what a mail's `[[map:<value>]]` marker names.
 */
const GROUP_PATH_RE = /^layered-map-[A-Za-z0-9_-]+--([A-Za-z0-9_-]{1,32})\.png$/;

/** A manifest key: the blob store's content address, `sha256/<hex>`. */
const MANIFEST_KEY_RE = /^sha256\/([0-9a-f]{64})$/;

/** The eight bytes every PNG starts with. */
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A markdown image whose destination is exactly one path, with the alt text escapeMd wrote. */
const IMAGE_LINE = (path) => new RegExp(`!\\[([^\\]]*)\\]\\(<?${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>?\\)`);

/** `escapeMd`'s backslash escapes, the character references `breakUrlText` writes, and `escapeMd`'s three. */
const ALT_BACKSLASH = /\\([\\|`[\]*_])/g;

/**
 * The map's own title, read back out of the document's image line (`escapeRecipeText`'s escaping undone,
 * so a reader of the alt text sees the words the owner wrote). Empty when the document has no such line.
 */
function altIn(markdown, path) {
  const match = IMAGE_LINE(path).exec(typeof markdown === "string" ? markdown : "");
  if (!match) return "";
  return String(match[1])
    .replace(ALT_BACKSLASH, "$1")
    .replace(/&#58;/g, ":")
    .replace(/&#46;/g, ".")
    .replace(/&#64;/g, "@")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Is this buffer a PNG by its first eight bytes? */
function isPng(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length > PNG_MAGIC.length
    && bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

/**
 * The manifest entries a picture may come from, in manifest order: a `layered-map-*.png` path, declared
 * `image/png`, with a content address this module can verify against. Anything else in the manifest (the
 * SVG, a chart's own file, an entry a bot wrote in another shape) is not a candidate.
 *
 * @param {*} filesJson the version's `files_json` text as the artifacts store returned or the seal verified
 * @returns {{path: string, key: string, contentType: string, size: number}[]}
 */
export function mapImageEntries(filesJson) {
  if (typeof filesJson !== "string" || !filesJson) return [];
  let parsed;
  try {
    parsed = JSON.parse(filesJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const raw of parsed) {
    if (raw == null || typeof raw !== "object") continue;
    if (typeof raw.path !== "string" || !MAP_IMAGE_PATH_RE.test(raw.path)) continue;
    if (raw.contentType !== "image/png") continue;
    if (typeof raw.key !== "string" || !MANIFEST_KEY_RE.test(raw.key)) continue;
    const size = Number(raw.size);
    out.push({
      path: raw.path,
      key: raw.key,
      contentType: "image/png",
      size: Number.isFinite(size) ? size : NaN,
    });
  }
  return out;
}

/** The Content-ID of a picture, from its own sha256: the one shape the adapter's gate accepts. */
export function mapImageCid(sha256Hex) {
  return `map-${String(sha256Hex).slice(0, 16)}@${MAP_IMAGE_CID_DOMAIN}`;
}

/**
 * The group a picture's manifest path names, or `null` when it names none (the ungrouped map's own
 * drawing, `layered-map-<blockId>.png`). A group `value` is the text after `--` and before `.png`.
 *
 * @param {*} path a manifest entry's path
 * @returns {string|null}
 */
export function mapImageGroup(path) {
  if (typeof path !== "string") return null;
  const match = GROUP_PATH_RE.exec(path);
  return match ? match[1] : null;
}

/**
 * The one picture a report mail may carry, verified against the version's own manifest.
 *
 * The bytes come from the document's own assets (the first send, where the run handed over what it
 * rendered) and are accepted only when they hash to the manifest entry's key: the manifest is the promise
 * about what this version published, so a picture that no longer matches it is no picture. Over 300 KB, a
 * buffer that is not a png, an entry with no asset, an unreadable manifest: all `null`.
 *
 * @param {{markdown?: string, assets?: {path?: string, contentType?: string, base64?: string}[]}|null} document
 * @param {*} filesJson the version's manifest text (first send: the store's own INSERT; resend: the seal's)
 * @returns {{cid: string, png: Buffer, alt: string} | null}
 */
export function emailImageOf(document, filesJson) {
  const entries = mapImageEntries(filesJson);
  if (!entries.length) return null;
  const assets = Array.isArray(document == null ? null : document.assets) ? document.assets : [];
  const markdown = document == null || typeof document.markdown !== "string" ? "" : document.markdown;
  for (const entry of entries) {
    const asset = assets.find((candidate) => candidate != null && candidate.path === entry.path
      && typeof candidate.base64 === "string");
    // The first candidate this document actually carries is the one that is judged: a missing asset is
    // not that candidate (the caller may be a resend, which reads the bytes from the store itself).
    if (!asset) continue;
    let png;
    try {
      png = Buffer.from(asset.base64, "base64");
    } catch {
      return null;
    }
    if (!isPng(png) || png.length > MAP_IMAGE_MAX_BYTES) return null;
    const digest = createHash("sha256").update(png).digest("hex");
    if (`sha256/${digest}` !== entry.key) return null;
    return { cid: mapImageCid(digest), png, alt: altIn(markdown, entry.path) };
  }
  return null;
}

/**
 * Every picture a report mail may carry, verified one by one against the version's own manifest.
 *
 * Same rules as `emailImageOf`, applied to each candidate: at most `MAP_IMAGE_MAX_BYTES`, PNG by its magic
 * bytes, `sha256(bytes)` equal to the manifest entry's OWN key, a `cid` from the bytes, and — together —
 * at most `MAX_EMAIL_IMAGES_BYTES`. A picture that fails ANY of them is left out and the walk goes on: one
 * refused drawing is no reason to drop the rest. Two identical PNGs share a content address, so only the
 * first of them is kept (one `cid`, one part). The walk STOPS — it does not skip and continue — at the
 * first picture that would take the total past `MAX_EMAIL_IMAGES_BYTES`, because the manifest's order is
 * the document's order and a mail is read in that order.
 *
 * Nothing here throws and nothing here reads a file, a URL or a row.
 *
 * @param {{markdown?: string, assets?: {path?: string, contentType?: string, base64?: string}[]}|null} document
 * @param {*} filesJson the version's manifest text (first send: the store's own INSERT; resend: the seal's)
 * @returns {{cid: string, png: Buffer, alt: string, path: string, group: string|null}[]}
 */
export function emailImagesOf(document, filesJson) {
  const entries = mapImageEntries(filesJson);
  if (!entries.length) return [];
  const assets = Array.isArray(document == null ? null : document.assets) ? document.assets : [];
  const markdown = document == null || typeof document.markdown !== "string" ? "" : document.markdown;
  const out = [];
  const seen = new Set();
  let total = 0;
  for (const entry of entries) {
    if (out.length >= MAX_EMAIL_IMAGES) break;
    const asset = assets.find((candidate) => candidate != null && candidate.path === entry.path
      && typeof candidate.base64 === "string");
    // A picture this document does not carry is not a failed picture: the next candidate is judged.
    if (!asset) continue;
    let png;
    try {
      png = Buffer.from(asset.base64, "base64");
    } catch {
      continue;
    }
    if (!isPng(png) || png.length > MAP_IMAGE_MAX_BYTES) continue;
    const digest = createHash("sha256").update(png).digest("hex");
    if (`sha256/${digest}` !== entry.key) continue;
    if (seen.has(digest)) continue;
    if (total + png.length > MAX_EMAIL_IMAGES_BYTES) break;
    seen.add(digest);
    total += png.length;
    out.push({
      cid: mapImageCid(digest),
      png,
      alt: altIn(markdown, entry.path),
      path: entry.path,
      group: mapImageGroup(entry.path),
    });
  }
  return out;
}

export default emailImageOf;