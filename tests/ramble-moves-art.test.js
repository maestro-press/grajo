/**
 * Ramble P17 task 17.4 -- the anatomy art loader (bundle 0.27.0).
 *
 * Three things are pinned here:
 *
 *   1. The art files themselves. No art ships with this loader (the batches
 *      land after it), so the per-file checks run over the fixture drawings
 *      under tests/fixtures/ramble-art/ as well as over whatever the real art
 *      directory holds — the hand-written samples and the P17 pipeline's own
 *      output (pipeline-sample/v3-trimmed.svg), landed byte for byte. The ids
 *      a file may name are the vocabulary's and the art pipeline's own finer
 *      ones (anatomy/art-parts.json). The same checker is then fed the hostile
 *      strings it exists for, so a file that slipped one of them through would
 *      fail.
 *   2. The route: GET /api/ramble/moves/art/:entryId/:position.svg serves one
 *      regular file under the art directory, gzip-compressed when the request
 *      accepts it and plain otherwise, and answers a plain 404 for a path it
 *      will not read (an unknown entry, a position the entry does not have, a
 *      traversal, a symlink, a file over the budget).
 *   3. The Learn card (learn-card.js): it asks for the art of the position it
 *      is on, keeps the stick figure until the drawing arrives and whenever
 *      there is none, moves a one-segment part with its segment, cross-fades
 *      the rest, swaps when the reader asked for less motion, toggles the art's
 *      layer groups from the chips, and inserts only elements and attributes it
 *      knows -- parsed as image/svg+xml, never taken from a string.
 *
 * The card is loaded into a vm with session.cjs and figure.cjs, the way the
 * panel loads them with plain script tags, on a small fake DOM (the same shape
 * tests/ramble-moves-learncard.test.js uses) plus a fake DOMParser and a fake
 * fetch the test resolves by hand.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import vm from "node:vm";
import { once } from "node:events";
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { loadArtParts } from "../bundles/ramble/server/moves/library.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const MOVES_DIR = join(ROOT, "bundles", "ramble", "server", "moves");
const ANATOMY_DIR = join(MOVES_DIR, "anatomy");
const ART_DIR = join(ANATOMY_DIR, "art");
const ATTRIBUTION = join(ANATOMY_DIR, "ATTRIBUTION.md");
const FIXTURES = join(HERE, "fixtures", "ramble-art");

const CARD_SRC = readFileSync(join(ROOT, "bundles", "ramble", "panel", "static", "learn-card.js"), "utf8");
const SESSION_SRC = readFileSync(join(MOVES_DIR, "session.cjs"), "utf8");
const FIGURE_SRC = readFileSync(join(MOVES_DIR, "figure.cjs"), "utf8");
const VOCAB = JSON.parse(readFileSync(join(ANATOMY_DIR, "vocab.json"), "utf8")).vocab;
/* The art pipeline's own finer part ids (anatomy/art-parts.json), which no
 * vocabulary record names: id -> the vocabulary id it stands in for, or null
 * for a part that stands in for none. Ids only; no name is ever shown. */
const ART_PARTS = JSON.parse(readFileSync(join(ANATOMY_DIR, "art-parts.json"), "utf8")).parts;
const SQUAT = JSON.parse(readFileSync(join(MOVES_DIR, "library", "body-squat.json"), "utf8"));

/* The owner's budget (2026-12-01): the FILE, uncompressed. The route compresses. */
const ART_MAX_BYTES = 614400;
/* The four layer groups every art file draws with, besides the vocabulary ids. */
const LAYER_IDS = ["skin", "skeleton", "muscles", "nerves"];
/* The elements the card keeps (the route's files may draw with more, but the
 * card drops <title> and <desc> whole so no art text is ever announced). */
const SAFE_ELEMENTS = ["svg", "g", "path", "circle", "ellipse", "rect", "line",
  "polyline", "polygon", "metadata"];
/* The fixture drawings, read once. */
const FIXTURE_SQUAT_0 = readFileSync(join(FIXTURES, "body-squat", "0.svg"), "utf8");
const FIXTURE_SQUAT_1 = readFileSync(join(FIXTURES, "body-squat", "1.svg"), "utf8");
/* The drawing in the exact shape the art pipeline writes: the four layer
 * groups marked by id, one outline, structures as <vocab-id>--FJ<digits> with
 * data-vocab and data-part, one class="far", a title and a metadata line. */
const FIXTURE_PIPELINE = readFileSync(join(FIXTURES, "pipeline-sample", "0.svg"), "utf8");
/* The P17 pipeline's OWN output for one key position (the real drawing the art
 * loader exists for, trimmed down to a sample and landed byte for byte). */
const FIXTURE_PIPELINE_V3 = readFileSync(join(FIXTURES, "pipeline-sample", "v3-trimmed.svg"), "utf8");

/* ---------- (1) the art files themselves ---------- */

const VOCAB_IDS = new Set(VOCAB.map((record) => record.id));
/* The art pipeline's own part ids, which no vocabulary record names. */
const ART_PART_IDS = new Set(Object.keys(ART_PARTS));
/* The word the art pipeline writes for the body outline. It is not a vocabulary
 * record of its own, so the scrub and this checker accept it by name. */
const OUTLINE_VOCAB = "skin";
/* The one path id that is not a structure: the skin's single outline. */
const OUTLINE_ID = "skin-outline";
/* A structure's id, the shape the pipeline writes: <vocab-id>--FJ<digits>, the
 * atlas figure sometimes carrying a trailing capital M (<vocab-id>--FJ<digits>M). */
const PART_ID = /^([A-Za-z][A-Za-z0-9_-]{0,63})--FJ\d{1,6}M?$/;
/* A structure's own name from the atlas: plain text and nothing else. */
const DATA_PART = /^[A-Za-z0-9 ,()'.-]{1,80}$/;
/* The class token the pipeline writes for a part on the far side. */
const FAR_CLASS = "far";
/* The three attributes that take an opacity: a number 0..1 only. */
const OPACITY_ATTRS = ["opacity", "fill-opacity", "stroke-opacity"];

/** Whether one part id is one the loader knows: a vocabulary id, or one of the
 * art pipeline's own finer ids (art-parts.json). */
function partKnown(id) {
  return VOCAB_IDS.has(id) || ART_PART_IDS.has(id);
}

/** Whether one id is one the loader keeps (the same rule the card applies). */
function idOk(id) {
  if (LAYER_IDS.includes(id) || id === OUTLINE_ID) return true;
  /* A bare part id: the pipeline names a nerve path by its own id. */
  if (partKnown(id)) return true;
  const match = PART_ID.exec(id);
  return Boolean(match) && partKnown(match[1]);
}

/** Whether one data-vocab value names a part the vocabulary (or the outline) knows. */
function vocabValueOk(value) {
  return value === OUTLINE_VOCAB || partKnown(value);
}

/** Whether one opacity attribute value is a number from 0 to 1. */
function opacityValueOk(value) {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) return false;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 1;
}

/* The two attributes that take a paint, and everything one of them may hold —
 * the same list the card keeps (learn-card.js ART_PAINT_KEYWORDS): a hex
 * colour, one of these keywords, or this file's own gradient by id. */
const PAINT_ATTR = /\s(fill|stroke)\s*=\s*"([^"]*)"/g;
const PAINT_KEYWORDS = new Set([
  "none", "transparent", "currentcolor",
  "black", "white", "grey", "gray", "silver",
  "red", "maroon", "orange", "gold", "yellow",
  "olive", "lime", "green", "teal", "aqua",
  "blue", "navy", "purple", "fuchsia", "magenta",
  "pink", "brown", "tan", "beige", "ivory",
]);
const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const PAINT_REF = /^url\(#[A-Za-z][A-Za-z0-9_-]{0,63}\)$/;

/** Whether one paint attribute value is a colour (or an internal reference). */
function paintValueOk(value) {
  const text = String(value).trim();
  if (text === "" || text.includes("\\")) return false;
  if (HEX_COLOUR.test(text)) return true;
  if (PAINT_REF.test(text)) return true;
  return PAINT_KEYWORDS.has(text.toLowerCase());
}

/**
 * Every problem with one art file: how big it is, whether its ids and
 * data-vocab names are the ones the loader keeps, and whether it carries
 * anything that can run or load. Returns messages, so an assertion can say what
 * is wrong.
 */
function artProblems(bytes, name) {
  const problems = [];
  if (bytes.length > ART_MAX_BYTES) {
    problems.push(name + ": " + bytes.length + " bytes, over the " + ART_MAX_BYTES + " byte budget");
  }
  const text = bytes.toString("utf8");
  const lower = text.toLowerCase();
  if (!text.includes('xmlns="http://www.w3.org/2000/svg"')) {
    problems.push(name + ": the root does not declare the SVG namespace, so a browser would not draw it as SVG");
  }
  for (const match of text.matchAll(/\sid\s*=\s*"([^"]*)"/g)) {
    const id = match[1];
    if (!idOk(id)) {
      problems.push(name + ': id "' + id + '" is not a layer group, the body outline, a vocabulary id, or <vocabulary-id>--FJ<digits>[M]');
    }
  }
  /* Every structure a path names is one the vocabulary knows (or the outline). */
  for (const match of text.matchAll(/\sdata-vocab\s*=\s*"([^"]*)"/g)) {
    if (!vocabValueOk(match[1])) {
      problems.push(name + ': data-vocab "' + match[1] + '" is not an anatomy vocabulary id');
    }
  }
  /* A part's own name is plain, bounded text and is never read as markup. */
  for (const match of text.matchAll(/\sdata-part\s*=\s*"([^"]*)"/g)) {
    if (!DATA_PART.test(match[1]) || match[1].includes("\\") || /url\s*\(/i.test(match[1])) {
      problems.push(name + ': data-part "' + match[1] + '" is not a plain part name');
    }
  }
  /* The one class value the card draws with; anything else is dropped. */
  for (const match of text.matchAll(/\sclass\s*=\s*"([^"]*)"/g)) {
    if (match[1] !== FAR_CLASS) {
      problems.push(name + ': class "' + match[1] + '" is not the one class the card keeps');
    }
  }
  /* An opacity is a number from 0 to 1 and nothing else. */
  for (const attribute of OPACITY_ATTRS) {
    const re = new RegExp("\\s" + attribute + "\\s*=\\s*\"([^\"]*)\"", "g");
    for (const match of text.matchAll(re)) {
      if (!opacityValueOk(match[1])) {
        problems.push(name + ": " + attribute + " holds a value that is not a number from 0 to 1: " + match[1]);
      }
    }
  }
  if (/<script\b/.test(lower)) problems.push(name + ": carries <script>");
  if (/<foreignobject\b/.test(lower)) problems.push(name + ": carries <foreignObject>");
  /* A CSS escape turns "\75 rl(" into url( in the browser, so a backslash
   * anywhere is a way to hide one from any check below. */
  if (text.includes("\\")) problems.push(name + ": carries a backslash (a CSS escape can hide a url())");
  if (/\sstyle\s*=/.test(lower)) problems.push(name + ": carries a style attribute");
  for (const match of text.matchAll(PAINT_ATTR)) {
    if (!paintValueOk(match[2])) {
      problems.push(name + ": " + match[1] + " holds a value that is not a colour: " + match[2]);
    }
  }
  if (/\bhref\s*=/.test(lower)) problems.push(name + ": carries an href (or xlink:href) attribute");
  if (/<\s*(use|image|a|style|iframe|object|embed|audio|video|animate|set)\b/.test(lower)) {
    problems.push(name + ": carries an element that can load or animate");
  }
  if (/\son[a-z]+\s*=/.test(lower)) problems.push(name + ": carries an event handler attribute");
  for (const match of text.matchAll(/url\s*\(([^)]*)\)/gi)) {
    if (!/^#[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(match[1].trim())) {
      problems.push(name + ": carries an external url(" + match[1] + ")");
    }
  }
  return problems;
}

/** Every file under `dir`, recursively; [] for a directory that does not exist. */
function walkFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test("art files: every drawing (shipped or fixture) is inside the budget, draws only known ids, and can run nothing", () => {
  const shipped = walkFiles(ART_DIR).filter((file) => file.endsWith(".svg"));
  const fixtures = walkFiles(FIXTURES).filter((file) => file.endsWith(".svg"));
  assert.ok(fixtures.length > 0, "the fixtures are the drawings this check runs over until a batch lands");

  const problems = [];
  for (const file of [...shipped, ...fixtures]) {
    problems.push(...artProblems(readFileSync(file), relative(ROOT, file)));
  }
  assert.deepEqual(problems, [], "every art file passes");
  /* The fixtures really do carry ids and layers, so a changed vocabulary is caught. */
  for (const file of fixtures) {
    const text = readFileSync(file, "utf8");
    assert.ok(/\sid\s*=\s*"/.test(text), "a fixture names an id: " + relative(ROOT, file));
    for (const layer of LAYER_IDS) {
      assert.ok(text.includes('id="' + layer + '"') || text.includes('data-layer="' + layer + '"'),
        "a fixture draws the " + layer + " layer");
    }
  }
});

test("art files: the checker catches each thing it exists for", () => {
  const ok = Buffer.from(FIXTURE_SQUAT_0);
  assert.deepEqual(artProblems(ok, "fixture"), [], "the clean fixture passes");

  const bad = [
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>", /script/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><foreignObject/></svg>", /foreignObject/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path href=\"https://x.test/a.svg\"/></svg>", /href/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path xlink:href=\"#a\"/></svg>", /href/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path onclick=\"steal()\"/></svg>", /event handler/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path fill=\"url(https://x.test/a.svg#g)\"/></svg>", /external url|not a colour/],
    /* The two CSS-escape forms of url(): both carry a backslash, and neither is
     * a colour. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path fill=\"\\75 rl(https://x.test/a.svg#g)\"/></svg>", /backslash/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path stroke=\"u\\72l(\\64 ata:image/svg+xml;base64,AAAA)\"/></svg>", /backslash/],
    /* A data: or javascript: value in an attribute that takes a paint. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path fill=\"data:image/svg+xml;base64,AAAA\"/></svg>", /not a colour/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><g stroke=\"javascript:steal()\"/></svg>", /not a colour/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path style=\"fill:url(https://x.test/a.svg#g)\"/></svg>", /style attribute/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"not-a-structure\"/></svg>", /vocabulary/],
    /* An id shaped like a structure's but naming no vocabulary part. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"no-such-part--FJ12\"/></svg>", /vocabulary/],
    /* A letter other than the atlas M after the figure, and one digit too many. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"radius--FJ3277X\"/></svg>", /vocabulary/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"radius--FJ1234567M\"/></svg>", /vocabulary/],
    /* data-vocab is a vocabulary id (or the outline word) and nothing else. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path data-vocab=\"no-such-part\"/></svg>", /data-vocab/],
    /* A part name is plain text, bounded and without a semicolon or a URL. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path data-part=\"tarsal;bone\"/></svg>", /data-part/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path data-part=\"x url(y)\"/></svg>", /data-part/],
    /* The only class value the card draws with is the far-side token. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path class=\"near\"/></svg>", /class/],
    /* An opacity is a number from 0 to 1: not a percentage, not a name, not 5. */
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path opacity=\"5\"/></svg>", /opacity/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path fill-opacity=\"half\"/></svg>", /opacity/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><path stroke-opacity=\"-0.5\"/></svg>", /opacity/],
    ["<svg xmlns=\"http://www.w3.org/2000/svg\"><use href=\"#a\"/></svg>", /can load|href/],
  ];
  for (const [text, wanted] of bad) {
    const problems = artProblems(Buffer.from(text), "bad.svg");
    assert.ok(problems.some((one) => wanted.test(one)), "caught: " + text + " -> " + JSON.stringify(problems));
  }

  /* And a colour, a keyword and this file's own gradient are kept: the check
   * is an allowlist of paints, never a blanket refusal. */
  const kept = [
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path fill=\"#aabbcc\"/></svg>",
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path fill=\"url(#grad1)\"/></svg>",
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><g fill=\"none\" stroke=\"currentColor\"><path fill=\"#abc\" stroke=\"none\"/></g></svg>",
    /* The pipeline's own shape: a structure id, data-vocab, a plain data-part,
     * the far token, and an opacity inside the range. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><g id=\"muscles\" opacity=\"0.55\"><path id=\"quadriceps--FJ3364\" data-vocab=\"quadriceps\" data-part=\"rectus femoris\" class=\"far\" fill-opacity=\"0.7\" d=\"M 0 0 L 1 1\"/></g></svg>",
    /* The body outline: its own id and its own data-vocab word. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><g id=\"skin\"><path id=\"skin-outline\" data-vocab=\"skin\" fill-rule=\"evenodd\"/></g></svg>",
    /* A part name with the punctuation the atlas uses. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"foot-bones--FJ1\" data-vocab=\"foot-bones\" data-part=\"tarsal bone (right)\"/></svg>",
    /* A bare vocabulary id, the way the pipeline names a nerve path. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><g id=\"nerves\"><path id=\"sciatic-nerve\" data-vocab=\"sciatic-nerve\" data-part=\"sciatic nerve\" fill=\"none\"/></g></svg>",
    /* The atlas figure carrying its trailing M. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"back-extensors--FJ1545M\" data-vocab=\"back-extensors\" fill=\"#ead7d2\"/></svg>",
    /* The art pipeline's own finer ids (art-parts.json): a part no vocabulary
     * record names, which the loader knows as the record it replaces. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"vertebra-c3--FJ12\" data-vocab=\"vertebra-c3\"/></svg>",
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"rib-5\" data-vocab=\"rib-5\"/></svg>",
    /* ...and one that replaces no record at all is still a part the loader knows. */
    "<svg xmlns=\"http://www.w3.org/2000/svg\"><path id=\"hyoid-bone--FJ4\" data-vocab=\"hyoid-bone\"/></svg>",
  ];
  for (const text of kept) {
    assert.deepEqual(artProblems(Buffer.from(text), "kept.svg"), [], "kept: " + text);
  }

  /* The budget is the FILE, not the gzip. One byte over is over. */
  const head = "<svg xmlns=\"http://www.w3.org/2000/svg\">";
  const tail = "</svg>";
  const atLimit = Buffer.from(head + "x".repeat(ART_MAX_BYTES - head.length - tail.length) + tail);
  assert.equal(atLimit.length, ART_MAX_BYTES);
  assert.deepEqual(artProblems(atLimit, "at-limit.svg"), [], "a file exactly at the budget passes");
  const over = Buffer.concat([atLimit, Buffer.from(" ")]);
  assert.ok(artProblems(over, "over.svg").some((one) => /budget/.test(one)), "a file one byte over is refused");
});

/* The art pipeline's own finer part ids (P17, the split in
 * scripts/ramble-anatomy): the skull's bones, the tooth row, each rib, each
 * vertebra, the sternum, the costal cartilages and the hyoid. No vocabulary
 * record names any of them, so this file says which record each one stands in
 * for (or null) and carries no name at all. */
test("art parts: every art-only id replaces a vocabulary record or none, and no id is a record itself", () => {
  const file = JSON.parse(readFileSync(join(ANATOMY_DIR, "art-parts.json"), "utf8"));
  assert.equal(typeof file.note, "string", "the file says what it is, in one line");
  assert.equal(Boolean(file.parts) && typeof file.parts === "object" && !Array.isArray(file.parts), true,
    "parts is one id -> record map, not a list");

  const problems = [];
  for (const [id, replaces] of Object.entries(file.parts)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) {
      problems.push(`"${id}" is not a plain part id`);
      continue;
    }
    /* An art-only id must not shadow a record: a part the vocabulary already
     * names is drawn and read by its own id, and listing it again would give one
     * part two meanings. */
    if (VOCAB_IDS.has(id)) problems.push(`"${id}" is an anatomy vocabulary id of its own`);
    if (replaces === null) continue;
    if (typeof replaces !== "string" || !VOCAB_IDS.has(replaces)) {
      problems.push(`"${id}" replaces "${replaces}", which is not an anatomy vocabulary id`);
    }
  }
  assert.deepEqual(problems, [], problems.join("; "));
  assert.equal(Object.keys(file.parts).length, 54, "the pipeline's finer split names 54 ids");

  /* Exactly one of them stands in for nothing: the hyoid bone. */
  const standAlone = Object.entries(file.parts).filter(([, replaces]) => replaces === null).map(([id]) => id);
  assert.deepEqual(standAlone, ["hyoid-bone"], "only the hyoid bone replaces no record");

  /* The module reads the same file, as a Map of id -> vocabulary id (or null). */
  const loaded = loadArtParts(join(ANATOMY_DIR, "art-parts.json"));
  assert.equal(loaded.size, Object.keys(file.parts).length, "every listed id loads");
  assert.equal(loaded.get("vertebra-c3"), "cervical-spine", "a vertebra stands in for its spine record");
  assert.equal(loaded.get("teeth"), "skull", "the tooth row stands in for the skull");
  assert.equal(loaded.get("hyoid-bone"), null, "one that replaces none loads as null");
});

/* The drift guard: anatomy/art-parts.json is a derived copy of the P17
 * pipeline's own split (scripts/ramble-anatomy). Each source file lists its
 * records as `vocab: [ { id, replaces? } ]`, a missing `replaces` meaning null.
 * Rebuilding the map from those files must give exactly the shipped `parts`,
 * so a pipeline change that is not carried across is a failure here. The
 * sources land with another PR, so a tree without them skips, visibly. */
const PIPELINE_DETAIL = join(ROOT, "scripts", "ramble-anatomy", "vocab-detail.json");
const PIPELINE_SPINE = join(ROOT, "scripts", "ramble-anatomy", "vocab-spine.json");

test("art parts: the shipped map is the one the pipeline's own vocab files rebuild", (t) => {
  if (!existsSync(PIPELINE_DETAIL) || !existsSync(PIPELINE_SPINE)) {
    t.skip("scripts/ramble-anatomy vocab files not in this tree yet");
    return;
  }

  const rebuilt = {};
  for (const file of [PIPELINE_DETAIL, PIPELINE_SPINE]) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const records = Array.isArray(parsed.vocab) ? parsed.vocab : [];
    assert.ok(records.length > 0, relative(ROOT, file) + " lists its records");
    for (const record of records) {
      assert.equal(Boolean(record) && typeof record === "object" && !Array.isArray(record), true,
        relative(ROOT, file) + " holds records");
      assert.equal(typeof record.id === "string" && record.id !== "", true,
        relative(ROOT, file) + " names every record's id");
      /* No `replaces` field at all means the part stands in for no record. */
      const replaces = record.replaces === undefined ? null : record.replaces;
      assert.equal(replaces === null || typeof replaces === "string", true,
        record.id + " replaces one vocabulary id or none");
      /* One id, one meaning: the two files never name the same part twice. */
      assert.equal(Object.prototype.hasOwnProperty.call(rebuilt, record.id), false,
        record.id + " is listed once across the two files");
      rebuilt[record.id] = replaces;
    }
  }

  const shipped = JSON.parse(readFileSync(join(ANATOMY_DIR, "art-parts.json"), "utf8")).parts;
  assert.deepEqual(Object.keys(rebuilt).sort(), Object.keys(shipped).sort(),
    "the same part ids, and no others");
  assert.deepEqual(rebuilt, shipped, "and each one replaces the same record");
});

test("attribution: the approved BodyParts3D credit travels with the art", () => {
  const text = readFileSync(ATTRIBUTION, "utf8");
  for (const line of [
    "BodyParts3D",
    "Creative Commons Attribution 4.0 International (CC BY 4.0)",
    "https://dbarchive.biosciencedbc.jp/en/bodyparts3d/lic.html",
    "https://creativecommons.org/licenses/by/4.0/",
    "Posed and redrawn as 2D outlines",
    "No endorsement by the licensor is implied.",
  ]) {
    assert.ok(text.includes(line), "ATTRIBUTION.md carries: " + line);
  }
  assert.equal(text.endsWith("\n"), true, "the credit file ends with a newline");
});

test("the art directory exists in the bundle, with its developer notes", () => {
  assert.equal(statSync(ART_DIR).isDirectory(), true, "server/moves/anatomy/art/ exists");
  const readme = readFileSync(join(ART_DIR, "README.md"), "utf8");
  assert.ok(readme.includes("art/<entryId>/<position>.svg"), "the layout is written down");
  assert.ok(readme.includes("614,400"), "the budget is written down");
  for (const layer of LAYER_IDS) assert.ok(readme.includes(layer), "the " + layer + " layer is named");
});

/* ---------- (2) the route ---------- */

let rambleRouter;
let SCRATCH;
let savedEnv;
let mount;

const authStub = (req, res, next) => (req.headers["x-test-auth"] ? next() : res.status(401).end());

/** One raw GET, so the body is the bytes the route sent (no transparent gunzip). */
function rawGet(url, headers = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolvePromise({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", rejectPromise);
    req.end();
  });
}

/**
 * A second mount with its own scratch data dir and its own art directory. A
 * test that needs a symlink or an over-budget file builds the directory it
 * needs under the OS temp dir, never inside the repository.
 */
async function mountWith(artDir) {
  const scratch = mkdtempSync(join(tmpdir(), "ramble-art-mount-"));
  const previous = process.env.CROW_DATA_DIR;
  process.env.CROW_DATA_DIR = scratch;
  const app = express();
  app.use(rambleRouter(authStub, artDir ? { artDir } : {}));
  const srv = app.listen(0);
  await once(srv, "listening");
  const url = "http://127.0.0.1:" + srv.address().port;
  return {
    url,
    async close() {
      await new Promise((done) => srv.close(done));
      if (previous === undefined) delete process.env.CROW_DATA_DIR;
      else process.env.CROW_DATA_DIR = previous;
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** A temp art directory holding one entry's drawing, built by `fill.art`. */
function tempArtDir(entryId, position, bytes) {
  const dir = mkdtempSync(join(tmpdir(), "ramble-art-dir-"));
  mkdirSync(join(dir, entryId), { recursive: true });
  writeFileSync(join(dir, entryId, position + ".svg"), bytes);
  return dir;
}

before(async () => {
  SCRATCH = mkdtempSync(join(tmpdir(), "ramble-art-routes-"));
  savedEnv = {
    CROW_APP_ROOT: process.env.CROW_APP_ROOT,
    CROW_DATA_DIR: process.env.CROW_DATA_DIR,
    CROW_DB_PATH: process.env.CROW_DB_PATH,
  };
  process.env.CROW_APP_ROOT = ROOT;
  process.env.CROW_DATA_DIR = SCRATCH;
  delete process.env.CROW_DB_PATH;
  ({ default: rambleRouter } = await import("../bundles/ramble/panel/routes.js?t=" + Date.now()));
  mount = await mountWith(FIXTURES);
  const first = await rawGet(mount.url + "/api/ramble/moves/art/body-squat/0.svg", { "x-test-auth": "1" });
  assert.equal(first.status, 200, "the first request creates and initialises the scratch db");
});

after(async () => {
  await mount?.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(SCRATCH, { recursive: true, force: true });
});

test("art route: behind dashboardAuth, like every other moves route", async () => {
  const res = await rawGet(mount.url + "/api/ramble/moves/art/body-squat/0.svg");
  assert.equal(res.status, 401, "no session, no art");
});

test("art route: plain bytes and the headers the panel needs", async () => {
  const res = await rawGet(mount.url + "/api/ramble/moves/art/body-squat/0.svg", { "x-test-auth": "1" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "image/svg+xml");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["content-security-policy"], "default-src 'none'; style-src 'unsafe-inline'");
  assert.match(String(res.headers.vary), /Accept-Encoding/);
  assert.match(String(res.headers["cache-control"]), /private/);
  assert.equal(res.headers["content-encoding"], undefined, "no gzip was asked for");
  assert.equal(res.body.toString("utf8"), FIXTURE_SQUAT_0, "the file itself, byte for byte");
});

test("art route: the same file gzipped when the request accepts gzip", async () => {
  const res = await rawGet(mount.url + "/api/ramble/moves/art/body-squat/0.svg", {
    "x-test-auth": "1",
    "accept-encoding": "gzip, deflate",
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-encoding"], "gzip");
  assert.equal(res.headers["content-type"], "image/svg+xml");
  assert.deepEqual(gunzipSync(res.body), Buffer.from(FIXTURE_SQUAT_0), "the gzip copy is the same drawing");
  assert.ok(res.body.length < Buffer.from(FIXTURE_SQUAT_0).length, "and the wire carries fewer bytes");
});

test("art route: a single-pose entry has position 0 and nothing else", async () => {
  const zero = await rawGet(mount.url + "/api/ramble/moves/art/yoga-mountain/0.svg", { "x-test-auth": "1" });
  assert.equal(zero.status, 200, "a pose entry's one key position is served");
  assert.match(zero.body.toString("utf8"), /id="back-extensors--FJ\d+"/);

  const one = await rawGet(mount.url + "/api/ramble/moves/art/yoga-mountain/1.svg", { "x-test-auth": "1" });
  assert.equal(one.status, 404, "a pose entry has no second position");
});

test("art route: an unknown entry, an unknown position and a non-svg name are all a plain 404", async () => {
  for (const path of [
    "/api/ramble/moves/art/no-such-entry/0.svg",
    "/api/ramble/moves/art/body-squat/2.svg",
    "/api/ramble/moves/art/body-squat/99.svg",
    "/api/ramble/moves/art/body-squat/x.svg",
    "/api/ramble/moves/art/body-squat/0.png",
    "/api/ramble/moves/art/body-squat/0.svg.bak",
  ]) {
    const res = await rawGet(mount.url + path, { "x-test-auth": "1" });
    assert.equal(res.status, 404, path);
    assert.equal(/^image\//.test(String(res.headers["content-type"] || "")), false, path + " is not an image");
  }
});

test("art route: a traversal in the entry id or the position is a 404, never a read", async () => {
  for (const path of [
    "/api/ramble/moves/art/..%2f..%2fmanifest/0.svg",
    "/api/ramble/moves/art/%2e%2e/0.svg",
    "/api/ramble/moves/art/body-squat/%2e%2e%2f0.svg",
    "/api/ramble/moves/art/%2fetc%2fpasswd/0.svg",
  ]) {
    const res = await rawGet(mount.url + path, { "x-test-auth": "1" });
    assert.equal(res.status, 404, path);
    assert.equal(res.body.length < 200, true, path + " carries no file");
    assert.equal(res.body.toString("utf8").includes("Anatomy art:"), false, path + " never reached the manifest");
  }
});

test("art route: a symlink is not a regular file, so it is a 404", async () => {
  const dir = tempArtDir("body-squat", 0, FIXTURE_SQUAT_0);
  try {
    rmSync(join(dir, "body-squat", "0.svg"));
    symlinkSync(join(FIXTURES, "body-squat", "1.svg"), join(dir, "body-squat", "0.svg"));
    const only = await mountWith(dir);
    try {
      const res = await rawGet(only.url + "/api/ramble/moves/art/body-squat/0.svg", { "x-test-auth": "1" });
      assert.equal(res.status, 404, "lstat, not stat: a link is refused");
      assert.equal(res.body.toString("utf8"), "Not found");
    } finally {
      await only.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("art route: an entry directory that is a symlink out of the art root is a 404", async () => {
  const outside = mkdtempSync(join(tmpdir(), "ramble-art-outside-"));
  const dir = mkdtempSync(join(tmpdir(), "ramble-art-dir-"));
  try {
    mkdirSync(join(outside, "body-squat"), { recursive: true });
    writeFileSync(join(outside, "body-squat", "0.svg"), FIXTURE_SQUAT_0);
    /* <dir>/body-squat -> <outside>/body-squat, so the FILE itself is regular
     * and the link is in an intermediate part of the path: the realpath check
     * is what refuses it. */
    symlinkSync(join(outside, "body-squat"), join(dir, "body-squat"));
    const only = await mountWith(dir);
    try {
      const res = await rawGet(only.url + "/api/ramble/moves/art/body-squat/0.svg", { "x-test-auth": "1" });
      assert.equal(res.status, 404, "realpath(target) is outside realpath(artRoot)");
      assert.equal(res.body.toString("utf8"), "Not found");
    } finally {
      await only.close();
    }
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("art route: a file over the budget is treated as absent", async () => {
  const head = "<svg xmlns=\"http://www.w3.org/2000/svg\">";
  const tail = "</svg>";
  const over = head + "x".repeat(ART_MAX_BYTES) + tail;
  assert.ok(Buffer.byteLength(over) > ART_MAX_BYTES);
  const dir = tempArtDir("body-squat", 0, over);
  const warned = [];
  const realWarn = console.warn;
  console.warn = (line, ...rest) => { warned.push(String(line)); realWarn(line, ...rest); };
  try {
    const only = await mountWith(dir);
    try {
      const first = await rawGet(only.url + "/api/ramble/moves/art/body-squat/0.svg", { "x-test-auth": "1" });
      assert.equal(first.status, 404, "the file exists but is over the budget");
      const second = await rawGet(only.url + "/api/ramble/moves/art/body-squat/0.svg", { "x-test-auth": "1" });
      assert.equal(second.status, 404);
      const lines = warned.filter((line) => line.includes("over the 614400 byte budget"));
      assert.equal(lines.length, 1, "the over-budget file is reported once, not once per request");
      assert.equal(lines[0].includes("body-squat/0.svg"), true, "and the line names the file by its place in the art");
    } finally {
      await only.close();
    }
  } finally {
    console.warn = realWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- (3) the Learn card ---------- */

/* A small fake DOM: elements with attributes, ordered children (text nodes
 * included), and the listener pair the card uses. */
class FakeEl {
  constructor(tag, doc) {
    this.tagName = String(tag || "div").toUpperCase();
    this.nodeType = 1;
    this.ownerDocument = doc || null;
    this.attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = Object.create(null);
    this.className = "";
    this.style = {};
    this.innerHTML = "";
    this.textContent = "";
  }
  get attributes() {
    const out = [];
    for (const [name, value] of this.attrs) out.push({ name, value });
    return out;
  }
  get children() { return this.childNodes.filter((node) => node && node.nodeType === 1); }
  get firstChild() { return this.childNodes.length > 0 ? this.childNodes[0] : null; }
  get nextSibling() {
    const parent = this.parentNode;
    if (!parent) return null;
    const at = parent.childNodes.indexOf(this);
    return at >= 0 && at + 1 < parent.childNodes.length ? parent.childNodes[at + 1] : null;
  }
  setAttribute(name, value) { this.attrs.set(String(name), String(value)); }
  getAttribute(name) { return this.attrs.has(String(name)) ? this.attrs.get(String(name)) : null; }
  hasAttribute(name) { return this.attrs.has(String(name)); }
  removeAttribute(name) { this.attrs.delete(String(name)); }
  appendChild(child) {
    if (child.parentNode && typeof child.parentNode.removeChild === "function") child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  removeChild(child) {
    const at = this.childNodes.indexOf(child);
    if (at >= 0) this.childNodes.splice(at, 1);
    if (child && child.parentNode === this) child.parentNode = null;
    return child;
  }
  addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((one) => one !== fn); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  click() { (this.listeners.click || []).slice().forEach((fn) => fn({ target: this })); }
}

/* A text node: the parser makes them, and the card walks past them with
 * nextSibling, the way it walks a real parsed tree. */
class FakeText {
  constructor(text, doc) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.parentNode = null;
    this.ownerDocument = doc || null;
  }
  get nextSibling() {
    const parent = this.parentNode;
    if (!parent) return null;
    const at = parent.childNodes.indexOf(this);
    return at >= 0 && at + 1 < parent.childNodes.length ? parent.childNodes[at + 1] : null;
  }
}

function fakeDocument() {
  const doc = {
    activeElement: null,
    listeners: Object.create(null),
    createElement(tag) { return new FakeEl(tag, doc); },
    addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); },
    removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((one) => one !== fn); },
  };
  return doc;
}

/** Just enough XML for the fixtures and the hostile strings below. */
function parseXml(text, doc) {
  const holder = { documentElement: null };
  const stack = [];
  const tokens = String(text).match(/<[^>]*>|[^<]+/g) || [];
  for (const token of tokens) {
    if (token.startsWith("</")) { stack.pop(); continue; }
    if (token.startsWith("<?") || token.startsWith("<!")) continue;
    if (token.startsWith("<")) {
      const selfClosing = /\/>$/.test(token);
      const body = token.slice(1, selfClosing ? -2 : -1);
      const name = (body.match(/^([A-Za-z][\w:.-]*)/) || [])[1];
      if (!name) continue;
      const el = new FakeEl(name, doc);
      const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let match;
      while ((match = attrRe.exec(body)) !== null) {
        el.setAttribute(match[1], match[2] !== undefined ? match[2] : match[3]);
      }
      if (stack.length > 0) stack[stack.length - 1].appendChild(el);
      else if (!holder.documentElement) holder.documentElement = el;
      if (!selfClosing) stack.push(el);
      continue;
    }
    if (stack.length > 0) {
      stack[stack.length - 1].appendChild(new FakeText(token, doc));
    }
  }
  return holder;
}

function fakeClock() {
  return {
    time: 0,
    intervals: [],
    now() { return this.time; },
    setInterval(fn, ms) { this.intervals.push({ fn, ms }); return this.intervals.length; },
    clearInterval() {},
  };
}

/* A fetch the test answers by hand: one entry per call, in order. */
function fakeFetch() {
  const calls = [];
  return {
    calls,
    fetch(url, opts) {
      return new Promise((resolvePromise) => { calls.push({ url, opts, resolve: resolvePromise }); });
    },
  };
}

function answer(fetcher, index, status, body) {
  const call = fetcher.calls[index];
  assert.ok(call, "fetch call #" + index + " was made");
  call.resolve({ ok: status >= 200 && status < 300, status, text: async () => body });
}

/** Let the card's promise chain (and the card's own microtasks) run. */
function flush() {
  return new Promise((done) => setImmediate(done));
}

function boot(opts) {
  const options = opts || {};
  const host = new FakeEl("div");
  const clock = fakeClock();
  const doc = fakeDocument();
  const sandbox = { console, document: doc };
  sandbox.window = sandbox;
  if (options.fetch) sandbox.fetch = options.fetch;
  sandbox.DOMParser = function FakeDOMParser() {
    this.parseFromString = (text) => parseXml(text, doc);
  };
  vm.createContext(sandbox);
  new vm.Script(SESSION_SRC, { filename: "session.cjs" }).runInContext(sandbox);
  new vm.Script(FIGURE_SRC, { filename: "figure.cjs" }).runInContext(sandbox);
  new vm.Script(CARD_SRC, { filename: "learn-card.js" }).runInContext(sandbox);
  return { host, clock, sandbox, doc };
}

function mountCard(booted, entry, over) {
  return booted.sandbox.RambleLearnCard.mount(booted.host, {
    entry,
    vocab: VOCAB,
    parts: ART_PARTS,
    library: [entry],
    storage: null,
    clock: booted.clock,
    copy: {},
    reducedMotion: true,
    ...(over || {}),
  });
}

function allByRole(host, role) {
  const found = [];
  const queue = host.children.slice();
  while (queue.length > 0) {
    const node = queue.shift();
    if (node.getAttribute("data-role") === role) found.push(node);
    if (node.children.length > 0) queue.push(...node.children);
  }
  return found;
}

function byRole(host, role) {
  const all = allByRole(host, role);
  return all.length > 0 ? all[0] : null;
}

function figureNode(booted) { return byRole(booted.host, "figure"); }
function artNode(booted) { return byRole(booted.host, "art"); }

/** Every element under one node, the node itself included. */
function elementsUnder(node) {
  const out = [];
  const queue = [node];
  while (queue.length > 0) {
    const at = queue.shift();
    if (!at) continue;
    if (at.nodeType === 1) out.push(at);
    if (at.children && at.children.length > 0) queue.push(...at.children);
  }
  return out;
}

/** The drawing up right now, or null. */
function shownSvg(booted) {
  const layer = artNode(booted);
  return layer && layer.children.length > 0 ? layer.children[0] : null;
}

function pathWithId(root, id) {
  return elementsUnder(root).find((node) => node.tagName === "PATH" && node.getAttribute("id") === id) || null;
}

/** The path drawing one vocabulary part, found by its data-vocab (the way the
 * card itself identifies a part). */
function pathForVocab(root, vocabId) {
  return elementsUnder(root).find((node) => node.tagName === "PATH"
    && node.getAttribute("data-vocab") === vocabId) || null;
}

/* A layer group, marked by its id (the pipeline's shape) or, for a drawing made
 * before it, by data-layer. */
function layerGroup(root, layer) {
  return elementsUnder(root).find((node) => node.getAttribute("id") === layer
    || node.getAttribute("data-layer") === layer) || null;
}

/* The ids that are layer names or the body outline, which the card's own copy
 * legitimately shares words with, so a test does not read them as art words. */
const LAYER_OR_OUTLINE = new Set([...LAYER_IDS, OUTLINE_ID]);

/** The words in one art file that must never be read off it: its structures'
 * own ids, and the atlas names in its data-part attributes. */
function artOnlyWords(text) {
  const ids = [];
  const names = [];
  for (const match of String(text).matchAll(/\sid\s*=\s*"([^"]*)"/g)) {
    const id = match[1];
    if (LAYER_OR_OUTLINE.has(id) || VOCAB_IDS.has(id)) continue;
    ids.push(id);
  }
  for (const match of String(text).matchAll(/\sdata-part\s*=\s*"([^"]*)"/g)) {
    if (match[1] !== "") names.push(match[1]);
  }
  return { ids, names };
}

/** Every element of the card that is NOT part of the drawing: what a reader,
 * or their screen reader, can actually meet. */
function cardElements(booted) {
  const art = artNode(booted);
  const out = [];
  const queue = [booted.host];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) continue;
    /* The drawing and everything under it: hidden from assistive tech, never
     * read for a word. */
    if (node === art) continue;
    if (node.nodeType === 1) out.push(node);
    if (node.children && node.children.length > 0) queue.push(...node.children);
  }
  return out;
}

/** The strings the card may say, and only these: the anatomy vocabulary's own
 * approved names, the card's fixed copy, and the entry's own words. */
function approvedStrings(entry) {
  const approved = new Set();
  for (const record of VOCAB) {
    if (typeof record.name === "string") approved.add(record.name);
    if (typeof record.anatomical === "string") approved.add(record.anatomical);
  }
  for (const label of ["Skeleton", "Muscles", "Nerves", "Labels", "See the anatomy", "Back"]) {
    approved.add(label);
  }
  for (const step of Array.isArray(entry.steps) ? entry.steps : []) {
    approved.add(typeof step === "string" ? step : String(step.text || ""));
  }
  for (const record of Array.isArray(entry.anatomy) ? entry.anatomy : []) {
    if (typeof record.why === "string") approved.add(record.why);
  }
  return approved;
}

/** The attributes that carry words a reader or a screen reader can meet. */
const SPOKEN_ATTRS = ["aria-label", "aria-description", "aria-roledescription", "aria-placeholder",
  "title", "alt", "placeholder"];

test("card: the art is asked for when the card opens, and the stick figure holds until it arrives", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  const card = mountCard(booted, SQUAT);
  assert.ok(card);

  assert.equal(fetcher.calls.length, 1, "one request, for the position the card opens on");
  assert.equal(fetcher.calls[0].url, "/api/ramble/moves/art/body-squat/0.svg");
  assert.equal(fetcher.calls[0].opts.credentials, "same-origin");
  assert.equal(fetcher.calls[0].opts.headers.Accept, "image/svg+xml", "the route's own content type is asked for");

  assert.equal(figureNode(booted).hasAttribute("hidden"), false, "the stick figure is up while the art is in the air");
  assert.ok(figureNode(booted).innerHTML.includes("<svg"), "and it really drew something");
  assert.equal(artNode(booted).children.length, 0, "the art layer is empty");

  answer(fetcher, 0, 200, FIXTURE_SQUAT_0);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg, "the drawing is up");
  assert.equal(svg.tagName, "SVG");
  assert.equal(svg.getAttribute("aria-hidden"), "true",
    "the drawing is ornament: the card's own approved words are the accessible content");
  assert.equal(figureNode(booted).getAttribute("hidden"), "hidden", "the stick figure steps aside");
  assert.ok(pathForVocab(artNode(booted), "quadriceps"), "the drawing's own parts are there");
});

test("card: no art (a 404, a failed request, or no fetch at all) leaves the stick figure", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT);
  answer(fetcher, 0, 404, "Not found");
  await flush();
  assert.equal(artNode(booted).children.length, 0, "a 404 is no art");
  assert.equal(figureNode(booted).hasAttribute("hidden"), false, "and the stick figure stays");

  const failing = boot({ fetch: () => Promise.reject(new Error("offline")) });
  mountCard(failing, SQUAT);
  await flush();
  assert.equal(artNode(failing).children.length, 0, "a failed request is no art");
  assert.equal(figureNode(failing).hasAttribute("hidden"), false);

  const bare = boot();
  const card = mountCard(bare, SQUAT);
  assert.ok(card, "a page with no fetch still mounts the card");
  assert.equal(artNode(bare).children.length, 0, "and asks nothing");
  assert.equal(figureNode(bare).hasAttribute("hidden"), false, "and draws the stick figure");
});

test("card: a body that is not an svg, or far too long, is no art either", async () => {
  const wrong = fakeFetch();
  const booted = boot({ fetch: wrong.fetch });
  mountCard(booted, SQUAT);
  answer(wrong, 0, 200, "<html><body>not a drawing</body></html>");
  await flush();
  assert.equal(artNode(booted).children.length, 0, "an html body mounts nothing");
  assert.equal(figureNode(booted).hasAttribute("hidden"), false);

  const huge = fakeFetch();
  const other = boot({ fetch: huge.fetch });
  mountCard(other, SQUAT);
  answer(huge, 0, 200, "<svg>" + "x".repeat(700001) + "</svg>");
  await flush();
  assert.equal(artNode(other).children.length, 0, "a body longer than the cap is never parsed");
  assert.equal(figureNode(other).hasAttribute("hidden"), false);
});

test("card: each step asks for its own key position, once", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT);
  answer(fetcher, 0, 200, FIXTURE_SQUAT_0);
  await flush();
  assert.equal(fetcher.calls.length, 1);

  const steps = allByRole(booted.host, "step");
  assert.equal(steps.length, SQUAT.steps.length);
  /* Step 2 holds key position 1. */
  steps[1].click();
  await flush();
  assert.equal(fetcher.calls.length, 2, "a new position is a new request");
  assert.equal(fetcher.calls[1].url, "/api/ramble/moves/art/body-squat/1.svg");

  /* Step 3 holds the same position again: no second request. */
  steps[2].click();
  await flush();
  assert.equal(fetcher.calls.length, 2, "the position already in the air is not asked again");

  /* And back to position 0, already fetched: still no new request. */
  steps[0].click();
  await flush();
  assert.equal(fetcher.calls.length, 2, "a position already cached is not asked again");
});

test("card: reduced motion swaps the drawing, with no transform and no fade", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, FIXTURE_SQUAT_0);
  await flush();

  const first = shownSvg(booted);
  for (const node of elementsUnder(first)) {
    assert.equal(node.hasAttribute("transform"), false, "nothing is moved on a swap");
  }
  assert.equal(first.getAttribute("opacity"), "1", "and nothing fades");

  allByRole(booted.host, "step")[1].click();
  answer(fetcher, 1, 200, FIXTURE_SQUAT_1);
  await flush();

  assert.equal(artNode(booted).children.length, 1, "the old drawing is gone at once");
  const second = shownSvg(booted);
  assert.notEqual(second, first, "the new one is up");
  assert.equal(second.getAttribute("opacity"), "1");
  for (const node of elementsUnder(second)) {
    assert.equal(node.hasAttribute("transform"), false, "the swap moves nothing");
  }
});

test("card: with motion, a one-segment part is moved with its segment and the rest cross-fades", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: false });
  answer(fetcher, 0, 200, FIXTURE_SQUAT_0);
  await flush();

  const tweenSeconds = Number((CARD_SRC.match(/var TWEEN_SECONDS = ([0-9.]+);/) || [])[1]);
  assert.ok(Number.isFinite(tweenSeconds) && tweenSeconds > 0);

  allByRole(booted.host, "step")[1].click();
  answer(fetcher, 1, 200, FIXTURE_SQUAT_1);
  await flush();

  assert.equal(artNode(booted).children.length, 2, "the drawing it replaces is still up, fading out");

  const advance = (seconds) => {
    booted.clock.time += Math.round(seconds * 1000);
    booted.clock.intervals[booted.clock.intervals.length - 1].fn();
  };
  advance(tweenSeconds / 3);

  const arriving = artNode(booted).children[1];
  const leaving = artNode(booted).children[0];
  assert.ok(Number(arriving.getAttribute("opacity")) > 0 && Number(arriving.getAttribute("opacity")) < 1,
    "the arriving drawing fades in");
  assert.ok(Number(leaving.getAttribute("opacity")) > 0 && Number(leaving.getAttribute("opacity")) < 1,
    "and the one it replaces fades out");

  const rigid = pathForVocab(arriving, "quadriceps");
  assert.match(String(rigid.getAttribute("transform")),
    /^translate\(-?[\d.]+ -?[\d.]+\) rotate\(-?[\d.]+\) translate\(-?[\d.]+ -?[\d.]+\)$/,
    "a part the vocabulary pins to one segment is carried by that segment");
  /* The kneecap spans two segments, so it cannot be carried by either: it is
   * part of what fades instead. */
  assert.equal(pathForVocab(arriving, "patella").hasAttribute("transform"), false,
    "a two-segment part is not moved");
  /* Nor is the skin, which is not a vocabulary part at all. */
  const skin = layerGroup(arriving, "skin");
  assert.equal(skin.children[0].hasAttribute("transform"), false, "the skin cross-fades");

  advance(tweenSeconds);
  assert.equal(artNode(booted).children.length, 1, "the finished fade leaves one drawing");
  assert.equal(shownSvg(booted).getAttribute("opacity"), "1", "fully up");
});

test("card: the chips show and hide the art's own layer groups", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, FIXTURE_SQUAT_0);
  await flush();

  const svg = shownSvg(booted);
  assert.equal(layerGroup(svg, "skin").hasAttribute("display"), false, "skin has no chip, so it always stays");
  assert.equal(layerGroup(svg, "muscles").hasAttribute("display"), false, "Muscles is on by default");
  assert.equal(layerGroup(svg, "skeleton").getAttribute("display"), "none", "Skeleton is off by default");
  assert.equal(layerGroup(svg, "nerves").getAttribute("display"), "none", "Nerves is off by default");

  const chips = allByRole(booted.host, "chip");
  chips[0].click(); // Skeleton on
  chips[1].click(); // Muscles off
  assert.equal(layerGroup(svg, "skeleton").hasAttribute("display"), false, "the skeleton layer is drawn now");
  assert.equal(layerGroup(svg, "muscles").getAttribute("display"), "none", "and the muscles layer is hidden");
  assert.equal(layerGroup(svg, "skin").hasAttribute("display"), false, "skin still stays");
});

test("card: the cut-down drops anything that could run or load, and keeps the drawing", async () => {
  const hostile = [
    "<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"steal()\">",
    "<script>alert(1)</script>",
    "<foreignObject><div>no</div></foreignObject>",
    "<style>*{display:none}</style>",
    "<use href=\"#x\"/>",
    "<a xlink:href=\"https://example.test/\"><path d=\"M0 0 L1 1\"/></a>",
    "<image href=\"https://example.test/a.png\"/>",
    "<g data-layer=\"muscles\" onclick=\"steal()\" fill=\"url(https://example.test/p.svg#g)\">",
    "<path id=\"quadriceps--FJ4001\" data-vocab=\"quadriceps\" d=\"M -3 2 L 3 2 L 3 22 L -3 22 Z\" onmouseover=\"steal()\"/>",
    "</g>",
    "<metadata>Anatomy art based on BodyParts3D.</metadata>",
    "</svg>",
  ].join("");
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, hostile);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg, "the drawing itself still comes through");
  const nodes = elementsUnder(svg);
  for (const node of nodes) {
    const name = String(node.tagName).toLowerCase();
    assert.ok(SAFE_ELEMENTS.includes(name), "only a drawable element is kept, not " + name);
    for (const attr of node.attributes) {
      assert.equal(/^on/i.test(attr.name), false, "no event handler survives: " + attr.name);
      assert.equal(["href", "xlink:href"].includes(String(attr.name).toLowerCase()), false,
        "no link survives: " + attr.name);
      assert.equal(/url\s*\(/i.test(attr.value), false, "no external url() survives: " + attr.value);
      assert.equal(/javascript:|data:/i.test(attr.value), false, "no script or data URL survives");
    }
  }
  /* The vocabulary part that was in there is still drawn, with its own shape. */
  const quad = pathForVocab(svg, "quadriceps");
  assert.ok(quad, "the real part is kept");
  assert.equal(quad.getAttribute("d"), "M -3 2 L 3 2 L 3 22 L -3 22 Z");
});

test("card: a CSS escape, a data: value and a javascript: value in a paint attribute are dropped", async () => {
  const hostile = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">`,
    /* Both CSS escape forms of url(): each of these tokenises as url( in a browser. */
    `<g data-layer="muscles" fill="\\75 rl(https://example.test/p.svg#g)" stroke="u\\72l(\\64 ata:image/svg+xml;base64,AAAA)">`,
    `<path id="quadriceps--FJ4001" data-vocab="quadriceps" d="M 0 0 L 1 1" fill="#aabbcc" stroke="url(#grad1)"/>`,
    `<path d="M 0 0 L 2 2" fill="data:image/svg+xml;base64,AAAA" stroke="javascript:steal()"/>`,
    `<path d="M 0 0 L 3 3" style="fill:url(https://example.test/a.svg#g)"/>`,
    `</g>`,
    `</svg>`,
  ].join("");
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, hostile);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg, "the drawing itself still comes through");
  const paths = elementsUnder(svg).filter((node) => node.tagName === "PATH");

  const group = layerGroup(svg, "muscles");
  assert.ok(group, "the layer group is kept");
  assert.equal(group.hasAttribute("fill"), false, "an escaped url() is not a paint");
  assert.equal(group.hasAttribute("stroke"), false, "and neither is the escaped data: form");

  const quad = pathForVocab(svg, "quadriceps");
  assert.ok(quad, "the part is drawn");
  assert.equal(quad.getAttribute("fill"), "#aabbcc", "a hex colour is kept");
  assert.equal(quad.getAttribute("stroke"), "url(#grad1)", "and this file's own gradient is kept");

  const bare = paths.find((node) => node.getAttribute("d") === "M 0 0 L 2 2");
  assert.ok(bare);
  assert.equal(bare.hasAttribute("fill"), false, "a data: value is not a colour");
  assert.equal(bare.hasAttribute("stroke"), false, "a javascript: value is not a colour");

  const styled = paths.find((node) => node.getAttribute("d") === "M 0 0 L 3 3");
  assert.ok(styled);
  assert.equal(styled.hasAttribute("style"), false, "no style attribute is kept at all");

  for (const node of elementsUnder(svg)) {
    for (const attr of node.attributes) {
      assert.equal(attr.value.includes("\\"), false, "no kept value carries a CSS escape: " + attr.name);
    }
  }
});

test("card: an id survives only as a layer name, the body outline, a vocabulary id, or a structure's <vocab-id>--FJ<digits>[M]", async () => {
  const text = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">`,
    `<g id="skin">`,
    `<path id="skin-outline" data-vocab="skin" d="M 0 0 L 1 1"/>`,
    `<path id="quadriceps--FJ4001" data-vocab="quadriceps" d="M 0 0 L 2 2"/>`,
    `<path id="back-extensors--FJ1545M" data-vocab="back-extensors" d="M 0 0 L 3 3"/>`,
    `<path id="quadriceps" data-vocab="quadriceps" d="M 0 0 L 4 4"/>`,
    `<path id="document" d="M 0 0 L 5 5"/>`,
    `<path id="constructor" d="M 0 0 L 6 6"/>`,
    `<path id="no-such-part--FJ7" d="M 0 0 L 7 7"/>`,
    `<path id="femur--FJ1234567" d="M 0 0 L 8 8"/>`,
    `<path id="quadriceps--FJ4001X" d="M 0 0 L 9 9"/>`,
    `</g>`,
    `</svg>`,
  ].join("");
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, text);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg);
  const group = layerGroup(svg, "skin");
  assert.ok(group);
  assert.equal(group.getAttribute("id"), "skin", "a layer group keeps its own id");
  assert.ok(pathWithId(svg, "skin-outline"), "the body outline keeps its id");
  assert.ok(pathWithId(svg, "quadriceps--FJ4001"), "a structure keeps its pipeline id");
  assert.ok(pathWithId(svg, "back-extensors--FJ1545M"),
    "and so does one whose atlas figure carries the trailing M");
  assert.ok(pathWithId(svg, "quadriceps"),
    "a bare vocabulary id is kept: that is how the pipeline names a nerve path");
  const dropped = [
    ["M 0 0 L 5 5", "document"],
    ["M 0 0 L 6 6", "constructor"],
    ["M 0 0 L 7 7", "no-such-part--FJ7"],
    ["M 0 0 L 8 8", "femur--FJ1234567"],
    ["M 0 0 L 9 9", "quadriceps--FJ4001X"],
  ];
  for (const [d, id] of dropped) {
    const node = elementsUnder(svg).find((one) => one.tagName === "PATH" && one.getAttribute("d") === d);
    assert.ok(node, "the shape is drawn");
    assert.equal(node.hasAttribute("id"), false, "an id the card does not keep is dropped: " + id);
  }
  const keptIds = ["skin", "skin-outline", "quadriceps--FJ4001", "back-extensors--FJ1545M", "quadriceps"];
  for (const node of elementsUnder(svg)) {
    const id = node.getAttribute("id");
    if (id !== null) {
      assert.ok(keptIds.includes(id), "only a kept id survives: " + id);
    }
  }
});

test("card: the pipeline's format survives the scrub whole, and a planted bad id, data-vocab and class are dropped", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, FIXTURE_PIPELINE);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg, "the drawing is up");

  /* The four layer groups, each marked by its own id, and every one kept. */
  for (const layer of LAYER_IDS) {
    const group = layerGroup(svg, layer);
    assert.ok(group, "the " + layer + " layer group is kept");
    assert.equal(group.getAttribute("id"), layer, "its layer id is kept");
  }
  assert.equal(layerGroup(svg, "skin").getAttribute("opacity"), "0.35",
    "an opacity in range is kept");

  /* The body outline, with its own id and its data-vocab word. */
  const outline = pathWithId(svg, "skin-outline");
  assert.ok(outline, "the outline's id is kept");
  assert.equal(outline.getAttribute("data-vocab"), "skin", "the outline's data-vocab is kept");

  /* The three structures: pipeline id, vocabulary id and atlas name all kept. */
  const structures = [
    ["radius--FJ3277", "radius", "radius"],
    ["quadriceps--FJ3364", "quadriceps", "rectus femoris"],
    ["sciatic-nerve--FJ3365", "sciatic-nerve", "sciatic nerve (right)"],
  ];
  for (const [id, vocab, part] of structures) {
    const node = pathWithId(svg, id);
    assert.ok(node, "a structure keeps its id: " + id);
    assert.equal(node.getAttribute("data-vocab"), vocab, "and its data-vocab: " + vocab);
    assert.equal(node.getAttribute("data-part"), part, "and its data-part: " + part);
  }
  assert.equal(pathWithId(svg, "quadriceps--FJ3364").getAttribute("class"), "far",
    "the far-side token is kept");
  assert.equal(pathWithId(svg, "radius--FJ3277").hasAttribute("class"), false,
    "a path with no class keeps none");

  /* The drawing's own words: its <title> is gone (a root <title> is a hover
   * tooltip, and both it and <desc> would be an accessible name built from art
   * text), while the <metadata> credit line stays as words on the node that
   * nothing reads and nothing draws. */
  assert.equal(elementsUnder(svg).some((one) => one.tagName === "TITLE"), false,
    "the file's <title> never reaches the page");
  const meta = elementsUnder(svg).find((one) => one.tagName === "METADATA");
  assert.ok(meta, "the metadata line (the credit) is kept on the node");
  assert.equal(meta.childNodes.length, 1, "METADATA keeps its text");
  assert.equal(meta.childNodes[0].nodeType, 3, "METADATA holds text, never markup");

  /* Now plant the values the scrub exists to refuse, beside a good part. */
  const tampered = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 2 2">`,
    `<g id="muscles">`,
    `<path id="quadriceps--FJ3364" data-vocab="quadriceps" data-part="rectus femoris" class="far" d="M 0 0 L 1 1"/>`,
    `<path id="not-a-structure" data-vocab="no-such-part" data-part="tarsal;bone" class="near" d="M 0 0 L 2 2"/>`,
    `<path id="radius" data-vocab="radius" data-part="radius" d="M 0 0 L 3 3"/>`,
    `</g>`,
    `</svg>`,
  ].join("");
  const second = fakeFetch();
  const other = boot({ fetch: second.fetch });
  mountCard(other, SQUAT, { reducedMotion: true });
  answer(second, 0, 200, tampered);
  await flush();

  const drawn = shownSvg(other);
  assert.ok(drawn, "the drawing still comes through");
  const bad = elementsUnder(drawn).find((one) => one.tagName === "PATH" && one.getAttribute("d") === "M 0 0 L 2 2");
  assert.ok(bad, "the shape is drawn");
  assert.equal(bad.hasAttribute("id"), false, "a planted bad id is dropped");
  assert.equal(bad.hasAttribute("data-vocab"), false, "a planted bad data-vocab is dropped");
  assert.equal(bad.hasAttribute("data-part"), false, "a planted bad data-part is dropped");
  assert.equal(bad.hasAttribute("class"), false, "a planted bad class is dropped");

  /* A bare vocabulary id is the pipeline's nerve-path shape, so it is kept. */
  const bare = elementsUnder(drawn).find((one) => one.tagName === "PATH" && one.getAttribute("d") === "M 0 0 L 3 3");
  assert.ok(bare, "the shape is drawn");
  assert.equal(bare.getAttribute("id"), "radius", "a bare vocabulary id is kept");
  assert.equal(bare.getAttribute("data-vocab"), "radius", "and its data-vocab names it");

  const good = pathWithId(drawn, "quadriceps--FJ3364");
  assert.ok(good, "the good part beside them keeps its id");
  assert.equal(good.getAttribute("class"), "far", "and the one class token");
  assert.equal(good.getAttribute("data-vocab"), "quadriceps", "and its vocabulary id");
});

test("card: a namespaced attribute and an entity in text are both handled safely", async () => {
  const text = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">`,
    `<metadata>Body &amp; bone &lt;script&gt;alert(1)&lt;/script&gt;</metadata>`,
    `<g data-layer="muscles">`,
    `<path id="quadriceps--FJ4001" data-vocab="quadriceps" xlink:href="https://example.test/" d="M 0 0 L 1 1"/>`,
    `</g>`,
    `</svg>`,
  ].join("");
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, text);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg);
  const quad = pathForVocab(svg, "quadriceps");
  assert.ok(quad, "the part is drawn");
  assert.equal(quad.hasAttribute("xlink:href"), false, "no keep list carries a namespaced name");
  assert.equal(quad.getAttribute("d"), "M 0 0 L 1 1", "and its own shape is kept");

  const meta = elementsUnder(svg).find((node) => node.tagName === "METADATA");
  assert.ok(meta, "the credit line's element is kept");
  assert.equal(meta.children.length, 0, "words only: no element child survives");
  assert.equal(meta.childNodes.length, 1, "the text stays one text node");
  assert.equal(meta.childNodes[0].nodeType, 3, "an entity never becomes markup");
  assert.equal(elementsUnder(svg).some((node) => String(node.tagName).toUpperCase() === "SCRIPT"), false,
    "the escaped tag in the text is text, not an element");
});

test("card: a response that lands after the card is gone paints nothing", async () => {
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  const card = mountCard(booted, SQUAT);
  card.destroy();
  answer(fetcher, 0, 200, FIXTURE_SQUAT_0);
  await flush();
  assert.equal(booted.host.children.length, 0, "the host stays empty");
});

test("card: an art-only part is drawn as the record it replaces, and one that replaces none is never carried", async () => {
  const drawing = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">`,
    `<g id="skeleton">`,
    `<path id="cervical-spine--FJ1" data-vocab="cervical-spine" d="M 0 0 L 1 1"/>`,
    `<path id="vertebra-c3--FJ2" data-vocab="vertebra-c3" d="M 0 0 L 2 2"/>`,
    `<path id="teeth--FJ3" data-vocab="teeth" d="M 0 0 L 3 3"/>`,
    `<path id="hyoid-bone--FJ4" data-vocab="hyoid-bone" d="M 0 0 L 4 4"/>`,
    `<path id="rib-5" data-vocab="rib-5" d="M 0 0 L 5 5"/>`,
    `<path id="no-such-part--FJ6" data-vocab="no-such-part" d="M 0 0 L 6 6"/>`,
    `</g>`,
    `</svg>`,
  ].join("");

  /* With motion, so a rigid part is carried by its segment from one key position
   * to the next. The second position is drawn by the same shapes. */
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: false });
  answer(fetcher, 0, 200, drawing);
  await flush();

  allByRole(booted.host, "step")[1].click();
  answer(fetcher, 1, 200, drawing);
  await flush();

  const tweenSeconds = Number((CARD_SRC.match(/var TWEEN_SECONDS = ([0-9.]+);/) || [])[1]);
  booted.clock.time += Math.round((tweenSeconds / 3) * 1000);
  booted.clock.intervals[booted.clock.intervals.length - 1].fn();

  const arriving = artNode(booted).children[artNode(booted).children.length - 1];
  assert.ok(arriving, "the arriving drawing is up");

  /* A part the vocabulary names, and the art-only one drawn inside it, are
   * carried by the very same segment. */
  const cervical = pathForVocab(arriving, "cervical-spine");
  const vertebra = pathForVocab(arriving, "vertebra-c3");
  assert.ok(cervical, "the spine record's own part is drawn");
  assert.ok(vertebra, "and so is the vertebra that replaces it");
  assert.equal(vertebra.getAttribute("id"), "vertebra-c3--FJ2", "the art-only id is kept as the pipeline wrote it");
  assert.match(String(cervical.getAttribute("transform")), /^translate\(/,
    "the spine record is carried by the segment it is pinned to");
  assert.equal(vertebra.getAttribute("transform"), cervical.getAttribute("transform"),
    "a vertebra drawn in that record is carried by the same segment");

  /* A rib stands in for the rib cage, which is one segment too. */
  const rib = pathForVocab(arriving, "rib-5");
  assert.ok(rib, "a bare art-only id is kept");
  assert.equal(rib.getAttribute("id"), "rib-5", "as its own id");
  assert.match(String(rib.getAttribute("transform")), /^translate\(/,
    "and a rib is carried by the rib cage's segment");

  /* The tooth row stands in for the skull, whose one segment is the head: the
   * card has no joint pair for it, so the part is drawn and not carried. */
  const teeth = pathForVocab(arriving, "teeth");
  assert.ok(teeth, "the tooth row is drawn");
  assert.equal(teeth.getAttribute("id"), "teeth--FJ3", "with its own art-only id");
  assert.equal(teeth.hasAttribute("transform"), false, "a part no segment can carry is left where it is drawn");

  /* The one that replaces no record at all: drawn, never carried, never listed. */
  const hyoid = pathForVocab(arriving, "hyoid-bone");
  assert.ok(hyoid, "a part that replaces no record is still drawn");
  assert.equal(hyoid.getAttribute("id"), "hyoid-bone--FJ4", "and keeps its own id");
  assert.equal(hyoid.hasAttribute("transform"), false, "but no record's segment moves it");

  /* An id no list knows is still dropped, id and data-vocab both. */
  const unknown = elementsUnder(arriving).find((node) => node.tagName === "PATH" && node.getAttribute("d") === "M 0 0 L 6 6");
  assert.ok(unknown, "the shape is drawn");
  assert.equal(unknown.hasAttribute("id"), false, "an id no list knows is dropped");
  assert.equal(unknown.hasAttribute("data-vocab"), false, "and so is its data-vocab");
});

test("card: the pipeline's own drawing survives the scrub whole, and every part it names is one the loader knows", async () => {
  assert.deepEqual(artProblems(Buffer.from(FIXTURE_PIPELINE_V3), "pipeline-sample/v3-trimmed.svg"), [],
    "the file checks are clean on the pipeline's own output");

  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, FIXTURE_PIPELINE_V3);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg, "the drawing is up");

  /* Nothing is dropped: one drawn path out per path in. */
  const inPaths = (FIXTURE_PIPELINE_V3.match(/<path /g) || []).length;
  const outPaths = elementsUnder(svg).filter((node) => node.tagName === "PATH");
  assert.equal(inPaths, 6, "the sample draws six paths");
  assert.equal(outPaths.length, inPaths, "every one of them is drawn");

  /* Every id in the file survives: a layer group, the body outline, or a
   * structure's own id. */
  for (const match of FIXTURE_PIPELINE_V3.matchAll(/\sid\s*=\s*"([^"]*)"/g)) {
    const id = match[1];
    const kept = elementsUnder(svg).some((node) => node.getAttribute("id") === id) || Boolean(layerGroup(svg, id));
    assert.ok(kept, "the id is kept: " + id);
  }

  /* Every data-vocab names a part the loader knows: the vocabulary's, one of the
   * pipeline's own finer ids, or the body outline's word. */
  const named = [...FIXTURE_PIPELINE_V3.matchAll(/\sdata-vocab\s*=\s*"([^"]*)"/g)].map((match) => match[1]);
  assert.ok(named.length > 0, "the drawing names its parts");
  for (const value of named) {
    assert.ok(vocabValueOk(value), 'data-vocab "' + value + '" is a part the loader knows');
    assert.ok(elementsUnder(svg).some((node) => node.getAttribute("data-vocab") === value),
      "the data-vocab survives: " + value);
  }
  /* The art-only ids really are in it, and a vocabulary record does not name them. */
  assert.ok(named.includes("teeth"), "the sample draws an art-only part: the tooth row");
  assert.equal(VOCAB_IDS.has("teeth"), false, "which no vocabulary record names");
  assert.equal(ART_PART_IDS.has("teeth"), true, "only the art pipeline's own list does");

  /* The four layer groups, the outline and the nerve path come through too. */
  for (const layer of LAYER_IDS) assert.ok(layerGroup(svg, layer), "the " + layer + " group is kept");
  assert.ok(pathWithId(svg, "skin-outline"), "the body outline is kept");
  assert.ok(pathWithId(svg, "sciatic-nerve"), "the bare-id nerve path is kept");
  assert.ok(pathWithId(svg, "back-extensors--FJ1545M"), "a path whose atlas figure carries the trailing M is kept");
});

/* ---------- nothing from an art file becomes words ---------- */

test("card: the scrub takes the drawing's own words out, and the drawing is hidden from assistive tech", async () => {
  const text = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" role="img" aria-label="art words" aria-hidden="false">`,
    `<title>hover me and a browser shows this</title>`,
    `<desc>a description written in art words</desc>`,
    `<metadata>Anatomy art based on BodyParts3D.</metadata>`,
    `<g id="skeleton">`,
    `<path id="rib-7--FJ7007" data-vocab="rib-7" data-part="seventh rib" d="M 0 0 L 1 1" aria-label="seventh rib" title="seventh rib" role="img"/>`,
    `</g>`,
    `</svg>`,
  ].join("");
  const fetcher = fakeFetch();
  const booted = boot({ fetch: fetcher.fetch });
  mountCard(booted, SQUAT, { reducedMotion: true });
  answer(fetcher, 0, 200, text);
  await flush();

  const svg = shownSvg(booted);
  assert.ok(svg, "the drawing itself is up");
  const nodes = elementsUnder(svg);

  /* A <title> is a hover tooltip in a browser, and <title>/<desc> are the
   * drawing's accessible name and description: both are dropped whole. */
  assert.equal(nodes.some((node) => node.tagName === "TITLE"), false, "no <title> survives the scrub");
  assert.equal(nodes.some((node) => node.tagName === "DESC"), false, "and no <desc> either");

  /* <metadata> stays: it is where the licence line travels, and nothing reads
   * it. It is not drawn and it is not announced. */
  const meta = nodes.find((node) => node.tagName === "METADATA");
  assert.ok(meta, "the metadata line is kept on the node");
  assert.equal(meta.childNodes.length, 1, "as one text node");
  assert.equal(meta.childNodes[0].nodeType, 3, "never as markup");

  /* The root is ornament: hidden, unfocusable, and carrying no role of its own
   * (a file's own role, aria-label or aria-hidden is dropped, then ours is set). */
  assert.equal(svg.getAttribute("aria-hidden"), "true", "the drawing is hidden from assistive tech");
  assert.equal(svg.getAttribute("focusable"), "false", "and can take no focus");
  assert.equal(svg.hasAttribute("role"), false, "and is given no role that could expose it");
  assert.equal(svg.hasAttribute("aria-label"), false, "a file's aria-label is dropped");

  /* No kept node may carry a name of its own: the card's own approved words are
   * the accessible content, and nothing under the drawing speaks. */
  for (const node of nodes) {
    for (const attribute of node.attributes) {
      const name = String(attribute.name).toLowerCase();
      assert.equal(SPOKEN_ATTRS.includes(name), false, "no spoken attribute survives: " + name);
      assert.equal(name === "role", false, "no role survives");
      assert.equal(name === "tabindex", false, "nor a tabindex");
    }
  }
});

test("card: nothing from an art file is on the screen, in a tooltip or in an accessible name", async () => {
  /* The card's own rendered words, and only these: the vocabulary's approved
   * names, the card's fixed copy and the entry's own words. */
  const approved = approvedStrings(SQUAT);

  for (const [name, drawing] of [
    ["pipeline-sample/0.svg", FIXTURE_PIPELINE],
    ["pipeline-sample/v3-trimmed.svg", FIXTURE_PIPELINE_V3],
    ["body-squat/0.svg", FIXTURE_SQUAT_0],
  ]) {
    const words = artOnlyWords(drawing);
    assert.ok(words.ids.length > 0, name + " names its structures by id");
    assert.ok(words.names.length > 0, name + " carries the atlas names in data-part");

    const fetcher = fakeFetch();
    const booted = boot({ fetch: fetcher.fetch });
    mountCard(booted, SQUAT, { reducedMotion: true });
    /* Step 2 is the one the squat's anatomy record is lit on, and a lit record is
     * what draws the leader-line labels; its key position is answered with the
     * same drawing, and so is the one the card opened on. */
    allByRole(booted.host, "step")[1].click();
    answer(fetcher, 0, 200, drawing);
    answer(fetcher, 1, 200, drawing);
    await flush();
    /* Labels on, and the structures sheet open: the two places the card turns a
     * part into words. */
    allByRole(booted.host, "chip")[3].click();
    byRole(booted.host, "anatomy").click();

    const svg = shownSvg(booted);
    assert.ok(svg, name + ": the drawing is up");
    /* The file's words really are in the drawing -- hidden, never read. So the
     * checks below are looking for something that is there to leak. */
    const hidden = elementsUnder(svg).flatMap((node) => node.attributes.map((attribute) => attribute.value));
    assert.ok(words.ids.some((id) => hidden.includes(id)), name + ": the drawing's ids are on the hidden nodes");
    assert.ok(words.names.some((part) => hidden.includes(part)), name + ": and its atlas names with them");

    const problems = [];
    for (const node of cardElements(booted)) {
      const rendered = String(node.textContent || "");
      /* (1) Every word the card renders comes from an approved table. */
      if (rendered !== "" && !approved.has(rendered)) {
        problems.push("the card says " + JSON.stringify(rendered) + ", which is not an approved word");
      }
      /* (2) No art id appears in the card's text. */
      for (const id of words.ids) {
        if (rendered.toLowerCase().includes(id.toLowerCase())) problems.push("text carries the id " + id);
      }
      /* (3) No data-part name is rendered as a word. The comparison is exact
       * (case and all): the card renders a vocabulary value verbatim, so a word
       * taken from the file would arrive in the file's own spelling. */
      for (const part of words.names) {
        if (rendered.trim() === part) problems.push("text says the file's own name " + JSON.stringify(part));
      }
      /* (4) No tooltip and no accessible name carries either. */
      for (const attribute of node.attributes) {
        const attrName = String(attribute.name).toLowerCase();
        if (!SPOKEN_ATTRS.includes(attrName)) continue;
        const value = String(attribute.value).toLowerCase();
        for (const id of words.ids) {
          if (value.includes(id.toLowerCase())) problems.push(attrName + " carries the id " + id);
        }
        for (const part of words.names) {
          if (value.includes(part.toLowerCase())) problems.push(attrName + " carries the file's own name " + JSON.stringify(part));
        }
      }
    }

    /* (5) The leader-line labels the figure draws, which are markup rather than
     * nodes: only approved words may be in a <text> element. */
    const markup = String(figureNode(booted).innerHTML || "");
    assert.ok(markup.includes('data-layer="labels"'), name + ": the leader labels are drawn, so they are checked");
    const inText = (word) => {
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(">" + escaped + "<").test(markup);
    };
    for (const id of words.ids) {
      if (inText(id)) problems.push("a leader-line label says the id " + id);
    }
    for (const part of words.names) {
      if (inText(part)) problems.push("a leader-line label says the file's own name " + JSON.stringify(part));
    }

    assert.deepEqual(problems, [], name + ": no word from the file is on the card");
  }
});

test("card: an art-only part is named by the record it replaces, and one that replaces none is named nowhere", async () => {
  /* A pose whose anatomy names art-only ids: a vertebra that stands in for the
   * cervical spine, a rib for the rib cage, and the hyoid bone, which stands in
   * for no record at all. */
  const entry = {
    id: "fixture-art-labels",
    kind: "pose",
    title: "Fixture pose",
    pose: SQUAT.poses[0],
    steps: [{ text: "Hold here", at: 0 }],
    anatomy: [{
      at: 0,
      working: [],
      lengthening: [],
      main: "vertebra-c3",
      bones: ["rib-5", "hyoid-bone"],
      nerves: [],
      arrows: [],
      why: "A fixture line about the parts.",
    }],
  };

  const booted = boot();
  const card = mountCard(booted, entry, { library: [entry] });
  assert.ok(card);

  /* Labels on: the leader lines are where a part becomes a word beside the figure. */
  allByRole(booted.host, "chip")[3].click();
  const markup = String(figureNode(booted).innerHTML || "");
  assert.ok(markup.includes('data-layer="labels"'), "the labels are drawn");
  /* The vertebra's label is the record it replaces -- the cervical spine's own
   * approved name -- never its own id and never a word from a drawing. */
  assert.ok(markup.includes(">" + VOCAB.find((one) => one.id === "cervical-spine").name + "<"),
    "an art-only part is labelled with the name of the record it replaces");
  for (const word of ["vertebra-c3", "hyoid", "rib-5", "rib", "vertebra"]) {
    assert.equal(markup.toLowerCase().includes(">" + word.toLowerCase() + "<"), false,
      "no label says " + word);
  }

  /* The structures sheet: the rib is listed as the rib cage, and the hyoid bone
   * -- which replaces no record -- is not listed at all. */
  byRole(booted.host, "anatomy").click();
  const names = allByRole(booted.host, "structure-name").map((one) => one.textContent);
  assert.deepEqual(names, [VOCAB.find((one) => one.id === "rib-cage").name],
    "the rib is listed as the record it replaces, and the hyoid bone is not listed");
  const anatomical = allByRole(booted.host, "structure-anatomical").map((one) => one.textContent);
  assert.deepEqual(anatomical, [VOCAB.find((one) => one.id === "rib-cage").anatomical]);

  /* And nowhere on the card is any art-only id a word. */
  for (const node of cardElements(booted)) {
    const rendered = String(node.textContent || "").toLowerCase();
    for (const id of ["vertebra-c3", "rib-5", "hyoid-bone"]) {
      assert.equal(rendered.includes(id), false, "the card never says the id " + id);
    }
  }
});