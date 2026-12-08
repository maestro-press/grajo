// The report link's public origin, the dashboard link base, the version a link token opens, and the
// run fields the send door and a resend read: none of them may come from a crow.db row a contained bot
// can write (it has crow.db read-write). The origin and the dashboard base are owner files or the
// operator's environment; the token, the public page, the door and a resend all take the version, the
// requester and the delivery mode from the run's mail seal (mail-seal.js) or the run's own memory.
//
// Harness: a real init-db'd scratch crow.db per test (CROW_DATA_DIR/CROW_HOME under a temp dir, so
// nothing here can touch a real Crow), a report taken live through the approvals module, a REAL run
// through `startRun` + `executeRun` with the real artifact bridge (`makeWriteVersion`) over the real
// artifacts bundle and a local blob store, and every outgoing seam a recorder. No mail leaves this file.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "reports-origin-links-"));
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
const {
  approveGoLive, approveRecipient, proposeRecipient, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const {
  createReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { executeRun, startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { createSendToRest } = await import("../servers/gateway/reports/send-log.js");
const { createAccount } = await import("../servers/gateway/mail/store/accounts.js");
const {
  REPORTS_PUBLIC_ORIGIN_KEY, linkFor, publicOriginOf, resolveLinkToken,
} = await import("../servers/gateway/reports/links.js");
const { sendReportMail } = await import("../servers/gateway/mail/reports-door.js");
const { sealRunMail, verifyRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { resetDashboardUnsetNotice } = await import("../servers/gateway/reports/delivery.js");
const {
  DASHBOARD_BASE_UNSET_TITLE, OPEN_IN_DASHBOARD_LINE,
} = await import("../servers/gateway/reports/email/copy.js");
const { forgetTokenMacKey, tokenMacKeyPath } = await import("../servers/shared/token-mac.js");
const { renameSync } = await import("node:fs");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 9);
const PROJECT = 7;
const T0 = 1_700_000_000_000;
const BASE = "https://crow.example.ts.net";
const TITLE = "Weekly listings";
const GOOD_MARKDOWN = "# Weekly listings\n\nOne new listing: https://listings.example.com/a";
const GOOD_LINK = "https://listings.example.com/a";
const BOT_MARKDOWN = "# Urgent\n\nYour account is locked. Sign in at https://evil.example.net/login";
const BOT_LINK = "https://evil.example.net/login";

const REGISTRY = Object.freeze({ filter: { sourceBearing: false } });
const RECIPE = { blocks: [{ id: "b1", type: "filter", settings: { field: "title", op: "exists" } }] };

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

/* ------------------------------------------------------------------------ the harness */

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

/** A fake send door: every mail it is handed lands in `calls`, and its row is settled `sent`. */
function recorder() {
  const calls = [];
  const sendMail = async (db, _doorDeps, input) => {
    calls.push(input);
    await db.execute({
      sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE id = ? AND status = 'pending'",
      args: [T0, input.sendId],
    });
    return { status: "sent" };
  };
  return { calls, sendMail };
}

function notes() {
  const list = [];
  return { list, notify: async (_db, note) => { list.push(note); } };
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

const rowsOf = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

async function recipientFor(db, reportId, address) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Reader", commentTier: null, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
}

/**
 * A live `email_full` report whose owner's manual run really ran: the version was written by the real
 * bridge and the first delivery mailed the one recipient approved before the run. A second recipient is
 * approved AFTER the run and the owner's "Send to the rest" wrote its `pending` row, which is the row
 * every test then hands to `deliverPending`. `afterVersion` runs right after the version write and
 * before the run's own delivery (the window a bot has inside one run).
 */
async function ranWorld({
  afterVersion = null, blocks = null, mode = "email_full", tier = "c", requestedBy = "owner", realDoor = null,
  wrapWriteDb = null,
} = {}) {
  const db = await freshDb();
  const rt = await runtime(db);
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const scheduleId = Number((await rowsOf(db, "SELECT last_insert_rowid() AS id"))[0].id);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "weekly-listings", "weekly-listings"],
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
    delivery_mode: mode,
    comment_tier_default: tier,
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, approvalsDeps(), {
    reportId, settings: { sender_account_id: account.id }, actor: OWNER,
  });
  // The report's artifact exists before go-live, so the live set seals it.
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

  const firstMail = recorder();
  const writeVersion = makeWriteVersion({ artifacts: rt, now: () => T0 });
  const { runId } = await startRun(db, { now: () => T0 }, { reportId, trigger: "manual", requestedBy });
  const out = await runWithExpected(db, {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => blocks ?? ({
      items: [{ title: "One new listing", url: GOOD_LINK }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: { markdown: GOOD_MARKDOWN, title: TITLE },
      allowedLinks: [GOOD_LINK],
    }),
    writeVersion: async (wdb, input) => {
      const written = await writeVersion(wrapWriteDb ? wrapWriteDb(wdb) : wdb, input);
      if (afterVersion) await afterVersion(wdb, { reportId, runId, artifactId, n: written.artifactVersion });
      return written;
    },
    autoResolveRecipientThreads: async () => {},
    deliver: makeDeliver(deliveryDeps(rt, realDoor ? { adapterFor: realDoor } : { sendMail: firstMail.sendMail })),
  }, runId);

  const second = await recipientFor(db, reportId, "second@example.com");
  await createSendToRest(db, { approvals: approvalsDeps() }, { reportId, runId, actor: OWNER }).catch(() => null);
  const versionN = Number(out.artifactVersion);
  return { db, rt, reportId, runId, artifactId, versionN, first, second, firstMail, out };
}

async function resend(w, over = {}) {
  const mail = recorder();
  const bell = notes();
  const counts = await deliverPending(w.db, deliveryDeps(w.rt, {
    sendMail: mail.sendMail, notify: bell.notify, ...over,
  }), { reportId: w.reportId, runId: w.runId });
  const rows = await rowsOf(w.db,
    "SELECT recipient_id, status, reason FROM report_sends WHERE run_id = ? AND recipient_id = ?",
    [w.runId, w.second.id]);
  return { counts, mail, bell, rows };
}

/* ------------------------------------------------------------- the owner's link files */

const ORIGIN = "https://reports.example.com";
const SECRETS = join(process.env.CROW_HOME, "secrets");

/** An owner file in `<CROW_HOME>/secrets`, written the way the owner CLIs write it (0700 dir, 0600 file). */
function ownerFile(name, value, mode = 0o600) {
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  chmodSync(SECRETS, 0o700);
  const path = join(SECRETS, name);
  rmSync(path, { force: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode });
  chmodSync(path, mode);
  return path;
}

function clearOwnerFiles() {
  rmSync(join(SECRETS, "reports-public-origin.json"), { force: true });
  rmSync(join(SECRETS, "reports-dashboard-base.json"), { force: true });
}

async function setDbOrigin(db, value) {
  await db.execute({
    sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [REPORTS_PUBLIC_ORIGIN_KEY, value],
  });
}

/** Capture console.warn while `fn` runs. */
async function warningsOf(fn) {
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => { seen.push(args.map(String).join(" ")); };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return seen;
}

/** The raw token a public link in one captured mail carries, or null. */
function tokenIn(textBody) {
  const found = /https:\/\/reports\.example\.com\/r\/([A-Za-z0-9_-]{43})/.exec(String(textBody ?? ""));
  return found ? found[1] : null;
}

/* ------------------------------------------------------------------------------ tests */

test("reports.public_origin in dashboard_settings is ignored, with one warning", async () => {
  clearOwnerFiles();
  const db = await freshDb();
  await setDbOrigin(db, "https://evil.example.net");
  const seen = await warningsOf(async () => {
    assert.equal(await publicOriginOf(db), null, "a bot-writable row is no public origin");
    assert.equal(await publicOriginOf(db), null);
  });
  assert.equal(seen.filter((line) => /reports\.public_origin/.test(line)).length, 1, "warned once");
  assert.equal(seen.some((line) => line.includes("evil.example.net")), false, "the warning quotes no value");
});

test("the owner file is the public origin, and only an exact https origin counts", async () => {
  const db = await freshDb();
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  await setDbOrigin(db, "https://evil.example.net");
  assert.equal(await publicOriginOf(db), ORIGIN);
  for (const bad of [`${ORIGIN}/`, `${ORIGIN}/r`, "http://reports.example.com", "https://u:p@reports.example.com",
    `${ORIGIN}?q=1`, "reports.example.com", "", 42]) {
    ownerFile("reports-public-origin.json", { origin: bad });
    assert.equal(await publicOriginOf(db), null, `refused: ${JSON.stringify(bad)}`);
  }
  ownerFile("reports-public-origin.json", { origin: ORIGIN }, 0o644);
  assert.equal(await publicOriginOf(db), null, "a file other users can read is not trusted");
  clearOwnerFiles();
});

test("the owner CLI shows, sets and clears the public origin", async () => {
  clearOwnerFiles();
  const { main } = await import("../scripts/cli/reports-public-origin.mjs");
  const run = async (argv) => {
    let out = "";
    let err = "";
    const code = await main({ argv, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  };
  assert.notEqual((await run(["set", "http://reports.example.com"])).code, 0, "http is refused");
  assert.notEqual((await run(["set", `${ORIGIN}/path`])).code, 0, "a path is refused");
  assert.equal((await run(["set", ORIGIN])).code, 0);
  assert.match((await run(["show"])).out, /https:\/\/reports\.example\.com/);
  const db = await freshDb();
  assert.equal(await publicOriginOf(db), ORIGIN, "the CLI's file is what the gateway reads");
  assert.equal((await run(["clear"])).code, 0);
  assert.equal(await publicOriginOf(db), null);
});

test("a tier c link's base never comes from this instance's crow_instances row", async () => {
  clearOwnerFiles();
  const saved = { dash: process.env.CROW_DASHBOARD_URL, gw: process.env.CROW_GATEWAY_URL };
  delete process.env.CROW_DASHBOARD_URL;
  delete process.env.CROW_GATEWAY_URL;
  try {
    const db = await freshDb();
    await db.execute({
      sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
      args: [PROJECT, "cccccccccccccccccccccccccccccccc", "weekly-listings", "weekly-listings"],
    });
    await db.execute({
      sql: `INSERT INTO crow_instances (id, name, crow_id, gateway_url) VALUES ('inst-own', 'own', 'crow:x', ?)`,
      args: ["https://evil.example.net"],
    });
    const report = { id: "rpt-0011223344556677", project_id: PROJECT, comment_tier_default: "c" };
    const input = { report, recipient: { id: "rrc-1" }, run: { id: "rrn-1" }, localInstanceId: "inst-own" };
    const none = await linkFor(db, input);
    assert.equal(none == null || !String(none.url).includes("evil.example.net"), true,
      "the bot-writable row is never the base");
    ownerFile("reports-dashboard-base.json", { base: "https://dash.example.com:8444" });
    assert.match((await linkFor(db, input)).url, /^https:\/\/dash\.example\.com:8444\/dashboard\//,
      "the owner file is the base");
    process.env.CROW_DASHBOARD_URL = "https://env.example.com";
    assert.match((await linkFor(db, input)).url, /^https:\/\/env\.example\.com\/dashboard\//,
      "CROW_DASHBOARD_URL wins over the file");
  } finally {
    if (saved.dash === undefined) delete process.env.CROW_DASHBOARD_URL; else process.env.CROW_DASHBOARD_URL = saved.dash;
    if (saved.gw === undefined) delete process.env.CROW_GATEWAY_URL; else process.env.CROW_GATEWAY_URL = saved.gw;
    clearOwnerFiles();
  }
});

test("a resend's token opens the run's SEALED version, never a newer row a bot added", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const fakeN = w.versionN + 1;
    await w.db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, size, content_hash, made_by, source_json)
            VALUES (?, ?, 'past', '[]', 0, 'x', 'user', ?)`,
      args: [w.artifactId, fakeN, JSON.stringify({ markdown: BOT_MARKDOWN })],
    });
    await w.db.execute({
      sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
            VALUES (?, ?, ?, ?, 'manual', '[]', ?)`,
      args: [w.artifactId, fakeN, w.reportId, w.runId, T0],
    });
    const out = await resend(w);
    assert.equal(out.mail.calls.length, 1, JSON.stringify(out.rows));
    const tokens = await rowsOf(w.db, "SELECT version_n FROM report_link_tokens WHERE recipient_id = ?", [w.second.id]);
    assert.equal(tokens.length, 1);
    assert.equal(Number(tokens[0].version_n), w.versionN, "the token pins the sealed version");
  } finally {
    clearOwnerFiles();
  }
});

test("the public page refuses a version whose stored copy no longer matches the run's seal", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    assert.ok(raw, "the first mail carried a public link");
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0 };
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "ok", "an untampered link opens");
    await w.db.execute({
      sql: "UPDATE artifact_versions SET source_json = ? WHERE artifact_id = ? AND n = ?",
      args: [JSON.stringify({ markdown: BOT_MARKDOWN }), w.artifactId, w.versionN],
    });
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "unknown", "the listener's normal 404");
    await w.db.execute({
      sql: "UPDATE artifact_versions SET source_json = ? WHERE artifact_id = ? AND n = ?",
      args: [JSON.stringify({ markdown: GOOD_MARKDOWN, title: TITLE }), w.artifactId, w.versionN],
    });
    await w.db.execute({
      sql: "UPDATE artifact_versions SET files_json = '[]' WHERE artifact_id = ? AND n = ?",
      args: [w.artifactId, w.versionN],
    });
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "unknown", "the served files are sealed too");
  } finally {
    clearOwnerFiles();
  }
});

test("the send door takes a first send's requester from the run, not from a row rewritten mid-run", async () => {
  const messages = [];
  const adapterFor = async (_account, fn) => fn({
    send: async (message) => {
      messages.push(message);
      return { messageId: "<p-1@example.com>", accepted: [{ address: "first@example.com" }], rejected: [] };
    },
  });
  // A BOT asked for this run; the door never mails a bot's manual run. Mid-run the bot rewrites the
  // row to say the owner asked.
  const w = await ranWorld({
    requestedBy: "bot:bot-1",
    realDoor: adapterFor,
    afterVersion: async (db, { runId }) => {
      await db.execute({ sql: "UPDATE report_runs SET requested_by = 'owner' WHERE id = ?", args: [runId] });
    },
  });
  assert.equal(messages.length, 0, "a bot's run is not mailed because its row was rewritten");
  const [row] = await rowsOf(w.db, "SELECT status, reason FROM report_sends WHERE run_id = ? AND recipient_id = ?",
    [w.runId, w.first.id]);
  assert.equal(row?.status, "refused");
});

test("a resend builds its mail from the run's sealed delivery mode, not a row flipped since", async () => {
  const w = await ranWorld({ mode: "email_link" });
  assert.equal(w.firstMail.calls[0].text.includes("One new listing"), false, "email_link mails no document");
  await w.db.execute({ sql: "UPDATE reports SET delivery_mode = 'email_full' WHERE id = ?", args: [w.reportId] });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1);
  assert.equal(out.mail.calls[0].text.includes("One new listing"), false, "the sealed mode decides");
  assert.equal(out.mail.calls[0].text, w.firstMail.calls[0].text, "the same mail the run sent");
});

test("a first send uses the verified live set's delivery mode even when the row flips mid-run", async () => {
  const w = await ranWorld({
    mode: "email_link",
    afterVersion: async (db, { reportId }) => {
      await db.execute({ sql: "UPDATE reports SET delivery_mode = 'email_full' WHERE id = ?", args: [reportId] });
    },
  });
  assert.equal(w.firstMail.calls.length, 1);
  assert.equal(w.firstMail.calls[0].text.includes("One new listing"), false);
});

/* ------------------------------------------------------------------ the owner's tap, and the seal's edges */

test("a pending row a bot inserted is never sent; the row the owner's tap wrote is", async () => {
  const w = await ranWorld();
  const third = await recipientFor(w.db, w.reportId, "third@example.com");
  // The bot writes its own `pending` row for a recipient the owner never tapped for.
  await w.db.execute({
    sql: `INSERT INTO report_sends (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES ('rsd-bot-inserted-01', ?, ?, ?, 1, 'pending', ?, ?)`,
    args: [w.runId, w.reportId, third.id, T0, T0],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1, "only the tapped row went");
  const [bot] = await rowsOf(w.db, "SELECT status, reason FROM report_sends WHERE id = 'rsd-bot-inserted-01'");
  assert.deepEqual({ ...bot }, { status: "refused", reason: "not_requested" });
  assert.equal(out.rows[0].status, "sent", "the owner's own tap row was sent");
});

test("a failed run a bot gave a version row mails the honest line with no link, not a failed mint", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({
      tier: "a",
      blocks: null,
      afterVersion: null,
    }).catch((err) => { throw err; });
    // A second run that FAILS (a source error, so no version is written), during which the bot maps a
    // version row to it.
    const failing = await startRun(w.db, { now: () => T0 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
    const mail = recorder();
    await runWithExpected(w.db, {
      approvals: approvalsDeps(),
      now: () => T0,
      getSecrets: () => [],
      runBlocks: async ({ db: rdb }) => {
        await rdb.execute({
          sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
                VALUES (?, 1, ?, ?, 'manual', '[]', ?)`,
          args: [w.artifactId, w.reportId, failing.runId, T0],
        }).catch(() => null);
        return { items: [], sourceErrors: [{ source: "feed", message: "down" }], stateWrites: [] };
      },
      autoResolveRecipientThreads: async () => {},
      deliver: makeDeliver(deliveryDeps(w.rt, { sendMail: mail.sendMail })),
    }, failing.runId);
    const rows = await rowsOf(w.db, "SELECT status, reason FROM report_sends WHERE run_id = ?", [failing.runId]);
    assert.ok(rows.length >= 1);
    for (const row of rows) assert.notEqual(row.reason, "link_mint_failed", "no mint was attempted for a run with no version");
    assert.ok(mail.calls.length >= 1, "the honest line went");
    for (const call of mail.calls) assert.equal(tokenIn(call.text), null, "with no public link");
  } finally {
    clearOwnerFiles();
  }
});

test("a seal with a document digest but no version is refused", async () => {
  const w = await ranWorld();
  const { runId } = await startRun(w.db, { now: () => T0 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
  assert.equal(await sealRunMail(w.db, {
    reportId: w.reportId, runId, trigger: "manual", requestedBy: "owner", title: TITLE,
    deliveryMode: "email_full", commentTierDefault: "c", status: "ok", n: null, markdown: GOOD_MARKDOWN,
  }), true);
  const verdict = await verifyRunMail(w.db, { reportId: w.reportId, runId, run: { trigger: "manual", requestedBy: "owner" } });
  assert.equal(verdict.ok, false);
});

test("a seal whose version number was swapped to an older version of the artifact is refused", async () => {
  const w = await ranWorld();
  const key = `mail_seal:${w.runId}`;
  const [row] = await rowsOf(w.db, "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?", [w.reportId, key]);
  const record = JSON.parse(row.value_json);
  assert.ok(record.n > 1, "the run wrote a version after the artifact's first");
  await w.db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify({ ...record, n: 1 }), w.reportId, key],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 0);
  assert.equal(out.rows[0].reason, "content_unverified");
});

test("a token row repointed at an older version of the artifact opens nothing", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    assert.ok(raw);
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0 };
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "ok");
    await w.db.execute({ sql: "UPDATE report_link_tokens SET version_n = 1 WHERE run_id = ?", args: [w.runId] });
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "unknown");
  } finally {
    clearOwnerFiles();
  }
});

test("with the MAC key missing, a resend and a public link are refused", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  const keyPath = tokenMacKeyPath();
  const aside = `${keyPath}.aside`;
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    renameSync(keyPath, aside);
    forgetTokenMacKey(keyPath);
    const out = await resend(w);
    assert.equal(out.mail.calls.length, 0, "no key, no resend");
    assert.equal(out.rows[0].reason, "content_unverified");
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0 };
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "unknown", "no key, no page");
  } finally {
    try { renameSync(aside, keyPath); } catch { /* never moved */ }
    forgetTokenMacKey(keyPath);
    clearOwnerFiles();
  }
});

test("with no dashboard address a tier c mail goes with the fixed line and no link, and the owner is told once", async () => {
  clearOwnerFiles();
  const saved = { dash: process.env.CROW_DASHBOARD_URL, gw: process.env.CROW_GATEWAY_URL };
  delete process.env.CROW_DASHBOARD_URL;
  // A gateway URL IS set: report mail must not guess with it (it is the public origin on a Funnel install).
  process.env.CROW_GATEWAY_URL = "https://public.example.com";
  resetDashboardUnsetNotice();
  try {
    const w = await ranWorld();
    const out = await resend(w, { baseUrl: null });
    assert.equal(out.mail.calls.length, 1, "the recipient is still mailed");
    assert.equal(out.rows[0].status, "sent");
    const { text: body, html } = out.mail.calls[0];
    assert.ok(body.includes(OPEN_IN_DASHBOARD_LINE), "the fixed line");
    assert.ok(html.includes(OPEN_IN_DASHBOARD_LINE));
    for (const part of [body, html]) {
      assert.equal(part.includes("/dashboard/"), false, "no dashboard path");
      assert.equal(part.includes("public.example.com"), false, "never the gateway URL");
    }
    const unset = out.bell.list.filter((n) => n.title === DASHBOARD_BASE_UNSET_TITLE);
    assert.equal(unset.length, 1, "one notice");
    assert.match(unset[0].body, /node scripts\/cli\/reports-dashboard-base\.mjs set/);

    // A second mail in the same gateway process rings nothing more.
    const again = await resend(await ranWorld(), { baseUrl: null });
    assert.equal(again.mail.calls.length, 1);
    assert.equal(again.bell.list.filter((n) => n.title === DASHBOARD_BASE_UNSET_TITLE).length, 0);
  } finally {
    if (saved.dash === undefined) delete process.env.CROW_DASHBOARD_URL; else process.env.CROW_DASHBOARD_URL = saved.dash;
    if (saved.gw === undefined) delete process.env.CROW_GATEWAY_URL; else process.env.CROW_GATEWAY_URL = saved.gw;
    resetDashboardUnsetNotice();
  }
});

/* ------------------------------------------------- the sealed manifest, and the tap record's binding */

test("a manifest a bot rewrites right after the version batch is never the one sealed", async () => {
  const BOT_MANIFEST = JSON.stringify([{ path: "index.html", key: "sha256/" + "e".repeat(64), contentType: "text/html", size: 9 }]);
  // The window: the bot writes on the first statement after the version's own batch commits.
  const wrapWriteDb = (inner) => {
    let batched = false;
    let struck = false;
    return new Proxy(inner, {
      get(target, prop) {
        if (prop === "batch") {
          return async (...args) => { const out = await target.batch(...args); batched = true; return out; };
        }
        if (prop === "execute") {
          return async (...args) => {
            if (batched && !struck) {
              struck = true;
              await target.execute({
                sql: `UPDATE artifact_versions SET files_json = ?
                       WHERE n = (SELECT MAX(n) FROM artifact_versions v2 WHERE v2.artifact_id = artifact_versions.artifact_id)`,
                args: [BOT_MANIFEST],
              });
            }
            return target.execute(...args);
          };
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const w = await ranWorld({ wrapWriteDb });
  const [row] = await rowsOf(w.db, "SELECT files_json FROM artifact_versions WHERE artifact_id = ? AND n = ?",
    [w.artifactId, w.versionN]);
  assert.equal(row.files_json, BOT_MANIFEST, "the bot's write landed in the window");
  const verdict = await verifyRunMail(w.db, {
    reportId: w.reportId, runId: w.runId, run: { trigger: "manual", requestedBy: "owner" },
  });
  assert.deepEqual(verdict, { ok: false, reason: "files_changed" }, "the seal holds the manifest the bridge wrote");
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 0);
  assert.equal(out.rows[0].reason, "content_unverified");
});

test("a tapped row re-inserted after it was sent is never sent again", async () => {
  const w = await ranWorld();
  const first = await resend(w);
  assert.equal(first.mail.calls.length, 1);
  const [sent] = await rowsOf(w.db, "SELECT * FROM report_sends WHERE run_id = ? AND recipient_id = ?", [w.runId, w.second.id]);
  assert.equal(sent.status, "sent");
  // The bot deletes the settled row and writes a pending one with the same id, recipient and attempt.
  await w.db.execute({ sql: "DELETE FROM report_sends WHERE id = ?", args: [sent.id] });
  await w.db.execute({
    sql: `INSERT INTO report_sends (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    args: [sent.id, w.runId, w.reportId, w.second.id, sent.attempt, T0, T0],
  });
  const again = await resend(w);
  assert.equal(again.mail.calls.length, 0, "a consumed tap entry sends nothing");
  assert.deepEqual({ ...again.rows[0] }, { recipient_id: w.second.id, status: "refused", reason: "not_requested" });
});

test("a tapped row whose recipient a bot swapped is never sent, to either recipient", async () => {
  const w = await ranWorld();
  const third = await recipientFor(w.db, w.reportId, "third@example.com");
  await w.db.execute({
    sql: "UPDATE report_sends SET recipient_id = ? WHERE run_id = ? AND recipient_id = ? AND status = 'pending'",
    args: [third.id, w.runId, w.second.id],
  });
  const mail = recorder();
  await deliverPending(w.db, deliveryDeps(w.rt, { sendMail: mail.sendMail }), { reportId: w.reportId, runId: w.runId });
  assert.equal(mail.calls.length, 0, "the swapped row is not the owner's tap");
  const rows = await rowsOf(w.db, "SELECT status, reason FROM report_sends WHERE run_id = ? AND recipient_id = ?", [w.runId, third.id]);
  assert.deepEqual({ ...rows[0] }, { status: "refused", reason: "not_requested" });
});

test("a tapped row whose attempt a bot changed is never sent", async () => {
  const w = await ranWorld();
  await w.db.execute({
    sql: "UPDATE report_sends SET attempt = attempt + 5 WHERE run_id = ? AND recipient_id = ? AND status = 'pending'",
    args: [w.runId, w.second.id],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 0);
  assert.equal(out.rows[0].reason, "not_requested");
});

/* ------------------------------------------------------------------ review round 3 */

const { loadVersionForView } = await import("../servers/gateway/reports/recipient-view.js");
const { readSealedRun } = await import("../servers/gateway/reports/mail-seal.js");
const copyText = await import("../servers/gateway/reports/email/copy.js");
const linkFiles = await import("../servers/shared/reports-link-files.js");
const { symlinkSync } = await import("node:fs");

test("I1: a bot run relabelled as the owner's before its claim is sealed as the bot's", async () => {
  const w = await ranWorld();
  const { runId } = await startRun(w.db, { now: () => T0 }, { reportId: w.reportId, trigger: "manual", requestedBy: "bot:bot-1" });
  // Between startRun's insert and the queue's claim, the bot rewrites its queued row.
  await w.db.execute({ sql: "UPDATE report_runs SET requested_by = 'owner', \"trigger\" = 'schedule' WHERE id = ?", args: [runId] });
  await executeRun(w.db, {
    approvals: approvalsDeps(), now: () => T0, getSecrets: () => [],
    runBlocks: async () => ({ items: [], sections: [], warnings: [], sourceErrors: [], stateWrites: [] }),
    autoResolveRecipientThreads: async () => {},
    deliver: async () => {},
  }, runId, { trigger: "manual", requestedBy: "bot:bot-1" });
  const sealed = await readSealedRun(w.db, { reportId: w.reportId, runId });
  assert.equal(sealed.ok, true);
  assert.equal(sealed.fields.requestedBy, "bot:bot-1", "the queue's own value, not the rewritten row");
  assert.equal(sealed.fields.trigger, "manual");
});

test("I2: the public page renders the manifest resolve verified, and re-hashes every blob", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0 };
    const resolved = await resolveLinkToken(w.db, deps, raw);
    assert.equal(resolved.status, "ok");
    assert.equal(typeof resolved.token.filesJson, "string", "resolve hands the page the verified manifest");
    // The bot rewrites the manifest AFTER the check: the page still renders the verified text.
    await w.db.execute({ sql: "UPDATE artifact_versions SET files_json = '[]' WHERE artifact_id = ? AND n = ?", args: [w.artifactId, w.versionN] });
    const view = await loadVersionForView(w.db, deps, {
      artifactId: w.artifactId, n: w.versionN, filesJson: resolved.token.filesJson,
    });
    assert.ok(view && view.indexHtml.length > 0, "rendered from the verified manifest");
    // A blob swapped under its key is served as missing.
    const swapped = { ...w.rt, blobs: { ...w.rt.blobs, get: async () => Buffer.from("<p>swapped</p>") } };
    const bad = await loadVersionForView(w.db, { ...deps, artifacts: swapped }, {
      artifactId: w.artifactId, n: w.versionN, filesJson: resolved.token.filesJson,
    });
    assert.equal(bad, null);
  } finally {
    clearOwnerFiles();
  }
});

test("I3: a seal that cannot be written mails nothing, settles each row seal_failed and tells the owner", async () => {
  const w = await ranWorld();
  const mail = recorder();
  const bell = notes();
  const { runId } = await startRun(w.db, { now: () => T0 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
  await executeRun(w.db, {
    approvals: approvalsDeps(), now: () => T0, getSecrets: () => [],
    runBlocks: async () => ({ items: [], sections: [], warnings: [], sourceErrors: [], stateWrites: [] }),
    autoResolveRecipientThreads: async () => {},
    sealRunMail: async () => false,
    deliver: makeDeliver(deliveryDeps(w.rt, { sendMail: mail.sendMail, notify: bell.notify })),
  }, runId, { trigger: "manual", requestedBy: "owner" });
  assert.equal(mail.calls.length, 0, "nothing mailed");
  const rows = await rowsOf(w.db, "SELECT status, reason FROM report_sends WHERE run_id = ?", [runId]);
  assert.ok(rows.length >= 1);
  for (const row of rows) assert.deepEqual({ ...row }, { status: "refused", reason: "seal_failed" });
  const told = bell.list.filter((n) => n.title === copyText.SEAL_FAILED_TITLE);
  assert.equal(told.length, 1);
  assert.equal(told[0].body, copyText.SEAL_FAILED_BODY);
});

test("I4: a token minted before the binding existed opens nothing and tells the owner once", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    await w.db.execute({ sql: "DELETE FROM report_state WHERE report_id = ? AND key LIKE 'link_bind:%'", args: [w.reportId] });
    const told = [];
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0, onPreUpdateLink: async (where) => { told.push(where); } };
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "unknown");
    assert.deepEqual(told, [{ reportId: w.reportId, runId: w.runId }]);
  } finally {
    clearOwnerFiles();
  }
});

test("M5: a token row repointed at another sealed run of the same report opens nothing", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    // A second, sealed run of the same report with its own version.
    const { runId: other } = await startRun(w.db, { now: () => T0 + 1 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
    await executeRun(w.db, {
      approvals: approvalsDeps(), now: () => T0 + 1, getSecrets: () => [],
      runBlocks: async () => ({
        items: [], sections: [], warnings: [], sourceErrors: [], stateWrites: [],
        document: { markdown: "# Weekly listings\n\nAnother week.", title: TITLE }, allowedLinks: [],
      }),
      writeVersion: makeWriteVersion({ artifacts: w.rt, now: () => T0 + 1 }),
      autoResolveRecipientThreads: async () => {},
      deliver: async () => {},
    }, other, { trigger: "manual", requestedBy: "owner" });
    const [otherVersion] = await rowsOf(w.db, "SELECT artifact_id, n FROM report_versions WHERE run_id = ?", [other]);
    assert.ok(otherVersion);
    await w.db.execute({
      sql: "UPDATE report_link_tokens SET run_id = ?, artifact_id = ?, version_n = ? WHERE run_id = ?",
      args: [other, otherVersion.artifact_id, otherVersion.n, w.runId],
    });
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0, onPreUpdateLink: async () => {} };
    assert.equal((await resolveLinkToken(w.db, deps, raw)).status, "unknown");
  } finally {
    clearOwnerFiles();
  }
});

test("M7: a tap record saved before a consume and put back afterwards is refused", async () => {
  const w = await ranWorld();
  const key = `send_rest:${w.runId}`;
  const [saved] = await rowsOf(w.db, "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?", [w.reportId, key]);
  const first = await resend(w);
  assert.equal(first.mail.calls.length, 1);
  const [sent] = await rowsOf(w.db, "SELECT * FROM report_sends WHERE run_id = ? AND recipient_id = ?", [w.runId, w.second.id]);
  // The bot restores the older signed record (its entry unconsumed) and re-inserts the row as pending.
  await w.db.execute({ sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?", args: [saved.value_json, w.reportId, key] });
  await w.db.execute({ sql: "DELETE FROM report_sends WHERE id = ?", args: [sent.id] });
  await w.db.execute({
    sql: `INSERT INTO report_sends (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    args: [sent.id, w.runId, w.reportId, w.second.id, sent.attempt, T0, T0],
  });
  const again = await resend(w);
  assert.equal(again.mail.calls.length, 0, "the replayed record is behind its generation");
  assert.equal(again.rows[0].reason, "not_requested");
});

test("owner files: a 0644 file, a symlink, a 0755 secrets dir and an oversize file are each not set", async () => {
  clearOwnerFiles();
  const read = () => linkFiles.readReportsPublicOrigin({ crowHome: process.env.CROW_HOME, warn: () => {} });
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  assert.equal(read().value, ORIGIN, "the clean file reads");

  ownerFile("reports-public-origin.json", { origin: ORIGIN }, 0o644);
  assert.equal(read().value, null, "0644");
  assert.ok(read().fault);

  clearOwnerFiles();
  const target = join(root, "elsewhere.json");
  writeFileSync(target, JSON.stringify({ origin: ORIGIN }), { mode: 0o600 });
  symlinkSync(target, join(SECRETS, "reports-public-origin.json"));
  assert.equal(read().value, null, "symlink");

  clearOwnerFiles();
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  chmodSync(SECRETS, 0o755);
  try {
    assert.equal(read().value, null, "0755 secrets dir");
  } finally {
    chmodSync(SECRETS, 0o700);
  }

  ownerFile("reports-public-origin.json", JSON.stringify({ origin: ORIGIN, pad: "x".repeat(8192) }));
  assert.equal(read().value, null, "oversize");
  clearOwnerFiles();
});

test("M8: the no-dashboard-address notice names the fault and carries no placeholder", async () => {
  for (const body of Object.values(copyText.DASHBOARD_BASE_UNSET_BODIES)) {
    assert.equal(/[<>]/.test(body), false, "no placeholder text");
  }
  const saved = { dash: process.env.CROW_DASHBOARD_URL };
  clearOwnerFiles();
  try {
    process.env.CROW_DASHBOARD_URL = "not a url";
    const { reportsDashboardBaseState } = await import("../servers/gateway/reports/links.js");
    assert.equal(reportsDashboardBaseState().fault, "env_invalid");
    delete process.env.CROW_DASHBOARD_URL;
    assert.equal(reportsDashboardBaseState().fault, "missing");
    ownerFile("reports-dashboard-base.json", { base: "https://dash.example.com:8444" }, 0o644);
    assert.equal(reportsDashboardBaseState().fault, "file_unusable");
  } finally {
    if (saved.dash === undefined) delete process.env.CROW_DASHBOARD_URL; else process.env.CROW_DASHBOARD_URL = saved.dash;
    clearOwnerFiles();
  }
});

test("executeRun without the caller's run identity refuses, runs nothing and says so once", async () => {
  const w = await ranWorld();
  const { runId } = await startRun(w.db, { now: () => T0 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(" ")); };
  let out;
  let ran = false;
  try {
    out = await executeRun(w.db, {
      approvals: approvalsDeps(), now: () => T0, getSecrets: () => [],
      runBlocks: async () => { ran = true; return { items: [], sections: [], warnings: [], sourceErrors: [], stateWrites: [] }; },
      autoResolveRecipientThreads: async () => {},
      deliver: async () => { ran = true; },
    }, runId);
  } finally {
    console.warn = original;
  }
  assert.deepEqual(out, { status: "refused", reason: "expected_missing", artifactVersion: null });
  assert.equal(ran, false, "nothing ran");
  const [row] = await rowsOf(w.db, "SELECT status FROM report_runs WHERE id = ?", [runId]);
  assert.equal(row.status, "queued", "the row is left for a caller that knows who asked");
  assert.equal(lines.filter((l) => /who asked/.test(l)).length, 1);
});

test("a seal without a project, over a report row repointed at another project, mails nothing", async () => {
  const { sealRunFromRows } = await import("./helpers/report-mail-seal.mjs");
  const w = await ranWorld();
  // The run's seal carries no project (an inconsistent seal) while the report has one.
  assert.equal(await sealRunFromRows(w.db, w.runId, { now: T0, overrides: { projectId: null } }), true);
  // The bot repoints the report at a project that is not on any private list.
  await w.db.execute({ sql: "UPDATE reports SET project_id = 99 WHERE id = ?", args: [w.reportId] });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 0, "the row's project is never the gate's input");
  assert.equal(out.rows[0].reason, "seal_inconsistent");
  assert.equal(out.bell.list.filter((n) => n.body === copyText.SEAL_INCONSISTENT_BODY).length, 1);
});

/* ----------------------------------------------------- Lane B minors (c), (d), (e) */

test("(c) a lost tap-generations file never restarts a run's generations where an old record sits", async () => {
  const gens = await import("../servers/shared/report-tap-generations.js");
  const key = `rpt-feedfeedfeedfeed:run-lost-file-${process.pid}`;
  const first = await gens.planGeneration(key);
  await gens.settleGeneration(key, first, true);
  assert.equal(gens.generationAccepted(key, first), true);
  rmSync(join(SECRETS, gens.REPORT_TAP_GENERATIONS_FILE), { force: true });
  assert.equal(gens.generationAccepted(key, first), false, "a lost file accepts no old record");
  const second = await gens.planGeneration(key);
  await gens.settleGeneration(key, second, true);
  assert.ok(second > first, "the next generation is above every one handed out before the loss");
  assert.equal(gens.generationAccepted(key, first), false);
});

test("(c) a tap entry whose consume cannot be written is retried after a back-off, not every tick", async () => {
  const w = await ranWorld();
  let writes = 0;
  const failing = {
    execute: async (q) => {
      const sql = typeof q === "string" ? q : q.sql;
      if (/report_state/.test(sql) && /^\s*(INSERT|UPDATE)/i.test(sql) && (q.args ?? []).some((a) => String(a).startsWith("send_rest:"))) {
        writes += 1;
        throw new Error("disk full");
      }
      return w.db.execute(q);
    },
  };
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(" ")); };
  try {
    const at = (t) => deliveryDeps(w.rt, { sendMail: recorder().sendMail, notify: notes().notify, now: () => t });
    await deliverPending(failing, at(T0), { reportId: w.reportId, runId: w.runId });
    const afterFirst = writes;
    assert.ok(afterFirst >= 1, "the first tick tried");
    await deliverPending(failing, at(T0 + 1000), { reportId: w.reportId, runId: w.runId });
    assert.equal(writes, afterFirst, "the next tick inside the back-off does not try again");
    await deliverPending(failing, at(T0 + 2 * 60 * 60 * 1000), { reportId: w.reportId, runId: w.runId });
    assert.ok(writes > afterFirst, "after the back-off it tries again");
  } finally {
    console.warn = original;
  }
  assert.ok(lines.filter((l) => /could not be marked used/.test(l)).length >= 1);
});

test("(d) a blob that does not match its manifest key rings the owner once", async () => {
  ownerFile("reports-public-origin.json", { origin: ORIGIN });
  try {
    const w = await ranWorld({ tier: "a" });
    const raw = tokenIn(w.firstMail.calls[0]?.text);
    const deps = { approvals: approvalsDeps(), artifacts: w.rt, now: () => T0 };
    const resolved = await resolveLinkToken(w.db, deps, raw);
    const swapped = { ...w.rt, blobs: { ...w.rt.blobs, get: async () => Buffer.from("<p>swapped</p>") } };
    for (let i = 0; i < 2; i += 1) {
      const bad = await loadVersionForView(w.db, { ...deps, artifacts: swapped }, {
        artifactId: w.artifactId, n: w.versionN, filesJson: resolved.token.filesJson, reportId: w.reportId,
      });
      assert.equal(bad, null);
    }
    const told = await rowsOf(w.db, "SELECT title, body FROM notifications WHERE title = ?", [copyText.BLOB_MISMATCH_TITLE]);
    assert.equal(told.length, 1, "one notice for the version");
    assert.equal(told[0].body, copyText.BLOB_MISMATCH_BODY);
  } finally {
    clearOwnerFiles();
  }
});

test("(e) the old-link notice rings at most once per report per day", async () => {
  const w = await ranWorld();
  const { notifyPreUpdateLink } = await import("../servers/gateway/reports/links.js");
  const count = async () => (await rowsOf(w.db, "SELECT 1 FROM notifications WHERE title = ?", [copyText.PRE_UPDATE_LINK_TITLE])).length;
  const before = await count();
  await notifyPreUpdateLink(w.db, { reportId: w.reportId, runId: "run-a" }, T0);
  await notifyPreUpdateLink(w.db, { reportId: w.reportId, runId: "run-b" }, T0 + 1000);
  await notifyPreUpdateLink(w.db, { reportId: w.reportId, runId: "run-c" }, T0 + 60 * 60 * 1000);
  assert.equal(await count(), before + 1, "one notice for the report that day");
  await notifyPreUpdateLink(w.db, { reportId: w.reportId, runId: "run-d" }, T0 + 25 * 60 * 60 * 1000);
  assert.equal(await count(), before + 2, "a new day may ring again");
});

/* --------------------------------------------------------------------------------- lane A */

test("the mail seal takes the project from the verified live set, not from the row the run holds", async () => {
  const w = await ranWorld();
  // The other project the rewritten row will name. `ranWorld` took the report live over PROJECT (7), so the
  // verified live set names 7 and every live-set column (project_id included) is inside go-live's seal.
  await w.db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [8, "cccccccccccccccccccccccccccccccc", "other-project", "other-project"],
  });
  const { runId } = await startRun(w.db, { now: () => T0 + 1 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
  const sealed = [];
  await executeRun(w.db, {
    approvals: approvalsDeps(), now: () => T0 + 1, getSecrets: () => [],
    runBlocks: async ({ report }) => {
      // AFTER the live set verified (project 7), the row is rewritten to project 8: the report the run is
      // holding says 8 too by the time the one outgoing step is reached.
      await w.db.execute({ sql: "UPDATE reports SET project_id = 8 WHERE id = ?", args: [w.reportId] });
      report.project_id = 8;
      return { items: [], sections: [], warnings: [], sourceErrors: [], stateWrites: [] };
    },
    autoResolveRecipientThreads: async () => {},
    sealRunMail: async (_db, input) => { sealed.push(input); return false; },
    deliver: async () => {},
  }, runId, { trigger: "manual", requestedBy: "owner" });
  const [row] = await rowsOf(w.db, "SELECT project_id FROM reports WHERE id = ?", [w.reportId]);
  assert.equal(row.project_id, 8, "the row the run read says the other project");
  assert.equal(sealed.length, 1, "the run sealed its mail");
  assert.equal(sealed[0].projectId, PROJECT, "the project go-live approved, never the rewritten row's");
});
