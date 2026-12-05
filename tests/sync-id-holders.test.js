/**
 * S28 round 2 — the repair CLI's holder scan compares DEVICE and INODE, not paths.
 *
 * `--fix` must not write to a database another process has open. Comparing the
 * path of each `/proc/<pid>/fd` target with the database's path misses every
 * alias of the same file — a hard link, a bind-mounted copy, a descriptor whose
 * target already shows "(deleted)" — which is exactly the case a running Crow
 * (or a second one started from another CROW_HOME) can present. So `holderScan`
 * stats each open descriptor and compares (st_dev, st_ino) with the database,
 * its -wal and its -shm.
 *
 * Pinned here:
 *   - a process holding the file through a HARD LINK (a different path, the same
 *     inode) is found;
 *   - a process holding a COPY (a different inode under a familiar name) is not.
 *
 * The --fix refusal itself (and the 0600 backup) is pinned end-to-end in
 * tests/sync-id-bound.test.js; this file pins the scan directly, because the
 * decision has to hold even where a spawned child cannot be observed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holderScan } from "../scripts/cli/sync-id-repair.mjs";

const requireFromHere = createRequire(import.meta.url);

/** A throwaway instance database (real init-db.js schema) in a tmp dir. */
function freshDb(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir },
    stdio: "pipe",
  });
  return { dir, path: join(dir, "crow.db") };
}

/**
 * Start a child that opens `file` as a SQLite database and keeps it open. The
 * handle is kept in a module-level binding on purpose: a temporary Database is
 * collectable, and a collected handle closes the file (the child would hold
 * nothing, which is how this test's first draft lied to itself).
 */
function holdOpen(dir, file) {
  const script = join(dir, "hold-open.cjs");
  writeFileSync(script, [
    "const Database = require(process.argv[2]);",
    "const db = new Database(process.argv[3]);",
    "db.prepare('SELECT 1 AS one').get();",
    "process.stdout.write('holding\\n');",
    "setInterval(() => db.prepare('SELECT 1 AS one').get(), 1000);",
    "",
  ].join("\n"));
  const child = spawn(process.execPath, [script, requireFromHere.resolve("better-sqlite3"), file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the holder process never signalled readiness")), 30_000);
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      if (!buf.includes("holding")) return;
      clearTimeout(timer);
      resolve(child);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the holder process exited early (${code})`));
    });
  });
}

test("holderScan finds a holder through a HARD LINK (same inode, different path)", async () => {
  const d = freshDb("crow-sync-id-scan-link-");
  let child = null;
  try {
    const hardLink = join(d.dir, "a-completely-different-name.db");
    linkSync(d.path, hardLink);
    child = await holdOpen(d.dir, hardLink);
    const scan = holderScan(d.path);
    assert.ok(scan, "the host gives a way to tell");
    assert.deepEqual(scan.holders.map((h) => h.pid), [child.pid], "the holder is named, though its path is not the database's");
  } finally {
    try { child?.kill("SIGKILL"); } catch { /* already gone */ }
    rmSync(d.dir, { recursive: true, force: true });
  }
});

test("holderScan does not report a holder of a COPY (a different inode under a familiar name)", async () => {
  const d = freshDb("crow-sync-id-scan-copy-");
  let child = null;
  let copyDir = null;
  try {
    copyDir = mkdtempSync(join(tmpdir(), "crow-sync-id-scan-copy-src-"));
    const copy = join(copyDir, "crow.db");
    copyFileSync(d.path, copy);
    child = await holdOpen(copyDir, copy);
    const scan = holderScan(d.path);
    assert.ok(scan, "the host gives a way to tell");
    assert.equal(scan.holders.some((h) => h.pid === child.pid), false, "a different file is not this database");
  } finally {
    try { child?.kill("SIGKILL"); } catch { /* already gone */ }
    if (copyDir) rmSync(copyDir, { recursive: true, force: true });
    rmSync(d.dir, { recursive: true, force: true });
  }
});