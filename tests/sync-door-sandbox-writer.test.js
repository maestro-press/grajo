/**
 * T14 (F1 §3.6): THE SANDBOX WRITER — `emitOrQueue`'s DOOR MODE.
 *
 * A contained bot's stdio child has no derived key (`secrets/` is masked), so it cannot seal an
 * outbox row. When the engine handed it the door's three env names (`CROW_SYNC_DOOR_URL`,
 * `_TOKEN`, `_ACTOR` — minted by `scripts/pi-bots/mcp_writer.mjs`), the write leaves the box the one
 * way it may: `POST {table, op, key}` to this instance's `/sync-bot/enqueue`. The gateway re-reads
 * the LIVE row; nothing is queued locally.
 *
 * What this pins:
 *   - the body is EXACTLY `{table, op, key}` — never a row, never a payload — and `key` carries only
 *     the columns the door's frozen policy names for that (table, op);
 *   - the door's own bearer and the signed `sync` actor travel as headers;
 *   - NOTHING is written locally: no `sync_outbox` row, no SQL statement at all (the db client here
 *     fails on the first one, so a stray write is a failure rather than a silent row);
 *   - an op the policy refuses (a memory update, a table off the list) is NOT posted: it simply
 *     stays local — and that now includes every Ramble table (the F1 review took them off the list),
 *     so a bot's Ramble write is refused nowhere and retried never: it just stays on this box;
 *   - a URL that is not this box's door (a foreign host, a foreign path, a query) is refused before
 *     any request, with one log line;
 *   - a failed request (500, or nothing listening) is one log line and a quiet `null`, never a throw;
 *   - a process that CAN seal never uses the door, even with the env present.
 *
 * Scratch CROW_HOME + data dir; a loopback recorder stands in for the gateway. Nothing here touches
 * a real instance and no request leaves 127.0.0.1.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "sync-door-writer-"));
const HOME = join(root, "home");
const DATA = join(root, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_DISABLE_INSTANCE_SYNC"]) SAVED[key] = process.env[key];
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
const DB_FILE = process.env.CROW_DB_PATH;
const REPO = join(import.meta.dirname, "..");

/** The door's three env names and its one path (the policy module holds the same constants). */
const DOOR_ENV_NAMES = ["CROW_SYNC_DOOR_URL", "CROW_SYNC_DOOR_TOKEN", "CROW_SYNC_DOOR_ACTOR"];
const DOOR_PATH = "/sync-bot/enqueue";

const TOKEN = "sk_" + "7".repeat(43);
const BOT = "door-bot-b";
const SIG = "9".repeat(64);

let E = null;   // sync-emit
let recorder = null;
let doorUrl = null;
let requests = [];
let status = 200;

/** A db client that fails on ANY statement: local writing is what this suite forbids. */
function forbiddenDb() {
  const statements = [];
  return {
    statements,
    async execute(arg) {
      statements.push(typeof arg === "string" ? arg : arg?.sql);
      throw new Error("the sandbox writer must not touch the database");
    },
  };
}

const row = (extra = {}) => ({ section_key: "notes", section_title: "Notes", content: "body", sort_order: 100, enabled: 1, device_id: null, ...extra });

/** The three names the bot engine mints for a policy server's stdio block. */
function useDoor(overrides = {}) {
  process.env.CROW_SYNC_DOOR_URL = overrides.url ?? doorUrl;
  process.env.CROW_SYNC_DOOR_TOKEN = overrides.token ?? TOKEN;
  process.env.CROW_SYNC_DOOR_ACTOR = overrides.actor ?? JSON.stringify({
    kind: "sync", id: BOT, thread: "t-1", gateway: "gmail", sig: SIG,
  });
}
function clearDoor() {
  for (const name of DOOR_ENV_NAMES) delete process.env[name];
}

/** Capture console.warn while `fn` runs. */
async function warnings(fn) {
  const seen = [];
  const orig = console.warn;
  console.warn = (...a) => { seen.push(a.map(String).join(" ")); };
  try { await fn(); } finally { console.warn = orig; }
  return seen;
}

/** Close a server without waiting on a keep-alive socket (undici holds one open). */
function closeServer(server) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try { server.closeAllConnections(); } catch { /* never listened */ }
    try { server.close(done); } catch { done(); }
    setTimeout(done, 2000).unref();
  });
}

before(async () => {
  E = await import("../servers/shared/sync-emit.js");
  recorder = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(status === 200 ? { ok: true } : { error: "refused" }));
    });
  });
  await new Promise((resolve) => recorder.listen(0, "127.0.0.1", resolve));
  doorUrl = `http://127.0.0.1:${recorder.address().port}${DOOR_PATH}`;
  E._setEligibilityForTest(() => true);
  E._resetNoSealNoticeForTest();
}, { timeout: 120_000 });

after(async () => {
  // Never let one failing step strand the loopback server: an open handle keeps this file's
  // process alive, which would look like a hung run instead of a failed suite.
  try {
    clearDoor();
    E._setEligibilityForTest(null);
  } finally {
    if (recorder) await closeServer(recorder);
    for (const [key, value] of Object.entries(SAVED)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmScratch(root);
  }
});

/* ------------------------------------------------------------------- the happy path */

test("the door POST carries exactly {table, op, key} and the door's credentials, and writes nothing locally", async () => {
  requests = [];
  status = 200;
  useDoor();
  const db = forbiddenDb();
  const result = await E.emitOrQueue(null, db, "crow_context", "insert", row());

  assert.equal(requests.length, 1, "one request");
  const sent = requests[0];
  assert.equal(sent.method, "POST");
  assert.equal(sent.url, DOOR_PATH);
  assert.deepEqual(Object.keys(sent.body).sort(), ["key", "op", "table"], "no row, no payload, no extra field");
  assert.equal(sent.body.table, "crow_context");
  assert.equal(sent.body.op, "insert");
  assert.deepEqual(sent.body.key, { section_key: "notes" }, "only the policy's key column");
  assert.equal(sent.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sent.headers["x-crow-actor-kind"], "sync");
  assert.equal(sent.headers["x-crow-actor-id"], BOT);
  assert.equal(sent.headers["x-crow-actor-thread"], "t-1");
  assert.equal(sent.headers["x-crow-actor-gateway"], "gmail");
  assert.equal(sent.headers["x-crow-actor-sig"], SIG);
  assert.equal(String(sent.headers["content-type"]).startsWith("application/json"), true);
  assert.equal(JSON.stringify(sent.body).includes("content"), false, "the row's content never travels");
  assert.deepEqual(db.statements, [], "not one SQL statement: nothing was written locally");
  assert.equal(result && result.door, true);
});

test("a memories insert sends the id, never the content", async () => {
  requests = [];
  useDoor();
  const db = forbiddenDb();
  await E.emitOrQueue(null, db, "memories", "insert", { id: 41, content: "secret", category: "general", project_uuid: "a".repeat(32) });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body, { table: "memories", op: "insert", key: { id: 41 } });
  assert.deepEqual(db.statements, []);
});

test("a Ramble row never leaves: the list does not serve it, so nothing is posted and nothing complains", async () => {
  requests = [];
  useDoor();
  let result;
  const seen = await warnings(async () => {
    result = await E.emitOrQueue(null, forbiddenDb(), "ramble_marks", "insert", { mark_id: "mark-1", note: "content" });
    await E.emitOrQueue(null, forbiddenDb(), "ramble_eggs", "update", { egg_id: "egg-1" });
  });
  assert.equal(requests.length, 0, "the door's frozen list refuses every Ramble table, so no request is made");
  assert.equal(result, null, "a quiet null: the change stays local");
  assert.deepEqual(seen, [], "and it is the ordinary local case, not a fault worth a log line");
});

/* ------------------------------------------------------------------- what stays local */

test("an op the door refuses (a memory update) is not posted at all", async () => {
  requests = [];
  useDoor();
  const db = forbiddenDb();
  const result = await E.emitOrQueue(null, db, "memories", "update", { id: 7, content: "local only" });
  assert.equal(requests.length, 0, "the door would refuse it: it simply stays local");
  assert.equal(result, null);
  await E.emitOrQueue(null, db, "memories", "delete", { id: 7 });
  assert.equal(requests.length, 0);
});

test("a table off the allow-list is not posted", async () => {
  requests = [];
  useDoor();
  await E.emitOrQueue(null, forbiddenDb(), "contacts", "insert", { crow_id: "crow:someone" });
  await E.emitOrQueue(null, forbiddenDb(), "providers", "update", { id: "p1" });
  assert.equal(requests.length, 0);
});

test("with no door env, the no-seal path writes nothing (unchanged)", async () => {
  requests = [];
  clearDoor();
  const db = forbiddenDb();
  let result;
  await warnings(async () => {
    result = await E.emitOrQueue(null, db, "crow_context", "insert", row());
  });
  assert.equal(result, null);
  assert.equal(requests.length, 0);
  assert.deepEqual(db.statements, []);
});

/* --------------------------------------------------------------------- the URL rule */

test("a URL that is not this box's door is refused before any request, with one log line", async () => {
  requests = [];
  const bad = [
    `${doorUrl}?x=1`,
    `${doorUrl}/extra`,
    `http://127.0.0.1:${recorder.address().port}${DOOR_PATH}/`,
    `http://192.0.2.10:3001${DOOR_PATH}`,
    `https://127.0.0.1:${recorder.address().port}${DOOR_PATH}`,
    "file:///tmp/sock",
    "not a url",
  ];
  for (const url of bad) {
    useDoor({ url });
    // Each case is "the first line of the day" for its own reason, so the once-per-24-h notice is
    // observable every time.
    E._resetDoorNoticeForTest();
    E._resetNoSealNoticeForTest();
    const seen = await warnings(async () => {
      const result = await E.emitOrQueue(null, forbiddenDb(), "crow_context", "insert", row());
      assert.equal(result, null, url);
    });
    assert.equal(requests.length, 0, `${url}: nothing was sent`);
    assert.ok(seen.length >= 1, `${url}: it said so`);
  }
});

test("an incomplete door env (no token, a malformed actor) is no door at all", async () => {
  requests = [];
  const incomplete = [
    { token: "" },
    { actor: "{}" },
    { actor: JSON.stringify({ kind: "bot", id: BOT, sig: SIG }) },
    { actor: JSON.stringify({ kind: "sync", id: BOT }) },
  ];
  for (const overrides of incomplete) {
    useDoor(overrides);
    E._resetDoorNoticeForTest();
    E._resetNoSealNoticeForTest();
    await warnings(async () => {
      assert.equal(await E.emitOrQueue(null, forbiddenDb(), "crow_context", "insert", row()), null);
    });
  }
  assert.equal(requests.length, 0);
});

/* ------------------------------------------------------------------------ the failure */

test("a refused or unreachable door is one log line and a quiet null, never a throw", async () => {
  requests = [];
  useDoor();
  status = 500;
  E._resetDoorNoticeForTest();
  const seen = await warnings(async () => {
    const result = await E.emitOrQueue(null, forbiddenDb(), "crow_context", "insert", row());
    assert.equal(result, null);
  });
  assert.equal(requests.length, 1);
  assert.ok(seen.length >= 1);
  assert.equal(JSON.stringify(seen).includes(TOKEN), false, "the token is never logged");

  // nothing listening: a connection that cannot be made is the same quiet refusal
  const saved = process.env.CROW_SYNC_DOOR_URL;
  process.env.CROW_SYNC_DOOR_URL = `http://127.0.0.1:1${DOOR_PATH}`;
  E._resetDoorNoticeForTest();
  const seen2 = await warnings(async () => {
    assert.equal(await E.emitOrQueue(null, forbiddenDb(), "crow_context", "insert", row()), null);
  });
  assert.ok(seen2.length >= 1);
  process.env.CROW_SYNC_DOOR_URL = saved;
});

/* ------------------------------------------------- a process that can seal never uses the door */

test("a process holding the derived key seals and never calls the door", async () => {
  requests = [];
  status = 200;
  useDoor();
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });
  const { installSealedOutbox } = await import("./helpers/sealed-outbox.mjs");
  const { createDbClient } = await import("../servers/db.js");
  const sealed = await installSealedOutbox({ label: "sandbox-writer", highWater: { memories: 100 } });
  const db = createDbClient(DB_FILE);
  try {
    const result = await E.emitOrQueue(null, db, "crow_context", "insert", row());
    assert.ok(result && result.queued === true, JSON.stringify(result));
    const n = Number((await db.execute("SELECT COUNT(*) AS n FROM sync_outbox")).rows[0].n);
    assert.equal(n, 1, "one sealed row, locally");
    assert.equal(requests.length, 0, "the door was not called by a keyed process");
  } finally {
    try { db.close(); } catch { /* closed */ }
    sealed.cleanup();
  }
});