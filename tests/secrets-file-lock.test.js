// The cross-process lock beside a secrets ledger (servers/shared/secrets-file-lock.js): a lock whose
// content is not there yet is never stolen while it is fresh, and a stale one is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { withSecretsFileLock } = await import("../servers/shared/secrets-file-lock.js");

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "secrets-lock-"));
  return { dir, ledger: join(dir, "ledger.json"), lock: join(dir, "ledger.json.lock") };
}

test("an empty lock file that was just made is not stolen", async () => {
  const { dir, ledger, lock } = scratch();
  writeFileSync(lock, "", { mode: 0o600 });
  let ran = false;
  await assert.rejects(
    withSecretsFileLock(ledger, async () => { ran = true; }, { waitMs: 300 }),
    (err) => err.code === "lock_timeout",
  );
  assert.equal(ran, false);
  assert.equal(existsSync(lock), true, "the holder's lock is still there");
  rmSync(dir, { recursive: true, force: true });
});

test("an unparsable lock older than the stale age is taken over", async () => {
  const { dir, ledger, lock } = scratch();
  writeFileSync(lock, "{half", { mode: 0o600 });
  const old = (Date.now() - 60 * 1000) / 1000;
  utimesSync(lock, old, old);
  let ran = false;
  await withSecretsFileLock(ledger, async () => { ran = true; }, { waitMs: 300 });
  assert.equal(ran, true);
  assert.equal(existsSync(lock), false, "released after use");
  rmSync(dir, { recursive: true, force: true });
});

test("a lock held by a dead pid is taken over; one held by this live process is not", async () => {
  const { dir, ledger, lock } = scratch();
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), token: "a".repeat(32) }), { mode: 0o600 });
  let ran = false;
  await withSecretsFileLock(ledger, async () => { ran = true; }, { waitMs: 300 });
  assert.equal(ran, true, "dead holder");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "b".repeat(32) }), { mode: 0o600 });
  await assert.rejects(withSecretsFileLock(ledger, async () => {}, { waitMs: 200 }), (err) => err.code === "lock_timeout");
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "b".repeat(32), "the live holder's lock is untouched");
  rmSync(dir, { recursive: true, force: true });
});

test("the lock file is created with its content already in it", async () => {
  const { dir, ledger, lock } = scratch();
  await withSecretsFileLock(ledger, async () => {
    const held = JSON.parse(readFileSync(lock, "utf8"));
    assert.equal(held.pid, process.pid);
    assert.match(held.token, /^[0-9a-f]{32}$/);
  });
  rmSync(dir, { recursive: true, force: true });
});
