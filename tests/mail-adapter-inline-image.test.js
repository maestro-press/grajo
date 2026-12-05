// The one inline image part a report email may carry: `validateOutgoing`'s explicit option, the
// `ATTACHMENT_KEYS` it widens, and the RFC 822 the composer builds from a validated message.
//
// The scope rule this file pins: `cid` and `contentDisposition` are accepted ONLY when the caller passes
// `{ inlineImage: true }` — the option `mail/reports-door.js` alone passes in product code — at most ONE
// such part per mail, `image/png` only, and `contentDisposition` only ever `inline` and only beside a
// `cid`. Every other path keeps today's attachment key set and refuses both fields.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { composeRaw } from "../servers/gateway/mail/adapter/compose.js";
import {
  INLINE_IMAGE_CID_RE, MAX_INLINE_IMAGES, validateOutgoing,
} from "../servers/gateway/mail/adapter/interface.js";
import { MailError } from "../servers/gateway/mail/errors.js";

/** A PNG by its magic bytes (nothing here decodes an image). */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("0000000d49484452", "hex"),
  Buffer.from("map-picture"),
]);
const CID = "map-0123456789abcdef@crow.invalid";

const badInput = (detail) => (err) => {
  assert.ok(err instanceof MailError, `expected a MailError, got ${err && err.constructor && err.constructor.name}`);
  assert.equal(err.code, "BAD_INPUT");
  if (detail) assert.equal(err.detail, detail);
  return true;
};

function outgoing(overrides = {}) {
  return {
    from: { address: "reports@example.com" },
    to: [{ address: "alex@example.com" }],
    subject: "Weekly listings",
    text: "One new listing.\n\nMap: open the report to see it.",
    html: `<p>One new listing.</p>\n<p><img src="cid:${CID}" alt="Zone A" width="640"></p>`,
    attachments: [{
      filename: "map.png",
      contentType: "image/png",
      content: PNG,
      cid: CID,
      contentDisposition: "inline",
    }],
    ...overrides,
  };
}

/* ------------------------------------------------------------------ reading the message */

/** One header block as a map, unfolded (a continuation line belongs to the header above it). */
function parseHeaders(head) {
  const out = {};
  let current = null;
  for (const line of head.split("\r\n")) {
    if (/^[ \t]/.test(line)) {
      if (current) out[current] += ` ${line.trim()}`;
      continue;
    }
    const at = line.indexOf(":");
    if (at < 0) continue;
    current = line.slice(0, at).trim().toLowerCase();
    out[current] = line.slice(at + 1).trim();
  }
  return out;
}

/** One message's headers and, for a multipart one, its child parts, recursively (a multipart tree). */
function parseMime(raw) {
  const at = raw.indexOf("\r\n\r\n");
  assert.ok(at > 0, "the message has a header block");
  const headers = parseHeaders(raw.slice(0, at));
  const type = headers["content-type"] || "";
  const boundary = (/boundary="?([^";]+)"?/i.exec(type) || [])[1];
  if (!boundary) return { headers, type, body: raw.slice(at + 4), children: [] };
  const children = [];
  for (const chunk of raw.slice(at + 4).split(`--${boundary}`)) {
    const piece = chunk.replace(/^\r\n/, "");
    if (!piece || piece.startsWith("--")) continue;
    children.push(parseMime(piece.endsWith("\r\n") ? piece.slice(0, -2) : piece));
  }
  return { headers, type, body: "", children };
}

/** A quoted-printable body as text: soft line breaks removed, then `=XX` bytes put back. */
function decodeQuotedPrintable(body) {
  return Buffer.from(String(body).replace(/=\r\n/g, "").replace(/=([0-9A-Fa-f]{2})/g,
    (_, hex) => String.fromCharCode(parseInt(hex, 16))), "binary").toString("utf8");
}

/** Every entity in a parsed message, depth first. */
function entitiesOf(entity) {
  return [entity, ...entity.children.flatMap(entitiesOf)];
}

/* --------------------------------------------------------------- the composed MIME message */

test("an inline image part composes as one Content-ID part under multipart/related", async () => {
  const raw = (await composeRaw(outgoing(), { inlineImage: true })).toString("utf8");
  const root = parseMime(raw);
  const all = entitiesOf(root);
  const withId = all.filter((entity) => entity.headers["content-id"] != null);
  assert.equal(withId.length, 1, "exactly one part carries a Content-ID");
  assert.equal(withId[0].headers["content-id"], `<${CID}>`);
  assert.match(withId[0].type, /^image\/png/i);
  assert.match(withId[0].headers["content-disposition"], /^inline/im,
    `the picture is inline, never an attachment: ${withId[0].headers["content-disposition"]}`);
  assert.equal(raw.match(/Content-ID:/gi).length, 1, "one Content-ID in the whole message");
  // nodemailer nests the picture in a `multipart/related; type="text/html"` node BESIDE the html, and that
  // node is the html alternative of the text/html pair: the picture is related to the html it belongs to.
  const related = all.filter((entity) => /^multipart\/related/i.test(entity.type));
  assert.equal(related.length, 1, "the picture sits in one multipart/related node");
  const html = related[0].children.find((child) => /^text\/html/i.test(child.type));
  assert.ok(html, "that node carries the html part");
  assert.ok(related[0].children.includes(withId[0]), "and the picture beside it");
  assert.ok(decodeQuotedPrintable(html.body).includes(`cid:${CID}`), "the html points at the inline part");
  const text = all.find((entity) => /^text\/plain/i.test(entity.type));
  assert.ok(text, "the message carries a plain-text part");
  assert.ok(decodeQuotedPrintable(text.body).includes("Map: open the report to see it."),
    "the text half names the map");
});

test("the report picture is bytes, and the composer sends exactly the bytes it was given", async () => {
  const raw = (await composeRaw(outgoing(), { inlineImage: true })).toString("utf8");
  const picture = entitiesOf(parseMime(raw)).find((entity) => entity.headers["content-id"] != null);
  assert.match(picture.headers["content-transfer-encoding"], /^base64/i);
  const bytes = Buffer.from(picture.body.replace(/\s+/g, ""), "base64");
  assert.deepEqual(bytes, PNG, "the part carries the png, base64 encoded, and nothing else");
});

/* ------------------------------------------------------------------ the option, and its absence */

test("validateOutgoing refuses a cid or a disposition when the caller did not ask for an inline image", () => {
  assert.throws(() => validateOutgoing(outgoing()), badInput("attachments"));
  // The other order of the same two fields, and each one alone.
  assert.throws(() => validateOutgoing(outgoing({
    attachments: [{ filename: "map.png", contentType: "image/png", content: PNG, cid: CID }],
  })), badInput("attachments"));
  assert.throws(() => validateOutgoing(outgoing({
    attachments: [{ filename: "map.png", contentType: "image/png", content: PNG, contentDisposition: "inline" }],
  })), badInput("attachments"));
  // composeRaw is the offline twin of the same gate: no option, same refusal, before a composer exists.
  assert.rejects(() => composeRaw(outgoing()), badInput("attachments"));
});

test("with the option, only the one png part of the report shape is accepted", () => {
  const inline = (attachment) => validateOutgoing(
    outgoing({ attachments: [{ filename: "map.png", contentType: "image/png", content: PNG, ...attachment }] }),
    { inlineImage: true },
  );
  // A cid of another shape: another prefix, another length, another domain, or capital hex.
  for (const cid of [
    "layered-map-0123456789abcdef@crow.invalid",
    "map-0123456789abcde@crow.invalid",
    "map-0123456789abcdef0@crow.invalid",
    "map-0123456789ABCDEF@crow.invalid",
    "map-0123456789abcdef@example.com",
    "map-0123456789abcdef@crow.invalid.evil.example",
    `map-0123456789abcdef@crow.invalid${"\r\n"}`,
  ]) {
    assert.throws(() => inline({ cid, contentDisposition: "inline" }), badInput("attachments"), JSON.stringify(cid));
  }
  // A media type that is not exactly image/png, and a picture that is text.
  assert.throws(() => validateOutgoing(outgoing({
    attachments: [{ filename: "map.png", contentType: "image/jpeg", content: PNG, cid: CID, contentDisposition: "inline" }],
  }), { inlineImage: true }), badInput("attachments"));
  assert.throws(() => validateOutgoing(outgoing({
    attachments: [{ filename: "map.png", contentType: "image/png", content: "not bytes", cid: CID }],
  }), { inlineImage: true }), badInput("attachments"));
  // A disposition that is not the one word, in any other case.
  for (const contentDisposition of ["attachment", "Inline", "inline; filename=map.png", ""]) {
    assert.throws(() => inline({ cid: CID, contentDisposition }), badInput("attachments"), JSON.stringify(contentDisposition));
  }
  // A disposition with no cid is not the picture at all.
  assert.throws(() => validateOutgoing(outgoing({
    attachments: [{ filename: "map.png", contentType: "image/png", content: PNG, contentDisposition: "inline" }],
  }), { inlineImage: true }), badInput("attachments"));
  // No such key rides along at all.
  assert.throws(() => inline({ cid: CID, contentId: CID }), badInput("attachments"));
});

test("at most one inline image part per mail", () => {
  assert.equal(MAX_INLINE_IMAGES, 1);
  const one = { filename: "map.png", contentType: "image/png", content: PNG, cid: CID, contentDisposition: "inline" };
  const second = { ...one, cid: "map-fedcba9876543210@crow.invalid" };
  assert.throws(() => validateOutgoing(outgoing({ attachments: [one, second] }), { inlineImage: true }),
    badInput("attachments"), "a second inline picture is refused");
});

test("an ordinary attachment keeps today's shape, with the option on or off", () => {
  const plain = [{ filename: "notes.txt", contentType: "text/plain", content: Buffer.from("x") }];
  for (const options of [undefined, { inlineImage: true }]) {
    const out = options === undefined
      ? validateOutgoing(outgoing({ attachments: plain }))
      : validateOutgoing(outgoing({ attachments: plain }), options);
    assert.equal(out.attachments.length, 1);
    assert.equal(out.attachments[0].filename, "notes.txt");
    assert.equal(out.attachments[0].contentType, "text/plain");
    assert.equal(Object.hasOwn(out.attachments[0], "cid"), false, "no cid appears on its own");
    assert.equal(Object.hasOwn(out.attachments[0], "contentDisposition"), false);
  }
});

test("the inline picture's validated shape is what the composer is handed, and nothing more", () => {
  const out = validateOutgoing(outgoing(), { inlineImage: true });
  assert.equal(out.attachments.length, 1);
  assert.deepEqual(Object.keys(out.attachments[0]).sort(), ["cid", "content", "contentDisposition", "contentType", "filename"]);
  assert.equal(out.attachments[0].cid, CID);
  assert.equal(out.attachments[0].contentDisposition, "inline");
  assert.equal(out.attachments[0].contentType, "image/png");
  assert.equal(out.attachments[0].filename, "map.png");
  assert.ok(INLINE_IMAGE_CID_RE.test(out.attachments[0].cid));
});

/* ------------------------------------------------------- the scope rule, over the whole tree */

/** Directories this scan never enters: installed dependencies, vendored and generated trees. */
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "build", ".git", "coverage"]);

/**
 * Every file under `dir`, recursively. Only source is judged here, so installed packages, vendored and
 * generated trees and minified bundles are left out: a bundled dependency (pdf.js in the browser bundle,
 * installed by CI) names anything at all, and nothing it says is Crow's product code.
 */
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      out.push(...walk(path));
    } else if (/\.(mjs|js)$/.test(name) && !/\.min\.(mjs|js)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

/** The `server` and `panel` trees of every installed bundle (a bundle's `node_modules` is not source). */
function bundleSources(bundles) {
  const out = [];
  for (const name of readdirSync(bundles)) {
    const dir = join(bundles, name);
    if (!statSync(dir).isDirectory()) continue;
    for (const part of ["server", "panel"]) {
      const tree = join(dir, part);
      if (existsSync(tree) && statSync(tree).isDirectory()) out.push(...walk(tree));
    }
  }
  return out;
}

test("only the reports door passes the inline-image option, and only the mail layer names it at all", () => {
  // The option is the one thing that makes `cid` and `contentDisposition` legal, so the files allowed to
  // name it are exactly the ones on the report delivery path: the adapter's gate and its two message
  // builders, the reports send door, and the delivery seam that hands the door `{cid, png}`.
  const REPO = new URL("..", import.meta.url).pathname;
  const allowed = new Set([
    "servers/gateway/mail/adapter/interface.js",
    "servers/gateway/mail/adapter/compose.js",
    "servers/gateway/mail/adapter/imap-smtp.js",
    "servers/gateway/mail/reports-door.js",
    "servers/gateway/reports/delivery.js",
  ]);
  const files = [
    ...walk(join(REPO, "servers")),
    ...walk(join(REPO, "scripts")),
    ...bundleSources(join(REPO, "bundles")),
  ];
  assert.ok(files.length > 100, `the server, script and bundle trees were really walked (${files.length} files)`);
  for (const file of files) {
    assert.ok(!file.includes("/node_modules/"), `${relative(REPO, file)} is installed, not source`);
  }
  const naming = files
    .filter((file) => /inlineImage(?![A-Za-z])/.test(readFileSync(file, "utf8")))
    .map((file) => relative(REPO, file));
  for (const file of naming) {
    assert.ok(allowed.has(file), `${file} names the inline-image option`);
  }
  // The door is the one caller of the option itself: the adapters only read it, and nothing else passes it.
  const passing = files
    .filter((file) => /inlineImage\s*:\s*true/.test(readFileSync(file, "utf8")))
    .map((file) => relative(REPO, file));
  for (const file of passing) {
    assert.ok(allowed.has(file), `${file} passes the inline-image option`);
  }
  assert.ok(!passing.includes("servers/gateway/mail/send/send-service.js"),
    "the generic send service never passes the option");
  assert.equal(passing.some((file) => file.startsWith("bundles/")), false,
    "no bundle passes the option");
});