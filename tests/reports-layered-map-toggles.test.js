// The layered map's layer switches (Task 5): CSS only, no script, on the two pages that show a run's
// drawing — the recipient view (`reports/recipient-view.js`) and the owner's run page
// (`dashboard/panels/report-run/`).
//
// Harness: the two builders called directly with synthetic stored markup and a `readAsset` over a Map (the
// recipient view), plus the owner page's own `frameDocument` / `loadLayeredMapBlocks` with a fake
// artifacts runtime. The drawings are SYNTHETIC (`Zone A`, `District 1`), and the SVG shape is the one
// `blocks/present/layered-map.js` writes: one `<g class="lm-layer" data-layer="<n>">` per layer, each with
// its own label as the group's `<title>` first child, pins last.
//
// What is pinned here:
//   - ONLY a layered map's own asset is inlined as `<svg>`; every other image keeps today's `<img>`;
//   - the stored SVG is re-checked before one byte of it becomes markup: a forbidden construct — or ANY
//     `<style>`, because an inline SVG's sheet applies to the whole page — falls back to `<img>`;
//   - one checkbox per layer, its label the drawing's own title, escaped;
//   - the CSPs are unchanged (both pages already allow inline style; neither gains a script);
//   - the email path carries none of this (no switch, no heading, no inline SVG).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A scratch Crow home, so nothing a module resolves at import time can touch a real one.
const root = mkdtempSync(join(tmpdir(), "reports-layered-map-toggles-"));
process.env.CROW_HOME = join(root, "home");
process.env.CROW_DATA_DIR = join(root, "master");
delete process.env.CROW_DB_PATH;

const {
  LAYER_SWITCHES_HEADING, buildLayeredMapBlock, layerSwitchesOf, rebuildLayeredSvg, svgInlineRefusal,
} = await import("../servers/gateway/reports/layered-map-inline.js");
const { canonicalJson } = await import("../servers/gateway/reports/recipe-hash.js");
const { ensureKey, macToken } = await import("../servers/shared/token-mac.js");
const { buildRecipientView, RECIPIENT_DOC_CSS, VIEW_CSS } = await import("../servers/gateway/reports/recipient-view.js");
const { FRAME_CSP, frameDocument } = await import("../servers/gateway/dashboard/panels/report-run/html.js");
const { drawSvg } = await import("../servers/gateway/reports/blocks/present/layered-map.js");
const { loadLayeredMapBlocks } = await import("../servers/gateway/dashboard/panels/report-run/data.js");
const { BASE_CSP, FORM_CSP } = await import("../scripts/artifact-public/server.mjs");
const { defaultLayout } = await import("../servers/gateway/reports/email/default-layout.js");

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------------------- fixtures */

/** XML text escaping, as the block's `escXml` writes it (the layer titles travel through it). */
function escXml(value) {
  return String(value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** A drawing in exactly the shape the layered map block writes one. */
function layeredSvg({ layers = [{ index: "0", label: "Zone A" }, { index: "1", label: "District 1" }], extra = "" } = {}) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400"'
    + ' role="img" aria-label="Search area"><title>Search area</title>'
    + '<rect x="0" y="0" width="640" height="400" fill="#ffffff"/>'
    + layers.map((layer) => `<g class="lm-layer" data-layer="${layer.index}"><title>${escXml(layer.label)}</title>`
      + '<path d="M10,10L20,10L20,20L10,20Z" fill="none" stroke="#33414f" stroke-width="0.8"/></g>').join("")
    + '<g class="lm-pins"><path class="lm-pin lm-pin-new" d="M100,100L110,120L90,120Z" fill="#1d1d1f"/></g>'
    + `${extra}</svg>`;
}

/** The bytes of a tiny (never decoded) PNG: only the magic matters to the fallback path. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

/** An asset reader over a plain Map — the shape `loadVersionForView` hands the view builder. */
function assetsOf(entries) {
  const files = new Map(Object.entries(entries));
  return async (path) => files.get(path) ?? null;
}

/** A stored page in the shape bundles/artifacts/server/render.js writes one. */
function storedDoc(body) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + `<title>Weekly listings</title><style>${RECIPIENT_DOC_CSS}</style></head>`
    + `<body><main>\n<div class="blk" id="b1">\n${body}\n</div>\n</main></body></html>`;
}

/** The markdown image paragraph the renderer writes for `![…](layered-map-….png)`. */
const mapParagraph = (name = "layered-map-m1.png", alt = "Search area") => `<p><img src="${name}" alt="${alt}"></p>`;

/** A chart block, so a test can prove a NON-layered image keeps today's data-URI `<img>`. */
const chartBlock = '<figure class="spec"><img src="__render/b1.svg" alt="Chart"></figure>';

/** All the `<style>` element bodies of a produced page, in document order. */
function styleSheets(html) {
  return [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]);
}

/** `sha256` hex, the way `mail-seal.js` digests a version's manifest. */
function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

/**
 * One run's `report:mail` record, sealed exactly the way the run engine seals it (`reports/mail-seal.js`):
 * the fields the record covers plus its MAC. A version and its three digests come together, so all three
 * are written; a run's own seal names the version it wrote and the sha256 of that version's `files_json`,
 * which is the only field the run page's switch path reads.
 */
function sealedRunRecord({
  reportId = "rep-1", runId = "run-1", artifactId = "art-1", n = 2,
  filesJson = "[]", markdown = "", linksJson = "[]",
} = {}) {
  // The key the MACs live under, created in this test's own scratch Crow home.
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const fields = {
    v: 2,
    reportId,
    runId,
    trigger: "manual",
    requestedBy: "owner",
    title: "Weekly listings",
    projectId: null,
    deliveryMode: "dashboard",
    commentTierDefault: "a",
    status: "ok",
    errorText: "",
    late: 0,
    artifactId,
    n,
    docSha256: sha256Hex(markdown),
    filesSha256: sha256Hex(filesJson),
    linksSha256: sha256Hex(linksJson),
  };
  return { ...fields, mac: macToken("report:mail", canonicalJson(fields)) };
}

/** A libsql-shaped client answering the one `report_state` read the run page's seal check makes. */
function sealDb(record = null) {
  const rows = record == null
    ? []
    : [{ report_id: record.reportId, key: `mail_seal:${record.runId}`, value_json: JSON.stringify(record) }];
  return {
    async execute({ sql, args = [] }) {
      if (/FROM report_state/i.test(sql)) {
        const [reportId, key] = args;
        const row = rows.find((entry) => entry.report_id === reportId && entry.key === key);
        return { rows: row ? [{ value_json: row.value_json }] : [] };
      }
      return { rows: [] };
    },
  };
}

/** Every tag of a drawing, in order: element names, attribute order and attribute values, exactly. */
function tagSequence(svg) {
  return [...String(svg).matchAll(/<\/?[a-zA-Z][^>]*>/g)].map((match) => match[0]);
}

/* ------------------------------------------------------- only a layered map's own asset is inlined */

test("a layered map's PNG paragraph becomes one checkbox per layer, the stylesheet and the inline SVG", async () => {
  const html = await buildRecipientView({
    indexHtml: storedDoc(`${mapParagraph()}\n${chartBlock}`),
    readAsset: assetsOf({
      "layered-map-m1.png": { body: PNG, contentType: "image/png" },
      "layered-map-m1.svg": { body: Buffer.from(layeredSvg()), contentType: "image/svg+xml" },
      "__render/b1.svg": {
        body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="2"/></svg>'),
        contentType: "image/svg+xml",
      },
    }),
  });

  // The switch set: the approved heading, one checkbox and label per layer, the stylesheet, the figure.
  assert.ok(html.includes(`<p class="lm-heading">Show layers:</p>`), "the EN heading, exactly");
  assert.ok(html.includes('<input type="checkbox" id="lm-m1-0" checked>'));
  assert.ok(html.includes('<input type="checkbox" id="lm-m1-1" checked>'));
  assert.ok(html.includes('<label for="lm-m1-0">Zone A</label>'), "the label is the drawing's own title");
  assert.ok(html.includes('<label for="lm-m1-1">District 1</label>'));
  assert.ok(html.includes('#lm-m1-0:not(:checked) ~ figure g[data-layer="0"]{display:none}'));
  assert.ok(html.includes('#lm-m1-1:not(:checked) ~ figure g[data-layer="1"]{display:none}'));
  assert.ok(html.includes('<figure class="lm-figure"><svg '), "the drawing itself is inlined as markup");
  assert.ok(!html.includes('src="layered-map-m1.png"'), "the PNG's <img> is gone");
  assert.ok(!html.includes("<script"), "no script anywhere");

  // The checkbox comes BEFORE its figure, in the same sibling list: that is what the CSS rule needs.
  assert.ok(html.indexOf('id="lm-m1-1"') < html.indexOf('<figure class="lm-figure">'),
    "every switch is a preceding sibling of the figure");

  // A chart is not a layered map: it keeps today's data: URI `<img>` and gains no switch.
  assert.ok(html.includes('src="data:image/svg+xml;base64,'), "the chart is still an inlined <img>");
  assert.ok(html.includes('alt="Chart"'));

  // This repo's own sheets are all that is added, plus the switch rules the block carries.
  const sheets = styleSheets(html);
  assert.equal(sheets[0], RECIPIENT_DOC_CSS);
  assert.ok(sheets.includes(VIEW_CSS));
  assert.equal(sheets.filter((sheet) => sheet.includes(":not(:checked)")).length, 1,
    "exactly one generated switch sheet, and it is the block's own");
});

test("an SVG src is inlined too, and a language switch says Mostrar capas:", async () => {
  const entries = {
    "layered-map-m1.svg": { body: Buffer.from(layeredSvg()), contentType: "image/svg+xml" },
  };
  const en = await buildRecipientView({ indexHtml: storedDoc(mapParagraph("layered-map-m1.svg")), readAsset: assetsOf(entries) });
  assert.ok(en.includes('<figure class="lm-figure"><svg '), "an SVG-src image is inlined the same way");
  assert.ok(en.includes('<p class="lm-heading">Show layers:</p>'));

  const es = await buildRecipientView({
    indexHtml: storedDoc(mapParagraph("layered-map-m1.svg")), readAsset: assetsOf(entries), lang: "es",
  });
  assert.ok(es.includes('<p class="lm-heading">Mostrar capas:</p>'), "the ES heading, exactly");
  assert.equal(LAYER_SWITCHES_HEADING.es, "Mostrar capas:");
});

test("with no SVG sibling the page keeps today's <img> behaviour", async () => {
  const html = await buildRecipientView({
    indexHtml: storedDoc(mapParagraph()),
    readAsset: assetsOf({ "layered-map-m1.png": { body: PNG, contentType: "image/png" } }),
  });
  assert.ok(html.includes('src="data:image/png;base64,'), "the PNG is inlined as an <img>, as before");
  assert.ok(!html.includes("<input"), "no switch was invented");
  assert.ok(!html.includes("Show layers:"));
  assert.ok(!html.includes('class="lm-figure"'));
});

/* --------------------------------------------------- the stored SVG is re-checked, or it stays an <img> */

const FORBIDDEN_EXTRAS = [
  ["script", "<script>alert(1)</script>"],
  ["anchor", '<a href="#pins">pins</a>'],
  ["href", '<use href="https://evil.example/p.svg"/>'],
  ["xlink", '<use xlink:href="#pins"/>'],
  ["image", '<image href="#p"/>'],
  ["img", '<img src="https://evil.example/p.png">'],
  ["foreignObject", '<foreignObject><p>x</p></foreignObject>'],
  ["iframe", '<iframe src="https://evil.example/"></iframe>'],
  ["object", '<object data="https://evil.example/x"></object>'],
  ["embed", '<embed src="https://evil.example/x">'],
  ["math", "<math><mi>x</mi></math>"],
  ["link", '<link rel="stylesheet" href="https://evil.example/s.css"/>'],
  ["base", '<base href="https://evil.example/"/>'],
  ["entity", '<!ENTITY x "y">'],
  ["doctype", '<!DOCTYPE svg>'],
  ["comment", "<!-- a comment -->"],
  ["cdata", "<![CDATA[x]]>"],
  ["processing instruction", '<?xml-stylesheet href="https://evil.example/s.css"?>'],
  ["event", '<g onclick="alert(1)">x</g>'],
  ["onload", '<g onload="alert(1)">x</g>'],
  ["style attribute", '<g style="fill:red">x</g>'],
  ["url", '<rect fill="url(https://evil.example/p.svg)"/>'],
  ["http url", '<rect fill="url(http://x)"/>'],
  ["foreign class", '<g class="evil">x</g>'],
  ["foreign id", '<pattern id="x" width="8" height="8" patternUnits="userSpaceOnUse"/>'],
  ["unknown attribute", '<rect x="0" y="0" width="1" height="1" fill="#ffffff" data-x="1"/>'],
  ["duplicate attribute", '<rect x="0" y="0" width="1" height="1" fill="#ffffff" fill="#000000"/>'],
  ["single quoted attribute", "<rect x='0' y='0' width='1' height='1'/>"],
  ["unquoted attribute", "<rect x=0 y=0 width=1 height=1/>"],
  ["numeric entity hiding a tag", "<title>&#60;script&#62;alert(1)&#60;/script&#62;</title>"],
  ["hex numeric entity hiding a tag", "<title>&#x3c;script&#x3e;</title>"],
  ["stray ampersand", "<title>a & b</title>"],
  ["stray greater than", "<title>a > b</title>"],
  ["unclosed group", '<g class="lm-layer" data-layer="2"><title>x</title>'],
  ["second root", "</svg><script>alert(1)</script><svg xmlns=\"http://www.w3.org/2000/svg\">"],
  ["style", '<style>body{display:none}</style>'],
];

for (const [name, extra] of FORBIDDEN_EXTRAS) {
  test(`a stored SVG carrying ${name} is not inlined: today's <img> stays`, async () => {
    const svg = layeredSvg({ extra });
    assert.ok(svgInlineRefusal(svg) != null, `the re-check refuses ${name}`);
    const html = await buildRecipientView({
      indexHtml: storedDoc(mapParagraph()),
      readAsset: assetsOf({
        "layered-map-m1.png": { body: PNG, contentType: "image/png" },
        "layered-map-m1.svg": { body: Buffer.from(svg), contentType: "image/svg+xml" },
      }),
    });
    assert.ok(html.includes('src="data:image/png;base64,'), "the PNG is inlined the way it was before");
    assert.ok(!html.includes("<input"), "no switch");
    assert.ok(!html.includes("Show layers:"));
    assert.ok(!html.includes('class="lm-figure"'), "the drawing is not inlined as markup");
    assert.ok(!html.includes('class="lm-layer"'), "no stored drawing markup reaches the page");
  });
}

test("a drawing with no readable layer title is not given switches", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
    + '<g class="lm-layer" data-layer="0"><path d="M1,1L2,2"/></g></svg>';
  assert.equal(svgInlineRefusal(svg), null, "the drawing itself is clean");
  assert.equal(layerSwitchesOf(svg), null, "but its layer groups carry no title to label a switch with");
  assert.equal(buildLayeredMapBlock({ svg, id: "m1" }), null, "so nothing is inlined");
  const html = await buildRecipientView({
    indexHtml: storedDoc(mapParagraph()),
    readAsset: assetsOf({
      "layered-map-m1.png": { body: PNG, contentType: "image/png" },
      "layered-map-m1.svg": { body: Buffer.from(svg), contentType: "image/svg+xml" },
    }),
  });
  assert.ok(html.includes('src="data:image/png;base64,'));
  assert.ok(!html.includes("<input"));
});

test("a stored <style> is refused even when it is well formed: an inline sheet would restyle the page", () => {
  const svg = layeredSvg({ extra: "<style>.comments{display:none}</style>" });
  assert.equal(svgInlineRefusal(svg), "style");
});

/* ----------------------------------------------------- path data is an allow-list, never a character range */

/** A drawing whose only layer carries `d`, so a test can pin exactly what `<path d>` may say. */
function pathSvg(d) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400"'
    + ' role="img" aria-label="Search area"><title>Search area</title>'
    + `<g class="lm-layer" data-layer="0"><title>Zone A</title><path d="${d}" fill="none" stroke="#33414f"/></g>`
    + "</svg>";
}

// The `d` allow-list used to be written `[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-eE]`, where `+-e` is a RANGE
// (`+` 0x2B to `e` 0x65) rather than the two signs and the two exponent letters: it admitted markup-adjacent
// punctuation and every A-Z letter into a rewritten attribute value. A path is only ever path data.
const REFUSED_PATH_DATA = [
  ["a stray < and >", "M0 0L<>"],
  ["a semicolon and an at sign", "M0 0;@"],
  ["an upper-case letter that is no command", "M0 0 X1"],
  // This one has no `<`, so the attribute value's own `<` guard cannot catch it: only the character class can.
  ["a stray >", "M0 0L>"],
  ["an underscore", "M0 0L_1"],
];

for (const [name, d] of REFUSED_PATH_DATA) {
  test(`path data carrying ${name} is refused, and the drawing falls back to today's <img>`, async () => {
    const svg = pathSvg(d);
    assert.equal(rebuildLayeredSvg(svg), null, `${JSON.stringify(d)} is not path data`);
    assert.ok(svgInlineRefusal(svg) != null, "and the refusal is reported as one");
    assert.equal(buildLayeredMapBlock({ svg, id: "m1" }), null, "nothing is inlined for it");
    const html = await buildRecipientView({
      indexHtml: storedDoc(mapParagraph()),
      readAsset: assetsOf({
        "layered-map-m1.png": { body: PNG, contentType: "image/png" },
        "layered-map-m1.svg": { body: Buffer.from(svg), contentType: "image/svg+xml" },
      }),
    });
    assert.ok(html.includes('src="data:image/png;base64,'), "the PNG is inlined the way it was before");
    assert.ok(!html.includes("<input"), "no switch");
    assert.ok(!html.includes('class="lm-figure"'), "and no stored markup on the page");
  });
}

const ACCEPTED_PATH_DATA = [
  ["a closed block outline", "M10 10L20 20Z"],
  ["scientific notation, an arc and relative segments", "M1.5e2,3 a5.4,5.4 0 1,0 -2,0"],
  ["an explicit sign, upper-case E and every command letter", "M10 10 L20 20 H30 V40 C1 2 3 4 5 6 S7 8 9 10 Q11 12 13 14 T15 16 A17 18 0 1 1 19 20 Z"],
  ["a lowercase exponent sign pair", "m+1-2l3.5e-2,4"],
];

for (const [name, d] of ACCEPTED_PATH_DATA) {
  test(`real path data survives the rebuild: ${name}`, () => {
    const svg = pathSvg(d);
    assert.equal(svgInlineRefusal(svg), null, "the drawing is clean");
    const rebuilt = rebuildLayeredSvg(svg);
    assert.ok(rebuilt != null, `${JSON.stringify(d)} is path data`);
    assert.ok(rebuilt.includes(`<path d="${d}"`), "its `d` is carried through, character for character");
    assert.ok(buildLayeredMapBlock({ svg, id: "m1" }) != null, "so its switches are built");
    assert.equal(rebuildLayeredSvg(rebuilt), rebuilt, "and the rebuild is a fixed point");
  });
}

/* ------------------------------------------------------------------- labels, one checkbox per layer */

test("one checkbox per layer, and every label is escaped owner text", async () => {
  const layers = [
    { index: "0", label: 'Zone "A" & <B>' },
    { index: "1", label: "District 1" },
    { index: "2", label: "Canal & Co 'downstream'" },
  ];
  const html = await buildRecipientView({
    indexHtml: storedDoc(mapParagraph()),
    readAsset: assetsOf({
      "layered-map-m1.png": { body: PNG, contentType: "image/png" },
      "layered-map-m1.svg": { body: Buffer.from(layeredSvg({ layers })), contentType: "image/svg+xml" },
    }),
  });
  assert.equal((html.match(/<input type="checkbox" id="lm-m1-/g) || []).length, 3, "one switch per layer");
  assert.ok(html.includes('<label for="lm-m1-0">Zone &quot;A&quot; &amp; &lt;B&gt;</label>'),
    "the label is escaped exactly once, quotes included");
  assert.ok(html.includes('<label for="lm-m1-2">Canal &amp; Co &#39;downstream&#39;</label>'));
  assert.ok(!html.includes("<B>"), "no markup from a label reaches the page");
  assert.ok(html.includes('<title>Zone &quot;A&quot; &amp; &lt;B&gt;</title>'), "the drawing keeps its own title");
});

test("the switches are siblings of the figure, never wrapped around it", () => {
  const block = buildLayeredMapBlock({ svg: layeredSvg(), id: "m1" });
  assert.ok(block != null);
  const figure = block.indexOf('<figure class="lm-figure">');
  assert.ok(figure > 0);
  assert.ok(block.indexOf('<input type="checkbox" id="lm-m1-0" checked>') < figure);
  assert.ok(block.indexOf('<label for="lm-m1-1">District 1</label>') < figure);
  assert.ok(!/<div[^>]*>\s*<input/.test(block), "no wrapper between a checkbox and the figure");
});

/* ---------------------------------------------------------------------------------- the CSPs */

test("the CSPs are unchanged: inline style was already allowed, and no script is added", () => {
  // The public listener's two policies, character for character.
  assert.equal(BASE_CSP,
    "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:;"
    + " style-src 'unsafe-inline'");
  assert.equal(FORM_CSP,
    "sandbox allow-popups allow-popups-to-escape-sandbox allow-forms; default-src 'none'; img-src data:;"
    + " style-src 'unsafe-inline'; form-action 'self'");
  // The owner frame's policy, unchanged too.
  assert.equal(FRAME_CSP, "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  for (const csp of [BASE_CSP, FORM_CSP, FRAME_CSP]) {
    assert.ok(!/script-src|allow-scripts/.test(csp), "no script permission was ever there to add");
    assert.ok(csp.includes("style-src 'unsafe-inline'"), "inline style is allowed already");
  }
});

/* ---------------------------------------------------------------- the owner run page's frame */

/** One version's manifest and blobs, as the artifacts store hands them to `loadLayeredMapBlocks`. */
function publishedVersion({ layers, extra = "" } = {}) {
  const svg = Buffer.from(layeredSvg({ layers, extra }));
  const png = PNG;
  const files = [
    { path: "layered-map-m1.svg", key: `sha256/${createHash("sha256").update(svg).digest("hex")}`, contentType: "image/svg+xml" },
    { path: "layered-map-m1.png", key: `sha256/${createHash("sha256").update(png).digest("hex")}`, contentType: "image/png" },
  ];
  const byKey = new Map([[files[0].key, svg], [files[1].key, png]]);
  return {
    files,
    filesJson: JSON.stringify(files),
    markdown: "![Search area](layered-map-m1.png)\n\nThe key and the pins follow.",
    runtime: {
      artifacts: {
        store: { getVersion: async () => ({ files_json: JSON.stringify(files) }) },
        blobs: { get: async (key) => byKey.get(key) ?? null },
      },
    },
  };
}

test("the owner run page inlines its switches only from the manifest the run sealed", async () => {
  const version = publishedVersion();
  const record = sealedRunRecord({ filesJson: version.filesJson, markdown: version.markdown });
  const maps = await loadLayeredMapBlocks(sealDb(record), version.runtime, {
    artifactId: "art-1", n: 2, reportId: "rep-1", runId: "run-1", markdown: version.markdown,
  });

  assert.ok(maps instanceof Map, "the sealed manifest gave the page its switches");
  assert.ok(maps.has("m1"));

  const document = frameDocument(version.markdown, { layeredMaps: maps });
  assert.ok(document.includes('<p class="lm-heading">Show layers:</p>'));
  assert.ok(document.includes('<input type="checkbox" id="lm-m1-0" checked>'));
  assert.ok(document.includes('<figure class="lm-figure"><svg '), "the drawing is inline markup in the frame");
  assert.ok(!document.includes('<img src="layered-map-m1.png"'), "the inert <img> is replaced");
  assert.ok(document.includes("The key and the pins follow."), "the rest of the document is untouched");
  assert.ok(document.includes("default-src 'none'"), "the frame's own CSP is still first");

  // Without the switches (no artifacts bundle, no asset, a failed check) the owner page is exactly as
  // before: the owner renderer refuses a version-relative image and leaves its alt text.
  const plain = frameDocument("![Search area](layered-map-m1.png)");
  assert.ok(plain.includes("Search area"), "the image's own alt text, as before");
  assert.ok(!plain.includes("<input"), "no switch");
  assert.ok(!plain.includes("<svg"), "and no inline drawing");
});

test("a run with no seal, or a seal for another version, gets no switches", async () => {
  const version = publishedVersion();
  const input = {
    artifactId: "art-1", n: 2, reportId: "rep-1", runId: "run-1", markdown: version.markdown,
  };
  // No seal at all: a preview run, or a run from before the seal existed.
  assert.equal(await loadLayeredMapBlocks(sealDb(null), version.runtime, input), null);
  // A seal that verifies, but for a DIFFERENT version of the same artifact.
  const otherVersion = sealedRunRecord({ filesJson: version.filesJson, markdown: version.markdown, n: 3 });
  assert.equal(await loadLayeredMapBlocks(sealDb(otherVersion), version.runtime, input), null);
  // No run named at all (a caller that did not say which run's seal to read).
  const record = sealedRunRecord({ filesJson: version.filesJson, markdown: version.markdown });
  assert.equal(await loadLayeredMapBlocks(sealDb(record), version.runtime, { ...input, runId: "" }), null);
});

test("a manifest the run did not seal is not followed, however clean the drawings it names", async () => {
  // The run sealed the manifest it wrote. The row a bot can write now names a DIFFERENT manifest — whose
  // drawing is perfectly clean, and whose blobs hash correctly to their own keys. The seal is the only
  // thing that says it is not this run's, and it is enough: no switches.
  const sealed = publishedVersion();
  const record = sealedRunRecord({ filesJson: sealed.filesJson, markdown: sealed.markdown });
  const rewritten = publishedVersion({ layers: [{ index: "0", label: "Somewhere else" }] });
  assert.notEqual(rewritten.filesJson, sealed.filesJson, "the two manifests really are different");
  const maps = await loadLayeredMapBlocks(sealDb(record), rewritten.runtime, {
    artifactId: "art-1", n: 2, reportId: "rep-1", runId: "run-1", markdown: sealed.markdown,
  });
  assert.equal(maps, null, "the row's own word bought nothing");
});

test("a tampered blob is not the asset the manifest promises: no switches", async () => {
  const version = publishedVersion();
  const record = sealedRunRecord({ filesJson: version.filesJson, markdown: version.markdown });
  const maps = await loadLayeredMapBlocks(sealDb(record), {
    artifacts: {
      store: { getVersion: async () => ({ files_json: version.filesJson }) },
      // The stored bytes do not hash to the key: this is not the drawing the version published.
      blobs: { get: async () => Buffer.from(layeredSvg({ extra: "<style>body{display:none}</style>" })) },
    },
  }, { artifactId: "art-1", n: 2, reportId: "rep-1", runId: "run-1", markdown: version.markdown });
  assert.equal(maps, null);
});

test("a frame with no switches keeps every href inert and gains no input", () => {
  const document = frameDocument("[a link](https://example.com/page)");
  assert.ok(document.includes("a link"));
  assert.ok(!document.includes("href"));
  assert.ok(!document.includes("<input"));
});

test("the block's own drawing is what the switches read: its group titles, escaped, one per layer", () => {
  const svg = drawSvg({
    layers: [
      {
        index: 0,
        label: "Zone A & B",
        style: "hatch",
        features: [{
          geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
          style: "hatch",
          label: "",
          centroid: null,
          properties: {},
        }],
      },
      { index: 1, label: "District 1", style: "dashed", features: [] },
    ],
    pins: [],
    frameBox: { minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 },
    id: "m1",
    title: "Search area",
    attribution: "Synthetic fixture data",
  });
  assert.equal(svgInlineRefusal(svg), null, "the block's own drawing clears the re-check");
  assert.deepEqual(layerSwitchesOf(svg), [
    { index: "0", label: "Zone A & B" },
    { index: "1", label: "District 1" },
  ], "each group's title is its label, decoded");
  const block = buildLayeredMapBlock({ svg, id: "m1" });
  assert.ok(block.includes('<label for="lm-m1-0">Zone A &amp; B</label>'), "and re-escaped as HTML text");
  assert.ok(block.includes('<label for="lm-m1-1">District 1</label>'));

  // THE REBUILD ROUND-TRIPS: the drawing a run writes is accepted as it is, so the allow-list is not a
  // filter that quietly rewrites a real map. Same elements, same attribute order, same attribute values.
  const rebuilt = rebuildLayeredSvg(svg);
  assert.ok(rebuilt != null, "the block's own drawing is accepted");
  assert.deepEqual(tagSequence(rebuilt), tagSequence(svg),
    "rebuilt: the same element and attribute sequence");
  assert.ok(rebuilt.includes("<title>Zone A &amp; B</title>"), "its text nodes survive too");
  assert.equal(rebuildLayeredSvg(rebuilt), rebuilt, "and the rebuild is a fixed point");
});

/* ------------------------------------------------ a label is literal text, never a replace pattern */

test("a layer label carrying $& and $' is written literally on both pages", async () => {
  const label = "Zone $& and $' end";
  const svg = layeredSvg({ layers: [{ index: "0", label }] });
  const block = buildLayeredMapBlock({ svg, id: "m1" });
  assert.ok(block != null, "the drawing is accepted");
  // `escHtml` writes `$` as it is and `&`/`'` as entities, so `$&` and `$'` reach the replacement string.
  const escaped = "Zone $&amp; and $&#39; end";
  assert.ok(block.includes(`<label for="lm-m1-0">${escaped}</label>`));

  // The recipient view's path (`applyLayeredMapSlots`): the block goes back over its placeholder.
  const html = await buildRecipientView({
    indexHtml: storedDoc(mapParagraph()),
    readAsset: assetsOf({
      "layered-map-m1.png": { body: PNG, contentType: "image/png" },
      "layered-map-m1.svg": { body: Buffer.from(svg), contentType: "image/svg+xml" },
    }),
  });
  assert.ok(html.includes(`<label for="lm-m1-0">${escaped}</label>`), "the label is the label, dollar signs and all");
  assert.ok(!html.includes("lm-slot-"), "the placeholder was really replaced, not left behind");

  // The owner frame's path (`applyLayeredMapTokens`): a token paragraph becomes the block.
  const document = frameDocument("![Search area](layered-map-m1.png)", {
    layeredMaps: new Map([["m1", block]]),
  });
  assert.ok(document.includes(`<label for="lm-m1-0">${escaped}</label>`), "the same on the owner's page");
  assert.ok(!document.includes("LMSWITCH"), "the token paragraph was replaced");
  assert.ok(document.includes('<figure class="lm-figure"><svg '), "and the drawing went in");
});

/* ------------------------------------------------------------------ the email path is untouched */

test("the mail carries no switch, no heading and no inline SVG", () => {
  const mail = defaultLayout({
    report: { title: "Weekly listings" },
    run: { status: "ok" },
    document: { title: "Weekly listings", markdown: "![Search area](layered-map-m1.png)\n\n▲ new" },
    link: "https://reports.example.com/r/token",
    deliveryMode: "email_full",
    tier: "a",
  });
  assert.ok(!mail.html.includes("<input"), "a mail has no switches");
  assert.ok(!mail.html.includes("Show layers:"), "and no heading");
  assert.ok(!mail.html.includes("<svg"), "and no inline drawing");
  assert.ok(!mail.html.includes('src="layered-map'), "the markdown image line never becomes a mail image");
  assert.ok(mail.html.includes("▲ new"), "the text half of the map is still there");
});