/**
 * storage-reference-id-polymorphic — `storage_files.reference_id` is ONE
 * polymorphic key interpreted by `reference_type` (scripts/init-db.js):
 *
 *   - `research_source` / `research_note` / `blog_post` / `message` → an integer
 *     row id;
 *   - Studio's `studio_song` / `studio_sample` → a UUID TEXT (song ids are
 *     `randomUUID()`; `bundles/studio/server/render.js` files a render that way).
 *
 * The column keeps its `INTEGER` affinity, and that is exactly why this is worth
 * pinning: SQLite only converts text that LOOKS like a number, so a UUID in an
 * INTEGER-affinity column is stored as TEXT. One lookup (`WHERE reference_type =
 * ? AND reference_id = ?`) therefore serves both kinds only as long as a reader
 * compares by EQUALITY with the stored value and never coerces with `Number()` —
 * `Number("0b7c2f6e-…")` is NaN, and NaN matches no row.
 *
 * Harness: a real `scripts/init-db.js` crow.db in its own temp dir, so the
 * schema under test is the shipped one, not a fixture copied beside it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");

/** A Studio song id: what `createSongRow` mints (randomUUID), not a row integer. */
const SONG_ID = "0b7c2f6e-4a1d-4f3b-9d2e-6a5c8f1b0e77";
/** A `research_sources` row id. */
const SOURCE_ID = 42;

/** A fresh crow.db built by the real init-db, in its own temp dir. */
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "storage-ref-id-"));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir },
    stdio: "pipe",
    cwd: REPO,
  });
  const db = createClient({ url: "file:" + join(dir, "crow.db") });
  return {
    db,
    cleanup() {
      try { db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** File one object under a (reference_type, reference_id) pair, as the writers do. */
async function fileObject(db, { key, referenceType, referenceId }) {
  await db.execute({
    sql: `INSERT INTO storage_files
            (s3_key, original_name, mime_type, size_bytes, bucket, reference_type, reference_id)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [key, key.split("/").pop(), "application/octet-stream", 1234, "crow-files", referenceType, referenceId],
  });
}

/** One row's stored value and SQLite's own view of its type. */
async function storedReference(db, key) {
  const { rows } = await db.execute({
    sql: "SELECT reference_type, reference_id, typeof(reference_id) AS storage_class FROM storage_files WHERE s3_key = ?",
    args: [key],
  });
  return rows[0];
}

/** The rows a polymorphic lookup reaches. */
async function lookup(db, referenceType, referenceId) {
  const { rows } = await db.execute({
    sql: "SELECT s3_key FROM storage_files WHERE reference_type = ? AND reference_id = ?",
    args: [referenceType, referenceId],
  });
  return rows.map((row) => row.s3_key);
}

test("a UUID reference_id stays TEXT while an integer one round-trips as an integer", async () => {
  const f = freshDb();
  try {
    const { db } = f;

    // The declared affinity is INTEGER and stays that way — the Studio kinds ride
    // in it as TEXT. Changing this to TEXT would silently retype every
    // research_source / blog_post key, so pin it.
    const { rows: cols } = await db.execute("PRAGMA table_info(storage_files)");
    const column = cols.find((c) => c.name === "reference_id");
    assert.ok(column, "storage_files.reference_id exists");
    assert.equal(String(column.type || "").toUpperCase(), "INTEGER", "the column keeps its INTEGER affinity");

    await fileObject(db, { key: "studio/song/one.wav", referenceType: "studio_song", referenceId: SONG_ID });
    await fileObject(db, { key: "sources/42.txt", referenceType: "research_source", referenceId: SOURCE_ID });

    const song = await storedReference(db, "studio/song/one.wav");
    const source = await storedReference(db, "sources/42.txt");

    // What the driver hands a reader: a string and a number.
    assert.equal(typeof song.reference_id, "string", "a Studio song's UUID comes back as a string");
    assert.equal(song.reference_id, SONG_ID, "...unchanged, not truncated or coerced");
    assert.equal(typeof source.reference_id, "number", "a research source's id comes back as a number");
    assert.equal(source.reference_id, SOURCE_ID);

    // ...which is what SQLite itself stores, despite the INTEGER affinity.
    assert.equal(song.storage_class, "text", "the UUID is stored as TEXT");
    assert.equal(source.storage_class, "integer", "the row id is stored as INTEGER");

    // The hazard the comment at the column warns about: coercing the stored
    // value with Number() throws a UUID away, and NaN matches nothing.
    assert.ok(Number.isNaN(Number(song.reference_id)), "Number() on a UUID is NaN — never coerce");
  } finally {
    f.cleanup();
  }
});

test("one equality lookup serves both kinds, and each finds only its own row", async () => {
  const f = freshDb();
  try {
    const { db } = f;
    await fileObject(db, { key: "studio/song/one.wav", referenceType: "studio_song", referenceId: SONG_ID });
    await fileObject(db, { key: "sources/42.txt", referenceType: "research_source", referenceId: SOURCE_ID });

    assert.deepEqual(await lookup(db, "studio_song", SONG_ID), ["studio/song/one.wav"], "the UUID lookup finds the Studio row");
    assert.deepEqual(await lookup(db, "research_source", SOURCE_ID), ["sources/42.txt"], "the integer lookup finds the source row");

    // Equality is exact in both directions: neither key is reachable under the other's type.
    assert.deepEqual(await lookup(db, "studio_song", SOURCE_ID), [], "an integer finds no Studio row");
    assert.deepEqual(await lookup(db, "research_source", SONG_ID), [], "a UUID finds no source row");

    // The index the schema creates for this lookup answers with the query.
    const { rows: plan } = await db.execute({
      sql: "EXPLAIN QUERY PLAN SELECT s3_key FROM storage_files WHERE reference_type = ? AND reference_id = ?",
      args: ["studio_song", SONG_ID],
    });
    const detail = plan.map((row) => String(row.detail ?? "")).join(" ");
    assert.match(detail, /idx_storage_files_ref/, "the (reference_type, reference_id) index serves the lookup");
  } finally {
    f.cleanup();
  }
});