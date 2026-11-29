/**
 * PM Workspace — the owner's copy is the only sender (spec v2.1, the add-on mail path).
 *
 * Pinned here:
 *   - owner mode is ONLY CROW_ADDON_HOST=gateway; every other copy is bot mode (fail closed);
 *   - a bot copy's crow_pm_digest_send queues a pm_send_requests row and nothing else: no digest
 *     row, no content, no transport;
 *   - a bot copy never starts the crons, even with PM_RUN_CRON=1 in its env;
 *   - the owner's pass: today's digest is reserved ('sending') BEFORE the send, then 'sent' |
 *     'failed' (bounded retries) | 'unknown' (never resent); a request before the daily digest is
 *     folded into it, one after is an extra, capped at 3 a day in a FILE that survives a crow.db
 *     reset; a double claim gives one send; nothing a request row carries reaches the message;
 *   - the transport options (465 TLS, 587 STARTTLS + requireTLS, other ports refused, the
 *     certificate checked, timeouts, logging off);
 *   - logs and stored codes are fixed codes, never the server's reply;
 *   - the bot config writer strips CROW_ADDON_HOST and PM_RUN_CRON from every bot block;
 *   - the schema change is additive and idempotent on an existing install.
 *
 * Every send goes through an injected transport and clock. No SMTP connection is ever made.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDbClient } from "../servers/db.js";
import { initPmTables } from "../bundles/pm-workspace/server/init-tables.js";
import { isOwnerMode } from "../bundles/pm-workspace/server/owner-mode.js";
import {
  smtpTransportOptions, send, classifySendError, outcomeForCode, SMTP_TIMEOUTS, SEND_DEADLINE_MS,
} from "../bundles/pm-workspace/server/mailer.js";
import { runDigest, processSendRequests, queueDigestRequest, STALE_SENDING_MS, LEDGER_SEED_UNKNOWN_LINE } from "../bundles/pm-workspace/server/digest/index.js";
import { mailPass } from "../bundles/pm-workspace/server/digest/send-pass.js";
import { startCrons } from "../bundles/pm-workspace/server/digest/cron.js";
import { createPmWorkspaceServer } from "../bundles/pm-workspace/server/server.js";
import { readLedger, writeLedger, updateLedger, MAX_EXTRA_PER_DAY, MAX_DAILY_ATTEMPTS, MAX_FORCE_PER_DAY, LOCK_STALE_MS } from "../bundles/pm-workspace/server/send-ledger.js";
import { crowServerCatalog } from "../scripts/pi-bots/crow-server-catalog.mjs";
import { writeBotMcp, probeSpawnEnv } from "../scripts/pi-bots/mcp_writer.mjs";
import { filterSpawnEnv } from "../scripts/pi-bots/bridge.mjs";
import { withoutOwnerOnlyAddonEnv } from "../servers/shared/bot-env.js";
import { ensureOwnerStateDir, ensureOwnerStateDirs } from "../servers/shared/addon-state-dirs.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE_INDEX = join(REPO, "bundles", "pm-workspace", "server", "index.js");

const CONFIG = Object.freeze({
  SMTP_HOST: "smtp.example.com",
  SMTP_PORT: "465",
  SMTP_USER: "digest@example.com",
  SMTP_PASS: "fixture-not-a-secret",
  DIGEST_TO: "owner@example.com",
  DIGEST_CRON: "0 7 * * *",
});

/** Local-time clock fixture. 2026-11-23 is a Monday, 2026-11-21 a Saturday. */
const at = (day, h, m = 0) => new Date(2026, 10, day, h, m);

async function freshDb(dir = mkdtempSync(join(tmpdir(), "pmw-mail-"))) {
  const db = createDbClient(join(dir, "crow.db"));
  await initPmTables(db);
  assert.equal(ensureOwnerStateDir(join(dir, "pm-workspace-state")).ok, true); // the gateway's job
  return { db, dir, ledgerPath: join(dir, "pm-workspace-state", "send-ledger.json") };
}

/** A fake nodemailer factory: records every message and every option set; never connects. */
function fakeTransport({ fail = null } = {}) {
  const sent = [];
  const options = [];
  const createTransportFn = (opts) => {
    options.push(opts);
    return {
      async sendMail(msg) {
        if (fail) throw fail;
        sent.push(msg);
        return { messageId: `<m${sent.length}@example.com>`, accepted: [msg.to] };
      },
      close() {},
    };
  };
  const sendFn = (msg, cfg) => send(msg, cfg, { createTransportFn });
  return { sent, options, sendFn };
}

const OWNER_CONTENT = async (_db, _config, date) => ({
  subject: `PM Workspace Digest — ${date}`,
  html: "<p>owner-built body</p>",
  text: "owner-built body",
  summary: "owner summary",
  sourcesJson: "[]",
});
const NO_NTFY = async () => ({ sent: false });

function passOpts(ledgerPath, sendFn, now, extra = {}) {
  return { ledgerPath, sendFn, now: () => now, buildContent: OWNER_CONTENT, notify: NO_NTFY, ...extra };
}

async function rows(db, sql, args = []) {
  return (await db.execute({ sql, args })).rows;
}

/** An SMTP-shaped error carrying server text that must never surface. */
function serverError(code, responseCode) {
  const err = new Error("550 5.7.1 SERVER-TEXT-must-never-surface relay denied");
  err.code = code;
  err.response = "550 5.7.1 SERVER-TEXT-must-never-surface relay denied";
  if (responseCode) err.responseCode = responseCode;
  return err;
}

// ─── owner mode ──────────────────────────────────────────────────────────────

test("owner mode is ONLY CROW_ADDON_HOST=gateway; every other context is bot mode", () => {
  assert.equal(isOwnerMode({ CROW_ADDON_HOST: "gateway" }), true);
  for (const env of [{}, { CROW_ADDON_HOST: "bot" }, { CROW_ADDON_HOST: "satellite" }, { CROW_ADDON_HOST: "service" },
    { CROW_ADDON_HOST: "Gateway" }, { CROW_ADDON_HOST: " gateway" }, { CROW_ADDON_HOST: "" },
    { PM_RUN_CRON: "1" }, { CROW_ACTOR_KIND: "user" }, null, undefined]) {
    assert.equal(isOwnerMode(env ?? {}), false, `bot mode for ${JSON.stringify(env)}`);
  }
});

// ─── bot mode: the tool queues, nothing else ────────────────────────────────

async function callDigestSend(db, env) {
  const server = createPmWorkspaceServer(db, { env });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const res = await client.callTool({ name: "crow_pm_digest_send", arguments: { force: true } });
    return JSON.parse(res.content[0].text);
  } finally {
    await client.close();
  }
}

test("bot mode: crow_pm_digest_send writes ONE request row, reserves no digest row, opens no transport", async (t) => {
  const { db } = await freshDb();
  const calls = [];
  const real = nodemailer.createTransport;
  nodemailer.createTransport = (...a) => { calls.push(a); throw new Error("no transport in bot mode"); };
  t.after(() => { nodemailer.createTransport = real; });

  for (const env of [{ CROW_ACTOR_BOT_ID: "bot-a", PM_RUN_CRON: "1", ...CONFIG }, { CROW_ADDON_HOST: "bot", ...CONFIG }, {}]) {
    const out = await callDigestSend(db, env);
    assert.equal(out.queued, true);
    assert.ok(Number.isInteger(out.request_id));
  }
  assert.equal(calls.length, 0, "no transport is ever created by a bot copy");
  assert.equal((await rows(db, "SELECT id FROM pm_digests")).length, 0, "no digest row is reserved");
  const req = await rows(db, "SELECT kind, status, requester_claimed FROM pm_send_requests ORDER BY id");
  assert.deepEqual(req.map((r) => [r.kind, r.status, r.requester_claimed]),
    [["digest", "pending", "bot-a"], ["digest", "pending", null], ["digest", "pending", null]]);
});

test("queueDigestRequest keeps only a well-formed claimed id", async () => {
  const { db } = await freshDb();
  await queueDigestRequest(db, { requester: "x\u001b[31m; DROP", now: () => at(23, 9) });
  assert.equal((await rows(db, "SELECT requester_claimed FROM pm_send_requests"))[0].requester_claimed, null);
});

test("a bot copy with PM_RUN_CRON=1 starts NO cron (startCrons gates on owner mode)", () => {
  const log = console.log; console.log = () => {};
  try {
    assert.equal(startCrons({ execute: async () => ({ rows: [] }) }, () => ({ PM_RUN_CRON: "1" }), { env: { PM_RUN_CRON: "1" } }), null);
    assert.equal(startCrons({ execute: async () => ({ rows: [] }) }, () => ({}), { env: { CROW_ADDON_HOST: "bot", PM_RUN_CRON: "1" } }), null);
  } finally { console.log = log; }
});

/** Start the real server entry, collect its output for a moment, then stop it (before the first tick). */
function runEntry(extraEnv) {
  const home = mkdtempSync(join(tmpdir(), "pmw-entry-"));
  mkdirSync(join(home, "data"), { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BUNDLE_INDEX], {
      env: { PATH: process.env.PATH, HOME: home, CROW_HOME: home, CROW_DATA_DIR: join(home, "data"), ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const stop = setTimeout(() => child.kill("SIGTERM"), 2500);
    child.on("exit", () => { clearTimeout(stop); resolve(out); });
  });
}

test("the real entry: PM_RUN_CRON=1 starts the crons only in the gateway-supervised copy", async () => {
  const bot = await runEntry({ PM_RUN_CRON: "1" });
  assert.equal(bot.includes("crons started"), false, "a bot copy with PM_RUN_CRON=1 starts no cron");
  const owner = await runEntry({ PM_RUN_CRON: "1", CROW_ADDON_HOST: "gateway" });
  assert.ok(owner.includes("crons started"), "the positive control: the gateway copy does");
});

// ─── the owner's pass ───────────────────────────────────────────────────────

test("owner: a pending request after the daily went out gives ONE send, from SMTP_USER to DIGEST_TO, with the owner's content", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  assert.equal(sent.length, 1, "the daily digest");
  // A request row with extra fields a bot added: none of them reaches the message.
  await db.execute("ALTER TABLE pm_send_requests ADD COLUMN subject TEXT");
  await db.execute("ALTER TABLE pm_send_requests ADD COLUMN to_addr TEXT");
  await db.execute({
    sql: "INSERT INTO pm_send_requests (kind, requested_at, requester_claimed, status, subject, to_addr) VALUES ('digest', ?, 'bot-a', 'pending', ?, ?)",
    args: [at(23, 9).toISOString(), "BOT-SUBJECT", "victim@example.org"],
  });
  const r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, 1)));
  assert.equal(r.requests.status, "sent");
  assert.equal(sent.length, 2);
  const msg = sent[1];
  assert.equal(msg.from, CONFIG.SMTP_USER);
  assert.equal(msg.to, CONFIG.DIGEST_TO);
  assert.equal(msg.subject, "PM Workspace Digest — 2026-11-23");
  assert.equal(msg.html, "<p>owner-built body</p>");
  assert.equal(JSON.stringify(sent).includes("BOT-SUBJECT") || JSON.stringify(sent).includes("victim@"), false);
  assert.equal((await rows(db, "SELECT status FROM pm_send_requests"))[0].status, "sent");
});

test("cap: 3 bot-requested extras a day, held in the FILE across a restart AND a crow.db reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmw-cap-"));
  const ledgerPath = join(dir, "pm-workspace-state", "send-ledger.json");
  ensureOwnerStateDir(dirname(ledgerPath));
  const { sent, sendFn } = fakeTransport();
  let { db } = await freshDb(mkdtempSync(join(tmpdir(), "pmw-cap-db1-")));
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  for (let i = 0; i < MAX_EXTRA_PER_DAY; i++) {
    await queueDigestRequest(db, { now: () => at(23, 9, i * 2) });
    const r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, i * 2 + 1)));
    assert.equal(r.requests.status, "sent");
  }
  assert.equal(sent.length, 1 + MAX_EXTRA_PER_DAY);
  // "Restart" onto a RESET crow.db (a bot could empty both tables): the file still says 3.
  ({ db } = await freshDb(mkdtempSync(join(tmpdir(), "pmw-cap-db2-"))));
  await queueDigestRequest(db, { now: () => at(23, 10) });
  const r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 10, 1)));
  assert.equal(r.requests.status, "capped");
  assert.equal(r.daily.code, "DAILY_DONE", "nor is the daily digest resent onto the empty table");
  assert.equal(sent.length, 1 + MAX_EXTRA_PER_DAY, "no fourth extra, no second daily");
  assert.equal((await rows(db, "SELECT status, result_code FROM pm_send_requests"))[0].result_code, "CAP_REACHED");
  // The next day is a fresh count (after that day's daily digest has gone out).
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(24, 7, 1)));
  await queueDigestRequest(db, { now: () => at(24, 9) });
  const next = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(24, 9, 1)));
  assert.equal(next.requests.status, "sent");
  assert.equal(readLedger(ledgerPath, "2026-11-24").extras, 1);
});

test("a double claim gives one send: two DB connections on one file, no in-process lock", async () => {
  const { db, dir, ledgerPath } = await freshDb();
  const db2 = createDbClient(join(dir, "crow.db"));
  const { sent, sendFn } = fakeTransport();
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  await queueDigestRequest(db, { now: () => at(23, 9) });
  const o = passOpts(ledgerPath, sendFn, at(23, 9, 1));
  const [a, b] = await Promise.all([processSendRequests(db, CONFIG, o), processSendRequests(db2, CONFIG, o)]);
  assert.equal(sent.length, 2, "the daily plus exactly one extra");
  assert.equal([a.extra, b.extra].filter(Boolean).length, 1, "only one connection claimed the request");
  assert.equal(readLedger(ledgerPath, "2026-11-23").extras, 1);
});

test("reserve BEFORE send: the row is 'sending' and the file counted during the hand-off, then 'sent'", async () => {
  const { db, ledgerPath } = await freshDb();
  const seen = [];
  const sendFn = async () => {
    seen.push((await rows(db, "SELECT send_status, sent_at FROM pm_digests"))[0]);
    seen.push(readLedger(ledgerPath, "2026-11-23"));
  };
  const r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  assert.equal(seen[0].send_status, "sending");
  assert.equal(seen[0].sent_at, null);
  assert.equal(seen[1].daily_attempts, 1);
  assert.equal(r.daily.send_status, "sent");
  const row = (await rows(db, "SELECT send_status, sent_at, send_attempts FROM pm_digests"))[0];
  assert.equal(row.send_status, "sent");
  assert.ok(row.sent_at);
  assert.equal(readLedger(ledgerPath, "2026-11-23").daily_final, true);
  // One digest per day: later passes do nothing.
  const again = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 12)));
  assert.equal(again.daily.skipped, true);
  assert.equal(seen.length, 2);
});

test("a failed send does not consume the day: bounded retries, sent_at stays NULL until one succeeds", async () => {
  const { db, ledgerPath } = await freshDb();
  let failures = 2;
  const sent = [];
  const sendFn = async (msg, cfg) => send(msg, cfg, {
    createTransportFn: () => ({
      async sendMail(m) { if (failures-- > 0) throw serverError("EAUTH", 535); sent.push(m); return {}; },
    }),
  });
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  let row = (await rows(db, "SELECT send_status, send_code, sent_at FROM pm_digests"))[0];
  assert.deepEqual([row.send_status, row.send_code, row.sent_at], ["failed", "AUTH_FAILED", null],
    "the state a watchdog reads: today's row with sent_at NULL after the digest time");
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 2)));
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 3)));
  row = (await rows(db, "SELECT send_status, send_attempts, sent_at FROM pm_digests"))[0];
  assert.equal(row.send_status, "sent");
  assert.equal(row.send_attempts, 3);
  assert.equal(sent.length, 1);
});

test("retries stop at MAX_DAILY_ATTEMPTS", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sendFn } = fakeTransport({ fail: serverError("EAUTH") });
  for (let i = 1; i <= MAX_DAILY_ATTEMPTS + 3; i++) await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, i)));
  const row = (await rows(db, "SELECT send_status, send_attempts FROM pm_digests"))[0];
  assert.equal(row.send_attempts, MAX_DAILY_ATTEMPTS);
  assert.equal(readLedger(ledgerPath, "2026-11-23").daily_attempts, MAX_DAILY_ATTEMPTS);
});

test("TIMEOUT / NETWORK / PROTOCOL after hand-off is 'unknown' and never resent", async () => {
  for (const code of ["ETIMEDOUT", "ECONNRESET", "EPROTOCOL"]) {
    const { db, ledgerPath } = await freshDb();
    let attempts = 0;
    const sendFn = (msg, cfg) => send(msg, cfg, { createTransportFn: () => ({ async sendMail() { attempts++; throw serverError(code); } }) });
    await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
    await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 2)));
    await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9)));
    assert.equal(attempts, 1, `${code}: one hand-off only`);
    assert.equal((await rows(db, "SELECT send_status FROM pm_digests"))[0].send_status, "unknown");
  }
});

test("a crash after hand-off (the OWNER's ledger left at 'sending') becomes 'unknown', with no resend", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  const reservedAt = at(23, 7, 1).toISOString();
  writeLedger(ledgerPath, { date: "2026-11-23", daily_attempts: 1, daily_last: "sending", daily_code: null,
    daily_reserved_at: reservedAt, daily_final: false, extras: 0, forced: 0, idle_done: false });
  await db.execute({
    sql: "INSERT INTO pm_digests (digest_date, send_status, send_attempts, reserved_at) VALUES ('2026-11-23', 'sending', 1, ?)",
    args: [reservedAt],
  });
  // Young: a send in flight in another process — left alone.
  let r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 2)));
  assert.equal(r.daily.code, "IN_FLIGHT");
  // Stale: the sender died after the hand-off.
  r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, new Date(at(23, 7, 1).getTime() + STALE_SENDING_MS + 1000)));
  assert.equal(r.daily.code, "INTERRUPTED");
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9)));
  assert.equal(sent.length, 0);
  assert.equal((await rows(db, "SELECT send_status FROM pm_digests"))[0].send_status, "unknown");
  assert.equal(readLedger(ledgerPath, "2026-11-23").daily_final, true);
});

test("the send deadline (under the 10-minute stale rule) ends a hung send as TIMEOUT -> unknown", async () => {
  assert.ok(SEND_DEADLINE_MS < STALE_SENDING_MS);
  assert.equal(SEND_DEADLINE_MS, 300_000, "Crow Mail's sendMs");
  let closed = 0;
  const hung = () => ({ sendMail: () => new Promise(() => {}), close() { closed++; } });
  await assert.rejects(send({ subject: "s", html: "h" }, CONFIG, { createTransportFn: hung, deadlineMs: 30 }), (e) => e.code === "TIMEOUT");
  assert.equal(closed, 1, "the transport is closed");
  assert.equal(outcomeForCode("TIMEOUT"), "unknown");
});

// ─── forged crow.db rows: the FILE ledger decides ───────────────────────────

for (const [label, fields] of [
  ["sent", { send_status: "sent", sent_at: "2026-11-23T06:00:00.000Z", reserved_at: "2026-11-23T06:00:00.000Z" }],
  ["failed (not retryable)", { send_status: "failed", send_code: "PORT_REFUSED", send_attempts: 3 }],
  ["stale sending", { send_status: "sending", reserved_at: "2026-11-22T00:00:00.000Z" }],
  ["young sending", { send_status: "sending", reserved_at: null }],
  ["unknown", { send_status: "unknown", reserved_at: "2026-11-23T06:00:00.000Z" }],
]) {
  test(`a forged '${label}' row for today does not stop the owner's digest`, async () => {
    const { db, ledgerPath } = await freshDb();
    // The ledger already exists (seeded on an earlier day): only the first-ever seed reads a row.
    writeLedger(ledgerPath, { date: "2026-11-22", daily_attempts: 1, daily_last: "sent", daily_code: null,
      daily_reserved_at: at(22, 7).toISOString(), daily_final: true, extras: 0, forced: 0, idle_done: false });
    const { sent, sendFn } = fakeTransport();
    const f = { ...fields };
    if (label === "young sending") f.reserved_at = at(23, 7, 0).toISOString();
    await db.execute({
      sql: "INSERT INTO pm_digests (digest_date, send_status, send_code, send_attempts, sent_at, reserved_at) VALUES ('2026-11-23', ?, ?, ?, ?, ?)",
      args: [f.send_status, f.send_code ?? null, f.send_attempts ?? 1, f.sent_at ?? null, f.reserved_at ?? null],
    });
    const r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
    assert.equal(sent.length, 1, "the owner sends today's digest");
    assert.equal(r.daily.send_status, "sent");
    const l = readLedger(ledgerPath, "2026-11-23");
    assert.deepEqual([l.daily_attempts, l.daily_last, l.daily_final], [1, "sent", true]);
    assert.equal((await rows(db, "SELECT send_status FROM pm_digests"))[0].send_status, "sent", "the record is the owner's");
  });
}

test("a forged gone-out row never makes a later request fold (the fold line is the ledger's)", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  const weekdays = { ...CONFIG, DIGEST_CRON: "0 7 * * 1-5" };
  await db.execute("INSERT INTO pm_digests (digest_date, send_status, reserved_at) VALUES ('2026-11-21', 'sent', '2026-11-21T23:00:00.000Z')");
  await queueDigestRequest(db, { now: () => at(21, 9) });
  await mailPass(db, weekdays, passOpts(ledgerPath, sendFn, at(21, 9, 1)));
  assert.equal(sent.length, 1);
  assert.equal((await rows(db, "SELECT status FROM pm_send_requests"))[0].status, "sent");
});

test("a run with no SMTP (a bot-made owner-marked copy, or ntfy-only) is no attempt and no final", async () => {
  const { db, ledgerPath } = await freshDb();
  const noSmtp = { DIGEST_CRON: "0 7 * * *" };
  const pushes = [];
  const notify = async () => { pushes.push(1); return { sent: true }; };
  const r1 = await mailPass(db, noSmtp, passOpts(ledgerPath, async () => { throw new Error("no send"); }, at(23, 7, 1), { notify }));
  assert.equal(r1.daily.send_code, "NOT_CONFIGURED");
  const again = await mailPass(db, noSmtp, passOpts(ledgerPath, null, at(23, 7, 2), { notify }));
  assert.equal(again.daily.code, "NOT_CONFIGURED");
  assert.equal(pushes.length, 1, "an ntfy-only install is pushed once a day, not every tick");
  let l = readLedger(ledgerPath, "2026-11-23");
  assert.deepEqual([l.daily_attempts, l.daily_final, l.daily_last], [0, false, null]);
  // The real owner, with SMTP, still sends today.
  const { sent, sendFn } = fakeTransport();
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 3)));
  assert.equal(sent.length, 1);
  l = readLedger(ledgerPath, "2026-11-23");
  assert.deepEqual([l.daily_attempts, l.daily_final], [1, true]);
});

test("ntfy-only: a bot request is 'failed NOT_CONFIGURED' and touches neither the daily row nor the cap", async () => {
  const { db, ledgerPath } = await freshDb();
  const noSmtp = { DIGEST_CRON: "0 7 * * *", NTFY_TOPIC: "fixture-topic" };
  await mailPass(db, noSmtp, passOpts(ledgerPath, null, at(23, 7, 1)));
  const before = await rows(db, "SELECT * FROM pm_digests");
  await queueDigestRequest(db, { now: () => at(23, 9) });
  const r = await mailPass(db, noSmtp, passOpts(ledgerPath, null, at(23, 9, 1)));
  assert.deepEqual([r.requests.status, r.requests.code], ["failed", "NOT_CONFIGURED"]);
  assert.deepEqual(await rows(db, "SELECT * FROM pm_digests"), before);
  assert.equal(readLedger(ledgerPath, "2026-11-23").extras, 0);
});

// ─── the ledger folder and the first seed ───────────────────────────────────

test("a missing ledger folder: no send (the add-on never creates it)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmw-nofolder-"));
  const db = createDbClient(join(dir, "crow.db"));
  await initPmTables(db);
  const ledgerPath = join(dir, "pm-workspace-state", "send-ledger.json");
  const { sent, sendFn } = fakeTransport();
  const r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  assert.equal(r.daily.code, "LEDGER_UNWRITABLE");
  await queueDigestRequest(db, { now: () => at(23, 9) });
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, 1)));
  assert.equal(sent.length, 0);
  assert.equal(existsSync(dirname(ledgerPath)), false, "and it is not created");
});

test("a symlinked (or loose-mode) ledger folder: no send", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmw-symfolder-"));
  const db = createDbClient(join(dir, "crow.db"));
  await initPmTables(db);
  const target = mkdtempSync(join(tmpdir(), "pmw-symtarget-"));
  chmodSync(target, 0o700);
  symlinkSync(target, join(dir, "pm-workspace-state"));
  const { sent, sendFn } = fakeTransport();
  const r = await mailPass(db, CONFIG, passOpts(join(dir, "pm-workspace-state", "send-ledger.json"), sendFn, at(23, 7, 1)));
  assert.equal(r.daily.code, "LEDGER_UNWRITABLE");
  const loose = mkdtempSync(join(tmpdir(), "pmw-loose-"));
  mkdirSync(join(loose, "pm-workspace-state"), { mode: 0o755 });
  chmodSync(join(loose, "pm-workspace-state"), 0o755);
  const r2 = await mailPass(db, CONFIG, passOpts(join(loose, "pm-workspace-state", "send-ledger.json"), sendFn, at(23, 7, 2)));
  assert.equal(r2.daily.code, "LEDGER_UNWRITABLE");
  assert.equal(sent.length, 0);
});

test("the gateway helper makes the folder 0700 and refuses a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "pmw-helper-"));
  assert.deepEqual(ensureOwnerStateDirs("pm-workspace", dir).map((x) => [x.name, x.ok]), [["pm-workspace-state", true]]);
  assert.equal(statSync(join(dir, "pm-workspace-state")).mode & 0o777, 0o700);
  assert.deepEqual(ensureOwnerStateDirs("browser", dir), [], "only owner-only folders are made");
  const other = mkdtempSync(join(tmpdir(), "pmw-helper2-"));
  symlinkSync(mkdtempSync(join(tmpdir(), "pmw-helper-t-")), join(other, "pm-workspace-state"));
  const warn = console.warn; console.warn = () => {};
  try { assert.equal(ensureOwnerStateDirs("pm-workspace", other)[0].ok, false); } finally { console.warn = warn; }
  // Wired where the gateway starts the owner copy (walled or not) and in the dashboard route.
  const proxy = readFileSync(join(REPO, "servers", "gateway", "proxy.js"), "utf8");
  assert.match(proxy, /if \(ownerMode\) ensureOwnerStateDirs\(id, resolveCrowHome\(\)\);/);
  const routes = readFileSync(join(REPO, "bundles", "pm-workspace", "panel", "routes.js"), "utf8");
  assert.match(routes, /if \(!body\.preview\) await ensureLedgerFolder\(\);/);
  const ledgerSrc = readFileSync(join(REPO, "bundles", "pm-workspace", "server", "send-ledger.js"), "utf8");
  assert.equal(/mkdirSync|chmodSync/.test(ledgerSrc), false, "the add-on's ledger code never makes or loosens the folder");
});

test("first seed with a sent row for today: recorded 'unknown' (never sent/final), no resend, one operator line", async () => {
  const { db, ledgerPath } = await freshDb();
  await db.execute("INSERT INTO pm_digests (digest_date, sent_at, sent_via) VALUES ('2026-11-23', '2026-11-23T07:00:05Z', 'smtp')");
  const { sent, sendFn } = fakeTransport();
  const lines = [];
  const log = console.log; console.log = (...a) => lines.push(a.join(" "));
  try {
    await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 8)));
    await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9)));
  } finally { console.log = log; }
  assert.equal(sent.length, 0);
  const l = readLedger(ledgerPath, "2026-11-23");
  assert.deepEqual([l.daily_last, l.daily_final, l.daily_attempts], ["unknown", false, 0]);
  assert.deepEqual(lines.filter((x) => x === LEDGER_SEED_UNKNOWN_LINE), [LEDGER_SEED_UNKNOWN_LINE], "logged once");
});

test("first seed with no sent row: a fresh ledger, and today's digest is sent", async () => {
  const { db, ledgerPath } = await freshDb();
  await db.execute("INSERT INTO pm_digests (digest_date, send_status, sent_at) VALUES ('2026-11-23', 'failed', NULL)");
  const { sent, sendFn } = fakeTransport();
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  assert.equal(sent.length, 1);
  assert.equal(readLedger(ledgerPath, "2026-11-23").daily_last, "sent");
});

// ─── force: capped in the file ──────────────────────────────────────────────

test(`force: at most ${MAX_FORCE_PER_DAY} forced sends a day, refused with the failure shape after`, async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  for (let i = 0; i < MAX_FORCE_PER_DAY; i++) {
    const r = await runDigest(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, i), { force: true }));
    assert.equal(r.send_status, "sent");
  }
  const over = await runDigest(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, 9), { force: true }));
  assert.deepEqual([over.ok, over.skipped, over.code], [false, true, "FORCE_CAP_REACHED"]);
  assert.equal(sent.length, MAX_FORCE_PER_DAY);
  assert.equal(readLedger(ledgerPath, "2026-11-23").forced, MAX_FORCE_PER_DAY);
});

test("force through the OWNER tool is capped too", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  const server = createPmWorkspaceServer(db, {
    env: { CROW_ADDON_HOST: "gateway" },
    loadConfig: () => CONFIG,
    digestOpts: passOpts(ledgerPath, sendFn, at(23, 10)),
  });
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(ta), client.connect(tb)]);
  const outs = [];
  try {
    for (let i = 0; i <= MAX_FORCE_PER_DAY; i++) {
      const res = await client.callTool({ name: "crow_pm_digest_send", arguments: { force: true } });
      outs.push(JSON.parse(res.content[0].text));
    }
  } finally { await client.close(); }
  assert.equal(sent.length, MAX_FORCE_PER_DAY);
  assert.equal(outs.at(-1).code, "FORCE_CAP_REACHED");
});

// ─── ledger lock, requests hygiene, build failure ───────────────────────────

test("the ledger lock: O_EXCL beside the file; a held one waits, a stale one is broken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmw-lock-"));
  const path = join(dir, "pm-workspace-state", "send-ledger.json");
  ensureOwnerStateDir(dirname(path));
  writeFileSync(path + ".lock", "1\n");
  // Held and fresh: the update waits, then gives up with a fixed code.
  await assert.rejects(updateLedger(path, "2026-11-23", () => ({ write: true }), { nowMs: () => Date.now() }), (e) => e.code === "LEDGER_LOCKED");
  // Stale: broken and taken.
  const d = await updateLedger(path, "2026-11-23", (l) => { l.extras = 2; return { write: true }; },
    { nowMs: () => Date.now() + LOCK_STALE_MS + 1000 });
  assert.equal(d.ledger.extras, 2);
  assert.equal(existsSync(path + ".lock"), false, "released");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
});

test("requests: older than 7 days are deleted; pending beyond the newest 20 are 'dropped'", async () => {
  const { db, ledgerPath } = await freshDb();
  await db.execute({ sql: "INSERT INTO pm_send_requests (requested_at, status) VALUES (?, 'sent')", args: [at(10, 9).toISOString()] });
  await db.execute("INSERT INTO pm_send_requests (requested_at, status) VALUES ('not-a-time', 'pending')");
  for (let i = 0; i < 25; i++) await queueDigestRequest(db, { now: () => at(23, 6, i) });
  const r = await mailPass(db, CONFIG, passOpts(ledgerPath, null, at(23, 6, 30)));
  assert.equal(r.requests.waiting, 20);
  const counts = Object.fromEntries((await rows(db, "SELECT status, COUNT(*) AS n FROM pm_send_requests GROUP BY status")).map((x) => [x.status, x.n]));
  assert.deepEqual(counts, { dropped: 5, pending: 20 });
});

test("an extra's content is built BEFORE the cap is counted; a build that throws hands the rows back", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  await queueDigestRequest(db, { now: () => at(23, 9) });
  const boom = async () => { throw new Error("adapter broke"); };
  const r = await processSendRequests(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, 1), { buildContent: boom }));
  assert.equal(r.code, "BUILD_FAILED");
  assert.equal((await rows(db, "SELECT status FROM pm_send_requests"))[0].status, "pending");
  assert.equal(readLedger(ledgerPath, "2026-11-23").extras, 0);
  const ok = await processSendRequests(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 9, 2)));
  assert.equal(ok.status, "sent");
});

// ─── the daily / request race ───────────────────────────────────────────────

test("race: a request BEFORE today's daily time is folded into the daily digest (one send)", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  await queueDigestRequest(db, { now: () => at(23, 6) });
  let r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 6, 30)));
  assert.equal(sent.length, 0, "it waits for the daily");
  assert.equal(r.requests.waiting, 1);
  r = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  assert.equal(sent.length, 1, "the daily answers it");
  assert.equal((await rows(db, "SELECT status FROM pm_send_requests"))[0].status, "folded");
  assert.equal(readLedger(ledgerPath, "2026-11-23").extras, 0, "a fold costs no cap");
});

test("race: a request AFTER the daily went out is an extra, counted against the cap", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  await queueDigestRequest(db, { now: () => at(23, 8) });
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 8, 1)));
  assert.equal(sent.length, 2);
  assert.equal((await rows(db, "SELECT status FROM pm_send_requests"))[0].status, "sent");
  assert.equal(readLedger(ledgerPath, "2026-11-23").extras, 1);
});

test("a day the schedule has no digest (weekday cron on a Saturday): a request is an extra straight away", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  const weekdays = { ...CONFIG, DIGEST_CRON: "0 7 * * 1-5" };
  await queueDigestRequest(db, { now: () => at(21, 6) });
  const r = await mailPass(db, weekdays, passOpts(ledgerPath, sendFn, at(21, 6, 1)));
  assert.equal(r.daily, null);
  assert.equal(sent.length, 1);
  assert.equal(r.requests.status, "sent");
});

test("the 11-21 shape: a bot send with no SMTP no longer blocks the owner's daily digest", async () => {
  const { db, ledgerPath } = await freshDb();
  const { sent, sendFn } = fakeTransport();
  // The bot copy (no SMTP in its env) asks at 15:00 the day before: a request, no digest row.
  await callDigestSend(db, { CROW_ACTOR_BOT_ID: "bot-a" });
  assert.equal((await rows(db, "SELECT id FROM pm_digests")).length, 0);
  assert.equal((await rows(db, "SELECT id FROM pm_send_requests")).length, 1);
  await db.execute("DELETE FROM pm_send_requests"); // its fold/extra handling is pinned above
  // A row an OLDER bot copy reserved (no send state, never sent) is taken over by the owner.
  await db.execute("INSERT INTO pm_digests (digest_date, html, summary, sent_at) VALUES ('2026-11-23', 'x', 'x', NULL)");
  await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  assert.equal(sent.length, 1, "the owner sends today's digest");
  assert.equal((await rows(db, "SELECT send_status FROM pm_digests"))[0].send_status, "sent");
  // A legacy row that WAS sent is never taken over (an upgrade mid-day sends nothing twice).
  const fresh = await freshDb();
  const t2 = fakeTransport();
  await fresh.db.execute("INSERT INTO pm_digests (digest_date, sent_at, sent_via) VALUES ('2026-11-23', '2026-11-23T07:00:05Z', 'smtp')");
  await mailPass(fresh.db, CONFIG, passOpts(fresh.ledgerPath, t2.sendFn, at(23, 8)));
  assert.equal(t2.sent.length, 0);
});

// ─── transport ──────────────────────────────────────────────────────────────

test("transport: 465 implicit TLS, 587 STARTTLS + requireTLS, other ports refused; certificate checked; timeouts; logging off", () => {
  const o465 = smtpTransportOptions({ ...CONFIG, SMTP_PORT: "465" });
  assert.equal(o465.secure, true);
  assert.equal(o465.requireTLS, undefined);
  const o587 = smtpTransportOptions({ ...CONFIG, SMTP_PORT: "587" });
  assert.equal(o587.secure, false);
  assert.equal(o587.requireTLS, true);
  assert.equal(smtpTransportOptions({ ...CONFIG, SMTP_PORT: undefined }).requireTLS, true, "the default port is 587");
  for (const o of [o465, o587]) {
    assert.deepEqual(o.tls, { rejectUnauthorized: true });
    assert.equal(o.logger, false);
    assert.equal(o.debug, false);
    assert.equal(o.pool, false);
    assert.equal(o.disableFileAccess, true);
    assert.equal(o.disableUrlAccess, true);
    assert.equal(o.connectionTimeout, 15_000);
    assert.equal(o.greetingTimeout, 15_000);
    assert.equal(o.socketTimeout, 60_000);
    assert.equal(o.ignoreTLS, undefined);
  }
  assert.deepEqual({ ...SMTP_TIMEOUTS }, { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000 });
  for (const port of ["25", "2525", "0", "abc", "4650"]) {
    assert.throws(() => smtpTransportOptions({ ...CONFIG, SMTP_PORT: port }), (e) => e.code === "PORT_REFUSED", port);
  }
});

test("transport: a refused port opens no connection and is a plain failure", async () => {
  const { options, sendFn } = fakeTransport();
  await assert.rejects(sendFn({ subject: "s", html: "h" }, { ...CONFIG, SMTP_PORT: "25" }), (e) => e.code === "PORT_REFUSED");
  assert.equal(options.length, 0);
  assert.equal(outcomeForCode("PORT_REFUSED"), "failed");
});

test("the copied options match Crow Mail's (imap-smtp.js) so the two cannot drift silently", () => {
  const src = readFileSync(join(REPO, "servers", "gateway", "mail", "adapter", "imap-smtp.js"), "utf8");
  assert.match(src, /connectMs: 15_000/);
  assert.match(src, /greetingMs: 15_000/);
  assert.match(src, /socketMs: 60_000/);
  assert.match(src, /tls: \{ rejectUnauthorized: true \}/);
  assert.match(src, /options\.requireTLS = true/);
});

// ─── logs: fixed codes only ─────────────────────────────────────────────────

test("logs, results and stored codes are fixed codes, never the server's reply", async () => {
  assert.equal(classifySendError(serverError("EAUTH")), "AUTH_FAILED");
  assert.equal(classifySendError(serverError("ETLS")), "TLS");
  assert.equal(classifySendError(serverError("ETIMEDOUT")), "TIMEOUT");
  assert.equal(classifySendError(serverError("ECONNREFUSED")), "NETWORK");
  assert.equal(classifySendError(serverError("EENVELOPE")), "PROTOCOL");
  assert.equal(classifySendError(new Error("anything")), "PROTOCOL");

  const { db, ledgerPath } = await freshDb();
  const { sendFn } = fakeTransport({ fail: serverError("EENVELOPE", 550) });
  const lines = [];
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...a) => lines.push(a.join(" "));
  let result;
  try {
    result = await mailPass(db, CONFIG, passOpts(ledgerPath, sendFn, at(23, 7, 1)));
  } finally { [console.log, console.warn, console.error] = saved; }
  const everything = JSON.stringify({ result, lines, rows: await rows(db, "SELECT * FROM pm_digests") });
  assert.equal(everything.includes("SERVER-TEXT"), false);
  assert.equal(result.daily.send_code, "PROTOCOL");

  const cron = readFileSync(join(REPO, "bundles", "pm-workspace", "server", "digest", "cron.js"), "utf8");
  const digestPart = cron.slice(cron.indexOf("// ── Digest"), cron.indexOf("// ── Sync"));
  assert.equal(/send_error|err\.message|JSON\.stringify\(/.test(digestPart), false, "the digest log names codes only");
  const idx = readFileSync(join(REPO, "bundles", "pm-workspace", "server", "digest", "index.js"), "utf8");
  assert.equal(/send_error/.test(idx), false);
});

// ─── the bot config writer strips the owner-only names ──────────────────────

function instance(entry) {
  const dir = mkdtempSync(join(tmpdir(), "pmw-cat-"));
  const home = join(dir, ".crow");
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "bundles", "pm-workspace"), { recursive: true });
  writeFileSync(join(home, "mcp-addons.json"), JSON.stringify({ "pm-workspace": entry }));
  const binding = { CROW_HOME: home, CROW_DATA_DIR: join(home, "data"), CROW_DB_PATH: join(home, "data", "crow.db"), CROW_TASKS_DB_PATH: join(home, "data", "tasks.db") };
  return { dir, home, binding };
}

const ENTRY = { command: "node", args: ["server/index.js"], env: { PM_RUN_CRON: "1", CROW_ADDON_HOST: "gateway", DIGEST_CRON: "0 7 * * 1-5" } };

test("a bot block never carries CROW_ADDON_HOST or PM_RUN_CRON (catalog, writer, probe, spawn_env)", () => {
  const { dir, home, binding } = instance(ENTRY);
  const cat = crowServerCatalog(home, { binding });
  const block = cat.servers["pm-workspace"];
  assert.ok(block);
  assert.equal("CROW_ADDON_HOST" in block.env, false);
  assert.equal("PM_RUN_CRON" in block.env, false);
  assert.equal(block.env.DIGEST_CRON, "0 7 * * 1-5", "other names are untouched");

  const sessionDir = join(dir, "session");
  mkdirSync(sessionDir, { recursive: true });
  const canonicalPath = join(dir, "canonical.json");
  writeFileSync(canonicalPath, JSON.stringify({ mcpServers: {} }));
  const res = writeBotMcp({ tools: { crow_mcp: ["pm-workspace/t"] } }, { sessionDir, canonicalPath, crowHome: home, binding });
  const written = existsSync(join(sessionDir, ".mcp.json")) ? readFileSync(join(sessionDir, ".mcp.json"), "utf8") : "";
  for (const text of [JSON.stringify(res.json), written]) {
    assert.equal(text.includes("CROW_ADDON_HOST"), false);
    assert.equal(text.includes("PM_RUN_CRON"), false);
  }

  const probe = probeSpawnEnv(ENTRY, { PATH: "/usr/bin" });
  assert.equal("CROW_ADDON_HOST" in probe, false);
  assert.equal("PM_RUN_CRON" in probe, false);

  const spawnEnv = filterSpawnEnv({ spawn_env: { CROW_ADDON_HOST: "gateway", PM_RUN_CRON: "1", FOO: "bar" } });
  assert.deepEqual(spawnEnv, { FOO: "bar" });

  const same = { A: "1" };
  assert.equal(withoutOwnerOnlyAddonEnv(same), same, "nothing to strip keeps the same object");
});

// ─── schema ─────────────────────────────────────────────────────────────────

test("schema: additive and idempotent on an existing install (old pm_digests rows kept)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pmw-schema-"));
  const db = createDbClient(join(dir, "crow.db"));
  await db.executeMultiple(`
    CREATE TABLE pm_digests (id INTEGER PRIMARY KEY AUTOINCREMENT, digest_date TEXT UNIQUE, html TEXT, summary TEXT,
      sources_json TEXT, sent_at TEXT, sent_via TEXT, created_at TEXT DEFAULT (datetime('now')));
    INSERT INTO pm_digests (digest_date, summary, sent_at, sent_via) VALUES ('2026-11-20', 'old', '2026-11-20T07:00:00Z', 'smtp');
  `);
  await initPmTables(db);
  await initPmTables(db);
  const cols = (await rows(db, "PRAGMA table_info(pm_digests)")).map((r) => r.name);
  for (const c of ["send_status", "send_attempts", "send_code", "reserved_at"]) assert.ok(cols.includes(c), c);
  const old = (await rows(db, "SELECT summary, sent_at, send_status, send_attempts FROM pm_digests"))[0];
  assert.deepEqual([old.summary, old.send_status, old.send_attempts], ["old", null, 0]);
  const reqCols = (await rows(db, "PRAGMA table_info(pm_send_requests)")).map((r) => r.name);
  assert.deepEqual(reqCols, ["id", "kind", "requested_at", "requester_claimed", "status", "result_code", "digest_date", "handled_at"]);
});
