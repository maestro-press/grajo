/**
 * invite-key-signatures — the invite payload and the invite acceptance are both
 * ed25519-signed, so a recipient can verify every key in them.
 *
 * Covered:
 *  - generateInviteCode emits `sv: 1` and a 128-hex signature as part 3;
 *    parseInviteCode verifies it and reports `signed: true`.
 *  - A signed payload whose fields were altered, or whose part 3 was replaced
 *    by an unsigned-looking HMAC, is refused — never treated as legacy.
 *  - An unsigned (older Crow) invite still parses while the compatibility
 *    window is open (servers/sharing/invite-legacy.js) and is refused after.
 *  - An older Crow's parser (a frozen copy of main's, below) still reads a new
 *    signed invite.
 *  - acceptInviteCore adds `sigv`/`sig` over the canonical acceptance, and
 *    handleInviteAccepted verifies it before any upsert.
 *  - A short-code invite's inner code parses as signed, end to end.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  deriveInstanceIdentity,
  generateInviteCode,
  parseInviteCode,
  crowIdMatchesKey,
  inviteAcceptedCanonical,
  sign,
  verify,
} from "../servers/sharing/identity.js";
import {
  LEGACY_UNSIGNED_INVITES_REFUSED_AFTER,
  LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER,
  legacyUnsignedInviteAllowed,
} from "../servers/sharing/invite-legacy.js";
import { handleInviteAccepted } from "../servers/sharing/boot.js";
import { registerContactsTools } from "../servers/sharing/tools/contacts.js";
import { deriveShortCodeKeys, parseRendezvousEvent, normalizeShortCode } from "../servers/sharing/short-code.js";

// The one refusal this feature adds (identity.js INVITE_SIGNATURE_INVALID).
const SIGNATURE_REFUSED = { message: "Invite code signature is missing or invalid" };

const SECP = "02" + "c".repeat(64);
const OTHER_SECP = "02" + "e".repeat(64);

// These tests exercise behaviour before the legacy-acceptance cutoff, so they
// pin the acceptance clock one minute before it instead of the real clock.
const BEFORE_CUTOFF = { now: Date.parse(LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER) - 60_000 };

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "invite-sig-"));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe",
    cwd: join(import.meta.dirname, ".."),
  });
  const db = createClient({ url: "file:" + join(dir, "crow.db") });
  return { db, cleanup() { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

function splitCode(code) {
  const parts = String(code).split(".");
  assert.equal(parts.length, 3, "the three-part code shape is unchanged");
  return { crowId: parts[0], payload: parts[1], signature: parts[2] };
}
const payloadOf = (payload) => JSON.parse(Buffer.from(payload, "base64url").toString());
const encodePayload = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

// --- 4. A frozen copy of the parser an older Crow ships ---------------------

/**
 * Verbatim copy of `parseInviteCode` frozen from gitea/main @ 7e997710b,
 * servers/sharing/identity.js (the copy that shipped before signed invites; it
 * reads part 3 as text and never checks it).
 * Renamed so both parsers live side by side; the body is unchanged.
 */
function legacyParseInviteCode(code) {
  const parts = code.split(".");
  if (parts.length !== 3) throw new Error("Invalid invite code format");

  const [crowIdPart, payload] = parts;
  const data = JSON.parse(Buffer.from(payload, "base64url").toString());

  if (data.crowId !== `${crowIdPart}`) {
    throw new Error("Invite code Crow ID mismatch");
  }

  if (Date.now() > data.expires) {
    throw new Error("Invite code has expired");
  }

  // Verify HMAC using the sender's public key
  // (We can't verify HMAC without private key — the HMAC provides tamper protection
  // for the sender's own code. Recipients validate by checking the crowId matches the pubkey.)
  if (!crowIdMatchesKey(data.crowId, data.ed25519Pub)) {
    throw new Error("Invite code public key does not match Crow ID");
  }

  return {
    crowId: data.crowId,
    ed25519Pubkey: data.ed25519Pub,
    secp256k1Pubkey: data.secp256k1Pub,
    inviteId: data.inviteId,
  };
}

// An unsigned invite built the way the older Crow builds one: no `sv`, part 3
// an HMAC. `expiresInMs` is a parameter so a test can hand it a long window.
function legacyInviteCode(identity, { inviteId, expiresInMs = 24 * 60 * 60 * 1000 } = {}) {
  const payloadObj = {
    ed25519Pub: identity.ed25519Pubkey,
    secp256k1Pub: identity.secp256k1Pubkey,
    crowId: identity.crowId,
    expires: Date.now() + expiresInMs,
  };
  if (inviteId) payloadObj.inviteId = inviteId;
  const payload = encodePayload(payloadObj);
  const mac = createHmac("sha256", identity.ed25519Priv).update(payload).digest("base64url");
  return { code: `${identity.crowId}.${payload}.${mac}`, mac };
}

// --- 1. Round trip ---------------------------------------------------------

test("a new invite round-trips, is signature-checked, and keeps inviteId + a custom expiry", () => {
  const id = deriveInstanceIdentity(randomBytes(32));
  const code = generateInviteCode(id);
  const { crowId, payload, signature } = splitCode(code);
  assert.equal(crowId, id.crowId);

  const raw = payloadOf(payload);
  assert.equal(raw.sv, 1, "the payload names the signed shape");
  assert.equal(raw.ed25519Pub, id.ed25519Pubkey);
  assert.equal(raw.secp256k1Pub, id.secp256k1Pubkey);
  assert.match(signature, /^[0-9a-f]{128}$/, "part 3 is an ed25519 signature (hex)");
  assert.ok(verify(payload, signature, id.ed25519Pubkey), "the recipient can check the signature");

  const parsed = parseInviteCode(code);
  assert.equal(parsed.crowId, id.crowId);
  assert.equal(parsed.ed25519Pubkey, id.ed25519Pubkey);
  assert.equal(parsed.secp256k1Pubkey, id.secp256k1Pubkey);
  assert.match(parsed.inviteId, /^i1\./);
  assert.equal(parsed.signed, true);

  const withOpts = parseInviteCode(generateInviteCode(id, { inviteId: "sig-1", expiresInMs: 10 * 60 * 1000 }));
  assert.equal(withOpts.inviteId, "sig-1");
  assert.equal(withOpts.signed, true);
  assert.equal(withOpts.secp256k1Pubkey, id.secp256k1Pubkey);

  const brief = generateInviteCode(id, { expiresInMs: 1 });
  assert.throws(() => parseInviteCode(brief, { now: Date.now() + 1000 }), /expire/i, "the expiry still applies");
});

// --- 2. Tampering ----------------------------------------------------------

test("a signed invite with an altered payload is refused, never downgraded to the legacy path", () => {
  const id = deriveInstanceIdentity(randomBytes(32));
  const other = deriveInstanceIdentity(randomBytes(32));
  const { crowId, payload, signature } = splitCode(generateInviteCode(id, { inviteId: "tamper-1" }));

  const cases = [
    ["secp256k1Pub", (p) => { p.secp256k1Pub = other.secp256k1Pubkey; }],
    ["inviteId", (p) => { p.inviteId = "tamper-2"; }],
    ["expires", (p) => { p.expires = p.expires + 60_000; }],
  ];
  for (const [label, mutate] of cases) {
    const altered = payloadOf(payload);
    mutate(altered);
    assert.throws(
      () => parseInviteCode(`${crowId}.${encodePayload(altered)}.${signature}`),
      SIGNATURE_REFUSED,
      `altered ${label} is refused`,
    );
  }

  // Part 3 replaced by an unsigned-looking HMAC (43 base64url chars): a signed
  // payload must not take the legacy path just because the shape matches.
  const legacyShaped = createHmac("sha256", id.ed25519Priv).update(payload).digest("base64url");
  assert.equal(legacyShaped.length, 43);
  assert.throws(() => parseInviteCode(`${crowId}.${payload}.${legacyShaped}`), SIGNATURE_REFUSED);

  // A signature from a different key over the same payload is refused too.
  const foreignSig = sign(payload, other.ed25519Priv);
  assert.throws(() => parseInviteCode(`${crowId}.${payload}.${foreignSig}`), SIGNATURE_REFUSED);
});

// --- 3. The legacy window --------------------------------------------------

test("an unsigned invite parses while the window is open and is refused once it has closed", () => {
  const id = deriveInstanceIdentity(randomBytes(32));
  const { code } = legacyInviteCode(id, { inviteId: "legacy-1", expiresInMs: 365 * 24 * 60 * 60 * 1000 });
  assert.equal("sv" in payloadOf(splitCode(code).payload), false, "an unsigned payload carries no sv marker");

  // Ships open: no cutoff is set yet.
  assert.equal(LEGACY_UNSIGNED_INVITES_REFUSED_AFTER, null);
  const open = parseInviteCode(code);
  assert.equal(open.signed, false);
  assert.equal(open.crowId, id.crowId);
  assert.equal(open.ed25519Pubkey, id.ed25519Pubkey);
  assert.equal(open.secp256k1Pubkey, id.secp256k1Pubkey);
  assert.equal(open.inviteId, "legacy-1");

  const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  assert.equal(parseInviteCode(code, { refusedAfter: future }).signed, false, "a future cutoff keeps it open");
  assert.equal(parseInviteCode(code, { refusedAfter: null }).signed, false, "an explicit null keeps it open");

  const past = new Date(Date.now() - 1000).toISOString();
  assert.throws(
    () => parseInviteCode(code, { now: Date.parse(past) + 1, refusedAfter: past }),
    SIGNATURE_REFUSED,
    "past the cutoff an unsigned invite is refused",
  );

  // The window helper on its own.
  assert.equal(legacyUnsignedInviteAllowed(), true, "the default window is open");
  assert.equal(legacyUnsignedInviteAllowed(Date.now(), null), true);
  assert.equal(legacyUnsignedInviteAllowed(Date.parse(future), future), true);
  assert.equal(legacyUnsignedInviteAllowed(Date.parse(future) + 1, future), false);
  assert.equal(legacyUnsignedInviteAllowed(Date.now(), "not a date"), false, "an unusable cutoff fails closed");
});

// --- 4. Older Crow reads a new invite --------------------------------------

test("an older Crow's parser still reads a new signed invite (same crowId, keys and inviteId)", () => {
  const id = deriveInstanceIdentity(randomBytes(32));
  const code = generateInviteCode(id, { inviteId: "cross-version-1" });
  assert.deepEqual(legacyParseInviteCode(code), {
    crowId: id.crowId,
    ed25519Pubkey: id.ed25519Pubkey,
    secp256k1Pubkey: id.secp256k1Pubkey,
    inviteId: "cross-version-1",
  });
});

// --- 5. invite_accepted: outbound wire and inbound verification ------------

function captureTools(registerFn, ctx) {
  const tools = {};
  const server = { tool: (name, _d, _s, handler) => { tools[name] = handler; } };
  registerFn(server, ctx);
  return tools;
}

function makeNostrStub(sent, overrides = {}) {
  return {
    relays: new Map([["stub://r1", {}]]), // non-empty: acceptInviteCore skips connectRelays()
    async connectRelays() { return ["stub://r1"]; },
    async subscribeToContact() {},
    sendInviteAccepted: overrides.sendInviteAccepted || (async (contact, content) => {
      sent.push({ contact, content });
      return { eventId: "e", relays: ["stub://r1"] };
    }),
    sendMessage: overrides.sendMessage || (async () => ({ eventId: "e", relays: ["stub://r1"] })),
    publishRendezvousEvent: overrides.publishRendezvousEvent || (async () => ["stub://r1"]),
    fetchRendezvousByAuthor: overrides.fetchRendezvousByAuthor || (async () => ({ events: [] })),
  };
}

const stubManagers = (acks = [], identity = null) => ({
  syncManager: { initContact: async () => {} },
  peerManager: { joinContact: async () => {} },
  nostrManager: {
    subscribeToContact: async () => {},
    sendControl: async (_contact, content) => {
      acks.push(JSON.parse(content));
      return { eventId: "ack-evt", relays: [] };
    },
  },
  ...(identity ? { identity } : {}),
});

// A signed acceptance, built the way acceptInviteCore builds one.
function signedAcceptance(acceptor, to, { inviteId = null, secp256k1Pub = SECP } = {}) {
  const fields = {
    crowId: acceptor.crowId,
    ed25519Pub: acceptor.ed25519Pubkey,
    secp256k1Pub,
    inviteId,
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

async function acceptPlainInvite({ db, inviter, acceptor }) {
  const sent = [];
  const tools = captureTools(registerContactsTools, {
    db,
    identity: acceptor,
    peerManager: { joinContact: async () => {} },
    syncManager: { initContact: async () => {} },
    nostrManager: makeNostrStub(sent),
  });
  const res = await tools.crow_accept_invite({ invite_code: generateInviteCode(inviter) });
  assert.ok(!res.isError, `accept should succeed: ${res.content?.[0]?.text}`);
  assert.equal(sent.length, 1, "one invite_accepted sent to the inviter");
  return JSON.parse(sent[0].content);
}

test("invite_accepted carries every old field unchanged, plus sigv and sig", async () => {
  const { db, cleanup } = freshDb();
  try {
    const inviter = deriveInstanceIdentity(randomBytes(32));
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const payload = await acceptPlainInvite({ db, inviter, acceptor });

    assert.equal(payload.type, "invite_accepted");
    assert.equal(payload.crowId, acceptor.crowId);
    assert.equal(payload.ed25519Pub, acceptor.ed25519Pubkey);
    assert.equal(payload.secp256k1Pub, acceptor.secp256k1Pubkey);
    assert.deepEqual(
      Object.keys(payload).sort(),
      ["crowId", "ed25519Pub", "inviteId", "secp256k1Pub", "sig", "sigv", "type"],
      "only sigv, sig and the issued inviteId are new",
    );
    assert.equal(payload.sigv, 1);
    assert.ok(
      verify(inviteAcceptedCanonical({ ...payload, to: inviter.crowId }), payload.sig, acceptor.ed25519Pubkey),
      "the inviter can verify the acceptance, addressed to its own crowId",
    );
  } finally { cleanup(); }
});

test("handleInviteAccepted promotes an unsigned (older Crow) acceptance exactly as before", async () => {
  const { db, cleanup } = freshDb();
  try {
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const payload = {
      type: "invite_accepted",
      crowId: acceptor.crowId,
      ed25519Pub: acceptor.ed25519Pubkey,
      secp256k1Pub: SECP,
    };
    const acks = [];
    await handleInviteAccepted(db, stubManagers(acks), payload, SECP, { id: "legacy-accept" }, BEFORE_CUTOFF);

    const row = (await db.execute({ sql: "SELECT * FROM contacts WHERE crow_id = ?", args: [acceptor.crowId] })).rows[0];
    assert.ok(row, "contact created");
    assert.equal(row.request_status, null, "promoted to a full contact");
    assert.equal(acks.length, 1, "still acked");
  } finally { cleanup(); }
});

test("handleInviteAccepted promotes a valid signed acceptance (with and without an inviteId)", async () => {
  const { db, cleanup } = freshDb();
  try {
    const ownCrowId = deriveInstanceIdentity(randomBytes(32)).crowId; // this install
    const one = deriveInstanceIdentity(randomBytes(32));
    const two = deriveInstanceIdentity(randomBytes(32));
    const acks = [];

    await handleInviteAccepted(db, stubManagers(acks, { crowId: ownCrowId }), signedAcceptance(one, ownCrowId), SECP, { id: "signed-1" }, BEFORE_CUTOFF);
    await handleInviteAccepted(
      db,
      stubManagers(acks, { crowId: ownCrowId }),
      signedAcceptance(two, ownCrowId, { inviteId: "signed-invite-1", secp256k1Pub: OTHER_SECP }),
      OTHER_SECP,
      { id: "signed-2" },
      BEFORE_CUTOFF,
    );

    for (const who of [one, two]) {
      const row = (await db.execute({ sql: "SELECT * FROM contacts WHERE crow_id = ?", args: [who.crowId] })).rows[0];
      assert.ok(row, `${who.crowId} promoted`);
      assert.equal(row.request_status, null);
    }
    assert.equal(acks.length, 2, "each valid signed acceptance is acked");
  } finally { cleanup(); }
});

test("handleInviteAccepted refuses a signed acceptance it cannot verify — no contact row, no ack", async () => {
  const { db, cleanup } = freshDb();
  try {
    const ownCrowId = deriveInstanceIdentity(randomBytes(32)).crowId;
    const otherInstall = deriveInstanceIdentity(randomBytes(32)).crowId;
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const stranger = deriveInstanceIdentity(randomBytes(32));
    const valid = signedAcceptance(acceptor, ownCrowId);

    const cases = [
      ["ed25519Pub altered", { ...valid, ed25519Pub: stranger.ed25519Pubkey }, SECP],
      ["secp256k1Pub altered", { ...valid, secp256k1Pub: OTHER_SECP }, OTHER_SECP],
      ["inviteId altered", { ...valid, inviteId: "added-after-signing" }, SECP],
      ["signed for a different inviter", signedAcceptance(acceptor, otherInstall), SECP],
      ["signature replaced", { ...valid, sig: createHmac("sha256", acceptor.ed25519Priv).update("x").digest("base64url") }, SECP],
      ["signature missing", { ...valid, sig: undefined }, SECP],
    ];

    for (const [label, payload, senderPubkey] of cases) {
      const acks = [];
      await handleInviteAccepted(db, stubManagers(acks, { crowId: ownCrowId }), payload, senderPubkey, { id: "refused-" + label });
      const rows = (await db.execute({ sql: "SELECT COUNT(*) AS c FROM contacts", args: [] })).rows;
      assert.equal(Number(rows[0].c), 0, `${label}: no contact row`);
      assert.equal(acks.length, 0, `${label}: no ack`);
    }
  } finally { cleanup(); }
});

// --- 6. Short invites ------------------------------------------------------

test("a short invite's inner code parses as signed, and its acceptance verifies end to end", async () => {
  const generating = freshDb();
  const accepting = freshDb();
  try {
    const inviter = deriveInstanceIdentity(randomBytes(32));
    const published = [];
    const genTools = captureTools(registerContactsTools, {
      db: generating.db,
      identity: inviter,
      peerManager: { joinContact: async () => {} },
      syncManager: { initContact: async () => {} },
      nostrManager: makeNostrStub([], {
        publishRendezvousEvent: async (event) => { published.push(event); return ["stub://r1"]; },
      }),
    });
    const genRes = await genTools.crow_generate_short_invite({});
    assert.ok(!genRes.isError, `generate should succeed: ${genRes.content?.[0]?.text}`);
    const shown = genRes.content.map((c) => c.text).join("\n");
    const m = shown.match(/[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}/);
    assert.ok(m, "a formatted short code is shown");
    assert.equal(published.length, 1, "one rendezvous event published");

    const normalized = normalizeShortCode(m[0]);
    const envelope = parseRendezvousEvent(published[0], await deriveShortCodeKeys(normalized));
    const inner = parseInviteCode(envelope.inviteCode);
    assert.equal(inner.signed, true, "the inner invite code is signed");
    assert.equal(inner.crowId, inviter.crowId);
    assert.ok(inner.inviteId, "the inner invite code carries an inviteId");

    // End to end: a second install accepts the same code.
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const sent = [];
    const accTools = captureTools(registerContactsTools, {
      db: accepting.db,
      identity: acceptor,
      peerManager: { joinContact: async () => {} },
      syncManager: { initContact: async () => {} },
      nostrManager: makeNostrStub(sent, { fetchRendezvousByAuthor: async () => ({ events: [published[0]] }) }),
    });
    const accRes = await accTools.crow_accept_short_invite({ short_code: m[0] });
    assert.ok(!accRes.isError, `accept should succeed: ${accRes.content?.[0]?.text}`);
    assert.equal(sent.length, 1, "one invite_accepted sent back to the inviter");
    const acceptance = JSON.parse(sent[0].content);
    assert.equal(acceptance.inviteId, inner.inviteId, "the acceptance echoes the inviteId");
    assert.equal(acceptance.sigv, 1);
    assert.ok(
      verify(inviteAcceptedCanonical({ ...acceptance, to: inviter.crowId }), acceptance.sig, acceptor.ed25519Pubkey),
      "the acceptance is signed for the inviter",
    );

    // The inviter verifies that acceptance through the receive path.
    const acks = [];
    await handleInviteAccepted(
      accepting.db,
      stubManagers(acks, inviter),
      acceptance,
      acceptor.secp256k1Pubkey,
      { id: "short-accept-evt" },
    );
    const row = (await accepting.db.execute({ sql: "SELECT * FROM contacts WHERE crow_id = ?", args: [acceptor.crowId] })).rows[0];
    assert.ok(row, "the inviter promotes the acceptor");
    assert.equal(acks.length, 1, "the inviter acks");
  } finally {
    generating.cleanup();
    accepting.cleanup();
  }
});

// --- 7. Version markers are strict ----------------------------------------

// A payload built here (not by generateInviteCode) so a test can put any value
// in `sv`, signed with the sender's own key: a signature that verifies must not
// be enough when the version marker is not the one this parser knows.
function inviteWithVersionMarker(identity, patch) {
  const obj = {
    ed25519Pub: identity.ed25519Pubkey,
    secp256k1Pub: identity.secp256k1Pubkey,
    crowId: identity.crowId,
    expires: Date.now() + 24 * 60 * 60 * 1000,
    ...patch,
  };
  const payload = encodePayload(obj);
  return `${identity.crowId}.${payload}.${sign(payload, identity.ed25519Priv)}`;
}

test("an invite payload whose sv is present but not 1 is refused, even with a valid signature", () => {
  const id = deriveInstanceIdentity(randomBytes(32));
  const cases = [
    ["sv: 2 (a newer Crow's shape)", { sv: 2 }],
    ["sv: \"1\" (a string, not the number)", { sv: "1" }],
  ];
  for (const [label, patch] of cases) {
    const code = inviteWithVersionMarker(id, patch);
    const { payload, signature } = splitCode(code);
    assert.ok(verify(payload, signature, id.ed25519Pubkey), `${label}: the signature itself verifies`);
    assert.throws(() => parseInviteCode(code), SIGNATURE_REFUSED, `${label} is refused, never read as legacy`);
  }
});

test("handleInviteAccepted refuses an acceptance carrying a marker at any other version — no contact row, no ack", async () => {
  const { db, cleanup } = freshDb();
  try {
    const ownCrowId = deriveInstanceIdentity(randomBytes(32)).crowId;
    const acceptor = deriveInstanceIdentity(randomBytes(32));
    const valid = signedAcceptance(acceptor, ownCrowId);

    const noVersion = { ...valid };
    delete noVersion.sigv;
    const cases = [
      ["sig with no sigv", noVersion],
      ["sigv: 2 (a newer Crow's shape)", { ...valid, sigv: 2 }],
    ];

    for (const [label, payload] of cases) {
      const acks = [];
      await handleInviteAccepted(db, stubManagers(acks, { crowId: ownCrowId }), payload, SECP, { id: "version-" + label });
      const rows = (await db.execute({
        sql: "SELECT COUNT(*) AS c FROM contacts WHERE crow_id = ?",
        args: [acceptor.crowId],
      })).rows;
      assert.equal(Number(rows[0].c), 0, `${label}: no contact row`);
      assert.equal(acks.length, 0, `${label}: no ack`);
    }
  } finally { cleanup(); }
});