/**
 * The guarded reader a hostile zip cannot lie to (`bundles/workspace/server/ooxml/zip.js`: `unzipGuarded` /
 * `judgeDirectory`, over `ooxml/central-directory.js`).
 *
 * Every package Crow opens or repacks comes from a drive anyone with Nextcloud access can write to (a bot included),
 * and it is opened in the GATEWAY process. The reader used to trust what the directory DECLARED for the entries it
 * inflated (fflate's `unzipSync`, whose `out` buffer of the declared size silently CUTS a part that inflates past it),
 * skipped every check a directory cannot fake cheaply, and inflated whatever a directory pointed it at. These tests
 * build the bytes by hand — a directory that lies, two entries over one stream, a header the directory disagrees with,
 * a CRC nobody can match, two parts with one name — so each refusal is pinned to the rule that makes it, and the
 * positive controls (a real package with a very compressible image, a data descriptor) pin that the gate did not
 * simply get stricter.
 *
 * A refusal is pinned to WORK, never to a clock: `INFLATE_STATS` is the bounded inflater's own count of what it
 * produced, so a test says "this open produced at most its declared sizes (+ one push), it never inflated the 4 MB the
 * stream holds" — a millisecond threshold would flake on a loaded CI box and say nothing about the bytes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync, constants } from "node:zlib";
import { deflateSync, strToU8, unzipSync, zipSync } from "fflate";
import { OoxmlPackage, ZIP_LIMITS, INFLATE_STATS, resetInflateStats, DEFLATE_MAX_EXPANSION } from "../bundles/workspace/server/ooxml/zip.js";
import { needsRepack, readCentralDirectory, repack } from "../bundles/workspace/server/ooxml/repack.js";

const FIX = join(import.meta.dirname, "fixtures", "workspace");
const WORD = join(import.meta.dirname, "fixtures", "workspace-word");
const MB = 1024 * 1024;

// ---- the byte-level zip writer these tests need ---------------------------------------------------------
//
// fflate's zipSync writes an honest container and nothing else, so every hostile record here is written field by
// field: the local header, its data, an optional data descriptor, the central directory and the end record.

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** An honest record: `bytes` are the part's real content, `data` the bytes its range holds (deflated unless stored). */
function entry(name, bytes, { method = 8, level = 9 } = {}) {
  const data = method === 8 ? Buffer.from(deflateSync(bytes, { level })) : Buffer.from(bytes);
  return { name, method, data, size: bytes.length, crc: crc32(bytes) };
}

const types = () => entry("[Content_Types].xml", strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'));

/**
 * Build the zip those records describe. Every field a directory can lie about is overridable per record:
 *  - `size`, `crc` and `compressed` are what the CENTRAL record says (and, unless overridden below, what the LOCAL
 *    header says too); `compressed` defaults to the bytes actually written (`data.length`, or `reuse.length`);
 *  - `localSize`, `localCompressed`, `localCrc` override the LOCAL header alone (a header the directory disagrees with);
 *  - `flags` sets general-purpose bits; bit 3 (0x0008) writes a data descriptor after the data, whose values
 *    `descriptorCrc`/`descriptorCompressed`/`descriptorSize` can override;
 *  - `reuse: { at, length }` adds a record that writes nothing and points at bytes an earlier record already wrote
 *    (one stream, many directory entries).
 */
function buildZip(records) {
  const out = [];
  let at = 0;
  const put = (b) => { out.push(b); at += b.length; };
  const done = [];
  for (const r of records) {
    const nameBytes = Buffer.from(r.name, "latin1");
    const flags = r.flags ?? 0;
    if (r.reuse) { done.push({ ...r, nameBytes, flags, headerAt: r.reuse.at, compressed: r.compressed ?? r.reuse.length }); continue; }
    const headerAt = at;
    const compressed = r.compressed ?? r.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(r.method, 8);
    local.writeUInt32LE(r.localCrc ?? r.crc, 14);
    local.writeUInt32LE(r.localCompressed ?? compressed, 18);
    local.writeUInt32LE(r.localSize ?? r.size, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    put(local); put(nameBytes); put(r.data);
    if (flags & 0x0008) {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(0x08074b50, 0);
      d.writeUInt32LE(r.descriptorCrc ?? r.crc, 4);
      d.writeUInt32LE(r.descriptorCompressed ?? compressed, 8);
      d.writeUInt32LE(r.descriptorSize ?? r.size, 12);
      put(d);
    }
    done.push({ ...r, nameBytes, flags, headerAt, compressed });
  }
  const cdStart = at;
  for (const r of done) {
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20 | (3 << 8), 4); // made by unix / zip 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(r.flags, 8);
    central.writeUInt16LE(r.method, 10);
    central.writeUInt32LE(r.crc, 16);
    central.writeUInt32LE(r.compressed, 20);
    central.writeUInt32LE(r.size, 24);
    central.writeUInt16LE(r.nameBytes.length, 28);
    central.writeUInt32LE(r.headerAt, 42);
    put(central); put(r.nameBytes);
  }
  const cdSize = at - cdStart;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(done.length, 8);
  eocd.writeUInt16LE(done.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdStart, 16);
  put(eocd);
  return Buffer.concat(out);
}

/** The offset of a named entry's local header, from its central record. */
const offsetOf = (bytes, name) => readCentralDirectory(new Uint8Array(bytes)).find((e) => e.name === name).offset;

/** `megabytes` of zeros: what a zip bomb is actually made of (and what a blank image looks like, too). */
const zeros = (megabytes) => new Uint8Array(megabytes * MB);

/** Incompressible bytes (a deterministic LCG), for a part that legitimately holds more deflated bytes than a lie says. */
const noise = (n) => { const b = new Uint8Array(n); let s = 20260101; for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b[i] = (s >>> 16) & 0xff; } return b; };

const malformed = (e) => e.code === "malformed_document";

/**
 * How long a refusal takes, in milliseconds — a LOOSE sanity bound only (a hang must not pass as a pass). What each
 * test below actually asserts is the WORK: `INFLATE_STATS`, the bounded inflater's own count of the output it
 * produced, never a clock reading (CI runs under load and a millisecond threshold is a flake).
 */
function timeOf(fn) {
  const t0 = performance.now();
  try { fn(); } catch (e) { return { ms: performance.now() - t0, err: e }; }
  return { ms: performance.now() - t0, err: null };
}

/** What the directory HONESTLY declares: the sum of the uncompressed sizes the entries state (the read's whole budget). */
const declaredTotalOf = (bytes) => readCentralDirectory(new Uint8Array(bytes)).reduce((n, e) => n + e.size, 0);
/** The loose bound timeOf's `ms` is held to: a refusal that takes longer than this is a hang, not a slow CI box. */
const SLOW_MS = 10000;

test("Z1: a part that declares 1000 bytes while its stream inflates to 4 MB is refused at once", () => {
  // exactly the shape the review found: the 1000-byte declaration buys a 4 MB inflate, and the old reader then handed
  // back a part silently CUT to 1000 bytes — a document nobody wrote, accepted as if it were the file.
  const stream = entry("word/media/pad.bin", zeros(4));
  const liar = buildZip([types(), { ...stream, size: 1000 }]);
  const declared = declaredTotalOf(liar);
  resetInflateStats();
  const { ms, err } = timeOf(() => OoxmlPackage.open(liar));
  assert.ok(err, "the package is refused, never opened with a cut-short part");
  assert.ok(malformed(err), `malformed_document (got ${err.code}: ${err.message})`);
  assert.match(err.message, /stores more compressed data than|unpacks to more than/, err.message);
  // WORK, not wall clock: whatever rule refused it, at most the declared sizes were produced — plus, if the streaming
  // inflater is what stopped it, one push (1032 bytes) past that one entry's declaration. The stream holds 4 MB.
  assert.ok(INFLATE_STATS.bytes <= declared + DEFLATE_MAX_EXPANSION, `produced ${INFLATE_STATS.bytes} bytes, at most its ${declared} declared (+ one push)`);
  assert.ok(INFLATE_STATS.bytes < 4 * MB / 100, `${INFLATE_STATS.bytes} bytes inflated: nowhere near the 4 MB the stream holds`);
  assert.ok(ms < SLOW_MS, `a loose bound only (${Math.round(ms)} ms): the work assertions above are what matter`);
  // the repack rail (the close-time hook) refuses the same bytes, and judges them from the container alone
  resetInflateStats();
  assert.equal(needsRepack(liar), false, "nothing to repack: the package is over a rule");
  assert.equal(INFLATE_STATS.entries, 0, "needsRepack inflated nothing");
  assert.throws(() => repack(liar), malformed);
});

test("Z1: a part that inflates past its declared size is refused, never accepted cut short", () => {
  // The compressed size stays INSIDE what deflate could produce for the declared size (4 KB of deflate for a
  // 200 KB declaration), so only the bounded inflater can stop it: it must abort at 200 KB, not walk all 4 MB.
  const stream = entry("word/media/pad.bin", zeros(4));
  const liar = buildZip([types(), { ...stream, size: 200 * 1024 }]);
  const declared = declaredTotalOf(liar);
  resetInflateStats();
  const { ms, err } = timeOf(() => OoxmlPackage.open(liar));
  assert.ok(err, "the package is refused");
  assert.ok(malformed(err), `malformed_document (got ${err.code}: ${err.message})`);
  assert.match(err.message, /unpacks to more than the \d+ bytes its directory entry declares/, err.message);
  assert.match(err.message, /word\/media\/pad\.bin/, "the message names the part");
  // WORK, not wall clock: the abort itself is the measurement — it fired one push past the declared 200 KB, so the
  // whole open produced at most what the directory declared plus that push, never the 4 MB the stream holds.
  const abort = INFLATE_STATS.lastAbort;
  assert.ok(abort, "the streaming inflater is what stopped it");
  assert.equal(abort.name, "word/media/pad.bin");
  assert.equal(abort.cap, 200 * 1024, "the abort is at the size that entry declared");
  assert.ok(abort.at <= abort.cap + DEFLATE_MAX_EXPANSION, `aborted at ${abort.at} bytes: at most one push past its declared ${abort.cap}`);
  assert.ok(INFLATE_STATS.bytes <= declared + DEFLATE_MAX_EXPANSION, `produced ${INFLATE_STATS.bytes} bytes, at most the ${declared} it declares (+ one push)`);
  assert.ok(INFLATE_STATS.bytes < 4 * MB / 4, `${INFLATE_STATS.bytes} bytes inflated, not 4 MB`);
  assert.ok(ms < SLOW_MS, `a loose bound only (${Math.round(ms)} ms)`);
});

// ---- Z8: entries over one stream -----------------------------------------------------------------------

test("Z8: 20 entries over one shared stream are refused at once (never 20 inflations of it)", () => {
  // One deflate stream, twenty directory entries pointing at the same local header, each declaring a size small
  // enough to pass every cap: the old reader inflated the WHOLE stream twenty times (the review measured 8 GB of
  // inflate and ~16 s at its scale; this build is 20 × 8 MB) and kept a 256 KB slice of each. A data range belongs to
  // exactly one part, so this cannot be read at all. (The shared local header declares the same 256 KB, so the header
  // check has nothing to say here: the LAYOUT refuses it.)
  const shared = entry("word/media/pad0.bin", zeros(8));
  const declared = { ...shared, size: 256 * 1024 };
  const base = buildZip([types(), declared]);
  const at = offsetOf(base, "word/media/pad0.bin");
  assert.equal(readCentralDirectory(new Uint8Array(base))[1].compressedSize, shared.data.length, "one stream, small enough to pass the caps");
  const records = [types(), declared];
  for (let i = 1; i < 20; i++) records.push({ ...declared, name: `word/media/pad${i}.bin`, reuse: { at, length: shared.data.length } });
  const bomb = buildZip(records);
  assert.ok(bomb.length < MB, `the bomb itself is tiny (${bomb.length} bytes)`);
  resetInflateStats();
  const { ms, err } = timeOf(() => OoxmlPackage.open(bomb));
  assert.ok(err, "the package is refused, never opened");
  assert.ok(malformed(err), `malformed_document (got ${err.code}: ${err.message})`);
  assert.match(err.message, /share the same bytes/, err.message);
  // WORK, not wall clock: the layout is refused from the directory alone — not ONE byte is inflated, let alone the
  // 20 inflations of one 8 MB stream the old reader paid.
  assert.equal(INFLATE_STATS.entries, 0, "no part was handed to the inflater");
  assert.equal(INFLATE_STATS.bytes, 0, "nothing was inflated");
  assert.ok(ms < SLOW_MS, `a loose bound only (${Math.round(ms)} ms)`);
  assert.equal(needsRepack(bomb), false);
  assert.throws(() => repack(bomb), malformed);
});

test("Z8: one part whose declared range swallows the next part's data is refused as overlapping", () => {
  // The overlap rule on its own: two honest local headers and two honest streams, but the first entry's compressed
  // size reaches past its own stream into the second entry's header and data. (A reader that trusts it reads the same
  // bytes twice — and, with a big stream, twenty times.)
  const first = entry("word/media/a.bin", new Uint8Array(256 * 1024)); // ~256 bytes deflated
  const second = entry("word/media/b.bin", strToU8("b"));
  const honest = buildZip([types(), first, second]);
  const dir = readCentralDirectory(new Uint8Array(honest));
  const headerLen = (name) => 30 + Buffer.byteLength(name, "latin1");
  const aEnd = dir[1].offset + headerLen(dir[1].name) + dir[1].compressedSize;
  const bEnd = dir[2].offset + headerLen(dir[2].name) + dir[2].compressedSize;
  const overlap = buildZip([types(), { ...first, compressed: bEnd - (dir[1].offset + headerLen(dir[1].name)) }, second]);
  assert.ok(bEnd > aEnd, "the lie really reaches past the first part's own stream");
  resetInflateStats();
  const { ms, err } = timeOf(() => OoxmlPackage.open(overlap));
  assert.ok(err, "the package is refused");
  assert.ok(malformed(err), `malformed_document (got ${err.code}: ${err.message})`);
  assert.match(err.message, /share the same bytes/, err.message);
  // WORK, not wall clock: the overlap is refused from the directory's own layout — a reader that trusted it would have
  // inflated the second part's bytes a second time, and here it inflates none.
  assert.equal(INFLATE_STATS.entries, 0, "no part was handed to the inflater");
  assert.equal(INFLATE_STATS.bytes, 0, "nothing was inflated");
  assert.ok(ms < SLOW_MS, `a loose bound only (${Math.round(ms)} ms)`);
});

// ---- the sizes a directory cannot fake -----------------------------------------------------------------

test("a deflated part carrying more bytes than its declared size could produce is refused", () => {
  // 2 KB of incompressible bytes cannot be the deflate form of 100 bytes; the declaration is a lie about the content.
  const e = entry("word/media/noise.bin", noise(2000)); // deflates to slightly MORE than 2000 bytes
  const liar = buildZip([types(), { ...e, size: 100 }]);
  assert.ok(e.data.length > 100 + 5 * Math.ceil(100 / 16383) + 64, `the deflated data (${e.data.length} bytes) is over the allowance`);
  assert.throws(() => OoxmlPackage.open(liar), (x) => malformed(x) && /stores more compressed data than/.test(x.message));
  assert.equal(needsRepack(liar), false);
});

test("a stored part whose compressed size differs from its size is refused", () => {
  const e = entry("word/media/stored.bin", strToU8("x".repeat(100)), { method: 0 });
  const liar = buildZip([types(), { ...e, size: 120 }]);
  assert.throws(() => OoxmlPackage.open(liar), (x) => malformed(x) && /stored, so its compressed size must equal/.test(x.message));
  assert.equal(needsRepack(liar), false);
});

// ---- headers, descriptors and checksums -----------------------------------------------------------------

test("a local header the central directory disagrees with is refused", () => {
  const e = entry("word/document.xml", strToU8("<d/>"));
  const liar = buildZip([types(), { ...e, localSize: 7 }]);
  assert.throws(() => OoxmlPackage.open(liar), (x) => malformed(x) && /local header the directory does not agree with/.test(x.message));
  // and the name is checked too, not just the sizes: only the LOCAL header's copy of the name is patched here
  const patched = Buffer.from(buildZip([types(), e]).toString("latin1"), "latin1");
  const at = patched.indexOf("word/document.xml");
  patched.write("word/DOCUMENT.xml", at, "latin1");
  assert.throws(() => OoxmlPackage.open(patched), (x) => malformed(x) && /names a different part/.test(x.message));
});

test("a part whose CRC-32 does not match the directory is refused by a normal open", () => {
  const e = entry("word/document.xml", strToU8("<d/>"));
  const liar = buildZip([types(), { ...e, crc: (e.crc ^ 0xffff) >>> 0 }]); // both headers agree on the wrong value
  assert.throws(() => OoxmlPackage.open(liar), (x) => malformed(x) && /does not match its checksum/.test(x.message));
  assert.doesNotThrow(() => OoxmlPackage.open(buildZip([types(), e])), "the honest record opens");
});

test("an entry with a data descriptor is read from the descriptor, and a lying descriptor is refused", () => {
  const e = entry("word/document.xml", strToU8("<w:document/>"));
  const described = { ...e, flags: 0x0008, localCrc: 0, localCompressed: 0, localSize: 0 };
  assert.equal(Buffer.from(OoxmlPackage.open(buildZip([types(), described])).bytes("word/document.xml")).toString(), "<w:document/>", "the descriptor is the record");
  assert.throws(
    () => OoxmlPackage.open(buildZip([types(), { ...described, descriptorSize: 12345 }])),
    (x) => malformed(x) && /data descriptor the directory does not agree with/.test(x.message),
  );
});

// ---- one name, one part ---------------------------------------------------------------------------------

test("two parts with the same name — or names differing only in case — are refused", () => {
  const a = entry("word/document.xml", strToU8("<d/>"));
  const b = entry("word/document.xml", strToU8("<other/>"));
  assert.throws(() => OoxmlPackage.open(buildZip([types(), a, b])), (x) => malformed(x) && /two parts named "word\/document\.xml"/.test(x.message));
  const cased = entry("WORD/Document.XML", strToU8("<other/>"));
  assert.throws(() => OoxmlPackage.open(buildZip([types(), a, cased])), (x) => malformed(x) && /two parts named/.test(x.message));
  assert.equal(needsRepack(buildZip([types(), a, b])), false);
});

// ---- the positive controls: the gate did not simply get stricter -----------------------------------------

test("a real docx with a 2 MB blank BMP in word/media opens and repacks", () => {
  // A blank 2 MB BMP (real documents carry them, and Office EMFs are worse) compresses over 1000x: the ratio
  // signature must not be what refuses a real file — bounded inflation is what bounds the work now.
  const px = 2 * MB - 54;
  const bmp = Buffer.alloc(2 * MB);
  bmp.write("BM", 0, "latin1");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1000, 18);
  bmp.writeInt32LE(Math.floor(px / 4000), 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(32, 28);
  const files = Object.assign(Object.create(null), unzipSync(new Uint8Array(readFileSync(join(FIX, "rich.docx")))));
  files["word/media/blank.bmp"] = new Uint8Array(bmp);
  const doc = Buffer.from(zipSync(files, { level: 6 }));
  const bmpEntry = readCentralDirectory(new Uint8Array(doc)).find((e) => e.name === "word/media/blank.bmp");
  assert.equal(bmpEntry.size, 2 * MB);
  assert.ok(bmpEntry.size / bmpEntry.compressedSize > ZIP_LIMITS.maxRatio, `it really is ${(bmpEntry.size / bmpEntry.compressedSize).toFixed(0)}x compressed`);
  assert.ok(bmpEntry.size < ZIP_LIMITS.maxRatioFloor, `${bmpEntry.size} bytes: under the ratio floor`);

  const pkg = OoxmlPackage.open(doc);
  assert.equal(pkg.bytes("word/media/blank.bmp").length, 2 * MB, "the image comes back whole, never cut short");
  const saved = OoxmlPackage.open(pkg.save());
  assert.equal(saved.bytes("word/media/blank.bmp").length, 2 * MB);
  const out = repack(doc);
  assert.equal(Buffer.compare(Buffer.from(unzipSync(new Uint8Array(out))["word/media/blank.bmp"]), bmp), 0, "and the repack copies it byte for byte");
  assert.equal(needsRepack(out), false, "the repack is a standard container");
});

test("both ONLYOFFICE fixtures still read and repack through the same guard", () => {
  for (const f of ["onlyoffice-saved.docx", "onlyoffice-saved-comments.docx"]) {
    const before = readFileSync(join(WORD, f));
    assert.equal(needsRepack(before), true, `${f} needs the repack`);
    const after = Buffer.from(repack(before));
    assert.equal(needsRepack(after), false, `${f} is standard afterwards`);
    assert.equal(Object.keys(unzipSync(new Uint8Array(after))).length, Object.keys(unzipSync(new Uint8Array(before))).length, `${f} keeps every part`);
    assert.doesNotThrow(() => OoxmlPackage.open(after), `${f} still opens`);
  }
});

// ---- N1: the tail-of-empty-blocks bomb — the CPU bound, not just the output bound ------------------------
//
// A deflate stream may emit exactly the size its directory entry declares and then spend the rest of the compressed
// size the guard allows (`size + 5 * ceil(size / 16383) + 64`) on empty stored blocks, ending with a final empty
// block. Its output length and CRC-32 are right and its ratio is ~1, so every rule passes and the package OPENS —
// which is what made the old push loop QUADRATIC: once the output was within `DEFLATE_MAX_EXPANSION` of the declared
// size, every later push was ONE byte, and each one-byte push made fflate copy its 32 KB window (the review measured
// 13 s for the 1 MB stream below, synchronously on the gateway's event loop; 147 s for 4 MB). The fix is one native
// `zlib.inflateRawSync` per entry, so what these tests count is CALLS, never a clock.

const DEFLATE_PERIOD = 16383; // zip.js DEFLATE_PERIOD: a legal stream pays at most 5 bytes of block overhead per this many out
/** The most deflated bytes `size` bytes of deflate output may legally occupy (zip.js `entryProblem`). */
const deflateBound = (size) => size + 5 * Math.ceil(size / DEFLATE_PERIOD) + 64;
const EMPTY_STORED_BLOCK = Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff]); // BFINAL=0, stored, LEN=0, NLEN=0xffff
const FINAL_EMPTY_BLOCK = Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]); // the same block, BFINAL=1

/**
 * `content` as ONE legal raw deflate stream that emits exactly `content` and then fills the rest of the compressed-size
 * allowance with empty stored blocks. `Z_SYNC_FLUSH` leaves the deflate data at a byte boundary after a non-final empty
 * block, so empty stored blocks may follow it and the stream still ends with a final empty block.
 */
function paddedStream(content) {
  const head = Buffer.from(deflateRawSync(Buffer.from(content), { level: 9, finishFlush: constants.Z_SYNC_FLUSH }));
  const room = deflateBound(content.length) - head.length - FINAL_EMPTY_BLOCK.length;
  const blocks = Math.max(0, Math.floor(room / EMPTY_STORED_BLOCK.length));
  return Buffer.concat([head, ...Array.from({ length: blocks }, () => EMPTY_STORED_BLOCK), FINAL_EMPTY_BLOCK]);
}

/** A STORED `[Content_Types].xml` record, so a package can be built whose only deflated part is the bomb. */
const storedTypes = () => entry("[Content_Types].xml", strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'), { method: 0 });

test("N1: a part padded with empty blocks to its compressed-size bound opens with ONE inflate, not a push per byte", () => {
  const content = zeros(1); // 1 MB: the declared size is what every rule judges, and what the stream really emits
  const data = paddedStream(content);
  assert.ok(data.length > MB - 4096 && data.length <= deflateBound(content.length), `${data.length} compressed bytes for ${content.length} out: ratio ~1, inside the compressed-size allowance`);
  assert.ok(data.length > content.length / 2, `the padding really fills the allowance (${data.length} of at most ${deflateBound(content.length)} bytes)`);
  assert.equal(Buffer.compare(Buffer.from(inflateRawSync(data, { maxOutputLength: content.length })), Buffer.from(content)), 0, "it is one legal stream emitting exactly the declared size (so the package legitimately opens)");
  const bomb = buildZip([storedTypes(), { name: "word/media/pad.bin", method: 8, data, size: content.length, crc: crc32(content) }]);
  resetInflateStats();
  let pkg = null;
  const { ms, err } = timeOf(() => { pkg = OoxmlPackage.open(bomb); });
  if (err) {
    // refusing it outright is acceptable too, as long as the refusal is the guard's and costs one inflate at most
    assert.ok(malformed(err), `malformed_document (got ${err.code}: ${err.message})`);
    assert.ok(INFLATE_STATS.calls <= 1, `at most one inflate call for the entry (got ${INFLATE_STATS.calls})`);
  } else {
    const part = pkg.bytes("word/media/pad.bin");
    assert.equal(part.length, content.length, "the part is exactly the size its directory entry declares");
    assert.equal(crc32(part), crc32(content), "and its CRC-32 is the one the directory states");
    assert.equal(INFLATE_STATS.calls, 1, `ONE native inflate for the entry (the old push loop handed the padding over one byte at a time; got ${INFLATE_STATS.calls} calls)`);
    assert.equal(INFLATE_STATS.entries, 1, "one part was handed to the inflater (the stored [Content_Types].xml is copied, never inflated)");
    assert.equal(INFLATE_STATS.bytes, content.length, `counted output is the ${content.length} bytes it declares`);
  }
  assert.ok(ms < SLOW_MS, `a loose hang guard only (${Math.round(ms)} ms): the call count above is the measurement`);
});

test("N1: the same padded stream as word/document.xml opens and repacks, and needsRepack inflates nothing", () => {
  // a valid document body carrying 1 MB of spaces: valid XML, and as compressible as zeros
  const documentXml = Buffer.concat([
    Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">'),
    Buffer.alloc(MB, 0x20),
    Buffer.from("</w:t></w:r></w:p></w:body></w:document>"),
  ]);
  assert.ok(documentXml.length > MB, `the part itself is ${documentXml.length} bytes of legal XML`);
  const data = paddedStream(documentXml);
  const files = Object.assign(Object.create(null), unzipSync(new Uint8Array(readFileSync(join(FIX, "rich.docx")))));
  const records = Object.keys(files).map((name) => {
    if (name === "word/document.xml") return { name, method: 8, data, size: documentXml.length, crc: crc32(documentXml) };
    // an ONLYOFFICE-style container (a STORED .xml part), so the repack rail has work to do on this file
    if (name === "[Content_Types].xml") return entry(name, files[name], { method: 0 });
    return entry(name, files[name]);
  });
  const docx = buildZip(records);
  const deflated = readCentralDirectory(new Uint8Array(docx)).filter((e) => e.method === 8);

  // the guard first: needsRepack judges the container alone
  resetInflateStats();
  assert.equal(needsRepack(docx), true, "the container needs the repack (a stored .xml part)");
  assert.equal(INFLATE_STATS.calls, 0, "needsRepack inflated nothing: the padding is never walked");
  assert.equal(INFLATE_STATS.bytes, 0);

  // then a real open of the whole package
  resetInflateStats();
  let pkg = null;
  const { ms, err } = timeOf(() => { pkg = OoxmlPackage.open(docx); });
  assert.equal(err, null, `the docx opens (${err && err.message})`);
  assert.equal(Buffer.compare(Buffer.from(pkg.bytes("word/document.xml")), documentXml), 0, "the padded part comes back exactly as its directory entry declares it");
  assert.equal(INFLATE_STATS.calls, deflated.length, `one native inflate per deflated entry (${deflated.length}), never one per padded byte (got ${INFLATE_STATS.calls})`);
  assert.equal(INFLATE_STATS.bytes, deflated.reduce((n, e) => n + e.size, 0), "counted output is exactly the declared sizes of the deflated entries");
  assert.ok(ms < SLOW_MS, `a loose hang guard only (${Math.round(ms)} ms)`);

  // and the repack rail copies the part instead of walking its padding
  const out = Buffer.from(repack(docx));
  assert.equal(needsRepack(out), false, "the repack is a standard container");
  assert.equal(Buffer.compare(Buffer.from(unzipSync(new Uint8Array(out))["word/document.xml"]), documentXml), 0, "and the part survived byte for byte");
});