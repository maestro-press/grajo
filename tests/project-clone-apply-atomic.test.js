/**
 * applyProjectCloneBundle is all-or-nothing (issue #84): a failure partway through the
 * project row, owner member, sources, notes and audit entries leaves NOTHING of that apply
 * behind, and the error reaches the caller.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "../node_modules/better-sqlite3/lib/index.js";
import { createDbClient } from "../servers/db.js";
import { createCloneBundleHelpers } from "../servers/sharing/clone-bundle.js";

const dir = mkdtempSync(join(tmpdir(), "ps-clone-atomic-"));
execFileSync(process.execPath, ["scripts/init-db.js"], {
  env: { ...process.env, CROW_DATA_DIR: dir },
  stdio: "pipe",
});
process.env.CROW_DB_PATH = join(dir, "crow.db");

const rawDb = new Database(join(dir, "crow.db"));
after(() => {
  rawDb.close();
  rmSync(dir, { recursive: true, force: true });
});

// The ctx.db of the gateway: a real client (it exposes dbPath, which the apply uses to open its
// own dedicated connection to the same file).
const mainDb = createDbClient(join(dir, "crow.db"));
after(() => mainDb.close());

// A real DB-level failure at a chosen note (stand-in for a constraint or disk error).
rawDb.exec(`CREATE TRIGGER atomic_test_boom BEFORE INSERT ON research_notes WHEN NEW.title = 'boom'
            BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`);
rawDb.exec(`CREATE TRIGGER atomic_test_boom_src BEFORE INSERT ON research_sources WHEN NEW.title = 'boom'
            BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`);
rawDb.exec(`CREATE TRIGGER atomic_test_boom_aud BEFORE INSERT ON project_audit_log WHEN NEW.action = 'boom'
            BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`);

const count = (t) => rawDb.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
const snapshot = () => ({
  ps: count("project_spaces"), pm: count("project_members"), src: count("research_sources"),
  notes: count("research_notes"), audit: count("project_audit_log"),
});

function bundle(failAt = null) {
  const b = {
    bundle_version: 1,
    project: { name: "Atomic Apply Test", type: "general" },
    origin_instance_id: "origin-x",
    snapshot_at: new Date().toISOString(),
    sources: [1, 2, 3].map((i) => ({ id: i, title: `S${i}`, source_type: "other" })),
    notes: [1, 2, 3].map((i) => ({ id: i, source_id: i, title: `N${i}`, content: "c" })),
    audit_log: [{ action: "a1" }, { action: "a2" }],
  };
  if (failAt === "source") b.sources[1].title = "boom";
  if (failAt === "note") b.notes[2].title = "boom";
  if (failAt === "audit") b.audit_log[0].action = "boom";
  return b;
}

test("atomic apply: a concurrent write on the same connection is never rolled back", async () => {
  mainDb.execute("CREATE TABLE IF NOT EXISTS atomic_probe (v TEXT)");
  const before = snapshot();
  const { applyProjectCloneBundle } = createCloneBundleHelpers({ db: mainDb });
  const writes = [];
  const outcome = applyProjectCloneBundle(bundle("note"), null).then(() => null, (e) => e);
  for (let i = 0; i < 5; i++) {
    writes.push(mainDb.execute({ sql: "INSERT INTO atomic_probe (v) VALUES (?)", args: [`w${i}`] }));
    await new Promise((r) => setImmediate(r));
  }
  assert.match(String((await outcome)?.message), /injected insert failure/);
  await Promise.all(writes);
  assert.equal(rawDb.prepare("SELECT COUNT(*) n FROM atomic_probe").get().n, 5, "every concurrent write survived the failed apply");
  assert.equal(rawDb.inTransaction, false);
  assert.deepEqual(snapshot(), before);
});

test("atomic apply: the connection is not left in a transaction after a failure", async () => {
  const { applyProjectCloneBundle } = createCloneBundleHelpers({ db: mainDb });
  await assert.rejects(() => applyProjectCloneBundle(bundle("source"), null), /injected insert failure/);
  assert.equal(rawDb.inTransaction, false);
  // and the next ordinary transaction on that connection starts cleanly
  await mainDb.execute("BEGIN IMMEDIATE");
  await mainDb.execute("ROLLBACK");
});

test("atomic apply: owner member insert failure rolls back the project row", async () => {
  rawDb.exec(`CREATE TRIGGER IF NOT EXISTS atomic_test_boom_pm BEFORE INSERT ON project_members WHEN NEW.granted_by_contact_id = -777
              BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`);
  const before = snapshot();
  const { applyProjectCloneBundle } = createCloneBundleHelpers({ db: mainDb });
  await assert.rejects(() => applyProjectCloneBundle(bundle(), -777), /injected insert failure/);
  assert.deepEqual(snapshot(), before);
});

test("atomic apply: two concurrent applies of one bundle get distinct slugs and both succeed", async () => {
  const { applyProjectCloneBundle } = createCloneBundleHelpers({ db: mainDb });
  const [a, b] = await Promise.all([applyProjectCloneBundle(bundle(), null), applyProjectCloneBundle(bundle(), null)]);
  assert.notEqual(a.slug, b.slug);
  assert.notEqual(a.project_id, b.project_id);
  // a slug already taken is skipped inside the transaction
  const c = await applyProjectCloneBundle(bundle(), null);
  assert.ok(![a.slug, b.slug].includes(c.slug));
});

for (const [label, failAt] of [
  ["2nd source insert", "source"],
  ["3rd note insert", "note"],
  ["1st audit insert", "audit"],
]) {
  test(`atomic apply: failure at the ${label} leaves no rows and propagates`, async () => {
    const before = snapshot();
    const { applyProjectCloneBundle } = createCloneBundleHelpers({ db: mainDb });
    await assert.rejects(() => applyProjectCloneBundle(bundle(failAt), null), /injected insert failure/);
    assert.deepEqual(snapshot(), before);
    assert.equal(rawDb.inTransaction, false, "no transaction left open");
    // nothing from a failed apply exists on disk either: the folder is only made after COMMIT
  });
}

test("atomic apply: success writes the project, owner, sources, notes and audit", async () => {
  const before = snapshot();
  const { applyProjectCloneBundle } = createCloneBundleHelpers({ db: mainDb });
  const r = await applyProjectCloneBundle(bundle(), null);
  assert.match(r.slug, /^atomic-apply-test-clone-\d+$/);
  assert.equal(r.sources_imported, 3);
  assert.equal(r.notes_imported, 3);
  assert.equal(r.audit_imported, 2);
  const after = snapshot();
  assert.equal(after.ps, before.ps + 1);
  assert.equal(after.pm, before.pm + 1);
  assert.equal(after.src, before.src + 3);
  assert.equal(after.notes, before.notes + 3);
  assert.equal(after.audit, before.audit + 3); // 2 carried + share.received
  assert.equal(rawDb.inTransaction, false);
});
