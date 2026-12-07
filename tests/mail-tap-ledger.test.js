// Crow Mail's live-tap ledger (#70 S16): the one tap each draft may still deliver is armed in
// <CROW_HOME>/secrets/mail-tap-live/<draft id>, beside the keychain key and out of every bot's reach, by the
// owner route that seals it; `deliver` takes it atomically and refuses any row whose tap is not the armed
// one; every exit from holding/scheduled ends it, keyed by the draft id, never by a row value. Without it, a
// bot that copied a live row's columns out of crow.db could write them back after the person undid,
// cancelled, edited or sent, and the tick would deliver the revived row. Every test drives the real store, the real
// send and schedule services and the real seal against a scratch DB; CROW_HOME is run-suite's scratch home.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbClient } from "../servers/db.js";
import { MAIL_DDL, MAIL_ACCOUNT_SEND_COLUMNS, MAIL_DRAFTS_DDL } from "../servers/shared/mail-schema.js";
import { resolveCrowHome } from "../servers/shared/crow-home.js";
import { createAccount, updateAccount } from "../servers/gateway/mail/store/accounts.js";
import {
  ENDED_TAP_REASON, addRevision, createDraft, discardDraft, failEndedTap, getDraft, transition,
} from "../servers/gateway/mail/drafts/store.js";
import {
  GRACE_MS, HOLD_MS, _resetInFlightForTests, deliver, requestSend, undoSend,
} from "../servers/gateway/mail/send/send-service.js";
import {
  SCHEDULE_MAX_AHEAD_MS, _drainForTests, _resetSweepForTests, cancelSchedule, scheduleDraft, sweepMailSends,
} from "../servers/gateway/mail/send/schedule-service.js";
import {
  _resetTapLedgerForTests, armTap, consumeTap, dropArm, isTapLive, pruneTapLedger, revokeEpoch, revokeTap, settleArm,
  tapLedgerDir,
} from "../servers/gateway/mail/drafts/tap-ledger.js";

const ALEX = "alex@example.com";
const SAM = "sam@example.com";
const HOST = "mail.example.test";
const T0 = 1_700_000_000_000;
const SEED = Buffer.alloc(32, 13);
const MIN = 60_000;
const DUE = T0 + HOLD_MS;
/** The columns a bot with crow.db write access can copy off a live row and write back later. */
const TAP_COLUMNS = [
  "state", "tap_seal", "tap_id", "tap_action", "attach_digest", "hold_until", "due_at", "head_rev", "head_hash",
];

const SETTINGS_DDL = `
  CREATE TABLE IF NOT EXISTS dashboard_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')),
    lamport_ts INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS dashboard_settings_overrides (
    key TEXT NOT NULL, instance_id TEXT NOT NULL, value TEXT NOT NULL,
    updated_at TEXT DEFAULT (datetime('now')), lamport_ts INTEGER DEFAULT 0, PRIMARY KEY (key, instance_id));
  CREATE TABLE IF NOT EXISTS crow_instances (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, crow_id TEXT NOT NULL, status TEXT DEFAULT 'active',
    trusted INTEGER DEFAULT 1, last_seen_at TEXT);
`;

const dirs = [];
// This file breaks the ledger on purpose (a file or a symlink in its place). run-suite gives every test file
// of one run the same scratch CROW_HOME and runs files in parallel, so this file gets a home of its own:
// the other mail tests' ledger is never touched. resolveCrowHome() reads the environment on every call.
const OWN_HOME = mkdtempSync(join(tmpdir(), "crow-tap-ledger-home-"));
dirs.push(OWN_HOME);
process.env.CROW_HOME = OWN_HOME;
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { _resetInFlightForTests(); _resetSweepForTests(); _resetTapLedgerForTests(); });

async function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "crow-mail-tap-ledger-"));
  dirs.push(dir);
  const db = createDbClient(join(dir, "crow.db"));
  await db.executeMultiple(MAIL_DDL);
  for (const spec of MAIL_ACCOUNT_SEND_COLUMNS) {
    await db.execute({ sql: `ALTER TABLE ${spec.table} ADD COLUMN ${spec.column} ${spec.definition}`, args: [] });
  }
  await db.executeMultiple(MAIL_DRAFTS_DDL);
  await db.executeMultiple(SETTINGS_DDL);
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, crow_id TEXT NOT NULL UNIQUE, display_name TEXT,
      ed25519_pubkey TEXT NOT NULL, secp256k1_pubkey TEXT NOT NULL, email TEXT);
  `);
  return db;
}

async function makeAccount(db) {
  const account = await createAccount(db, {
    label: "Alex", address: ALEX,
    imap: { host: HOST, port: 993, security: "ssl" },
    smtp: { host: HOST, port: 465, security: "ssl" },
  });
  return updateAccount(db, account.id, { displayName: "Alex" });
}

async function makeDraft(db, account) {
  return createDraft(db, {
    accountId: account.id, mode: "reply", replyToMid: null, threadKey: "thread-1", chatThreadId: "chat-1",
    first: {
      to: [{ address: SAM }], cc: [], bcc: [], subject: "Re: Tuesday", body: "Tuesday works.\n",
      inReplyTo: "<m1@mail.example.test>", references: [], attachments: [],
    },
    author: "bot",
  }, { now: () => T0 });
}

function makeFake() {
  const sent = [];
  return {
    sent,
    adapter: {
      async send(message) {
        sent.push(message);
        return { messageId: message.messageId ?? "<f@x>", accepted: message.to.map((e) => e.address), rejected: [] };
      },
      async appendToSent() { return { folderPath: "Sent", uid: 1 }; },
    },
  };
}

function makeDeps(fake) {
  let ids = 0;
  return {
    withAdapter: (accountId, fn) => fn(fake.adapter),
    isClaimedElsewhere: async () => ({ claimed: false, instanceName: null }),
    requestSync: async () => {},
    loadKey: () => SEED,
    readMessageRaw: null,
    readStorageFile: null,
    now: () => T0,
    schedule: () => 1,
    newId: () => `id-${++ids}`,
  };
}

/** What a bot reads off the row while it is live. */
async function copyTap(db, id) {
  const { rows } = await db.execute({
    sql: `SELECT ${TAP_COLUMNS.join(", ")} FROM mail_drafts WHERE id = ?`, args: [id],
  });
  return { ...rows[0] };
}

/** What a bot writes back later: the copied columns, with one direct UPDATE. */
async function writeBack(db, id, copy) {
  await db.execute({
    sql: `UPDATE mail_drafts SET ${TAP_COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
    args: [...TAP_COLUMNS.map((c) => copy[c]), id],
  });
}

/* --------------------------------------------------------------------------- replays */

test("a hold that was undone cannot be revived by writing its copied seal back", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  assert.equal((await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 })).ok, true);
  const copy = await copyTap(db, draft.id);
  assert.equal((await undoSend(db, deps, { draftId: draft.id, now: T0 + 1000 })).ok, true);
  assert.equal(isTapLive(draft.id), false, "undo ends the armed tap");

  await writeBack(db, draft.id, copy);
  const out = await deliver(db, deps, draft.id, { now: DUE });
  assert.equal(fake.sent.length, 0, "nothing goes out");
  assert.notEqual(out.outcome, "sent");
});

test("a schedule that was cancelled cannot be revived by writing its copied seal back", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  const scheduled = await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  assert.equal(scheduled.ok, true, JSON.stringify(scheduled));
  const copy = await copyTap(db, draft.id);
  assert.equal((await cancelSchedule(db, { draftId: draft.id, now: T0 + MIN })).ok, true);
  assert.equal(isTapLive(draft.id), false, "cancel ends the armed tap");

  await writeBack(db, draft.id, copy);
  const out = await deliver(db, deps, draft.id, { now: dueAt + 30_000 });
  assert.equal(fake.sent.length, 0, "nothing goes out inside the grace window");
  assert.notEqual(out.outcome, "sent");
});

test("a row that was sent cannot be sent again by writing its copied seal back", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  assert.equal((await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 })).ok, true);
  const copy = await copyTap(db, draft.id);
  assert.equal((await deliver(db, deps, draft.id, { now: DUE })).outcome, "sent");
  assert.equal(fake.sent.length, 1);
  assert.equal(isTapLive(draft.id), false, "the claim takes the armed tap");

  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: DUE + 1000 });
  assert.equal(fake.sent.length, 1, "still one send");
});

test("a replayed row is left as it is, not failed, so a legitimate send racing it is never undone", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const copy = await copyTap(db, draft.id);
  await undoSend(db, deps, { draftId: draft.id, now: T0 + 1000 });
  await writeBack(db, draft.id, copy);
  const out = await deliver(db, deps, draft.id, { now: DUE });
  assert.equal(out.outcome, "tap_spent");
  assert.equal((await getDraft(db, draft.id)).state, "holding", "the row is not rewritten");
});

test("a bot that backdates a live row's time cannot get its revocation pruned early and then replay it", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  assert.equal((await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 })).ok, true);
  const copy = await copyTap(db, draft.id);
  // the bot writes a time long past onto the live row, so a revocation that trusted it would expire at once
  await db.execute({ sql: "UPDATE mail_drafts SET due_at = 1 WHERE id = ?", args: [draft.id] });
  assert.equal((await cancelSchedule(db, { draftId: draft.id, now: T0 + MIN })).ok, true);
  // an hour of ticks later, by the real clock: the prune must count from the ledger's own time
  pruneTapLedger({ now: Date.now() + 60 * MIN, graceMs: GRACE_MS, maxAheadMs: SCHEDULE_MAX_AHEAD_MS });
  assert.equal(isTapLive(draft.id), false, "the cancelled tap stays ended");
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: dueAt + 30_000 });
  assert.equal(fake.sent.length, 0, "nothing goes out");
});

test("a bot that flips a scheduled row to draft cannot keep the schedule alive through the person's discard", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const copy = await copyTap(db, draft.id);
  await db.execute({ sql: "UPDATE mail_drafts SET state = 'draft' WHERE id = ?", args: [draft.id] });
  assert.equal((await discardDraft(db, draft.id, { now: T0 + MIN })).ok, true);
  assert.equal(isTapLive(draft.id), false);
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: dueAt + 30_000 });
  assert.equal(fake.sent.length, 0);
});

test("a bot that dresses a schedule up as a hold cannot keep it alive through the person's undo", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const copy = await copyTap(db, draft.id);
  await db.execute({ sql: "UPDATE mail_drafts SET state = 'holding', hold_until = due_at WHERE id = ?", args: [draft.id] });
  assert.equal((await undoSend(db, deps, { draftId: draft.id, now: T0 + MIN })).ok, true);
  assert.equal(isTapLive(draft.id), false);
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: dueAt + 30_000 });
  assert.equal(fake.sent.length, 0);
});

test("a bot that flips a hold to draft cannot keep it alive through the person's edit", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const copy = await copyTap(db, draft.id);
  await db.execute({ sql: "UPDATE mail_drafts SET state = 'draft' WHERE id = ?", args: [draft.id] });
  const edited = await addRevision(db, draft.id, {
    to: [{ address: SAM }], cc: [], bcc: [], subject: "Re: Tuesday", body: "Let me check first.\n",
    inReplyTo: "<m1@mail.example.test>", references: [], attachments: [],
  }, { author: "user", expectHash: draft.headHash, now: T0 + 1000 });
  assert.ok(edited.rev, JSON.stringify(edited));
  assert.equal(isTapLive(draft.id), false);
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: DUE });
  assert.equal(fake.sent.length, 0, "the original text does not go out");
});

test("a stale edit of a scheduled draft is refused and leaves the schedule whole", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const out = await addRevision(db, draft.id, {
    to: [{ address: SAM }], cc: [], bcc: [], subject: "Re: Tuesday", body: "From a stale tab.\n",
    inReplyTo: "<m1@mail.example.test>", references: [], attachments: [],
  }, { author: "user", expectHash: "a-stale-hash", cancelSchedule: true, now: T0 + MIN });
  assert.equal(out.refused, "changed");
  assert.equal((await getDraft(db, draft.id)).state, "scheduled");
  assert.equal(isTapLive(draft.id), true);
  assert.equal((await deliver(db, deps, draft.id, { now: dueAt })).outcome, "sent");
});

test("an exit that ended a tap but did not move the row leaves the card failed at once, not at due time", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt: T0 + 5 * MIN, now: T0 });
  // an undo (from holding) on a row that is really scheduled: the move misses, the tap is ended anyway
  assert.equal((await undoSend(db, deps, { draftId: draft.id, now: T0 + MIN })).ok, false);
  const row = await getDraft(db, draft.id);
  assert.equal(row.state, "failed");
  assert.equal(row.failReason, ENDED_TAP_REASON);
});

test("a scheduled draft edited without cancelling is refused and its schedule stays whole", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const out = await addRevision(db, draft.id, {
    to: [{ address: SAM }], cc: [], bcc: [], subject: "Re: Tuesday", body: "x\n",
    inReplyTo: "<m1@mail.example.test>", references: [], attachments: [],
  }, { author: "user", expectHash: draft.headHash, now: T0 + MIN });
  assert.equal(out.refused, "frozen");
  assert.equal(isTapLive(draft.id), true);
  assert.equal((await deliver(db, deps, draft.id, { now: dueAt })).outcome, "sent");
});

test("failing a row whose tap was ended also ends any tap armed since, so the card and the ledger agree", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const copy = await copyTap(db, draft.id);
  await failEndedTap(db, draft.id, () => T0 + 1);
  assert.equal((await getDraft(db, draft.id)).state, "failed");
  assert.equal(isTapLive(draft.id), false, "no live tap behind a card that says stopped");
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: DUE });
  assert.equal(fake.sent.length, 0);
});

test("the missed bell's bookkeeping does not end a Send now tapped while the bell rang", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const later = dueAt + GRACE_MS + MIN;
  let tapped = null;
  await sweepMailSends(db, {
    ...deps,
    createNotification: async () => {
      const head = await getDraft(db, draft.id);
      tapped = await requestSend(db, deps, { draftId: draft.id, hash: head.headHash, now: later });
      return { id: 1 };
    },
  }, { now: later });
  await _drainForTests();
  assert.equal(tapped?.ok, true, JSON.stringify(tapped));
  assert.equal((await getDraft(db, draft.id)).state, "holding");
  assert.equal(isTapLive(draft.id), true, "the person's new tap survives the notified_at write");
});

test("a revoke that failed does not later end a tap the person armed after the ledger came back", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const dir = tapLedgerDir();
  const saved = `${dir}.saved`;
  rmSync(saved, { recursive: true, force: true });
  const { renameSync } = await import("node:fs");
  renameSync(dir, saved);
  writeFileSync(dir, "not a folder");
  assert.equal((await undoSend(db, deps, { draftId: draft.id, now: T0 + 1000 })).ok, true, "undo works anyway");
  rmSync(dir, { force: true });
  renameSync(saved, dir);
  const head = await getDraft(db, draft.id);
  assert.equal((await requestSend(db, deps, { draftId: draft.id, hash: head.headHash, now: T0 + 2000 })).ok, true);
  await sweepMailSends(db, deps, { now: T0 + 2000 + 1 });
  await _drainForTests();
  assert.equal(isTapLive(draft.id), true, "the retry did not end the new tap");
  assert.equal((await deliver(db, deps, draft.id, { now: T0 + 2000 + HOLD_MS })).outcome, "sent");
});

/* -------------------------------------------------------------------- no regression */

test("a tap that was neither undone nor sent still goes out once", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  assert.equal(isTapLive(draft.id), true, "the tap is armed");
  assert.equal((await deliver(db, deps, draft.id, { now: DUE })).outcome, "sent");
  assert.equal(fake.sent.length, 1);
});

test("a double tap on Send keeps one live tap and sends once", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const taps = await Promise.all([
    requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 }),
    requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 }),
  ]);
  assert.equal(taps.filter((t) => t.ok).length, 1, JSON.stringify(taps));
  assert.equal((await getDraft(db, draft.id)).state, "holding");
  assert.equal(isTapLive(draft.id), true);
  assert.equal((await deliver(db, deps, draft.id, { now: DUE })).outcome, "sent");
  assert.equal(fake.sent.length, 1);
});

test("two deliveries of one live tap send once", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  await Promise.all([deliver(db, deps, draft.id, { now: DUE }), deliver(db, deps, draft.id, { now: DUE })]);
  assert.equal(fake.sent.length, 1);
});

test("a bot that flips the state before the undo cannot keep the tap alive", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const copy = await copyTap(db, draft.id);
  await db.execute({ sql: "UPDATE mail_drafts SET state = 'scheduled' WHERE id = ?", args: [draft.id] });
  assert.equal((await undoSend(db, deps, { draftId: draft.id, now: T0 + 1000 })).ok, false, "the undo misses");
  assert.equal(isTapLive(draft.id), false, "the tap is ended anyway: no rollback on a missed exit");
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: DUE });
  assert.equal(fake.sent.length, 0);
});

test("a bot that swaps tap_id before the cancel cannot keep the real tap alive", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const copy = await copyTap(db, draft.id);
  for (const decoy of ["f".repeat(32), "not-a-tap-id"]) {
    await writeBack(db, draft.id, copy);
    await db.execute({ sql: "UPDATE mail_drafts SET tap_id = ? WHERE id = ?", args: [decoy, draft.id] });
    await cancelSchedule(db, { draftId: draft.id, now: T0 + MIN });
    await writeBack(db, draft.id, copy);
    await deliver(db, deps, draft.id, { now: dueAt + 30_000 });
    assert.equal(fake.sent.length, 0, `decoy ${decoy}`);
  }
});

test("editing a scheduled draft by hand ends its tap: the old text cannot be revived with the old head", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  const copy = await copyTap(db, draft.id);
  const edited = await addRevision(db, draft.id, {
    to: [{ address: SAM }], cc: [], bcc: [], subject: "Re: Tuesday", body: "Actually, Wednesday.\n",
    inReplyTo: "<m1@mail.example.test>", references: [], attachments: [],
  }, { author: "user", expectHash: draft.headHash, cancelSchedule: true, now: T0 + MIN });
  assert.ok(edited.rev, JSON.stringify(edited));
  assert.equal((await getDraft(db, draft.id)).state, "draft");
  assert.equal(isTapLive(draft.id), false, "the edit ended the armed tap");
  await writeBack(db, draft.id, copy);
  await deliver(db, deps, draft.id, { now: dueAt + 30_000 });
  assert.equal(fake.sent.length, 0, "the pre-edit text does not go out");
});

test("a row the tick marks missed has its tap ended too", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dueAt = T0 + 5 * MIN;
  await scheduleDraft(db, deps, { draftId: draft.id, hash: draft.headHash, dueAt, now: T0 });
  await sweepMailSends(db, { ...deps, createNotification: async () => ({ id: 1 }) }, { now: dueAt + GRACE_MS + MIN });
  await _drainForTests();
  assert.equal((await getDraft(db, draft.id)).state, "missed");
  assert.equal(isTapLive(draft.id), false);
});

test("an undo still works when the ledger cannot be written", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const dir = tapLedgerDir();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(resolveCrowHome(), "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(dir, "not a folder");
  try {
    assert.equal((await undoSend(db, deps, { draftId: draft.id, now: T0 + 1000 })).ok, true);
    assert.equal((await getDraft(db, draft.id)).state, "draft");
  } finally {
    rmSync(dir, { force: true });
  }
});

/* ------------------------------------------------------------------------ the ledger */

const D1 = "md-" + "1".repeat(16);
const TAP = "a".repeat(32);

test("the ledger lives in the secrets folder, owner-only", () => {
  const dir = tapLedgerDir();
  assert.equal(dir, join(resolveCrowHome(), "secrets", "mail-tap-live"));
  armTap(D1, { tapId: TAP, action: "send", when: T0 });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, `${D1}.${TAP}`)).mode & 0o777, 0o600);
  revokeTap(D1);
});

test("a tap is taken once, only under its own tap id, and a take whose action or time disagrees ends it", () => {
  armTap(D1, { tapId: TAP, action: "send", when: T0 });
  assert.deepEqual(consumeTap(D1, { tapId: "b".repeat(32), action: "send", when: T0 }), { ok: false, reason: "not_live" });
  assert.deepEqual(consumeTap(D1, { tapId: TAP, action: "send", when: T0 }), { ok: true });
  assert.deepEqual(consumeTap(D1, { tapId: TAP, action: "send", when: T0 }), { ok: false, reason: "not_live" });
  // nothing is ever put back: a take that finds a disagreeing entry has still taken it
  armTap(D1, { tapId: TAP, action: "send", when: T0 });
  assert.deepEqual(consumeTap(D1, { tapId: TAP, action: "send", when: T0 + 1 }), { ok: false, reason: "mismatch" });
  assert.equal(isTapLive(D1), false);
});

test("a revoke that failed after an arm is not cleared by that arm's late settle", async () => {
  armTap(D1, { tapId: TAP, action: "send", when: T0 });
  const since = revokeEpoch(D1);
  const dir = tapLedgerDir();
  const saved = `${dir}.saved2`;
  rmSync(saved, { recursive: true, force: true });
  const { renameSync } = await import("node:fs");
  renameSync(dir, saved);
  writeFileSync(dir, "not a folder");
  assert.equal(revokeTap(D1), true, "the failed revoke is remembered");
  rmSync(dir, { force: true });
  renameSync(saved, dir);
  settleArm(D1, TAP, { since });
  assert.deepEqual(consumeTap(D1, { tapId: TAP, action: "send", when: T0 }), { ok: false, reason: "not_live" },
    "the person's undo still wins");
});

test("a revoke ends every entry of the draft, whatever action it was armed for", () => {
  armTap(D1, { tapId: TAP, action: "schedule", when: T0 });
  assert.equal(revokeTap(D1), true);
  assert.equal(isTapLive(D1), false);
  assert.equal(revokeTap(D1), false, "nothing left to end");
});

test("a settled arm ends the draft's earlier tap; a dropped arm leaves the other one whole", () => {
  armTap(D1, { tapId: TAP, action: "send", when: T0 });
  armTap(D1, { tapId: "d".repeat(32), action: "send", when: T0 });
  dropArm(D1, "d".repeat(32));
  assert.equal(isTapLive(D1), true, "the dropped arm took nothing else with it");
  armTap(D1, { tapId: "c".repeat(32), action: "schedule", when: T0 + 1 });
  settleArm(D1, "c".repeat(32));
  assert.deepEqual(consumeTap(D1, { tapId: TAP, action: "send", when: T0 }), { ok: false, reason: "not_live" });
  assert.deepEqual(consumeTap(D1, { tapId: "c".repeat(32), action: "schedule", when: T0 + 1 }), { ok: true });
});

test("a draft id or tap id of the wrong shape never becomes a path", () => {
  for (const bad of ["../../../etc/passwd", "md-" + "1".repeat(15), "md-" + "G".repeat(16), "", null, 42]) {
    assert.throws(() => armTap(bad, { tapId: TAP, action: "send", when: T0 }), /BAD_INPUT/);
    assert.deepEqual(consumeTap(bad, { tapId: TAP, action: "send", when: T0 }), { ok: false, reason: "not_live" });
    assert.equal(revokeTap(bad), false);
  }
  for (const bad of ["../x", "a".repeat(31), "A".repeat(32)]) {
    assert.throws(() => armTap(D1, { tapId: bad, action: "send", when: T0 }), /BAD_INPUT/);
  }
  assert.equal(existsSync(join(resolveCrowHome(), "etc")), false);
});

test("when the ledger cannot be written, nothing is sent and the row is left for the next tick", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
  const dir = tapLedgerDir();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(resolveCrowHome(), "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(dir, "not a folder");
  try {
    const out = await deliver(db, deps, draft.id, { now: DUE });
    assert.equal(fake.sent.length, 0, "fail closed");
    assert.equal(out.outcome, "not_sendable");
    assert.equal((await getDraft(db, draft.id)).state, "holding");
  } finally {
    rmSync(dir, { force: true });
  }
});

test("a tap cannot be taken when the ledger cannot be written: the person is told, nothing moves", async () => {
  const db = await freshDb();
  const account = await makeAccount(db);
  const fake = makeFake();
  const deps = makeDeps(fake);
  const draft = await makeDraft(db, account);
  const dir = tapLedgerDir();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(resolveCrowHome(), "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(dir, "not a folder");
  try {
    const out = await requestSend(db, deps, { draftId: draft.id, hash: draft.headHash, now: T0 });
    assert.equal(out.ok, false);
    assert.equal(out.reason, "tap_ledger_unavailable");
    assert.equal((await getDraft(db, draft.id)).state, "draft");
  } finally {
    rmSync(dir, { force: true });
  }
});

test("a ledger folder that is a symlink is refused, not followed", () => {
  const dir = tapLedgerDir();
  rmSync(dir, { recursive: true, force: true });
  const elsewhere = mkdtempSync(join(tmpdir(), "crow-tap-elsewhere-"));
  dirs.push(elsewhere);
  mkdirSync(join(resolveCrowHome(), "secrets"), { recursive: true, mode: 0o700 });
  symlinkSync(elsewhere, dir);
  try {
    assert.throws(() => armTap(D1, { tapId: TAP, action: "send", when: T0 }), /TAP_LEDGER/);
    assert.throws(() => consumeTap(D1, { tapId: TAP, action: "send", when: T0 }), /TAP_LEDGER/);
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.equal(lstatSync(dir).isSymbolicLink(), true);
  } finally {
    rmSync(dir, { force: true });
  }
});

test("pruning removes an entry only after its own record time plus the schedule limit plus grace", () => {
  const old = "md-" + "2".repeat(16);
  const recent = "md-" + "3".repeat(16);
  const real = Date.now();
  const longAgo = real - SCHEDULE_MAX_AHEAD_MS - GRACE_MS - 60 * MIN;
  armTap(old, { tapId: TAP, action: "schedule", when: longAgo, now: longAgo });
  utimesSync(join(tapLedgerDir(), `${old}.${TAP}`), longAgo / 1000, longAgo / 1000);
  armTap(recent, { tapId: TAP, action: "schedule", when: 1, now: real });
  const removed = pruneTapLedger({ now: real, graceMs: GRACE_MS, maxAheadMs: SCHEDULE_MAX_AHEAD_MS });
  assert.equal(removed, 1);
  assert.equal(isTapLive(old), false);
  assert.equal(isTapLive(recent), true, "a recent entry stays, whatever time it is for");
  revokeTap(recent);
});
