#!/usr/bin/env node
/**
 * `session-grant` — issue, list and revoke the credentials a connected Claude session uses on
 * Crow's `/session/*` doors, and recover the store's rollback floor (#95, design §4).
 *
 *   node scripts/cli/session-grant.mjs issue <slug> [--holder=local|keeper] [--label=…]
 *                                              [--doors=memory,projects] [--days=30] [--level=1]
 *                                              [--audience=loopback|origin:https://host:port]
 *                                              [--servers=trello,files]
 *   node scripts/cli/session-grant.mjs list [--json]
 *   node scripts/cli/session-grant.mjs revoke <grant-id>
 *   node scripts/cli/session-grant.mjs reset-floor [--confirm]
 *
 * WHAT IT TOUCHES. The store (`<CROW_HOME>/secrets/session-grants.json`), its floor
 * (`session-grants.floor`), the per-grant token files (`secrets/session-grants/<id>.token`) and one
 * `project_audit_log` row per action — never a token inside the store, and never crow.db as authority.
 * `issue` PRINTS THE TOKEN ONCE (that is the only time it is ever readable in a terminal) and writes
 * it to its 0600 file; `list` NEVER prints one.
 *
 * THE PROJECT is given by slug and verified as the full `{id, uuid, slug}` triple of an ACTIVE
 * project, so a renamed slug or a re-created id cannot inherit a grant.
 *
 * `--servers` TICKS OUTSIDE ADD-ONS, WITH THE OWNER'S OWN ACCOUNT. Each id must be installed. Ticking
 * one lends a connected session the whole add-on, so `issue` prints ONE WARNING LINE per ticked
 * add-on before the token (`warnings` on the issue result, which the dashboard issue dialog reuses).
 * The words come from `servers/shared/session-grants.js`: `accountWarning` for an ordinary account
 * integration or any unfamiliar id, `instanceWideWarning` for an add-on on
 * `GRANT_INSTANCE_WIDE_ADDONS` (its server opens Crow's database or the owner's own account for every
 * project and never reads the caller). Only a reviewed, grant-aware add-on (`studio`, `workspace`,
 * `artifacts`) is quiet.
 *
 * `reset-floor` is the owner-only way back from a lost write (a full disk, a restore that rolled the
 * store back): it refuses while this instance's gateway is running (`gatewayLooksRunning`, the same
 * `/proc` check `scripts/ops/keychain-aad-downgrade.mjs` uses), shows BOTH generations, and needs
 * `--confirm`. Every use is logged as `grant.floor-reset`.
 *
 * THE ISSUE RATE LIMIT IS PER PROCESS. `issueSessionGrant`'s 10-issues-per-minute window lives in
 * the calling process's memory (`servers/shared/session-grants.js`), so two CLI invocations (or a
 * CLI beside a running gateway) do not share it. The caps that must hold across processes are the
 * live-grant counts, and those are read from the store.
 *
 * THE DATABASE MUST BELONG TO THIS CROW_HOME (review LOW). `issue` and `revoke` open crow.db to
 * verify the project triple / write the audit row; a CROW_HOME whose secrets would receive the grant
 * but whose CROW_DB_PATH points at another instance would file the grant against the wrong projects.
 * `dbBelongsToHome` is the same realpath check `scripts/cli/bot-schedules.mjs` uses.
 *
 * HOST-ONLY: it imports the store module, which holds the token-mac key's family.
 */
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import { createDbClient } from "../../servers/db.js";
import {
  GRANT_DOORS, LOCAL_MAX_TTL_MS, KEEPER_TTL_MS,
  activeProjectBySlug, issueSessionGrant, listSessionGrants, revokeSessionGrant,
  resetSessionGrantFloor, sessionGrantsPath, sessionGrantsFloorPath, currentInstallStamps,
  readSessionGrantFloor,
} from "../../servers/shared/session-grants.js";

const USAGE = `Usage:
  node scripts/cli/session-grant.mjs issue <slug> [--holder=local|keeper] [--label=TEXT]
                                            [--doors=memory,projects] [--days=30] [--level=1]
                                            [--audience=loopback|origin:https://host:port]
                                            [--servers=trello,files]
  node scripts/cli/session-grant.mjs list [--json]
  node scripts/cli/session-grant.mjs revoke <grant-id>
  node scripts/cli/session-grant.mjs reset-floor [--confirm]

Defaults for issue: holder=local, doors=memory,projects, level=1, audience=loopback,
days=30 (local grants; at most 90). A keeper grant always lasts 24 h.
--servers ticks outside add-ons by id; every ticked add-on is granted, and each one that is not
reviewed as grant-aware warns you in full before the token is printed (an add-on that reaches your
database or every project warns in stronger words).`;

/** Parse `--key=value` and bare `--flag` arguments. */
function parseFlags(argv) {
  const flags = new Map();
  const rest = [];
  for (const arg of argv) {
    if (typeof arg === "string" && arg.startsWith("--")) {
      const body = arg.slice(2);
      const at = body.indexOf("=");
      if (at === -1) flags.set(body, true);
      else flags.set(body.slice(0, at), body.slice(at + 1));
    } else if (typeof arg === "string" && arg.startsWith("-") && arg !== "-") {
      flags.set(arg.replace(/^-+/, ""), true);
    } else {
      rest.push(arg);
    }
  }
  return { flags, rest };
}

const flagString = (flags, name) => {
  const v = flags.get(name);
  return typeof v === "string" ? v : null;
};

/**
 * Does this home's gateway look like it is running? Linux `/proc` only: a process whose argv names
 * `servers/gateway/index.js` and whose env (or cwd) resolves to this home. Any other platform — and
 * any doubt about reading `/proc` — answers "no" (the operator still has the service manager).
 *
 * `procRoot` is a test seam: a fixture tree with a fake gateway process proves the refusal without
 * starting one.
 */
export function gatewayLooksRunning(home, { procRoot = "/proc" } = {}) {
  if (!home) return false;
  let pids;
  try { pids = readdirSync(procRoot).filter((n) => /^\d+$/.test(n)); } catch { return false; }
  for (const pid of pids) {
    try {
      const argv = readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").split("\0");
      if (!argv.some((a) => a.endsWith("servers/gateway/index.js"))) continue;
      let env = "";
      try { env = readFileSync(`${procRoot}/${pid}/environ`, "utf8"); } catch { /* another user's */ }
      const m = env.match(/(?:^|\0)CROW_HOME=([^\0]*)/);
      if (m && m[1] !== "") {
        if (resolve(m[1]) === resolve(home)) return true;
        continue;
      }
      // A gateway with NO CROW_HOME (the default install) owns `resolveCrowHome()` evaluated for
      // THAT process's HOME — not this CLI's HOME, and not "no instance at all". Without this a
      // default-install gateway read as "not running" and `reset-floor` could rewrite the floor
      // file under a live gateway.
      const h = env.match(/(?:^|\0)HOME=([^\0]*)/);
      if (h && h[1] !== "") {
        // `resolveCrowHome()` for that process: it has no CROW_HOME, so its home is its own
        // `$HOME/.crow` (the resolver's fallback is `homedir()`, i.e. exactly this HOME).
        const owned = resolve(h[1], ".crow");
        if (owned === resolve(home)) return true;
        continue;
      }
      try { if (resolve(readlinkSync(`${procRoot}/${pid}/cwd`)) === resolve(home)) return true; } catch { /* gone */ }
    } catch { /* the process vanished */ }
  }
  return false;
}

/**
 * The crow.db this run would open for this env (CROW_DB_PATH, else the instance data dir's own).
 * null when the env cannot resolve one.
 */
export function instanceDbPath(env = process.env) {
  try {
    return env.CROW_DB_PATH ? resolve(env.CROW_DB_PATH) : join(resolveInstanceDataDir(env), "crow.db");
  } catch {
    return null;
  }
}

/**
 * The crow.db a CLI run may act on must be THIS instance's (review LOW): under CROW_HOME, or the
 * instance data dir's own crow.db. Otherwise the grant's secrets/side-files would be written for one
 * instance while its project triple and audit row were read from another. Same rule as
 * `scripts/cli/bot-schedules.mjs`.
 * @returns {string|null} why not, or null when it belongs
 */
export function dbBelongsToHome(dbFile, crowHome, env = process.env) {
  let db;
  let home;
  try { db = realpathSync(dbFile); home = realpathSync(crowHome); } catch { return "crow.db or CROW_HOME cannot be resolved"; }
  if (db.startsWith(home + sep)) return null;
  try {
    if (db === realpathSync(join(resolveInstanceDataDir(env), "crow.db"))) return null;
  } catch { /* falls through */ }
  return `crow.db (${db}) is not under CROW_HOME (${home}) nor this instance's data dir; set CROW_HOME and CROW_DB_PATH for the same instance`;
}

/** `YYYY-MM-DD HH:MM` for a stored ISO timestamp; the raw value on anything unparsable. */
function stamp(value) {
  const ms = Date.parse(String(value || ""));
  if (!Number.isFinite(ms)) return String(value || "-");
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

/**
 * The CLI's entry point. Every dependency is a seam so a test drives it on a scratch Crow home
 * without a running gateway.
 *
 * @param {{argv?: string[], stdout?: object, stderr?: object, env?: object,
 *   createDb?: Function, procRoot?: string, now?: Function, dbPath?: string}} [deps]
 * @returns {Promise<number>} the exit code
 */
export async function main({
  argv = process.argv.slice(2),
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
  createDb = createDbClient,
  procRoot = "/proc",
  now = Date.now,
  dbPath = null,
} = {}) {
  const out = (s) => stdout.write(s);
  const fail = (s) => { stderr.write(`${s}\n`); return 1; };
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }

  let home;
  try { home = resolveCrowHome(env); } catch (err) { return fail(err && err.message ? err.message : String(err)); }
  const location = { crowHome: home };
  const { flags, rest } = parseFlags(argv);
  const [verb] = rest;
  const args = rest.slice(1);
  // The database check runs for the verbs that open crow.db. A missing file is skipped: an injected
  // `createDb` seam (a test) has no file, and a true first run has not created one yet.
  const dbFile = dbPath || instanceDbPath(env);
  const dbMismatch = dbFile && existsSync(dbFile) ? dbBelongsToHome(dbFile, home, env) : null;
  const refuseForeignDb = () => (dbMismatch ? fail(`refused: ${dbMismatch}; nothing was changed`) : null);

  // ── issue ────────────────────────────────────────────────────────────────
  if (verb === "issue") {
    const foreign = refuseForeignDb();
    if (foreign !== null) return foreign;
    const slug = args[0];
    if (!slug || args.length > 1) return fail(USAGE);
    const holder = flagString(flags, "holder") || "local";
    if (holder !== "local" && holder !== "keeper") return fail("--holder must be local or keeper");
    const doors = (flagString(flags, "doors") || "memory,projects").split(",").map((d) => d.trim()).filter(Boolean);
    const unknown = doors.filter((d) => !GRANT_DOORS.includes(d));
    if (unknown.length) return fail(`unknown door(s): ${unknown.join(", ")}; allowed: ${GRANT_DOORS.join(", ")}`);
    const level = Number(flagString(flags, "level") || 1);
    if (![1, 2, 3].includes(level)) return fail("--level must be 1, 2 or 3");
    const audience = flagString(flags, "audience") || "loopback";
    const days = flagString(flags, "days");
    let ttlMs = null;
    if (days != null) {
      const n = Number(days);
      if (!Number.isFinite(n) || n <= 0) return fail("--days must be a positive number");
      ttlMs = n * 24 * 60 * 60 * 1000;
      if (holder === "local" && ttlMs > LOCAL_MAX_TTL_MS) return fail("a local grant lasts at most 90 days");
      if (holder === "keeper") ttlMs = Math.min(ttlMs, KEEPER_TTL_MS);
    }

    const db = createDb();
    try {
      const project = await activeProjectBySlug(db, slug);
      if (!project.ok) return fail(`not an active project: ${slug}; nothing was written`);
      const stamps = currentInstallStamps(location);
      // `--servers=trello,files` records the install stamps of the hub servers this grant may reach.
      const rawServers = flagString(flags, "servers");
      const requestedServers = (rawServers || "").split(",").map((s) => s.trim()).filter(Boolean);
      const issued = await issueSessionGrant({
        db,
        project: project.project,
        doors,
        level,
        audience,
        servers: requestedServers
          .filter((id) => stamps[id])
          .map((id) => ({ id, installed_at: stamps[id] })),
        // Every TICKED id, so a listed add-on that is not installed yet still earns its warning.
        tickedServerIds: requestedServers,
        holder,
        label: flagString(flags, "label") || `Claude session (${holder}) ${slug} ${stamp(new Date(now()).toISOString())}`,
        createdVia: flagString(flags, "via") === "dashboard" || flagString(flags, "via") === "keeper-start"
          ? flagString(flags, "via") : "cli",
        ttlMs,
        at: now(),
        ...location,
      });
      if (!issued.ok) return fail(`refused: ${issued.reason}; nothing usable was written`);
      const grant = issued.grant;
      // THE WARNINGS (#95 PR 2, fix round 3): one line per ticked add-on that is not grant-aware,
      // printed BEFORE the token, in the exact words `accountWarning` / `instanceWideWarning` build
      // (the dashboard reuses the same lines). A grant with no ticked add-on has none.
      for (const warning of issued.warnings || []) out(`${warning}\n`);
      out("\nSession grant issued. THE TOKEN IS SHOWN ONCE:\n\n");
      out(`  ${issued.token}\n\n`);
      out(`  id        ${grant.id}\n`);
      out(`  project   ${grant.project.slug} (id ${grant.project.id})\n`);
      out(`  doors     ${grant.doors.join(", ")}\n`);
      out(`  holder    ${grant.holder}   level ${grant.level}   audience ${grant.audience}\n`);
      out(`  expires   ${stamp(grant.expires_at)}\n`);
      out(`  token file secrets/session-grants/${grant.id}.token (0600)\n\n`);
      out("  It is not shown again. Revoke it with:\n");
      out(`    node scripts/cli/session-grant.mjs revoke ${grant.id}\n\n`);
      return 0;
    } finally {
      try { db.close?.(); } catch { /* gone */ }
    }
  }

  // ── list ─────────────────────────────────────────────────────────────────
  if (verb === "list") {
    const listing = listSessionGrants({ ...location, now: now() });
    if (!listing.ok) {
      return fail(`the session-grant store is UNUSABLE (${listing.reason}); no grant can be used and nothing was changed. `
        + `Recover it with: node scripts/cli/session-grant.mjs reset-floor`);
    }
    if (flags.get("json") === true) {
      // Never a token: the listing carries the store's own fields only.
      out(`${JSON.stringify({ generation: listing.generation, grants: listing.grants, tombstones: listing.tombstones }, null, 2)}\n`);
      return 0;
    }
    if (!listing.grants.length) {
      out("no session grants\n");
      return 0;
    }
    out(`${listing.grants.length} session grant(s), store generation ${listing.generation}\n\n`);
    for (const g of listing.grants) {
      const state = g.revoked_at ? `revoked ${stamp(g.revoked_at)}` : g.live ? "live" : "expired";
      out(`  ${g.id}  ${state}\n`);
      out(`      project ${g.project?.slug} (id ${g.project?.id})   ${g.holder}   level ${g.level}\n`);
      out(`      doors ${(g.doors || []).join(", ")}   expires ${stamp(g.expires_at)}\n`);
      out(`      ${g.label}\n`);
      if (g.servers?.length) out(`      servers ${g.servers.map((s) => s.id).join(", ")}\n`);
    }
    out("");
    return 0;
  }

  // ── revoke ───────────────────────────────────────────────────────────────
  if (verb === "revoke") {
    const foreign = refuseForeignDb();
    if (foreign !== null) return foreign;
    const id = args[0];
    if (!id || args.length > 1) return fail(USAGE);
    const db = createDb();
    try {
      const revoked = await revokeSessionGrant({ db, id, via: "cli", at: now(), ...location });
      if (!revoked.ok) return fail(`refused: ${revoked.reason}${revoked.reason === "record-missing" ? ` (no such grant: ${id})` : ""}`);
      out(`revoked ${revoked.grant.id} (${revoked.grant.project?.slug}); it stops working on the next request\n`);
      return 0;
    } finally {
      try { db.close?.(); } catch { /* gone */ }
    }
  }

  // ── reset-floor ──────────────────────────────────────────────────────────
  if (verb === "reset-floor") {
    const foreign = refuseForeignDb();
    if (foreign !== null) return foreign;
    if (gatewayLooksRunning(home, { procRoot })) {
      return fail("refused: this instance's gateway is running. Stop it (systemctl --user stop crow-gateway) "
        + "and run this again; nothing was changed.");
    }
    const before = readSessionGrantFloor(location);
    const preview = await resetSessionGrantFloor({ confirm: false, ...location });
    if (!preview.ok) {
      return fail(`refused: the store cannot be blessed (${preview.reason}); nothing was changed`);
    }
    out(`store generation  ${preview.storeGeneration}\n`);
    out(`floor generation  ${before.state === "ok" ? before.generation : "none"}\n`);
    out(`store  ${sessionGrantsPath(location)}\n`);
    out(`floor  ${sessionGrantsFloorPath(location)}\n`);
    if (!(flags.get("confirm") === true)) {
      out("\nnothing was changed. Re-run with --confirm to set the floor to the store's generation.\n");
      return 0;
    }
    const db = createDb();
    try {
      const done = await resetSessionGrantFloor({ db, confirm: true, ...location });
      if (!done.ok) return fail(`refused: ${done.reason}; nothing was changed`);
      if (!done.written) {
        out("the floor already matches the store; nothing was changed\n");
        return 0;
      }
      out(`floor raised to ${done.floor}\n`);
      return 0;
    } finally {
      try { db.close?.(); } catch { /* gone */ }
    }
  }

  return fail(USAGE);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().then(
    (code) => process.exit(code),
    (err) => { process.stderr.write(`${err && err.message ? err.message : err}\n`); process.exit(1); },
  );
}