/**
 * The add-on sync door's gateway route: `POST /sync-addon/enqueue`
 * (servers/gateway/routes/addon-sync-door.js).
 *
 * The route is the only place a walled OWNER add-on's change reaches a paired peer: the add-on's
 * `emitOrQueue` cannot seal (its wall binds no `secrets/`), so the spawn hands its relay one exact
 * predicate and the gateway emits the row the add-on posts, with the add-on's own author label.
 *
 * Layers, all with scratch state and loopback sockets only:
 *  - the admit rules (the add-on relay mark, the exact path and method, no bearer, a LIVE spawn token
 *    of a LISTED add-on) and the refusals that must never emit;
 *  - the body rules (the (table, op) list, the synced column set minus the sync-meta columns, the
 *    16 KB cap, the SHARED instance-sync row validator);
 *  - the emit (one SEALED outbox row with author `addon:ramble` and the posted bytes; the live manager
 *    path passes the same row and author through);
 *  - the caps (4 in flight, a per-window budget; a refused call spends nothing).
 *
 * A scratch crow.db, a scratch sealed Crow home. Nothing here reads or writes a real ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { initRambleTables } from "../bundles/ramble/server/init-tables.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { addonSyncDoorRouter } from "../servers/gateway/routes/addon-sync-door.js";
import {
  ADDON_SYNC_DOOR_HEADER, ADDON_SYNC_DOOR_PATH, ADDON_SYNC_ROW_MAX_BYTES,
  clearAddonSyncToken, mintAddonSyncToken, resetAddonSyncCaps,
} from "../servers/shared/addon-sync-door.js";
import { ADDON_RELAY_SOURCE_V4, RELAY_SOURCE_V4 } from "../servers/shared/bot-doors.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const sealed = await installSealedOutbox({ label: "addon-sync-door" });
const dir = mkdtempSync(join(tmpdir(), "addon-sync-door-route-"));
const DB_PATH = join(dir, "crow.db");
execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", timeout: 120_000 });

const db = createDbClient(DB_PATH);
await initRambleTables(db);
await ensureSyncTables(db);
_setEligibilityForTest(() => true); // the suite env disables instance sync; this door's queue path is the subject here

/** The live-manager stand-in: records every (table, op, row, opts) it is asked to emit. */
let liveCalls = [];
let manager = null;
const liveManager = () => ({
  feedsDisabled: false,
  async emitChange(table, op, row, opts) { liveCalls.push({ table, op, row, opts }); return 4242; },
});

let limits = undefined;
let nowMs = null;
let appPort = 0;
let server = null;

before(async () => {
  const app = express();
  app.use(express.json({ limit: "256kb" }));
  app.use(addonSyncDoorRouter({
    createDbClient: () => createDbClient(DB_PATH),
    getSyncManager: () => manager,
    deps: {
      now: () => (nowMs === null ? Date.now() : nowMs),
      limits: () => limits,
    },
  }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  appPort = server.address().port;
});

after(async () => {
  _setEligibilityForTest(null);
  try { server.closeAllConnections?.(); } catch { /* gone */ }
  await new Promise((r) => server.close(() => r()));
  try { db.close(); } catch { /* closed */ }
  sealed.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

/** One request to the door, from `source` (the add-on relay mark by default). */
function call({ method = "POST", path = ADDON_SYNC_DOOR_PATH, headers = {}, body, source = ADDON_RELAY_SOURCE_V4 } = {}) {
  const payload = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: appPort, localAddress: source, method, path, agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers },
    }, (res) => {
      let raw = "";
      res.on("data", (d) => { raw += d; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { /* a non-JSON answer is allowed to be unread */ }
        resolve({ status: res.statusCode, body: raw, json });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const token = () => mintAddonSyncToken("ramble");
const withToken = (t, extra = {}) => ({ [ADDON_SYNC_DOOR_HEADER]: t, ...extra });

async function outboxCount() {
  const { rows } = await db.execute("SELECT COUNT(*) AS n FROM sync_outbox");
  return Number(rows[0]?.n ?? 0);
}

const markRow = (over = {}) => ({
  mark_id: "mark-0001",
  author: "02aa",
  author_level: "real",
  kind: "mark",
  anchor_kind: "geo",
  geohash: "gcpvj0",
  lat: 51.5,
  lon: -0.12,
  visibility: "public",
  reveal: "open",
  content_text: "hello",
  content_kind: "none",
  created_at: 1,
  ...over,
});

const emitted = async ({ table, op, row, headers = {}, t = null, source = ADDON_RELAY_SOURCE_V4 }) => call({
  headers: t ? withToken(t, headers) : headers,
  body: { table, op, row },
  source,
});

/* --------------------------------------------------------------- the admit */

test("route: a fresh owner spawn's token is admitted and the change is emitted", async () => {
  manager = null;
  liveCalls = [];
  resetAddonSyncCaps();
  const before = await outboxCount();
  const t = token();
  try {
    const r = await emitted({ table: "ramble_settings", op: "update", row: { key: "master", value: "1" }, t });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json, { ok: true, queued: true });
    assert.equal(await outboxCount(), before + 1);
  } finally { clearAddonSyncToken(t); }
});

test("route: the emit carries the add-on's own author label and the posted bytes", async () => {
  manager = liveManager();
  liveCalls = [];
  resetAddonSyncCaps();
  const t = token();
  try {
    const row = { key: "grid.public.nostr", value: "0" };
    const r = await emitted({ table: "ramble_settings", op: "update", row, t });
    assert.equal(r.status, 200, r.body);
    assert.equal(liveCalls.length, 1);
    assert.equal(liveCalls[0].table, "ramble_settings");
    assert.equal(liveCalls[0].op, "update");
    assert.deepEqual(liveCalls[0].row, row, "the bytes the owner's add-on produced, never a re-read row");
    assert.equal(liveCalls[0].opts.author, "addon:ramble");
    assert.deepEqual(r.json, { ok: true, queued: false }, "a live manager emit is not a queue");
  } finally { clearAddonSyncToken(t); manager = null; }
});

test("route: a queued change is ONE SEALED outbox row with the add-on author", async () => {
  manager = null;
  resetAddonSyncCaps();
  const t = token();
  const row = { key: "master", value: "0" };
  try {
    const r = await emitted({ table: "ramble_settings", op: "update", row, t });
    assert.equal(r.status, 200, r.body);
    const { rows } = await db.execute({
      sql: "SELECT table_name, op, row_json, outbox_mac, author, lamport_ts FROM sync_outbox ORDER BY id DESC LIMIT 1",
    });
    const queued = rows[0];
    assert.equal(queued.table_name, "ramble_settings");
    assert.equal(queued.op, "update");
    assert.deepEqual(JSON.parse(queued.row_json), row);
    assert.match(String(queued.author), /^addon:ramble$/);
    assert.ok(queued.outbox_mac, "the row is SEALED (an unsealed row is held for owner review and never sent)");
    assert.ok(Number(queued.lamport_ts) > 0, "the gateway minted the lamport, never the add-on");
  } finally { clearAddonSyncToken(t); }
});

test("route: the bot's relay mark and a plain loopback socket are not this door", async () => {
  manager = null;
  resetAddonSyncCaps();
  const t = token();
  try {
    for (const source of [RELAY_SOURCE_V4, "127.0.0.2"]) {
      const r = await emitted({ table: "ramble_settings", op: "update", row: { key: "master", value: "1" }, t, source });
      assert.equal(r.status, 404, `${source}: ${r.body}`);
      assert.equal(r.json?.error, "not-found");
    }
  } finally { clearAddonSyncToken(t); }
});

test("route: only the exact path and method reach the door", async () => {
  resetAddonSyncCaps();
  const t = token();
  const body = { table: "ramble_settings", op: "update", row: { key: "master", value: "1" } };
  try {
    for (const [method, path] of [
      ["GET", ADDON_SYNC_DOOR_PATH],
      ["POST", ADDON_SYNC_DOOR_PATH + "?x=1"],
      ["POST", ADDON_SYNC_DOOR_PATH + "/"],
      ["POST", "/SYNC-ADDON/ENQUEUE"],
      ["POST", "/sync-addon%2Fenqueue"],
      ["POST", ADDON_SYNC_DOOR_PATH + "/child"],
      ["POST", "/sync-bot/enqueue"],
    ]) {
      const r = await call({ method, path, headers: withToken(t), body: method === "POST" ? body : undefined });
      assert.ok([404, 400].includes(r.status), `${method} ${path}: ${r.status} ${r.body}`);
    }
  } finally { clearAddonSyncToken(t); }
});

test("route: no bearer, ever, and only a LIVE token of a LISTED add-on", async () => {
  const before = await outboxCount();
  const body = { table: "ramble_settings", op: "update", row: { key: "master", value: "1" } };

  // A bearer on the mark is refused even beside a perfect token.
  const t = token();
  try {
    for (const headers of [{ authorization: "Bearer owner" }, { authorization: "Bearer owner", [ADDON_SYNC_DOOR_HEADER]: t }]) {
      const r = await call({ headers, body });
      assert.equal(r.status, 401, JSON.stringify(headers));
    }
    assert.equal((await call({ body })).status, 401, "no token at all");

    // Another add-on's token (an unlisted id), a cleared token, a forged one.
    const other = mintAddonSyncToken("studio");
    try {
      assert.equal((await call({ headers: withToken(other), body })).status, 401, "an add-on that is not on the list");
    } finally { clearAddonSyncToken(other); }
    const dead = token();
    clearAddonSyncToken(dead);
    assert.equal((await call({ headers: withToken(dead), body })).status, 401, "a token cleared at spawn close");
    assert.equal((await call({ headers: withToken("a".repeat(64)), body })).status, 401, "an unminted token");
    // A duplicated header is one joined value, never a live token.
    assert.equal((await call({ headers: { [ADDON_SYNC_DOOR_HEADER]: [t, t] }, body })).status, 401);
  } finally { clearAddonSyncToken(t); }
  assert.equal(await outboxCount(), before, "no refusal wrote an outbox row");
});

test("route: the body is exactly {table, op, row}", async () => {
  const t = token();
  try {
    for (const body of [undefined, "null", "[]", JSON.stringify({ table: "ramble_settings" }),
      JSON.stringify({ table: "ramble_settings", op: "update" }),
      JSON.stringify({ table: "ramble_settings", op: "update", row: { key: "master", value: "1" }, key: 1 }),
      JSON.stringify({ table: "ramble_settings", op: "update", row: [1, 2] }),
      JSON.stringify({ table: "ramble_settings", op: "update", row: "x" }),
      JSON.stringify({ table: 42, op: "update", row: {} }),
    ]) {
      const r = await call({ headers: withToken(t), body });
      assert.equal(r.status, 400, `${String(body).slice(0, 60)}: ${r.status} ${r.body}`);
    }
  } finally { clearAddonSyncToken(t); }
});

/* ---------------------------------------------------------- the body rules */

test("route: (table, op) off the list is refused, whatever the row", async () => {
  const before = await outboxCount();
  const t = token();
  try {
    for (const [table, op, row] of [
      ["ramble_trades", "delete", { trade_id: "t1" }],
      ["ramble_marks", "update", { mark_id: "m1" }],
      ["ramble_eggs", "delete", { egg_id: "e1" }],
      ["ramble_pet", "insert", { owner: "self" }],
      ["memories", "insert", { id: 1 }],
      ["providers", "update", { id: "x" }],
      ["unknown_table", "insert", { a: 1 }],
      ["__proto__", "insert", { a: 1 }],
      ["constructor", "insert", { a: 1 }],
    ]) {
      const r = await emitted({ table, op, row, t });
      assert.equal(r.status, 403, `${table}.${op}: ${r.body}`);
      assert.deepEqual(r.json, { error: "not-allowed" });
    }
  } finally { clearAddonSyncToken(t); }
  assert.equal(await outboxCount(), before);
});

test("route: a sync-meta column, an unknown column or an oversize row is a REFUSAL, never a drop", async () => {
  const before = await outboxCount();
  const t = token();
  try {
    for (const [table, op, row] of [
      ["ramble_settings", "update", { key: "master", value: "1", lamport_ts: 999999 }],
      ["ramble_settings", "update", { key: "master", value: "1", lamport_origin: "peer-x" }],
      ["ramble_marks", "insert", markRow({ origin: "local" })],
      ["ramble_marks", "insert", markRow({ publish_state: "published" })],
      ["ramble_marks", "insert", markRow({ id: 7 })],
      ["ramble_marks", "insert", markRow({ nonsense_column: 1 })],
      ["ramble_eggs", "update", { egg_id: "e1", lamport_ts: 5 }],
    ]) {
      const r = await emitted({ table, op, row, t });
      assert.equal(r.status, 400, `${table}.${op} ${JSON.stringify(row)}: ${r.status} ${r.body}`);
      assert.deepEqual(r.json, { error: "bad-row" });
    }
    const big = { key: "master", value: "x".repeat(ADDON_SYNC_ROW_MAX_BYTES + 64) };
    const r = await emitted({ table: "ramble_settings", op: "update", row: big, t });
    assert.equal(r.status, 413, r.body);
    assert.deepEqual(r.json, { error: "row-too-large" });
  } finally { clearAddonSyncToken(t); }
  assert.equal(await outboxCount(), before, "nothing was written and nothing was dropped through");
});

test("route: the SHARED instance-sync validator runs (a local.* settings key is refused)", async () => {
  const before = await outboxCount();
  const t = token();
  try {
    for (const row of [{ key: "local.session_id", value: "abc" }, { key: "local.active_area", value: "x" }, { value: "1" }]) {
      const r = await emitted({ table: "ramble_settings", op: "update", row, t });
      assert.equal(r.status, 400, `${JSON.stringify(row)}: ${r.status} ${r.body}`);
      assert.deepEqual(r.json, { error: "not-synced" });
    }
    // The pet singleton's owner is the shared rule's, not this door's.
    const pet = await emitted({ table: "ramble_pet", op: "update", row: { owner: "someone" }, t });
    assert.equal(pet.status, 400, pet.body);
    assert.deepEqual(pet.json, { error: "not-synced" });
  } finally { clearAddonSyncToken(t); }
  assert.equal(await outboxCount(), before);
});

test("route: every listed (table, op) pair is really emittable end to end", async () => {
  manager = liveManager();
  liveCalls = [];
  resetAddonSyncCaps();
  const t = token();
  const rows = {
    "ramble_marks.insert": { mark_id: "m1", author: "02aa", kind: "mark", anchor_kind: "geo", geohash: "gcpvj0", lat: 1, lon: 2, visibility: "public", reveal: "open", created_at: 1 },
    "ramble_marks.delete": { mark_id: "m1" },
    "ramble_blocks.insert": { persona: "02bb", created_at: 1 },
    "ramble_blocks.delete": { persona: "02bb" },
    "ramble_eggs.insert": { egg_id: "e1", status: "shelf", warmth: 0, created_at: 1 },
    "ramble_eggs.update": { egg_id: "e1", status: "incubating", warmth: 3 },
    "ramble_pet.update": { owner: "self", mood: "happy", energy: 60 },
    "ramble_settings.update": { key: "master", value: "1" },
    "ramble_wallet.insert": { kind: "lay", key: "k1", delta: 1, created_at: 1 },
    "ramble_wallet.update": { kind: "steps", key: "k2", delta: 10, created_at: 1 },
    "ramble_cells.insert": { cell: "gcpvj0h", first_unlocked_at: 1 },
    "ramble_trades.insert": { trade_id: "t1", counterpart: "crow_x", state: "proposed" },
    "ramble_trades.update": { trade_id: "t1", state: "accepted" },
  };
  try {
    for (const [pair, row] of Object.entries(rows)) {
      const [table, op] = pair.split(".");
      const r = await emitted({ table, op, row, t });
      assert.equal(r.status, 200, `${pair}: ${r.status} ${r.body}`);
    }
    assert.equal(liveCalls.length, Object.keys(rows).length);
  } finally { clearAddonSyncToken(t); manager = null; }
});

/* ----------------------------------------------------------------- the caps */

test("route: a refused call spends no budget, and the window's cap answers 429 with one line", async () => {
  manager = liveManager();
  liveCalls = [];
  resetAddonSyncCaps();
  limits = { windowMs: 60_000, perWindow: 3, inFlight: 4 };
  const lines = [];
  const realWarn = console.warn;
  console.warn = (...args) => lines.push(args.join(" "));
  const t = token();
  const good = { table: "ramble_settings", op: "update", row: { key: "master", value: "1" } };
  try {
    // 20 refused calls (a table off the list): none of them may consume the budget.
    for (let i = 0; i < 20; i++) {
      const r = await emitted({ table: "ramble_marks", op: "update", row: { mark_id: "m" }, t });
      assert.equal(r.status, 403, String(i));
    }
    for (let i = 0; i < 3; i++) {
      const r = await emitted({ ...good, t });
      assert.equal(r.status, 200, `accepted ${i}: ${r.body}`);
    }
    const over = await emitted({ ...good, t });
    assert.equal(over.status, 429, over.body);
    assert.deepEqual(over.json, { error: "too-many" });
    const again = await emitted({ ...good, t });
    assert.equal(again.status, 429);
    assert.equal(lines.length, 1, `one line per add-on per hour, not per call: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /ramble/);
    // The window moves on.
    nowMs = Date.now() + 61_000;
    assert.equal((await emitted({ ...good, t })).status, 200, "a new window accepts again");
    nowMs = null;
    assert.equal(liveCalls.length, 4);
  } finally {
    console.warn = realWarn;
    limits = undefined;
    nowMs = null;
    clearAddonSyncToken(t);
    manager = null;
    resetAddonSyncCaps();
  }
});

test("route: 4 calls in flight is the ceiling; the 5th is a 429 and is not counted", async () => {
  manager = liveManager();
  liveCalls = [];
  resetAddonSyncCaps();
  limits = { windowMs: 60_000, perWindow: 100, inFlight: 4 };
  const realWarn = console.warn;
  console.warn = () => {};
  let open;
  const gate = new Promise((r) => { open = r; });
  const t = token();
  const body = { table: "ramble_settings", op: "update", row: { key: "master", value: "1" } };
  const inflight = [];
  try {
    const realEmit = liveCalls.push.bind(liveCalls);
    manager = {
      feedsDisabled: false,
      async emitChange(table, op, row, opts) { realEmit({ table, op, row, opts }); await gate; return 1; },
    };
    for (let i = 0; i < 4; i++) inflight.push(emitted({ ...body, t }));
    while (liveCalls.length < 4) await new Promise((r) => setTimeout(r, 10));
    const fifth = await emitted({ ...body, t });
    assert.equal(fifth.status, 429, fifth.body);
    open();
    for (const r of inflight) assert.equal((await r).status, 200);
    // Only the four accepted calls were spent.
    assert.equal(liveCalls.length, 4);
    assert.equal((await emitted({ ...body, t })).status, 200, "the refused 5th spent nothing");
  } finally {
    console.warn = realWarn;
    limits = undefined;
    clearAddonSyncToken(t);
    manager = null;
    resetAddonSyncCaps();
  }
});

test("route: a non-scalar row value is a REFUSAL, never dropped and never coerced", async () => {
  manager = null;
  liveCalls = [];
  resetAddonSyncCaps();
  const t = token();
  const before = await outboxCount();
  try {
    // An object, an array and a non-scalar natural key: each is a fixed bad-row
    // refusal (the wire row carries JSON columns as columns, never as values).
    for (const [table, op, row] of [
      ["ramble_settings", "update", { key: "master", value: { a: 1 } }],
      ["ramble_settings", "update", { key: "master", value: [1, 2] }],
      ["ramble_settings", "update", { key: "master", value: [] }],
      ["ramble_settings", "update", { key: ["master"], value: "1" }],
      ["ramble_settings", "update", { key: "master", value: { 0: "x" } }],
      ["ramble_marks", "insert", markRow({ lat: { degrees: 51 } })],
      ["ramble_marks", "insert", markRow({ geohash: ["gcpvj0"] })],
    ]) {
      const r = await emitted({ table, op, row, t });
      assert.equal(r.status, 400, `${table}.${op} ${JSON.stringify(row)}: ${r.status} ${r.body}`);
      assert.deepEqual(r.json, { error: "bad-row" });
    }
    // A non-finite number: `1e999` is valid JSON text and parses to Infinity, so it
    // reaches this door and must be refused like any other non-scalar value.
    for (const raw of [
      `{"table":"ramble_settings","op":"update","row":{"key":"master","value":1e999}}`,
      `{"table":"ramble_settings","op":"update","row":{"key":"master","value":-1e999}}`,
      `{"table":"ramble_marks","op":"insert","row":${JSON.stringify(markRow()).replace('"lat":51.5', '"lat":1e999')}}`,
    ]) {
      const r = await call({ headers: withToken(t), body: raw });
      assert.equal(r.status, 400, `${raw.slice(0, 80)}: ${r.status} ${r.body}`);
      assert.deepEqual(r.json, { error: "bad-row" });
    }
    assert.equal(liveCalls.length, 0, "nothing reached the emit path");
    assert.equal(await outboxCount(), before, "no refusal wrote an outbox row");

    // The scalar values are still accepted: a string, a finite number, a boolean, null.
    for (const value of ["1", 0, 3.5, true, false, null]) {
      const r = await emitted({ table: "ramble_settings", op: "update", row: { key: "master", value }, t });
      assert.equal(r.status, 200, `${JSON.stringify(value)}: ${r.status} ${r.body}`);
    }
    assert.equal(await outboxCount(), before + 6);
  } finally { clearAddonSyncToken(t); manager = null; }
});

test("route: an emit that the sync path drops answers 503 and writes nothing", async () => {
  manager = { feedsDisabled: false, emitChange: async () => null };
  resetAddonSyncCaps();
  const before = await outboxCount();
  const t = token();
  try {
    const r = await emitted({ table: "ramble_settings", op: "update", row: { key: "master", value: "1" }, t });
    assert.equal(r.status, 503, r.body);
    assert.deepEqual(r.json, { error: "emit-failed" });
  } finally { clearAddonSyncToken(t); manager = null; }
  assert.equal(await outboxCount(), before);
});