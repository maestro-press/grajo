/**
 * Test harness for device-local profile keys: scratch Crow instances with a real
 * crow.db (scripts/init-db.js), a real on-disk Hypercore out-feed per peer, and an
 * identity that two instances can share.
 *
 * Also the BYTE SCAN the tests use to prove a planted key is nowhere it must not be:
 * a crow.db file plus its -wal/-shm, every file under a feed storage dir, and the
 * sync_outbox `row_json` column. Each scan has a positive control in the tests that
 * use it (a planted needle IS found), so a pass is never vacuous.
 *
 * Every secret here is a `sentinel-<uuid>` fixture; nothing is printed.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ed from "../../node_modules/@noble/ed25519/index.js";
import { createDbClient } from "../../servers/db.js";
import { InstanceSyncManager } from "../../servers/sharing/instance-sync.js";
import { sign } from "../../servers/sharing/identity.js";
import { makeProfileKeyring } from "../../servers/gateway/keychain/provider-key-box.js";
import { readProfileKey } from "../../servers/gateway/ai/profile-keys.js";
import { installProfileKeys, clearProfileKeys } from "../../servers/shared/profile-key-reader.js";
import { rmScratch } from "./safe-rm.js";

const REPO = join(import.meta.dirname, "..", "..");

export const sentinel = () => `sentinel-${randomUUID()}`;

/** An identity object as identity.js builds one: the seed plus an ed25519 pair. */
export async function makeIdentity(seed = randomBytes(32)) {
  const priv = createHash("sha256").update(Buffer.concat([Buffer.from("test-ed25519"), seed])).digest();
  const pub = Buffer.from(await ed.getPublicKey(priv)).toString("hex");
  return { seed, ed25519Priv: priv, ed25519Pubkey: pub, crowId: "crow:test" };
}

/** A keychain key fixture and the profile keyring bound to it (for an at-rest sk1). */
export function makeKeyring() {
  const seed = randomBytes(32);
  const id = createHash("sha256").update(seed).digest("hex").slice(0, 16);
  return makeProfileKeyring({ id, seed });
}

/** One scratch root per test file; returns a cleanup to register with after(). */
export function scratchRoot(label) {
  const root = mkdtempSync(join(tmpdir(), `crow-pkl-${label}-`));
  return { root, cleanup: () => { clearProfileKeys(); rmScratch(root); } };
}

/** A scratch instance: its own crow.db, a manager with feeds on, its feed dir under the root. */
export function freshInstance(root, label, id, { identity, keyring = null } = {}) {
  const dir = join(root, label);
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: REPO });
  const dbPath = join(dir, "crow.db");
  const db = createDbClient(dbPath);
  const m = new InstanceSyncManager(identity, db, id);
  m.feedsDisabled = false;
  m.dataDir = join(dir, "instance-sync");
  return { id, m, db, dir, dbPath, feedDir: m.dataDir, keyring, identity, cursors: new Map() };
}

/** Register b as a paired row on a (no feed). */
export async function pair(a, b, { crowId = "crow:test", status = "active" } = {}) {
  await a.db.execute({
    sql: `INSERT OR IGNORE INTO crow_instances (id, name, crow_id, status, trusted) VALUES (?, ?, ?, ?, 1)`,
    args: [b.id, `peer-${b.id.slice(0, 4)}`, crowId, status],
  }).catch(async () => {
    await a.db.execute({
      sql: `INSERT OR IGNORE INTO crow_instances (id, name, crow_id, status) VALUES (?, ?, ?, ?)`,
      args: [b.id, `peer-${b.id.slice(0, 4)}`, crowId, status],
    });
  });
}

/** Arm a's real out-feed toward b (and register b as an active paired row). */
export async function link(a, b, opts = {}) {
  await pair(a, b, opts);
  await a.m.initInstance(b.id, null);
}

/** Entries a appended to its out-feed toward b since the last call. */
export async function newEntries(a, b) {
  const feed = a.m.outFeeds.get(b.id);
  const from = a.cursors.get(b.id) || 0;
  const out = [];
  for (let seq = from; seq < feed.length; seq++) out.push(await feed.get(seq));
  a.cursors.set(b.id, feed.length);
  return out;
}

/** Deliver a's new entries to b through b's real apply path. Returns the entries. */
export async function deliver(a, b) {
  const entries = await newEntries(a, b);
  for (const e of entries) await b.m._applyEntry(a.id, e);
  return entries;
}

/** A proven connection from `inst` to `peerId` that advertised `lk` (or not). Emit "close" to drop it. */
export function connect(inst, peerId, { lk = true } = {}) {
  const conn = new EventEmitter();
  inst.m.notePeerProof(peerId, conn, { lk });
  return conn;
}

/** A local save as the settings writers make it today, then the live emit. */
export async function saveSetting(inst, key, value) {
  const v = typeof value === "string" ? value : JSON.stringify(value);
  await inst.db.execute({
    sql: `INSERT INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [key, v],
  });
  return inst.m.emitChange("dashboard_settings", "update", { key, value: v, instance_id: null });
}

/** Write a setting row directly (no emit), with an optional lamport. */
export async function putSetting(inst, key, value, lamportTs = null) {
  const v = typeof value === "string" ? value : JSON.stringify(value);
  await inst.db.execute({
    sql: `INSERT INTO dashboard_settings (key, value, updated_at, lamport_ts) VALUES (?, ?, datetime('now'), ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, lamport_ts = excluded.lamport_ts`,
    args: [key, v, lamportTs],
  });
}

export async function storedValue(inst, key) {
  const { rows } = await inst.db.execute({ sql: "SELECT value, lamport_ts, lamport_origin FROM dashboard_settings WHERE key = ?", args: [key] });
  return rows[0] ?? null;
}

export async function storedProfiles(inst, key) {
  const r = await storedValue(inst, key);
  return r ? JSON.parse(r.value) : null;
}

/**
 * An entry exactly as an OLD build (main before this change) emits it: the row as
 * stored, keys and all, signed with the shared identity.
 */
export function oldPeerEntry(identity, fromId, key, value, lamportTs, { op = "update" } = {}) {
  const entry = { table: "dashboard_settings", op, row: { key, value, instance_id: null }, lamport_ts: lamportTs, instance_id: fromId };
  entry.signature = sign(JSON.stringify(entry), identity.ed25519Priv);
  return entry;
}

/** Install `keyring` as the process's gateway profile keyring (the reader seam). */
export function asGateway(keyring) {
  if (!keyring) { clearProfileKeys(); return; }
  installProfileKeys({ keyring, read: (p, kind) => readProfileKey(p, { kind, keyring }) });
}

/** Does any profile in this parsed blob (array or map) carry a key field? */
export function anyKeyField(parsed) {
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? Object.values(parsed) : [];
  return list.some((p) => p && typeof p === "object" && (Object.hasOwn(p, "apiKey") || Object.hasOwn(p, "apiKeySealed")));
}

/* ------------------------------------------------------------- byte scan */

function fileHas(path, needle) {
  try { return readFileSync(path).includes(Buffer.from(needle, "utf8")); } catch { return false; }
}

/** The files of a crow.db (main, -wal, -shm) that contain `needle`. */
export function scanCrowDb(dbPath, needle) {
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((p) => existsSync(p) && fileHas(p, needle));
}

/** Every file under `dir` (feed storage) that contains `needle`. */
export function scanDir(dir, needle) {
  const hits = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (fileHas(p, needle)) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

/** sync_outbox rows whose row_json contains `needle` (a missing table counts as none). */
export async function scanOutbox(db, needle) {
  try {
    const { rows } = await db.execute({ sql: "SELECT id, row_json FROM sync_outbox", args: [] });
    return rows.filter((r) => String(r.row_json).includes(needle)).map((r) => r.id);
  } catch {
    return [];
  }
}
