#!/usr/bin/env node
/**
 * DRY RUN of the `password` conversion (P1b PR 3b of the keyed-token-hashes design), for an operator
 * who wants to see what the next gateway boot will do to a real store BEFORE it does it.
 *
 * Nothing outside its own scratch directory is touched. Every `--db` is COPIED (with its instance id,
 * taken from `<db dir>/instance-id` or `<files-from>/data/instance-id`; a DB it cannot attribute STOPS
 * the run) into a scratch CROW_HOME, and the real converter (`runPasswordPepperBoot`) runs against the
 * copy twice, exactly as the pre-listen boot will.
 *
 * THE KEY IS FRESH. Like the other dry runs, this one starts from a fresh scratch key and an empty
 * scratch era state, NOT from the real box's. On a box that has ALREADY converted (a real key and
 * state file in `secrets/`), the faithful rehearsal is the real-state one (a copy of the real
 * `secrets/` placed under `<--home>/<label>/secrets` first); the fresh-key run only shows what a first
 * conversion would do.
 *
 * PER LABEL it prints, counts and form names only: whether the password row is present (yes/no), its
 * form before (legacy / p2$ / none / junk), converted (0/1), alarms, and the second boot's result. Never
 * a password, a hash, a salt or a key.
 *
 * STOP (exit 1) when: a DB cannot be read or attributed; the key is lost/unusable; the conversion
 * fails or is skipped; the value is junk (it would be REFUSED); a legacy value is not converted; an
 * alarm is raised; the family is not marked converted; or a second pass is not a no-op.
 *
 *   node scripts/ops/password-pepper-dryrun.mjs --db crow=/path/copied/crow.db \
 *     [--files-from ~/.crow] [--home <scratch dir>]
 *
 * Run with the gateway STOPPED. A rehearsal, never the migration itself.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createDbClient } from "../../servers/db.js";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";
import { PASSWORD_FAMILY, forgetTokenMacKey, readState } from "../../servers/shared/token-mac.js";
import {
  forgetForcedPasswordLegacyRefusal, isLegacyPasswordHash, isPepperedPasswordHash,
} from "../../servers/gateway/dashboard/password-pepper.js";
import { runPasswordPepperBoot } from "../../servers/gateway/boot/password-pepper.js";

function usage(code = 2) {
  console.error("usage: node scripts/ops/password-pepper-dryrun.mjs --db <label>=<path> [--db ...]");
  console.error("         [--files-from <CROW_HOME>] [--home <scratch dir>]");
  console.error("  --db <label>=<path>   a COPY of one instance's crow.db to rehearse the conversion on");
  console.error("  --files-from <home>   where that instance's data/instance-id lives if none sits beside the DB");
  console.error("  --home <dir>          scratch CROW_HOME for the rehearsal (default: a fresh temp dir)");
  console.error("Prints per-label counts and one PASS/STOP verdict. Changes nothing outside the scratch dir.");
  process.exit(code);
}

function parseArgs(argv) {
  const out = { dbs: [], filesFrom: null, home: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) usage();
      i += 1;
      return v;
    };
    if (arg === "--db") {
      const spec = value();
      const at = spec.indexOf("=");
      if (at <= 0) usage();
      out.dbs.push({ label: spec.slice(0, at), path: resolve(spec.slice(at + 1)) });
    } else if (arg === "--files-from") out.filesFrom = resolve(value());
    else if (arg === "--home") out.home = resolve(value());
    else if (arg === "--help" || arg === "-h") usage(0);
    else usage();
  }
  if (out.dbs.length === 0) usage();
  return out;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
const problems = [];

function instanceIdFor(dbPath, filesFrom) {
  for (const candidate of [join(dirname(dbPath), "instance-id"), join(filesFrom, "data", "instance-id")]) {
    try {
      const id = readFileSync(candidate, "utf8").trim();
      if (id) return id;
    } catch { /* try the next */ }
  }
  return null;
}

/** The password row's value, or null when there is none. */
async function passwordValue(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value AS value FROM dashboard_settings WHERE key = 'password_hash'", args: [] });
    return rows.length ? String(rows[0].value ?? "") : null;
  } catch (err) {
    if (/no such table/i.test(String(err?.message || ""))) return null;
    throw err;
  }
}

const formOf = (value) => (value === null ? "none" : isPepperedPasswordHash(value) ? "p2$" : isLegacyPasswordHash(value) ? "legacy" : "junk");

async function rehearse({ label, path }, { filesFrom, root }) {
  const home = join(root, label);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, "crow.db");
  const sourceDb = resolve(path);
  if (!existsSync(sourceDb)) {
    problems.push(`${label}: the database does not exist`);
    return;
  }
  copyFileSync(sourceDb, dbPath);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${sourceDb}${suffix}`;
    if (existsSync(sidecar)) {
      try { copyFileSync(sidecar, `${dbPath}${suffix}`); } catch { /* best effort */ }
    }
  }
  const instanceId = instanceIdFor(sourceDb, filesFrom);
  if (!instanceId) {
    problems.push(`${label}: no instance-id beside the DB, so the era mirror could not be attributed`);
    return;
  }
  writeFileSync(join(dataDir, "instance-id"), `${instanceId}\n`, { mode: 0o600 });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });

  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = dataDir;
  process.env.CROW_DB_PATH = dbPath;
  forgetTokenMacKey();
  forgetForcedPasswordLegacyRefusal();

  const db = createDbClient(dbPath);
  try {
    const before = await passwordValue(db);
    const formBefore = formOf(before);

    const first = await runPasswordPepperBoot({ db });
    const second = await runPasswordPepperBoot({ db });

    const afterForm = formOf(await passwordValue(db));
    console.log(`  ${label}  password row present: ${before === null ? "no" : "yes"}; form before: ${formBefore}; form after: ${afterForm}`);
    console.log(`  ${label}  converted: ${first.converted ? 1 : 0}, alarms: ${first.alarms}`);
    console.log(`  ${label}  second boot: converted ${second.converted ? 1 : 0}, alarms ${second.alarms}`);

    if (first.key !== "ok") problems.push(`${label}: no usable token-hmac key (${first.key})`);
    if (!first.family) problems.push(`${label}: the conversion reported no result`);
    if (first.family?.state === "failed") problems.push(`${label}: the conversion FAILED`);
    if (first.family?.state === "skipped") problems.push(`${label}: the conversion was skipped (${first.family.reason})`);
    if (formBefore === "junk") problems.push(`${label}: the password value is neither a legacy hash nor a keyed one and would be REFUSED`);
    if (formBefore === "legacy" && afterForm !== "p2$") problems.push(`${label}: the legacy password was not converted`);
    if (first.alarms) problems.push(`${label}: ${first.alarms} alarm(s) were raised`);
    if (second.converted !== 0) problems.push(`${label}: a second pass converted the password again — the era did not stick`);
    if (second.alarms !== 0) problems.push(`${label}: a second pass still reports ${second.alarms} alarm(s)`);
    if (!readState().families[PASSWORD_FAMILY]?.converted_at) {
      problems.push(`${label}: ${PASSWORD_FAMILY} is not marked converted in the era state`);
    }
  } finally {
    db.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const filesFrom = args.filesFrom || resolveCrowHome();
  const root = args.home || mkdtempSync(join(tmpdir(), `crow-password-pepper-dryrun-${stamp()}-`));
  mkdirSync(root, { recursive: true, mode: 0o700 });

  console.log("");
  console.log(`Rehearsing the ${PASSWORD_FAMILY} conversion on ${args.dbs.length} copied database(s).`);
  console.log(`  scratch CROW_HOME: ${root}`);
  console.log("");
  try {
    for (const spec of args.dbs) {
      console.log(`${spec.label}:`);
      // eslint-disable-next-line no-await-in-loop -- one instance at a time, by design
      await rehearse(spec, { filesFrom, root });
      console.log("");
    }
  } finally {
    if (!args.home) {
      try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  if (problems.length) {
    for (const problem of problems) console.log(`  - ${problem}`);
    console.log(`STOP: the ${PASSWORD_FAMILY} conversion above is not a clean rehearsal (nothing was changed).`);
    return 1;
  }
  console.log(`PASS: the ${PASSWORD_FAMILY} value converts (or there is nothing to convert), nothing is refused,`);
  console.log("and a second boot changes nothing.");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.log(`STOP: the rehearsal failed (${err?.message || err}); nothing was changed.`);
    process.exit(1);
  },
);
