/**
 * T9 (F1 §3.1): the bot sync door's CREDENTIALS, before the door itself exists.
 *
 * The door is `POST /sync-bot/enqueue`, mounted in T12. This file pins the two credentials it will
 * require — and nothing about the route:
 *
 *   1. a bearer of its OWN path-scoped family, `SYNC_BOT_TOKEN` (`pathScopedToken`): a raw value at
 *      `<CROW_HOME>/secrets/sync-bot-token` (0600 in the 0700 secrets dir), rotated at every boot,
 *      with only its keyed verifier stored under the family's own setting key. It validates through
 *      that family alone: no other family's token opens it and its token opens no other family, the
 *      full local token, or the board token. `SYNC_BOT_PATH_RE` is the one path it is accepted on.
 *   2. a signed actor of the new v1 kind `sync` (`scripts/pi-bots/actor-sig.mjs`), its own MAC
 *      domain over (bot, thread, gateway), signable through the loopback signing relay only for a
 *      live session's own tuple (the relay's generic step 6 — `tests/actor-sign-route.test.js` adds
 *      `sync` to the kinds it proves that for).
 *
 * The path regex is asserted directly, as the plan says: the door's mount is T12's.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbClient } from "../servers/db.js";
import { createHash } from "node:crypto";
import { readSetting, writeSetting } from "../servers/gateway/dashboard/settings/registry.js";
import { rotateFamilyTokensAtBoot } from "../servers/gateway/boot/mcp-mounts.js";
import { runSettingsTokenHmacBoot } from "../servers/gateway/boot/token-hmac-settings.js";
import {
  SYNC_BOT_TOKEN, SYNC_BOT_PATH_RE,
  MEMORY_BOT_TOKEN, PROJECTS_BOT_TOKEN, SERVICES_TOKEN, SATELLITE_TOOLS_TOKEN,
  generateLocalToken, generateBoardToken, validateLocalToken, validateBoardToken,
} from "../servers/gateway/local-token.js";
import * as actors from "../scripts/pi-bots/actor-sig.mjs";

let dir, db;
const SAVED = {};
for (const k of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"]) SAVED[k] = process.env[k];

const read = (t) => readFileSync(t.path(), "utf8").trim();
/** What a bot with only DB write access can compute from a token it chose. */
const sha256 = (value) => createHash("sha256").update(String(value)).digest("hex");

before(() => {
  assert.ok(process.env.CROW_SUITE_SCRATCH, "runs only in the scratch suite env");
  dir = mkdtempSync(join(tmpdir(), "sync-door-token-"));
  process.env.CROW_HOME = dir;
  process.env.CROW_DATA_DIR = join(dir, "data");
  mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
  const dbPath = join(dir, "crow.db");
  process.env.CROW_DB_PATH = dbPath;
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: process.env, cwd: join(import.meta.dirname, ".."), stdio: "pipe" });
  db = createDbClient(dbPath);
});

after(() => {
  try { db?.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(SAVED)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/* ------------------------------------------------------------ the token family */

test("the family is sync-bot: its own file, its own stored verifier", async () => {
  assert.equal(SYNC_BOT_TOKEN.name, "sync-bot");
  assert.equal(SYNC_BOT_TOKEN.path(), join(dir, "secrets", "sync-bot-token"));

  const token = await SYNC_BOT_TOKEN.rotate(db);
  assert.match(token, /^[0-9a-f]{64}$/, "a 32-byte hex token");
  assert.equal(statSync(SYNC_BOT_TOKEN.path()).mode & 0o777, 0o600, "the raw value is 0600");
  assert.equal(statSync(join(dir, "secrets")).mode & 0o777, 0o700, "inside the 0700 secrets dir");
  assert.equal(read(SYNC_BOT_TOKEN), token, "the file holds exactly the minted value");
  assert.equal(await SYNC_BOT_TOKEN.validate(db, token), true);

  const stored = await readSetting(db, "mcp_sync_bot_token_hash");
  assert.ok(stored && stored !== token, "only a keyed verifier is stored, never the raw value");
  assert.match(String(stored), /^h1\./, "the family stores the keyed h1 form");
});

test("rotation at every boot: the previous token stops validating, the new one works", async () => {
  const a = await SYNC_BOT_TOKEN.rotate(db);
  const b = await SYNC_BOT_TOKEN.rotate(db);
  assert.notEqual(a, b);
  assert.equal(await SYNC_BOT_TOKEN.validate(db, a), false, "the old boot's token is dead");
  assert.equal(await SYNC_BOT_TOKEN.validate(db, b), true);
  assert.equal(read(SYNC_BOT_TOKEN), b);
  assert.deepEqual(readdirSync(join(dir, "secrets")).filter((f) => f.endsWith(".tmp")), [], "no temp file left behind");
});

test("family isolation: no other family's token opens the sync door, and its token opens nothing else", async () => {
  const sync = await SYNC_BOT_TOKEN.rotate(db);
  const memory = await MEMORY_BOT_TOKEN.rotate(db);
  const projects = await PROJECTS_BOT_TOKEN.rotate(db);
  const services = await SERVICES_TOKEN.rotate(db);
  const satellite = await SATELLITE_TOOLS_TOKEN.rotate(db);
  const local = await generateLocalToken(db);
  const board = await generateBoardToken(db);

  assert.equal(await SYNC_BOT_TOKEN.validate(db, sync), true, "its own token, positive control");
  for (const [name, token] of Object.entries({ memory, projects, services, satellite, local, board })) {
    assert.equal(await SYNC_BOT_TOKEN.validate(db, token), false, `${name} token must not open the sync door`);
  }
  for (const [name, family] of Object.entries({
    memory: MEMORY_BOT_TOKEN, projects: PROJECTS_BOT_TOKEN, services: SERVICES_TOKEN, satellite: SATELLITE_TOOLS_TOKEN,
  })) {
    assert.equal(await family.validate(db, sync), false, `the sync token must not open the ${name} family`);
  }
  assert.equal(await validateLocalToken(db, sync), false, "and it is not the operator's full local token");
  assert.equal(await validateBoardToken(db, sync), false, "nor the board token");

  for (const bad of [undefined, null, "", 0, {}, sync.toUpperCase(), sync + "0"]) {
    assert.equal(await SYNC_BOT_TOKEN.validate(db, bad), false, `junk refused: ${String(bad)}`);
  }
});

test("path scope: the family is accepted on /sync-bot/enqueue and on nothing else", () => {
  assert.equal(SYNC_BOT_PATH_RE.test("/sync-bot/enqueue"), true);
  for (const path of [
    "/sync-bot/enqueue/",
    "/sync-bot",
    "/sync-bot/",
    "/sync-botenqueue",
    "/sync-bot/enqueue/extra",
    "/sync-bot/Enqueue",
    "/Sync-bot/enqueue",
    "/memory-bot/mcp",
    "/projects-bot/mcp",
    "/board/mcp",
    "/instance-sync/project-lookup",
    "/llm/v1/chat/completions",
    "",
  ]) assert.equal(SYNC_BOT_PATH_RE.test(path), false, `not this family's path: ${JSON.stringify(path)}`);
});

test("boot rotation mints it while the core-doors flag is on (and not while it is off)", async () => {
  // The raw file is removed first: if `sync-bot` were not in the boot step's default family list, the
  // file would stay missing after a rotation that reports no failures.
  rmSync(join(dir, "secrets", "sync-bot-token"), { force: true });
  const lines = { log: [], warn: [] };
  // A per-rotation wrapper: the boot step closes each client it opens, and the shared one stays open.
  const createDb = () => new Proxy(db, { get: (t, k) => (k === "close" ? () => {} : (typeof t[k] === "function" ? t[k].bind(t) : t[k])) });
  // The door is mounted under CROW_BOT_CORE_DOORS, so its token is minted under that same flag (e).
  const saved = process.env.CROW_BOT_CORE_DOORS;
  try {
    process.env.CROW_BOT_CORE_DOORS = "0";
    await rotateFamilyTokensAtBoot({ createDb, log: { log: () => {}, warn: () => {} } });
    assert.equal(existsSync(join(dir, "secrets", "sync-bot-token")), false,
      "the flag is off: no door, so no token file is minted for it");
    process.env.CROW_BOT_CORE_DOORS = "1";
    await rotateFamilyTokensAtBoot({ createDb, log: { log: (m) => lines.log.push(m), warn: (m) => lines.warn.push(m) } });
  } finally {
    if (saved === undefined) delete process.env.CROW_BOT_CORE_DOORS;
    else process.env.CROW_BOT_CORE_DOORS = saved;
  }
  assert.equal(lines.warn.length, 0, "no rotation failed: " + lines.warn.join(" | "));
  const minted = readFileSync(join(dir, "secrets", "sync-bot-token"), "utf8").trim();
  assert.equal(minted.length, 64, "the sync-bot token was minted at boot");
  assert.ok(lines.log.includes("[gateway] sync-bot token rotated"), "and reported under its own name: " + lines.log.join(" | "));
  assert.equal(await SYNC_BOT_TOKEN.validate(db, minted), true,
    "the minted value validates against the verifier the boot step stored");
  assert.equal(statSync(join(dir, "secrets", "sync-bot-token")).mode & 0o777, 0o600);
});

test("a bare sha256 of a chosen token planted in the row is refused after the boot conversion", async () => {
  // The forgery a contained bot can mount: `mcp_sync_bot_token_hash` lives in bot-writable
  // dashboard_settings, and an UNREGISTERED family is never marked converted, so its legacy
  // bare-sha256 form would still be accepted — with a token the bot picked.
  const chosen = "bot-chosen-sync-token";
  await writeSetting(db, "mcp_sync_bot_token_hash", sha256(chosen), { scope: "local" });

  const boot = await runSettingsTokenHmacBoot({ db });
  assert.equal(boot.key, "ok", "the boot converted under a real key");
  const entry = boot.families.find((f) => f.family === "mcp_sync_bot_token_hash");
  assert.ok(entry, "the boot treats mcp_sync_bot_token_hash as a settings family: "
    + JSON.stringify(boot.families.map((f) => f.family)));
  assert.equal(entry.state, "converted");
  assert.equal(entry.rotated, true, "the family rotates at boot, so a planted value is replaced, never converted");

  assert.equal(await SYNC_BOT_TOKEN.validate(db, chosen), false,
    "the token whose sha256 was planted is not a credential");
  const stored = String(await readSetting(db, "mcp_sync_bot_token_hash"));
  assert.match(stored, /^h1\./, "the store holds only the keyed form now");
  assert.notEqual(stored, sha256(chosen), "never the planted value");
  const minted = read(SYNC_BOT_TOKEN);
  assert.equal(await SYNC_BOT_TOKEN.validate(db, minted), true,
    "positive control: the token this boot minted is the one that works");
});

/* -------------------------------------------------------------- the actor kind */

/** The v1 (bot, thread, gateway) tuple the door will carry. */
const TUPLE = { botId: "canary", threadId: "gmail:t-1", gatewayType: "gmail" };

test("kind 'sync': a signature over the v1 tuple, its own MAC domain", () => {
  actors._resetActorKeyForTest();
  actors.initGatewayActorKey();

  assert.equal(typeof actors.signSyncActor, "function");
  assert.equal(typeof actors.verifySyncActorSig, "function");

  const sig = actors.signSyncActor(TUPLE);
  assert.match(sig, /^[0-9a-f]{64}$/);
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, sig }), true, "positive control");
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, botId: "other", sig }), false, "bound to the bot");
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, threadId: "gmail:t-2", sig }), false, "bound to the thread");
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, gatewayType: "discord", sig }), false, "bound to the gateway");
  assert.equal(actors.signSyncActor({ ...TUPLE, botId: "  " }), null, "no bot id, no signature");
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, sig: undefined }), false);
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, sig: "not-hex" }), false);
});

test("the replay matrix: a sync signature is not any other kind's, nor any other kind's a sync one", () => {
  actors._resetActorKeyForTest();
  actors.initGatewayActorKey();
  const sig = actors.signSyncActor(TUPLE);

  for (const [name, verify] of Object.entries({
    bot: actors.verifyActorSig,
    memory: actors.verifyMemoryActorSig,
    projects: actors.verifyProjectsActorSig,
    sharing: actors.verifySharingActorSig,
    reports: actors.verifyReportsActorSig,
    artifacts: actors.verifyArtifactsActorSig,
    "board-thread": actors.verifyBoardThreadActorSig,
  })) {
    const args = name === "bot" ? { kind: "bot", ...TUPLE, sig } : { ...TUPLE, sig };
    assert.equal(verify(args), false, `a sync signature must not verify as ${name}`);
  }

  for (const [name, sign] of Object.entries({
    bot: () => actors.signActor({ kind: "bot", ...TUPLE }),
    memory: () => actors.signMemoryActor(TUPLE),
    projects: () => actors.signProjectsActor(TUPLE),
    sharing: () => actors.signSharingActor(TUPLE),
    reports: () => actors.signReportsActor(TUPLE),
    artifacts: () => actors.signArtifactsActor(TUPLE),
    "board-thread": () => actors.signBoardThreadActor(TUPLE),
  })) {
    assert.equal(actors.verifySyncActorSig({ ...TUPLE, sig: sign() }), false, `a ${name} signature must not verify as sync`);
  }
});

test("no key, no sync signature: a process without the per-boot key signs nothing", () => {
  actors._resetActorKeyForTest();
  try {
    assert.equal(actors.hasActorKey(), false);
    assert.equal(actors.signSyncActor(TUPLE), null);
    assert.equal(actors.verifySyncActorSig({ ...TUPLE, sig: "a".repeat(64) }), false);
  } finally {
    actors.initGatewayActorKey();
  }
});

test("the signing relay signs 'sync' only for the tuple it resolved (the same v1 rule the other doors use)", async () => {
  const { ACTOR_SIGN_KINDS } = await import("../servers/gateway/routes/actor-sign.js");
  assert.ok(ACTOR_SIGN_KINDS.includes("sync"), "a key-less bot host asks the relay for this kind");
  actors._resetActorKeyForTest();
  actors.initGatewayActorKey();

  const sig = actors.signKindForTuple("sync", TUPLE);
  assert.match(String(sig), /^[0-9a-f]{64}$/, "the relay's signer has a tuple for 'sync'");
  assert.equal(actors.verifySyncActorSig({ ...TUPLE, sig }), true);
  assert.equal(sig, actors.signSyncActor(TUPLE), "the relay's answer is exactly the door's signature");
  // The relay binds the tuple it checked: another thread signs a different value, and no bot id signs nothing.
  assert.notEqual(actors.signKindForTuple("sync", { ...TUPLE, threadId: "gmail:t-9" }), sig);
  assert.equal(actors.signKindForTuple("sync", { ...TUPLE, botId: "" }), null);
});