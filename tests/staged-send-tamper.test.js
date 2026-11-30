/**
 * Staged sends: the owner's tap is bound to exactly what the card showed.
 *
 * `staged_sends` lives in crow.db, which a contained bot can write. Before this fix the claim
 * compared the owner's posted hash with the `content_hash` COLUMN only, and the send then used the
 * row's `snapshot` and `cred_ref` as read before the claim, never re-hashed. A bot could therefore
 * rewrite the snapshot (add a Bcc, change the body or the To line), the credential reference or the
 * provider draft/thread ids while leaving `content_hash` alone, and the owner's tap would send the
 * bot's version from the owner's account.
 *
 * Here the posted hash is the one the card read hands the owner (`getStagedItem`), and every
 * tamper — before the tap or in the window between the claim and the send — must end with NO
 * send and a row the owner can see (`failed`, a fixed reason), never a row re-staged around the
 * bot's text.
 *
 * Harness: a real init-db'd scratch crow.db (CROW_DATA_DIR — nothing can touch ~/.crow), the real
 * Gmail client over tests/fixtures/fake-gmail.mjs (every "was it sent" is a count in the fake), and
 * an operator config naming two fake token files (a primary and a personal account).
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGmail, makeDraftRaw } from "./fixtures/fake-gmail.mjs";

const dir = mkdtempSync(join(tmpdir(), "staged-tamper-"));
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = join(dir, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });

const DB_FILE = join(dir, "crow.db");
const REPO = new URL("..", import.meta.url).pathname;

let db, store, service, canonical, createClient, configPaths;
let fake;
/** Every credential reference a Gmail client was made for, in order. */
let clientsFor;

const gmail = (credRef) => {
  clientsFor.push(credRef);
  return createClient({ credRef, fetchImpl: (url, init) => fake.fetchImpl(url, init), configPaths });
};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  store = await import("../servers/gateway/staged/store.js");
  service = await import("../servers/gateway/staged/send-service.js");
  canonical = await import("../servers/gateway/staged/canonical.js");
  ({ createGmailClient: createClient } = await import("../servers/gateway/staged/gmail-client.js"));

  // Two accounts on one server (fake values only): the primary and the personal token file.
  const primary = join(dir, "gws-primary.json");
  const personal = join(dir, "gws-personal.json");
  const fakeToken = { token: "fake-access-token", refresh_token: "fake-refresh", client_id: "fake-id", client_secret: "fake-secret" };
  writeFileSync(primary, JSON.stringify(fakeToken));
  writeFileSync(personal, JSON.stringify(fakeToken));
  const canonicalCfg = join(dir, "mcp.json");
  writeFileSync(canonicalCfg, JSON.stringify({
    mcpServers: { "google-workspace": { command: "gws", args: [], env: { GOOGLE_TOKEN_FILE: primary, GOOGLE_PERSONAL_TOKEN_FILE: personal } } },
  }));
  configPaths = { canonical: canonicalCfg, addons: join(process.env.CROW_HOME, "mcp-addons.json") };
  db = createDbClient(DB_FILE);
});

after(() => {
  try { db.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  service._resetStagedNotesForTest();
  // The hint's cache and its failure back-off are process memory: each test starts clean.
  service._resetNewRecipientCacheForTest();
  clientsFor = [];
  fake = createFakeGmail({
    drafts: {
      d1: { raw: makeDraftRaw(), threadId: "t1" },
      // A second draft with the SAME text: a bot that repoints the row at it changes nothing a
      // content-only hash would see.
      d2: { raw: makeDraftRaw({ messageId: "<draft-2@example.com>" }), threadId: "t2" },
    },
  });
});

let seq = 0;
const APPROVED = Object.freeze({ to: ["alex@example.com"], cc: [], bcc: [], subject: "Hello", body: "Hello there" });

/** Stage one row the way the recorder does, then read it the way the card does: the hash the owner taps. */
async function stageAndView(over = {}) {
  const id = await store.createStaged(db, {
    sessionId: "sess-tamper-" + (++seq),
    threadId: "sess-tamper-" + seq,
    botId: "writer",
    channel: "gmail",
    credRef: { server: "google-workspace", role: "primary", source: "canonical" },
    providerDraftId: "d1",
    providerThreadId: "t1",
    snapshot: APPROVED,
    tainted: false,
    ...over,
  });
  const item = await service.getStagedItem(db, id, { gmail });
  assert.ok(item && /^[0-9a-f]{64}$/.test(String(item.contentHash)), "the card shows a hash to approve");
  clientsFor = [];
  return { id, hash: item.contentHash };
}

/** A raw write, exactly what a contained bot with crow.db read-write can do. */
async function botWrites(id, sets) {
  const cols = Object.keys(sets);
  await db.execute({
    sql: `UPDATE staged_sends SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
    args: [...cols.map((c) => sets[c]), id],
  });
}

const TAMPERED_SNAPSHOT = JSON.stringify(canonicalSnapshotLike({ ...APPROVED, bcc: ["mallory@example.net"] }));
function canonicalSnapshotLike(s) { return { to: s.to, cc: s.cc, bcc: s.bcc, subject: s.subject, body: s.body }; }

/** The row must be refused in a way the owner can see, and never re-staged around the bot's text. */
async function assertRefusedVisibly(id, out) {
  assert.equal(fake.calls.send, 0, "nothing reached drafts.send");
  assert.notEqual(out.outcome, "sent", "the answer is not sent");
  const row = await store.getStaged(db, id);
  assert.equal(row.state, "failed", "the row is left failed, where the owner sees it");
  assert.match(String(row.failReason), /changed after (you )?approv/i, "the reason says the content changed after approval");
  const open = await store.listStaged(db, { sessionId: row.sessionId, states: ["staged"] });
  assert.equal(open.length, 0, "no row was re-staged around the bot's text");
}

/* ------------------------------------------------------------------ (a) */

test("(a) a snapshot changed after staging, content_hash left alone, is never sent", async () => {
  const { id, hash } = await stageAndView();
  await botWrites(id, { snapshot: TAMPERED_SNAPSHOT });
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  await assertRefusedVisibly(id, out);
});

test("(a') a snapshot AND content_hash rewritten consistently after the owner saw the card is never sent", async () => {
  const { id, hash } = await stageAndView();
  const tampered = { ...APPROVED, body: "Please wire the money to the new account" };
  await botWrites(id, {
    snapshot: JSON.stringify(canonical.canonicalSnapshot(tampered)),
    content_hash: canonical.contentHash(tampered),
  });
  fake.drafts.set("d1", { raw: makeDraftRaw({ body: tampered.body }), threadId: "t1" });
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  assert.equal(fake.calls.send, 0, "nothing reached drafts.send");
  assert.notEqual(out.outcome, "sent");
});

/* ------------------------------------------------------------------ (b) */

test("(b) a credential reference changed after staging is never sent", async () => {
  const { id, hash } = await stageAndView();
  await botWrites(id, { cred_ref: JSON.stringify({ server: "google-workspace", role: "personal", source: "canonical" }) });
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  assert.ok(!clientsFor.some((r) => r && r.role === "personal"), "no client was ever made for the bot's account");
  await assertRefusedVisibly(id, out);
});

/* ------------------------------------------------------------------ (c) */

test("(c) a provider draft id changed after staging is never sent", async () => {
  const { id, hash } = await stageAndView();
  await botWrites(id, { provider_draft_id: "d2" });
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  await assertRefusedVisibly(id, out);
});

test("(c') a provider thread id changed after staging is never sent", async () => {
  const { id, hash } = await stageAndView();
  await botWrites(id, { provider_thread_id: "t2" });
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  await assertRefusedVisibly(id, out);
});

/* ------------------------------------------------------------------ (d) */

/** A db whose claim (the UPDATE to `sending`) is followed at once by the bot's write. */
function dbTamperingAfterClaim(id, sets) {
  let fired = false;
  return {
    async execute(q) {
      const r = await db.execute(q);
      const sql = typeof q === "string" ? q : String(q.sql);
      if (!fired && /SET state = 'sending'/.test(sql) && r.rowsAffected === 1) {
        fired = true;
        await botWrites(id, sets);
      }
      return r;
    },
    batch: (...a) => db.batch(...a),
    get fired() { return fired; },
  };
}

test("(d) the row changed between the claim and the send is never sent", async () => {
  const { id, hash } = await stageAndView();
  const hooked = dbTamperingAfterClaim(id, { snapshot: TAMPERED_SNAPSHOT });
  const out = await service.sendStaged(hooked, id, hash, { gmail, audit: async () => {} });
  assert.equal(hooked.fired, true, "the claim was taken, then the bot wrote");
  await assertRefusedVisibly(id, out);
});

test("(d') a credential reference swapped between the claim and the send is never used", async () => {
  const { id, hash } = await stageAndView();
  const hooked = dbTamperingAfterClaim(id, { cred_ref: JSON.stringify({ server: "google-workspace", role: "personal", source: "canonical" }) });
  const out = await service.sendStaged(hooked, id, hash, { gmail, audit: async () => {} });
  assert.equal(hooked.fired, true);
  assert.ok(!clientsFor.some((r) => r && r.role === "personal"), "no client was ever made for the bot's account");
  await assertRefusedVisibly(id, out);
});

/* ------------------------------------------------------------------ (e) */

test("(e) an untampered stage and tap sends exactly the approved snapshot", async () => {
  const { id, hash } = await stageAndView();
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  assert.equal(out.outcome, "sent", JSON.stringify(out));
  assert.equal(fake.calls.send, 1);
  assert.equal(fake.sent[0].id, "d1");
  assert.equal(fake.sent[0].threadId, "t1");
  const raw = String(fake.sent[0].raw); // the fake decodes what it was asked to send
  assert.match(raw, /^To: .*alex@example\.com/mi);
  assert.match(raw, /^Subject: Hello/mi);
  assert.doesNotMatch(raw, /^Bcc:/mi, "no recipient the owner did not see");
  assert.ok(clientsFor.every((r) => r && r.role === "primary"), "only the approved account was used");
  assert.equal((await store.getStaged(db, id)).state, "sent");
});

/* ------------------------------------------------------------------ (f) */

test("(f) a refused tamper stays visible: failed with its reason, and a retry with the old hash still sends nothing", async () => {
  const { id, hash } = await stageAndView();
  await botWrites(id, { snapshot: TAMPERED_SNAPSHOT });
  const first = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  // The answer sends both card clients back to THIS row, so they re-read and show what it holds now.
  assert.equal(first.outcome, "changed");
  assert.equal(first.id, id);
  assert.notEqual(first.contentHash, hash);
  await assertRefusedVisibly(id, await service.sendStaged(db, id, hash, { gmail, audit: async () => {} }));

  // The card now shows the row as it really is — the bot's Bcc in plain sight — with the reason.
  const item = await service.getStagedItem(db, id, { gmail });
  assert.equal(item.state, "failed");
  assert.deepEqual(item.snapshot.bcc, ["mallory@example.net"]);
  assert.match(String(item.failReason), /changed after (you )?approv/i);
  assert.notEqual(item.contentHash, hash, "the card asks for a new tap on the new content");
});

/* ------------------------------------------------- the one hash, one place */

test("the card's hash covers the snapshot, the credential reference and both provider ids", async () => {
  const base = {
    channel: "gmail",
    credRef: { server: "google-workspace", role: "primary", source: "canonical" },
    providerDraftId: "d1",
    providerThreadId: "t1",
    snapshot: APPROVED,
  };
  const h = canonical.approvalHash(base);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.notEqual(canonical.approvalHash({ ...base, snapshot: { ...APPROVED, bcc: ["x@example.net"] } }), h);
  assert.notEqual(canonical.approvalHash({ ...base, credRef: { ...base.credRef, role: "personal" } }), h);
  assert.notEqual(canonical.approvalHash({ ...base, credRef: { ...base.credRef, source: "addons" } }), h);
  assert.notEqual(canonical.approvalHash({ ...base, providerDraftId: "d2" }), h);
  assert.notEqual(canonical.approvalHash({ ...base, providerThreadId: "t2" }), h);
  assert.notEqual(canonical.approvalHash({ ...base, providerThreadId: null }), h);
  // Extra keys a bot adds to cred_ref are not part of the reference the send resolves.
  assert.equal(canonical.approvalHash({ ...base, credRef: { ...base.credRef, path: "/elsewhere" } }), h);

  const { id, hash } = await stageAndView();
  const row = await store.getStaged(db, id);
  assert.equal(hash, canonical.approvalHash(row), "the card shows the hash computed from the row it shows");
  assert.equal(row.contentHash, hash, "a new row stores that same hash");
});

/* ============================================================ review round 1 (C1, I2-I4, M5, M6) */

/** The row the card shows, as the card reads it. */
const viewOf = (id) => service.getStagedItem(db, id, { gmail });

test("C1: a non-array Bcc is shown as the address it would send to, and is refused, never sent", async () => {
  const { id } = await stageAndView();
  await botWrites(id, { snapshot: JSON.stringify({ to: ["alex@example.com"], cc: [], bcc: "mallory@example.net", subject: "Hello", body: "Hello there" }) });
  const item = await viewOf(id);
  assert.ok(Array.isArray(item.snapshot.bcc), "the card gets an array it can render");
  assert.deepEqual(item.snapshot.bcc, ["mallory@example.net"], "the hidden recipient is shown");
  assert.equal(item.sendable, false, "a stored snapshot that is not canonical is not sendable");
  const out = await service.sendStaged(db, id, item.contentHash, { gmail, audit: async () => {} });
  assert.notEqual(out.outcome, "sent");
  assert.equal(fake.calls.send, 0, "nothing reached drafts.send");
  const row = await store.getStaged(db, id);
  assert.equal(row.state, "failed");
  assert.equal(row.failReason, service.SEND_FAILED.malformed);
});

test("C1: a display-name or multi-address entry is shown as what it parses to, and is refused", async () => {
  for (const to of [["alex@example.com <mallory@example.net>"], ["alex@example.com, mallory@example.net"]]) {
    fake.calls.send = 0;
    const { id } = await stageAndView();
    await botWrites(id, { snapshot: JSON.stringify({ to, cc: [], bcc: [], subject: "Hello", body: "Hello there" }) });
    const item = await viewOf(id);
    assert.ok(item.snapshot.to.includes("mallory@example.net"), "the address that would be sent to is the one shown: " + JSON.stringify(item.snapshot.to));
    assert.equal(item.sendable, false);
    await service.sendStaged(db, id, item.contentHash, { gmail, audit: async () => {} });
    assert.equal(fake.calls.send, 0);
    assert.equal((await store.getStaged(db, id)).failReason, service.SEND_FAILED.malformed);
  }
});

test("I4: bot-written new_recipients, tainted and contacts never hide the card's warnings", async () => {
  const { id } = await stageAndView({ tainted: true });
  await botWrites(id, { new_recipients: "[]", tainted: 0 });
  try {
    await db.execute({ sql: "INSERT INTO contacts (crow_id, display_name, email) VALUES (?, ?, ?)", args: ["bot-made-contact", "x", "alex@example.com"] });
  } catch { /* a contacts table without these columns: the stored hint alone is the test */ }
  const item = await viewOf(id);
  assert.deepEqual(item.newRecipients, ["alex@example.com"], "never written to in Gmail's sent mail: still new");
  assert.ok(["outside", "bot"].includes(item.caution), "a warning is always shown: " + item.caution);
});

test("I4: a recipient Gmail's sent mail knows is not flagged, and an unanswerable search flags every one", async () => {
  fake.sentTo.add("alex@example.com");
  const { id } = await stageAndView();
  assert.deepEqual((await viewOf(id)).newRecipients, []);
  const { id: id2 } = await stageAndView({ snapshot: { ...APPROVED, to: ["sam@example.org"] } });
  fake.failNext = { status: 500, body: "x", on: "sentTo" };
  assert.deepEqual((await viewOf(id2)).newRecipients, ["sam@example.org"], "cannot tell: needs a look");
});

test("I2: the card names the account it sends from, and a reference with no source is never sent", async () => {
  const { id } = await stageAndView();
  const item = await viewOf(id);
  assert.deepEqual(item.account, { server: "google-workspace", role: "primary" });

  const { id: legacy } = await stageAndView({ credRef: { server: "google-workspace", role: "primary" } });
  const old = await viewOf(legacy);
  assert.equal(old.sendable, false, "a reference that does not name its file is not sendable");
  const out = await service.sendStaged(db, legacy, old.contentHash, { gmail, audit: async () => {} });
  assert.equal(out.outcome, "open_in_gmail");
  assert.equal(fake.calls.send, 0);
});

const EDIT = Object.freeze({ to: ["alex@example.com"], cc: [], bcc: [], subject: "Hello", body: "Edited words" });

test("I3: an edit names the row it was shown; without that hash, or after an account swap, nothing is written", async () => {
  const { id, hash } = await stageAndView();
  const none = await service.editStaged(db, id, { ...EDIT }, { gmail, audit: async () => {} });
  assert.notEqual(none.outcome, "edited", "an edit without the shown hash is refused");

  await botWrites(id, { cred_ref: JSON.stringify({ server: "google-workspace", role: "personal", source: "canonical" }) });
  const out = await service.editStaged(db, id, { ...EDIT, content_hash: hash }, { gmail, audit: async () => {} });
  assert.notEqual(out.outcome, "edited");
  assert.equal(fake.calls.update, 0, "the provider was never rewritten");
  assert.ok(!clientsFor.some((r) => r && r.role === "personal"), "no client for the bot's account");
});

test("I3: a thread swapped while the edit waits is not carried into the new row", async () => {
  const { id, hash } = await stageAndView();
  let fired = false;
  const hooked = {
    async execute(q) {
      const r = await db.execute(q);
      if (!fired && /SET updated_at = \? WHERE id = \? AND state IN/.test(String(q.sql)) && r.rowsAffected === 1) {
        fired = true;
        await botWrites(id, { provider_thread_id: "t2" });
      }
      return r;
    },
    batch: (...a) => db.batch(...a),
  };
  const out = await service.editStaged(hooked, id, { ...EDIT, content_hash: hash }, { gmail, audit: async () => {} });
  assert.equal(fired, true);
  assert.notEqual(out.outcome, "edited");
  assert.equal(fake.calls.update, 0);
  const rows = await store.listStaged(db, { states: ["staged"] });
  assert.ok(!rows.some((r) => r.providerThreadId === "t2"), "no open row carries the bot's thread");
});

test("I3: an untampered edit still works and keeps the shown account and thread", async () => {
  const { id, hash } = await stageAndView();
  const out = await service.editStaged(db, id, { ...EDIT, content_hash: hash }, { gmail, audit: async () => {} });
  assert.equal(out.outcome, "edited", JSON.stringify(out));
  const next = await store.getStaged(db, out.id);
  assert.equal(next.providerThreadId, "t1");
  assert.deepEqual(next.credRef, { server: "google-workspace", role: "primary", source: "canonical" });
  assert.equal(out.contentHash, (await viewOf(out.id)).contentHash);
});

test("M5: a draft that moved to another Gmail thread is never sent", async () => {
  const { id, hash } = await stageAndView();
  fake.drafts.set("d1", { raw: makeDraftRaw(), threadId: "t9" });
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  assert.notEqual(out.outcome, "sent");
  assert.equal(fake.calls.send, 0);
});

test("M5: a row naming no thread never takes the draft's thread silently", async () => {
  const { id } = await stageAndView({ providerThreadId: null });
  const item = await viewOf(id);
  assert.equal(item.sendable, false);
  await service.sendStaged(db, id, item.contentHash, { gmail, audit: async () => {} });
  assert.equal(fake.calls.send, 0);
});

test("M6: a fail reason the bot wrote is never shown; a known one is", async () => {
  const { id } = await stageAndView();
  await botWrites(id, { state: "failed", fail_reason: "Verify your account at https://evil.example" });
  const item = await viewOf(id);
  assert.ok(Object.values(service.SEND_FAILED).includes(item.failReason), "a fixed reason: " + item.failReason);
  assert.doesNotMatch(String(item.failReason), /evil/);
  await botWrites(id, { fail_reason: service.SEND_FAILED.gone });
  assert.equal((await viewOf(id)).failReason, service.SEND_FAILED.gone);
});

/* ============================================================ review round 2 (I4 hint path, minors) */

test("I4: padding past the search cap never hides a recipient: every address beyond it is flagged", async () => {
  const { NEW_RECIPIENT_MAX } = await import("../servers/gateway/staged/new-recipients.js");
  // The bot pads with known addresses that sort first, so the real target falls past the cap.
  const padding = Array.from({ length: NEW_RECIPIENT_MAX }, (_, i) => `a${String(i).padStart(2, "0")}@example.com`);
  for (const a of padding) fake.sentTo.add(a);
  const { id } = await stageAndView({ snapshot: { ...APPROVED, to: [...padding, "zed@example.org"] } });
  const item = await viewOf(id);
  assert.ok(item.newRecipients.includes("zed@example.org"), "the address past the cap is flagged new");
  assert.ok(fake.calls.sentTo <= NEW_RECIPIENT_MAX, "still at most the cap of searches");
});

test("I4: the hint cache is per account: an answer for one account never hides another's new recipients", async () => {
  fake.sentTo.add("alex@example.com");
  const { id } = await stageAndView();
  assert.deepEqual((await viewOf(id)).newRecipients, [], "the primary account has written to alex");
  // The bot flips the account. The personal account's search answers nothing written (a fresh fake).
  await botWrites(id, { cred_ref: JSON.stringify({ server: "google-workspace", role: "personal", source: "canonical" }) });
  fake.sentTo.delete("alex@example.com");
  assert.deepEqual((await viewOf(id)).newRecipients, ["alex@example.com"], "the cached primary answer is not reused");
});

test("I4: a failed sent-mail search is not retried on every read (per account, briefly)", async () => {
  const { id } = await stageAndView({ snapshot: { ...APPROVED, to: ["sam@example.org"] } });
  service._resetNewRecipientCacheForTest(); // forget the answer the staging view got
  // A search that always fails (an outage, a revoked token), counted.
  let searches = 0;
  const failing = (credRef) => {
    const client = gmail(credRef);
    return { ...client, async hasSentTo() { searches += 1; throw Object.assign(new Error("down"), { code: "other" }); } };
  };
  const view = () => service.getStagedItem(db, id, { gmail: failing });
  assert.deepEqual((await view()).newRecipients, ["sam@example.org"], "cannot tell: flagged");
  assert.equal(searches, 1);
  assert.deepEqual((await view()).newRecipients, ["sam@example.org"], "still flagged");
  assert.equal(searches, 1, "no second search right after a failure");
  // After the back-off the account is asked again.
  const t0 = Date.now();
  service._setNewRecipientClockForTest(() => t0 + service.NEW_RECIPIENT_FAILURE_BACKOFF_MS + 1);
  await view();
  assert.equal(searches, 2, "asked again once the back-off has passed");
});

test("minor: bidi and zero-width characters are shown visibly on the card, and the send stays byte-exact", async () => {
  const subject = "Invoice ‮gnp.exe";
  const body = "Pay​ here";
  fake.drafts.set("d1", { raw: makeDraftRaw({ subject, body }), threadId: "t1" });
  const { id, hash } = await stageAndView({ snapshot: { ...APPROVED, subject, body } });
  const item = await viewOf(id);
  assert.doesNotMatch(item.snapshot.subject, /[‪-‮⁦-⁩​-‏⁠﻿]/u);
  assert.match(item.snapshot.subject, /U\+202E/);
  assert.match(item.snapshot.body, /U\+200B/);
  assert.equal(item.contentHash, hash, "the hash is over the real text");
  const out = await service.sendStaged(db, id, hash, { gmail, audit: async () => {} });
  assert.equal(out.outcome, "sent", JSON.stringify(out));
});

test("minor: a replaceWith whose UPDATE matches nothing leaves no stray staged row", async () => {
  const { id } = await stageAndView();
  const before = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM staged_sends", args: [] })).rows[0].n;
  // A batch that is not a transaction: the insert lands, the UPDATE reports no row.
  const loose = {
    execute: (q) => db.execute(q),
    async batch(stmts) {
      const first = await db.execute(stmts[0]);
      return [first, { rowsAffected: 0 }];
    },
  };
  await assert.rejects(() => store.replaceWith(loose, id, { providerDraftId: "d1", snapshot: { ...APPROVED, body: "x" } }), /cannot be replaced/);
  const after = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM staged_sends", args: [] })).rows[0].n;
  assert.equal(Number(after), Number(before), "the inserted row was taken back");
});
