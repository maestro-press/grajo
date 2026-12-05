// The SVG → PNG renderer for the layered map's email copy.
//
// The claim these tests pin is that rendering a drawing reads NOTHING but the drawing. That claim has to
// be about what the renderer was GIVEN, not about how it was configured: resvg-js 2.6.2 resolves an
// absolute-path `<image href>` itself and draws that file's pixels (a `file://` URL it ignores), so a
// drawing that names a resource is a read of the box. The render module therefore refuses such a drawing
// before the renderer sees it, and these tests prove the refusal at byte level: a real 50×50 red PNG is
// written to a temp dir, and an SVG naming it by absolute path, by `file://` URL and by `xlink:href` each
// comes back `{ok: false, code: "refused"}`. The host case is checked against a live loopback server (a
// request would be recorded). A local `#fragment` href is the one href a map may use, and it still renders.
// A paint may only name a `#`-fragment of the drawing too: `url(#lm-1)` renders, while `url(/x.png)`,
// `url('file:///x')` and `url(http://x)` are refused in an attribute, in a `style` attribute and in
// `<style>` text alike (resvg treats such a paint as invalid rather than as a read — defence in depth).
// The rest is the shape of the answer: a 640-wide PNG, the size guards, and a host with no fonts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const { svgToPng } = await import("../servers/gateway/reports/render/svg-png.js");

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A drawing shaped like the layered map's plot: a field, a numbered pin, a line of legend text. */
function plotSvg({ extra = "" } = {}) {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">',
    '<rect x="0" y="0" width="640" height="400" fill="#ffffff" stroke="#d0d0d0"/>',
    '<circle cx="120" cy="80" r="9" fill="#e2a03f" stroke="#1d1d1f" stroke-width="1"/>',
    '<text x="120" y="80" text-anchor="middle" font-family="sans-serif" font-size="11"',
    ' fill="#1d1d1f">1</text>',
    '<text x="24" y="380" font-family="sans-serif" font-size="12" fill="#1d1d1f">1.</text>',
    extra,
    "</svg>",
  ].join("");
}

/** The width a PNG declares: its magic, its IHDR chunk, and the width field inside it. */
function pngWidth(png) {
  assert.ok(Buffer.isBuffer(png), "a PNG buffer");
  assert.deepEqual([...png.subarray(0, 8)], PNG_MAGIC, "PNG signature");
  assert.equal(png.subarray(12, 16).toString("latin1"), "IHDR");
  return png.readUInt32BE(16);
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/**
 * A solid red `size`×`size` PNG, built byte by byte, plus the scanlines it encodes: the point is that a
 * renderer reading this file would draw red pixels, so a refusal is the guard's doing and not the file's.
 */
function redPng(size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); // width
  ihdr.writeUInt32BE(size, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour RGB
  // 10 = deflate, 11 = adaptive filtering, 12 = no interlace: all zero, as they are set.
  const row = Buffer.alloc(1 + size * 3); // filter byte 0, then RGB triples
  for (let x = 0; x < size; x++) row.set([0xff, 0x00, 0x00], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const png = Buffer.concat([
    Buffer.from(PNG_MAGIC),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return { png, raw };
}

const servers = [];
const tempDirs = [];
const requests = [];

after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test("a drawing renders as a 640-wide PNG", async () => {
  const out = await svgToPng(plotSvg());
  assert.equal(out.ok, true);
  assert.equal(out.code, undefined);
  assert.equal(pngWidth(out.png), 640);
  assert.ok(out.png.length > 8, "a non-empty bitmap");
});

test("an SVG over 400 KB is refused before it is rendered", async () => {
  const huge = plotSvg({ extra: `<!-- ${"x".repeat(420 * 1024)} -->` });
  assert.ok(Buffer.byteLength(huge, "utf8") > 400 * 1024);
  const out = await svgToPng(huge);
  assert.deepEqual(out, { ok: false, code: "too_large" });
});

test("a PNG over maxBytes is refused", async () => {
  const out = await svgToPng(plotSvg(), { maxBytes: 100 });
  assert.deepEqual(out, { ok: false, code: "too_large" });
});

test("a host with no system fonts still renders a valid PNG", async () => {
  process.env.CROW_SVG_PNG_NO_SYSTEM_FONTS = "1";
  try {
    const out = await svgToPng(plotSvg());
    assert.equal(out.ok, true);
    assert.equal(pngWidth(out.png), 640);
  } finally {
    delete process.env.CROW_SVG_PNG_NO_SYSTEM_FONTS;
  }
});

test("an image href naming a host is refused before any render, and makes no request", async () => {
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.alloc(0));
  });
  servers.push(server);
  const port = await listen(server);
  assert.ok(port > 0, "the local server is listening");

  const out = await svgToPng(plotSvg({
    extra: `<image href="http://127.0.0.1:${port}/x.png" x="0" y="0" width="16" height="16"/>`,
  }));
  // The href names a resource, so the drawing never reaches the renderer — the request cannot happen.
  assert.deepEqual(out, { ok: false, code: "refused" });
  // A render is synchronous work; the wait only makes "no request" a statement about time, not luck.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(requests, []);
});

test("an image href naming a local file is refused, never opened", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crow-svg-png-"));
  tempDirs.push(dir);
  const file = path.join(dir, "red.png");
  const { png, raw } = redPng(50);
  fs.writeFileSync(file, png);

  // Byte-level proof that the file is a real 50×50 PNG of solid red pixels: read on disk, decoded back to
  // the scanlines, every pixel 0xff0000. A renderer that resolved this href would draw red.
  const onDisk = fs.readFileSync(file);
  assert.deepEqual([...onDisk.subarray(0, 8)], PNG_MAGIC, "the file on disk is a PNG");
  assert.equal(onDisk.subarray(12, 16).toString("latin1"), "IHDR");
  assert.equal(onDisk.readUInt32BE(16), 50, "50 wide");
  assert.equal(onDisk.readUInt32BE(20), 50, "50 tall");
  assert.equal(onDisk[24], 8, "8 bits per channel");
  assert.equal(onDisk[25], 2, "truecolour RGB");
  const decoded = zlib.inflateSync(onDisk.subarray(onDisk.indexOf("IDAT") + 4, onDisk.indexOf("IEND") - 8));
  assert.equal(decoded.length, raw.length, "every scanline is present");
  for (let y = 0; y < 50; y++) {
    assert.equal(decoded[y * (1 + 150)], 0, "filter: none");
    for (let x = 0; x < 50; x++) {
      const at = y * (1 + 150) + 1 + x * 3;
      assert.deepEqual([...decoded.subarray(at, at + 3)], [0xff, 0x00, 0x00], `pixel ${x},${y} is red`);
    }
  }

  const variants = [
    ["absolute path", `<image href="${file}" x="0" y="0" width="50" height="50"/>`],
    ["file:// URL", `<image href="file://${file}" x="0" y="0" width="50" height="50"/>`],
    ["xlink:href", `<image xlink:href="${file}" x="0" y="0" width="50" height="50"/>`],
  ];
  for (const [label, extra] of variants) {
    assert.ok(extra.includes(file), "the drawing names the temp file");
    const out = await svgToPng(plotSvg({ extra }));
    assert.deepEqual(out, { ok: false, code: "refused" }, `${label} is refused`);
  }
  // Nothing ran over the file: it is still there, byte for byte.
  assert.deepEqual(fs.readFileSync(file), onDisk, "the file was neither consumed nor changed");
});

test("a local #fragment href is allowed and still renders", async () => {
  const out = await svgToPng(plotSvg({
    extra: [
      '<defs><circle id="lm-1" cx="200" cy="120" r="6" fill="#e2a03f"/></defs>',
      '<use href="#lm-1" x="0" y="0"/>',
    ].join(""),
  }));
  assert.equal(out.ok, true, "a fragment-only href renders");
  assert.equal(pngWidth(out.png), 640);
});

test("a #fragment paint reference is allowed and still renders", async () => {
  // The shape a layered map actually writes: a legend pin filled from a gradient of the drawing's own.
  const out = await svgToPng(plotSvg({
    extra: [
      '<defs><linearGradient id="lm-1"><stop offset="0" stop-color="#e2a03f"/>',
      '<stop offset="1" stop-color="#1d1d1f"/></linearGradient></defs>',
      '<circle cx="200" cy="120" r="9" fill="url(#lm-1)"/>',
      "<circle cx='240' cy='120' r='9' style=\"fill:url( '#lm-1' )\"/>",
    ].join(""),
  }));
  assert.equal(out.ok, true, "a fragment-only url() renders");
  assert.equal(pngWidth(out.png), 640);
});

test("a url() paint naming anything but a fragment is refused", async () => {
  const refused = [
    ["style attribute, absolute path", '<rect x="0" y="0" width="9" height="9" style="fill:url(/x.png)"/>'],
    ["attribute, single-quoted file URL", "<rect x='0' y='0' width='9' height='9' fill=\"url('file:///x')\"/>"],
    ["style block, host URL", "<style>rect{fill:url(http://x)}</style>"],
    ["style block, double-quoted", '<style>rect{fill:url("https://x/y.svg#a")}</style>'],
    ["attribute, relative path", '<rect x="0" y="0" width="9" height="9" fill="url(x.png)"/>'],
    ["attribute, data URI", '<rect x="0" y="0" width="9" height="9" fill="url(data:image/png;base64,AAAA)"/>'],
    ["attribute, empty argument", '<rect x="0" y="0" width="9" height="9" fill="url()"/>'],
    ["uppercase URL(", '<rect x="0" y="0" width="9" height="9" fill="URL(/x.png)"/>'],
  ];
  for (const [label, extra] of refused) {
    const out = await svgToPng(plotSvg({ extra }));
    assert.deepEqual(out, { ok: false, code: "refused" }, `${label} is refused`);
  }
});

test("a doctype is refused", async () => {
  for (const doctype of ["<!DOCTYPE svg>", "<!doctype svg PUBLIC '-//W3C//DTD SVG 1.1//EN'>"]) {
    const out = await svgToPng(doctype + plotSvg());
    assert.deepEqual(out, { ok: false, code: "refused" }, `${doctype} is refused`);
  }
});

test("a style block with an @import is refused", async () => {
  for (const style of [
    "<style>@import url(x)</style>",
    "<style>@import 'http://127.0.0.1:1/x.css';</style>",
    '<style type="text/css">@import url("x.css");</style>',
  ]) {
    const out = await svgToPng(plotSvg({ extra: style }));
    assert.deepEqual(out, { ok: false, code: "refused" }, `${style} is refused`);
  }
});

test("every other shape that names something outside the drawing is refused", async () => {
  const refused = [
    ["script", "<script>1</script>"],
    ["script element", "<script></script>"],
    ["foreignObject", '<foreignObject width="1" height="1"><div/></foreignObject>'],
    ["entity declaration", '<!ENTITY x "y">'],
    ["absolute href, unquoted", '<image href=/etc/hostname x="0" y="0" width="1" height="1"/>'],
    ["relative href", '<image href="x.png" x="0" y="0" width="1" height="1"/>'],
    ["data href", '<image href="data:image/png;base64,AAAA" x="0" y="0" width="1" height="1"/>'],
    ["empty href", '<image href="" x="0" y="0" width="1" height="1"/>'],
    ["single-quoted fragment-less href", "<image href='red.png' x='0' y='0' width='1' height='1'/>"],
    ["xlink:href fragment", '<use xlink:href="#lm-1"/>'],
  ];
  for (const [label, extra] of refused) {
    const out = await svgToPng(plotSvg({ extra }));
    assert.deepEqual(out, { ok: false, code: "refused" }, `${label} is refused`);
  }
  // A drawing that names nothing still renders, so the guard is not simply refusing everything.
  const plain = await svgToPng(plotSvg());
  assert.equal(plain.ok, true);
});