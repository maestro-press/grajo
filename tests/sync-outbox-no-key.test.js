/**
 * F1 §2.3: NO KEY, NO ROW — the seal is installed only after the derived key probe, and a process
 * without the key writes nothing at all.
 *
 * What is pinned here:
 *   - with `secrets/` masked (a sandboxed bot's view: no key, no state, no era) `maybeInstallHostOutboxSeal()`
 *     installs nothing, creates NO directory and NO key — `token-mac`'s `keyState()` stays
 *     "first-boot", so a key made inside a sandbox can never exist;
 *   - with no seal installed the seam FAILS CLOSED: `insertSealed` throws
 *     `SYNC_OUTBOX_SEAL_UNAVAILABLE`, a verify answers `hold`, and `idInRange` says false;
 *   - the probe refuses a symlinked key, a group/world-readable key, a loose `secrets/` dir and a
 *     wrong-length key, and accepts exactly a 32-byte 0600 file in this user's 0700 dir;
 *   - a stdio-shaped process (its own scratch home, no master key at all) installs the seal and
 *     seals a row WITHOUT EVER OPENING `secrets/token-hmac.key` — the fs spy in the child proves it,
 *     and proves it is a real spy by observing the derived key's own open.
 *
 * Own scratch CROW_HOME/data; never the real ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "sync-outbox-nokey-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true, mode: 0o700 });
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_INSTANCES_JSON_PATH = join(dir, "instances.json");

let seam, tokenMac, createDbClient, ensureSyncTables;
before(async () => {
  seam = await import("../servers/shared/sync-outbox-seam.js");
  tokenMac = await import("../servers/shared/token-mac.js");
  ({ createDbClient } = await import("../servers/db.js"));
  ({ ensureSyncTables } = await import("../servers/shared/sync-stamp.js"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** Collect console lines while `fn` runs. */
function quiet(fn) {
  const orig = { w: console.warn, e: console.error, l: console.log };
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { return { value: fn(), lines }; } finally { console.warn = orig.w; console.error = orig.e; console.log = orig.l; }
}
async function quietAsync(fn) {
  const orig = { w: console.warn, e: console.error, l: console.log };
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { return { value: await fn(), lines }; } finally { console.warn = orig.w; console.error = orig.e; console.log = orig.l; }
}

// ─── masked secrets/ ────────────────────────────────────────────────────────

test("masked secrets/: nothing is installed, no key or directory is created, and no row is written", async () => {
  assert.equal(existsSync(join(home, "secrets")), false, "the scratch home starts with no secrets dir");
  assert.equal(seam.syncOutboxSealInstalled(), false);

  const { value, lines } = await quietAsync(() => seam.maybeInstallHostOutboxSeal());
  assert.equal(value, false, "no key, no install");
  assert.equal(existsSync(join(home, "secrets")), false, "and the probe created nothing — not even the directory");
  assert.equal(tokenMac.keyState(), "first-boot", "a sandboxed process must never look like an era");
  assert.ok(lines.length <= 1, "at most one line");
  assert.ok(lines.every((l) => !/token-hmac/i.test(l)), "and it never names the master key's file");
  // Once per process: a second probe stays quiet.
  const second = await quietAsync(() => seam.maybeInstallHostOutboxSeal());
  assert.equal(second.value, false);
  assert.deepEqual(second.lines, [], "the no-key line is once per process, not once per write");

  // Fail closed with nothing installed: no row, no uuid, no high-water.
  assert.equal(seam.syncOutboxSealInstalled(), false);
  const db = createDbClient(join(dir, "nokey.db"));
  try {
    await ensureSyncTables(db);
    await assert.rejects(
      () => seam.insertSealed(db, { table: "memories", op: "insert", row: { id: 1 }, author: "owner" }),
      (e) => e.code === "SYNC_OUTBOX_SEAL_UNAVAILABLE",
    );
    const { rows } = await db.execute("SELECT COUNT(*) AS n FROM sync_outbox");
    assert.equal(Number(rows[0].n), 0, "no unsealed row is ever written");
  } finally { db.close(); }
  const verdict = seam.verifyOutboxRowSealed({ entry_uuid: "x", outbox_mac: "h1.0000000000000000.00" });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.hold, true, "an unjudgeable row is held, never refused");
  assert.equal(seam.idInRangeSealed("memories", 1), false, "and nothing is in range");
  assert.throws(() => seam.allocateIdSealed("memories"), (e) => e.code === "SYNC_OUTBOX_SEAL_UNAVAILABLE");
});

// ─── the probe ──────────────────────────────────────────────────────────────

test("the key probe refuses a symlink, a loose mode, a loose secrets dir and a wrong length; accepts a real key", async () => {
  const probeHome = join(dir, "probe-home");
  const secrets = join(probeHome, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  const real = join(dir, "a-key-elsewhere");
  writeFileSync(real, Buffer.alloc(32, 9), { mode: 0o600 });

  const cases = [
    ["a symlink", () => { try { rmSync(join(secrets, "sync-outbox.key")); } catch {} symlinkSync(real, join(secrets, "sync-outbox.key")); }],
    ["mode 0644", () => { try { rmSync(join(secrets, "sync-outbox.key")); } catch {} writeFileSync(join(secrets, "sync-outbox.key"), Buffer.alloc(32, 1), { mode: 0o644 }); }],
    ["31 bytes", () => { try { rmSync(join(secrets, "sync-outbox.key")); } catch {} writeFileSync(join(secrets, "sync-outbox.key"), Buffer.alloc(31, 1), { mode: 0o600 }); }],
    ["a directory where the key belongs", () => { try { rmSync(join(secrets, "sync-outbox.key")); } catch {} mkdirSync(join(secrets, "sync-outbox.key"), { mode: 0o700 }); }],
  ];
  for (const [label, setup] of cases) {
    setup();
    seam.clearSyncOutboxSeal();
    const { value } = await quietAsync(() => seam.maybeInstallHostOutboxSeal({ crowHome: probeHome }));
    assert.equal(value, false, `the probe refuses ${label}`);
    assert.equal(seam.syncOutboxSealInstalled(), false, label);
  }

  // A loose secrets DIRECTORY is refused too (it must be this user's 0700).
  rmSync(join(secrets, "sync-outbox.key"), { recursive: true, force: true });
  writeFileSync(join(secrets, "sync-outbox.key"), Buffer.alloc(32, 2), { mode: 0o600 });
  chmodSync(secrets, 0o755);
  seam.clearSyncOutboxSeal();
  assert.equal((await quietAsync(() => seam.maybeInstallHostOutboxSeal({ crowHome: probeHome }))).value, false);
  chmodSync(secrets, 0o700);

  // A real key: installed.
  seam.clearSyncOutboxSeal();
  const ok = await quietAsync(() => seam.maybeInstallHostOutboxSeal({ crowHome: probeHome }));
  assert.equal(ok.value, true, "a 32-byte 0600 file in this user's 0700 dir installs the seal");
  assert.equal(seam.syncOutboxSealInstalled(), true);
  assert.ok(ok.lines.every((l) => !/token-hmac/i.test(l)));
});

// ─── a stdio process: the derived key only, never the master ────────────────

test("a stdio process installs the seal and seals a row without ever opening secrets/token-hmac.key", async () => {
  const stdioDir = join(dir, "stdio");
  const stdioHome = join(stdioDir, "home");
  mkdirSync(join(stdioHome, "secrets"), { recursive: true, mode: 0o700 });
  // The gateway already derived the key for this home; the master is NOT here at all.
  writeFileSync(join(stdioHome, "secrets", "sync-outbox.key"), Buffer.alloc(32, 0x7c), { mode: 0o600 });
  assert.equal(existsSync(join(stdioHome, "secrets", "token-hmac.key")), false);

  const dbFile = join(stdioDir, "crow.db");
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: stdioDir, CROW_DB_PATH: dbFile, CROW_HOME: stdioHome }, cwd: REPO, stdio: "pipe",
  });

  // The spy: patch node:fs BEFORE the seam (and so the seal) is loaded, in a child process.
  const childPath = join(stdioDir, "spy.mjs");
  writeFileSync(childPath, `
import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(pathToFileURL(join(REPO, "package.json")).href)});
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const seen = [];
const wrap = (name) => {
  const orig = fs[name];
  fs[name] = function (p, ...rest) { try { seen.push(String(p)); } catch {} return orig.call(this, p, ...rest); };
};
for (const name of ["openSync", "readFileSync"]) wrap(name);
// The ESM named exports of a builtin are snapshots: push the patched functions across.
syncBuiltinESMExports();
const seam = await import(${JSON.stringify(pathToFileURL(join(REPO, "servers/shared/sync-outbox-seam.js")).href)});
const installed = await seam.maybeInstallHostOutboxSeal();
const { createDbClient } = await import(${JSON.stringify(pathToFileURL(join(REPO, "servers/db.js")).href)});
const seal = await import(${JSON.stringify(pathToFileURL(join(REPO, "servers/shared/sync-outbox-seal.js")).href)});
const { ensureSyncTables } = await import(${JSON.stringify(pathToFileURL(join(REPO, "servers/shared/sync-stamp.js")).href)});
const db = createDbClient(process.env.CROW_DB_PATH);
await ensureSyncTables(db);
await db.execute({ sql: "INSERT INTO memories (id, content, category, lamport_ts) VALUES (9, 'stdio', 'general', 0)" });
let sealed = null;
try {
  sealed = await seal.insertSealed(db, { table: "memories", op: "insert", row: { id: 9, content: "stdio" }, author: "owner" });
} finally { db.close(); }
console.log(JSON.stringify({ installed, seen, sealed: !!sealed }));
`, { mode: 0o600 });

  const out = execFileSync(process.execPath, [childPath], {
    cwd: REPO,
    env: {
      ...process.env,
      CROW_HOME: stdioHome,
      CROW_DATA_DIR: stdioDir,
      CROW_DB_PATH: dbFile,
      CROW_INSTANCES_JSON_PATH: join(stdioDir, "instances.json"),
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = JSON.parse(out.trim().split("\n").at(-1));
  assert.equal(result.installed, true, "the probe accepted the derived key with NO master beside it");
  assert.equal(result.sealed, true, "and the sealed write worked");
  // The spy is real: it saw the derived key being opened.
  assert.ok(
    result.seen.some((p) => p.endsWith("sync-outbox.key")),
    "the spy observed the seal's own read of the derived key (a spy that sees nothing proves nothing)",
  );
  assert.equal(
    result.seen.some((p) => /token-hmac/.test(p)),
    false,
    "a stdio process must never open the master key file — it seals with the derived key only",
  );
  // And no master was created by any of it.
  assert.equal(existsSync(join(stdioHome, "secrets", "token-hmac.key")), false);
});

test("the seam and the seal cannot reach the master's loader at all (the static half of the same rule)", () => {
  const seamSrc = readFileSync(join(REPO, "servers/shared/sync-outbox-seam.js"), "utf8");
  const sealSrc = readFileSync(join(REPO, "servers/shared/sync-outbox-seal.js"), "utf8");
  const specifiers = (src) => [...src.matchAll(/^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
  for (const [name, src] of [["the seam", seamSrc], ["the seal", sealSrc]]) {
    assert.deepEqual(
      specifiers(src).filter((spec) => /token-mac|bot-def-mac|keychain/.test(spec)),
      [],
      `${name} imports no key loader: a stdio process holds the derived key file, never the master`,
    );
    assert.equal(/\bensureKey\s*\(/.test(src), false, `${name} never calls the master key's loader`);
  }
  // The seam imports node builtins plus the Crow-home resolver: it sits on a bot's load path, and
  // crow-home.js is itself node-builtins-only and holds no key.
  const imports = specifiers(seamSrc);
  assert.ok(imports.length > 0, "the seam does import what it needs (fs, path, crow-home)");
  assert.deepEqual(imports.filter((spec) => !spec.startsWith("node:") && spec !== "./crow-home.js"), [],
    "no repo module but the Crow-home resolver is on a bot's load path through the seam");
  assert.deepEqual(specifiers(readFileSync(join(REPO, "servers/shared/crow-home.js"), "utf8")).filter((s) => !s.startsWith("node:")), [],
    "and that resolver imports node builtins only");
  // The seal DOES read the derived key module, which holds no master loader either.
  assert.ok(specifiers(sealSrc).includes("./sync-outbox-key.js"));
  assert.deepEqual(specifiers(readFileSync(join(REPO, "servers/shared/sync-outbox-key.js"), "utf8")).filter((s) => /token-mac/.test(s)), []);
});