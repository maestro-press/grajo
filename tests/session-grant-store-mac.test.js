/**
 * #95 PR 1 (lane B MED 1 / LOW) — the store is MAC'd too, and the floor has an in-memory high-water
 * mark.
 *
 * The record MAC alone does not stop a STORE-level edit: `generation`, the tombstones and each
 * record's `token_mac` used to be outside every MAC. This file pins the fixes:
 *
 *   - `token_mac` is part of `canonicalGrantRecord`, so swapping two records' verifiers fails BOTH;
 *   - `store_mac` covers `{version, generation, [id, generation, record_mac]…, tombstones}`, so a
 *     removed tombstone (or a missing MAC) refuses the whole store;
 *   - this process remembers the highest generation it accepted/wrote/blessed, so restoring BOTH
 *     the store and the floor at an older generation is still refused;
 *   - expiry is CAPPED at the kind's maximum (local 90 d, keeper 24 h), and a malformed value is
 *     refused.
 *
 * Everything runs on a scratch Crow home; no database is opened (the same stub the store test uses).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { ensureKey, forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const grants = await import("../servers/shared/session-grants.js");

const HOME = mkdtempSync(join(tmpdir(), "crow-grants-mac-"));
const SECRETS = join(HOME, "secrets");
const PROJECT = { id: 21, uuid: "99999999-8888-7777-6666-555555555555", slug: "mac-store" };

function fakeDb() {
  return {
    async execute(query) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const params = (query && typeof query === "object" ? query.args : []) || [];
      if (/INSERT\s+INTO\s+project_audit_log/i.test(text)) return { rows: [], rowsAffected: 1 };
      if (/FROM\s+project_spaces/i.test(text)) {
        const row = PROJECT && Number(params[0]) === PROJECT.id ? PROJECT : null;
        return { rows: row ? [{ id: row.id, uuid: row.uuid, slug: row.slug }] : [] };
      }
      return { rows: [], rowsAffected: 1 };
    },
    close() {},
  };
}

before(() => {
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  ensureKey({ crowHome: HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
});

after(() => {
  forgetTokenMacKey();
  grants.forgetSessionGrantCache();
  grants.forgetSessionGrantHighWater();
  rmSync(HOME, { recursive: true, force: true });
});

let seq = 0;
function freshHome(tag) {
  seq += 1;
  const dir = join(SECRETS, `case-${seq}-${tag}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, crowHome: HOME };
}

async function issue(loc, extra = {}) {
  grants.forgetSessionGrantIssueRate();
  return grants.issueSessionGrant({
    db: fakeDb(),
    project: PROJECT,
    doors: ["memory", "projects"],
    holder: "local",
    label: `case ${seq}`,
    createdVia: "cli",
    at: Date.now(),
    ...loc,
    ...extra,
  });
}

const rawStore = (loc) => JSON.parse(readFileSync(grants.sessionGrantsPath(loc), "utf8"));
const writeStore = (loc, doc) => writeFileSync(grants.sessionGrantsPath(loc), JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
const writeFloor = (loc, generation) => writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation }), { mode: 0o600 });

test("MED 1: restoring an OLDER store revives no revoked grant — the whole store is MAC'd", async () => {
  const loc = freshHome("revive");
  const issued = await issue(loc);
  assert.equal(issued.ok, true, issued.reason);
  // What an attacker restores: the bytes on disk BEFORE the revocation, and its floor generation.
  const oldStore = readFileSync(grants.sessionGrantsPath(loc), "utf8");
  const oldFloor = readFileSync(grants.sessionGrantsFloorPath(loc), "utf8");

  const revoked = await grants.revokeSessionGrant({ db: fakeDb(), id: issued.grant.id, via: "cli", ...loc });
  assert.equal(revoked.ok, true, revoked.reason);
  grants.forgetSessionGrantCache();
  assert.equal(grants.findSessionGrantByToken(issued.token, loc).reason, "record-revoked");

  // Put the pre-revocation pair back: its records and store MAC are genuine, and its generation
  // equals its floor — only the in-memory high-water mark can tell this from an honest restart.
  writeFileSync(grants.sessionGrantsPath(loc), oldStore, { mode: 0o600 });
  writeFileSync(grants.sessionGrantsFloorPath(loc), oldFloor, { mode: 0o600 });
  grants.forgetSessionGrantCache();
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false, "a rolled-back store is refused");
  assert.equal(read.reason, "store-below-watermark");
  const found = grants.findSessionGrantByToken(issued.token, loc);
  assert.equal(found.ok, false, "and the revoked token is not revived");
});

test("MED 1: swapping two records' token_mac refuses BOTH records (token_mac is in record_mac)", async () => {
  const loc = freshHome("swap");
  const a = await issue(loc);
  const b = await issue(loc);
  assert.equal(a.ok, true, a.reason);
  assert.equal(b.ok, true, b.reason);

  const doc = rawStore(loc);
  const ia = doc.grants.findIndex((g) => g.id === a.grant.id);
  const ib = doc.grants.findIndex((g) => g.id === b.grant.id);
  [doc.grants[ia].token_mac, doc.grants[ib].token_mac] = [doc.grants[ib].token_mac, doc.grants[ia].token_mac];
  // The store MAC covers (id, generation, record_mac), which did NOT change: only per-record MACs
  // catch this, which is exactly what MED 1 added `token_mac` to.
  writeStore(loc, doc);
  grants.forgetSessionGrantCache();

  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false, "the store is refused");
  assert.equal(read.reason, "record-mac");
  assert.equal(grants.findSessionGrantByToken(a.token, loc).ok, false, "A's token is refused");
  assert.equal(grants.findSessionGrantByToken(b.token, loc).ok, false, "B's token is refused");
});

test("MED 1: a removed tombstone refuses the store (store_mac covers tombstones)", async () => {
  const loc = freshHome("tombstone");
  const issued = await issue(loc);
  const revoked = await grants.revokeSessionGrant({ db: fakeDb(), id: issued.grant.id, via: "cli", ...loc });
  assert.equal(revoked.ok, true, revoked.reason);

  const doc = rawStore(loc);
  assert.equal(doc.tombstones.length, 1, "the revocation wrote a tombstone");
  doc.tombstones = [];
  writeStore(loc, doc);
  grants.forgetSessionGrantCache();

  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false);
  assert.equal(read.reason, "store-mac", "removing a tombstone is a store-level edit");
  assert.equal(grants.findSessionGrantByToken(issued.token, loc).ok, false);
});

test("MED 1: a store with NO store_mac is refused", async () => {
  const loc = freshHome("nomac");
  const issued = await issue(loc);
  assert.equal(issued.ok, true, issued.reason);
  const doc = rawStore(loc);
  delete doc.store_mac;
  writeStore(loc, doc);
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "store-mac");
});

test("MED 1: floor AND store both rolled back, with a higher in-memory mark — refused (and the disk alone would pass)", async () => {
  const loc = freshHome("both");
  const issued = await issue(loc);
  const oldStore = readFileSync(grants.sessionGrantsPath(loc), "utf8");
  const oldFloor = readFileSync(grants.sessionGrantsFloorPath(loc), "utf8");

  const revoked = await grants.revokeSessionGrant({ db: fakeDb(), id: issued.grant.id, via: "cli", ...loc });
  assert.equal(revoked.ok, true, revoked.reason);
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).ok, true, "the current store reads, raising the mark");

  writeFileSync(grants.sessionGrantsPath(loc), oldStore, { mode: 0o600 });
  writeFileSync(grants.sessionGrantsFloorPath(loc), oldFloor, { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "store-below-watermark");

  // Prove the mark is the guard: with it forgotten (what a RESTART does) the same restored pair
  // reads as a valid, older store — which is why the floor is what a restart must rely on.
  grants.forgetSessionGrantHighWater();
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).ok, true, "the disk alone cannot tell; only the mark can");
});

test("LOW: expiry is capped at the kind's maximum, and an unparsable expiresAt is refused", async () => {
  const loc = freshHome("expiry-cap");
  const at = Date.parse("2026-06-01T00:00:00.000Z");
  const wantPastCap = new Date(at + 200 * 24 * 60 * 60 * 1000).toISOString();

  const local = await issue(loc, { at, holder: "local", expiresAt: wantPastCap });
  assert.equal(local.ok, true, local.reason);
  assert.equal(Date.parse(local.grant.expires_at), at + grants.LOCAL_MAX_TTL_MS, "local is capped at 90 days");

  const keeper = await issue(loc, { at, holder: "keeper", expiresAt: wantPastCap });
  assert.equal(keeper.ok, true, keeper.reason);
  assert.equal(Date.parse(keeper.grant.expires_at), at + grants.KEEPER_TTL_MS, "keeper is capped at 24 h");

  const bad = await issue(loc, { at, expiresAt: "not a date" });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "record-invalid");
});

test("LOW: the token lookup compares equal-length MAC values only (a same-length forgery misses)", async () => {
  const loc = freshHome("token-compare");
  const issued = await issue(loc);
  assert.equal(issued.ok, true, issued.reason);
  // Same shape and length as a real token, different bytes: never a match.
  const forged = "csg_" + "A".repeat(43);
  assert.equal(grants.findSessionGrantByToken(forged, loc).ok, false);
  assert.equal(grants.findSessionGrantByToken(issued.token.slice(0, -1), loc).ok, false, "a short token is refused before any compare");
});

// ── the boot seed (#95 PR 2) ────────────────────────────────────────────────
//
// The in-memory mark used to appear only after something read or wrote the store, so the FIRST
// `/session` request after a restart was the first read — and a store AND floor rolled back together
// while the gateway was down would be accepted. `seedSessionGrantHighWater` reads the store once, at
// boot, so the mark is already at the live generation before any request arrives.

test("the boot seed raises the mark from the store, so an in-process rollback is still refused", async () => {
  const loc = freshHome("seed");
  const issued = await issue(loc);
  assert.equal(issued.ok, true, issued.reason);
  const oldStore = readFileSync(grants.sessionGrantsPath(loc), "utf8");
  const oldFloor = readFileSync(grants.sessionGrantsFloorPath(loc), "utf8");
  const revoked = await grants.revokeSessionGrant({ db: fakeDb(), id: issued.grant.id, via: "cli", ...loc });
  assert.equal(revoked.ok, true, revoked.reason);
  const live = rawStore(loc).generation;

  // A fresh process: no cache, no mark. The boot seed reads once.
  grants.forgetSessionGrantCache();
  grants.forgetSessionGrantHighWater();
  const seeded = grants.seedSessionGrantHighWater(loc);
  assert.equal(seeded.ok, true, seeded.reason);
  assert.equal(seeded.generation, live, "the seed reports the store's generation");
  assert.equal(seeded.floor, live, "and the floor it read beside it");

  // Now a rollback of BOTH files is refused even though the disk looks like an honest old store.
  writeFileSync(grants.sessionGrantsPath(loc), oldStore, { mode: 0o600 });
  writeFileSync(grants.sessionGrantsFloorPath(loc), oldFloor, { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "store-below-watermark");
  grants.forgetSessionGrantHighWater();
});

test("the boot seed is fail-soft: an unreadable or corrupt store changes nothing and reports why", () => {
  const loc = freshHome("seed-fault");
  grants.forgetSessionGrantHighWater();
  // No store at all yet: the normal empty state, seeded at generation 0.
  const empty = grants.seedSessionGrantHighWater(loc);
  assert.equal(empty.ok, true);
  assert.equal(empty.generation, 0);
  // A store that cannot be parsed is a REFUSAL (the store's own rule), reported, never thrown.
  writeFileSync(grants.sessionGrantsPath(loc), "not json", { mode: 0o600 });
  writeFloor(loc, 3);
  grants.forgetSessionGrantCache();
  const bad = grants.seedSessionGrantHighWater(loc);
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "store-invalid");
  grants.forgetSessionGrantHighWater();
});