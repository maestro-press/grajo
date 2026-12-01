/**
 * The zip central directory, read from raw bytes — never a zip library's normalized view of it.
 *
 * Two callers need it, and they must judge the SAME fields: `ooxml/repack.js` (which decides whether a container is
 * ONLYOFFICE's non-standard one, and re-stamps it) and `ooxml/zip.js` (whose `unzipGuarded` refuses a package whose
 * DECLARED sizes break the caps BEFORE anything is inflated). It lives in its own module so neither of them has to
 * import the other. Nothing here inflates: it only parses the directory records.
 */

const MAX_EOCD_SCAN = 65558; // the EOCD record plus a 64 KB comment (the widest zip allows)
const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;

/**
 * Every central-directory entry of the zip, read from the raw bytes in directory order:
 * `{name, madeBy, host, version, flags, method, crc, compressedSize, size, internalAttrs, externalAttrs, offset}`.
 * null when the bytes are not a zip we can judge (no EOCD, or zip64 markers — its directory lives elsewhere and
 * no writer that produces it is our problem).
 */
export function readCentralDirectory(bytes) {
  const b = bytes instanceof Buffer ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 22) return null;
  let eocd = -1;
  for (let i = b.length - 22; i >= 0 && b.length - i <= MAX_EOCD_SCAN; i--) if (b.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  if (eocd < 0) return null;
  const total = b.readUInt16LE(eocd + 10);
  const cdSize = b.readUInt32LE(eocd + 12);
  const cdOffset = b.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null; // zip64: not judged here
  const out = [];
  let off = cdOffset;
  for (let i = 0; i < total; i++) {
    if (off + 46 > b.length || b.readUInt32LE(off) !== CENTRAL_SIG) return null;
    const madeBy = b.readUInt16LE(off + 4);
    const flags = b.readUInt16LE(off + 8);
    const nameLen = b.readUInt16LE(off + 28);
    const extraLen = b.readUInt16LE(off + 30);
    const commentLen = b.readUInt16LE(off + 32);
    if (off + 46 + nameLen > b.length) return null;
    // fflate decodes a name as UTF-8 only when the EFS flag (bit 11) is set, latin1 otherwise: match it exactly so
    // the names here are the names unzipSync hands back.
    const name = b.toString(flags & 0x0800 ? "utf8" : "latin1", off + 46, off + 46 + nameLen);
    out.push({
      name, madeBy, host: madeBy >> 8, version: madeBy & 0xff, flags,
      method: b.readUInt16LE(off + 10), crc: b.readUInt32LE(off + 16),
      compressedSize: b.readUInt32LE(off + 20), size: b.readUInt32LE(off + 24),
      internalAttrs: b.readUInt16LE(off + 36), externalAttrs: b.readUInt32LE(off + 38),
      offset: b.readUInt32LE(off + 42),
    });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}