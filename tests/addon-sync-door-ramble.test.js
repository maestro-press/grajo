/**
 * Ramble's own side of the add-on sync door: `getEmit()` in bundles/ramble/server/server.js.
 *
 * In a WALLED owner spawn the stdio seal cannot install (the wall binds no `secrets/`), so the spawn
 * hands the child one plain flag and a relay predicate, and the change leaves through the gateway's
 * `POST /sync-addon/enqueue` instead. Pinned here:
 *  - with the flag set the add-on POSTs the row AS IT WROTE IT, with the sync-meta and
 *    instance-local columns stripped (the door REFUSES those, it never drops them);
 *  - with the local seal installed the seal wins and no door request is made at all (never both);
 *  - with neither the change stays local, as before;
 *  - a refused or failed door call is LOGGED (one line per hour per reason), never swallowed;
 *  - the gateway address is the one the add-on already uses (`CROW_GATEWAY_PORT`, then `PORT`).
 *
 * In-memory ramble schema; the fetch is a capture stub. No network, no real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { createClient } from "@libsql/client";

import { initRambleTables } from "../bundles/ramble/server/init-tables.js";
import { createRambleServer } from "../bundles/ramble/server/server.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { ADDON_SYNC_DOOR_FLAG, ADDON_SYNC_DOOR_PATH } from "../servers/shared/addon-sync-door.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";

const HOUR = 60 * 60 * 1000;

after(() => { _setEligibilityForTest(null); });

/** An in-memory ramble db and a server whose only injected parts are the transport, clock and log. */
async function ramble({ env = {}, fetchFn, log, now } = {}) {
  const db = createClient({ url: ":memory:" });
  await initRambleTables(db);
  const requests = [];
  const lines = [];
  const handlers = {};
  const compressed = (s) => "02" + createHash("sha256").update(s).digest("hex");
  const server = createRambleServer(db, {
    _exposeHandlers: handlers,
    identity: { crowId: "crow_door", secp256k1Pubkey: compressed("real"), secp256k1Priv: Buffer.from("real") },
    seed: "seed",
    _derive: (seed, botId) => ({ secp256k1Pubkey: compressed(seed + botId), secp256k1Priv: Buffer.from(botId) }),
    syncDoorEnv: { ...env },
    syncDoorFetch: fetchFn ?? (async (url, opts) => { requests.push({ url, opts }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }),
    syncDoorLog: log ?? ((line) => lines.push(line)),
    ...(now ? { syncDoorNow: now } : {}),
  });
  return { db, server, handlers, requests, lines };
}

const ON = { [ADDON_SYNC_DOOR_FLAG]: "1", CROW_GATEWAY_PORT: "3999" };
const bodyOf = (req) => JSON.parse(req.opts.body);

/* ------------------------------------------------------------- the door path */

test("ramble: with the flag the caw is posted to the gateway door, meta columns stripped", async () => {
  const { handlers, requests } = await ramble({ env: ON });
  const out = await handlers.ramble_caw({ lat: 51.5074, lon: -0.1278, text: "door caw" });
  assert.equal(out.isError, undefined, JSON.stringify(out));
  assert.equal(requests.length, 1, "exactly one door request");
  assert.equal(requests[0].url, `http://127.0.0.1:3999${ADDON_SYNC_DOOR_PATH}`);
  const body = bodyOf(requests[0]);
  assert.deepEqual(Object.keys(body).sort(), ["op", "row", "table"]);
  assert.equal(body.table, "ramble_marks");
  assert.equal(body.op, "insert");
  assert.equal(body.row.mark_id !== undefined, true, "the wire key rides");
  assert.equal(body.row.content_text, "door caw");
  for (const column of ["id", "publish_state", "origin", "lamport_ts", "lamport_origin"]) {
    assert.equal(column in body.row, false, `${column} must never be posted (the door refuses a meta column)`);
  }
  const headers = requests[0].opts.headers;
  assert.equal(headers["content-type"], "application/json");
  assert.equal("authorization" in Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), false,
    "the token is the relay's to inject: the add-on holds none");
  assert.equal(requests[0].opts.redirect, "error");
});

test("ramble: the gateway address is the one the add-on already uses (CROW_GATEWAY_PORT, then PORT, then 3001)", async () => {
  for (const [env, port] of [[ON, 3999], [{ [ADDON_SYNC_DOOR_FLAG]: "1", PORT: "3998" }, 3998], [{ [ADDON_SYNC_DOOR_FLAG]: "1" }, 3001]]) {
    const { handlers, requests } = await ramble({ env });
    await handlers.ramble_caw({ lat: 1, lon: 2, text: "x" });
    assert.equal(requests.length, 1, JSON.stringify(env));
    assert.equal(requests[0].url, `http://127.0.0.1:${port}${ADDON_SYNC_DOOR_PATH}`);
  }
});

test("ramble: an egg row read with SELECT * is posted without the instance-only columns", async () => {
  const { db, handlers, requests } = await ramble({ env: ON });
  await db.execute({
    sql: `INSERT INTO ramble_eggs (egg_id, status, warmth, created_at, lamport_ts) VALUES ('e1', 'incubating', 3, 1, 77)`,
    args: [],
  });
  await handlers.ramble_checkin({});
  const eggPosts = requests.map(bodyOf).filter((b) => b.table === "ramble_eggs");
  assert.ok(eggPosts.length > 0, JSON.stringify(requests.map(bodyOf)));
  for (const body of eggPosts) {
    assert.equal("lamport_ts" in body.row, false);
    assert.equal(body.row.egg_id, "e1");
  }
});

test("ramble: with neither the seal nor the flag nothing is posted and nothing throws", async () => {
  const { handlers, requests } = await ramble({ env: { CROW_GATEWAY_PORT: "3999" } });
  const out = await handlers.ramble_caw({ lat: 1, lon: 2, text: "local only" });
  assert.equal(out.isError, undefined);
  assert.equal(requests.length, 0, "no door without the flag");
});

test("ramble: a refused door call is logged once per hour per reason, never swallowed", async () => {
  let now = 1_000_000;
  let status = 403;
  const { handlers, lines } = await ramble({
    env: ON,
    now: () => now,
    fetchFn: async () => ({ ok: false, status, json: async () => ({ error: "x" }) }),
  });
  await handlers.ramble_caw({ lat: 1, lon: 2, text: "a" });
  await handlers.ramble_caw({ lat: 1, lon: 2, text: "b" });
  assert.equal(lines.length, 1, `one line for two refusals of the same reason: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /403/, "the line names the reason");
  status = 429;
  await handlers.ramble_caw({ lat: 1, lon: 2, text: "c" });
  assert.equal(lines.length, 2, "a different reason is its own line");
  assert.match(lines[1], /429/);
  status = 403;
  now += HOUR + 1;
  await handlers.ramble_caw({ lat: 1, lon: 2, text: "d" });
  assert.equal(lines.length, 3, "the hour has passed: the same reason is logged again");
});

test("ramble: an unreachable door is logged too (the change stays local, the tool still answers)", async () => {
  const { handlers, lines } = await ramble({
    env: ON,
    fetchFn: async () => { throw new Error("connect ECONNREFUSED"); },
  });
  const out = await handlers.ramble_caw({ lat: 1, lon: 2, text: "e" });
  assert.equal(out.isError, undefined, "a door failure never fails the write that already happened");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /unreachable/);
  assert.equal(lines[0].includes("ECONNREFUSED"), false, "never the raw error text");
});

/* --------------------------------------------------------- the sealed path wins */

test("ramble: with the local seal installed the seal wins and no door request is made", async () => {
  const sealed = await installSealedOutbox({ label: "addon-sync-door-ramble" });
  _setEligibilityForTest(() => true);
  const { db, handlers, requests } = await ramble({ env: ON });
  await ensureSyncTables(db);
  try {
    const out = await handlers.ramble_caw({ lat: 1, lon: 2, text: "sealed" });
    assert.equal(out.isError, undefined, JSON.stringify(out));
    assert.equal(requests.length, 0, "NEVER both paths for one change");
    let rows = [];
    for (let i = 0; i < 40 && rows.length === 0; i++) {
      const res = await db.execute("SELECT table_name, op, row_json, outbox_mac, author FROM sync_outbox");
      rows = res.rows;
      if (rows.length === 0) await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(rows.length, 1, "one sealed outbox row");
    assert.equal(rows[0].table_name, "ramble_marks");
    assert.equal(rows[0].op, "insert");
    assert.ok(rows[0].outbox_mac, "sealed");
    assert.equal(rows[0].author, "owner", "the add-on's own process seals as the owner, as before");
    assert.equal(JSON.parse(rows[0].row_json).content_text, "sealed");
  } finally {
    sealed.cleanup();
  }
});