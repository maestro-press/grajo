/** Order-preserving OOXML package. Untouched entries are written back byte-identical (uncompressed content).
 * The container Crow writes is always the STANDARD one (ooxml/repack.js): a part copied unchanged from an
 * ONLYOFFICE-saved file comes back in a zip desktop Word opens, so every Crow write also fixes such a file.
 * A save is also where the comment threading ids are repaired (ooxml/comment-ids.js): a package with comments
 * that no longer verify is fixed on the way out, so every Crow write produces one desktop Word opens.
 *
 * Every package is READ through `unzipGuarded` below, the one guarded reader — `OoxmlPackage.open`, and through it the
 * repack rail (ooxml/repack.js), the comment-id repair and every docx/xlsx/pptx tool. A zip is attacker-controlled
 * input (anyone with Nextcloud access, a bot included, can drop one in Crow's drive), and it can be opened in the
 * GATEWAY process, so what a package DECLARES is judged first — the central directory's sizes, the local header each
 * entry claims to start at, the data ranges those entries occupy (they may never overlap) and its part names — and
 * then every part is inflated ONCE by Node's native raw inflater under `maxOutputLength`, the size its directory entry
 * declared, and is checked against that size and the directory's CRC-32. So the work and the memory a hostile zip can
 * buy are bounded by the sizes it DECLARES (which `maxTotal`/`maxEntry` cap), never by what its streams hold: a part
 * that claims 1000 bytes and holds 150 MB is refused at 1001, never accepted cut short at 1000.
 *
 * THE BOUND, STATED — in output AND in CPU. Reading the directory and judging it is free (nothing is inflated), and
 * each entry is then inflated once, natively, with its own declared size as the output limit, which refuses it one
 * byte past that size. So the WORST CASE PER OPEN is inflating up to `ZIP_LIMITS.maxTotal` (200 * 1024 * 1024 = 200
 * MB) from an HONESTLY-DECLARED file that can be as small as ~200 KB: 200 entries of 1 MB of zeros each (under
 * `maxRatioFloor`, so the ratio signature never looks at them) declare 200 MB, deflate over 1000x and pass every cap.
 * The CPU bound is the same one: native inflate is LINEAR in compressed size + declared size (one pass, one fixed
 * window), so the work is bounded by the bytes a package may carry — never by a per-push re-copy of the window a
 * streaming loop pays when a stream spends its compressed-size allowance on empty blocks after its output is already
 * complete (which is a legal stream, so every size check passes). That inflate is real work the opener pays; what it
 * can never buy is MORE than the sizes it declared. `INFLATE_STATS` below is how the tests pin that without a clock. */
import { inflateRawSync } from "node:zlib";
import { strFromU8, strToU8 } from "fflate";
import { WsError } from "../result.js";
import { MAX_EDIT_BYTES } from "../write-protocol.js";
import { parseXml, serializeXml } from "./xml.js";
import { standardZip } from "./repack.js";
import { repairCommentIds } from "./comment-ids.js";
import { readCentralDirectory } from "./central-directory.js";

const MB = 1024 * 1024;
/** A byte count as a log line and an error message say it. */
const human = (n) => (n >= MB && n % MB === 0 ? `${n / MB} MB` : `${n} bytes`);
/**
 * The most output a legal deflate stream can produce per byte of input (RFC 1951: the widest 2-bit length/distance
 * code buys 258 bytes), and the period of the block overhead a legal stream pays (at most 5 bytes per 16383 bytes).
 * Together they say how many compressed bytes a part of a given declared size may occupy (`entryProblem`). This
 * constant is also the slack the counted output of one entry may exceed its declaration by: it was the whole overshoot
 * a push of compressed data could buy the STREAMING reader this module used to run, and the tests still hold a
 * bounded read to it — the native inflater below refuses one byte past the declared size instead.
 */
export const DEFLATE_MAX_EXPANSION = 1032;
const DEFLATE_PERIOD = 16383;

/**
 * TEST HOOK — what the bounded inflater actually DID, so a test can assert the work instead of the wall clock. Never
 * read by any code below; counts are cumulative since `resetInflateStats()` (a test resets, acts, then asserts).
 *  - `entries`: how many parts were handed to the bounded inflater (a stored part is copied, never inflated);
 *  - `calls`: how many NATIVE inflates were run — one per entry, so a stream padded past its output with empty blocks
 *    shows `1` here, where a per-push loop would have shown one push per byte still to hand over;
 *  - `bytes`: how much output it produced in total (so a refusal that never inflated a byte shows `0`, and a refusal by
 *    the inflater's own output limit counts nothing: the native call produces no partial result);
 *  - `aborts`, `lastAbort`: the output-limit refusal — the part, the size it declared (`cap`) and `at`, the first byte
 *    past that declaration (the native inflater refuses without reporting how far past the limit it got).
 */
export const INFLATE_STATS = { entries: 0, calls: 0, bytes: 0, aborts: 0, lastAbort: null };
export function resetInflateStats() { INFLATE_STATS.entries = 0; INFLATE_STATS.calls = 0; INFLATE_STATS.bytes = 0; INFLATE_STATS.aborts = 0; INFLATE_STATS.lastAbort = null; }

/** CRC32 (the zip checksum) of a part's uncompressed bytes. */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
export const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/**
 * The caps every package is read under — the SAME object for `OoxmlPackage.open` and for the repack rail
 * (ooxml/repack.js: `repackRefusal`, `repack`).
 *  - `maxEntries`, `maxTotal`, `maxEntry`, `maxXml`, `maxBytes` are ABSOLUTE: they are what actually bounds a
 *    document (a real .docx/.xlsx/.pptx is orders of magnitude under every one of them), so the ratio heuristic below
 *    never has to be the thing that refuses a legitimate file;
 *  - `maxRatio` is a bomb SIGNATURE kept as a second line of defence, not a size cap: it only applies above
 *    `maxRatioFloor` uncompressed bytes, because a real document's own parts legitimately compress more than 200x (a
 *    blank 2 MB BMP or an Office EMF image compresses over 1000x) and a per-entry ratio check with a low floor
 *    refuses valid .docx files. It is NOT what bounds memory or CPU any more — `unzipGuarded`'s bounded inflater is
 *    (a part can never be inflated past the size its directory entry declares), so the floor sits above the size of
 *    the large, very compressible images real documents carry, and what it still catches is an absurdly small upload
 *    claiming a multi-megabyte part (`maxEntry` alone would let a 100 KB upload put 100 MB in this process's heap);
 *  - `maxBytes` is the raw input size, the same cap the rest of the bundle downloads under (`MAX_EDIT_BYTES`).
 */
export const ZIP_LIMITS = Object.freeze({
  maxEntries: 5000, maxTotal: 200 * 1024 * 1024, maxEntry: 100 * 1024 * 1024,
  maxRatio: 200, maxRatioFloor: 4 * 1024 * 1024, maxXml: 30 * 1024 * 1024,
  maxBytes: MAX_EDIT_BYTES,
});

/** A part name as a log line may show it: control characters escaped (a name comes from the upload). */
const safeName = (name) => String(name).slice(0, 200).replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
/** The same name quoted, for the messages that carry it as a value. */
const showName = (name) => JSON.stringify(safeName(name));

/**
 * Why a part name may not be held by a package, or null. Refused everywhere:
 *  - `"__proto__"`, which replaces the prototype of the plain object fflate collects entries in (every other entry
 *    would vanish from the map) — so the package is refused, never half-read;
 *  - a name that is not a path INSIDE the package: empty, absolute, a drive letter, a backslash, or a `..` segment.
 * `"constructor"` and `"prototype"` are ordinary own properties of a null-prototype part map (a pinned behaviour of
 * `OoxmlPackage.open`: they are just part names), so they are refused only where the container is WRITTEN back
 * (`strict`, used by the repack rail), where a part nobody could have meant has no business being re-emitted.
 */
function nameProblem(name, strict) {
  const n = String(name);
  if (n === "__proto__") return 'the file has a part named "__proto__", which is not allowed';
  if (strict && (n === "constructor" || n === "prototype")) return `the file has a part named ${showName(n)}, which is not a part name Crow writes back`;
  if (!n || n.startsWith("/") || n.includes("\\") || /^[A-Za-z]:/.test(n) || n.split("/").includes("..")) {
    return `the file has a part named ${showName(n)}, which is not a path inside the package`;
  }
  return null;
}

/**
 * Judge ONE entry's DECLARED sizes against the caps: per-entry size, the per-XML-part cap, the compression ratio
 * (above its floor), the name, and whether the compressed size that entry declares is one deflate/stored data could
 * actually have produced for its declared size. `size` is the uncompressed size, `compressed` the stored bytes.
 *
 * The compressed-size rules are what stops a directory from LYING cheaply: a part cannot inflate past its declared
 * size (the reader's streaming inflater aborts there), and a part cannot carry more deflated bytes than that declared
 * size could need — so a 1 KB declaration can never buy 150 MB of inflate work.
 */
function entryProblem({ name, size, compressed, method }, limits, strict) {
  const bad = nameProblem(name, strict);
  if (bad) return new WsError("malformed_document", bad);
  if (size > limits.maxEntry) return new WsError("too_large", `part ${safeName(name)} is larger than ${human(limits.maxEntry)}`);
  // XML parts are capped from the declared size, before anything is inflated (spec §7.2)
  if (/\.(xml|rels)$/i.test(name) && size > limits.maxXml) return new WsError("too_large", `part ${safeName(name)} is larger than ${human(limits.maxXml)}`);
  if (size > limits.maxRatioFloor && compressed > 0 && size / compressed > limits.maxRatio) {
    return new WsError("malformed_document", `"${safeName(name)}" is compressed suspiciously well (possible zip bomb)`);
  }
  if (method === 0) {
    if (compressed !== size) return new WsError("malformed_document", `part ${safeName(name)} is stored, so its compressed size must equal its declared size`);
  } else if (method !== 8) {
    return new WsError("malformed_document", `part ${safeName(name)} uses compression method ${method}, which this reader cannot inflate`);
  } else if (compressed > size + 5 * Math.ceil(size / DEFLATE_PERIOD) + 64) {
    // The widest stream a legal deflate encoder can emit for `size` bytes, with room for block overhead and slack.
    return new WsError("malformed_document", `part ${safeName(name)} stores more compressed data than ${human(size)} of deflate output can produce`);
  }
  return null;
}

/**
 * The whole directory judged as one, with nothing inflated: the entry count, then every entry's declared sizes and
 * the compressed size it declares (an entry may not carry more deflated bytes than its declared size could need, and
 * a stored entry's compressed size IS its size), then the part names — two entries may not hold the same name, since
 * OPC part names are case-insensitive and a package with two `word/document.xml` parts has no single meaning.
 */
function judgeDirectory(dir, limits, strict, bytes) {
  if (dir.length > limits.maxEntries) throw new WsError("malformed_document", `too many parts (> ${limits.maxEntries})`);
  let total = 0;
  const seen = new Map(); // folded name → the name that first claimed it
  for (const e of dir) {
    total += e.size;
    // The wording names the shipped cap, not whatever a test injected (tests assert on the message).
    if (total > limits.maxTotal) throw new WsError("malformed_document", `the file unpacks to more than ${human(ZIP_LIMITS.maxTotal)}`);
    const bad = entryProblem({ name: e.name, size: e.size, compressed: e.compressedSize, method: e.method }, limits, strict);
    if (bad) throw bad;
    const folded = String(e.name).toLowerCase();
    if (seen.has(folded)) throw new WsError("malformed_document", `the file has two parts named ${showName(e.name)} (part names are case-insensitive)`);
    seen.set(folded, e.name);
  }
  if (bytes) judgeLayout(dir, bytes);
}

const LOCAL_SIG = 0x04034b50;
const DESCRIPTOR_SIG = 0x08074b50;
const malformed = (msg) => new WsError("malformed_document", msg);
const asBuffer = (bytes) => (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));

/**
 * Where an entry's data sits, read from its LOCAL header and bounds-checked against the file — nothing about whether
 * the header and the directory AGREE (`localSpan` checks that, and for two entries over one range the overlap is the
 * more fundamental complaint: nobody can say which part those bytes belong to).
 */
function localBounds(buf, e) {
  const at = e.offset;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL_SIG) throw malformed(`part ${safeName(e.name)} has no local header where the directory says it starts`);
  const flags = buf.readUInt16LE(at + 6);
  const nameLen = buf.readUInt16LE(at + 26), extraLen = buf.readUInt16LE(at + 28);
  const nameEnd = at + 30 + nameLen;
  if (nameEnd > buf.length) throw malformed(`part ${safeName(e.name)} has a local header that runs past the end of the file`);
  const dataStart = nameEnd + extraLen;
  const dataEnd = dataStart + e.compressedSize;
  if (dataStart > buf.length || dataEnd > buf.length) throw malformed(`part ${safeName(e.name)} runs past the end of the file`);
  return { at, flags, nameEnd, dataStart, dataEnd };
}

/**
 * Where ONE entry's data sits, having checked its LOCAL header against its central-directory record: same name, same
 * method, and the same CRC and sizes — or, when the entry uses a data descriptor (general-purpose bit 3), the same
 * values in the descriptor trailing the data. A local header a reader and the directory disagree about means nobody
 * knows which bytes are that part, so it is refused rather than guessed.
 */
function localSpan(buf, e) {
  const span = localBounds(buf, e);
  const { at, flags, nameEnd, dataStart, dataEnd } = span;
  // The flags decide how a name is decoded (EFS bit), exactly as readCentralDirectory decodes the directory's copy.
  const localName = buf.toString(flags & 0x0800 ? "utf8" : "latin1", at + 30, nameEnd);
  if (localName !== e.name) throw malformed(`the local header a directory entry for ${safeName(e.name)} points at names a different part`);
  if (buf.readUInt16LE(at + 8) !== e.method) throw malformed(`part ${safeName(e.name)} is compressed a different way in its local header than in the directory`);
  const described = (flags & 0x0008) !== 0;
  if (described !== ((e.flags & 0x0008) !== 0)) throw malformed(`part ${safeName(e.name)} disagrees with the directory about whether it uses a data descriptor`);
  if (!described) {
    if (buf.readUInt32LE(at + 14) !== e.crc || buf.readUInt32LE(at + 18) !== e.compressedSize || buf.readUInt32LE(at + 22) !== e.size) {
      throw malformed(`part ${safeName(e.name)} has a local header the directory does not agree with`);
    }
  } else {
    // With a data descriptor the header's own size fields are meaningless: the values after the data are the record.
    let d = dataEnd;
    if (d + 4 <= buf.length && buf.readUInt32LE(d) === DESCRIPTOR_SIG) d += 4;
    if (d + 12 > buf.length) throw malformed(`part ${safeName(e.name)} has no data descriptor where its local header points`);
    if (buf.readUInt32LE(d) !== e.crc || buf.readUInt32LE(d + 4) !== e.compressedSize || buf.readUInt32LE(d + 8) !== e.size) {
      throw malformed(`part ${safeName(e.name)} has a data descriptor the directory does not agree with`);
    }
  }
  return span;
}

/**
 * Every entry's DATA RANGE, judged as a set: each inside the file, and none overlapping another. A zip whose entries
 * share one stream is a CPU bomb that no size cap can see (twenty entries pointing at the same 40 MB of deflate data
 * are twenty inflations of it), so overlap is refused outright — naming both parts, because a reader cannot tell
 * which of them the bytes were meant for.
 */
function judgeLayout(dir, bytes) {
  const buf = asBuffer(bytes);
  const ranges = [];
  for (const e of dir) {
    const span = localBounds(buf, e);
    if (e.compressedSize > 0) ranges.push({ ...span, name: e.name }); // an empty part holds no bytes to share
  }
  ranges.sort((a, b) => a.dataStart - b.dataStart || a.dataEnd - b.dataEnd);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].dataStart < ranges[i - 1].dataEnd) throw malformed(`parts ${showName(ranges[i - 1].name)} and ${showName(ranges[i].name)} share the same bytes`);
  }
  // Every range was checked inside the file and the ranges are now known to be disjoint, so the compressed sizes
  // cannot sum past the file's length: this can only fire if one of the two rules above is ever loosened.
  let compressedTotal = 0;
  for (const e of dir) compressedTotal += e.compressedSize;
  if (compressedTotal > buf.length) throw malformed("the directory claims more compressed data than the file holds");
  // Last, what each entry's own header says must be what the directory says (`localSpan`).
  for (const e of dir) localSpan(buf, e);
}

/**
 * The DECLARED-size guard: the raw input size, every central-directory size and part name, and the layout of every
 * local record, judged with nothing inflated. Returns the directory it judged (null when the bytes are not a zip it
 * can judge), throws a WsError when the package breaks a cap. This is the function a caller that must not spend
 * memory on a bomb calls first (`repackRefusal`, `needsRepack`).
 */
export function assertPackageLimits(bytes, limits = ZIP_LIMITS, { strictNames = false } = {}) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.length > limits.maxBytes) throw new WsError("too_large", `the file is larger than ${human(limits.maxBytes)}`);
  const dir = readCentralDirectory(u8);
  if (!dir) return null;
  judgeDirectory(dir, limits, strictNames, u8);
  return dir;
}

/**
 * Inflate ONE part, ONCE, with Node's native raw inflater under `maxOutputLength` — the uncompressed size its
 * directory entry declares. Native inflate is linear in compressed size + declared size (one pass over the input, one
 * fixed window), so the work and the memory a hostile stream can buy are bounded by what it DECLARES: a part that
 * declares 1 KB and holds 150 MB stops at 1 KB, and a part that spends its compressed-size allowance on empty blocks
 * after its output is complete is walked once — never re-copied window-per-byte, which is what the streaming push loop
 * this replaces did (a one-byte push once the output was within a push of the declaration, each one re-copying fflate's
 * 32 KB window: quadratic work near the cap, on the gateway's event loop).
 * A stream that would produce more than `cap` bytes is refused by the inflater itself (`ERR_BUFFER_TOO_LARGE`), and
 * `readEntry` still requires the output to be EXACTLY the declared size and to match the declared CRC-32.
 */
function inflateBounded(src, cap, name) {
  INFLATE_STATS.entries += 1;
  INFLATE_STATS.calls += 1;
  let out;
  try {
    out = inflateRawSync(src, { maxOutputLength: Math.max(1, cap) }); // a zero-size part may still inflate to nothing
  } catch (e) {
    if (e && e.code === "ERR_BUFFER_TOO_LARGE") {
      INFLATE_STATS.aborts += 1;
      INFLATE_STATS.lastAbort = { name, cap, at: cap + 1 }; // the first byte past the declaration, refused by the limit
      throw malformed(`part ${safeName(name)} unpacks to more than the ${human(cap)} its directory entry declares`);
    }
    throw malformed(`part ${safeName(name)} does not decompress`);
  }
  INFLATE_STATS.bytes += out.length;
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** One part's bytes, inflated once under its declared size and checked against the size and CRC-32 the directory states. */
function readEntry(buf, e) {
  const span = localSpan(buf, e);
  const data = buf.subarray(span.dataStart, span.dataEnd);
  const part = e.method === 0 ? new Uint8Array(data) : inflateBounded(data, e.size, e.name);
  // A part that is not exactly what its record says is refused, never held cut short: the CRC would only tell us the
  // first `size` bytes were right, and every writer of this package (repack, docx/xlsx/pptx saves) copies parts on.
  if (part.length !== e.size) throw malformed(`part ${safeName(e.name)} unpacks to ${part.length} bytes, not the ${e.size} its directory entry declares`);
  if (crc32(part) !== e.crc) throw malformed(`part ${safeName(e.name)} does not match its checksum`);
  return part;
}

/**
 * Read a zip under `limits` — the ONE guarded reader. The directory and the layout it declares are judged FIRST, so
 * a bomb is refused before a byte is inflated; each entry is then inflated once, natively, under its declared size,
 * and every part must come out exactly the size the directory declares, with the CRC-32 it declares.
 * Returns `{ files, order }`: the parts, and their names in directory order.
 */
export function unzipGuarded(bytes, limits = ZIP_LIMITS, { strictNames = false } = {}) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dir = assertPackageLimits(u8, limits, { strictNames });
  if (!dir) throw malformed("not a valid office file (zip)");
  const buf = asBuffer(u8);
  const files = Object.create(null); // prototype-safe: "constructor" is just a part name, "__proto__" is refused
  const order = [];
  let total = 0;
  for (const e of dir) {
    total += e.size;
    if (total > limits.maxTotal) throw new WsError("malformed_document", `the file unpacks to more than ${human(ZIP_LIMITS.maxTotal)}`);
    files[e.name] = readEntry(buf, e);
    order.push(e.name);
  }
  return { files, order };
}

export class OoxmlPackage {
  constructor(files, order, limits) { this.files = Object.assign(Object.create(null), files); /* prototype-safe: "constructor" is just a part name */ this.order = order; this.limits = limits; this.docs = new Map(); this.dirty = new Set(); this.removed = new Set(); }
  static open(bytes, limits = ZIP_LIMITS) {
    let read;
    try { read = unzipGuarded(bytes, limits); }
    catch (e) { if (e instanceof WsError) throw e; throw new WsError("malformed_document", "not a valid office file (zip)"); }
    if (!Object.hasOwn(read.files, "[Content_Types].xml")) throw new WsError("malformed_document", "not an office file ([Content_Types].xml missing)");
    return new OoxmlPackage(read.files, read.order, limits);
  }
  has(n) { return !this.removed.has(n) && (Object.hasOwn(this.files, n) || this.docs.has(n)); }
  names() { return [...this.order, ...[...this.docs.keys()].filter((n) => !this.order.includes(n))].filter((n) => this.has(n)); }
  bytes(n) { if (this.dirty.has(n)) return strToU8(serializeXml(this.docs.get(n))); return Object.hasOwn(this.files, n) ? this.files[n] : undefined; }
  text(n) { const b = Object.hasOwn(this.files, n) ? this.files[n] : undefined; if (!b) throw new WsError("malformed_document", `missing part ${n}`); if (b.length > this.limits.maxXml) throw new WsError("too_large", `part ${n} is larger than 30 MB`); return strFromU8(b); }
  xml(n) { if (!this.docs.has(n)) this.docs.set(n, parseXml(this.text(n), n)); return this.docs.get(n); }
  markDirty(n) { this.dirty.add(n); this.removed.delete(n); }
  setXml(n, doc) { this.docs.set(n, doc); this.markDirty(n); }
  setBytes(n, u8) { this.files[n] = u8; this.docs.delete(n); this.dirty.delete(n); this.removed.delete(n); if (!this.order.includes(n)) this.order.push(n); }
  remove(n) { this.removed.add(n); this.dirty.delete(n); }
  changed() { return new Set([...this.dirty, ...this.removed]); }
  save() {
    // A package whose comment threading parts do not verify (ONLYOFFICE writes every paraId as 00000001, replies
    // parented to themselves) is repaired here, before anything is written; when it cannot be repaired the parts
    // are left exactly as they were and one log line says why.
    repairCommentIds(this);
    // [Content_Types].xml goes first (OPC convention; some writers, e.g. openpyxl, put it last); every other part keeps
    // its order. The container is Crow's standard one — never the input's, so a save repairs an ONLYOFFICE-saved file.
    const names = this.names();
    const ordered = names.includes("[Content_Types].xml") ? ["[Content_Types].xml", ...names.filter((x) => x !== "[Content_Types].xml")] : names;
    return standardZip(ordered.map((n) => [n, this.bytes(n)]));
  }
}
