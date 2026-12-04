/**
 * F1 — the sync-outbox review CLI installs the seal before EVERY verb.
 *
 * THE BUG (found in prod, 2026-12-04). `node scripts/cli/sync-outbox-review.mjs --close-window`, run
 * as the gateway user with a perfectly good `<CROW_HOME>/secrets/sync-outbox.key`, always answered
 * `not closed: no-seal`: `closeHeldWindow()` never installed the seal (`ensureSeal()`), which only
 * `--send` did, so the seam slot in `servers/shared/sync-outbox-seam.js` was empty and
 * `closeOutboxWindowSealed` refused. `--show <id>` has the same gap the other way round: with no seal
 * `idInRangeSealed` fails CLOSED, so an id INSIDE its table's window is reported as "outside this
 * table's window"; `--list` files every held row as post-window because it cannot read the ledger's
 * `window_set` (`readOutboxWindowSetSealed` answers `no-seal`).
 *
 * WHY THE EXISTING TESTS MISSED IT. `tests/sync-outbox-review.test.js` installs a seal in its own
 * process (the `sealed` fixture), so every in-process CLI call there ran with a seal already present.
 * Here the CLI is a CHILD process (`execFileSync`), exactly as an operator runs it, so the only seal
 * it can have is the one the CLI itself installs. Nothing in this file installs a seal in this
 * process: the scratch Crow home holds the derived key and the ledger, the child does the rest.
 *
 * Own scratch CROW_HOME / data dir / crow.db; never the real ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { heldDigest } from "../servers/shared/sync-outbox-review.js";
import { writeSealedOutboxKey } from "./helpers/sealed-outbox.mjs";

const REPO = join(import.meta.dirname, "..");
const CLI = "scripts/cli/sync-outbox-review.mjs";
const LEDGER_FILE = "sync-outbox-generations.json";
/** A fixed `updated_at`, so "the close really wrote the ledger" is observable. */
const FIXED_AT = "2020-01-01T00:00:00.000Z";
/**
 * The five integer-id tables, seeded LOW (the boot converter's job on a real box), so an id of 5 is
 * inside its table's window and an id of 5000 is outside it.
 */
const HW = Object.freeze({
  memories: 100, research_notes: 100, shared_items: 100, relay_config: 100, glasses_note_sessions: 100,
});

/** `<home>/secrets/sync-outbox-generations.json` (the host ledger the seal reads and writes). */
const ledgerPathOf = (home) => join(home, "secrets", LEDGER_FILE);

/** The ledger as `sync-outbox-seal.js` writes it: 0600, in the 0700 secrets dir. */
function writeLedger(home, { hw = HW, windowSet = {} } = {}) {
  const path = ledgerPathOf(home);
  const doc = { v: 1, next: 0, entries: {}, hw, window_set: windowSet, updated_at: FIXED_AT };
  writeFileSync(path, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

const readLedger = (home) => JSON.parse(readFileSync(ledgerPathOf(home), "utf8"));

/** A scratch instance: `<root>/<name>` (the Crow home) with `<home>/data/crow.db` and `secrets/`. */
function makeHome(root, name, { key = true } = {}) {
  const home = join(root, name);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const secrets = join(home, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  chmodSync(secrets, 0o700);
  // `writeSealedOutboxKey` writes exactly the shape the gateway's boot writes (32 raw bytes, 0600),
  // and installs NOTHING in this process.
  if (key) writeSealedOutboxKey(home);
  return { home, dataDir, dbPath: join(dataDir, "crow.db") };
}

/** The instance env an operator's CLI run carries. */
const envOf = (inst) => ({
  ...process.env, CROW_HOME: inst.home, CROW_DATA_DIR: inst.dataDir, CROW_DB_PATH: inst.dbPath,
});

/** Create the instance's crow.db (+ the F1 sync tables) with the same binaries a real box uses. */
async function initInstanceDb(inst) {
  execFileSync(process.execPath, ["scripts/init-db.js"], { cwd: REPO, env: envOf(inst), stdio: "pipe" });
  const db = createDbClient(inst.dbPath);
  try { await ensureSyncTables(db); } finally { db.close(); }
}

/** A raw INSERT into sync_outbox: exactly what a bot with crow.db write access does. */
async function insertHeld(inst, { table = "memories", op = "insert", rowJson, lamport = 3 } = {}) {
  const db = createDbClient(inst.dbPath);
  try {
    const { rows } = await db.execute({
      sql: `INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, author)
            VALUES (?, ?, ?, ?, 'bot:test') RETURNING id`,
      args: [table, op, rowJson, lamport],
    });
    return Number(rows[0].id);
  } finally { db.close(); }
}

/**
 * The CLI as an OPERATOR runs it: a fresh process with no seal in it, so the seal can only come from
 * the CLI's own install over this Crow home's derived key.
 * @returns {{code: number, stdout: string, stderr: string}}
 */
function runCli(args, inst) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: REPO, env: envOf(inst), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout: String(stdout), stderr: "" };
  } catch (err) {
    return { code: Number(err.status ?? 1), stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
  }
}

let root;
/** The home the bug report used: a valid derived key, a seeded ledger, a crow.db. */
let sealed;
/** The same shape, with NO key file: the seal cannot install from it, so every verb must refuse. */
let keyless;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "crow-sync-outbox-cli-seal-"));
  sealed = makeHome(root, "home");
  writeLedger(sealed.home);
  await initInstanceDb(sealed);

  keyless = makeHome(root, "home-no-key", { key: false });
  writeLedger(keyless.home);
  await initInstanceDb(keyless);
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

// ── the deploy step ──────────────────────────────────────────────────────────────────────────────

test("--close-window installs the seal from the key file: it closes the window with nothing held", () => {
  const before = readLedger(sealed.home);
  assert.deepEqual(before.window_set, {}, "the fixture starts with no deploy-window snapshot");
  assert.equal(before.updated_at, FIXED_AT);

  const run = runCli(["--close-window"], sealed);

  assert.equal(run.code, 0, `the deploy step must succeed with a usable key in secrets/ (stderr: ${run.stderr})`);
  assert.match(run.stdout, /window closed/);
  assert.equal(run.stdout.includes("no-seal"), false, "no verb may answer `no-seal` with a usable key here");
  const after = readLedger(sealed.home);
  assert.deepEqual(after.window_set, {}, "the deploy-window class is empty: nothing was held");
  assert.notEqual(after.updated_at, FIXED_AT, "the close really wrote the ledger");
});

// ── the two reads that judge through the seal ────────────────────────────────────────────────────

test("--show reports an in-range held id as sendable, and --list reads the deploy-window class from the ledger", async () => {
  const rowJson = '{"id": 5, "content": "cli seal row"}';
  const id = await insertHeld(sealed, { rowJson });

  const shown = runCli(["--show", String(id)], sealed);
  assert.equal(shown.code, 0, `--show must succeed (stderr: ${shown.stderr})`);
  assert.equal(/outside this table's window/.test(shown.stdout), false,
    `id 5 is inside memories' window (hw 100), so it is sendable: ${shown.stdout}`);
  assert.match(shown.stdout, /If this is yours:/, "--show offers the send this row can still take");
  const digest = heldDigest({ table_name: "memories", op: "insert", row_json: rowJson });
  assert.ok(shown.stdout.includes(digest), "the digest the send must repeat is shown");

  // What a closed deploy window leaves behind: id -> digest. --list reads it through the seal.
  writeLedger(sealed.home, { windowSet: { [String(id)]: digest } });
  const listed = runCli(["--list"], sealed);
  assert.equal(listed.code, 0, `--list must succeed (stderr: ${listed.stderr})`);
  assert.match(listed.stdout, /== deploy-window/, `the snapshotted row is the deploy-window class: ${listed.stdout}`);
  assert.equal(listed.stdout.includes("== post-window"), false, "it is not filed as post-window");
});

// ── no key file: refuse, and write nothing ──────────────────────────────────────────────────────

test("--close-window refuses and writes nothing when this Crow home has no key file", async () => {
  await insertHeld(keyless, { rowJson: '{"id": 5, "content": "held on a box with no derived key"}' });
  const ledgerBefore = readFileSync(ledgerPathOf(keyless.home), "utf8");

  const run = runCli(["--close-window"], keyless);

  assert.equal(run.code, 1, "a refused verb exits 1 (2 is a usage / precondition error)");
  assert.equal(run.stdout.trim(), "", "the refusal prints no result");
  assert.match(run.stderr, /not closed:/);
  assert.match(run.stderr, /Crow cannot seal a sync change here/, "the same text ensureSeal() uses");
  assert.match(run.stderr, /no usable sync-outbox\.key/);
  assert.equal(readFileSync(ledgerPathOf(keyless.home), "utf8"), ledgerBefore, "nothing was written");
  assert.deepEqual(readLedger(keyless.home).window_set, {}, "the deploy-window snapshot is untouched");
});