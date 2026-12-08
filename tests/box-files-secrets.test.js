/**
 * Box files, phase 1: the credential file at `<CROW_HOME>/secrets/box-files.json`
 * (servers/gateway/box-files/secrets.js).
 *
 * The file holds the owner's Box client id and secret plus the rotating access and refresh
 * tokens, so the reader is the same shape as `servers/shared/bot-storage-key.js`: a secrets
 * directory that must be a REAL directory this user owns at mode 0700, and a file opened
 * O_NOFOLLOW and judged on its own descriptor — owner, no group/other bits, capped, non-empty.
 * Anything wrong is "disconnected", never a fallback and never a repair.
 *
 * The writer is the ONE writer: an atomic temp + fsync + rename under the cross-process file
 * lock, mode 0600, carrying exactly the fields we know about — never a spread of whatever
 * object it was handed.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "box-files-secrets-"));
after(() => rmScratch(root));

const {
  BOX_FILES_SECRETS_FILE,
  boxFilesLockStaleMs,
  boxFilesSecretsPath,
  readBoxFilesSecrets,
  writeBoxFilesSecrets,
  deleteBoxFilesSecrets,
} = await import("../servers/gateway/box-files/secrets.js");

let n = 0;

/** A fresh Crow home with a 0700 secrets directory. */
function makeHome({ dirMode = 0o700 } = {}) {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, "secrets"), { mode: 0o700 });
  chmodSync(join(home, "secrets"), dirMode);
  return home;
}

const SECRETS = () => ({
  clientId: "client-id-1",
  clientSecret: "client-secret-1",
  accessToken: "access-token-1",
  refreshToken: "refresh-token-1",
  expiresAt: 1_700_000_000_000,
  account: { id: "42", name: "alex" },
});

const mode = (path) => Number(lstatSync(path).mode) & 0o777;

test("no file is 'missing': not connected, and no secrets are invented", () => {
  const home = makeHome();
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.equal(read.secrets, null);
  assert.equal(read.reason, "missing");
  assert.equal(boxFilesSecretsPath(home), join(home, "secrets", BOX_FILES_SECRETS_FILE));
});

test("a written credential round-trips, mode 0600, and is connected", async () => {
  const home = makeHome();
  await writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() });
  const path = boxFilesSecretsPath(home);
  assert.equal(mode(path), 0o600, "the file is owner-only");
  assert.equal(mode(join(home, "secrets")), 0o700);

  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, true);
  assert.equal(read.reason, null);
  assert.deepEqual(read.secrets, SECRETS());

  // Exactly the fields we know about: nothing else is stored, and the on-disk shape is snake_case.
  const raw = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(raw).sort(), [
    "access_token", "account", "client_id", "client_secret", "expires_at", "refresh_token", "version",
  ]);
});

test("a credential saved before the sign-in (no tokens yet) is stored but not connected", async () => {
  const home = makeHome();
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: { clientId: "client-id-1", clientSecret: "client-secret-1" },
  });
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.equal(read.reason, "not_connected");
  assert.equal(read.secrets.clientId, "client-id-1");
  assert.equal(read.secrets.accessToken, null);
});

test("a secrets directory that is not owner-only is refused, not repaired", () => {
  const home = makeHome({ dirMode: 0o755 });
  writeFileSync(boxFilesSecretsPath(home), JSON.stringify({ version: 1, client_id: "a", client_secret: "b" }));
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.equal(read.secrets, null);
  assert.match(read.reason, /owner-only/);
  assert.equal(mode(join(home, "secrets")), 0o755, "the directory is left exactly as it was");
});

test("a symlinked secrets directory is refused", () => {
  const real = makeHome();
  writeFileSync(boxFilesSecretsPath(real), JSON.stringify({ version: 1, client_id: "a", client_secret: "b" }));
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(home, { recursive: true });
  symlinkSync(join(real, "secrets"), join(home, "secrets"));
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.match(read.reason, /symbolic link/);
});

test("a credential file readable by others is refused", async () => {
  const home = makeHome();
  await writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() });
  chmodSync(boxFilesSecretsPath(home), 0o644);
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.equal(read.secrets, null);
  assert.match(read.reason, /readable by other users/);
});

test("a symlink at the credential path is refused (O_NOFOLLOW), never followed", () => {
  const elsewhere = makeHome();
  writeFileSync(boxFilesSecretsPath(elsewhere), JSON.stringify({ version: 1, client_id: "a", client_secret: "b" }));
  const home = makeHome();
  symlinkSync(boxFilesSecretsPath(elsewhere), boxFilesSecretsPath(home));
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.match(read.reason, /symbolic link/);
});

test("a file that is not JSON, or lacks the client id/secret, is disconnected", async () => {
  const notJson = makeHome();
  writeFileSync(boxFilesSecretsPath(notJson), "not json at all");
  chmodSync(boxFilesSecretsPath(notJson), 0o600);
  assert.equal(readBoxFilesSecrets({ crowHome: notJson }).connected, false);
  assert.match(readBoxFilesSecrets({ crowHome: notJson }).reason, /not valid JSON/);

  const noSecret = makeHome();
  writeFileSync(boxFilesSecretsPath(noSecret), JSON.stringify({ version: 1, client_id: "a" }));
  chmodSync(boxFilesSecretsPath(noSecret), 0o600);
  const read = readBoxFilesSecrets({ crowHome: noSecret });
  assert.equal(read.connected, false);
  assert.equal(read.secrets, null);
  assert.match(read.reason, /client_secret/);
});

test("an oversized file is refused", () => {
  const home = makeHome();
  writeFileSync(boxFilesSecretsPath(home), "x".repeat(200 * 1024));
  chmodSync(boxFilesSecretsPath(home), 0o600);
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, false);
  assert.match(read.reason, /too large/);
});

test("the writer makes a missing secrets directory 0700 and leaves no temp file behind", async () => {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(home, { recursive: true });
  await writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() });
  assert.equal(mode(join(home, "secrets")), 0o700);
  const entries = readdirSync(join(home, "secrets"));
  assert.deepEqual(entries, [BOX_FILES_SECRETS_FILE], `only the credential file: ${entries.join(",")}`);
});

test("concurrent writers serialise: the file is always one whole document", async () => {
  const home = makeHome();
  const docs = Array.from({ length: 6 }, (_, i) => ({
    ...SECRETS(), accessToken: `access-${i}`, refreshToken: `refresh-${i}`,
  }));
  await Promise.all(docs.map((secrets) => writeBoxFilesSecrets({ crowHome: home, secrets })));
  const read = readBoxFilesSecrets({ crowHome: home });
  assert.equal(read.connected, true);
  assert.equal(read.secrets.clientId, "client-id-1");
  assert.match(read.secrets.accessToken, /^access-\d$/, "one whole document, never an interleaving");
  assert.equal(read.secrets.accessToken.replace("access-", "refresh-"), read.secrets.refreshToken);
});

test("the writer refuses a document with no client secret rather than storing a half credential", async () => {
  const home = makeHome();
  await assert.rejects(
    () => writeBoxFilesSecrets({ crowHome: home, secrets: { clientId: "a" } }),
    (err) => err instanceof TypeError,
  );
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing");
});

test("delete removes the file exactly once and is harmless when it is already gone", async () => {
  const home = makeHome();
  await writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() });
  assert.equal(await deleteBoxFilesSecrets({ crowHome: home }), true);
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing");
  assert.equal(await deleteBoxFilesSecrets({ crowHome: home }), false);
});

/* ----------------------------------------------------------------------------
 * Round 4, item 1: the credential file's lock is measured from the slowest holder — the token
 * refresh POST — so BOTH locked writers (the one here and the one the Box client holds across its
 * POST) use that long stale age by default, and a caller may shorten the WAIT but never the age: a
 * waiter must outlast a whole rotation instead of breaking a lock that is still doing it.
 * ------------------------------------------------------------------------- */

/** A lock file that belongs to a LIVE holder `ageMs` into its work (same shape as the lock module). */
function holdLock(path, ageMs) {
  writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: Date.now() - ageMs, token: "another-holder" }), { mode: 0o600 });
}

test("the locked writer and deleter use the long lock age, and honour a shorter wait", async () => {
  const home = makeHome();
  const path = `${boxFilesSecretsPath(home)}.lock`;
  // 40 s into a live holder's work: stale under the shared 30 s default, NOT stale under this
  // file's own rule (its age exceeds the refresh POST's timeout by a minute).
  holdLock(path, 40_000);

  const started = Date.now();
  await assert.rejects(
    () => writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() }, { waitMs: 150 }),
    (err) => err && err.code === "lock_timeout",
    "a live holder of 40 s is not judged stale by the credential file's lock",
  );
  assert.ok(Date.now() - started < 5_000, "the caller's own wait is what bounds it");
  await assert.rejects(
    () => deleteBoxFilesSecrets({ crowHome: home }, { waitMs: 150 }),
    (err) => err && err.code === "lock_timeout",
  );

  assert.ok(
    boxFilesLockStaleMs() > 60_000,
    `the default stale age is longer than the refresh POST may take (${boxFilesLockStaleMs()})`,
  );

  rmSync(path, { force: true });
  await writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() });
  assert.equal(readBoxFilesSecrets({ crowHome: home }).connected, true, "and it writes once the lock is free");
});

/* ----------------------------------------------------------------------------
 * Round 5: the comment above says a caller may lower the WAIT, never the stale AGE. The code now
 * says the same: a caller's own `staleMs` is clamped up to the file's own age, so it can never make
 * a live rotation's lock look abandoned (a second process would then spend the same refresh token).
 * ------------------------------------------------------------------------- */

test("a caller's staleMs is clamped to the file's own age: a live rotation is never broken", async () => {
  const home = makeHome();
  const path = `${boxFilesSecretsPath(home)}.lock`;
  // A LIVE holder (this process) 40 s into its work: stale under a 500 ms age, not under this file's.
  holdLock(path, 40_000);

  const started = Date.now();
  await assert.rejects(
    () => writeBoxFilesSecrets({ crowHome: home, secrets: SECRETS() }, { staleMs: 500, waitMs: 150 }),
    (err) => err && err.code === "lock_timeout",
    "a caller's 500 ms stale age is not taken: the credential file's own age is the floor",
  );
  assert.ok(Date.now() - started < 5_000, "the caller's own wait is what bounds it");
  assert.ok(lstatSync(path).size > 0, "the live holder's lock was not broken");
  assert.equal(readBoxFilesSecrets({ crowHome: home }).reason, "missing", "and nothing was written");

  await assert.rejects(
    () => deleteBoxFilesSecrets({ crowHome: home }, { staleMs: 500, waitMs: 150 }),
    (err) => err && err.code === "lock_timeout",
    "the deleter clamps it the same way",
  );

  rmSync(path, { force: true });
});