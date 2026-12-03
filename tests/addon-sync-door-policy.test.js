/**
 * The add-on sync door's frozen leaf (servers/shared/addon-sync-door.js): the one code-held list of
 * add-ons, the one op, the per-add-on (table, op) allow-list, the header, the row cap, the sync-meta
 * columns, the per-spawn token and the caps.
 *
 * Two halves of the same promise are pinned here:
 *   - the allow-list is NEVER WIDER than what the add-on's server code really emits, derived by the
 *     same emitting-sink scan tests/sync-door-policy.test.js uses (Ramble's own tool handlers driven
 *     against an emit sink), plus a static scan of every `safeEmit(emit, "<table>", "<op>")` site in
 *     the installed server folder, so a new emit site fails here until it is reviewed;
 *   - the per-10-minute budget is SIZED from the measured worst case of one tool call (the largest
 *     emit fan-out found by driving every bot-callable tool), with headroom above it.
 *
 * In-memory ramble schema; nothing here touches a real instance.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { createClient } from "@libsql/client";

import { initRambleTables } from "../bundles/ramble/server/init-tables.js";
import { mintIncubatingEgg } from "../bundles/ramble/server/eggs.js";
import { createRambleServer } from "../bundles/ramble/server/server.js";
import {
  ADDON_SYNC_ALLOW, ADDON_SYNC_CAPS, ADDON_SYNC_DOOR_ADDONS, ADDON_SYNC_DOOR_FLAG,
  ADDON_SYNC_DOOR_HEADER, ADDON_SYNC_DOOR_METHOD, ADDON_SYNC_DOOR_PATH, ADDON_SYNC_DOOR_STRIP_HEADERS,
  ADDON_SYNC_META_COLUMNS, ADDON_SYNC_ROW_MAX_BYTES, addonIdForSyncToken, addonSyncAllowed,
  addonSyncDoorAllows, addonSyncPairsFor, clearAddonSyncToken, isAddonSyncDoorAddon,
  mintAddonSyncToken, resetAddonSyncCaps, takeAddonSyncSlot,
} from "../servers/shared/addon-sync-door.js";

const REPO = join(import.meta.dirname, "..");
const RAMBLE_SERVER_DIR = join(REPO, "bundles", "ramble", "server");

/** The measured worst-case emit fan-out of ONE bot-callable Ramble tool call (see the last test). */
const MEASURED_MAX_EMITS_PER_CALL = 6;

/* ---------------------------------------------------------------- helpers */

/** Every `safeEmit(emit, "<table>", "<op>")` site in the add-on's installed server folder. */
function staticEmitPairs(dir = RAMBLE_SERVER_DIR) {
  const pairs = new Set();
  const sink = /safeEmit\(\s*emit\s*,\s*"([a-z][a-z0-9_]*)"\s*,\s*"([a-z]+)"/g;
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!/\.(js|mjs|cjs)$/.test(entry.name)) continue;
      const text = readFileSync(path, "utf8");
      let m;
      while ((m = sink.exec(text)) !== null) pairs.add(`${m[1]}.${m[2]}`);
    }
  };
  walk(dir);
  return pairs;
}

const pairKey = (table, op) => `${table}.${op}`;

/* ------------------------------------------------------------ the leaf */

test("the leaf is frozen code: one add-on, one exact op, one header, one row cap", () => {
  assert.deepEqual([...ADDON_SYNC_DOOR_ADDONS], ["ramble"]);
  assert.equal(Object.isFrozen(ADDON_SYNC_DOOR_ADDONS), true);
  assert.equal(ADDON_SYNC_DOOR_METHOD, "POST");
  assert.equal(ADDON_SYNC_DOOR_PATH, "/sync-addon/enqueue");
  assert.equal(ADDON_SYNC_DOOR_HEADER, "x-crow-addon-sync");
  assert.equal(Object.isFrozen(ADDON_SYNC_DOOR_STRIP_HEADERS), true);
  assert.ok(ADDON_SYNC_DOOR_STRIP_HEADERS.includes(ADDON_SYNC_DOOR_HEADER), "the token header is stripped from every add-on request");
  assert.ok(ADDON_SYNC_DOOR_STRIP_HEADERS.includes("authorization"), "and any bearer with it");
  assert.equal(ADDON_SYNC_DOOR_FLAG, "CROW_SYNC_ADDON_DOOR");
  assert.deepEqual([...ADDON_SYNC_META_COLUMNS], ["lamport_ts", "lamport_origin"]);
  assert.equal(ADDON_SYNC_ROW_MAX_BYTES, 16 * 1024);
  assert.equal(Object.isFrozen(ADDON_SYNC_CAPS), true);
  assert.equal(ADDON_SYNC_CAPS.inFlight, 4);
  assert.equal(ADDON_SYNC_CAPS.windowMs, 10 * 60 * 1000);
  assert.equal(Object.isFrozen(ADDON_SYNC_ALLOW), true);
  for (const [addon, table] of Object.entries(ADDON_SYNC_ALLOW)) {
    assert.equal(Object.isFrozen(table), true, addon);
    for (const [name, ops] of Object.entries(table)) assert.equal(Object.isFrozen(ops), true, `${addon}/${name}`);
  }
  // The flag NAME is one string in two places (the wall writes it, Ramble's server reads it as a
  // literal so the bundle env scan can see the read): this pin is what keeps them together.
  const rambleServer = readFileSync(join(RAMBLE_SERVER_DIR, "server.js"), "utf8");
  assert.ok(rambleServer.includes(ADDON_SYNC_DOOR_FLAG), `bundles/ramble/server/server.js must read ${ADDON_SYNC_DOOR_FLAG}`);
});

test("the add-on list is closed: only a listed id may be served", () => {
  assert.equal(isAddonSyncDoorAddon("ramble"), true);
  for (const id of ["Ramble", "ramble ", "studio", "", null, undefined, 42, ["ramble"]]) {
    assert.equal(isAddonSyncDoorAddon(id), false, String(id));
  }
});

test("the allow-list is exactly the emitting-sink scan of Ramble's server folder", () => {
  const scanned = staticEmitPairs();
  assert.ok(scanned.size > 0, "the scan found emit sites at all");
  const listed = new Set(addonSyncPairsFor("ramble").map(([table, op]) => pairKey(table, op)));
  for (const pair of scanned) assert.ok(listed.has(pair), `${pair} is emitted by bundles/ramble/server/ but is not on the door's list`);
  for (const pair of listed) assert.ok(scanned.has(pair), `${pair} is on the door's list but no emit site produces it`);
  assert.equal(listed.size, scanned.size);
  // Both sides of a settings/wallet write are emitted today, and both are served.
  for (const pair of ["ramble_settings.update", "ramble_wallet.insert", "ramble_wallet.update"]) {
    assert.ok(listed.has(pair), pair);
  }
  // `ramble_trades` DOES have server emits (the swap tools) and is served for that reason.
  assert.ok(staticEmitPairs().has("ramble_trades.insert"), "a trade is inserted by the add-on's own server code");
});

test("deletes are exactly the two Ramble emits: marks and blocks", () => {
  const deletes = new Set();
  for (const [table, ops] of Object.entries(ADDON_SYNC_ALLOW.ramble)) {
    for (const op of ops) if (op === "delete") deletes.add(table);
  }
  assert.deepEqual([...deletes].sort(), ["ramble_blocks", "ramble_marks"]);
  for (const [table, ops] of Object.entries(ADDON_SYNC_ALLOW.ramble)) {
    for (const op of ops) assert.ok(["insert", "update", "delete"].includes(op), `${table}.${op}`);
  }
});

test("an unknown (add-on, table, op) triple is never allowed", () => {
  assert.equal(addonSyncAllowed("ramble", "ramble_marks", "insert"), true);
  assert.equal(addonSyncAllowed("ramble", "ramble_marks", "update"), false, "no update site for marks");
  assert.equal(addonSyncAllowed("ramble", "ramble_eggs", "delete"), false, "no delete site for eggs");
  assert.equal(addonSyncAllowed("ramble", "ramble_pet", "insert"), false);
  assert.equal(addonSyncAllowed("ramble", "__proto__", "insert"), false);
  assert.equal(addonSyncAllowed("ramble", "constructor", "insert"), false);
  assert.equal(addonSyncAllowed("ramble", "memories", "insert"), false);
  assert.equal(addonSyncAllowed("studio", "ramble_marks", "insert"), false);
  assert.equal(addonSyncAllowed("ramble", "ramble_marks", null), false);
  assert.equal(addonSyncAllowed(null, "ramble_marks", "insert"), false);
  assert.deepEqual(addonSyncPairsFor("studio"), []);
  assert.deepEqual(addonSyncPairsFor(null), []);
});

/* --------------------------------------------------------- the credential */

test("a sync token maps to the add-on it was minted for, until it is cleared", () => {
  const a1 = mintAddonSyncToken("ramble");
  const a2 = mintAddonSyncToken("ramble");
  assert.match(a1, /^[0-9a-f]{64}$/);
  assert.notEqual(a1, a2, "every spawn gets its own");
  assert.equal(addonIdForSyncToken(a1), "ramble");
  assert.equal(addonIdForSyncToken(a2), "ramble");
  clearAddonSyncToken(a1);
  assert.equal(addonIdForSyncToken(a1), null, "a closed spawn's token is dead");
  assert.equal(addonIdForSyncToken(a2), "ramble", "another spawn's token survives");
  for (const bad of [null, "", "x", a2.toUpperCase(), a2 + "0", ["a"], 42]) assert.equal(addonIdForSyncToken(bad), null, String(bad));
  clearAddonSyncToken(a2);
  assert.equal(addonIdForSyncToken(a2), null);
  assert.throws(() => mintAddonSyncToken("Bad Id"));
  assert.throws(() => mintAddonSyncToken(null));
});

test("the predicate is the exact method and raw target, nothing else", () => {
  assert.equal(addonSyncDoorAllows(ADDON_SYNC_DOOR_PATH, "POST"), true);
  for (const [method, target] of [
    ["GET", ADDON_SYNC_DOOR_PATH],
    ["POST", `${ADDON_SYNC_DOOR_PATH}?x=1`],
    ["POST", `${ADDON_SYNC_DOOR_PATH}/`],
    ["POST", "/Sync-Addon/Enqueue"],
    ["POST", "/SYNC-ADDON/ENQUEUE"],
    ["POST", "/sync-addon%2Fenqueue"],
    ["POST", "/sync-addon"],
    ["POST", "/sync-addon/enqueue/child"],
    ["POST", "/sync-bot/enqueue"],
    ["POST", "/llm/v1/embeddings"],
    ["post", ADDON_SYNC_DOOR_PATH],
  ]) {
    assert.equal(addonSyncDoorAllows(target, method), false, `${method} ${target}`);
  }
  for (const bad of [null, undefined, 42, {}]) {
    assert.equal(addonSyncDoorAllows(bad, "POST"), false);
    assert.equal(addonSyncDoorAllows(ADDON_SYNC_DOOR_PATH, bad), false);
  }
});

test("caps: 4 in flight per add-on id, and a spent slot counts one call", () => {
  resetAddonSyncCaps();
  const a = takeAddonSyncSlot("ramble", { now: 0 });
  const b = takeAddonSyncSlot("ramble", { now: 0 });
  const c = takeAddonSyncSlot("ramble", { now: 0 });
  const d = takeAddonSyncSlot("ramble", { now: 0 });
  assert.ok(a && b && c && d);
  assert.equal(takeAddonSyncSlot("ramble", { now: 0 }), null, "a 5th in flight");
  assert.ok(takeAddonSyncSlot("ramble-other", { now: 0 }), "another add-on id has its own");
  a.spend(); b.spend(); c.spend(); d.spend();
  a.release(); a.release();
  assert.ok(takeAddonSyncSlot("ramble", { now: 1 }), "a release frees the slot, once");
  resetAddonSyncCaps();
  for (const bad of [null, "", "Ramble", 42]) assert.equal(takeAddonSyncSlot(bad), null, String(bad));
});

test("caps: the per-window budget is refused once spent, and moves on with the window", () => {
  resetAddonSyncCaps();
  const limits = { windowMs: 60_000, perWindow: 3, inFlight: 4 };
  for (let i = 0; i < 3; i++) {
    const slot = takeAddonSyncSlot("ramble", { now: 0, limits });
    assert.ok(slot, String(i));
    slot.spend();
    slot.release();
  }
  assert.equal(takeAddonSyncSlot("ramble", { now: 1, limits }), null, "a 4th call in the window");
  const later = takeAddonSyncSlot("ramble", { now: 60_001, limits });
  assert.ok(later, "the window moves on");
  later.release();
  resetAddonSyncCaps();
});

test("caps: an unspent slot consumes no budget (a refused call spends nothing)", () => {
  resetAddonSyncCaps();
  const limits = { windowMs: 60_000, perWindow: 2, inFlight: 4 };
  for (let i = 0; i < 50; i++) {
    const slot = takeAddonSyncSlot("ramble", { now: 0, limits });
    assert.ok(slot, `refused-call slot ${i}`);
    slot.release(); // refused after the slot was taken: never spent
  }
  for (let i = 0; i < 2; i++) {
    const slot = takeAddonSyncSlot("ramble", { now: 0, limits });
    assert.ok(slot, `accepted ${i}`);
    slot.spend();
    slot.release();
  }
  assert.equal(takeAddonSyncSlot("ramble", { now: 0, limits }), null, "the budget is now really gone");
  resetAddonSyncCaps();
});

/* ------------------------------------------------- the measured fan-out */

let emitted = null;
let maxEmits = 0;

before(async () => {
  const db = createClient({ url: ":memory:" });
  await initRambleTables(db);
  const handlers = {};
  const sink = [];
  const compressed = (s) => "02" + createHash("sha256").update(s).digest("hex");
  const fakeDerive = (seed, botId) => ({ secp256k1Pubkey: compressed(seed + botId), secp256k1Priv: Buffer.from(botId) });
  createRambleServer(db, {
    _exposeHandlers: handlers,
    identity: { crowId: "crow_measure", secp256k1Pubkey: compressed("real"), secp256k1Priv: Buffer.from("real") },
    seed: "seed",
    _derive: fakeDerive,
    // The door path is not what this measures: no seal, no flag, so the sink is the emit that ran.
    emit: async (table, op) => { sink.push([table, op]); },
  });
  const at = Date.now();
  await mintIncubatingEgg(db, { now: at, emit: async (table, op) => { sink.push([table, op]); } });

  /** Run one tool the way a chat turn would, and report how many emits it caused. */
  const calls = [];
  const call = async (name, args) => {
    const before = sink.length;
    try { await handlers[name](args ?? {}); } catch { /* a refusal emits nothing */ }
    calls.push({ name, emits: sink.length - before });
  };
  // A full flock and a populated day: the state a real owner's Ramble is in.
  for (let i = 0; i < 6; i++) await call("ramble_claim_nest", { lat: 51.5074 + i * 0.001, lon: -0.1278 });
  await call("ramble_leave_mark", { lat: 51.5074, lon: -0.1278, text: "measure" });
  await call("ramble_caw", { lat: 51.5074, lon: -0.1278, text: "measure caw" });
  await call("ramble_unlock", { mark_id: "none", lat: 51.5074, lon: -0.1278 });
  await call("ramble_checkin", {});
  await call("ramble_query_world", { lat: 51.5074, lon: -0.1278 });
  await call("ramble_pet_state", {});
  await call("ramble_egg_state", {});
  await call("ramble_flock", {});
  await call("ramble_nests", { lat: 51.5074, lon: -0.1278 });
  await call("ramble_moves_today", {});
  await call("ramble_moves_log", { activity: "walk", minutes: 30, effort: "easy" });
  await call("ramble_moves_prefs", { patch: { on: true, level: 2, kinds: ["walk"], equipment: [], limits: [] } });
  await call("ramble_gift_egg", { egg_id: "00000000-0000-4000-8000-000000000000", crow_id: "crow_nobody" });
  await call("ramble_propose_swap", { egg_id: "00000000-0000-4000-8000-000000000000", crow_id: "crow_nobody" });
  await call("ramble_block", { persona: "measure-persona" });
  await call("ramble_unblock", { persona: "measure-persona" });

  emitted = { calls, pairs: [...new Set(sink.map(([table, op]) => pairKey(table, op)))].sort() };
  maxEmits = calls.reduce((n, c) => Math.max(n, c.emits), 0);
});

after(() => { /* nothing held: the db is in-memory */ });

test("the tools really emit what the list names (the list is never wider than the code)", () => {
  assert.ok(emitted.pairs.length > 0, "the tools emitted something at all");
  const listed = new Set(addonSyncPairsFor("ramble").map(([table, op]) => pairKey(table, op)));
  for (const pair of emitted.pairs) {
    assert.ok(listed.has(pair), `${pair} was emitted by a bot-callable tool but is not on the door's list`);
  }
});

test("one tool call's worst-case emit fan-out is pinned, and the budget has headroom above it", () => {
  assert.ok(maxEmits > 0, "the measurement saw emits at all");
  assert.equal(
    maxEmits,
    MEASURED_MAX_EMITS_PER_CALL,
    `the measured fan-out of one Ramble tool call changed: ${JSON.stringify(emitted.calls)}. `
    + "Update ADDON_SYNC_CAPS (sized from this number with headroom) and this pin together",
  );
  assert.ok(
    ADDON_SYNC_CAPS.perWindow >= MEASURED_MAX_EMITS_PER_CALL * 8,
    `the budget (${ADDON_SYNC_CAPS.perWindow}) must carry at least 8x the measured worst case (${MEASURED_MAX_EMITS_PER_CALL})`,
  );
});

test("every emitted table is a real sync table with a natural key (so the door's validator can judge it)", async () => {
  const { SYNCED_TABLES, shouldSyncRow } = await import("../servers/sharing/instance-sync.js");
  for (const [table] of addonSyncPairsFor("ramble")) {
    assert.ok(SYNCED_TABLES.includes(table), `${table} is synced`);
  }
  // The shared validator (R3) is what refuses a `local.` settings key and a pet row that is not 'self'.
  assert.equal(shouldSyncRow("ramble_settings", { key: "local.session_id", value: "x" }), false);
  assert.equal(shouldSyncRow("ramble_settings", { key: "grid.public.nostr", value: "1" }), true);
  assert.equal(shouldSyncRow("ramble_pet", { owner: "someone" }), false);
  assert.equal(shouldSyncRow("ramble_pet", { owner: "self" }), true);
});