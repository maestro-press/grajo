/**
 * F1 completion — the repair path for a seeded mark that sits below a planted near-ceiling row.
 *
 * With the seed now ignoring a row above `SYNC_ID_NEAR_CAP` (2^39) the owner's allocator keeps
 * working, but the planted row is still in the table, and its number is not one the owner can ever
 * use: the window above the mark stops at `hw + 1000`. So the owner needs a deliberate way to remove
 * such rows. That is
 *
 *   node scripts/cli/sync-id-repair.mjs --fix <table> --remove-rows-above <n> [--from-peer <id>] [--yes <count>]
 *
 * Pinned here:
 *   - `<n>` below 2^39 is refused: this never touches ordinary data;
 *   - `--from-peer` is refused on a table with no `instance_id` column (only `memories` has one), and
 *     restricts the removal to rows that carry that origin;
 *   - without `--yes` it is a DRY LISTING: id, origin instance, created_at and the count, never the
 *     row's content — and it writes nothing (no backup, no deletion, the sequence untouched);
 *   - `--yes <count>` is refused unless it equals the listed count;
 *   - with a matching count: the same safety rails as the existing `--fix` (holder scan, a verified
 *     0600 backup first), the rows are deleted in ONE transaction, `sqlite_sequence` is set to the
 *     largest id that remains (the row is dropped when the table is empty), and the ledger's
 *     `hw.<table>` mark is NOT touched (raising it is `--raise-hw`'s job, never a removal's);
 *   - memories' FTS index stays consistent through the delete triggers.
 *
 * Own scratch db + Crow home per test; never the real ~/.crow.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Database from "better-sqlite3";
import { SYNC_ID_NEAR_CAP } from "../servers/sharing/sync-id-bound.js";

const NEAR_CAP = SYNC_ID_NEAR_CAP;
const CEILING = 2 ** 40;
const NOTICE = "The removed numbers can be used again here; if a paired device still holds those items, it may send them back.";

/** A throwaway instance database (the real init-db.js schema) plus a scratch Crow home. */
function freshDb(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = join(dir, "home");
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_HOME: home },
    stdio: "pipe",
  });
  return { dir, home, path: join(dir, "crow.db") };
}

/** The ledger (host file, outside crow.db) the removal must never touch. */
function ledger(home, hw) {
  const secrets = join(home, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  chmodSync(secrets, 0o700);
  const path = join(secrets, "sync-outbox-generations.json");
  writeFileSync(path, JSON.stringify({
    v: 1, next: 0, entries: {}, hw, window_set: {}, updated_at: new Date().toISOString(),
  }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, ["scripts/cli/sync-id-repair.mjs", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

const backups = (dir) => readdirSync(dir).filter((f) => f.includes("sync-id-repair") && f.endsWith(".db"));

/** Plant a memory at an explicit id (the shape a peer's row or a bot's direct write has). */
function plantMemory(raw, { id, content, instance = null }) {
  raw.prepare("INSERT INTO memories (id, category, content, importance, instance_id) VALUES (?, 'general', ?, 5, ?)")
    .run(id, content, instance);
}

// ── the refusal rails ───────────────────────────────────────────────────────

test("--remove-rows-above below 2^39 is refused: this never touches ordinary data", () => {
  const d = freshDb("crow-sync-repair-above-low-");
  try {
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'one')").run();
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'two')").run();
    raw.close();

    const out = runCli(["--fix", "memories", "--remove-rows-above", "3000", "--db", d.path], { CROW_HOME: d.home });
    assert.notEqual(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout + out.stderr, /2\^39/, "the refusal names the near-cap mark");
    assert.equal(backups(d.dir).length, 0, "nothing is even backed up");

    const after = new Database(d.path, { readonly: true });
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memories").get().n, 2, "no ordinary row is touched");
    after.close();
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

test("--from-peer is refused on a table with no instance_id column", () => {
  const d = freshDb("crow-sync-repair-above-nopeer-");
  try {
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO research_notes (content) VALUES ('a note')").run();
    raw.close();

    const out = runCli([
      "--fix", "research_notes", "--remove-rows-above", String(NEAR_CAP), "--from-peer", "peer-a",
      "--yes", "1", "--force-unverified-holders", "--db", d.path,
    ], { CROW_HOME: d.home });
    assert.notEqual(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout + out.stderr, /instance_id/, "the refusal names the missing column");
    assert.equal(backups(d.dir).length, 0);

    const after = new Database(d.path, { readonly: true });
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM research_notes").get().n, 1);
    after.close();
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

// ── the dry listing ─────────────────────────────────────────────────────────

test("without --yes it lists what it would delete (never the content) and writes nothing", () => {
  const d = freshDb("crow-sync-repair-above-dry-");
  try {
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'an ordinary row')").run();
    plantMemory(raw, { id: NEAR_CAP + 3, content: "SECRET-PLANT-CONTENT-ALPHA", instance: "peer-a-0001" });
    plantMemory(raw, { id: CEILING - 1, content: "SECRET-PLANT-CONTENT-BETA" });
    raw.close();

    const out = runCli(["--fix", "memories", "--remove-rows-above", String(NEAR_CAP), "--db", d.path],
      { CROW_HOME: d.home });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, new RegExp(`\\b${NEAR_CAP + 3}\\b`), "the first id is listed");
    assert.match(out.stdout, new RegExp(`\\b${CEILING - 1}\\b`), "the second id is listed");
    assert.match(out.stdout, /peer-a-0001/, "the origin instance is listed where the table has one");
    assert.match(out.stdout, /\b2\b/, "the count is printed");
    assert.ok(!out.stdout.includes("SECRET-PLANT-CONTENT"), "never the row's content");
    assert.equal(backups(d.dir).length, 0, "a dry run writes no backup");

    const after = new Database(d.path, { readonly: true });
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memories").get().n, 3, "nothing was deleted");
    assert.equal(String(after.prepare("SELECT CAST(seq AS TEXT) AS s FROM sqlite_sequence WHERE name='memories'").get().s),
      String(CEILING - 1), "the sequence is untouched");
    after.close();
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

test("a --yes count that does not match the listing is refused, and nothing is removed", () => {
  const d = freshDb("crow-sync-repair-above-count-");
  try {
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'an ordinary row')").run();
    plantMemory(raw, { id: NEAR_CAP + 3, content: "planted one" });
    plantMemory(raw, { id: NEAR_CAP + 4, content: "planted two" });
    raw.close();

    const out = runCli([
      "--fix", "memories", "--remove-rows-above", String(NEAR_CAP), "--yes", "5",
      "--force-unverified-holders", "--db", d.path,
    ], { CROW_HOME: d.home });
    assert.notEqual(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout + out.stderr, /\b2\b/, "the refusal names the count it would remove");
    assert.equal(backups(d.dir).length, 0);

    const after = new Database(d.path, { readonly: true });
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memories").get().n, 3, "nothing was deleted");
    after.close();
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

// ── the real removal ────────────────────────────────────────────────────────

test("a matching --yes removes the rows after a verified 0600 backup, resets the sequence, leaves hw alone", () => {
  const d = freshDb("crow-sync-repair-above-real-");
  try {
    const ledgerPath = ledger(d.home, { memories: 500 });
    const ledgerBefore = readFileSync(ledgerPath);

    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'keep-one')").run(); // id 1
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'keep-two')").run(); // id 2
    plantMemory(raw, { id: NEAR_CAP + 1, content: "plantednearcaptoken one" });
    plantMemory(raw, { id: CEILING - 1, content: "plantednearcaptoken two" });
    // A second table whose ONLY row is above the mark: the sequence row goes away with it.
    raw.prepare(`INSERT INTO relay_config (id, relay_url, relay_type) VALUES (?, 'wss://peer.example', 'nostr')`)
      .run(NEAR_CAP + 2);
    raw.close();

    const out = runCli([
      "--fix", "memories", "--remove-rows-above", String(NEAR_CAP), "--yes", "2",
      "--force-unverified-holders", "--db", d.path,
    ], { CROW_HOME: d.home });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.ok(out.stdout.includes(NOTICE), `the guidance line is printed once: ${out.stdout}`);

    const files = backups(d.dir);
    assert.equal(files.length, 1, "one backup written");
    assert.equal(statSync(join(d.dir, files[0])).mode & 0o777, 0o600, "the backup is created 0600");
    const bak = new Database(join(d.dir, files[0]), { readonly: true });
    assert.equal(bak.prepare("SELECT COUNT(*) AS n FROM memories WHERE content LIKE 'plantednearcaptoken%'").get().n, 2,
      "the backup holds the removed rows");
    bak.close();

    const after = new Database(d.path);
    assert.deepEqual(after.prepare("SELECT id FROM memories ORDER BY id").all().map((r) => Number(r.id)), [1, 2],
      "only the rows above the number are gone");
    assert.equal(String(after.prepare("SELECT CAST(seq AS TEXT) AS s FROM sqlite_sequence WHERE name='memories'").get().s),
      "2", "sqlite_sequence follows the rows that remain");
    // The FTS index is maintained by the delete trigger: its own integrity check passes, the removed
    // text is gone from it and the kept text is still found.
    assert.doesNotThrow(() => after.prepare("INSERT INTO memories_fts(memories_fts) VALUES ('integrity-check')").run());
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH 'plantednearcaptoken'").get().n, 0);
    assert.equal(after.prepare("SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH 'keep'").get().n, 2);
    after.close();

    // The rows can be inserted again — that is the whole point of resetting the sequence.
    const reuse = new Database(d.path);
    const r = reuse.prepare("INSERT INTO memories (category, content) VALUES ('general', 'after the repair')").run();
    assert.equal(Number(r.lastInsertRowid), 3, "the next ordinary id is free again");
    reuse.close();

    // The ledger is the owner's, never the removal's: raising a mark is --raise-hw's job.
    assert.deepEqual(readFileSync(ledgerPath), ledgerBefore, "the ledger file is byte-identical");
    assert.equal(JSON.parse(readFileSync(ledgerPath, "utf8")).hw.memories, 500, "hw.<table> is untouched");

    // A table whose every row was above the mark: the sequence row is dropped, not left at 0.
    const out2 = runCli([
      "--fix", "relay_config", "--remove-rows-above", String(NEAR_CAP), "--yes", "1",
      "--force-unverified-holders", "--db", d.path,
    ], { CROW_HOME: d.home });
    assert.equal(out2.status, 0, out2.stdout + out2.stderr);
    const empty = new Database(d.path, { readonly: true });
    assert.equal(empty.prepare("SELECT COUNT(*) AS n FROM relay_config").get().n, 0, "the poisoned row is gone");
    assert.equal(empty.prepare("SELECT COUNT(*) AS n FROM sqlite_sequence WHERE name = 'relay_config'").get().n, 0,
      "an empty table has no sequence row");
    empty.close();
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});

// ── the origin filter ───────────────────────────────────────────────────────

test("--from-peer restricts the listing and the removal to rows carrying that origin", () => {
  const d = freshDb("crow-sync-repair-above-peer-");
  try {
    ledger(d.home, { memories: 500 });
    const raw = new Database(d.path);
    raw.prepare("INSERT INTO memories (category, content) VALUES ('general', 'an ordinary row')").run(); // id 1
    plantMemory(raw, { id: NEAR_CAP + 1, content: "from peer A", instance: "peer-a-0001" });
    plantMemory(raw, { id: NEAR_CAP + 2, content: "from peer B", instance: "peer-b-0002" });
    plantMemory(raw, { id: NEAR_CAP + 3, content: "from nowhere", instance: null });
    raw.close();

    const dry = runCli([
      "--fix", "memories", "--remove-rows-above", String(NEAR_CAP), "--from-peer", "peer-a-0001", "--db", d.path,
    ], { CROW_HOME: d.home });
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, new RegExp(`\\b${NEAR_CAP + 1}\\b`), "the peer's row is listed");
    assert.ok(!dry.stdout.includes(String(NEAR_CAP + 2)), "another peer's row is not listed");
    assert.ok(!dry.stdout.includes(String(NEAR_CAP + 3)), "a row with no origin is not listed");
    assert.match(dry.stdout, /\b1\b/, "the count is that peer's rows only");

    const out = runCli([
      "--fix", "memories", "--remove-rows-above", String(NEAR_CAP), "--from-peer", "peer-a-0001",
      "--yes", "1", "--force-unverified-holders", "--db", d.path,
    ], { CROW_HOME: d.home });
    assert.equal(out.status, 0, out.stdout + out.stderr);

    const after = new Database(d.path, { readonly: true });
    assert.deepEqual(
      after.prepare("SELECT id FROM memories ORDER BY id").all().map((r) => Number(r.id)),
      [1, NEAR_CAP + 2, NEAR_CAP + 3],
      "only the named peer's row is removed",
    );
    assert.equal(String(after.prepare("SELECT CAST(seq AS TEXT) AS s FROM sqlite_sequence WHERE name='memories'").get().s),
      String(NEAR_CAP + 3), "the sequence follows the largest remaining id");
    after.close();
  } finally {
    rmSync(d.dir, { recursive: true, force: true });
  }
});