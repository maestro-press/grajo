/**
 * Box files, phase 2a: the pending-write store
 * (`servers/gateway/box-files/pending-store.js`).
 *
 * A Box write an AI turn asks for is staged, never performed. The staging record and the bytes to
 * send live OUTSIDE crow.db — `<CROW_HOME>/secrets/box-files-pending/<id>.json` + `<id>.bin` — because
 * crow.db is bot-writable and `seal` (an `h1.` MAC under `secrets/token-hmac.key`, family
 * `box:pending`) is the only thing that says which operation the owner will approve.
 *
 * The reader is phase 1's credential-file shape: a secrets directory this user owns at 0700, a
 * pending directory that is a real directory at 0700, and every file opened `O_NOFOLLOW` and judged
 * on its own descriptor. A refusal is never repaired.
 *
 * The seal covers EVERY field of the request. One field changed on disk is a refusal, and so is one
 * changed byte of the `.bin` (the `.bin` is re-hashed against the record's `sha256`).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-files-pending-"));
after(() => rmScratch(root));

const {
  BOX_PENDING_CLAIM_REFUSED_TEXT,
  BOX_PENDING_MAX_OPEN,
  BOX_PENDING_TTL_MS,
  boxPendingBytesPath,
  boxPendingClaimPath,
  boxPendingDirPath,
  boxPendingRecordPath,
  claimPendingRecord,
  discardPendingRecord,
  listPendingRecords,
  pendingClaimHeld,
  processStartTime,
  readPendingRecord,
  readPendingWrite,
  recoverPendingClaim,
  releasePendingClaim,
  settlePendingRecord,
  stagePendingWrite,
  sweepPendingRecords,
} = await import("../servers/gateway/box-files/pending-store.js");
const { ensureKey } = await import("../servers/shared/token-mac.js");
const { noteSeenVersion } = await import("../servers/gateway/box-files/seen.js");

const HEX32 = /^[0-9a-f]{32}$/;
const NOW = Date.parse("2099-06-01T12:00:00.000Z");
let n = 0;

/** A fresh Crow home: `secrets/` at 0700 and the key the seal is minted under (as boot makes it). */
function makeHome() {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  ensureKey({ allowCreate: true, crowHome: home, mirrorConverted: false, h1ValuesExist: false });
  return home;
}

const mode = (path) => Number(lstatSync(path).mode) & 0o777;
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const REQUESTED_BY = () => ({ kind: "owner", label: "Box tools" });

/** Stage one upload record. */
function stageUpload(home, { text = "hello box\n", name = "note.txt", parentId = "500", now = NOW, notify } = {}) {
  const bytes = Buffer.from(text);
  return stagePendingWrite({
    crowHome: home,
    op: "upload",
    target: { parent_id: parentId, name },
    bytes,
    requestedBy: REQUESTED_BY(),
    now,
    ...(notify ? { notify } : {}),
  });
}

/* ------------------------------------------------------------------ round-trip */

test("a staged upload round-trips: record, seal, bytes, and the modes 0700/0600", async () => {
  const home = makeHome();
  const bytes = Buffer.from("hello box\n");
  const staged = await stageUpload(home);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.match(staged.id, HEX32);
  assert.equal(staged.created, true);

  const read = readPendingWrite({ crowHome: home, id: staged.id });
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.record.v, 1);
  assert.equal(read.record.id, staged.id);
  assert.equal(read.record.op, "upload");
  assert.equal(read.record.created_at, new Date(NOW).toISOString());
  assert.deepEqual(read.record.requested_by, REQUESTED_BY());
  assert.deepEqual(read.record.target, {
    parent_id: "500", name: "note.txt", sha256: sha256Hex(bytes), size: bytes.length,
  });
  assert.equal(typeof read.record.seal, "string");
  assert.match(read.record.seal, /^h1\.[0-9a-f]{16}\.[0-9a-f]{64}$/);
  assert.ok(read.bytes.equals(bytes));

  assert.equal(mode(boxPendingDirPath(home)), 0o700, "the pending directory is owner-only");
  assert.equal(mode(boxPendingRecordPath(home, staged.id)), 0o600, "the record is owner-only");
  assert.equal(mode(boxPendingBytesPath(home, staged.id)), 0o600, "the bytes are owner-only");
});

test("a folder request (no bytes) round-trips and writes no .bin", async () => {
  const home = makeHome();
  const staged = await stagePendingWrite({
    crowHome: home,
    op: "create_folder",
    target: { parent_id: "500", name: "Clients" },
    requestedBy: REQUESTED_BY(),
    now: NOW,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const read = readPendingWrite({ crowHome: home, id: staged.id });
  assert.equal(read.ok, true, read.reason);
  assert.deepEqual(read.record.target, { parent_id: "500", name: "Clients" });
  assert.equal(read.bytes, null);
  assert.deepEqual(readdirSync(boxPendingDirPath(home)).sort(), [`${staged.id}.json`]);
});

test("a record that does not exist is 'not_found', and an id that is not 32 hex never builds a path", () => {
  const home = makeHome();
  assert.equal(readPendingRecord({ crowHome: home, id: "0".repeat(32) }).reason, "not_found");
  for (const id of ["../../etc/passwd", "", "abc", `${"0".repeat(31)}z`]) {
    const read = readPendingRecord({ crowHome: home, id });
    assert.equal(read.ok, false, id);
    assert.equal(read.reason, "not_found", id);
  }
});

/* ---------------------------------------------------------------- seal tampering */

test("every sealed field is covered: one changed value on disk is refused", async () => {
  const home = makeHome();
  const bytes = Buffer.from("hello box\n");
  const staged = await stageUpload(home);
  const path = boxPendingRecordPath(home, staged.id);
  const pristine = JSON.parse(readFileSync(path, "utf8"));

  /** One tamper: apply `mutate` to the parsed record and write it back at 0600. */
  const tamper = (label, mutate) => {
    const doc = JSON.parse(JSON.stringify(pristine));
    mutate(doc);
    writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const read = readPendingWrite({ crowHome: home, id: staged.id });
    assert.equal(read.ok, false, `${label} was accepted`);
    assert.equal(read.reason, "seal", label);
  };

  tamper("v", (d) => { d.v = 2; });
  tamper("id", (d) => { d.id = "f".repeat(32); });
  tamper("op", (d) => { d.op = "copy"; });
  tamper("created_at", (d) => { d.created_at = "2026-12-11T00:00:00.000Z"; });
  tamper("requested_by.kind", (d) => { d.requested_by.kind = "bot"; });
  tamper("requested_by.label", (d) => { d.requested_by.label = "someone else"; });
  tamper("target.parent_id", (d) => { d.target.parent_id = "999"; });
  tamper("target.name", (d) => { d.target.name = "other.txt"; });
  tamper("target.sha256", (d) => { d.target.sha256 = "0".repeat(64); });
  tamper("target.size", (d) => { d.target.size = bytes.length + 1; });
  tamper("a removed field", (d) => { delete d.requested_by; });

  // The pristine record still verifies: the refusals above came from the tampering.
  writeFileSync(path, `${JSON.stringify(pristine, null, 2)}\n`, { mode: 0o600 });
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).ok, true);
});

test("the bytes are covered too: one changed byte in the .bin is refused", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const binPath = boxPendingBytesPath(home, staged.id);
  const bytes = readFileSync(binPath);
  bytes[0] = bytes[0] ^ 0xff;
  writeFileSync(binPath, bytes, { mode: 0o600 });

  const read = readPendingWrite({ crowHome: home, id: staged.id });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "bytes");
});

/* ------------------------------------------------------------- unsafe files/dirs */

test("a pending directory that is not owner-only, or is a symlink, is refused", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  chmodSync(boxPendingDirPath(home), 0o755);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).reason, "unsafe_dir");
  chmodSync(boxPendingDirPath(home), 0o700);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).ok, true);

  // A symlinked pending directory is never followed (the records it points at are not read).
  const other = makeHome();
  await stageUpload(other, { name: "elsewhere.txt" });
  const dir = boxPendingDirPath(home);
  const aside = `${dir}.real`;
  renameSync(dir, aside);
  symlinkSync(boxPendingDirPath(other), dir);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).reason, "unsafe_dir");
  unlinkSync(dir);
  renameSync(aside, dir);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).ok, true);
});

test("a record or a .bin that is not owner-only, or is a symlink, is refused", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const recordPath = boxPendingRecordPath(home, staged.id);
  const binPath = boxPendingBytesPath(home, staged.id);

  chmodSync(recordPath, 0o644);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).reason, "unsafe_file");
  chmodSync(recordPath, 0o600);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).ok, true);

  chmodSync(binPath, 0o644);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).reason, "unsafe_file");
  chmodSync(binPath, 0o600);

  // A symlink where the record belongs: refused, never followed to a file it points at.
  const aside = `${recordPath}.real`;
  writeFileSync(aside, readFileSync(recordPath), { mode: 0o600 });
  unlinkSync(recordPath);
  symlinkSync(aside, recordPath);
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).reason, "unsafe_file");
  unlinkSync(recordPath);
  writeFileSync(recordPath, readFileSync(aside), { mode: 0o600 });
  unlinkSync(aside);

  const binAside = `${binPath}.real`;
  writeFileSync(binAside, readFileSync(binPath), { mode: 0o600 });
  unlinkSync(binPath);
  symlinkSync(binAside, binPath);
  assert.equal(readPendingWrite({ crowHome: home, id: staged.id }).reason, "unsafe_file");
});

test("a record that is not the JSON of a request is refused", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const recordPath = boxPendingRecordPath(home, staged.id);
  writeFileSync(recordPath, "not json at all", { mode: 0o600 });
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).reason, "invalid");
});

/* ------------------------------------------------------------------------- caps */

test("at most 20 requests wait at once", async () => {
  const home = makeHome();
  for (let i = 0; i < BOX_PENDING_MAX_OPEN; i += 1) {
    const staged = await stageUpload(home, { name: `note-${i}.txt` });
    assert.equal(staged.ok, true, `#${i}: ${JSON.stringify(staged)}`);
  }
  const over = await stageUpload(home, { name: "one-too-many.txt" });
  assert.equal(over.ok, false);
  assert.equal(over.code, "caps");
  assert.equal(listPendingRecords({ crowHome: home, now: NOW }).records.length, BOX_PENDING_MAX_OPEN);

  // Discarding one makes room again.
  const listed = listPendingRecords({ crowHome: home, now: NOW }).records;
  await discardPendingRecord({ crowHome: home, id: listed[0].id });
  assert.equal((await stageUpload(home, { name: "fits-now.txt" })).ok, true);
});

test("at most 500 MB of bytes wait at once", async () => {
  const home = makeHome();
  const caps = { maxOpen: 20, maxBytes: 1024 };
  const stage = (text, name) => stagePendingWrite({
    crowHome: home, op: "upload", target: { parent_id: "500", name },
    bytes: Buffer.from(text), requestedBy: REQUESTED_BY(), now: NOW, caps,
  });
  assert.equal((await stage("x".repeat(600), "a.bin")).ok, true);
  const over = await stage("y".repeat(600), "b.bin");
  assert.equal(over.ok, false);
  assert.equal(over.code, "caps_bytes");
  // Bytes freed by a settlement are available again.
  const listed = listPendingRecords({ crowHome: home, now: NOW }).records;
  await discardPendingRecord({ crowHome: home, id: listed[0].id });
  assert.equal((await stage("y".repeat(600), "b.bin")).ok, true);
});

/* ------------------------------------------------------------------------ sweep */

test("a request older than 7 days is swept: its .bin goes and it reads as expired", async () => {
  const home = makeHome();
  // The fresh one FIRST: staging sweeps with the clock it is given, so the old one is staged last.
  const fresh = await stageUpload(home, { name: "fresh.txt" });
  const old = await stageUpload(home, { name: "old.txt", now: NOW - BOX_PENDING_TTL_MS - 1000 });

  const swept = await sweepPendingRecords({ crowHome: home, now: NOW });
  assert.equal(swept.ok, true);
  assert.deepEqual(swept.expired, [old.id]);
  assert.throws(() => lstatSync(boxPendingBytesPath(home, old.id)), "the expired .bin is gone");
  assert.ok(!readdirSync(boxPendingDirPath(home)).includes(`${old.id}.bin`));

  const listed = listPendingRecords({ crowHome: home, now: NOW }).records;
  const byId = new Map(listed.map((r) => [r.id, r]));
  assert.equal(byId.get(old.id).state, "expired");
  assert.equal(byId.get(fresh.id).state, "open");
});

/* ------------------------------------------------------------------- idempotency */

test("the same request staged twice is ONE record, and rings one bell", async () => {
  const home = makeHome();
  const bells = [];
  const notify = async (item) => { bells.push(item); };
  const first = await stageUpload(home, { notify });
  const second = await stageUpload(home, { notify });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.equal(listPendingRecords({ crowHome: home, now: NOW }).records.length, 1);
  assert.equal(bells.length, 1, "staging the same request again rings nothing new");
  assert.equal(bells[0].groupKey, "box-files:pending");
  assert.equal(bells[0].op, "upload");

  // A DIFFERENT request (another parent) is a record of its own.
  const other = await stageUpload(home, { parentId: "501", notify });
  assert.notEqual(other.id, first.id);
  assert.equal(listPendingRecords({ crowHome: home, now: NOW }).records.length, 2);
});

/* ----------------------------------------------------------------- settle/discard */

test("settling a record keeps it, deletes its bytes, and it is no longer open", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const settled = await settlePendingRecord({ crowHome: home, id: staged.id, state: "done", now: NOW });
  assert.equal(settled.ok, true);
  assert.throws(() => lstatSync(boxPendingBytesPath(home, staged.id)));
  const read = readPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(read.ok, true);
  assert.equal(read.record.state, "done");
  assert.equal(listPendingRecords({ crowHome: home, now: NOW }).records.filter((r) => r.state === "open").length, 0);
});

/* ------------------------------------------------------- round 2: single use */

test("a claim is EXCLUSIVE: a second approve/discard while claimed is refused, and settle needs it", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const first = claimPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(first.ok, true, first.reason);
  assert.match(String(first.token), /^[0-9a-f]{32}$/);
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), true);
  assert.equal(existsSync(boxPendingClaimPath(home, staged.id)), true, "the claim is a file, so another process sees it");

  const second = claimPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(second.ok, false, "a second approve may not claim");
  assert.equal(second.reason, "claimed");
  assert.equal(second.message, BOX_PENDING_CLAIM_REFUSED_TEXT);

  // Someone else's claim (or a forged token) cannot settle the record.
  const foreign = await settlePendingRecord({ crowHome: home, id: staged.id, state: "done", claim: "f".repeat(32), now: NOW });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.reason, "claimed");
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");

  // Not now is refused too, with the same fixed words.
  const discarded = await discardPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(discarded.ok, false);
  assert.equal(discarded.reason, "claimed");
  assert.deepEqual(discarded.message, BOX_PENDING_CLAIM_REFUSED_TEXT);
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");

  // The holder settles, and the claim is released with it.
  const settled = await settlePendingRecord({ crowHome: home, id: staged.id, state: "done", claim: first.token, now: NOW });
  assert.equal(settled.ok, true, settled.reason);
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), false);
  assert.equal(existsSync(boxPendingClaimPath(home, staged.id)), false);
  assert.equal(claimPendingRecord({ crowHome: home, id: staged.id }).reason, "not_open");
});

test("a settle that cannot be written KEEPS the claim: the record can never be approved again", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const claimed = claimPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(claimed.ok, true, claimed.reason);

  // Not writable (and so not a trusted dir either): the settle cannot land.
  chmodSync(boxPendingDirPath(home), 0o500);
  let failedSettle;
  try {
    failedSettle = await settlePendingRecord({ crowHome: home, id: staged.id, state: "done", claim: claimed.token, now: NOW });
  } finally {
    chmodSync(boxPendingDirPath(home), 0o700);
  }
  assert.equal(failedSettle.ok, false, "the settle did not land");

  // The claim outlives the failed settle, so a second approve is refused and the record stays open.
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), true);
  assert.equal(existsSync(boxPendingClaimPath(home, staged.id)), true);
  assert.equal(claimPendingRecord({ crowHome: home, id: staged.id }).reason, "claimed");
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).record.state, "open");

  // The same holds when the record itself vanishes while the claim is held: nothing is written, and the
  // claim is still the thing that stops a second write.
  const other = await stageUpload(home, { name: "vanishing.txt" });
  const otherClaim = claimPendingRecord({ crowHome: home, id: other.id });
  assert.equal(otherClaim.ok, true, otherClaim.reason);
  unlinkSync(boxPendingRecordPath(home, other.id));
  const vanished = await settlePendingRecord({ crowHome: home, id: other.id, state: "done", claim: otherClaim.token, now: NOW });
  assert.equal(vanished.ok, false);
  assert.equal(pendingClaimHeld({ crowHome: home, id: other.id }), true);
});

test("a release only lands for the claim holder, and it makes the request approvable again", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const claimed = claimPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(releasePendingClaim({ crowHome: home, id: staged.id, token: "0".repeat(32) }), false);
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), true);
  assert.equal(releasePendingClaim({ crowHome: home, id: staged.id, token: claimed.token }), true);
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), false);
  assert.equal(claimPendingRecord({ crowHome: home, id: staged.id }).ok, true);
});

/* ------------------------------------------------- round 2: the unrecorded id */

// UPDATED in round 4: staging no longer reads Box. With nothing in the seen ledger the sealed
// `expected_version_id` is NULL — the approval card's unrecorded-change warning — and a client handed
// over by the write tools is never asked. (This test used to assert Box's current id was sealed.)
test("a new version with no recorded version seals NULL, and Box is never read", async () => {
  const home = makeHome();
  const calls = [];
  // A live client that WOULD answer with a version id: staging must never ask it.
  const client = {
    boxFetch: async (path) => {
      calls.push(String(path));
      return new Response(JSON.stringify({ id: "900", file_version: { id: "fv-now", type: "file_version", sha1: "a" } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
  };
  const bytes = Buffer.from("v2\n");
  const staged = await stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" }, bytes,
    requestedBy: REQUESTED_BY(), now: NOW, client,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  const read = readPendingWrite({ crowHome: home, id: staged.id, now: NOW });
  assert.equal(read.ok, true, read.reason);
  assert.equal(read.record.target.expected_version_id, null, "a file Crow never saw seals NULL, never Box's current id");
  assert.deepEqual(calls, [], "staging never reads Box");
});

test("a recorded version is used as-is: staging a new version does not read Box again", async () => {
  const home = makeHome();
  await noteSeenVersion({ crowHome: home, fileId: "900", versionId: "fv-seen", now: NOW });
  let calls = 0;
  const client = { boxFetch: async () => { calls += 1; return new Response("{}", { status: 200 }); } };
  const staged = await stagePendingWrite({
    crowHome: home, op: "new_version", target: { file_id: "900" }, bytes: Buffer.from("v2\n"),
    requestedBy: REQUESTED_BY(), now: NOW, client,
  });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).record.target.expected_version_id, "fv-seen");
  assert.equal(calls, 0, "the ledger answers; Box is not asked");
});

/* --------------------------------------------------- round 2: staged caps race */

test("staging reads and writes the caps inside ONE lock (in-process chain + cross-process file lock)", () => {
  const source = readFileSync(new URL("../servers/gateway/box-files/pending-store.js", import.meta.url), "utf8");
  const at = source.indexOf("withSecretsFileLock(boxPendingDirPath(home)");
  assert.ok(at > 0, "staging takes the pending directory's lock");
  const body = source.slice(at);
  const caps = body.indexOf("open.length >= maxOpen");
  const created = body.indexOf("return { ok: true, id, created: true }");
  assert.ok(caps > 0 && created > caps, "the cap check and the record write are both inside it");
});

test("25 parallel stagings are serialized: at most 20 open, the other 5 refused by the cap", async () => {
  const home = makeHome();
  const results = await Promise.all(Array.from({ length: 25 }, (_unused, i) => stageUpload(home, { name: `parallel-${i}.txt` })));
  const accepted = results.filter((result) => result.ok);
  const refused = results.filter((result) => !result.ok);
  assert.equal(accepted.length, BOX_PENDING_MAX_OPEN, `accepted ${accepted.length} of 25`);
  assert.equal(refused.length, 5);
  for (const result of refused) assert.equal(result.code, "caps", JSON.stringify(result));
  assert.equal(listPendingRecords({ crowHome: home, now: NOW }).records.length, BOX_PENDING_MAX_OPEN);
});

/* ------------------------------------------------------ round 2: orphan sweep */

test("the sweep removes orphan .bin and .tmp files that name no record", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const dir = boxPendingDirPath(home);
  const orphanBin = join(dir, `${"ab".repeat(16)}.bin`);
  const orphanTmp = join(dir, `.deadbeefdeadbeef.tmp`);
  writeFileSync(orphanBin, "orphan bytes", { mode: 0o600 });
  writeFileSync(orphanTmp, "half a record", { mode: 0o600 });
  const old = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(orphanBin, old, old);
  utimesSync(orphanTmp, old, old);

  const swept = await sweepPendingRecords({ crowHome: home, now: Date.now() });
  assert.equal(swept.ok, true, swept.reason);
  assert.equal(existsSync(orphanBin), false, "the orphan .bin is gone");
  assert.equal(existsSync(orphanTmp), false, "the orphan .tmp is gone");
  assert.equal(existsSync(boxPendingBytesPath(home, staged.id)), true, "a real record keeps its bytes");
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).ok, true);
});

/* ------------------------------------------------ round 2: expiry at read time */

test("readPendingWrite refuses a request older than 7 days before any sweep runs", async () => {
  const home = makeHome();
  const fresh = await stageUpload(home, { name: "still-fresh.txt" });
  const old = await stageUpload(home, { name: "too-old.txt", now: NOW - BOX_PENDING_TTL_MS - 1000 });

  const readOld = readPendingWrite({ crowHome: home, id: old.id, now: NOW });
  assert.equal(readOld.ok, false);
  assert.equal(readOld.reason, "expired");
  assert.equal(readOld.bytes, null);
  assert.equal(readPendingWrite({ crowHome: home, id: fresh.id, now: NOW }).ok, true);
});

test("discarding a record removes it and its bytes", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  assert.equal((await discardPendingRecord({ crowHome: home, id: staged.id })).ok, true);
  assert.throws(() => lstatSync(boxPendingRecordPath(home, staged.id)));
  assert.throws(() => lstatSync(boxPendingBytesPath(home, staged.id)));
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).reason, "not_found");
});

/* ------------------------------------ round 3: a claim left by a process that is gone */

/** A pid that cannot be alive: a child this test started and reaped. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid;

/** Write a claim marker by hand, the way a holder in another gateway process would. */
function writeClaimFile(home, id, { token = "a".repeat(32), pid, start = "1", at = new Date(NOW).toISOString() } = {}) {
  writeFileSync(boxPendingClaimPath(home, id), JSON.stringify({ token, pid, start, at }), { mode: 0o600 });
}

test("a claim whose holder is GONE is recovered by the sweep: settled 'check in Box' and released", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  // The marker a process left behind when it died between its Box call and its settle.
  writeClaimFile(home, staged.id, { pid: deadPid(), start: "12345" });
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), true, "the dead holder's marker reads as held");

  const swept = await sweepPendingRecords({ crowHome: home, now: NOW });
  assert.equal(swept.ok, true, swept.reason);

  const record = readPendingRecord({ crowHome: home, id: staged.id }).record;
  assert.equal(record.state, "check_in_box", "the write may have landed, so it is never 'failed'");
  assert.equal(record.result.code, "read_back");
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), false, "the stale claim is released");
  assert.equal(existsSync(boxPendingClaimPath(home, staged.id)), false, "the marker file is gone");
  assert.equal(existsSync(boxPendingBytesPath(home, staged.id)), false, "settling removes the staged bytes");
});

test("a claim whose holder is ALIVE is never touched: the pid and its /proc start time decide", async () => {
  const home = makeHome();
  const live = await stageUpload(home, { name: "live.txt" });
  // A marker written by hand as another gateway would, naming THIS live process.
  writeClaimFile(home, live.id, { token: "b".repeat(32), pid: process.pid, start: processStartTime(process.pid) });

  const swept = await sweepPendingRecords({ crowHome: home, now: NOW });
  assert.equal(swept.ok, true, swept.reason);
  assert.equal(readPendingRecord({ crowHome: home, id: live.id }).record.state, "open", "a live holder owns its request");
  assert.equal(pendingClaimHeld({ crowHome: home, id: live.id }), true, "the live claim is still the one on disk");
  assert.equal(existsSync(boxPendingBytesPath(home, live.id)), true, "its bytes are left alone too");
  assert.equal((await recoverPendingClaim({ crowHome: home, id: live.id, now: NOW })).recovered, false);
  assert.equal(readPendingRecord({ crowHome: home, id: live.id }).record.state, "open");

  // A RECYCLED pid is another process: the same live pid with a DIFFERENT start time is a dead holder.
  const recycled = await stageUpload(home, { name: "recycled.txt" });
  writeClaimFile(home, recycled.id, { token: "c".repeat(32), pid: process.pid, start: "1" });
  const recovered = await recoverPendingClaim({ crowHome: home, id: recycled.id, now: NOW });
  assert.equal(recovered.recovered, true, JSON.stringify(recovered));
  assert.equal(readPendingRecord({ crowHome: home, id: recycled.id }).record.state, "check_in_box");
  assert.equal(pendingClaimHeld({ crowHome: home, id: recycled.id }), false);
});

test("the claim marker records its holder: this pid and its /proc start time", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const claimed = claimPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(claimed.ok, true, claimed.reason);
  const marker = JSON.parse(readFileSync(boxPendingClaimPath(home, staged.id), "utf8"));
  assert.equal(marker.token, claimed.token);
  assert.equal(marker.pid, process.pid);
  assert.match(String(marker.start), /^\d{1,20}$/, "the /proc start time is recorded beside the pid");
  assert.equal(String(marker.start), processStartTime(process.pid));
});

test("discard CLAIMS first with O_EXCL: nothing is unlinked under another holder's claim", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  // Someone else's claim (a marker this process never took): the discard is refused with the fixed
  // words and the record and its bytes stay exactly where they are.
  writeClaimFile(home, staged.id, { token: "d".repeat(32), pid: deadPid() });
  const refused = await discardPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "claimed");
  assert.equal(refused.message, BOX_PENDING_CLAIM_REFUSED_TEXT);
  assert.deepEqual(
    readdirSync(boxPendingDirPath(home)).sort(),
    [`${staged.id}.bin`, `${staged.id}.claim`, `${staged.id}.json`],
  );
  unlinkSync(boxPendingClaimPath(home, staged.id));

  // A discard that does run takes the marker ITSELF and puts it back: the bytes are unlinked under a
  // claim of its own, and no marker is left behind.
  const gone = await discardPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.deepEqual(readdirSync(boxPendingDirPath(home)), []);
  assert.equal(pendingClaimHeld({ crowHome: home, id: staged.id }), false);
});

test("discard takes its claim with O_EXCL BEFORE it unlinks the record", () => {
  const source = readFileSync(new URL("../servers/gateway/box-files/pending-store.js", import.meta.url), "utf8");
  const at = source.indexOf("export async function discardPendingRecord");
  assert.ok(at > 0, "discardPendingRecord is where the test expects it");
  const body = source.slice(at, source.indexOf("export async function sweepPendingRecords"));
  const claimAt = body.search(/createClaimMarker|O_EXCL/);
  const unlinkAt = body.indexOf("removeSecretFile(boxPendingRecordPath");
  assert.ok(claimAt > 0, "discard takes a claim marker");
  assert.ok(unlinkAt > claimAt, "the claim is taken BEFORE the record is unlinked");
});

/* --------------------------------- round 3: a settled request is never read as approvable */

test("readPendingWrite stops before the .bin once a request is settled: a 'done' is never re-read", async () => {
  const home = makeHome();
  const staged = await stageUpload(home);
  const claimed = claimPendingRecord({ crowHome: home, id: staged.id });
  assert.equal(claimed.ok, true, claimed.reason);
  const settled = await settlePendingRecord({
    crowHome: home, id: staged.id, state: "done", code: "done", claim: claimed.token, now: NOW,
  });
  assert.equal(settled.ok, true, settled.reason);

  const read = readPendingWrite({ crowHome: home, id: staged.id, now: NOW });
  assert.equal(read.ok, false, "a settled request is not approvable");
  assert.equal(read.reason, "not_open");
  assert.equal(read.bytes, null);
  assert.equal(read.record.state, "done", "the settled outcome is still the record's own");

  // Even a .bin left behind (a settle that could not remove it) is never opened, so a late second
  // approve can never read DIFFERENT bytes back into a settled request.
  writeFileSync(boxPendingBytesPath(home, staged.id), Buffer.from("not the staged bytes"), { mode: 0o600 });
  const again = readPendingWrite({ crowHome: home, id: staged.id, now: NOW });
  assert.equal(again.ok, false);
  assert.equal(again.reason, "not_open", "the .bin was not read at all");
  assert.equal(readPendingRecord({ crowHome: home, id: staged.id }).record.state, "done");
});