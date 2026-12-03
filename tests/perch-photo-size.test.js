/**
 * Perch photo attachments are shrunk, never silently dropped.
 *
 * The bug: an image attached in a Perch chat is uploaded through
 * POST .../interactive/:sid/files (5 MB) and then sent INLINE on the next
 * message as body.images[{mime,data_b64}]. normalizeMessageImages caps an
 * inline image at 2 MiB and used to drop anything over it silently, so a
 * 2.65 MB phone photo reached the bot as text only, with no notice to the
 * owner.
 *
 * What this file pins:
 *   1. normalizeMessageImages still returns only the images it kept, and now
 *      also reports how many it dropped.
 *   2. POST .../interactive/:sid/message carries `images_dropped` when — and
 *      only when — something was dropped.
 *   3. The one new owner-facing string exists, byte for byte, in EN and ES.
 *   4/5. The two clients shrink an image in the browser (canvas → image/jpeg,
 *      long edge 2048 @ 0.85, one retry at 1600 @ 0.8), always re-encode
 *      HEIC/HEIF, never queue an image that is still over the inline limit,
 *      and leave the non-image `full_path` branch exactly as it was.
 *
 * Harness: the app for (2) is built the way tests/perch-interactive-routes.test.js
 * builds it — a scratch CROW_DATA_DIR, an ephemeral express server, the real
 * router with an injected fake interactive engine, and the global-parser skip
 * for the two routes that install their own bigger parser. (4)/(5) read the
 * emitted client source, the way tests/perch-hub-client.test.js and
 * tests/bird-drawer-controls.test.js do.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MIB = 1024 * 1024;
const REPO = new URL("..", import.meta.url).pathname;

const dir = mkdtempSync(join(tmpdir(), "perch-photo-size-"));
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = join(dir, "home");
markBotDefPreEra(process.env.CROW_HOME);
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");

let server, base;
/** What the fake engine was handed, per turn. */
const engineCalls = { message: [] };

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: REPO,
  });
  mkdirSync(process.env.CROW_HOME, { recursive: true });

  const { default: perchInteractiveApiRouter } = await import("../servers/gateway/routes/perch-interactive-api.js");
  const { default: express } = await import("express");

  const fakeAuth = (req, res, next) => { req.dashboardSession = "test-token"; next(); };
  const engineImpl = {
    async message(sid, text, images) {
      engineCalls.message.push({ sid, text, images });
      return { turnId: "turn-1" };
    },
  };

  const app = express();
  // index.js skips its global 1mb parser for exactly these two paths (they
  // install their own 10mb one inside the router); mirror that here or the
  // image body is rejected before the route-scoped parser ever sees it.
  const defaultJsonParser = express.json();
  app.use((req, res, next) => (
    /^\/dashboard\/perch-api\/interactive\/[^/]+\/(files|message)$/.test(req.path) ? next() : defaultJsonParser(req, res, next)
  ));
  app.use(perchInteractiveApiRouter(fakeAuth, {
    engine: () => engineImpl,
    annotate: async (models) => models,
    providerModels: () => [],
    piProviders: () => null,
  }));

  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = "http://127.0.0.1:" + server.address().port + "/dashboard/perch-api";
});

after(() => {
  if (server) server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function postJson(path, body) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await res.json(); } catch { j = null; }
  return { status: res.status, body: j };
}

// ---------------------------------------------------------------------------
// 1. normalizeMessageImages: keeps what it can, and says what it dropped
// ---------------------------------------------------------------------------

test("normalizeMessageImages keeps a small image and reports the 2.7 MB one it dropped", async () => {
  const { normalizeMessageImages } = await import("../servers/gateway/routes/perch-interactive-api.js");
  assert.equal(typeof normalizeMessageImages, "function", "the normalizer must be exported for this contract to be testable");

  const big = Buffer.alloc(Math.round(2.7 * MIB), 7).toString("base64");   // over the 2 MiB inline cap
  const small = Buffer.from("a-small-png").toString("base64");

  const { images, dropped } = normalizeMessageImages([
    { mime: "image/jpeg", data_b64: big },
    { mime: "image/png", data_b64: small },
  ]);

  assert.deepEqual(images, [{ type: "image", data: small, mimeType: "image/png" }],
    "the small image still reaches the engine in pi's ImageContent shape");
  assert.equal(dropped, 1, "the over-limit image is reported, not lost silently");
});

test("normalizeMessageImages reports nothing dropped for a clean set, and keeps its 3-image cap", async () => {
  const { normalizeMessageImages } = await import("../servers/gateway/routes/perch-interactive-api.js");
  const ok = Buffer.from("ok").toString("base64");

  const clean = normalizeMessageImages([{ mime: "image/png", data_b64: ok }]);
  assert.equal(clean.dropped, 0);
  assert.equal(clean.images.length, 1);

  const none = normalizeMessageImages(undefined);
  assert.equal(none.dropped, 0);
  assert.equal(none.images, undefined);

  const four = normalizeMessageImages([
    { mime: "image/png", data_b64: ok }, { mime: "image/gif", data_b64: ok },
    { mime: "image/webp", data_b64: ok }, { mime: "image/jpeg", data_b64: ok },
  ]);
  assert.equal(four.images.length, 3, "the cap still holds");
  assert.equal(four.dropped, 1, "the entry past the cap is a drop too, and is reported");
});

// ---------------------------------------------------------------------------
// 2. the message route never drops silently
// ---------------------------------------------------------------------------

test("POST /interactive/:sid/message answers images_dropped:1 for an over-limit image", async () => {
  const big = Buffer.alloc(Math.round(2.7 * MIB), 3).toString("base64");
  const small = Buffer.from("kept").toString("base64");
  const { status, body } = await postJson("/interactive/sess-1/message", {
    message: "look at this",
    images: [
      { mime: "image/jpeg", data_b64: big },
      { mime: "image/png", data_b64: small },
    ],
  });
  assert.equal(status, 202);
  assert.equal(body.images_dropped, 1);
  assert.deepEqual(engineCalls.message.at(-1).images, [{ type: "image", data: small, mimeType: "image/png" }]);
});

test("POST /interactive/:sid/message has no images_dropped key when nothing was dropped", async () => {
  const ok = Buffer.from("fine").toString("base64");
  const { status, body } = await postJson("/interactive/sess-1/message", {
    message: "hi",
    images: [{ mime: "image/png", data_b64: ok }],
  });
  assert.equal(status, 202);
  assert.equal("images_dropped" in body, false, "a clean send must not accuse a photo of being too large");

  const plain = await postJson("/interactive/sess-1/message", { message: "hi" });
  assert.equal(plain.status, 202);
  assert.equal("images_dropped" in plain.body, false);
  assert.deepEqual(plain.body, { turnId: "turn-1", removed: 0 }, "the plain-message contract is unchanged");
});

// ---------------------------------------------------------------------------
// 3. the one new owner-facing string, byte for byte
// ---------------------------------------------------------------------------

test("perch.photoTooLarge exists, with exactly the approved EN and ES text", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  assert.deepEqual(translations["perch.photoTooLarge"], {
    en: "That photo was too large to send to {bot}. Try a smaller copy.",
    es: "Esa foto era demasiado grande para enviarla a {bot}. Prueba con una copia más pequeña.",
  });
});

// ---------------------------------------------------------------------------
// 4/5. both clients shrink in the browser, and refuse what is still too big
// ---------------------------------------------------------------------------

/** The emitted Perch Hub client script (string built at render time). */
async function hubSource(lang) {
  const { perchHubJs } = await import("../servers/gateway/dashboard/perch-hub/client.js");
  return perchHubJs(lang);
}
/** The emitted bot-board drawer script (spliced into the board client). */
async function drawerSource(lang) {
  const { birdDrawerJs } = await import("../servers/gateway/dashboard/panels/bot-board/drawer.js");
  return birdDrawerJs(lang);
}

/** Slice one named function out of an emitted script, by brace depth. */
function functionText(src, name) {
  const start = src.indexOf("function " + name);
  assert.ok(start > -1, name + " is missing from the emitted script");
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) { end = i; break; } }
  }
  assert.ok(end > -1, name + "'s body could not be delimited");
  return src.slice(start, end + 1);
}

test("Perch Hub client: attachFile shrinks with a canvas to image/jpeg and queues the shrunk bytes", async () => {
  const src = await hubSource("en");

  // Decoded, never upscaled (the long edge is the cap), re-encoded as JPEG.
  assert.match(src, /createImageBitmap/, "a File is decoded with createImageBitmap");
  assert.match(src, /\.drawImage\(/, "the photo is drawn on a canvas");
  assert.match(src, /canvas\.width=Math\.max\(1,Math\.round\(w\*scale\)\)/, "scale is min(1, edge/longEdge) — never an upscale");
  assert.match(src, /canvas\.toBlob\(/, "the canvas is re-encoded");
  assert.match(src, /'image\/jpeg',quality\)/, "re-encoded as image/jpeg at a quality setting");
  assert.match(src, /PHOTO_EDGE=2048/, "first attempt: long edge at most 2048 px");
  assert.match(src, /PHOTO_QUALITY=0\.85/, "first attempt: quality 0.85");
  assert.match(src, /PHOTO_RETRY_EDGE=1600/, "one retry at long edge 1600");
  assert.match(src, /PHOTO_RETRY_QUALITY=0\.8/, "one retry at quality 0.8");
  assert.match(src, /PHOTO_INLINE_LIMIT=2\*1024\*1024/, "the limit it shrinks against is the route's own 2 MiB inline cap");

  // HEIC/HEIF is always re-encoded (models do not take it).
  assert.match(src, /image\/heic/, "the HEIC mime is recognised");
  assert.match(src, /image\/heif/, "the HEIF mime is recognised");
  assert.match(src, /\\.heic\$/, "a .heic file name is recognised when the mime is empty");
  assert.match(src, /\\.heif\$/, "a .heif file name is recognised when the mime is empty");

  // The attach path uses one prepared payload for both the upload and the queue.
  const attach = functionText(src, "attachFile");
  assert.match(attach, /prepareUpload\(file\)/, "attachFile prepares (and so shrinks) the file before uploading");
  assert.match(attach, /pendingImages\.push\(\{mime:prep\.mime,data_b64:prep\.data_b64\}\)/,
    "the queued image carries the SAME bytes and the mime of what was actually encoded");
  assert.doesNotMatch(src, /pendingImages\.push\(\{mime:file\.type/,
    "the original, un-shrunk bytes are never queued");

  // (c) an image still over the limit after shrinking is never queued.
  assert.ok(attach.includes("prep.tooLarge"), "attachFile refuses an over-limit image");
  assert.ok(attach.includes("photoTooLargeNote()"), "and says so with the approved sentence");
  assert.ok(attach.indexOf("prep.tooLarge") < attach.indexOf("pendingImages.push"),
    "the refusal happens BEFORE anything is queued");
  assert.match(attach, /prep\.undecodable/, "a HEIC this browser cannot decode is not queued either");

  // The non-image branch is untouched: its on-disk path still rides the next message.
  assert.ok(attach.includes("else if(r.j&&r.j.full_path) pendingFilePaths.push(r.j.full_path);"),
    "the non-image full_path branch is exactly as before");
  assert.match(attach, /appendNote\(prep\.image\?FILE_QUEUED:FILE_QUEUED_PATH\)/,
    "a queued note is only ever emitted for something that was actually queued");

  // (b) the response's images_dropped is surfaced, never swallowed.
  assert.match(src, /images_dropped>0/, "the send path looks at images_dropped");
});

test("bot-board drawer: the image attach shrinks the same way and refuses what is still too large", async () => {
  const src = await drawerSource("en");

  assert.match(src, /createImageBitmap/);
  assert.match(src, /\.drawImage\(/);
  assert.match(src, /canvas\.toBlob\(/);
  assert.match(src, /'image\/jpeg',quality\)/);
  assert.match(src, /BD_PHOTO_EDGE=2048/);
  assert.match(src, /BD_PHOTO_QUALITY=0\.85/);
  assert.match(src, /BD_PHOTO_RETRY_EDGE=1600/);
  assert.match(src, /BD_PHOTO_RETRY_QUALITY=0\.8/);
  assert.match(src, /BD_PHOTO_LIMIT=2\*1024\*1024/);

  assert.match(src, /image\/heic/);
  assert.match(src, /image\/heif/);
  assert.match(src, /\\.heic\$/);
  assert.match(src, /\\.heif\$/);

  const prep = functionText(src, "bdPrepareUpload");
  assert.match(prep, /bdPhotoEncode\(img,BD_PHOTO_EDGE,BD_PHOTO_QUALITY\)/);
  assert.match(prep, /bdPhotoEncode\(img,BD_PHOTO_RETRY_EDGE,BD_PHOTO_RETRY_QUALITY\)/);
  assert.ok(prep.includes("tooLarge:true"), "it reports the over-limit case instead of handing back bytes");

  const onchange = src.slice(src.indexOf("if(bdFileInputEl) bdFileInputEl.onchange="));
  const handler = onchange.slice(0, onchange.indexOf("// ---- outputs/"));
  assert.ok(handler.length > 0, "the drawer's file input handler must be in the emitted source");
  assert.match(handler, /bdPrepareUpload\(file\)/, "the drawer prepares (and so shrinks) the file before uploading");
  assert.match(handler, /bd\.uploads\.push\(\{mime:prep\.mime,data_b64:prep\.data_b64,name:file\.name\}\)/,
    "the queued image carries the shrunk bytes and the encoded mime");
  assert.ok(!/bd\.uploads\.push\(\{mime:file\.type/.test(src), "the original, un-shrunk bytes are never queued");
  assert.ok(handler.includes("prep.tooLarge"), "an image still over the limit after shrinking is refused");
  assert.ok(handler.includes("bdPhotoTooLargeNote()"), "and says so with the approved sentence");
  assert.ok(handler.indexOf("prep.tooLarge") < handler.indexOf("bd.uploads.push"),
    "the refusal happens BEFORE anything is queued");
  assert.match(handler, /prep\.undecodable/, "a HEIC this browser cannot decode is not queued either");

  // The non-image path is unchanged: a non-image upload still only notes the file.
  assert.match(src, /if\(prep\.image\) bd\.uploads\.push/, "only an image is queued as an inline image");

  // (b) and the drawer surfaces the response's images_dropped too.
  assert.match(src, /images_dropped>0/, "the drawer's send path looks at images_dropped");
});

test("each emitted client parses standalone, and neither leaks an unescaped ${ into its own template", async () => {
  for (const [name, make] of [["client.js", hubSource], ["drawer.js", drawerSource]]) {
    for (const lang of ["en", "es"]) {
      const src = await make(lang);
      // A stray ${ would have been interpolated at render time instead of
      // reaching the browser; a stray backtick would have ended the template
      // literal outright. Parsing the emitted text is what proves both.
      assert.doesNotThrow(() => new Function(src), name + " must parse standalone (lang=" + lang + ")");
      // drawer.js is spliced into client.js's IIFE with no nested template of
      // its own, so an unescaped ${ there is always a bug (the idiom
      // tests/bird-drawer-controls.test.js uses for the same file).
      if (name === "drawer.js") assert.ok(!src.includes("${"), name + " must not emit an unescaped ${ (lang=" + lang + ")");
    }
  }
});

// ---------------------------------------------------------------------------
// 6/7. Behavioural: the emitted prepareUpload EXECUTED
//
// Reading the source cannot tell what the browser actually does with a photo:
// an emitted prepareUpload can re-encode everything, or hand back bytes that
// no longer say they are an image. So each client's own emitted function is
// lifted out (its helpers and the PHOTO_* constants with it), run in a
// node:vm context whose browser globals are stubs, and asked about the six
// files that matter.
// ---------------------------------------------------------------------------

/** One declared function, found by its EXACT name (bdPhotoDecode is a prefix
    of bdPhotoDecodeByImage, so the '(' is part of the search) and delimited
    by brace depth. */
function declaredFunction(src, name) {
  const start = src.indexOf("function " + name + "(");
  assert.ok(start > -1, name + " is missing from the emitted script");
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (!depth) { end = i; break; } }
  }
  assert.ok(end > -1, name + "'s body could not be delimited");
  return src.slice(start, end + 1);
}

/** Every emitted `var <prefix>…;` line, verbatim — the constants the photo
    helpers close over (PHOTO_INLINE_LIMIT and the two edge/quality pairs). */
function declaredVars(src, prefix) {
  const re = new RegExp("^\\s*var " + prefix);
  const lines = src.split("\n").filter((l) => re.test(l));
  assert.ok(lines.length > 0, "no " + prefix + "* constant in the emitted script");
  return lines.join("\n");
}

const CLIENTS = {
  "perch-hub client.js": {
    src: hubSource,
    vars: "PHOTO_",
    entry: "prepareUpload",
    helpers: ["photoIsHeic", "photoRead", "photoDecodeByImage", "photoDecode", "photoEncode"],
  },
  "bot-board drawer.js": {
    src: drawerSource,
    vars: "BD_PHOTO_",
    entry: "bdPrepareUpload",
    helpers: ["bdPhotoIsHeic", "bdPhotoRead", "bdPhotoDecodeByImage", "bdPhotoDecode", "bdPhotoEncode"],
  },
};

/** Browser stubs: a FileReader that base64s whatever it is handed, a canvas
    whose toBlob answers with the queued sizes, a decoder that resolves /
    rejects on demand, and an <img> fallback that never succeeds. */
function photoSandbox({ bitmap = "resolve", sizes = [], defaultSize = 0 } = {}) {
  const state = { reads: [], bitmapCalls: [], created: [], contexts: [], encodes: [] };
  // Copied: the case table is shared by both clients and every case is run
  // once per client, so the queue of toBlob sizes must not be drained by the
  // first client's run.
  const sizeQueue = sizes.slice();

  class FileReaderStub {
    constructor() { this.result = null; this.onload = null; this.onerror = null; }
    readAsDataURL(blob) {
      state.reads.push({ type: blob && blob.type, size: blob && blob.size });
      const type = (blob && blob.type) || "";
      this.result = "data:" + type + ";base64," +
        Buffer.from("payload:" + type + ":" + (blob && blob.size)).toString("base64");
      if (typeof this.onload === "function") this.onload();
    }
  }

  class ImageStub {
    constructor() { this.onload = null; this.onerror = null; this._src = ""; }
    get src() { return this._src; }
    set src(v) {
      this._src = v;
      if (typeof this.onerror === "function") this.onerror(new Error("undecodable"));
    }
  }

  const document = {
    createElement(tag) {
      state.created.push(tag);
      const canvas = {
        width: 0,
        height: 0,
        getContext(kind) {
          state.contexts.push(kind);
          return { fillStyle: "", fillRect() {}, drawImage() {} };
        },
        toBlob(cb, type, quality) {
          const size = sizeQueue.length ? sizeQueue.shift() : defaultSize;
          state.encodes.push({ type, quality, width: canvas.width, height: canvas.height, size });
          cb({ type, size });
        },
      };
      return canvas;
    },
  };

  const createImageBitmap = (file) => {
    state.bitmapCalls.push({ type: file && file.type, size: file && file.size });
    if (bitmap === "reject") return Promise.reject(new Error("undecodable"));
    return Promise.resolve({ width: 4000, height: 3000 });
  };

  return {
    state,
    globals: {
      FileReader: FileReaderStub,
      Image: ImageStub,
      document,
      createImageBitmap,
      URL: { createObjectURL: () => null, revokeObjectURL: () => {} },
    },
  };
}

/** Lift one client's prepareUpload (plus helpers and constants) out of its
    EMITTED source and run it in a fresh context; returns {run, state}. */
async function loadPrepare(clientName, options) {
  const { default: vm } = await import("node:vm");
  const spec = CLIENTS[clientName];
  const src = await spec.src("en");
  const code = [declaredVars(src, spec.vars)]
    .concat(spec.helpers.map((n) => declaredFunction(src, n)))
    .concat([declaredFunction(src, spec.entry)])
    .join("\n");

  const sandbox = photoSandbox(options);
  const context = vm.createContext({ ...sandbox.globals });
  vm.runInContext(code, context, { filename: clientName + ":emitted" });
  const entry = context[spec.entry];
  assert.equal(typeof entry, "function", clientName + " must emit a callable " + spec.entry);
  return {
    state: sandbox.state,
    async run(file) {
      const out = await entry(file);
      // Plain shapes cross the realm boundary: normalize before comparing.
      return out === null || out === undefined ? out : JSON.parse(JSON.stringify(out));
    },
  };
}

/** The six files, and what the browser must do with each. */
const PREPARE_CASES = [
  {
    name: "a 2.7 MB jpeg whose shrink lands at 600 KB is queued as a shrunk image/jpeg",
    file: { type: "image/jpeg", size: Math.round(2.7 * MIB), name: "photo.jpg" },
    options: { sizes: [Math.round(600 * 1024)] },
    expect: { image: true, mime: "image/jpeg" },
    check: (state) => {
      assert.equal(state.bitmapCalls.length, 1, "the over-limit photo is decoded once");
      assert.ok(state.encodes.length >= 1, "and re-encoded");
      assert.equal(state.encodes[0].type, "image/jpeg", "the shrink targets JPEG");
    },
  },
  {
    name: "a 300 KB png is sent unchanged under its own mime, never decoded",
    file: { type: "image/png", size: Math.round(300 * 1024), name: "shot.png" },
    options: {},
    expect: { image: true, mime: "image/png" },
    check: (state) => {
      assert.equal(state.bitmapCalls.length, 0, "an image that already fits is never decoded");
      assert.deepEqual(state.created, [], "nothing is drawn on a canvas either");
      assert.equal(state.reads.length, 1, "it is read once, as it arrived");
    },
  },
  {
    name: "a decodable 300 KB heic is always re-encoded (models do not take HEIC)",
    file: { type: "image/heic", size: Math.round(300 * 1024), name: "IMG_0001.heic" },
    options: { sizes: [Math.round(500 * 1024)] },
    expect: { image: true, mime: "image/jpeg" },
    check: (state) => {
      assert.equal(state.bitmapCalls.length, 1, "a HEIC is decoded even when it is small enough to send");
      assert.ok(state.encodes.length >= 1, "and re-encoded as JPEG");
      assert.equal(state.encodes[0].type, "image/jpeg");
    },
  },
  {
    name: "an undecodable heic is reported undecodable, never queued",
    file: { type: "image/heic", size: Math.round(300 * 1024), name: "IMG_0002.heic" },
    options: { bitmap: "reject" },
    expect: { undecodable: true },
  },
  {
    name: "an image still over the inline cap after both shrinks is too large",
    file: { type: "image/jpeg", size: Math.round(2.7 * MIB), name: "huge.jpg" },
    options: { sizes: [Math.round(2.5 * MIB), Math.round(2.5 * MIB)] },
    expect: { tooLarge: true },
    check: (state) => {
      assert.equal(state.encodes.length, 2, "the one retry is used before giving up");
    },
  },
  {
    name: "a pdf is not an image and keeps its own mime",
    file: { type: "application/pdf", size: 1234, name: "notes.pdf" },
    options: {},
    expect: { image: false, mime: "application/pdf" },
    check: (state) => {
      assert.equal(state.bitmapCalls.length, 0, "a non-image is never decoded");
      assert.deepEqual(state.created, [], "and never drawn on a canvas");
    },
  },
];

for (const clientName of Object.keys(CLIENTS)) {
  test(clientName + ": the emitted prepareUpload treats each kind of file correctly", async () => {
    for (const c of PREPARE_CASES) {
      const { run, state } = await loadPrepare(clientName, c.options);
      const out = await run(c.file);
      assert.ok(out && typeof out === "object", clientName + ": " + c.name + " — prepareUpload resolved " + JSON.stringify(out));
      for (const [key, value] of Object.entries(c.expect)) {
        assert.equal(out[key], value, clientName + ": " + c.name + " — " + key + " (got " + JSON.stringify(out) + ")");
      }
      if (c.expect.image) {
        assert.equal(typeof out.data_b64, "string", clientName + ": " + c.name + " — no bytes queued");
        assert.ok(out.data_b64.length > 0, clientName + ": " + c.name + " — empty bytes queued");
      }
      if (c.expect.image === false) {
        assert.equal(out.undecodable, undefined, clientName + ": " + c.name + " — a non-image is not undecodable");
        assert.equal(out.tooLarge, undefined, clientName + ": " + c.name + " — a non-image is never too large");
      }
      if (c.check) c.check(state);
    }
  });
}

// ---------------------------------------------------------------------------
// 8. Review round 2 (nits): the EXIF orientation is asked for explicitly, a
//    re-encoded upload is NAMED like the JPEG it now is, and the
//    prepare → upload chain cannot end in silence.
// ---------------------------------------------------------------------------

/** The emitted helper that names the upload request, per client. */
const UPLOAD_NAME_HELPER = {
  "perch-hub client.js": "photoUploadName",
  "bot-board drawer.js": "bdPhotoUploadName",
};

/** One client's emitted photo code in a fresh vm context: the PHOTO_*
    constants, every prepareUpload helper, then the named entries asked for. */
async function loadedPhotoClient(clientName, { sandbox, entries }) {
  const { default: vm } = await import("node:vm");
  const spec = CLIENTS[clientName];
  const src = await spec.src("en");
  const code = [declaredVars(src, spec.vars)]
    .concat(spec.helpers.map((n) => declaredFunction(src, n)))
    .concat(entries.map((n) => declaredFunction(src, n)))
    .join("\n");
  const context = vm.createContext({ ...sandbox.globals });
  vm.runInContext(code, context, { filename: clientName + ":emitted" });
  return { src, context, sandbox };
}

/** A sandbox that keeps what createImageBitmap was handed — the orientation
    option is the whole point — and can resolve, reject, or THROW on the
    option a browser does not know. */
function bitmapArgSandbox({ mode = "resolve", sizes = [] } = {}) {
  const state = { bitmapArgs: [], objectUrls: [], encodes: [] };
  const sizeQueue = sizes.slice();

  class FileReaderStub {
    constructor() { this.result = null; this.onload = null; this.onerror = null; }
    readAsDataURL(blob) {
      const type = (blob && blob.type) || "";
      this.result = "data:" + type + ";base64," +
        Buffer.from("payload:" + type + ":" + (blob && blob.size)).toString("base64");
      if (typeof this.onload === "function") this.onload();
    }
  }

  class ImageStub {
    constructor() { this.onload = null; this.onerror = null; this._src = ""; }
    get src() { return this._src; }
    set src(v) {
      this._src = v;
      if (typeof this.onerror === "function") this.onerror(new Error("undecodable"));
    }
  }

  const document = {
    createElement() {
      const canvas = {
        width: 0,
        height: 0,
        getContext() { return { fillStyle: "", fillRect() {}, drawImage() {} }; },
        toBlob(cb, type, quality) {
          const size = sizeQueue.length ? sizeQueue.shift() : 0;
          state.encodes.push({ type, quality, size });
          cb({ type, size });
        },
      };
      return canvas;
    },
  };

  const createImageBitmap = (file, options) => {
    state.bitmapArgs.push({
      file: { type: file && file.type, size: file && file.size },
      options: options === undefined ? null : options,
    });
    if (mode === "throw") throw new Error("imageOrientation is not an option here");
    if (mode === "reject") return Promise.reject(new Error("undecodable"));
    return Promise.resolve({ width: 4000, height: 3000 });
  };

  const URLStub = {
    createObjectURL(file) { state.objectUrls.push({ type: file && file.type }); return "blob:stub"; },
    revokeObjectURL() {},
  };

  return { state, globals: { FileReader: FileReaderStub, Image: ImageStub, document, createImageBitmap, URL: URLStub } };
}

for (const clientName of Object.keys(CLIENTS)) {
  test(clientName + ": the decode asks for EXIF orientation (imageOrientation:'from-image'), fallback intact", async () => {
    const spec = CLIENTS[clientName];
    const overLimit = { type: "image/jpeg", size: Math.round(2.7 * MIB), name: "photo.jpg" };

    const resolved = bitmapArgSandbox({ sizes: [Math.round(600 * 1024)] });
    const a = await loadedPhotoClient(clientName, { sandbox: resolved, entries: [spec.entry] });
    const shrunk = await a.context[spec.entry](overLimit);
    assert.equal(shrunk && shrunk.mime, "image/jpeg", clientName + ": the over-limit photo is re-encoded");
    assert.equal(resolved.state.bitmapArgs.length, 1, clientName + ": the over-limit photo is decoded once");
    const handed = JSON.parse(JSON.stringify(resolved.state.bitmapArgs[0].options));
    assert.deepEqual(handed, { imageOrientation: "from-image" },
      clientName + ": createImageBitmap must be told to apply the EXIF orientation (got " + JSON.stringify(handed) + ")");

    // A decoder that throws on that option (an old browser) still falls back to
    // the object-URL <img>; still over the cap with no decoder, the photo is
    // refused rather than queued the wrong way up.
    const thrown = bitmapArgSandbox({ mode: "throw" });
    const b = await loadedPhotoClient(clientName, { sandbox: thrown, entries: [spec.entry] });
    const out = await b.context[spec.entry](overLimit);
    assert.equal(out && out.tooLarge, true, clientName + ": an undecodable over-limit photo is refused");
    assert.equal(thrown.state.objectUrls.length, 1, clientName + ": the object-URL decoder is still the fallback");
  });

  test(clientName + ": a re-encoded upload is named .jpg; unchanged and non-image files keep their own name", async () => {
    const spec = CLIENTS[clientName];
    const nameHelper = UPLOAD_NAME_HELPER[clientName];

    const src = await spec.src("en");
    assert.match(src, new RegExp(nameHelper + "\\(file,prep\\)"),
      clientName + ": the upload request must take its name from " + nameHelper);

    const cases = [
      { file: { type: "image/heic", size: Math.round(300 * 1024), name: "IMG_1.heic" }, sizes: [Math.round(500 * 1024)], expect: "IMG_1.jpg", why: "a re-encoded HEIC is a JPEG now" },
      { file: { type: "image/heic", size: Math.round(300 * 1024), name: "IMG_1" }, sizes: [Math.round(500 * 1024)], expect: "IMG_1.jpg", why: "a name with no extension gets .jpg" },
      { file: { type: "image/png", size: Math.round(2.7 * MIB), name: "a.png" }, sizes: [Math.round(600 * 1024)], expect: "a.jpg", why: "an over-limit png is re-encoded too" },
      { file: { type: "image/png", size: Math.round(300 * 1024), name: "b.png" }, sizes: [], expect: "b.png", why: "an image that fits is sent unchanged, under its own name" },
      { file: { type: "application/pdf", size: 1234, name: "notes.pdf" }, sizes: [], expect: "notes.pdf", why: "a non-image keeps its name and its bytes" },
    ];
    for (const c of cases) {
      const sandbox = photoSandbox({ sizes: c.sizes });
      const { context } = await loadedPhotoClient(clientName, { sandbox, entries: [spec.entry, nameHelper] });
      const prep = await context[spec.entry](c.file);
      const name = context[nameHelper](c.file, prep);
      assert.equal(name, c.expect, clientName + ": " + c.why + " (got " + name + ")");
    }
  });
}

/** Each client's attach entry point (client.js's is already named; the drawer's
    handler hands the file to this one), and the failure line it must reach. */
const ATTACH_ENTRY = {
  "perch-hub client.js": {
    entry: "attachFile",
    failedKey: "perch.fileFailed",
    globals(notes, failedText) {
      return {
        current: { sid: "s1" },
        FILE_FAILED: failedText,
        FILE_QUEUED: "file queued",
        FILE_QUEUED_PATH: "file queued path",
        photoTooLargeNote: () => "too large",
        appendNote: (t) => notes.push(t),
        perchApi: () => Promise.resolve({ ok: true, j: {} }),
        pendingImages: [],
        pendingFilePaths: [],
      };
    },
    switchSession(context) { context.current.sid = "s2"; },
  },
  "bot-board drawer.js": {
    entry: "bdAttachFile",
    failedKey: "botboard.bdUploadFailed",
    globals(notes) {
      return {
        bd: { sid: "s1", botId: "b1", botName: "Test Bot", uploads: [] },
        crowToast: (text) => notes.push(text),
        bdAppendNote: () => {},
        bdRenderFilesQueue: () => {},
        bdPhotoTooLargeNote: () => "too large",
        perchApi: () => Promise.resolve({ ok: true, j: {} }),
      };
    },
    switchSession(context) { context.bd.sid = "s2"; },
  },
};

for (const clientName of Object.keys(CLIENTS)) {
  test(clientName + ": a FileReader that throws on a pdf ends at the failed line, never in silence", async () => {
    const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
    const spec = CLIENTS[clientName];
    const attach = ATTACH_ENTRY[clientName];
    const expected = translations[attach.failedKey].en;
    const pdf = { type: "application/pdf", size: 1234, name: "notes.pdf" };
    const throwingReader = class { constructor() { throw new Error("FileReader exploded"); } };
    const entries = [spec.entry, UPLOAD_NAME_HELPER[clientName], attach.entry];

    const notes = [];
    const a = await loadedPhotoClient(clientName, {
      sandbox: { state: {}, globals: { ...attach.globals(notes, expected), FileReader: throwingReader } },
      entries,
    });
    a.context[attach.entry](pdf);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(notes, [expected],
      clientName + ": an unexpected throw must reach the existing failed line (got " + JSON.stringify(notes) + ")");

    // The same throw, with the session moved on under it: still no note — that
    // manager's failure is not this session's to paint.
    const notes2 = [];
    const b = await loadedPhotoClient(clientName, {
      sandbox: { state: {}, globals: { ...attach.globals(notes2, expected), FileReader: throwingReader } },
      entries,
    });
    b.context[attach.entry](pdf);
    attach.switchSession(b.context);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(notes2, [], clientName + ": a failure in another session must not paint a note here");
  });
}