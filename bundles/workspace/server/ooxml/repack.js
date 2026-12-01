/**
 * OOXML containers as desktop Word accepts them.
 *
 * ONLYOFFICE 9.4 saves a .docx/.xlsx/.pptx straight into Nextcloud with a zip container desktop Word refuses
 * ("unreadable content", and Word's own recovery fails too), while the SAME parts re-zipped with standard settings
 * open fine. Its container differs from a normal one in two ways:
 *   (a) `[Content_Types].xml` and `_rels/.rels` are STORED (method 0) instead of deflated;
 *   (b) every central-directory entry says "version made by 0.0" (MS-DOS host, zip 2.0 version 0), carries the
 *       internal "text" attribute bit on some entries, and has no external attributes.
 * We do not know which of the two Word objects to, so this module normalizes BOTH. Every part is checksummed before
 * and after (zip CRC32 over its uncompressed bytes) and the re-read package is verified, so a repack can only change
 * the container — with ONE deliberate exception: the comment threading ids (ooxml/comment-ids.js). Desktop Word also
 * refuses a file whose word/commentsExtended.xml and word/commentsIds.xml are broken (ONLYOFFICE writes every paraId
 * as 00000001 and a reply's paraIdParent as 00000001 too, pointing at itself), so a repack repairs those ids in the
 * two comment parts, and `needsRepack` is true for a standard container that still carries them broken.
 *
 * `needsRepack` reads the central directory from the raw bytes — never a zip library's normalized view, which is
 * exactly what would hide these fields. `repack` and the package writer shared by docx/xlsx/pptx (`standardZip`)
 * emit one standard form: every part DEFLATE-compressed (already-compressed media may stay stored), made-by 20 on
 * host 3 (unix), no internal attributes, external attributes 0o100644 << 16, no data descriptors, no zip64, no extra
 * fields and no archive comment.
 */
import { unzipSync, zipSync } from "fflate";
import { WsError } from "../result.js";
import { OoxmlPackage, ZIP_LIMITS, assertPackageLimits, crc32, unzipGuarded } from "./zip.js";
import { readCentralDirectory } from "./central-directory.js";
import { commentIdsNeedRepair } from "./comment-ids.js";

// Re-read from here (it used to live in this module) so the container reader stays one implementation.
export { readCentralDirectory };

const DEFLATE_LEVEL = 6;
/** "version made by": 20 (zip 2.0) on host 3 (unix) — what Word's own packages, python-docx and Excel stamp. */
export const STANDARD_MADE_BY = 20 | (3 << 8);
/** External attributes of a regular file, mode 0644 (what Info-ZIP writes for a unix host). */
export const STANDARD_ATTRS = (0o100644 << 16) >>> 0;
/** Parts that are already compressed: they may stay STORED (a deflated PNG only wastes CPU). */
const STORED_MEDIA_RE = /\.(png|jpe?g|gif|webp|bmp|tiff?|mp4|m4v|m4a|mp3|aac|ogg|oga|wav|zip)$/i;
const XML_OR_RELS_RE = /\.(xml|rels)$/i;
/** The parts a Word package keeps its comment threads in (only these are read for the comment-id check). */
const WORD_COMMENT_PART_RE = /^word\/comments(?:Extended|Ids|Extensible)?\.xml$/i;

/** The compression level of a part in the standard container: 0 (stored) only for already-compressed media. */
const standardLevel = (name) => (STORED_MEDIA_RE.test(name) ? 0 : DEFLATE_LEVEL);

/**
 * Why this package may NEVER be repacked, or null when it may be judged. This is the whole guard for the repack rail
 * (queue/word-repack.js `repackOnClose`, which runs in the GATEWAY process): the raw input size plus the SAME checks
 * `OoxmlPackage.open` applies (`ZIP_LIMITS`: entry count, total, per-entry size, the compression-ratio signature
 * above its floor, the per-XML-part cap, the compressed size each entry declares, duplicate part names) and the LAYOUT
 * every entry declares (its local header, its data range inside the file and never shared with another entry) —
 * judged from the container's own records, WITHOUT inflating a byte — plus the part names Crow never writes back
 * (`"__proto__"`, `"constructor"`, `"prototype"`, path traversal). The returned WsError is what the caller logs; a
 * package it refuses is left exactly as the uploader saved it.
 */
export function repackRefusal(bytes) {
  try { assertPackageLimits(bytes, ZIP_LIMITS, { strictNames: true }); return null; }
  catch (e) { if (e instanceof WsError) return e; throw e; }
}

/**
 * Does this package need the standard container — or are its comment threading ids broken?
 * True when any entry is a STORED .xml/.rels part, when any central-directory entry was "made by" host 0 version 0
 * (MS-DOS, zip 0.0 — no real writer stamps that), or when the comment parts exist and do not verify (desktop Word
 * refuses those on their own, whatever the container says).
 * A file that is not a zip, or is zip64, answers false: nothing is known to be wrong with it.
 * A file over any cap (`repackRefusal`) answers false WITHOUT inflating anything — a zip bomb costs no memory here,
 * and a package Crow must not repack is never repacked.
 */
export function needsRepack(bytes) {
  if (repackRefusal(bytes)) return false;
  const dir = readCentralDirectory(bytes);
  if (!dir) return false;
  if (dir.some((e) => (e.method === 0 && XML_OR_RELS_RE.test(e.name)) || (e.host === 0 && e.version === 0))) return true;
  // Only a Word package can carry these, so an xlsx/pptx never pays for the inflate below.
  if (!dir.some((e) => WORD_COMMENT_PART_RE.test(e.name))) return false;
  return commentIdsNeedRepair(bytes);
}

/**
 * The standard container for `parts` ([[name, bytes], …], emitted in the given order) — the one writer every
 * Crow package goes through. fflate can set the fields we need: `os` is the "version made by" host byte (with the
 * protocol version fixed at 20), `attrs` the external attributes, and per-part `level` the compression (0 = stored);
 * it writes no data descriptors, no zip64, no extra fields and no comment.
 */
export function standardZip(parts, { levelOf = standardLevel } = {}) {
  const data = Object.create(null); // prototype-safe: a part may be named "constructor", never "__proto__"
  for (const [name, bytes] of parts) data[name] = [bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), { level: levelOf(name), os: 3, attrs: STANDARD_ATTRS }];
  return zipSync(data);
}

const malformed = (msg) => new WsError("malformed_document", msg);

/**
 * Re-write the package as the standard container (part bytes and order otherwise unchanged), and repair the comment
 * threading ids desktop Word refuses (ooxml/comment-ids.js). Refuses — rather than write — anything it cannot prove
 * is a faithful copy: a package over any cap or carrying a part name Crow never writes back (`repackRefusal`, judged
 * from the central directory before anything is inflated), every part's uncompressed bytes must match the CRC the
 * container declares, and the result must read back identical, entry for entry, with the standard attributes.
 */
export function repack(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // The guard throws (too_large / malformed_document) before a byte is inflated: an over-cap upload is never repacked.
  const dir = assertPackageLimits(u8, ZIP_LIMITS, { strictNames: true });
  if (!dir) throw malformed("not a valid office file (zip)");
  let files, order;
  try { ({ files, order } = unzipGuarded(u8, ZIP_LIMITS, { strictNames: true })); }
  catch (e) { if (e instanceof WsError) throw e; throw malformed("not a valid office file (zip)"); }
  const declared = new Map(dir.map((e) => [e.name, e]));
  for (const name of order) {
    const e = declared.get(name);
    if (!e || !files[name]) throw malformed(`part ${name} is not in the zip directory`);
    if (crc32(files[name]) !== e.crc) throw malformed(`part ${name} does not match its checksum`);
  }
  // The package writer puts [Content_Types].xml first (OPC convention), keeps every other part's order, repairs the
  // comment ids when they do not verify, and emits Crow's standard container.
  const pkg = new OoxmlPackage(files, order, ZIP_LIMITS);
  const out = pkg.save();
  verifyStandard(out, pkg.names().map((n) => [n, pkg.bytes(n)]));
  return out;
}

/** Post-condition of every write we make: same parts, bit for bit, in a standard container. Throws otherwise. */
function verifyStandard(out, parts) {
  const dir = readCentralDirectory(out);
  if (!dir) throw malformed("the repacked package has no readable directory");
  for (const e of dir) {
    if (e.madeBy !== STANDARD_MADE_BY) throw malformed(`the repacked part ${e.name} was not stamped 20/3`);
    if (e.internalAttrs !== 0 || e.externalAttrs !== STANDARD_ATTRS) throw malformed(`the repacked part ${e.name} has non-standard attributes`);
    if (e.method === 0 && XML_OR_RELS_RE.test(e.name)) throw malformed(`the repacked part ${e.name} is still stored`);
  }
  let back;
  try { back = unzipSync(out); } catch { throw malformed("the repacked package does not read back"); }
  if (Object.keys(back).length !== parts.length) throw malformed("the repacked package lost or gained a part");
  for (const [name, before] of parts) {
    const after = back[name];
    if (!after || crc32(after) !== crc32(before) || after.length !== before.length) throw malformed(`part ${name} changed while repacking`);
  }
  return out;
}