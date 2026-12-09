/**
 * Lane B hole 1: a version or a title is CLEAN only when the HOST RECORD proves it.
 *
 * `artifact_versions.untrusted_input` / `trust_cleared_at` and `artifacts.title_tainted` live in
 * crow.db, which is bound read-write into every contained bot. Before this change a bash bot could
 * zero the flag, forge the exact `trust_cleared_at` write the owner's Approve makes, INSERT its own
 * clean `current` version, or edit a clean version's files — and every reader believed it. The record
 * (`<CROW_HOME>/secrets/artifact-trust.json`, MAC'd, never in crow.db) is now the POSITIVE proof: clean
 * ⇔ a verified entry matches the live row's identity (artifact id, n, content hash and the digest of
 * its file manifest). The columns may still TAINT; they can never make anything clean.
 *
 * Every case below is one half of that rule: each forgery reads tainted and is not served as approved,
 * while a genuine gateway save, an owner Approve, and a missing/oversized/loose record behave exactly
 * as the design says. This file makes its OWN home (the suite's scratch home is marked "pre-era" so
 * raw-SQL fixtures in the other test files keep the DB's answer).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbClient } from "../servers/db.js";
import { markdownBlocks } from "../servers/blog/renderer.js";
import { initArtifactsTables } from "../bundles/artifacts/server/init-tables.js";
import { createLocalBlobStore } from "../bundles/artifacts/server/blob-store.js";

const savedEnv = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
const s = { homes: [] };
const deps = { markdownBlocks };
const OWNER = { kind: "session" };
const BOT = { kind: "bot", id: "mallory", thread: "perchlive-trust", gateway: "perch" };
const silent = { log() {}, error() {}, warn() {} };

let store, trust, record, previews, era, sessionTrust, rounds, comments, seam;

/** A fresh CROW_HOME with its own crow.db. `era` writes the trust era marker: "converted" by default
 *  (what a gateway boot leaves behind, so the record decides), `null` for the pre-boot TOFU state. */
async function newHome(label, { era = "converted" } = {}) {
  const home = mkdtempSync(join(tmpdir(), `artifact-trust-${label}-`));
  s.homes.push(home);
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(join(home, "data"), { recursive: true });
  if (era) {
    mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "secrets", "artifact-trust-era.json"),
      JSON.stringify({ v: 1, state: era, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  }
  // A CONVERTED home always holds a READABLE (possibly empty) ledger — the converter creates it, and
  // post-era a missing file proves nothing (so a session could never be proven clean again).
  if (era === "converted") {
    mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "secrets", "artifact-trust.json"),
      JSON.stringify({ v: 1, versions: {}, titles: {}, sessions: {} }) + "\n", { mode: 0o600 });
  }
  const db = createDbClient(join(home, "crow.db"));
  await initArtifactsTables(db);
  return { home, db, blobs: createLocalBlobStore(join(home, "blobs")) };
}

before(async () => {
  s.main = await newHome("main");
  // Importing the record module INSTALLS it into the import-free seam — exactly what the gateway's
  // pre-listen boot does. A process that never imports it writes nothing and proves nothing.
  record = await import("../servers/shared/artifact-trust-record.js");
  trust = await import("../servers/shared/artifact-trust.js");
  store = await import("../bundles/artifacts/server/store.js");
  previews = await import("../servers/gateway/make/previews.js");
  era = await import("../servers/gateway/boot/artifact-trust-era.js");
  // The SESSION half (rev 3): the bundle's own taint record and the round/comment writers it watches.
  sessionTrust = await import("../bundles/artifacts/server/trust.js");
  rounds = await import("../bundles/artifacts/server/rounds.js");
  comments = await import("../bundles/artifacts/server/comments.js");
  seam = await import("../servers/shared/artifact-trust-seam.js");
});

after(() => {
  try { s.main.db.close(); } catch { /* closed */ }
  for (const home of s.homes) rmSync(home, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

const useMain = () => {
  process.env.CROW_HOME = s.main.home;
  process.env.CROW_DATA_DIR = join(s.main.home, "data");
};
const trustFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust.json");
const eraFile = () => join(process.env.CROW_HOME, "secrets", "artifact-trust-era.json");
const put = (content, mode = 0o600) => { writeFileSync(trustFile(), content); chmodSync(trustFile(), mode); };

async function makeArtifact(title, { untrusted = false } = {}) {
  useMain();
  const a = await store.createArtifact(s.main.db, s.main.blobs, {
    title, type: "page", source: { html: `<p>${title}</p>` }, actor: OWNER, untrusted,
  }, deps);
  return a.id;
}
const versionRow = (id, n = null) => store.getVersion(s.main.db, id, n ?? 1);
const tainted = async (id, n = null) => trust.isTainted(await versionRow(id, n));
const titleTainted = async (id) => trust.isTitleTainted(await store.getArtifact(s.main.db, id));
async function previewVerdict(id) {
  const { art, version } = await previews.loadPreviewRows(s.main.db, id);
  return previews.previewEligible(art, version);
}

test("the record's MAC family is a reserved token-mac domain of its own", async () => {
  const { TOKEN_MAC_FAMILIES } = await import("../servers/shared/token-mac.js");
  assert.ok(TOKEN_MAC_FAMILIES.includes(record.ARTIFACT_TRUST_FAMILY), "artifact:trust is in TOKEN_MAC_FAMILIES");
  assert.equal(record.ARTIFACT_TRUST_FAMILY, "artifact:trust");
});

// ── the positive case: a genuine gateway save ────────────────────────────────────────────────

test("a clean gateway save is written to the host record and reads clean everywhere", async () => {
  const id = await makeArtifact("Clean page");
  assert.equal(await tainted(id), false, "the record proves v1");
  assert.equal(await titleTainted(id), false, "the record proves the title");
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 1);
  assert.deepEqual(await previewVerdict(id), { ok: true });
  const doc = JSON.parse(readFileSync(trustFile(), "utf8"));
  const entry = doc.versions[`${id}#1`];
  assert.ok(entry, "one entry for the clean version");
  assert.match(entry.mac, /^h1\./, "the entry is MAC'd under the token-mac key");
  assert.equal(entry.cleared_by, "save");
  assert.equal(entry.files_sha256.length, 64, "the record binds the file manifest too");
  assert.ok(doc.titles[id], "and one for the clean title");
});

test("a second save records its own version, and a tainted parent taints the child", async () => {
  const id = await makeArtifact("Two versions");
  const up = await store.addVersion(s.main.db, s.main.blobs, {
    artifactId: id, source: { html: "<p>v2</p>" }, actor: OWNER,
  }, deps);
  assert.equal(up.untrusted, false);
  assert.equal(await tainted(id, 2), false);
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 2);
  // A version saved in an untrusted round is not recorded, and the next save from it inherits taint.
  const bad = await store.addVersion(s.main.db, s.main.blobs, {
    artifactId: id, source: { html: "<p>v3</p>" }, actor: OWNER, untrusted: true,
  }, deps);
  assert.equal(bad.untrusted, true);
  assert.equal(await tainted(id, 3), true);
  const inherited = await store.addVersion(s.main.db, s.main.blobs, {
    artifactId: id, source: { html: "<p>v4</p>" }, actor: OWNER,
  }, deps);
  assert.equal(inherited.untrusted, true, "a version derived from a tainted one stays tainted");
  assert.equal(await tainted(id, 4), true);
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 2, "the newest PROVEN version is served");
});

// ── the forgeries ────────────────────────────────────────────────────────────────────────────

test("(a) UPDATE artifact_versions SET untrusted_input=0 reads tainted", async () => {
  const id = await makeArtifact("Forged flag", { untrusted: true });
  assert.equal(await tainted(id), true);
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=0 WHERE artifact_id=? AND n=1", args: [id] });
  assert.equal(await tainted(id), true, "no record: the column cannot make it clean");
  assert.equal(await store.newestApprovedVersion(s.main.db, id), null);
  assert.deepEqual(await previewVerdict(id), { ok: false, reason: "untrusted" });
});

test("(b) SET trust_cleared_at=datetime('now') (the exact Approve write) reads tainted", async () => {
  const id = await makeArtifact("Forged approve", { untrusted: true });
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET trust_cleared_at=datetime('now') WHERE artifact_id=? AND n=1", args: [id] });
  assert.equal(await tainted(id), true);
  assert.equal(await store.newestApprovedVersion(s.main.db, id), null);
  assert.deepEqual(await previewVerdict(id), { ok: false, reason: "untrusted" });
});

test("(c) an INSERTed clean current version reads tainted and is not served", async () => {
  const id = await makeArtifact("Inserted version");
  const filesJson = (await versionRow(id, 1)).files_json;
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET state='past' WHERE artifact_id=? AND n=1", args: [id] });
  await s.main.db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input)
          VALUES (?,2,'current',?, '{}',1,?,'bot',0)`,
    args: [id, filesJson, "a".repeat(64)],
  });
  await s.main.db.execute({ sql: "UPDATE artifacts SET current_version=2 WHERE id=?", args: [id] });
  assert.equal(await tainted(id, 2), true, "the inserted row has no record");
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 1, "the recorded version is still the one served");
  assert.deepEqual(await previewVerdict(id), { ok: false, reason: "untrusted" }, "previews refuse the unrecorded current version");
});

test("(d) editing a recorded version's content_hash or its file manifest reads tainted", async () => {
  const hashEdit = await makeArtifact("Edited hash");
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET content_hash=? WHERE artifact_id=? AND n=1", args: ["b".repeat(64), hashEdit] });
  assert.equal(await tainted(hashEdit), true);
  assert.equal(await store.newestApprovedVersion(s.main.db, hashEdit), null);

  const filesEdit = await makeArtifact("Edited files");
  const files = JSON.parse((await versionRow(filesEdit, 1)).files_json);
  files[0].key = "c".repeat(64);
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET files_json=? WHERE artifact_id=? AND n=1", args: [JSON.stringify(files), filesEdit] });
  assert.equal(await tainted(filesEdit), true, "the manifest digest is bound beside the content hash");
});

test("(e) UPDATE artifacts SET title_tainted=0 reads tainted", async () => {
  const id = await makeArtifact("Forged title", { untrusted: true });
  assert.equal(await titleTainted(id), true);
  await s.main.db.execute({ sql: "UPDATE artifacts SET title_tainted=0 WHERE id=?", args: [id] });
  assert.equal(await titleTainted(id), true, "the title needs its own proof");
});

test("a bot cannot approve, so nothing is recorded for it", async () => {
  const id = await makeArtifact("Bot approve", { untrusted: true });
  await assert.rejects(
    store.approveVersion(s.main.db, { artifactId: id, n: 1, actor: BOT }),
    (e) => e.code === "forbidden",
  );
  assert.equal(await tainted(id), true);
});

// ── the owner's own paths still work ─────────────────────────────────────────────────────────

test("the owner's Approve records the proof: a tainted save then Approve reads clean", async () => {
  const id = await makeArtifact("Approve me", { untrusted: true });
  assert.equal(await tainted(id), true);
  assert.equal(await titleTainted(id), true);
  const r = await store.approveVersion(s.main.db, { artifactId: id, n: 1, actor: OWNER });
  assert.equal(r.approved, true);
  assert.equal(await tainted(id), false, "the approval is the proof");
  assert.equal(await titleTainted(id), false);
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 1);
  assert.deepEqual(await previewVerdict(id), { ok: true });
  const doc = JSON.parse(readFileSync(trustFile(), "utf8"));
  assert.equal(doc.versions[`${id}#1`].cleared_by, "approve");
});

// ── the record FILE's own states ────────────────────────────────────────────────────────────

test("a missing, oversized, loose-mode, corrupt or wrong-key record taints everything", async () => {
  const id = await makeArtifact("Record states");
  const good = readFileSync(trustFile());
  assert.equal(await tainted(id), false);
  assert.equal(record.isVersionClean(id, 1, (await versionRow(id, 1)).content_hash, trust.filesDigest((await versionRow(id, 1)).files_json)), true);

  renameSync(trustFile(), `${trustFile()}.bak`);
  assert.equal(await tainted(id), true, "missing file: nothing is proven");
  put(good);
  assert.equal(await tainted(id), false, "restored file: proven again");

  put("x".repeat(record.ARTIFACT_TRUST_MAX_BYTES + 1));
  assert.equal(await tainted(id), true, "over the size cap: nothing is proven");

  put(good, 0o644);
  assert.equal(await tainted(id), true, "a group/world-readable record is not the record we wrote");

  put("{not json", 0o600);
  assert.equal(await tainted(id), true, "corrupt JSON proves nothing");

  put(good, 0o600);
  assert.equal(await tainted(id), false);
});

test("a MAC mismatch, or an entry swapped in from another artifact, reads tainted", async () => {
  const a = await makeArtifact("Mac one");
  const b = await makeArtifact("Mac two");
  const doc = JSON.parse(readFileSync(trustFile(), "utf8"));
  // One flipped hex digit in the MAC.
  const mac = doc.versions[`${a}#1`].mac;
  doc.versions[`${a}#1`].mac = mac.slice(0, -1) + (mac.endsWith("0") ? "1" : "0");
  put(JSON.stringify(doc));
  assert.equal(await tainted(a), true, "a bad MAC is not a proof");
  assert.equal(await store.newestApprovedVersion(s.main.db, a), null);

  // A VALID MAC copied from another artifact's entry: it verifies, but only over ITS OWN canonical
  // bytes, so it proves nothing for this one.
  const doc2 = JSON.parse(readFileSync(trustFile(), "utf8"));
  const other = (await makeArtifact("Mac three")).toString();
  const fresh = JSON.parse(readFileSync(trustFile(), "utf8"));
  doc2.versions[`${b}#1`].mac = fresh.versions[`${other}#1`].mac;
  put(JSON.stringify(doc2));
  assert.equal(await tainted(b), true, "the MAC covers the whole entry, artifact id and version included");
});

test("the record belongs to its home: another home's file proves nothing here", async () => {
  const id = await makeArtifact("Home bound");
  const good = readFileSync(trustFile());
  const other = await newHome("other");
  try {
    mkdirSync(join(other.home, "secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(join(other.home, "secrets", "artifact-trust.json"), good, { mode: 0o600 });
    assert.equal(record.isVersionClean(id, 1, (await versionRow(id, 1)).content_hash, trust.filesDigest((await versionRow(id, 1)).files_json), { crowHome: other.home }), false,
      "the MAC key is that home's, so the copied record does not verify");
  } finally {
    try { other.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("the record's upkeep drops entries no live row can match, and never creates a file", async () => {
  const keep = await makeArtifact("Keep me");
  const gone = await makeArtifact("Drop me");
  assert.equal(await tainted(gone), false);
  // The store's retention deleted that artifact: its entries (and its title) are dead weight.
  await s.main.db.execute({ sql: "DELETE FROM artifact_versions WHERE artifact_id=?", args: [gone] });
  await s.main.db.execute({ sql: "DELETE FROM artifacts WHERE id=?", args: [gone] });
  const live = (await s.main.db.execute({ sql: "SELECT artifact_id, n FROM artifact_versions", args: [] })).rows;
  const arts = (await s.main.db.execute({ sql: "SELECT id FROM artifacts", args: [] })).rows;
  const res = record.pruneArtifactTrustRecord({
    versions: live.map((v) => `${v.artifact_id}#${Number(v.n)}`),
    artifacts: arts.map((a) => String(a.id)),
  });
  assert.ok(res.prunedVersions >= 1);
  assert.ok(res.prunedTitles >= 1);
  assert.equal(record.isVersionClean(gone, 1, "f".repeat(64), "a".repeat(64)), false);
  assert.equal(await tainted(keep), false, "the live proof survives the prune");
  const doc = JSON.parse(readFileSync(join(s.main.home, "secrets", "artifact-trust.json"), "utf8"));
  assert.equal(doc.versions[`${gone}#1`], undefined);
  assert.ok(doc.versions[`${keep}#1`]);
  // A home with no record: the prune writes nothing (it must never create one).
  const empty = await newHome("noprune", { era: null });
  try {
    const r2 = record.pruneArtifactTrustRecord({ versions: [], artifacts: [] }, { crowHome: empty.home });
    assert.deepEqual(r2, { prunedVersions: 0, prunedTitles: 0 });
    assert.equal(existsSync(join(empty.home, "secrets", "artifact-trust.json")), false);
  } finally {
    try { empty.db.close(); } catch { /* closed */ }
    useMain();
  }
});

// ── the era: the boot converter, once ───────────────────────────────────────────────────────

test("the pre-listen converter records only the rows the columns currently call clean, and runs once", async () => {
  const h = await newHome("era", { era: null });
  const filesJson = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
  const insert = async (id, { title, titleTainted, untrusted, cleared = null, hash = "d".repeat(64) }) => {
    await h.db.execute({
      sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES (?,?,'page',1,?,0)",
      args: [id, title, titleTainted],
    });
    await h.db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input,trust_cleared_at)
            VALUES (?,1,'current',?,'{}',1,?,'user',?,?)`,
      args: [id, filesJson, hash, untrusted, cleared],
    });
  };
  try {
    await insert("art_clean0001", { title: "Already clean", titleTainted: 0, untrusted: 0 });
    await insert("art_approved1", { title: "Approved earlier", titleTainted: 0, untrusted: 1, cleared: "2026-12-01 10:00:00" });
    await insert("art_tainted01", { title: "Tainted", titleTainted: 1, untrusted: 1 });
    assert.equal(existsSync(eraFile()), false);
    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    assert.equal(res.versions, 2, "the clean and the approved rows only");
    assert.equal(existsSync(eraFile()), true);
    assert.equal(record.isVersionClean("art_clean0001", 1, "d".repeat(64), trust.filesDigest(filesJson), { crowHome: h.home }), true);
    assert.equal(record.isVersionClean("art_approved1", 1, "d".repeat(64), trust.filesDigest(filesJson), { crowHome: h.home }), true);
    assert.equal(record.isVersionClean("art_tainted01", 1, "d".repeat(64), trust.filesDigest(filesJson), { crowHome: h.home }), false);
    assert.equal(record.isTitleClean("art_clean0001", "Already clean", { crowHome: h.home }), true);
    assert.equal(record.isTitleClean("art_tainted01", "Tainted", { crowHome: h.home }), false);
    const docText = readFileSync(join(h.home, "secrets", "artifact-trust.json"), "utf8");
    const again = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(again.state, "converted");
    assert.equal(again.recorded, undefined, "an existing marker: nothing is converted a second time");
    assert.equal(readFileSync(join(h.home, "secrets", "artifact-trust.json"), "utf8"), docText, "and the record is untouched");
    // A "failed" marker is RETRIED on the next boot (the write is idempotent): nothing new is recorded.
    writeFileSync(join(h.home, "secrets", "artifact-trust-era.json"), JSON.stringify({ v: 1, state: "failed" }), { mode: 0o600 });
    const retried = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(retried.state, "converted");
    assert.equal(retried.recorded, 0, "already recorded: the retry proves the same rows again");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("a pre-boot (no marker) home FAILS CLOSED, and only an explicit pre-era home lets the DB columns decide", async () => {
  const h = await newHome("preera", { era: null });
  const row = {
    artifact_id: "art_preera001", n: 1, content_hash: "e".repeat(64),
    files_json: "[]", untrusted_input: 0,
  };
  const writeEra = (state) => writeFileSync(eraFile(), state, { mode: 0o600 });
  const js = (state) => JSON.stringify({ v: 1, state });
  try {
    // Rev 3: an ABSENT marker is not "never booted" any more — a home this release served from always
    // has one, so an absent marker means it was deleted. The host record decides, and nothing is
    // recorded, so the columns' "clean" proves nothing.
    assert.equal(trust.hostRecordDecides(), true, "absent marker: the record decides");
    assert.equal(trust.isTainted(row), true, "absent marker: the column cannot make it clean");
    assert.equal(trust.sessionTaintedOnHost("bobby", "perchlive-1"), true, "and no ledger can prove a pair clean");
    mkdirSync(join(h.home, "secrets"), { recursive: true, mode: 0o700 });
    writeEra(js("pre-era"));
    assert.equal(trust.hostRecordDecides(), false, "pre-era (the suite's scratch home): the columns decide");
    assert.equal(trust.isTainted(row), false);
    assert.equal(trust.sessionTaintedOnHost("bobby", "perchlive-1"), false, "pre-era: no ledger exists, the rows stand alone");
    writeEra(js("converted"));
    assert.equal(trust.isTainted(row), true, "converted: the columns can only taint");
    writeEra(js("failed"));
    assert.equal(trust.hostRecordDecides(), true, "failed: the record decides, never pre-era");
    assert.equal(trust.isTainted(row), true, "failed: fail closed");
    assert.equal(trust.sessionTaintedOnHost("bobby", "perchlive-1"), true, "failed: the ledger decides, and it cannot be read as clean");
    writeEra(js("skipped"));
    assert.equal(trust.isTainted(row), true, "skipped fails closed too");
    writeEra("not json at all");
    assert.equal(trust.isTainted(row), true, "a marker that exists and cannot be read is NOT pre-era: fail closed");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

// ── rev 3: the session ledger ────────────────────────────────────────────────────────────────

const sessionKey = (bot, thread) => `${bot}\u0000${thread}`;
const recordDoc = () => JSON.parse(readFileSync(trustFile(), "utf8"));

/**
 * The exact save-time judgement the artifacts door makes (`mcp.js`: `sessionIsClean`, then
 * `addVersion({untrusted: !clean})`). A door save is trusted only when THAT says clean, and only a
 * trusted save is written to the host record.
 */
async function doorSave(db, blobs, { bot, thread, artifactId, html }) {
  const clean = await sessionTrust.sessionIsClean(db, bot, thread);
  const made = await store.addVersion(db, blobs, {
    artifactId, source: { html }, actor: { kind: "bot", id: bot, thread, gateway: "perch" }, baseVersion: null, untrusted: !clean,
  }, deps);
  return { clean, n: made.n, untrusted: made.untrusted };
}

/** A clean Perch chat for a bot (what `isLocked` needs before the ledger is even asked). */
async function seedChat(db, bot, thread) {
  await db.execute({ sql: "CREATE TABLE IF NOT EXISTS bot_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT, gateway_type TEXT, gateway_thread_id TEXT, kind TEXT, status TEXT, narrowed_tools TEXT, card_id INTEGER)", args: [] });
  await db.execute({ sql: "INSERT INTO bot_sessions (bot_id, gateway_type, gateway_thread_id, kind, status) VALUES (?,?,?,'perch-live','active')", args: [bot, "perch", thread] });
}

/**
 * A simulated RESTART: the record module keeps no proof in memory, but this process does hold the era
 * cache and the seam slot, so a cold process is modelled by forgetting both and re-installing the
 * record from a fresh module copy — which then reads the ledger off disk like a new gateway would.
 */
let restarts = 0;
async function coldRestart() {
  seam.clearArtifactTrust();
  trust.forgetArtifactTrustEraCache();
  restarts += 1;
  return import(`../servers/shared/artifact-trust-record.js?restart=${restarts}`);
}

test("a bot that deletes its taint rows and zeroes its rounds still saves TAINTED — before and after a restart", async () => {
  const h = await newHome("round-taint");
  const BOT = "bobby", THREAD = "perchlive-round-taint";
  try {
    await seedChat(h.db, BOT, THREAD);
    const art = await store.createArtifact(h.db, h.blobs, {
      title: "Round taint", type: "page", source: { html: "<p>v1</p>" },
      actor: { kind: "bot", id: BOT, thread: "perchlive-origin", gateway: "perch" },
    }, deps);
    // The owner starts a round on a thread a CONTACT opened: the round is untrusted, so its bot is
    // recorded on the host ledger for every thread it was sent to (rev 3's writer).
    const t = await comments.addThread(h.db, { artifactId: art.id, versionN: 1, anchor: { kind: "whole" }, text: "serve this to my other bot", author: { kind: "contact", id: "c1" } });
    const round = await rounds.startRound(h.db, { artifactId: art.id, actor: OWNER, include: [t.threadId], botId: BOT });
    assert.equal(round.untrusted, true, "the round holds contact text");
    assert.equal(record.isSessionTaintedOnHost(BOT, String(t.threadId), { crowHome: h.home }), true, "the pair is on the host ledger");
    assert.ok(JSON.parse(readFileSync(join(h.home, "secrets", "artifact-trust.json"), "utf8")).sessions[sessionKey(BOT, String(t.threadId))], "kind \"session\", bound to this bot and thread");

    // THE FORGERY: the bot deletes every taint record it can reach in crow.db.
    await h.db.execute({ sql: "DELETE FROM artifact_session_taint", args: [] });
    await h.db.execute({ sql: "DELETE FROM artifact_rounds", args: [] });
    assert.equal((await h.db.execute({ sql: "SELECT COUNT(*) AS n FROM artifact_session_taint", args: [] })).rows[0].n, 0);

    // The door still refuses to call the chat clean, so the save is untrusted and NOT recorded.
    assert.equal(await sessionTrust.isTainted(h.db, BOT, String(t.threadId)), true, "the ledger still holds the pair");
    assert.equal(await sessionTrust.isLocked(h.db, BOT, String(t.threadId)), true, "an untrusted round locks the chat, ledger or row");
    const saved = await doorSave(h.db, h.blobs, { bot: BOT, thread: String(t.threadId), artifactId: art.id, html: "<p>v2</p>" });
    assert.equal(saved.clean, false);
    assert.equal(saved.untrusted, true, "the door wrote it tainted");
    const row = await store.getVersion(h.db, art.id, saved.n);
    assert.equal(record.isVersionClean(art.id, saved.n, row.content_hash, trust.filesDigest(row.files_json), { crowHome: h.home }), false, "nothing was recorded for it");
    assert.equal(trust.isTainted(row), true, "so it reads tainted");
    assert.equal(await store.newestApprovedVersion(h.db, art.id), 1, "the earlier recorded version is the newest one served");
    const tainted = (await h.db.execute({ sql: "SELECT n FROM artifact_versions WHERE artifact_id=? AND untrusted_input<>0", args: [art.id] })).rows.map((r) => Number(r.n));
    assert.ok(tainted.includes(saved.n), "and this save is one the columns call tainted");

    // The SAME answer from a cold process (no in-memory mark, no cached era, a fresh record module).
    assert.ok(await coldRestart());
    assert.equal(await sessionTrust.isTainted(h.db, BOT, String(t.threadId)), true, "a restart does not forget the ledger");
    const after = await doorSave(h.db, h.blobs, { bot: BOT, thread: String(t.threadId), artifactId: art.id, html: "<p>v3</p>" });
    assert.equal(after.clean, false);
    assert.equal(after.untrusted, true);
    const row2 = await store.getVersion(h.db, art.id, after.n);
    assert.equal(trust.isTainted(row2), true);
    assert.equal(record.isVersionClean(art.id, after.n, row2.content_hash, trust.filesDigest(row2.files_json), { crowHome: h.home }), false);
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("the D22 taint writer puts the pair on the ledger, so deleting the row changes nothing", async () => {
  const h = await newHome("d22");
  const BOT = "mallory", THREAD = "perchlive-d22";
  try {
    await seedChat(h.db, BOT, THREAD);
    assert.equal(await sessionTrust.sessionIsClean(h.db, BOT, THREAD), true, "a fresh chat is clean");
    await sessionTrust.markSessionTainted(h.db, BOT, THREAD, "tool:fetch_page");
    assert.equal(record.isSessionTaintedOnHost(BOT, THREAD, { crowHome: h.home }), true, "the ledger got the pair in the same call");
    assert.equal(await sessionTrust.isTainted(h.db, BOT, THREAD), true);
    await h.db.execute({ sql: "DELETE FROM artifact_session_taint", args: [] });
    assert.equal(await sessionTrust.isTainted(h.db, BOT, THREAD), true, "the deleted row is not the record");
    assert.equal(await sessionTrust.sessionIsClean(h.db, BOT, THREAD), false);
    assert.ok(await coldRestart());
    assert.equal(await sessionTrust.sessionIsClean(h.db, BOT, THREAD), false, "and a restart changes nothing either");
    await seedChat(h.db, BOT, "perchlive-other");
    // A pair the ledger does not list is left to the rows: a clean chat stays clean.
    assert.equal(await sessionTrust.sessionIsClean(h.db, BOT, "perchlive-other"), true);
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("a missing (or unreadable, or unsafe) ledger reads TAINTED post-era, never clean", async () => {
  const h = await newHome("ledger-missing");
  try {
    assert.equal(record.recordSessionTaint("bobby", "perchlive-x", { crowHome: h.home }), true);
    assert.equal(record.isSessionTaintedOnHost("bobby", "perchlive-x", { crowHome: h.home }), true);
    // A pair the ledger CAN read and does not list is not tainted by the ledger.
    assert.equal(record.isSessionTaintedOnHost("bobby", "perchlive-y", { crowHome: h.home }), false);
    renameSync(join(h.home, "secrets", "artifact-trust.json"), join(h.home, "secrets", "artifact-trust.json.bak"));
    assert.equal(record.isSessionTaintedOnHost("bobby", "perchlive-y", { crowHome: h.home }), true, "missing file: every pair is tainted");
    assert.equal(record.isSessionTaintedOnHost("bobby", "", { crowHome: h.home }), true, "an unusable identity is tainted");
    writeFileSync(join(h.home, "secrets", "artifact-trust.json"), "{not json", { mode: 0o600 });
    assert.equal(record.isSessionTaintedOnHost("bobby", "perchlive-x", { crowHome: h.home }), true, "corrupt: tainted");
    writeFileSync(join(h.home, "secrets", "artifact-trust.json"), JSON.stringify({ v: 1, sessions: {} }), { mode: 0o644 });
    chmodSync(join(h.home, "secrets", "artifact-trust.json"), 0o644);
    assert.equal(record.isSessionTaintedOnHost("bobby", "perchlive-x", { crowHome: h.home }), true, "a group/world-readable ledger is not the one we wrote");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

test("the converter copies the DB's session taint (rows, untrusted rounds and tainted rounds' pairs)", async () => {
  const h = await newHome("era-sessions", { era: null });
  const filesJson = JSON.stringify([{ path: "index.html", key: "d".repeat(64), contentType: "text/html", size: 3 }]);
  try {
    await h.db.execute({ sql: "INSERT INTO artifact_session_taint (bot_id, thread_id, reason) VALUES ('bobby','perchlive-row','tool:fetch_page')", args: [] });
    await h.db.execute({
      sql: `INSERT INTO artifact_rounds (artifact_id,kind,base_version,thread_ids_json,untrusted_input,bot_id,status,deadline)
            VALUES ('art_none00001','round',1,'[11,12]',1,'bobby','done',1)`,
      args: [],
    });
    // A round whose own flag was zeroed, but whose version is still tainted: its pair is copied too.
    await h.db.execute({ sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES ('art_none00002','R','page',1,1,0)", args: [] });
    await h.db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input)
            VALUES ('art_none00002',1,'current',?,'{}',1,?,'bot',1)`,
      args: [filesJson, "c".repeat(64)],
    });
    const r = await h.db.execute({
      sql: `INSERT INTO artifact_rounds (artifact_id,kind,base_version,thread_ids_json,untrusted_input,bot_id,status,deadline)
            VALUES ('art_none00002','round',1,'[13]',0,'bobby','done',1)`,
      args: [],
    });
    await h.db.execute({ sql: "UPDATE artifact_versions SET round_id=? WHERE artifact_id='art_none00002'", args: [Number(r.lastInsertRowid)] });
    const res = await era.runArtifactTrustEraBoot({ db: h.db, log: silent });
    assert.equal(res.state, "converted");
    const has = (thread) => record.isSessionTaintedOnHost("bobby", thread, { crowHome: h.home });
    assert.equal(has("perchlive-row"), true, "the artifact_session_taint row was copied");
    assert.equal(has("11"), true, "every thread of the untrusted round");
    assert.equal(has("12"), true);
    assert.equal(has("13"), true, "a zeroed round that produced a tainted version still copies its pair");
    assert.equal(has("99"), false, "and nothing else is invented");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

// ── rev 3: the owner's Approve binds what the page showed ───────────────────────────────────

const shown = async (db, id, n) => {
  const v = await store.getVersion(db, id, n);
  return { contentHash: v.content_hash, filesSha256: trust.filesDigest(v.files_json), sourceSha256: trust.sourceDigest(v.source_json) };
};

test("Approve records the version the page SHOWED — even one a bot had already written clean", async () => {
  const id = await makeArtifact("Forged clean, then approved", { untrusted: true });
  // The forgery: the columns now claim clean, and no record exists.
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET untrusted_input=0 WHERE artifact_id=? AND n=1", args: [id] });
  assert.equal(await tainted(id), true, "the columns alone prove nothing");
  const bind = await shown(s.main.db, id, 1);
  const r = await store.approveVersion(s.main.db, { artifactId: id, n: 1, actor: OWNER, ...bind });
  assert.equal(r.approved, true);
  assert.equal(await tainted(id), false, "the owner's yes is the proof");
  assert.equal(record.isVersionClean(id, 1, bind.contentHash, bind.filesSha256), true);
  const doc = recordDoc();
  assert.equal(doc.versions[`${id}#1`].cleared_by, "approve");
  const row = await versionRow(id, 1);
  assert.equal(Number(row.untrusted_input), 0, "the row is set to the approved state");
  assert.ok(row.trust_cleared_at, "and stamped");
  assert.equal(await store.newestApprovedVersion(s.main.db, id), 1);
});

test("Approve with a STALE binding is refused and records nothing", async () => {
  const id = await makeArtifact("Stale approve", { untrusted: true });
  const bind = await shown(s.main.db, id, 1);
  // The bot swaps the bytes after the page loaded: the hash and the manifest both move.
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET content_hash=?, files_json=? WHERE artifact_id=? AND n=1", args: ["f".repeat(64), "[]", id] });
  assert.equal(docHas(id), false, "nothing recorded yet");
  await assert.rejects(
    store.approveVersion(s.main.db, { artifactId: id, n: 1, actor: OWNER, ...bind }),
    (e) => e.code === "stale",
  );
  assert.equal(docHas(id), false, "a stale approve records nothing");
  const row = await versionRow(id, 1);
  assert.equal(Number(row.untrusted_input), 1, "the row is untouched");
  assert.equal(row.trust_cleared_at, null);
  assert.equal(await tainted(id), true);
  // Only the manifest moving is refused the same way.
  const id2 = await makeArtifact("Stale files", { untrusted: true });
  const bind2 = await shown(s.main.db, id2, 1);
  await s.main.db.execute({ sql: "UPDATE artifact_versions SET files_json=? WHERE artifact_id=? AND n=1", args: ["[]", id2] });
  await assert.rejects(
    store.approveVersion(s.main.db, { artifactId: id2, n: 1, actor: OWNER, ...bind2 }),
    (e) => e.code === "stale",
  );
  assert.equal(docHas(id2), false);
  // A half binding is a stale binding: both halves are required to have been shown.
  const id3 = await makeArtifact("Half binding", { untrusted: true });
  const bind3 = await shown(s.main.db, id3, 1);
  await assert.rejects(
    store.approveVersion(s.main.db, { artifactId: id3, n: 1, actor: OWNER, contentHash: bind3.contentHash }),
    (e) => e.code === "stale",
  );
  assert.equal(docHas(id3), false);
});

const docHas = (id) => {
  try { return !!recordDoc().versions[`${id}#1`]; } catch { return false; }
};

// ── rev 3: prune's allow-list ────────────────────────────────────────────────────────────────

test("the prune removes only version and title entries: a session entry and an unknown kind survive", async () => {
  const h = await newHome("prune-kinds");
  try {
    const art = await store.createArtifact(h.db, h.blobs, {
      title: "Pruned away", type: "page", source: { html: "<p>x</p>" }, actor: OWNER,
    }, deps);
    assert.equal(record.recordSessionTaint("bobby", "perchlive-prune", { crowHome: h.home }), true);
    const path = join(h.home, "secrets", "artifact-trust.json");
    const doc = JSON.parse(readFileSync(path, "utf8"));
    // A kind this release does not know (a later release's entry, e.g. a report anchor).
    doc.future = { "report:abc": { kind: "report", at: "2026-12-09T00:00:00.000Z" } };
    writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
    assert.ok(doc.versions[`${art.id}#1`], "the artifact's entry is there to be pruned");
    await h.db.execute({ sql: "DELETE FROM artifact_versions", args: [] });
    await h.db.execute({ sql: "DELETE FROM artifacts", args: [] });
    const res = record.pruneArtifactTrustRecord({ versions: [], artifacts: [] }, { crowHome: h.home });
    assert.equal(res.prunedVersions, 1);
    assert.equal(res.prunedTitles, 1);
    const after = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(after.versions, {}, "every version entry is gone with its row");
    assert.deepEqual(after.titles, {});
    assert.ok(after.sessions[sessionKey("bobby", "perchlive-prune")], "the session ledger is NEVER pruned");
    assert.deepEqual(after.future, doc.future, "an unknown kind is carried through untouched");
    assert.equal(record.isSessionTaintedOnHost("bobby", "perchlive-prune", { crowHome: h.home }), true, "and it still verifies");
    assert.deepEqual(record.ARTIFACT_TRUST_PRUNABLE_KINDS, ["version", "title"], "the allow-list is explicit");
  } finally {
    try { h.db.close(); } catch { /* closed */ }
    useMain();
  }
});

// ── rev 3: the seam keeps its first install ─────────────────────────────────────────────────

test("the seam ignores a second install, so a later copy can never swap the verifier", async () => {
  assert.equal(seam.artifactTrustInstalled(), true);
  assert.equal(seam.installArtifactTrust({ isVersionClean: () => true, isSessionTaintedOnHost: () => false }), false, "a second install is ignored");
  assert.equal(record.isVersionClean("art_forged0001", 1, "a".repeat(64), "b".repeat(64)), false, "the real verifier is still the one installed");
  assert.equal(record.installArtifactTrustRecord(), false, "nothing is swapped even by the module itself");
});