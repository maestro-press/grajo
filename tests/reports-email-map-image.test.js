// The report email's map picture: the layout's `cid:` paragraph, the manifest check the bytes pass, and
// the one inline MIME part the send door adds for them.
//
// Two halves. The first is pure — `emailImageOf` against a manifest, and `defaultLayout`'s own output — so
// a failure here says exactly which rule was broken. The second runs a REAL report run over the real
// artifacts bundle and a local blob store, and mails it through the REAL send door behind a recording
// adapter, which is the only way to show the html, the text half and the MIME part agree.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "reports-map-image-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
delete process.env.CROW_GATEWAY_URL;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (file) => import(pathToFileURL(join(BUNDLE, file)).href);
const bundleStore = await bundleImport("store.js");
const bundleLimits = await bundleImport("limits.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createBlobStore } = await bundleImport("blob-store-minio.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");

const { createDbClient } = await import("../servers/db.js");
const { deliverPending, makeDeliver } = await import("../servers/gateway/reports/delivery.js");
const { makeWriteVersion } = await import("../servers/gateway/reports/artifact-bridge.js");
const { MAP_IMAGE_LINE } = await import("../servers/gateway/reports/email/copy.js");
const { emailImageOf, mapImageEntries } = await import("../servers/gateway/reports/email/map-image.js");
const { defaultLayout } = await import("../servers/gateway/reports/email/default-layout.js");
const { composeRaw } = await import("../servers/gateway/mail/adapter/compose.js");
const { MailError } = await import("../servers/gateway/mail/errors.js");
const {
  approveGoLive, approveRecipient, proposeRecipient, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const {
  createReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { createSendToRest } = await import("../servers/gateway/reports/send-log.js");
const { createAccount } = await import("../servers/gateway/mail/store/accounts.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const PROJECT = 7;
const T0 = 1_700_000_000_000;
const BASE = "https://crow.example.ts.net";
const TITLE = "Weekly listings";
const MAP_TITLE = "Zone A: flood map";
const MAP_PATH = "layered-map-b1.png";
const SVG_PATH = "layered-map-b1.svg";
const FOOTER = "Open this report: ";
const LINK = "https://crow.example.ts.net/dashboard/p/x/runs/y";

const REGISTRY = Object.freeze({ filter: { sourceBearing: false } });
const RECIPE = { blocks: [{ id: "b1", type: "filter", settings: { field: "title", op: "exists" } }] };

/** A PNG by its magic bytes: nothing here decodes an image, and nothing here draws one. */
function pngOf(fill = "map-picture") {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from("0000000d49484452", "hex"),
    Buffer.from(fill),
  ]);
}

const PNG = pngOf();
const PNG_SHA = createHash("sha256").update(PNG).digest("hex");
const CID = `map-${PNG_SHA.slice(0, 16)}@crow.invalid`;

/** A version manifest entry, as the artifacts store writes one (`key` IS the content address). */
const manifestEntry = (bytes, path = MAP_PATH, contentType = "image/png") => ({
  path, key: `sha256/${createHash("sha256").update(bytes).digest("hex")}`, contentType, size: bytes.length,
});
const manifestOf = (...entries) => JSON.stringify(entries);

/** The document a layered map block writes for its section, with its two assets. */
function mapDocument({ bytes = PNG, withPng = true } = {}) {
  const assets = [{
    path: SVG_PATH, contentType: "image/svg+xml", base64: Buffer.from("<svg></svg>").toString("base64"),
  }];
  if (withPng) assets.push({ path: MAP_PATH, contentType: "image/png", base64: bytes.toString("base64") });
  return {
    markdown: `![${MAP_TITLE}](${MAP_PATH})\n\nhatched: Zone A\n\nN1 ▲ 10 Main St (30.10, -95.40)`,
    assets,
  };
}

/* ============================================================ emailImageOf: the verified picture */

test("the picture's cid comes from its own bytes, and its alt text is the map's own title", () => {
  const image = emailImageOf(mapDocument(), manifestOf(manifestEntry(PNG)));
  assert.ok(image, "the manifest and the asset agree, so there is a picture");
  assert.equal(image.cid, CID);
  assert.equal(`map-${PNG_SHA.slice(0, 16)}@crow.invalid`, CID);
  assert.deepEqual(image.png, PNG);
  assert.equal(image.alt, MAP_TITLE);
});

test("the alt text is the map's title with its markdown escaping undone", () => {
  const document = {
    markdown: "![A &amp; B &lt;x&gt; at www.example](layered-map-b1.png)",
    assets: mapDocument().assets,
  };
  const image = emailImageOf(document, manifestOf(manifestEntry(PNG)));
  assert.equal(image.alt, "A & B <x> at www.example");
});

test("a manifest that does not match the bytes is no picture", () => {
  const other = pngOf("something else");
  // The entry is real, but it names other bytes than the asset carries.
  assert.equal(emailImageOf(mapDocument(), manifestOf(manifestEntry(other))), null);
  // No png entry at all: only the SVG the map also wrote.
  assert.equal(emailImageOf(mapDocument(), manifestOf(manifestEntry(PNG, SVG_PATH, "image/svg+xml"))), null);
  // An entry of another declared type is not a candidate either.
  assert.equal(emailImageOf(mapDocument(), manifestOf(manifestEntry(PNG, MAP_PATH, "image/svg+xml"))), null);
  // A manifest this module cannot read (not JSON, not a list, an entry of another shape).
  for (const manifest of ["not json", "{}", "[null]", JSON.stringify([{ path: MAP_PATH }])]) {
    assert.equal(emailImageOf(mapDocument(), manifest), null, manifest);
  }
});

test("a picture over 300 KB, or one that is not a png, is no picture", () => {
  const big = Buffer.concat([PNG, Buffer.alloc(300_000)]);
  assert.equal(emailImageOf(mapDocument({ bytes: big }), manifestOf(manifestEntry(big))), null,
    "over the cap, no picture");
  const notPng = Buffer.from("GIF89a-this-is-not-a-png");
  assert.equal(emailImageOf(mapDocument({ bytes: notPng }), manifestOf(manifestEntry(notPng))), null);
});

test("a document with no png asset carries no picture from this module", () => {
  assert.equal(emailImageOf(mapDocument({ withPng: false }), manifestOf(manifestEntry(PNG))), null);
  assert.equal(emailImageOf(null, manifestOf(manifestEntry(PNG))), null);
  assert.equal(emailImageOf(mapDocument(), null), null);
});

test("the manifest's candidates are the layered-map pngs, in manifest order", () => {
  const second = pngOf("second map");
  const entries = [
    manifestEntry(PNG, SVG_PATH, "image/svg+xml"),
    manifestEntry(PNG),
    manifestEntry(second, "layered-map-b2.png"),
  ];
  assert.deepEqual(mapImageEntries(manifestOf(...entries)).map((entry) => entry.path), [MAP_PATH, "layered-map-b2.png"]);
  assert.equal(mapImageEntries("nope").length, 0);
});

/* ======================================================= the layout: the paragraph and the line */

const REPORT = { title: TITLE };
const RUN_OK = { status: "ok" };
const DOCUMENT = { markdown: "# Weekly\n\nOne new listing.", assets: [] };
const IMAGE = { cid: CID, alt: MAP_TITLE };

const layout = (extra = {}) => defaultLayout({
  report: REPORT, run: RUN_OK, document: DOCUMENT, link: LINK, deliveryMode: "email_full", ...extra,
});

test("document body + map picture: one cid paragraph after the body, before the footer", () => {
  const mail = layout({ image: IMAGE });
  const picture = `<p><img src="cid:${CID}" alt="${MAP_TITLE}" width="640"></p>`;
  assert.equal(mail.html.split(`cid:${CID}`).length - 1, 1, "exactly one cid reference");
  assert.ok(mail.html.includes(picture), "the paragraph is the layout's own");
  assert.ok(mail.html.indexOf("One new listing.") < mail.html.indexOf(picture), "after the body");
  assert.ok(mail.html.indexOf(picture) < mail.html.indexOf(FOOTER), "before the footer");
  // The text half carries the one fixed line, on its own, after the body and before the footer.
  assert.ok(mail.text.includes(MAP_IMAGE_LINE), `the text half names the map: ${mail.text}`);
  assert.equal(mail.text.split(MAP_IMAGE_LINE).length - 1, 1);
  assert.ok(mail.text.indexOf("One new listing.") < mail.text.indexOf(MAP_IMAGE_LINE));
  assert.ok(mail.text.indexOf(MAP_IMAGE_LINE) < mail.text.indexOf(FOOTER));
  // The footer still ends both halves.
  assert.ok(mail.html.trimEnd().endsWith("</p>"));
  assert.ok(mail.text.trimEnd().endsWith(FOOTER + LINK));
});

test("override body + map picture: the picture follows the step's own body, before the footer", () => {
  const mail = layout({ image: IMAGE, override: { html: "<p>The step's own words.</p>", text: "The step's own words." } });
  const picture = `<p><img src="cid:${CID}" alt="${MAP_TITLE}" width="640"></p>`;
  assert.ok(mail.html.includes(picture));
  assert.ok(mail.html.indexOf("The step&#39;s own words.") >= 0 || mail.html.indexOf("The step's own words.") >= 0);
  assert.ok(mail.html.indexOf(picture) < mail.html.indexOf(FOOTER));
  assert.ok(mail.text.includes("The step's own words."));
  assert.ok(mail.text.indexOf("The step's own words.") < mail.text.indexOf(MAP_IMAGE_LINE));
  assert.ok(mail.text.indexOf(MAP_IMAGE_LINE) < mail.text.indexOf(FOOTER));
});

test("a failed run, an email_link mail and a private-only mail carry no picture and no line", () => {
  const noPicture = (extra) => {
    const mail = layout(extra);
    assert.equal(mail.html.includes(`cid:${CID}`), false, "no cid reference");
    assert.equal(mail.html.includes("<img"), false, "no image tag at all");
    assert.equal(mail.text.includes(MAP_IMAGE_LINE), false, "no map line");
  };
  noPicture({ image: IMAGE, run: { status: "failed", errorText: "The source did not answer." } });
  noPicture({ image: IMAGE, deliveryMode: "email_link" });
  noPicture({
    image: IMAGE, private: true, privateItems: [{ title: "Kernel flaw", severity: "high" }],
  });
  // And a mail with no picture passed at all is exactly today's mail.
  const plain = layout();
  assert.equal(plain.html.includes("cid:"), false);
  assert.equal(plain.text.includes(MAP_IMAGE_LINE), false);
});

test("a cid that is not the report shape is no picture", () => {
  for (const cid of ["map-0123456789abcdef@example.com", "layered-map-0123456789abcdef@crow.invalid", "cid:map"]) {
    const mail = layout({ image: { cid, alt: MAP_TITLE } });
    assert.equal(mail.html.includes("<img"), false, cid);
    assert.equal(mail.text.includes(MAP_IMAGE_LINE), false, cid);
  }
});

test("a body that writes its own cid: image is still stripped by the sanitiser", () => {
  const own = layout({
    override: { html: `<p>Look:</p><p><img src="cid:${CID}" alt="mine"></p>`, text: "Look:" },
  });
  assert.equal(own.html.includes("cid:"), false, "the body's own cid image never survives sanitising");
  // And with a real picture on the same mail, the only cid in the html is the layout's own.
  const both = layout({ image: IMAGE, override: { html: `<p><img src="cid:${CID}"></p>`, text: "x" } });
  assert.equal(both.html.split("cid:").length - 1, 1);
  assert.ok(both.html.includes(`alt="${MAP_TITLE}"`), "the surviving one is the layout's");
});

/* ========================================= the run, the real door, and the manifest it is judged by */

const open = [];
let n = 0;

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

async function runtime(db) {
  await initArtifactsTables(db);
  const dataDir = join(root, "blobs", String(++n));
  mkdirSync(dataDir, { recursive: true });
  const blobs = await createBlobStore(db, dataDir, { forceKind: "local" });
  return { store: bundleStore, initArtifactsTables, blobs, markdownBlocks, limits: bundleLimits.LIMITS };
}

function approvalsDeps(over = {}) {
  return {
    loadSeed: () => ({ seed: SEED }),
    now: () => T0,
    getRun: async () => null,
    senderReady: async () => true,
    registry: REGISTRY,
    getSecrets: () => [],
    ...over,
  };
}

const rowsOf = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

async function recipientFor(db, reportId, address) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Reader", commentTier: null, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
}

/** An adapter source that records every message the real send door hands the adapter. */
function recordingAdapter() {
  const messages = [];
  const adapterFor = async (_account, fn) => fn({
    send: async (message, options) => {
      messages.push({ message, options });
      return {
        messageId: `<recorded-${messages.length}@example.com>`,
        accepted: [message.to[0].address],
        rejected: [],
      };
    },
  });
  return { messages, adapterFor };
}

function deliveryDeps(rt, over = {}) {
  return {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    baseUrl: BASE,
    notify: async () => null,
    holdVersion: async () => ({}),
    artifacts: rt,
    ...over,
  };
}

/**
 * A live `email_full` report whose owner's manual run really ran: the version was written by the real
 * bridge (so its `files_json` is the real manifest of the real blobs) and the first delivery went through
 * the real send door. A second recipient is approved afterwards, so "Send to the rest" has a `pending`
 * row to resend.
 *
 * `blocks` is the run's own answer; `tamperManifest` rewrites what the version write HANDS BACK (the
 * manifest `run.js` passes to the delivery and seals), which is how a store that published other bytes
 * than the document holds is stood in for.
 */
async function ranWorld({ blocks = null, tamperManifest = null } = {}) {
  const db = await freshDb();
  const rt = await runtime(db);
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const scheduleId = Number((await rowsOf(db, "SELECT last_insert_rowid() AS id"))[0].id);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "cccccccccccccccccccccccccccccccc", "weekly-listings", "weekly-listings"],
  });
  const account = await createAccount(db, {
    address: "reports@example.com",
    label: "Reports",
    username: "reports@example.com",
    authKind: "password",
    imap: { host: "imap.example.com", port: 993, security: "ssl" },
    smtp: { host: "smtp.example.com", port: 465, security: "ssl" },
  });
  const { id: reportId } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: TITLE });
  const saved = await saveRecipe(db, { reportId, recipe: RECIPE, authorKind: "owner", registry: REGISTRY });
  await updateReportColumns(db, reportId, {
    schedule_id: scheduleId,
    sender_account_id: account.id,
    delivery_mode: "email_full",
    comment_tier_default: "c",
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, approvalsDeps(), {
    reportId, settings: { sender_account_id: account.id }, actor: OWNER,
  });
  const { id: artifactId } = await bundleStore.createArtifact(db, rt.blobs, {
    title: TITLE, type: "document", source: { markdown: `# ${TITLE}\n\nNo run yet.`, title: TITLE },
    actor: { kind: "session" }, untrusted: true,
  }, { markdownBlocks });
  await updateReportColumns(db, reportId, { artifact_id: artifactId });
  const preview = { id: "prv-1", reportId, kind: "preview", status: "ok", recipeRev: saved.rev };
  await approveGoLive(db, approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1" ? preview : null),
  }), { reportId, previewRunId: "prv-1", actor: OWNER });

  const first = await recipientFor(db, reportId, "first@example.com");
  const firstAdapter = recordingAdapter();
  const writeVersion = makeWriteVersion({ artifacts: rt, now: () => T0 });
  const { runId } = await startRun(db, { now: () => T0 }, { reportId, trigger: "manual", requestedBy: "owner" });
  const document = mapDocument();
  const out = await runWithExpected(db, {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => blocks ?? ({
      items: [{ title: "One new listing" }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document,
      allowedLinks: [],
    }),
    writeVersion: async (wdb, input) => {
      const written = await writeVersion(wdb, input);
      if (!tamperManifest) return written;
      return { ...written, filesJson: tamperManifest(written.filesJson) };
    },
    autoResolveRecipientThreads: async () => {},
    deliver: makeDeliver(deliveryDeps(rt, { adapterFor: firstAdapter.adapterFor })),
  }, runId);

  const second = await recipientFor(db, reportId, "second@example.com");
  await createSendToRest(db, { approvals: approvalsDeps() }, { reportId, runId, actor: OWNER });
  return {
    db, rt, reportId, runId, artifactId, versionN: Number(out.artifactVersion), first, second, out,
    firstMessages: firstAdapter.messages, document,
  };
}

/** The one Content-ID value in a composed message (or null). */
function contentIdIn(raw) {
  const match = /^Content-ID:\s*(<[^>]+>)\s*$/im.exec(raw);
  return match ? match[1] : null;
}

test("the first send carries the map as one inline part, with the html and the text half agreeing", async () => {
  const w = await ranWorld();
  assert.equal(w.out.status, "ok");
  assert.equal(w.firstMessages.length, 1, "the first recipient was mailed through the real door");
  const { message, options } = w.firstMessages[0];
  assert.deepEqual(options, { inlineImage: true }, "the door passes the adapter the one inline-image option");
  assert.equal(message.attachments.length, 1, "exactly one attachment, and it is the picture");
  const [part] = message.attachments;
  assert.equal(part.filename, "map.png");
  assert.equal(part.contentType, "image/png");
  assert.equal(part.contentDisposition, "inline");
  assert.equal(part.cid, CID, "the cid is the first 16 hex of the picture's own sha256");
  assert.deepEqual(Buffer.from(part.content), PNG, "the bytes are the version's own");
  assert.equal(message.html.split(`cid:${CID}`).length - 1, 1, "one cid reference in the html");
  assert.ok(message.html.indexOf(`cid:${CID}`) < message.html.indexOf(FOOTER), "before the footer");
  assert.equal(message.text.split(MAP_IMAGE_LINE).length - 1, 1);
  assert.ok(message.text.indexOf(MAP_IMAGE_LINE) < message.text.indexOf(FOOTER));

  // The RFC 822 of that message: exactly one part with that Content-ID, inline, and the bytes inside it.
  const raw = (await composeRaw(message, options)).toString("utf8");
  assert.equal(raw.match(/Content-ID:/gi).length, 1);
  assert.equal(contentIdIn(raw), `<${CID}>`);
  assert.match(raw, /Content-Disposition:\s*inline/i);
  // Without the option the same message is refused: the Sent copy path has to pass it too.
  await assert.rejects(() => composeRaw(message), (err) => {
    assert.ok(err instanceof MailError);
    assert.equal(err.code, "BAD_INPUT");
    return true;
  });
});

test("a resend carries the same picture, read from the manifest the seal verified", async () => {
  const w = await ranWorld();
  const adapter = recordingAdapter();
  const counts = await deliverPending(w.db, deliveryDeps(w.rt, { adapterFor: adapter.adapterFor }), {
    reportId: w.reportId, runId: w.runId,
  });
  assert.equal(counts.sent, 1, JSON.stringify(counts));
  assert.equal(adapter.messages.length, 1);
  const { message, options } = adapter.messages[0];
  assert.deepEqual(options, { inlineImage: true });
  assert.equal(message.attachments.length, 1);
  assert.equal(message.attachments[0].cid, CID);
  assert.deepEqual(Buffer.from(message.attachments[0].content), PNG, "the stored bytes are the picture");
  assert.ok(message.text.includes(MAP_IMAGE_LINE));
  assert.equal(w.firstMessages.length, 1, "the first send is not repeated");
});

test("a resend whose stored picture no longer hashes to its manifest sends no image", async () => {
  const w = await ranWorld();
  // A blob swapped under its content-address key: still a png, still the right size, other bytes.
  const swapped = pngOf("swapped-picture");
  const key = `sha256/${PNG_SHA}`;
  const tampered = {
    ...w.rt,
    blobs: { ...w.rt.blobs, get: async (name) => (name === key ? swapped : w.rt.blobs.get(name)) },
  };
  const adapter = recordingAdapter();
  const counts = await deliverPending(w.db, deliveryDeps(tampered, { adapterFor: adapter.adapterFor }), {
    reportId: w.reportId, runId: w.runId,
  });
  assert.equal(counts.sent, 1, "the mail still goes");
  assert.equal(adapter.messages.length, 1);
  const { message, options } = adapter.messages[0];
  assert.equal(message.attachments.length, 0, "no inline part at all");
  assert.deepEqual(options, { inlineImage: false });
  assert.equal(message.html.includes("cid:"), false, "no picture in the html");
  assert.equal(message.text.includes(MAP_IMAGE_LINE), false, "no map line either");
  assert.ok(message.text.includes("hatched: Zone A"), "the report itself still went");
});

test("a first send whose manifest does not name the document's bytes carries no image", async () => {
  const other = pngOf("the other picture");
  const w = await ranWorld({
    tamperManifest: (filesJson) => {
      const entries = JSON.parse(filesJson).map((entry) => (entry.path === MAP_PATH
        ? { ...entry, key: `sha256/${createHash("sha256").update(other).digest("hex")}` }
        : entry));
      return JSON.stringify(entries);
    },
  });
  assert.equal(w.firstMessages.length, 1, "the mail went");
  const { message, options } = w.firstMessages[0];
  assert.equal(message.attachments.length, 0, "no inline part");
  assert.deepEqual(options, { inlineImage: false });
  assert.equal(message.html.includes("<img"), false);
  assert.equal(message.text.includes(MAP_IMAGE_LINE), false);
});

test("a run whose only asset is the SVG carries no image", async () => {
  const w = await ranWorld({
    blocks: async () => ({
      items: [{ title: "One new listing" }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: mapDocument({ withPng: false }),
      allowedLinks: [],
    }),
  });
  assert.equal(w.firstMessages.length, 1);
  const { message, options } = w.firstMessages[0];
  assert.equal(message.attachments.length, 0);
  assert.deepEqual(options, { inlineImage: false });
  assert.equal(message.html.includes("cid:"), false);
  assert.equal(message.text.includes(MAP_IMAGE_LINE), false);
});

/* ============================ A PAGE OF PICTURES: several drawings, placed by their markers */

const {
  MAX_EMAIL_IMAGES, MAX_EMAIL_IMAGES_BYTES, emailImagesOf, mapImageGroup,
} = await import("../servers/gateway/reports/email/map-image.js");

/** A group drawing's PNG and the asset name the block writes for it (`--<value>` before `.png`). */
const GROUP_A_BYTES = pngOf("group-77381");
const GROUP_B_BYTES = pngOf("group-77002");
const GROUP_A_PATH = "layered-map-b1--77381.png";
const GROUP_B_PATH = "layered-map-b1--77002.png";

/** The Content-ID a picture's own bytes earn it (the adapter's one shape). */
const cidOf = (bytes) => `map-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}@crow.invalid`;
const CID_A = cidOf(GROUP_A_BYTES);
const CID_B = cidOf(GROUP_B_BYTES);

/** The document a grouped layered map block writes: one ungrouped drawing and one per group. */
function groupDocument() {
  return {
    markdown: [
      `![${MAP_TITLE}](${MAP_PATH})`,
      "",
      "ZIP 77381 map:",
      "",
      "[[map:77381]]",
      "",
      "#### 77381",
      "",
      `![${MAP_TITLE} 77381](${GROUP_A_PATH})`,
      "",
      "#### 77002",
      "",
      `![${MAP_TITLE} 77002](${GROUP_B_PATH})`,
      "",
      "hatched: Zone A",
    ].join("\n"),
    assets: [
      ...mapDocument().assets,
      { path: GROUP_A_PATH, contentType: "image/png", base64: GROUP_A_BYTES.toString("base64") },
      { path: GROUP_B_PATH, contentType: "image/png", base64: GROUP_B_BYTES.toString("base64") },
    ],
  };
}

/** The manifest a grouped version's own write produces, in the order the block wrote the assets. */
function groupManifest() {
  return manifestOf(
    manifestEntry(PNG),
    manifestEntry(GROUP_A_BYTES, GROUP_A_PATH),
    manifestEntry(GROUP_B_BYTES, GROUP_B_PATH),
  );
}

/** A manifest of `count` distinct pictures of `size` bytes each, named as an ungrouped map's assets. */
function pageOfPictures(count, size = 0) {
  const assets = [];
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const head = Buffer.concat([pngOf(`page-${index}`), Buffer.from(`page-${index}`)]);
    const bytes = size > head.length
      ? Buffer.concat([head, Buffer.alloc(size - head.length, 0x2d)])
      : head;
    const path = `layered-map-p${index}.png`;
    assets.push({ path, contentType: "image/png", base64: bytes.toString("base64") });
    entries.push(manifestEntry(bytes, path));
  }
  return { document: { markdown: "", assets }, filesJson: manifestOf(...entries), entries };
}

test("a page of pictures: the ungrouped drawing and both group drawings are approved, in manifest order", () => {
  const images = emailImagesOf(groupDocument(), groupManifest());
  assert.equal(images.length, 3);
  assert.deepEqual(images.map((image) => image.path), [MAP_PATH, GROUP_A_PATH, GROUP_B_PATH]);
  assert.deepEqual(images.map((image) => image.group), [null, "77381", "77002"]);
  assert.equal(images[0].cid, CID, "the ungrouped drawing keeps its own cid");
  assert.equal(images[1].cid, CID_A);
  assert.deepEqual(images[2].png, GROUP_B_BYTES, "each picture's bytes are its own");
  assert.equal(images[1].alt, `${MAP_TITLE} 77381`, "the alt text is read from that picture's own line");
  // The group is the value after `--`, and an ungrouped path has none.
  assert.equal(mapImageGroup(GROUP_A_PATH), "77381");
  assert.equal(mapImageGroup(MAP_PATH), null);
});

test("a picture whose bytes do not hash to its own manifest key is skipped, and the others survive", () => {
  const other = pngOf("not-the-group-picture");
  const tampered = JSON.parse(groupManifest()).map((entry) => (entry.path === GROUP_A_PATH
    ? { ...entry, key: `sha256/${createHash("sha256").update(other).digest("hex")}` }
    : entry));
  const images = emailImagesOf(groupDocument(), JSON.stringify(tampered));
  assert.deepEqual(images.map((image) => image.path), [MAP_PATH, GROUP_B_PATH],
    "one refused drawing costs that drawing only");
  // A picture that is not a png is skipped the same way, and the walk still goes on.
  const notPng = Buffer.from("GIF89a-not-a-png");
  const document = groupDocument();
  document.assets = document.assets.map((asset) => (asset.path === GROUP_B_PATH
    ? { ...asset, base64: notPng.toString("base64") }
    : asset));
  const manifest = JSON.parse(groupManifest()).map((entry) => (entry.path === GROUP_B_PATH
    ? { ...entry, key: `sha256/${createHash("sha256").update(notPng).digest("hex")}` }
    : entry));
  assert.deepEqual(emailImagesOf(document, JSON.stringify(manifest)).map((image) => image.path),
    [MAP_PATH, GROUP_A_PATH]);
});

test("a mail's pictures stop at the total byte cap, the per-mail cap and one part per png", () => {
  assert.equal(MAX_EMAIL_IMAGES, 13);
  assert.equal(MAX_EMAIL_IMAGES_BYTES, 1_200_000);
  // Twelve 100 KB drawings fill the total exactly; the thirteenth would pass it, so it stops there.
  const sized = pageOfPictures(13, 100_000);
  assert.equal(emailImagesOf(sized.document, sized.filesJson).length, 12);
  // Fourteen small drawings are cut at the per-mail cap, not at the total.
  const many = pageOfPictures(MAX_EMAIL_IMAGES + 1);
  assert.equal(emailImagesOf(many.document, many.filesJson).length, MAX_EMAIL_IMAGES);
  // Two identical PNGs share a content address: the first one is kept, and only it.
  const duplicate = {
    markdown: "",
    assets: [
      { path: MAP_PATH, contentType: "image/png", base64: PNG.toString("base64") },
      { path: "layered-map-b2.png", contentType: "image/png", base64: PNG.toString("base64") },
    ],
  };
  const same = emailImagesOf(duplicate, manifestOf(manifestEntry(PNG), manifestEntry(PNG, "layered-map-b2.png")));
  assert.equal(same.length, 1);
  assert.equal(same[0].cid, CID);
});

test("the sanitiser keeps a [[map:<value>]] marker as plain text, which is what the layout reads", async () => {
  const { sanitizeOutgoing } = await import("../servers/gateway/reports/email/sanitize-outgoing.js");
  const clean = sanitizeOutgoing({ html: "<p>ZIP 77381: [[map:77381]]</p>", text: "ZIP 77381: [[map:77381]]" }, []);
  assert.ok(clean.html.includes("[[map:77381]]"), clean.html);
  assert.ok(clean.text.includes("[[map:77381]]"), clean.text);
});

const GROUP_A_IMAGE = { cid: CID_A, alt: "Zone A 77381", group: "77381" };
const GROUP_B_IMAGE = { cid: CID_B, alt: "Zone A 77002", group: "77002" };
const UNGROUPED_IMAGE = { cid: CID, alt: MAP_TITLE };

test("a marker's paragraph places its picture inline, an unplaced picture follows the body, a mixed-in one stays text", () => {
  const mail = layout({
    images: [UNGROUPED_IMAGE, GROUP_A_IMAGE, GROUP_B_IMAGE],
    override: {
      html: "<p>ZIP 77381:</p>\n<p>[[map:77381]]</p>\n<p>Nothing here: [[map:55555]]</p>",
      text: "ZIP 77381:\n\n[[map:77381]]\n\nNothing here: [[map:55555]]",
    },
  });
  // No marker survives in the TEXT half; in the html half only the marker-only paragraph is touched, so the
  // one mixed into a sentence stays the visible text it was (the html is never edited anywhere else).
  assert.equal(mail.text.includes("[[map:"), false, mail.text);
  assert.equal(mail.text.includes("55555"), false);
  assert.ok(mail.html.includes("<p>Nothing here: [[map:55555]]</p>"), mail.html);
  // The marker's paragraph is that picture's own: it stood alone in it, so the picture is the paragraph's
  // whole content, at the group width.
  assert.ok(mail.html.includes(`<p><img src="cid:${CID_A}" alt="Zone A 77381" width="320"></p>`), mail.html);
  assert.equal(mail.html.split(`cid:${CID_A}`).length - 1, 1, "a placed picture is never written twice");
  // The rest follow the body: the ungrouped drawing at 640, the unmarked group drawing at 320, in order.
  const ungrouped = `<p><img src="cid:${CID}" alt="${MAP_TITLE}" width="640"></p>`;
  const grouped = `<p><img src="cid:${CID_B}" alt="Zone A 77002" width="320"></p>`;
  assert.ok(mail.html.includes(ungrouped), mail.html);
  assert.ok(mail.html.includes(grouped), mail.html);
  assert.ok(mail.html.indexOf(`cid:${CID_A}`) < mail.html.indexOf(ungrouped), "after the body");
  assert.ok(mail.html.indexOf(ungrouped) < mail.html.indexOf(grouped), "in list order");
  assert.ok(mail.html.indexOf(grouped) < mail.html.indexOf(FOOTER), "before the footer");
  // One fixed line in the text half, once, whatever the number of pictures.
  assert.equal(mail.text.split(MAP_IMAGE_LINE).length - 1, 1, mail.text);
  assert.ok(mail.text.indexOf(MAP_IMAGE_LINE) < mail.text.indexOf(FOOTER));
});

test("pictures with no marker at all are all written after the body, as today's one picture was", () => {
  const mail = layout({ images: [UNGROUPED_IMAGE, GROUP_A_IMAGE, GROUP_B_IMAGE] });
  for (const image of [UNGROUPED_IMAGE, GROUP_A_IMAGE, GROUP_B_IMAGE]) {
    assert.equal(mail.html.split(`cid:${image.cid}`).length - 1, 1, `${image.cid} is written once`);
  }
  assert.ok(mail.html.includes(`<img src="cid:${CID}" alt="${MAP_TITLE}" width="640">`));
  assert.ok(mail.html.includes(`<img src="cid:${CID_A}" alt="Zone A 77381" width="320">`));
  assert.ok(mail.html.indexOf("One new listing.") < mail.html.indexOf(`cid:${CID}`));
  assert.ok(mail.html.indexOf(`cid:${CID}`) < mail.html.indexOf(`cid:${CID_A}`));
  assert.ok(mail.html.indexOf(`cid:${CID_B}`) < mail.html.indexOf(FOOTER));
  assert.equal(mail.text.split(MAP_IMAGE_LINE).length - 1, 1);
  // An `image` (one picture) is still accepted exactly as it was, and a bad cid is still no picture.
  const single = layout({ image: UNGROUPED_IMAGE });
  assert.ok(single.html.includes(`<p><img src="cid:${CID}" alt="${MAP_TITLE}" width="640"></p>`));
  const refused = layout({ images: [UNGROUPED_IMAGE, { cid: "map-not-the-shape@crow.invalid", alt: "x" }] });
  assert.equal(refused.html.split("cid:").length - 1, 1, "only the report shape is ever written");
  assert.equal(refused.text.split(MAP_IMAGE_LINE).length - 1, 1);
});

test("the send door refuses a 14th picture, a non-png, a bad cid, a repeated cid and a total over the cap", async () => {
  const { sendReportMail } = await import("../servers/gateway/mail/reports-door.js");
  const db = await freshDb();
  const deps = { approvals: approvalsDeps(), getSecrets: () => [], now: () => T0 };
  const cidAt = (index) => `map-${String(index).padStart(16, "0")}@crow.invalid`;
  const call = (extra) => sendReportMail(db, deps, {
    sendId: "rsd-not-there", subject: "Weekly listings", html: "<p>x</p>", text: "x", ...extra,
  });
  const badInput = (err) => {
    assert.equal(err.code, "bad_input", err.message);
    return true;
  };
  const pictures = (count, bytes = PNG) => Array.from({ length: count },
    (_unused, index) => ({ cid: cidAt(index), png: bytes }));
  await assert.rejects(() => call({ inlineImages: pictures(MAX_EMAIL_IMAGES + 1) }), badInput,
    "one picture past the per-mail cap is the caller's mistake");
  await assert.rejects(() => call({ inlineImages: pictures(1).map((one) => ({ ...one, png: Buffer.from("not a png") })) }),
    badInput, "a part that is not a png");
  await assert.rejects(() => call({ inlineImages: [{ cid: "map-short@crow.invalid", png: PNG }] }), badInput,
    "a cid of another shape");
  await assert.rejects(() => call({ inlineImages: [{ cid: cidAt(0), png: PNG }, { cid: cidAt(0), png: PNG }] }), badInput,
    "the same cid twice is one part too many");
  await assert.rejects(() => call({ inlineImages: [] }), badInput, "an empty page is no page");
  await assert.rejects(() => call({ inlineImages: pictures(4, Buffer.concat([PNG, Buffer.alloc(300_000)])) }), badInput,
    "more bytes than one mail may carry");
  // The single picture's own shape is unchanged: it reaches the row read (and answers not_found here).
  await assert.rejects(() => call({ inlineImage: { cid: cidAt(0), png: PNG } }), (err) => err.code === "not_found");
  await assert.rejects(() => call({ inlineImages: pictures(1) }), (err) => err.code === "not_found",
    "a page of one picture is accepted like the single one");
});

/* ================================ the run, the real door, and a mail with a page of pictures */

test("a first send carries every approved picture, one part each, the marked one in place", async () => {
  const w = await ranWorld({
    blocks: {
      items: [{ title: "One new listing" }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: groupDocument(),
      allowedLinks: [],
    },
  });
  assert.equal(w.out.status, "ok", JSON.stringify(w.out).slice(0, 2000));
  assert.equal(w.firstMessages.length, 1, "the first recipient was mailed through the real door");
  const { message, options } = w.firstMessages[0];
  assert.deepEqual(options, { inlineImages: true }, "three pictures take the page's own option");
  assert.equal(message.attachments.length, 3, "one part per approved picture");
  // The artifacts store sorts a version's manifest by path, which is the order the mail reads them in:
  // `layered-map-b1--77002.png`, `layered-map-b1--77381.png`, then the ungrouped `layered-map-b1.png`.
  assert.deepEqual(message.attachments.map((part) => part.cid), [CID_B, CID_A, CID], "in manifest order");
  for (const part of message.attachments) {
    assert.equal(part.contentType, "image/png");
    assert.equal(part.contentDisposition, "inline");
    assert.equal(part.filename, "map.png");
  }
  assert.deepEqual(Buffer.from(message.attachments[1].content), GROUP_A_BYTES);
  // The marked group drawing sits where its marker was; the rest follow the body.
  assert.ok(message.html.includes(`<p><img src="cid:${CID_A}" alt="Zone A: flood map 77381" width="320"></p>`),
    message.html);
  assert.ok(message.html.includes(`<img src="cid:${CID}" alt="${MAP_TITLE}" width="640">`), message.html);
  assert.equal(message.html.includes("[[map:"), false, "no marker text reaches the reader");
  assert.equal(message.text.includes("[[map:"), false);
  for (const cid of [CID, CID_A, CID_B]) {
    assert.equal(message.html.split(`cid:${cid}`).length - 1, 1, `${cid} is referenced once`);
  }
  assert.equal(message.text.split(MAP_IMAGE_LINE).length - 1, 1);
  // The RFC 822 of that message: three Content-ID parts, all inline, in the one related node.
  const raw = (await composeRaw(message, options)).toString("utf8");
  assert.equal(raw.match(/Content-ID:/gi).length, 3);
  assert.equal(raw.match(/Content-Disposition:\s*inline/gi).length, 3);
});

test("a resend carries the same page, each picture read from its own sealed key", async () => {
  const w = await ranWorld({
    blocks: {
      items: [{ title: "One new listing" }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: groupDocument(),
      allowedLinks: [],
    },
  });
  const adapter = recordingAdapter();
  const counts = await deliverPending(w.db, deliveryDeps(w.rt, { adapterFor: adapter.adapterFor }), {
    reportId: w.reportId, runId: w.runId,
  });
  assert.equal(counts.sent, 1, JSON.stringify(counts));
  assert.equal(adapter.messages.length, 1);
  const { message } = adapter.messages[0];
  assert.equal(message.attachments.length, 3, "the resend carries every picture the seal names");
  assert.deepEqual(message.attachments.map((part) => part.cid), [CID_B, CID_A, CID]);
  assert.deepEqual(Buffer.from(message.attachments[0].content), GROUP_B_BYTES, "the stored bytes are the picture");
  assert.equal(w.firstMessages.length, 1, "the first send is not repeated");
});

test("a resend whose stored bytes no longer hash leaves that picture out and keeps the others", async () => {
  const w = await ranWorld({
    blocks: {
      items: [{ title: "One new listing" }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: groupDocument(),
      allowedLinks: [],
    },
  });
  // A blob swapped under its content-address key: still a png, still the right size, other bytes.
  const swapped = pngOf("swapped-group-picture");
  const key = `sha256/${createHash("sha256").update(GROUP_A_BYTES).digest("hex")}`;
  const tampered = {
    ...w.rt,
    blobs: { ...w.rt.blobs, get: async (name) => (name === key ? swapped : w.rt.blobs.get(name)) },
  };
  const adapter = recordingAdapter();
  const counts = await deliverPending(w.db, deliveryDeps(tampered, { adapterFor: adapter.adapterFor }), {
    reportId: w.reportId, runId: w.runId,
  });
  assert.equal(counts.sent, 1, "the mail still goes");
  const { message, options } = adapter.messages[0];
  assert.deepEqual(message.attachments.map((part) => part.cid), [CID_B, CID]);
  assert.deepEqual(options, { inlineImages: true });
  assert.equal(message.html.includes(`cid:${CID_A}`), false, "the refused picture is not referenced");
  assert.equal(message.text.split(MAP_IMAGE_LINE).length - 1, 1, "the map line is still written");
  assert.ok(message.text.includes("hatched: Zone A"), "the report itself still went");
});

/* ====== A MARKER IS BLOCK-ONLY: the html half is never edited outside a marker's own paragraph ====== */
//
// The html is edited AFTER it was sanitised and after its links were judged, and only ONE shape is touched
// there: a `<p>` whose whole content is one marker. Everything else a marker can sit in — a paragraph's
// words, the `href` the sanitiser keeps verbatim — is left BYTE-IDENTICAL, so the half the judge read is the
// half the reader gets. The text half is the one that blanks markers, with ONE space each: deleting them
// there would join `evil.co` + `m/p` into `evil.com/p` (a run no judge saw).

const MARKED_WORD = "evil.co[[map:77381]]m/p";

test("a marker mixed into a paragraph's words is never placed, and the picture goes after the body", () => {
  const mail = layout({ images: [GROUP_A_IMAGE], override: { html: `<p>${MARKED_WORD}</p>`, text: MARKED_WORD } });
  // The html half is byte-identical: the marker stays the visible text it is, and `evil.com` is never formed.
  assert.ok(mail.html.includes(`<p>${MARKED_WORD}</p>`), mail.html);
  assert.equal(mail.html.includes("evil.com"), false, mail.html);
  // ONE space in the text half: the two pieces of the word stay two words a client never joins.
  assert.equal(mail.text.includes("[[map:"), false, mail.text);
  assert.equal(mail.text.includes("evil.com"), false, mail.text);
  assert.ok(mail.text.includes("evil.co m/p"), mail.text);
  // No picture is placed there: the group's picture went after the body, where every unplaced picture goes.
  assert.equal(mail.html.includes("evil.co <img"), false, mail.html);
  assert.ok(mail.html.includes(`<p><img src="cid:${CID_A}" alt="Zone A 77381" width="320"></p>`), mail.html);
  assert.ok(mail.html.indexOf(`</p>`) < mail.html.indexOf(`cid:${CID_A}`), mail.html);
});

test("a marker inside an attribute value is never placed and never edited: the tag stays whole", () => {
  // The one value the sanitiser keeps verbatim is an anchor's href (a `title`/`alt` is not kept at all),
  // so a marker can only reach the sanitised html from inside a URL — and that URL is never rewritten.
  const target = `https://good.example/x[[map:77381]]`;
  const mail = layout({
    images: [GROUP_A_IMAGE],
    allowedLinks: [target],
    override: {
      html: `<p><a href="${target}" title="[[map:77381]] x">Zone map</a></p>`,
      text: "Zone map",
    },
  });
  const tag = /<a[^>]*>/.exec(mail.html);
  assert.ok(tag, mail.html);
  // The allowed href is byte-identical: no space where the marker was, no `<img` in or after it inside the
  // tag, and the value still ends where its own `>` is. (A `"` of an `<img ...>` written in there would have
  // ended it early, and a blanked marker would have edited a link the judge passed.)
  assert.ok(mail.html.includes(`<a href="${target}">Zone map</a>`), mail.html);
  assert.equal(tag[0].includes("<img"), false, tag[0]);
  assert.equal(/href="([^"]*)"/.exec(tag[0])[1], target, "the allowed href is byte-identical");
  assert.match(mail.html, /<a href="[^"<>]*">Zone map<\/a>/);
  // A `title` is words a reader reads, and the sanitiser keeps neither it nor any other free-text value
  // on a tag, so a marker written there never reaches this layout at all.
  assert.equal(mail.html.includes("title="), false, mail.html);
  // The group's picture, unplaced, went after the body — never into that tag.
  assert.ok(mail.html.indexOf(`<p><img src="cid:${CID_A}`) > mail.html.indexOf("</a>"), mail.html);
  // The same holds for a marker naming no group this mail carries at all: an allowed href is never edited.
  const other = layout({
    images: [GROUP_A_IMAGE],
    allowedLinks: ["https://example.com/[[map:77001]]"],
    override: { html: '<p><a href="https://example.com/[[map:77001]]">Zone</a></p>', text: "Zone" },
  });
  assert.ok(other.html.includes('<a href="https://example.com/[[map:77001]]">Zone</a>'), other.html);
  assert.equal(/<a[^>]*>/.exec(other.html)[0].includes("<img"), false, "no <img in or after it inside the tag");
});

test("the sanitiser keeps no markup characters in a value, which is what makes a run between tags text", async () => {
  const { sanitizeOutgoing } = await import("../servers/gateway/reports/email/sanitize-outgoing.js");
  const target = `https://good.example/x[[map:77381]]`;
  const clean = sanitizeOutgoing({
    html: `<p><a href="${target}" title="[[map:77381]] x">Zone map</a></p>`
      + `<p><img src="data:image/png;base64,iVBORw0KGgo=" alt="[[map:77381]]" title="a > b" width="40"></p>`
      + `<p><a href="https://good.example/a?q=<x>&b=2">Zone map</a></p>`,
    text: "Zone map",
  }, [target, "https://good.example/a?q=<x>&b=2"]);
  // A marker in a free-text attribute is dropped with the attribute: nothing to place, nothing to blank.
  assert.equal(clean.html.includes("title="), false, clean.html);
  assert.equal(clean.html.includes("alt="), false, clean.html);
  assert.ok(clean.html.includes(`<img src="data:image/png;base64,iVBORw0KGgo=" width="40" />`), clean.html);
  // A marker inside the one value that survives arrives verbatim, and a `<`/`>` written into a value is a
  // character reference — so in the sanitised html every raw `<`/`>` is a tag delimiter, and a marker
  // inside an attribute value can never be the whole run between a `>` and the next `<`.
  assert.ok(clean.html.includes(`<a href="${target}">Zone map</a>`), clean.html);
  assert.ok(clean.html.includes('href="https://good.example/a?q=&lt;x&gt;&amp;b=2"'), clean.html);
  const notMarkup = clean.html.replace(/<\/?[a-zA-Z][^<>]*>/g, "");
  assert.equal(notMarkup.includes("<"), false, clean.html);
  assert.equal(notMarkup.includes(">"), false, clean.html);
});

test("a marker that is its paragraph's whole content places its picture, with or without whitespace", () => {
  const rows = [
    ["<p>[[map:77381]]</p>", `<p><img src="cid:${CID_A}" alt="Zone A 77381" width="320"></p>`],
    ["<p> [[map:77381]] </p>", `<p><img src="cid:${CID_A}" alt="Zone A 77381" width="320"></p>`],
  ];
  for (const [html, expected] of rows) {
    const mail = layout({ images: [GROUP_A_IMAGE], override: { html, text: "Zone map." } });
    assert.ok(mail.html.includes(expected), `${html} → ${mail.html}`);
    assert.equal(mail.html.split(`cid:${CID_A}`).length - 1, 1, "placed once, and never written after the body too");
    assert.equal(mail.html.includes("[[map:"), false, mail.html);
    assert.ok(mail.text.includes(MAP_IMAGE_LINE), mail.text);
  }
  // Two markers in one paragraph are not that paragraph's whole content: neither is placed, the paragraph is
  // left exactly as it is, and the group's picture is written after the body instead.
  const two = layout({ images: [GROUP_A_IMAGE], override: { html: "<p>[[map:77381]] [[map:77381]]</p>", text: "x" } });
  assert.ok(two.html.includes("<p>[[map:77381]] [[map:77381]]</p>"), two.html);
  assert.equal(two.html.split(`cid:${CID_A}`).length - 1, 1, "the picture is written once, after the body");
  assert.ok(two.html.indexOf("</p>") < two.html.indexOf(`cid:${CID_A}`), two.html);
});

test("a mail with no picture at all removes a marker-only paragraph and blanks the text half's markers", () => {
  const mail = layout({
    override: {
      html: "<p>ZIP ::[[map:77381]]:: 77381</p>\n<p>[[map:77002]]</p>",
      text: "ZIP ::[[map:77381]]:: 77381\n\n[[map:77002]]",
    },
  });
  // The html half: the marker-only paragraph goes WHOLE (no reader is shown the syntax there), and the words
  // of the other one keep their marker byte-identical.
  assert.equal(mail.html.includes("77002"), false, mail.html);
  assert.ok(mail.html.includes("<p>ZIP ::[[map:77381]]:: 77381</p>"), mail.html);
  // The text half blanks every marker with ONE space: the words on either side never join.
  assert.equal(mail.text.includes("[[map:"), false, mail.text);
  assert.ok(mail.text.includes("ZIP :: :: 77381"), mail.text);
  assert.equal(mail.html.includes("<img"), false);
  assert.equal(mail.text.includes(MAP_IMAGE_LINE), false);
});

test("the placeholder value a marker carries is never placed and never joined: `evil.co[[map:x]]m`", () => {
  const marked = "evil.co[[map:x]]m";
  const mail = layout({ images: [GROUP_A_IMAGE], override: { html: `<p>${marked}</p>`, text: marked } });
  // A value of another group (or none) is still just text: the html is untouched, no `evil.com` anywhere.
  assert.ok(mail.html.includes(`<p>${marked}</p>`), mail.html);
  assert.equal(mail.html.includes("evil.com"), false, mail.html);
  // The text half becomes `evil.co m` — one space, never the empty string, and the picture is not placed.
  assert.ok(mail.text.includes("evil.co m"), mail.text);
  assert.equal(mail.text.includes("evil.com"), false, mail.text);
  assert.equal(mail.text.includes("[[map:"), false, mail.text);
  assert.equal(mail.html.includes(`<p><img src="cid:${CID_A}`), true, "the unplaced picture follows the body");
});