/**
 * invite-issued-only — an `invite_accepted` must answer an invite this person's
 * Crows issued, and a sender seen signing is never downgraded to the unsigned
 * form.
 *
 * Covered:
 *  - mintInviteId/verifyInviteId: round trip, a sibling with the same seed,
 *    a different seed, every tampered field, the expiry grace, and junk shapes.
 *  - generateInviteCode and the short-code path both carry an `i1.` invite id,
 *    and the short code keeps its single-use ledger row.
 *  - handleInviteAccepted accepts an acceptance carrying an id we issued and
 *    refuses (silently, one server-side line, no contact row, no ack) an
 *    unknown, forged or expired one, and a missing one once the transition
 *    window has closed.
 *  - A sibling instance (same seed, empty ledger) accepts the acceptance for an
 *    invite the other instance issued.
 *  - The signed-seen pin: unsigned acceptance / unsigned invite from a sender
 *    already seen signing are refused; an unreadable pin file blocks nothing.
 *  - Cross-version: an OLD inviter (tests/fixtures/old-tree.mjs) promotes a NEW
 *    signed acceptance, and a NEW inviter accepts an OLD acceptor's acceptance
 *    built exactly as main's acceptInviteCore builds it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createClient } from "@libsql/client";

import {
  deriveInstanceIdentity,
  generateInviteCode,
  parseInviteCode,
  mintInviteId,
  verifyInviteId,
  inviteIdKey,
  INVITE_ACCEPT_GRACE_MS,
  INVITE_SIGNATURE_INVALID,
  inviteAcceptedCanonical,
  sign,
} from "../servers/sharing/identity.js";
import {
  LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER,
  legacyInviteAcceptanceAllowed,
} from "../servers/sharing/invite-legacy.js";
import { handleInviteAccepted } from "../servers/sharing/boot.js";
import { registerContactsTools } from "../servers/sharing/tools/contacts.js";
import { signedSeenPath } from "../servers/sharing/signed-seen.js";
import { consumeShortInvite } from "../servers/sharing/shortcode-ledger.js";
import {
  deriveShortCodeKeys,
  normalizeShortCode,
  parseRendezvousEvent,
} from "../servers/sharing/short-code.js";
import { oldTree } from "./fixtures/old-tree.mjs";

const REPO = join(import.meta.dirname, "..");
// The pre-invite-id main an older Crow ships, pinned by its full id; the same
// tree tests/invite-key-signatures.test.js names by its pre-rewrite id.
const OLD_INVITER_SHA = "eab58e22793fae92c0e0cf6ab5e7d8c894b6d970";
const DAY_MS = 24 * 60 * 60 * 1000;
const SECP = "02" + "c".repeat(64);

// These tests exercise behaviour before the legacy-acceptance cutoff, so they
// pin the acceptance clock one minute before it instead of the real clock.
const BEFORE_CUTOFF = { now: Date.parse(LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER) - 60_000 };

const REFUSAL_PREFIX = "[sharing] invite_accepted refused: ";
const refusalLines = (lines) => lines.filter((l) => l.startsWith(REFUSAL_PREFIX));

// ---------------------------------------------------------------- harness

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "invite-issued-"));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: REPO,
  });
  const db = createClient({ url: "file:" + join(dir, "crow.db") });
  return { db, cleanup() { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

/** Point this test's host-side pins at a scratch CROW_HOME, restored afterwards. */
function scratchHome(t) {
  const dir = mkdtempSync(join(tmpdir(), "invite-issued-home-"));
  const prev = process.env.CROW_HOME;
  process.env.CROW_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function captureWarnings() {
  const lines = [];
  const previous = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(" ")); };
  return { lines, restore: () => { console.warn = previous; } };
}

const stubPeerManager = { joinContact: async () => {} };
const stubSyncManager = { initContact: async () => {} };

function stubManagers(acks, ownIdentity) {
  return {
    identity: ownIdentity,
    syncManager: stubSyncManager,
    peerManager: stubPeerManager,
    nostrManager: {
      relays: new Map([["stub://r1", {}]]),
      async subscribeToContact() {},
      async sendControl(_contact, content) {
        acks.push(JSON.parse(content));
        return { eventId: "ack-evt", relays: [] };
      },
    },
  };
}

function captureTools(registerFn, ctx) {
  const tools = {};
  const server = { tool: (name, _d, _s, handler) => { tools[name] = handler; } };
  registerFn(server, ctx);
  return tools;
}

function makeNostrStub(overrides = {}) {
  return {
    relays: new Map([["stub://r1", {}]]),
    async connectRelays() { return ["stub://r1"]; },
    async subscribeToContact() {},
    sendInviteAccepted: overrides.sendInviteAccepted || (async () => ({ eventId: "e", relays: ["stub://r1"] })),
    sendMessage: overrides.sendMessage || (async () => ({ eventId: "e", relays: ["stub://r1"] })),
    publishRendezvousEvent: overrides.publishRendezvousEvent || (async () => ["stub://r1"]),
    fetchRendezvousByAuthor: overrides.fetchRendezvousByAuthor || (async () => ({ events: [] })),
  };
}

const contactRow = async (db, crowId) =>
  (await db.execute({ sql: "SELECT * FROM contacts WHERE crow_id = ?", args: [crowId] })).rows[0] || null;
const contactCount = async (db) =>
  Number((await db.execute({ sql: "SELECT COUNT(*) AS c FROM contacts", args: [] })).rows[0].c);

/** A signed acceptance, built the way acceptInviteCore builds one. */
function signedAcceptance(acceptor, to, inviteId, secp256k1Pub = SECP) {
  const fields = {
    crowId: acceptor.crowId,
    ed25519Pub: acceptor.ed25519Pubkey,
    secp256k1Pub: secp256k1Pub,
    inviteId: inviteId ?? null,
    to,
  };
  return {
    type: "invite_accepted",
    crowId: fields.crowId,
    ed25519Pub: fields.ed25519Pub,
    secp256k1Pub: fields.secp256k1Pub,
    ...(inviteId ? { inviteId } : {}),
    sigv: 1,
    sig: sign(inviteAcceptedCanonical(fields), acceptor.ed25519Priv),
  };
}

/** An unsigned (older Crow) acceptance. */
function unsignedAcceptance(acceptor, inviteId) {
  return {
    type: "invite_accepted",
    crowId: acceptor.crowId,
    ed25519Pub: acceptor.ed25519Pubkey,
    secp256k1Pub: acceptor.secp256k1Pubkey,
    ...(inviteId ? { inviteId } : {}),
  };
}

/** An unsigned invite built the way a pre-signature Crow builds one (no `sv`, HMAC part 3). */
function legacyInviteCode(identity, { inviteId, expiresInMs = DAY_MS } = {}) {
  const payloadObj = {
    ed25519Pub: identity.ed25519Pubkey,
    secp256k1Pub: identity.secp256k1Pubkey,
    crowId: identity.crowId,
    expires: Date.now() + expiresInMs,
  };
  if (inviteId) payloadObj.inviteId = inviteId;
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const mac = createHmac("sha256", identity.ed25519Priv).update(payload).digest("base64url");
  return `${identity.crowId}.${payload}.${mac}`;
}

/** Flip one byte of a base64url part and re-encode (the MAC then cannot match). */
function flipByte(text, index) {
  const buf = Buffer.from(text, "base64url");
  buf[index] ^= 1;
  return buf.toString("base64url");
}

// ---------------------------------------------------------------- 1. invite ids

test("mintInviteId round-trips, verifies on a sibling with the same seed, and refuses anything else", () => {
  const seed = randomBytes(32);
  const one = deriveInstanceIdentity(seed);
  const sibling = deriveInstanceIdentity(seed); // another Crow of the same person
  const other = deriveInstanceIdentity(randomBytes(32));

  const expires = Date.now() + DAY_MS;
  const inviteId = mintInviteId(one, expires);

  assert.match(inviteId, /^i1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(verifyInviteId(one, inviteId), "ok");
  assert.equal(verifyInviteId(sibling, inviteId), "ok", "derived from the seed, so any sibling verifies it");
  assert.equal(verifyInviteId(other, inviteId), "unknown", "a different seed cannot verify it");
  assert.equal(verifyInviteId({}, inviteId), "unknown", "no seed, no verification");

  // The key is derived on demand: it is not part of the identity object.
  assert.equal(Object.prototype.hasOwnProperty.call(one, "inviteIdKey"), false);
  assert.equal(one.inviteIdKey, undefined);
  assert.equal(inviteIdKey(one).length, 32);
  assert.deepEqual(inviteIdKey(sibling), inviteIdKey(one), "same seed, same key");

  const [tag, payload, mac] = inviteId.split(".");
  assert.equal(tag, "i1");
  assert.equal(verifyInviteId(one, `i1.${flipByte(payload, 0)}.${mac}`), "unknown", "nonce tampered");
  assert.equal(verifyInviteId(one, `i1.${flipByte(payload, 16)}.${mac}`), "unknown", "expiry tampered");
  assert.equal(verifyInviteId(one, `i1.${payload}.${flipByte(mac, 0)}`), "unknown", "mac tampered");

  // The acceptance grace runs 72h past the invite's own expiry.
  assert.equal(verifyInviteId(one, inviteId, expires + INVITE_ACCEPT_GRACE_MS), "ok");
  assert.equal(verifyInviteId(one, inviteId, expires + INVITE_ACCEPT_GRACE_MS + 1), "expired");

  const junk = [
    "", "i1", "i1.", "i1..", "i1.a.b", "__proto__", "constructor", "prototype",
    randomUUID(), `${inviteId}.`, `${inviteId}0`,
    "i1.!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!.!!!!!!!!!!!!!!!!!!!!!!",
    `i1.${payload}`,
  ];
  for (const value of junk) {
    assert.equal(verifyInviteId(one, value), "unknown", `refused: ${JSON.stringify(value)}`);
  }
});

// ---------------------------------------------------------------- 2. every invite we mint

test("generateInviteCode and the short-code path both mint i1. ids, and the short code still records and consumes its ledger row", async () => {
  const { db, cleanup } = freshDb();
  try {
    const inviter = deriveInstanceIdentity(randomBytes(32));

    const plain = parseInviteCode(generateInviteCode(inviter));
    assert.match(plain.inviteId, /^i1\./, "a long invite names itself");
    assert.equal(verifyInviteId(inviter, plain.inviteId), "ok");
    assert.equal(parseInviteCode(generateInviteCode(inviter)).inviteId.startsWith("i1."), true);

    const published = [];
    const tools = captureTools(registerContactsTools, {
      db,
      identity: inviter,
      peerManager: stubPeerManager,
      syncManager: stubSyncManager,
      nostrManager: makeNostrStub({
        publishRendezvousEvent: async (event) => { published.push(event); return ["stub://r1"]; },
      }),
    });

    const res = await tools.crow_generate_short_invite({});
    assert.ok(!res.isError, `generate should succeed: ${res.content?.[0]?.text}`);
    const shown = res.content.map((c) => c.text).join("\n");
    const m = shown.match(/[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/);
    assert.ok(m, "a formatted short code is shown");
    assert.equal(published.length, 1, "one rendezvous event published");

    const keys = await deriveShortCodeKeys(normalizeShortCode(m[0]));
    const envelope = parseRendezvousEvent(published[0], keys);
    const inner = parseInviteCode(envelope.inviteCode);
    assert.match(inner.inviteId, /^i1\./, "the short code's inner invite names itself");
    assert.equal(verifyInviteId(inviter, inner.inviteId), "ok");

    // Single use is unchanged: the ledger row is there and is consumed once.
    assert.equal(await consumeShortInvite(db, inner.inviteId), "consumed");
    assert.equal(await consumeShortInvite(db, inner.inviteId), "replayed");
  } finally { cleanup(); }
});

// ---------------------------------------------------------------- 3. the acceptance check

test("handleInviteAccepted accepts an acceptance carrying an invite id we issued (signed and unsigned)", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const own = deriveInstanceIdentity(randomBytes(32));
    const inviteId = mintInviteId(own, Date.now() + DAY_MS);
    const one = deriveInstanceIdentity(randomBytes(32));
    const two = deriveInstanceIdentity(randomBytes(32));
    const acks = [];

    await handleInviteAccepted(
      db, stubManagers(acks, own),
      signedAcceptance(one, own.crowId, inviteId, one.secp256k1Pubkey), one.secp256k1Pubkey,
      { id: "issued-signed" },
    );
    await handleInviteAccepted(
      db, stubManagers(acks, own),
      unsignedAcceptance(two, inviteId), two.secp256k1Pubkey,
      { id: "issued-unsigned" },
    );

    for (const who of [one, two]) {
      const row = await contactRow(db, who.crowId);
      assert.ok(row, `${who.crowId} promoted`);
      assert.equal(row.request_status, null, "a full contact");
    }
    assert.equal(acks.length, 2, "each handled acceptance is acked");
  } finally { cleanup(); }
});

test("handleInviteAccepted refuses an unknown, forged or expired invite id — silent, no contact row, no ack, one line", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const own = deriveInstanceIdentity(randomBytes(32));
    const otherInstall = deriveInstanceIdentity(randomBytes(32));
    const now = Date.now();
    const expiredId = mintInviteId(own, now - INVITE_ACCEPT_GRACE_MS - 60_000);
    const foreignId = mintInviteId(otherInstall, now + DAY_MS);
    const ours = mintInviteId(own, now + DAY_MS);
    const [tag, payload, mac] = ours.split(".");
    const forgedMac = `i1.${payload}.${flipByte(mac, 0)}`;
    const forgedExpiry = `i1.${flipByte(payload, 16)}.${mac}`;
    assert.equal(tag, "i1");

    const cases = [
      ["unknown-invite", foreignId],
      ["unknown-invite", forgedMac],
      ["unknown-invite", forgedExpiry],
      ["unknown-invite", "i1.not-a-real-id.0000000000000000000000"],
      ["invite-expired", expiredId],
    ];

    let n = 0;
    for (const [reason, inviteId] of cases) {
      const acceptor = deriveInstanceIdentity(randomBytes(32));
      const acks = [];
      const cap = captureWarnings();
      try {
        await handleInviteAccepted(
          db, stubManagers(acks, own),
          unsignedAcceptance(acceptor, inviteId), acceptor.secp256k1Pubkey,
          { id: `refused-${n++}` },
        );
      } finally { cap.restore(); }

      assert.equal(await contactCount(db), 0, `${reason}: no contact row`);
      assert.equal(acks.length, 0, `${reason}: no ack`);
      assert.deepEqual(refusalLines(cap.lines), [`${REFUSAL_PREFIX}${reason}`], `${reason}: exactly one line`);
      const line = refusalLines(cap.lines)[0];
      assert.ok(!line.includes(acceptor.crowId), "the line names no sender");
      assert.ok(!line.includes(acceptor.ed25519Pubkey), "the line names no key");
      assert.ok(!line.includes(acceptor.secp256k1Pubkey), "the line names no key");
      assert.ok(!line.includes(inviteId), "the line names no id");
    }
  } finally { cleanup(); }
});

test("an acceptance with no invite id is handled before the cutoff and refused after it", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const cutoff = Date.parse(LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER);
    assert.ok(Number.isFinite(cutoff), "the transition cutoff parses");
    assert.equal(legacyInviteAcceptanceAllowed(cutoff, LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER), true);
    assert.equal(legacyInviteAcceptanceAllowed(cutoff + 1, LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER), false);

    const own = deriveInstanceIdentity(randomBytes(32));
    const early = deriveInstanceIdentity(randomBytes(32));
    const late = deriveInstanceIdentity(randomBytes(32));
    const acks = [];

    await handleInviteAccepted(
      db, stubManagers(acks, own), unsignedAcceptance(early), early.secp256k1Pubkey,
      { id: "no-id-before" }, { now: cutoff - 1000 },
    );
    assert.ok(await contactRow(db, early.crowId), "accepted while the window is open");
    assert.equal(acks.length, 1);

    const cap = captureWarnings();
    try {
      await handleInviteAccepted(
        db, stubManagers(acks, own), unsignedAcceptance(late), late.secp256k1Pubkey,
        { id: "no-id-after" }, { now: cutoff + 1000 },
      );
    } finally { cap.restore(); }

    assert.equal(await contactRow(db, late.crowId), null, "refused after the cutoff");
    assert.equal(acks.length, 1, "no ack for the refused acceptance");
    assert.deepEqual(refusalLines(cap.lines), [`${REFUSAL_PREFIX}no-invite`]);
  } finally { cleanup(); }
});

// ---------------------------------------------------------------- 4. a sibling instance

test("a sibling instance (same seed, empty ledger) accepts the acceptance for an invite the other issued", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const seed = randomBytes(32);
    const inviter = deriveInstanceIdentity(seed); // the Crow that issued the invite
    const sibling = deriveInstanceIdentity(seed); // another Crow of the same person, empty ledger
    const acceptor = deriveInstanceIdentity(randomBytes(32));

    const inviteId = mintInviteId(inviter, Date.now() + DAY_MS);
    assert.equal(verifyInviteId(sibling, inviteId), "ok");
    const ledger = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM dashboard_settings WHERE key = 'sharing:shortcode_invites'", args: [],
    });
    assert.equal(Number(ledger.rows[0].n), 0, "this instance never recorded the invite");

    const acks = [];
    await handleInviteAccepted(
      db, stubManagers(acks, sibling),
      signedAcceptance(acceptor, sibling.crowId, inviteId, acceptor.secp256k1Pubkey),
      acceptor.secp256k1Pubkey, { id: "sibling-accept" },
    );

    const row = await contactRow(db, acceptor.crowId);
    assert.ok(row, "the sibling promotes the contact");
    assert.equal(row.request_status, null);
    assert.equal(acks.length, 1, "the sibling acks");
  } finally { cleanup(); }
});

// ---------------------------------------------------------------- 5. the signed-seen pin

test("signed-seen pin: an unsigned acceptance from a sender we saw signing is refused", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const own = deriveInstanceIdentity(randomBytes(32));
    const opener = deriveInstanceIdentity(randomBytes(32));
    const inviteId = mintInviteId(own, Date.now() + DAY_MS);
    const acks = [];

    await handleInviteAccepted(
      db, stubManagers(acks, own),
      signedAcceptance(opener, own.crowId, inviteId, opener.secp256k1Pubkey), opener.secp256k1Pubkey,
      { id: "pin-signed" },
    );
    assert.ok(await contactRow(db, opener.crowId), "the signed acceptance is handled as usual");
    assert.equal(acks.length, 1);
    assert.ok(existsSync(signedSeenPath()), "the pin was recorded host-side");

    const cap = captureWarnings();
    try {
      await handleInviteAccepted(
        db, stubManagers(acks, own), unsignedAcceptance(opener), opener.secp256k1Pubkey,
        { id: "pin-unsigned" },
      );
    } finally { cap.restore(); }

    assert.equal(acks.length, 1, "no ack for the downgraded acceptance");
    assert.deepEqual(refusalLines(cap.lines), [`${REFUSAL_PREFIX}downgrade`]);
  } finally { cleanup(); }
});

test("signed-seen pin: an unsigned invite from a sender whose signed invite we accepted is refused", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const me = deriveInstanceIdentity(randomBytes(32));
    const sender = deriveInstanceIdentity(randomBytes(32));
    const tools = captureTools(registerContactsTools, {
      db, identity: me, peerManager: stubPeerManager, syncManager: stubSyncManager, nostrManager: makeNostrStub(),
    });

    const accepted = await tools.crow_accept_invite({ invite_code: generateInviteCode(sender) });
    assert.ok(!accepted.isError, `the signed invite is accepted: ${accepted.content?.[0]?.text}`);
    assert.ok(await contactRow(db, sender.crowId), "contact added");
    assert.ok(existsSync(signedSeenPath()), "the sender is pinned");

    const refused = await tools.crow_accept_invite({ invite_code: legacyInviteCode(sender) });
    assert.equal(refused.isError, true, "the unsigned invite is refused");
    assert.match(refused.content[0].text, new RegExp(INVITE_SIGNATURE_INVALID));
  } finally { cleanup(); }
});

test("an unreadable pin file never blocks pairing, and a pin that cannot be written does not either", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const path = signedSeenPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ v: 1, seen: {} }), { mode: 0o666 });
    chmodSync(path, 0o666); // group/other readable: not a pin file we trust

    const own = deriveInstanceIdentity(randomBytes(32));
    const unsigned = deriveInstanceIdentity(randomBytes(32));
    const acks = [];

    const cap = captureWarnings();
    try {
      await handleInviteAccepted(
        db, stubManagers(acks, own), unsignedAcceptance(unsigned), unsigned.secp256k1Pubkey,
        { id: "unsafe-pin-read" }, BEFORE_CUTOFF,
      );
    } finally { cap.restore(); }

    assert.ok(await contactRow(db, unsigned.crowId), "pairing still happens");
    assert.equal(acks.length, 1, "still acked");
    assert.deepEqual(refusalLines(cap.lines), [], "not a refusal");
    assert.equal(cap.lines.filter((l) => l.includes("signed-seen pin")).length, 1, "one line about the pin");
    assert.ok(!cap.lines.join("\n").includes(unsigned.crowId), "the line names no sender");

    // A signed acceptance: the pin cannot be written, the pairing still lands.
    const signer = deriveInstanceIdentity(randomBytes(32));
    const inviteId = mintInviteId(own, Date.now() + DAY_MS);
    const cap2 = captureWarnings();
    try {
      await handleInviteAccepted(
        db, stubManagers(acks, own),
        signedAcceptance(signer, own.crowId, inviteId, signer.secp256k1Pubkey), signer.secp256k1Pubkey,
        { id: "unsafe-pin-write" },
      );
    } finally { cap2.restore(); }

    assert.ok(await contactRow(db, signer.crowId), "pairing still happens");
    assert.equal(acks.length, 2, "still acked");
    assert.deepEqual(refusalLines(cap2.lines), [], "not a refusal");
    assert.equal(cap2.lines.filter((l) => l.includes("signed-seen pin")).length, 1, "one line about the pin");
  } finally { cleanup(); }
});

// ---------------------------------------------------------------- 6/7. cross-version

let oldBoot = null;
let oldSkip = false;

/**
 * The skip reason for a checkout whose git directory this process cannot reach
 * at all, or false. The suite's sandbox has no access outside the worktree, so
 * an older tree can never be built there. Any other failure is a real one and
 * is thrown instead: on a real clone this test runs.
 */
function gitUnreachableSkip(err) {
  const text = `${err?.stderr ?? ""}${err?.message ?? ""}`;
  if (text.search(/not a git repository|dubious ownership/i) === -1) return false;
  return "sandbox: this checkout's git objects are not reachable here; the lead runs this test on a real clone";
}

before(async () => {
  let sha;
  try {
    sha = execFileSync("git", ["-C", REPO, "rev-parse", "--verify", `${OLD_INVITER_SHA}^{commit}`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const skip = gitUnreachableSkip(err);
    if (!skip) throw err;
    oldSkip = skip;
    return;
  }
  const tree = await oldTree(sha);
  oldBoot = await tree.importModule("servers/sharing/boot.js");
}, { timeout: 600_000 });

after(() => { /* oldTree registers its own process-exit cleanup */ });

test("cross-version: an OLD inviter promotes a NEW signed acceptance carrying an i1. invite id", { skip: oldSkip || false }, async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const own = deriveInstanceIdentity(randomBytes(32)); // the (older) inviter
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const inviteId = mintInviteId(own, Date.now() + DAY_MS);
    const acks = [];

    await oldBoot.handleInviteAccepted(
      db, stubManagers(acks, own),
      signedAcceptance(acceptor, own.crowId, inviteId, acceptor.secp256k1Pubkey),
      acceptor.secp256k1Pubkey, { id: "old-inviter-new-acceptor" },
    );

    const row = await contactRow(db, acceptor.crowId);
    assert.ok(row, "the older inviter promotes the contact as it always did");
    assert.equal(row.request_status, null);
    assert.equal(row.ed25519_pubkey, acceptor.ed25519Pubkey);
  } finally { cleanup(); }
});

test("cross-version: a NEW inviter accepts an OLD acceptor's acceptance echoing our i1. id", async (t) => {
  const { db, cleanup } = freshDb();
  scratchHome(t);
  try {
    const own = deriveInstanceIdentity(randomBytes(32));
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const inviteId = mintInviteId(own, Date.now() + DAY_MS);

    // Exactly what main's acceptInviteCore builds: no sigv, no sig.
    const payload = {
      type: "invite_accepted",
      crowId: acceptor.crowId,
      ed25519Pub: acceptor.ed25519Pubkey,
      secp256k1Pub: acceptor.secp256k1Pubkey,
      inviteId,
    };
    const acks = [];
    await handleInviteAccepted(db, stubManagers(acks, own), payload, acceptor.secp256k1Pubkey, { id: "old-acceptor-new-inviter" });

    const row = await contactRow(db, acceptor.crowId);
    assert.ok(row, "the new inviter promotes the contact");
    assert.equal(row.request_status, null);
    assert.equal(acks.length, 1, "and acks it");
  } finally { cleanup(); }
});

// ---------------------------------------------------------------- 8. a real second instance

test("a real second instance (same seed, its own home and db) handles the acceptance; the first instance's db and home stay untouched", async (t) => {
  const first = freshDb();    // instance A: issues the invite
  const second = freshDb();   // instance B: the same person's other Crow, fresh and empty
  const foreign = freshDb();  // instance C: a different seed
  const newHome = (label) => mkdtempSync(join(tmpdir(), `invite-issued-${label}-`));
  const homeA = newHome("a");
  const homeB = newHome("b");
  const homeC = newHome("c");
  const previousHome = process.env.CROW_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = previousHome;
    for (const dir of [homeA, homeB, homeC]) rmSync(dir, { recursive: true, force: true });
  });
  try {
    const seed = randomBytes(32);
    const acceptor = deriveInstanceIdentity(randomBytes(32));

    // Instance A issues the invite out of its own home.
    process.env.CROW_HOME = homeA;
    const inviterA = deriveInstanceIdentity(seed);
    const inviteId = parseInviteCode(generateInviteCode(inviterA)).inviteId;
    assert.match(inviteId, /^i1\./);
    const homeABefore = readdirSync(homeA, { recursive: true }).sort();

    // Instance B: the SAME seed, its own scratch home, its own fresh db, no pin file.
    process.env.CROW_HOME = homeB;
    const inviterB = deriveInstanceIdentity(seed);
    assert.equal(inviterB.crowId, inviterA.crowId, "the same seed is the same Crow");
    assert.equal(existsSync(signedSeenPath()), false, "B starts with no pin file");
    assert.equal(
      Number((await second.db.execute({
        sql: "SELECT COUNT(*) AS n FROM dashboard_settings WHERE key = 'sharing:shortcode_invites'", args: [],
      })).rows[0].n),
      0,
      "B's short-code ledger is empty",
    );

    const acks = [];
    await handleInviteAccepted(
      second.db, stubManagers(acks, inviterB),
      signedAcceptance(acceptor, inviterB.crowId, inviteId, acceptor.secp256k1Pubkey),
      acceptor.secp256k1Pubkey, { id: "second-instance-accept" },
    );

    const promoted = await contactRow(second.db, acceptor.crowId);
    assert.ok(promoted, "B promotes the contact in B's own db");
    assert.equal(promoted.request_status, null, "a full contact in B");
    assert.equal(acks.length, 1, "B acks");
    assert.ok(existsSync(signedSeenPath()), "the pin lands in B's own home");

    // Nothing A owns moved: B's handling never reached A's db or A's home.
    assert.equal(await contactCount(first.db), 0, "A's db gained no contact");
    assert.equal(
      Number((await first.db.execute({ sql: "SELECT COUNT(*) AS n FROM processed_control_events", args: [] })).rows[0].n),
      0,
      "A's db recorded no handled event",
    );
    assert.equal(
      Number((await first.db.execute({
        sql: "SELECT COUNT(*) AS n FROM dashboard_settings WHERE key = 'sharing:shortcode_invites'", args: [],
      })).rows[0].n),
      0,
      "A's short-code ledger is unchanged",
    );
    assert.deepEqual(readdirSync(homeA, { recursive: true }).sort(), homeABefore, "A's home is untouched");

    // Instance C: a DIFFERENT seed cannot verify the id A issued.
    process.env.CROW_HOME = homeC;
    const stranger = deriveInstanceIdentity(randomBytes(32));
    const homeCBefore = readdirSync(homeC, { recursive: true }).sort();
    const strangerAcks = [];
    const cap = captureWarnings();
    try {
      await handleInviteAccepted(
        foreign.db, stubManagers(strangerAcks, stranger),
        signedAcceptance(acceptor, stranger.crowId, inviteId, acceptor.secp256k1Pubkey),
        acceptor.secp256k1Pubkey, { id: "third-instance-accept" },
      );
    } finally { cap.restore(); }

    assert.equal(await contactRow(foreign.db, acceptor.crowId), null, "C promotes nobody");
    assert.equal(strangerAcks.length, 0, "C acks nothing");
    assert.deepEqual(refusalLines(cap.lines), [`${REFUSAL_PREFIX}unknown-invite`], "C refuses it as an unknown invite");
    assert.deepEqual(readdirSync(homeC, { recursive: true }).sort(), homeCBefore, "C's home is untouched");
    assert.equal(await contactCount(first.db), 0, "A's db is still untouched");
  } finally {
    first.cleanup();
    second.cleanup();
    foreign.cleanup();
  }
});