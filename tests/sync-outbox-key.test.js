/**
 * F1 §2.3: the derived sync-outbox key, `K_sync`.
 *
 * The gateway derives `K_sync = HKDF-SHA256(master, salt = "", info = "sync:outbox")` from
 * `secrets/token-hmac.key` at pre-listen boot and writes it to `secrets/sync-outbox.key` (0600,
 * rewritten only when it differs). Everything that seals an outbox row reads THAT file, so an owner
 * stdio process — where a bot's writes are queued — never needs the master key at all.
 *
 * THIS MODULE NEVER CREATES A MASTER: on a box with no token-mac key it refuses and writes nothing
 * (only the gateway's own boot creates the master, through token-mac's `ensureKey`).
 *
 * Own scratch CROW_HOME (its own master, its own derived key); nothing here touches a real `~/.crow`.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, hkdfSync } from "node:crypto";

const dir = mkdtempSync(join(tmpdir(), "sync-outbox-key-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;

let keyMod, bootMod, tokenMac;
before(async () => {
  tokenMac = await import("../servers/shared/token-mac.js");
  keyMod = await import("../servers/shared/sync-outbox-key.js");
  bootMod = await import("../servers/gateway/boot/sync-outbox-key.js");
});

/** A local, independent HKDF — the derivation these tests are about, computed without the module. */
const hkdf = (master, info = "sync:outbox") => Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), Buffer.from(info, "utf8"), 32));

/** Create the master key the way the gateway's own token-mac boot step does (a test fixture, never the module under test). */
function mintMaster() {
  return tokenMac.ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
}

test("K_sync is HKDF-SHA256(master, salt='', info='sync:outbox'), 32 bytes, and not the master", () => {
  const master = mintMaster();
  const key = keyMod.deriveSyncOutboxKey(master.secret);
  assert.equal(key.length, 32);
  assert.deepEqual(key, hkdf(master.secret), "the derivation is the documented one");
  assert.notEqual(key.toString("hex"), master.secret.toString("hex"));
  assert.notDeepEqual(key, hkdf(master.secret, "sync:outbox-other"), "the info string is the domain");
  assert.equal(keyMod.SYNC_OUTBOX_KDF_INFO, "sync:outbox");
  // The key id names the KEY (what an `h1.` MAC carries), and changes with the key.
  assert.match(keyMod.syncOutboxKeyId(key), /^[0-9a-f]{16}$/);
  assert.equal(keyMod.syncOutboxKeyId(key), createHash("sha256").update(key).digest("hex").slice(0, 16));
  assert.notEqual(keyMod.syncOutboxKeyId(key), keyMod.syncOutboxKeyId(hkdf(Buffer.alloc(32, 7))));
});

test("boot writes secrets/sync-outbox.key (0600, 32 raw bytes) and rewrites it only when it differs", () => {
  mintMaster();
  const first = bootMod.ensureSyncOutboxKey();
  const path = join(home, "secrets", "sync-outbox.key");
  assert.equal(first.path, path);
  assert.equal(first.written, true);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "secrets")).mode & 0o777, 0o700);
  const atRest = readFileSync(path);
  assert.equal(atRest.length, 32, "the file is the raw key, not JSON");
  const master = tokenMac.ensureKey({ allowCreate: false });
  assert.deepEqual(atRest, hkdf(master.secret));
  assert.equal(first.keyId, keyMod.syncOutboxKeyId(atRest));

  const again = bootMod.ensureSyncOutboxKey();
  assert.equal(again.written, false, "an unchanged key is not rewritten");
  assert.deepEqual(readFileSync(path), atRest);

  // A master reset re-derives: the file must follow it.
  const fresh = hkdf(Buffer.alloc(32, 0x5a));
  writeFileSync(join(home, "secrets", "token-hmac.key"), JSON.stringify({ v: 1, id: "0123456789abcdef", key: fresh.toString("base64") }) + "\n", { mode: 0o600 });
  tokenMac.forgetTokenMacKey();
  const changed = bootMod.ensureSyncOutboxKey();
  assert.equal(changed.written, true);
  assert.deepEqual(readFileSync(path), hkdf(fresh));
});

test("no master key: the derivation refuses and creates NOTHING (no master, no derived key)", () => {
  const bare = join(dir, "bare-home");
  mkdirSync(bare, { recursive: true });
  const location = { crowHome: bare };
  tokenMac.forgetTokenMacKey(join(bare, "secrets", "token-hmac.key"));
  assert.equal(tokenMac.keyState(location), "first-boot");
  assert.throws(
    () => bootMod.ensureSyncOutboxKey(location),
    (e) => e.code === "TOKEN_MAC_KEY_MISSING",
    "a box with no master stays a first boot; this module never mints one",
  );
  assert.equal(existsSync(join(bare, "secrets", "token-hmac.key")), false, "no master was created");
  assert.equal(existsSync(join(bare, "secrets", "sync-outbox.key")), false, "and no derived key either");
  assert.equal(tokenMac.keyState(location), "first-boot");
});

test("the derived key file is read hardened: a symlink or a loose mode is not a usable key", () => {
  const real = join(dir, "a-real-key");
  writeFileSync(real, Buffer.alloc(32, 3), { mode: 0o600 });
  const linkHome = join(dir, "link-home");
  mkdirSync(join(linkHome, "secrets"), { recursive: true, mode: 0o700 });
  const linkPath = join(linkHome, "secrets", "sync-outbox.key");
  symlinkSync(real, linkPath);
  assert.equal(keyMod.readSyncOutboxKeyFile(linkPath).state, "invalid", "a symlink is never followed");

  const loosePath = join(linkHome, "secrets", "loose.key");
  writeFileSync(loosePath, Buffer.alloc(32, 4), { mode: 0o644 });
  assert.equal(keyMod.readSyncOutboxKeyFile(loosePath).state, "invalid", "group/world bits are refused");

  const shortPath = join(linkHome, "secrets", "short.key");
  writeFileSync(shortPath, Buffer.alloc(31, 5), { mode: 0o600 });
  assert.equal(keyMod.readSyncOutboxKeyFile(shortPath).state, "invalid", "exactly 32 bytes");

  assert.equal(keyMod.readSyncOutboxKeyFile(join(linkHome, "secrets", "nope.key")).state, "missing");

  // Writing over a symlinked path replaces the LINK, never writes through it.
  tokenMac.ensureKey({
    path: join(linkHome, "secrets", "token-hmac.key"), allowCreate: true, mirrorConverted: false, h1ValuesExist: false,
  });
  const overwritten = bootMod.ensureSyncOutboxKey({ crowHome: linkHome });
  assert.equal(overwritten.written, true);
  assert.deepEqual(readFileSync(real), Buffer.alloc(32, 3), "the link's target was never written through");
  assert.equal(keyMod.readSyncOutboxKeyFile(linkPath).state, "ok", "the path now holds a real key file");
});

test("no bot-reachable stdio tree imports the derivation module (only the gateway derives)", async () => {
  const { readdirSync } = await import("node:fs");
  const root = new URL("..", import.meta.url).pathname;
  const walk = (rel) => {
    const out = [];
    let entries = [];
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      if (e.name === "node_modules") continue;
      const p = join(rel, e.name);
      if (e.isDirectory()) out.push(...walk(p));
      else if (/\.(?:js|mjs)$/.test(e.name)) out.push(p);
    }
    return out;
  };
  const trees = ["servers/memory", "servers/storage", "servers/research", "scripts/pi-bots"];
  for (const b of (() => { try { return readdirSync(join(root, "bundles"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `bundles/${e.name}/server`); } catch { return []; } })()) trees.push(b);
  const offenders = [];
  for (const tree of trees) {
    for (const file of walk(tree)) {
      const src = readFileSync(join(root, file), "utf8");
      if (/sync-outbox-key(?:\.js)?["'`]/.test(src)) offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [],
    "bot-reachable code must never reach the derived key's gate: it reads `secrets/sync-outbox.key` "
    + "through the seal module only, and the derivation (which needs the MASTER) is the gateway's alone");
});