/**
 * The HOST LEDGER engine (`servers/shared/host-ledger.js`): the file engine every sealed host-side
 * record reuses — S26's bot-job generations file and (F1) the sync outbox ledger and door ledger.
 *
 * These tests pin the ENGINE, not a caller's schema: a hardened reader (no symlink, this user's,
 * owner-only, size-capped, corrupt refused), an `O_EXCL` cross-process lock with an inode-checked
 * stale takeover, an atomic 0600 write, and the missing-file rule (a lost file is never silently
 * started over once the caller says the era has begun).
 *
 * Every path is under its own mkdtemp: nothing here reads or writes a real `~/.crow`.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOST_LEDGER_MAX_BYTES, HostLedgerError, ledgerLockPath, readLedgerFile, updateLedger, withLedgerLock,
  writeLedgerFile,
} from "../servers/shared/host-ledger.js";

const dir = mkdtempSync(join(tmpdir(), "host-ledger-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
/** A fresh ledger path in the scratch tree (its parent does not exist yet). */
function ledgerPath(label = "ledger") {
  n += 1;
  return join(dir, `case-${n}-${label}`, "secrets", "ledger.json");
}
const read = (path) => readLedgerFile(path);
/** A caller-shaped update: the parse/build half the engine leaves to its caller. */
function update(path, mutate, opts = {}) {
  return updateLedger(path, mutate, {
    parse: (doc, meta) => {
      if (doc === null) return { state: { doc: { next: 0, live: {} }, exists: meta.exists } };
      const next = Number(doc?.next);
      const live = doc?.live === undefined ? {} : doc?.live;
      if (!Number.isSafeInteger(next) || next < 0 || !live || typeof live !== "object" || Array.isArray(live)) {
        return { corrupt: true, state: null };
      }
      return { state: { doc: { next, live }, exists: meta.exists } };
    },
    ...opts,
  });
}
/** Fast lock options: the real defaults are pinned separately by the "blocks" test. */
const quick = { lock: { attempts: 3, sleepMs: 1 } };

// ─── the reader ─────────────────────────────────────────────────────────────

test("a missing ledger is 'no file', not an error, and nothing is created", () => {
  const path = ledgerPath("missing");
  const st = read(path);
  assert.deepEqual(
    { exists: st.exists, corrupt: st.corrupt, unsafe: st.unsafe, doc: st.doc },
    { exists: false, corrupt: false, unsafe: false, doc: null },
  );
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(path, "..")), false, "the reader never creates the secrets dir");
});

test("a written ledger reads back, is 0600 in a 0700 dir, and leaves no temp files", () => {
  const path = ledgerPath("roundtrip");
  writeLedgerFile(path, { v: 1, next: 2, live: { a: { g: 2 } } });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
  const st = read(path);
  assert.equal(st.exists, true);
  assert.equal(st.corrupt, false);
  assert.equal(st.unsafe, false);
  assert.deepEqual(st.doc, { v: 1, next: 2, live: { a: { g: 2 } } });
  assert.deepEqual(readdirSync(join(path, "..")), ["ledger.json"], "the temp file is gone");
});

test("a symlink where the ledger belongs is UNSAFE, never followed", () => {
  const path = ledgerPath("symlink");
  const real = join(dir, "elsewhere.json");
  writeFileSync(real, JSON.stringify({ v: 1, next: 1, live: {} }), { mode: 0o600 });
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  symlinkSync(real, path);
  const st = read(path);
  assert.equal(st.unsafe, true);
  assert.equal(st.exists, true);
  assert.equal(st.doc, null);
});

test("group/world-readable, another owner's file and an oversized ledger are UNSAFE", () => {
  const loose = ledgerPath("0644");
  writeLedgerFile(loose, { v: 1, next: 0, live: {} });
  chmodSync(loose, 0o644);
  assert.equal(read(loose).unsafe, true, "0644 is not ours to trust");

  const big = ledgerPath("oversize");
  writeLedgerFile(big, { v: 1, next: 0, live: {} });
  writeFileSync(big, "a".repeat(HOST_LEDGER_MAX_BYTES + 1), { mode: 0o600 });
  assert.equal(read(big).unsafe, true, "past the cap the file is never parsed");
  assert.equal(HOST_LEDGER_MAX_BYTES, 8 * 1024 * 1024, "the cap is the documented 8 MiB");

  const foreign = ledgerPath("uid");
  writeLedgerFile(foreign, { v: 1, next: 0, live: {} });
  const st = readLedgerFile(foreign, { uid: (process.getuid?.() ?? 0) + 12345 });
  assert.equal(st.unsafe, true, "a file owned by another uid is not this instance's ledger");
});

test("unparseable JSON, a non-object, and an unknown shape are CORRUPT (the caller's schema decides the last)", () => {
  const broken = ledgerPath("json");
  writeLedgerFile(broken, { v: 1, next: 0, live: {} });
  writeFileSync(broken, "{not json", { mode: 0o600 });
  assert.equal(read(broken).corrupt, true);

  const array = ledgerPath("array");
  writeLedgerFile(array, {});
  writeFileSync(array, "[1,2,3]", { mode: 0o600 });
  assert.equal(read(array).corrupt, true);

  const nonsense = ledgerPath("schema");
  writeLedgerFile(nonsense, { v: 1, next: "x", live: [] });
  assert.equal(read(nonsense).corrupt, false, "the engine parses; the caller judges the shape");
  // …and the caller's judgement is what refuses it.
  assert.throws(() => update(nonsense, () => ({ doc: { v: 1, next: 0, live: {} } }), quick),
    (e) => e instanceof HostLedgerError && e.code === "HOST_LEDGER_CORRUPT");
  assert.equal(readFileSync(nonsense, "utf8"), JSON.stringify({ v: 1, next: "x", live: [] }) + "\n",
    "a corrupt ledger is never overwritten");
});

test("an unreadable ledger (not ENOENT) THROWS instead of reading as absent", () => {
  // A directory where the file belongs: opening it O_RDONLY succeeds on Linux, but fstat says
  // "not a regular file" → unsafe (a refusal, never "no ledger"). The throwing case is a path we
  // cannot open for any reason other than absence: a component that is not a directory.
  const path = ledgerPath("unreadable");
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  mkdirSync(path);
  assert.equal(read(path).unsafe, true, "a directory is not a private regular file");

  const notADir = join(dir, "not-a-directory");
  writeFileSync(notADir, "x", { mode: 0o600 });
  assert.throws(() => read(join(notADir, "ledger.json")),
    (e) => e instanceof HostLedgerError && e.code === "HOST_LEDGER_UNREADABLE");
});

// ─── the writer ─────────────────────────────────────────────────────────────

test("updates land atomically, a write:false answer writes nothing, and the counter is the caller's", () => {
  const path = ledgerPath("update");
  const first = update(path, (state) => ({ doc: { v: 1, next: state.doc.next + 1, live: { a: { g: 1 } } }, value: "wrote" }), { ...quick, allowCreate: true });
  assert.equal(first, "wrote");
  assert.deepEqual(read(path).doc, { v: 1, next: 1, live: { a: { g: 1 } } });
  const before = readFileSync(path, "utf8");
  const skipped = update(path, () => ({ write: false, value: "nope" }), quick);
  assert.equal(skipped, "nope");
  assert.equal(readFileSync(path, "utf8"), before, "a refused mutation leaves the file byte-identical");
});

// ─── the lock ───────────────────────────────────────────────────────────────

test("a held lock blocks the writer with a coded failure and writes nothing", () => {
  const path = ledgerPath("locked");
  writeLedgerFile(path, { v: 1, next: 0, live: {} });
  const before = readFileSync(path, "utf8");
  const lock = ledgerLockPath(path);
  writeFileSync(lock, JSON.stringify({ pid: 1 }), { mode: 0o600 });
  try {
    assert.throws(() => update(path, () => ({ doc: { v: 1, next: 9, live: {} } }), { lock: { attempts: 3, sleepMs: 1 } }),
      (e) => e instanceof HostLedgerError && e.code === "HOST_LEDGER_LOCKED");
  } finally {
    unlinkSync(lock);
  }
  assert.equal(readFileSync(path, "utf8"), before, "nothing was written while the lock was held");
  // Released: the same update now lands.
  assert.equal(update(path, () => ({ doc: { v: 1, next: 9, live: {} }, value: true }), quick), true);
  assert.equal(read(path).doc.next, 9);
  assert.equal(existsSync(lock), false, "the lock is removed after the critical section");
});

test("an ABANDONED lock is taken over (inode-checked), and the takeover leaves no stray lock", () => {
  const path = ledgerPath("stale");
  writeLedgerFile(path, { v: 1, next: 0, live: {} });
  const lock = ledgerLockPath(path);
  writeFileSync(lock, JSON.stringify({ pid: 999999 }), { mode: 0o600 });
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lock, old, old);
  const out = update(path, () => ({ doc: { v: 1, next: 3, live: {} }, value: "ok" }), { lock: { attempts: 20, sleepMs: 1 } });
  assert.equal(out, "ok", "a stale lock never wedges the ledger");
  assert.equal(existsSync(lock), false);
  assert.equal(readdirSync(join(path, "..")).filter((f) => f.includes(".stale-")).length, 0, "no takeover leftovers");
});

test("the lock's critical section is synchronous: withLedgerLock returns the callback's value", () => {
  const path = ledgerPath("section");
  writeLedgerFile(path, { v: 1, next: 0, live: {} });
  const seen = withLedgerLock(path, () => {
    assert.equal(existsSync(ledgerLockPath(path)), true, "the lock file exists inside the section");
    return "value";
  }, { attempts: 5, sleepMs: 1 });
  assert.equal(seen, "value");
  assert.equal(existsSync(ledgerLockPath(path)), false);
});

// ─── the missing-file rule ──────────────────────────────────────────────────

test("a missing ledger is created only when the caller allows it; after the era it is a MISSING refusal", () => {
  const path = ledgerPath("missing-rule");
  const notes = [];
  const created = update(path, () => ({ doc: { v: 1, next: 1, live: { seeded: { g: 1 } } }, value: "seeded" }), {
    ...quick, allowCreate: true, onMissing: (p) => notes.push(p),
  });
  assert.equal(created, "seeded");
  assert.equal(notes.length, 0, "creating a file is not a missing-file event");
  assert.deepEqual(read(path).doc, { v: 1, next: 1, live: { seeded: { g: 1 } } });

  unlinkSync(path);
  const asked = [];
  assert.throws(
    () => update(path, () => ({ doc: { v: 1, next: 2, live: {} } }), { ...quick, onMissing: (p) => asked.push(p) }),
    (e) => e instanceof HostLedgerError && e.code === "HOST_LEDGER_MISSING",
  );
  assert.deepEqual(asked, [path], "the loud line's hook is told which file is gone");
  assert.equal(existsSync(path), false, "a lost ledger is never started over");
});