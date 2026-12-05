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