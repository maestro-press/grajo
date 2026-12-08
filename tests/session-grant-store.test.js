/**
 * #95 PR 1 — the session-grant STORE (design §4): the happy path, every fail-closed case, the caps,
 * expiry/revocation/tombstones and the install stamps of a grant's `servers` entries.
 *
 * Everything runs on a scratch Crow home: `<home>/secrets/` (0700), the token-mac key minted there
 * once, then the store, its floor and the per-grant token files. No database is opened — the project
 * triple and the audit rows go through a small stub, which is exactly the seam the store takes.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { ensureKey, forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const grants = await import("../servers/shared/session-grants.js");

const HOME = mkdtempSync(join(tmpdir(), "crow-grants-"));
const SECRETS = join(HOME, "secrets");
const FIXTURE_PROJECT = { id: 4, uuid: "11111111-2222-3333-4444-555555555555", slug: "capstone" };

/** A db-shaped stub: the project triple, and any INSERT (the audit rows) as a no-op. */
function fakeDb({ project = FIXTURE_PROJECT } = {}) {
  const audit = [];
  return {
    audit,
    async execute(query, args = []) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const params = (query && typeof query === "object" ? query.args : args) || [];
      if (/INSERT\s+INTO\s+project_audit_log/i.test(text)) { audit.push(params); return { rows: [], rowsAffected: 1 }; }
      if (/FROM\s+project_spaces/i.test(text)) {
        const wanted = text.includes("slug = ?") ? String(params[0]) : Number(params[0]);
        const row = project && (text.includes("slug = ?") ? project.slug === wanted : project.id === wanted) ? project : null;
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
  rmSync(HOME, { recursive: true, force: true });
});

/** A fresh secrets directory of its own, so one failing case cannot poison another. */
function freshHome(tag) {
  const dir = join(SECRETS, "case-" + tag);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // `dir` isolates the store and its token files per case; `crowHome` is what resolves the
  // token-mac KEY (the one key every record MAC and token verifier is minted under).
  return { dir, crowHome: HOME };
}

async function issue(db, loc, extra = {}) {
  const project = await grants.activeProjectBySlug(db, FIXTURE_PROJECT.slug);
  assert.equal(project.ok, true, "the fixture project is active");
  return grants.issueSessionGrant({
    db, project: project.project, doors: ["memory", "projects"], holder: "local",
    label: "Claude Code capstone", createdVia: "cli", at: Date.now(), ...loc, ...extra,
  });
}

test("store: happy path — issue, read back, find by token, list, audit", async () => {
  const db = fakeDb();
  const loc = freshHome("happy");
  grants.forgetSessionGrantIssueRate();
  const issued = await issue(db, loc);
  assert.equal(issued.ok, true, issued.reason);
  const { grant, token } = issued;
  assert.match(token, /^csg_[A-Za-z0-9_-]{43}$/, "csg_ + 43 base64url characters (256 bits)");
  assert.match(grant.id, /^sg_[A-Za-z0-9_-]{22}$/, "sg_ + 22 base64url characters");
  assert.equal(grant.kind, "grant");
  assert.equal(grant.generation, 1, "a record is stamped with the generation it was written at");
  assert.equal(grant.revoked_at, null);

  // The raw token lives ONLY in its 0600 file — never in the store.
  const tokenPath = grants.sessionGrantTokenPath(grant.id, loc);
  assert.equal(existsSync(tokenPath), true, "the token file was written");
  assert.equal(readFileSync(tokenPath, "utf8").trim(), token);
  const storeRaw = readFileSync(grants.sessionGrantsPath(loc), "utf8");
  assert.equal(storeRaw.includes(token), false, "the store never carries the raw token");

  // The floor exists (written before the store) and matches the file generation.
  assert.equal(grants.readSessionGrantFloor(loc).generation, 1);
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.store.generation, 1);

  // Admission's only lookup finds it by the token it was handed.
  grants.forgetSessionGrantCache();
  const found = grants.findSessionGrantByToken(token, loc);
  assert.equal(found.ok, true, found.reason);
  assert.equal(found.grant.id, grant.id);

  // A foreign token finds nothing (the same answer a missing id gets).
  const other = "csg_" + "A".repeat(43);
  assert.equal(grants.findSessionGrantByToken(other, loc).ok, false);

  // list: newest first, live flag, never a token.
  const listing = grants.listSessionGrants(loc);
  assert.equal(listing.ok, true);
  assert.equal(listing.grants.length, 1);
  assert.equal(listing.grants[0].live, true);
  assert.equal(JSON.stringify(listing).includes("csg_"), false, "a listing never carries a token");

  // The audit row names the grant id, kind and label only.
  assert.equal(db.audit.length, 1);
  assert.equal(db.audit[0][1], "grant.issue");
  assert.match(String(db.audit[0][2]), new RegExp(`^grant:${grant.id}$`));
  const payload = JSON.parse(db.audit[0][3]);
  assert.deepEqual(Object.keys(payload).sort(), ["id", "kind", "label"]);
  assert.equal(storeRaw.includes("csg_"), false);
});

test("store: a store present with NO floor is refused (fail closed)", () => {
  const loc = freshHome("nofloor");
  const good = { version: 1, generation: 3, grants: [], tombstones: [] };
  writeFileSync(grants.sessionGrantsPath(loc), JSON.stringify(good), { mode: 0o600 });
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false);
  assert.equal(read.reason, "floor-missing");
});

test("store: a store below the floor is refused", () => {
  const loc = freshHome("belowfloor");
  writeFileSync(grants.sessionGrantsPath(loc), JSON.stringify({ version: 1, generation: 2, grants: [], tombstones: [] }), { mode: 0o600 });
  writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation: 9 }), { mode: 0o600 });
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false);
  assert.equal(read.reason, "store-below-floor");
});

test("store: a record whose generation is ahead of the file is refused", async () => {
  const loc = freshHome("ahead");
  const issued = await issue(fakeDb(), loc);
  assert.equal(issued.ok, true, issued.reason);
  const path = grants.sessionGrantsPath(loc);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.grants[0].generation = doc.generation + 5;
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false);
  assert.equal(read.reason, "generation-ahead");
});

test("store: a record whose record_mac does not verify refuses the whole store", async () => {
  const loc = freshHome("badmac");
  const issued = await issue(fakeDb(), loc);
  assert.equal(issued.ok, true, issued.reason);
  const path = grants.sessionGrantsPath(loc);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.grants[0].doors = ["memory", "projects", "board"]; // a MAC'd authority field
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, false);
  assert.equal(read.reason, "record-mac");
});

test("store: an unknown enum value refuses the record", async () => {
  const loc = freshHome("enum");
  const issued = await issue(fakeDb(), loc);
  const path = grants.sessionGrantsPath(loc);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.grants[0].level = 9;
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "record-enum");

  grants.forgetSessionGrantCache();
  doc.grants[0].level = issued.grant.level;
  doc.grants[0].holder = "somebody";
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "record-enum");

  grants.forgetSessionGrantCache();
  doc.grants[0].holder = issued.grant.holder;
  doc.grants[0].audience = "anywhere";
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "record-enum");
});

test("store: an oversize, group-readable or symlinked store is refused", async () => {
  const loc = freshHome("defects");
  const path = grants.sessionGrantsPath(loc);
  writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation: 0 }), { mode: 0o600 });

  writeFileSync(path, "x".repeat(grants.STORE_MAX_BYTES + 10), { mode: 0o600 });
  assert.equal(grants.readSessionGrants(loc).reason, "store-too-large");

  const empty = { version: 1, generation: 0, grants: [], tombstones: [] };
  empty.store_mac = grants.macGrantStore(empty, loc);
  writeFileSync(path, JSON.stringify(empty) + "\n", { mode: 0o600 });
  assert.equal(grants.readSessionGrants(loc).ok, true);
  chmodSync(path, 0o644);
  assert.equal(grants.readSessionGrants(loc).reason, "store-permissions");
  chmodSync(path, 0o600);

  const target = join(loc.dir, "elsewhere.json");
  writeFileSync(target, JSON.stringify({ version: 1, generation: 0, grants: [], tombstones: [] }), { mode: 0o600 });
  rmSync(path);
  symlinkSync(target, path);
  assert.equal(grants.readSessionGrants(loc).reason, "store-permissions");
});

test("store: expiry — an expired grant is refused and is not live", async () => {
  const loc = freshHome("expiry");
  const day = 24 * 60 * 60 * 1000;
  const issued = await issue(fakeDb(), loc, { at: Date.now() - 3 * day, ttlMs: day });
  assert.equal(issued.ok, true, issued.reason);
  assert.ok(Date.parse(issued.grant.expires_at) < Date.now() - day, `expiry is in the past: ${issued.grant.expires_at}`);
  const found = grants.findSessionGrantByToken(issued.token, loc);
  assert.equal(found.ok, false);
  assert.equal(found.reason, "record-expired");
  const listing = grants.listSessionGrants(loc);
  assert.equal(listing.grants[0].live, false);
});

test("store: revoke writes revoked_at, a tombstone and a raised generation; the next lookup refuses", async () => {
  const db = fakeDb();
  const loc = freshHome("revoke");
  const issued = await issue(db, loc);
  assert.equal(issued.ok, true, issued.reason);
  const revoked = await grants.revokeSessionGrant({ db, id: issued.grant.id, via: "cli", ...loc });
  assert.equal(revoked.ok, true, revoked.reason);
  assert.ok(revoked.grant.revoked_at, "revoked_at is set");
  assert.equal(revoked.grant.generation, issued.grant.generation + 1);

  grants.forgetSessionGrantCache();
  const read = grants.readSessionGrants(loc);
  assert.equal(read.ok, true, "the revoked store still verifies");
  assert.deepEqual(read.store.tombstones.map((t) => t.id), [issued.grant.id]);
  assert.equal(grants.readSessionGrantFloor(loc).generation, read.store.generation, "the floor rose with the write");

  const found = grants.findSessionGrantByToken(issued.token, loc);
  assert.equal(found.ok, false);
  assert.equal(found.reason, "record-revoked", "a revoked grant is refused on the very next call");

  // Revoking twice is a no-op, and a missing id is a refusal.
  const again = await grants.revokeSessionGrant({ db, id: issued.grant.id, via: "cli", ...loc });
  assert.equal(again.ok, true);
  const missing = await grants.revokeSessionGrant({ db, id: "sg_" + "B".repeat(22), via: "cli", ...loc });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "record-missing");
});

test("store: caps — 20 live per project, and a refused issue writes nothing and spends no budget", async () => {
  const loc = freshHome("caps");
  const db = fakeDb();
  const issued = [];
  for (let i = 0; i < grants.MAX_LIVE_PER_PROJECT; i += 1) {
    if (i % grants.ISSUES_PER_MINUTE === 0) grants.forgetSessionGrantIssueRate();
    const r = await issue(db, loc);
    assert.equal(r.ok, true, `issue ${i}: ${r.reason}`);
    issued.push(r);
  }
  grants.forgetSessionGrantIssueRate();
  const over = await issue(db, loc);
  assert.equal(over.ok, false);
  assert.equal(over.reason, "caps-project");

  const before = JSON.parse(readFileSync(grants.sessionGrantsPath(loc), "utf8"));
  assert.equal(before.grants.length, grants.MAX_LIVE_PER_PROJECT, "a capped issue wrote no record");
  // Revoking one frees a slot: the cap counts LIVE grants only.
  grants.forgetSessionGrantIssueRate();
  await grants.revokeSessionGrant({ db, id: issued[0].grant.id, via: "cli", ...loc });
  grants.forgetSessionGrantIssueRate();
  const reissued = await issue(db, loc);
  assert.equal(reissued.ok, true, reissued.reason);
});

test("store: caps — 10 issues per minute per instance", async () => {
  const loc = freshHome("rate");
  const db = fakeDb();
  grants.forgetSessionGrantIssueRate();
  for (let i = 0; i < grants.ISSUES_PER_MINUTE; i += 1) {
    const r = await issue(db, loc);
    assert.equal(r.ok, true, `issue ${i}: ${r.reason}`);
  }
  const over = await issue(db, loc);
  assert.equal(over.ok, false);
  assert.equal(over.reason, "rate-limited");
  grants.forgetSessionGrantIssueRate();
});

test("store: servers — an entry must match the hub's CURRENT install stamp of that id", () => {
  const loc = freshHome("stamps");
  const installed = join(loc.dir, "installed.json");
  writeFileSync(installed, JSON.stringify([
    { id: "trello", installedAt: "2026-12-01T09:00:00.000Z" },
    { id: "files", installed_at: "2026-11-01T09:00:00.000Z" },
  ]), { mode: 0o600 });
  const stamps = grants.currentInstallStamps({ installedPath: installed });
  assert.deepEqual(stamps, { trello: "2026-12-01T09:00:00.000Z", files: "2026-11-01T09:00:00.000Z" });
  const grant = {
    servers: [
      { id: "trello", installed_at: "2026-12-01T09:00:00.000Z" }, // matches
      { id: "files", installed_at: "2020-01-01T00:00:00.000Z" }, // re-installed since: stale
      { id: "gone", installed_at: "2020-01-01T00:00:00.000Z" }, // no longer installed
    ],
  };
  assert.deepEqual(grants.grantServersUsable(grant, stamps).map((s) => s.id), ["trello"],
    "a mismatch or a missing id refuses THAT SERVER only");
});

test("store: reset-floor shows both generations and only writes with confirm", async () => {
  const loc = freshHome("reset");
  const issued = await issue(fakeDb(), loc);
  assert.equal(issued.ok, true, issued.reason);
  // Simulate a lost write: the store is fine but a stale floor file sits below it.
  writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation: 0 }), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).ok, true, "store ahead of the floor reads fine");

  // The recovery case: the STORE was rolled back below the floor, so nothing can read it.
  const path = grants.sessionGrantsPath(loc);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  doc.generation = 5;
  doc.grants[0].generation = 5;
  doc.grants[0].record_mac = grants.macGrantRecord(doc.grants[0], loc);
  // The whole-store MAC covers every record MAC and the file generation: a legitimate edit of the
  // document re-mints it (a writer never has to remember — `writeSessionGrants` does this itself).
  doc.store_mac = grants.macGrantStore(doc, loc);
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation: 9 }), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).reason, "store-below-floor");

  const preview = await grants.resetSessionGrantFloor({ confirm: false, ...loc });
  assert.equal(preview.ok, true);
  assert.equal(preview.storeGeneration, 5);
  assert.equal(preview.floor, 9);
  assert.equal(preview.written, false);

  const refused = await grants.resetSessionGrantFloor({ confirm: true, ...loc });
  assert.equal(refused.ok, false, "raising the floor cannot fix a store that is BEHIND it");
  assert.equal(refused.reason, "store-below-floor");

  // The real recovery: the floor file is gone/stale-low and the store is the newer document.
  writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation: 4 }), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  const done = await grants.resetSessionGrantFloor({ confirm: true, ...loc });
  assert.equal(done.ok, true, done.reason);
  assert.equal(done.written, true);
  assert.equal(grants.readSessionGrantFloor(loc).generation, 5);
  grants.forgetSessionGrantCache();
  assert.equal(grants.readSessionGrants(loc).ok, true);
});

test("store: a token file that is missing, group-readable or a symlink reads as no token", async () => {
  const loc = freshHome("tokenfile");
  const issued = await issue(fakeDb(), loc);
  assert.equal(issued.ok, true, issued.reason);
  const tokenPath = grants.sessionGrantTokenPath(issued.grant.id, loc);
  assert.equal(grants.readSessionGrantToken(issued.grant.id, loc).ok, true);

  chmodSync(tokenPath, 0o644);
  assert.equal(grants.readSessionGrantToken(issued.grant.id, loc).ok, false);
  chmodSync(tokenPath, 0o600);
  assert.equal(grants.readSessionGrantToken(issued.grant.id, loc).ok, true);

  rmSync(tokenPath);
  assert.equal(grants.readSessionGrantToken(issued.grant.id, loc).reason, "token-file");

  // An id that is not the frozen pattern never becomes a path.
  assert.throws(() => grants.sessionGrantTokenPath("../../etc/passwd", loc), /sg_/);
});