#!/usr/bin/env node

/**
 * Crow Gateway — Streamable HTTP + SSE Server
 *
 * Exposes crow-memory, crow-projects, crow-sharing, crow-storage, and crow-blog
 * as HTTP endpoints for remote access. Supports both Streamable HTTP (2025-03-26)
 * and legacy SSE (2024-11-05) transports for maximum platform compatibility.
 * OAuth 2.1 with Dynamic Client Registration.
 *
 * Routes:
 *   POST|GET|DELETE /{server}/mcp  — Streamable HTTP (memory, projects, sharing, storage, blog, tools)
 *   POST|GET|DELETE /router/mcp   — Consolidated router (category tools instead of the full raw tool surface; major context reduction)
 *   GET  /{server}/sse             — SSE transport init
 *   POST /{server}/messages        — SSE message handling
 *   POST /storage/upload           — Multipart file upload
 *   GET  /storage/file/:key        — File download (presigned redirect)
 *   GET  /blog                     — Public blog index
 *   GET  /blog/:slug               — Public blog post
 *   GET  /blog/feed.xml            — RSS 2.0 feed
 *   GET  /blog/feed.atom           — Atom feed
 *   GET  /dashboard/*              — Crow's Nest UI
 *   POST /dashboard/bundles/api/*  — Bundle lifecycle API (install, uninstall, start, stop)
 *   GET  /discover/profile          — Contact discovery (opt-in public profile)
 *   POST /relay/store              — Peer relay store-and-forward
 *   GET  /relay/fetch              — Peer relay fetch pending blobs
 *   GET  /crow.md                  — Cross-platform behavioral context
 *   GET  /health                   — Health check
 *   GET  /setup                    — Integration status page
 *   OAuth routes (/.well-known/*, /authorize, /token, /register)
 */

// FIRST import: the instance-path boot gate (queue item 33) must be evaluated
// before every other module in this graph. Keep it the first import.
import "./boot/run-instance-paths-gate.js";

import { writeSync } from "node:fs";

// L0.1 import-check seam — the FIRST body statement (imports above are hoisted
// and all evaluated before this line, so reaching it proves the whole static
// graph loaded). An updater spawns this file with CROW_GATEWAY_IMPORT_CHECK=1
// before init-db and before any restart into the pulled sha; nothing below may
// move above it, and nothing here touches the DB. writeSync, not console.log:
// process.exit() straight after an async stdout write truncates the token on a
// pipe and turns a healthy tree into a false rollback.
if (process.env.CROW_GATEWAY_IMPORT_CHECK === "1") {
  writeSync(1, "crow-gateway-import-ok\n");
  process.exit(0);
}

import { resolve as resolvePath, dirname as dirnamePath } from "node:path";
import { fileURLToPath } from "node:url";

const __gatewayDir = dirnamePath(fileURLToPath(import.meta.url));
const __appRoot = resolvePath(__gatewayDir, "../..");
// Hooks and fsmonitor off for every git command this process runs: an installed
// checkout points core.hooksPath INTO the tree, so no git call here may run the
// tree's own hooks (F1 — "every call", including a read-only rev-parse).
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
// Export the repo root so spawned addon children (bundle MCP servers) can
// resolve shared servers/ modules without a hardcoded repo-relative path —
// see bundles/maker-lab/server/app-root.js (BH-4 phase 2).
process.env.CROW_APP_ROOT ||= __appRoot;
// The checkout .env is applied by ./boot/run-instance-paths-gate.js (the first
// import above), so import-time constants already see its values.
// The gateway is the registered add-on unsealer for this process (PR1, 0.5).
registerAddonUnsealer("gateway");
// M1: THIS process is the gateway, so it is the one process allowed to judge a
// Crow door URL on this host as anything other than "door-url-from-child"
// (models/local-model-servers.js). Children — the memory MCP server, a pi-bots
// host process, a bundle server — never reach this line and fail closed.
markGatewayProcess();

import { mcpAuthRouter, createOAuthMetadata } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { createBearerAuthMiddleware } from "./bearer-auth.js";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import express from "express";
import rateLimit from "express-rate-limit";
import { generalLimiterSkip, dashboardLoginKey, createOAuthLimiter } from "./middleware/rate-limit.js";
import { trustedProxyList, resolveClientMiddleware, warnLoopbackProxiedDoors } from "../shared/peer-class.js";
import cors from "cors";
import { crowdsecMiddleware } from "./middleware/crowdsec.js";
import { rejectFunneledMiddleware } from "./funnel.js";
import { refuseRelayedInternal } from "./middleware/internal-guard.js";
import { gatewayListenPort } from "./listen-port.js";
import { startActivatedProxySocket, closeProxySocket } from "./proxy-socket.js";
// Crow Recurring Reports' public door (a recipient's page and comment box), on its own
// systemd-activated unix socket. Imported here because the gateway is the one process
// that holds the keychain seed and the artifacts runtime a recipient page needs.
import { closeDoorServer, startActivatedDoor } from "./reports/public-door.js";
import { gatewayListenHost } from "./listen-host.js";
import { markGatewayProcess } from "./models/local-model-servers.js";

import { validateRoomToken } from "../sharing/server.js";
import { createDbClient } from "../db.js";
// Keyed verifiers for the paired-instance bearer (`crow_instances.auth_token_hash`, family
// `peer:inbound`). A SIDE-EFFECT import: loading this module INSTALLS its find/mint
// implementation into the host-only seam (servers/shared/peer-bearer.js) that the bot-reachable
// `instance-registry.js` calls, which is how that module validates and rotates a peer bearer
// without ever importing the token HMAC key (tests/bot-seed-import-guard.test.js). It is static,
// so the seam is installed before any route or middleware can run.
import "./peer-inbound-token.js";
import { createOAuthProvider, initOAuthTables } from "./auth.js";
import { setOAuthProvider } from "./oauth-consent.js";
import { resolveIssuerUrl, issuerSource } from "./issuer-url.js";
import { loadDynamicBackends } from "./proxy.js";
import { dashboardAuth } from "./dashboard/auth.js";
import { fetchMetadataGate } from "./dashboard/fetch-metadata.js";
import { SessionManager } from "./session-manager.js";
import { startParentWatch } from "./parent-watch.js";
// Boot guard bookkeeping (audit N1c-3 L1): an exit we asked for must not count
// toward the launcher's crash threshold. Static import so a shutdown handler
// never has to await a dynamic one mid-exit.
import { markPlanned } from "./boot-guard-state.js";
// The process-wide "our own shutdown has begun" marker (Perch's interrupted
// exits). Static and side-effect free: gracefulShutdown sets it synchronously
// as its first statement, so no cold module load can lose the race with a
// child's exit.
import { markGatewayStopping } from "../shared/gateway-stopping.js";
import { generateInstructions } from "../shared/instructions.js";
// Add-on secrets (PR1): this process is the one allowed to unseal a listed add-on secret into
// a child's env. A module shared with an add-on child calls processUnsealer() and gets null
// there, so a child can never unseal its siblings' keys (0.5).
import { registerAddonUnsealer } from "../shared/addon-secrets.js";
// startAutoUpdate/startScheduler/connectedServers/initProxyServers/loadRemoteInstances
// are imported directly by boot/post-listen.js (not needed here).
import { initWebPush } from "./push/web-push.js";
import { join } from "node:path";
import { mountPublicEndpoints, crowMdHandler } from "./boot/public-endpoints.js";
import { mountMcpServers } from "./boot/mcp-mounts.js";
import { mountFeatureRoutes } from "./boot/feature-mounts.js";
import { mountAdminApi } from "./boot/admin-api.js";
import { mountPeerPublicApi } from "./boot/peer-public-api.js";
import { mountLateRoutes } from "./boot/late-mounts.js";
import { runPostListenSetup } from "./boot/post-listen.js";
import { runStorageServiceGuard } from "./boot/storage-service-guard.js";
import { frameAncestorsFor, createPeerFrameHosts, configuredFrameOrigins, pinnedPeerOrigins } from "./frame-ancestors.js";
import { TRUSTED_PEER_SQL } from "../shared/peer-trust.js";
import { loadPeerCreds } from "../shared/peer-credentials.js";

const PORT = gatewayListenPort();
const BIND = gatewayListenHost();
const noAuth = process.argv.includes("--no-auth");

if (noAuth && process.env.NODE_ENV === "production") {
  console.error("ERROR: --no-auth cannot be used when NODE_ENV=production. Exiting.");
  process.exit(1);
}

// Detect public-looking gateway URLs and refuse --no-auth
if (noAuth) {
  const gwUrl = process.env.CROW_GATEWAY_URL || "";
  const publicPatterns = [".ts.net", ".onrender.com", ".railway.app", ".fly.dev", ".maestro.press", ".crow.maestro.press"];
  if (publicPatterns.some(p => gwUrl.includes(p))) {
    console.error(`ERROR: --no-auth cannot be used with a public gateway URL (${gwUrl}).`);
    console.error("Remove --no-auth or unset CROW_GATEWAY_URL to run locally.");
    process.exit(1);
  }
  console.warn("⚠️  WARNING: Running without authentication. Do NOT use in production.");
}

if (process.env.CROW_DASHBOARD_PUBLIC === "true") {
  console.warn("⚠️  WARNING: CROW_DASHBOARD_PUBLIC=true — Crow's Nest dashboard is exposed to the public internet.");
  console.warn("   Ensure you have a strong admin password and 2FA enabled. Prefer `tailscale serve` for private remote access.");
}

// Verify core schema exists / is current — auto-initialize if missing (Docker
// first run) OR if the persisted schema generation is behind the code (an
// out-of-band `git pull`/rollback/merge-then-restart that added migrations but
// never re-ran init-db; the 6h auto-updater runs init-db post-pull, this covers
// the manual path). See servers/shared/schema-version.js.
//
// ORDER INVARIANT (A3 / R2-2): this block runs BEFORE the first createDbClient
// in the process (initOAuthTables below) and its detection read is a raw
// short-lived better-sqlite3 handle. createDbClient registers a never-closed
// per-path WAL keeper; if it ran first, a migration-guard restore would swap
// the DB file under a pinned inode (split-brain). Do not reorder, and do not
// add DB access above this block. tests/migration-guard.test.js asserts the
// source ordering.
try {
  const { SCHEMA_GENERATION, needsSchemaInit } = await import("../shared/schema-version.js");
  const {
    readSchemaState, runGuardedInitDb, resolveGuardDbPath,
    activeMarker, dataMarkerPath, repoMarkerPath, backupDir,
  } = await import("../shared/migration-guard.js");
  const { resolveDataDir } = await import("../db.js");
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const gatewayDir = dirname(fileURLToPath(import.meta.url));
  const appRoot = dirname(dirname(gatewayDir));
  const dbPath = resolveGuardDbPath(resolveDataDir);
  const state = readSchemaState(dbPath);
  if (needsSchemaInit({ coreTableCount: state.coreTableCount, userVersion: state.userVersion, schemaGeneration: SCHEMA_GENERATION })) {
    // Quarantine markers (data-dir AND repo level — co-hosted gateways share
    // one checkout): a known-damaging migration is never knowingly re-run.
    const marker = activeMarker(dataMarkerPath(dbPath)) || activeMarker(repoMarkerPath(appRoot));
    if (marker) {
      console.warn(
        `[migration-guard] Migration gen ${marker.fromGeneration}->${marker.toGeneration} (sha ${marker.sha}) is QUARANTINED — ` +
        `booting WITHOUT running init-db. Data is intact; features needing the new schema may error. ` +
        `Delete ${dataMarkerPath(dbPath)} and ${repoMarkerPath(appRoot)} to override.`
      );
    } else {
      if (state.coreTableCount >= 3 && state.userVersion < SCHEMA_GENERATION) {
        console.log(
          `Schema version drift (db user_version=${state.userVersion} < code SCHEMA_GENERATION=${SCHEMA_GENERATION}) — running guarded init-db...`
        );
      } else {
        console.log("Database schema incomplete — running init-db...");
      }
      let sha = null;
      try {
        const { execFileSync } = await import("node:child_process");
        sha = execFileSync("git", [...GIT_SAFE, "rev-parse", "HEAD"], { cwd: appRoot, timeout: 10000 }).toString().trim();
      } catch {}
      const res = await runGuardedInitDb({ dbPath, appRoot, sha, newGeneration: SCHEMA_GENERATION });
      if (res.verdict === "loss") {
        if (res.restored) {
          // Fail closed happened inside the guard (restore + quarantine + alert).
          // Boot continues on the restored, pre-migration DB — data intact.
          console.warn("[migration-guard] Data loss detected and rolled back — booting on the restored pre-migration database.");
        } else if (!res.dbPresent) {
          // No DB file at all — booting would silently create an empty one.
          console.error("[migration-guard] FATAL: data loss detected and the database file is missing after a failed restore.");
          console.error(`  Restore manually from ${res.backupPath || backupDir(dbPath)} before starting the gateway.`);
          process.exit(1);
        } else {
          // Restore unavailable/failed but the (damaged) DB is present: booting
          // keeps the instance observable; the alert instructs a manual restore
          // (stop the gateway first). Quarantine prevents repeat damage.
          console.warn("[migration-guard] Data loss detected and restore was NOT possible — booting on the DAMAGED database. See the alert for manual recovery steps.");
        }
      } else if (res.initDbExit !== 0) {
        const after = readSchemaState(dbPath);
        if (needsSchemaInit({ coreTableCount: after.coreTableCount, userVersion: after.userVersion, schemaGeneration: SCHEMA_GENERATION })) {
          console.error(`ERROR: Failed to auto-initialize database schema (init-db exit ${res.initDbExit}).`);
          console.error("  Run 'npm run init-db' manually.");
          process.exit(1);
        }
        console.warn(`[migration-guard] init-db exited ${res.initDbExit} but the schema is current — continuing.`);
      } else {
        console.log("Database schema initialized successfully.");
      }
    }
  }
} catch (e) {
  console.error("ERROR: Could not verify database schema:", e.message);
  console.error("  Run 'npm run init-db' first.");
  process.exit(1);
}

// Per-instance migration registry (scripts/migrations/). Runs for THIS instance
// with THIS instance's env-resolved paths, so co-hosted gateways sharing one
// checkout each migrate their own stores. Covers changes that carry no
// SCHEMA_GENERATION bump — additive columns, and non-crow.db stores like
// tasks.db — which the guard above deliberately does not.
//
// ORDER INVARIANT: after the schema guard, before the first createDbClient
// (initOAuthTables below), for the same reason the guard block documents —
// createDbClient registers a never-closed per-path WAL keeper, and a later
// restore would swap the DB file under a pinned inode.
// tests/migration-registry.test.js asserts this ordering.
try {
  const { runMigrations } = await import("../../scripts/migrations/runner.mjs");
  const { resolveDataDir: _rddReg } = await import("../db.js");
  const { resolveGuardDbPath: _rgdpReg } = await import("../shared/migration-guard.js");
  const { tasksDbPath: _tdpReg } = await import("../../scripts/pi-bots/instance-paths.mjs");
  const { dirname: _dnReg, join: _joinReg } = await import("node:path");
  const { fileURLToPath: _fupReg } = await import("node:url");

  const _rootReg = _dnReg(_dnReg(_dnReg(_fupReg(import.meta.url))));
  const _resReg = await runMigrations({
    migrationsDir: _joinReg(_rootReg, "scripts", "migrations"),
    dbPath: _rgdpReg(_rddReg),
    tasksDbPath: _tdpReg(),
    log: (m) => console.log(`[migrations] ${m}`),
  });
  if (_resReg.applied.length) console.log(`[migrations] applied: ${_resReg.applied.join(", ")}`);
  // Only NEW deferrals: a migration whose targets never appear defers on every
  // boot, and repeating that here is what hid a genuinely new one.
  if (_resReg.newlyDeferred.length) {
    console.log(`[migrations] deferred (will retry): ${_resReg.newlyDeferred.join(", ")}`);
  }
} catch (e) {
  // Fail closed on a genuine failure — serving on a half-migrated store is how
  // the Bot Board 500'd on every drawer open. But a busy bundle-owned store is
  // TRANSIENT: the tasks addon child holds tasks.db open, and exiting on that
  // would make gateway boot depend on a store the gateway does not control,
  // where a crash-loop plus systemd's StartLimitBurst leaves the unit down.
  if (/SQLITE_BUSY|database is locked/i.test(e.message || "")) {
    console.warn(`[migrations] deferred — store busy (${e.message}); retrying next boot`);
  } else {
    console.error("ERROR: migration registry failed:", e.message);
    console.error("  Run it manually with this instance's CROW_DATA_DIR/CROW_DB_PATH before starting.");
    process.exit(1);
  }
}

// Version-history capture triggers live on tables init-db can rebuild (a DROP
// TABLE takes its triggers with it) while migration 0024 stays recorded, so
// re-ensure them every boot. One line: the module resolves this instance's own
// crow.db and is a no-op when every trigger is present. See
// servers/shared/history/ensure.js. A failure here must not stop the boot — but
// it does mean writes are no longer being versioned, so it is also spooled into
// the in-app bell (servers/shared/alert-spool.js, drained by post-listen), the
// same way a migration failure is. Otherwise the only trace is a log line nobody
// reads.
try { await (await import("../shared/history/ensure.js")).ensureHistoryTriggersAtBoot(); } catch (e) {
  console.warn(`[history] trigger ensure skipped: ${e.message}`);
  try {
    const { writeAlertFile } = await import("../shared/alert-spool.js");
    writeAlertFile({
      code: "history-capture",
      title: "Crow version history: capture is off",
      body:
        `The boot re-ensure of the version-history triggers failed (${e.message}), so changes may no longer ` +
        "be recorded in history. Run the migration registry for this instance's store and restart the gateway.",
    });
  } catch (spoolErr) {
    console.warn(`[history] alert spool write failed: ${spoolErr?.message}`);
  }
}

// Object storage service check: the root docker-compose.yml makes Garage the
// default (`--profile storage`) and moves MinIO to `--profile minio-legacy`. A
// .env still saying MINIO_ENDPOINT=minio with no minio service would boot a
// gateway whose every upload dies on DNS, so refuse (exit 78, EX_CONFIG). It
// exits on that one shape only, and never when a complete Shared Storage config
// in the DB means the client ignores MINIO_* altogether — that read is read-only
// and safe here, after the schema guard and the migration registry have made
// dashboard_settings exist (a client opened before either could outlive a
// restore). See boot/storage-service-guard.js.
await runStorageServiceGuard();

// Peer gateway-origin pins (security stopgap): a peer credential may only be
// sent to the origin recorded in <CROW_HOME>/secrets/peer-tokens.json at
// pairing, never to whatever crow_instances.gateway_url says today (a contained
// bot can write that row). Pairs made before the pin existed are pinned here,
// ONCE, from their current trusted row — before any route can serve, so the row
// is still the operator's. Marker-gated in the store, so a later rewrite can
// never be backfilled; fail-soft (a failure never costs the boot).
// See boot/peer-origin-backfill.js.
try {
  const { runPeerOriginBackfill } = await import("./boot/peer-origin-backfill.js");
  await runPeerOriginBackfill({ createDbClient });
} catch (err) {
  console.warn(`[peer-pin] backfill crashed: ${err?.message || err}`);
}

// Satellite ADDRESS pins (the peer pin's shape): a satellite is dialled only at the host recorded
// in <CROW_HOME>/secrets/satellite-pins.json at pairing, never at whatever
// satellites.tailnet_host says today (a contained bot can write that row). Rows that predate the
// pin are pinned here ONCE, from their current row — the only moment that row is still the
// operator's, before any route serves. Marker-gated in its own file, so a later rewrite can never
// be backfilled; fail-soft (a failure never costs the boot, and leaves the marker unwritten so
// the next boot retries). See boot/satellite-pin-backfill.js.
try {
  const { runSatellitePinBackfill } = await import("./boot/satellite-pin-backfill.js");
  await runSatellitePinBackfill({ createDbClient });
} catch (err) {
  console.warn(`[satellite-pin] backfill crashed: ${err?.message || err}`);
}

// Project workspace pins: a no-database contained bot spawn binds the workspace read-write and
// judges project_spaces.workspace_dir (bot-writable) against the real path pinned in
// <CROW_HOME>/secrets/project-workspaces.json. Projects that predate the pin are pinned here ONCE
// (own marker file), before any route serves. Fail-soft.
// See boot/project-workspace-pin-backfill.js.
try {
  const { runProjectWorkspacePinBackfill } = await import("./boot/project-workspace-pin-backfill.js");
  await runProjectWorkspacePinBackfill({ createDbClient });
} catch (err) {
  console.warn(`[workspace-pin] backfill crashed: ${err?.code || "error"}`);
}

// Record the sha this process booted on, for convergence. Captured once, here,
// so every later comparison is against the code actually running rather than
// whatever the shared checkout has since moved to. A null value makes
// convergeInstance REFUSE (see convergence.js) — deliberately fail-safe, since
// converging on an unknown baseline would restart on every tick forever.
//
// Full 40-char sha: convergeInstance compares against `git rev-parse HEAD`,
// which is also full-length. A short sha here would make classifyPending see a
// mismatch on every boot and silently discard the health-gate cookie.
try {
  const { execFileSync: _efsBoot } = await import("node:child_process");
  const { setBootSha } = await import("./convergence.js");
  const { dirname: _dnBoot } = await import("node:path");
  const { fileURLToPath: _fupBoot } = await import("node:url");
  const _rootBoot = _dnBoot(_dnBoot(_dnBoot(_fupBoot(import.meta.url))));
  setBootSha(_efsBoot("git", [...GIT_SAFE, "rev-parse", "HEAD"], { cwd: _rootBoot, timeout: 10000 }).toString().trim());
} catch (e) {
  console.warn(`[convergence] could not record the boot sha (${e.message}) — this instance will not self-converge`);
}

// Initialize OAuth tables
await initOAuthTables();

// Provider-key box (design §1.2): install the gateway's keyring into the shared
// seam BEFORE anything reads a `providers` row. Every reader that turns a row into
// a request target goes through providerRowToObject (provider-row.js) and asks
// this seam to open a sealed `api_key`; every writer asks it to seal one. Doing it
// here — before the seed/reconcile, the settings mounts and any route — means no
// code path can mistime it and read a sealed cell as "no key". A missing or
// invalid key file installs a REFUSING keyring (reads null, seals throw), so the
// failure is closed, never a plaintext write. Never throws.
//
// A FRESH INSTALL has no keychain key yet, and the keyring alone would never make
// one — every save would refuse forever (review round 1, H2). So BEFORE installing
// it, mint this instance's first key by the §3.2 rule (nothing to orphan: no
// `crow_keychain` row and no `pk1:` envelope anywhere). Anything else leaves the
// key missing on purpose: the refusing keyring and the warning below stay, and the
// seal pass or migration 0040 raises `keychain-key-missing` with the shared
// refusal sentence when they meet what is already sealed.
try {
  const { mintProviderKeyAtBoot } = await import("./keychain/boot-key.js");
  const mintDb = createDbClient();
  try {
    const r = await mintProviderKeyAtBoot({ db: mintDb, crowHome: process.env.CROW_HOME || undefined });
    if (r.action === "minted") console.log("[provider-keys] minted this instance's first keychain key");
  } finally {
    try { mintDb.close(); } catch { /* already closed */ }
  }
} catch (err) {
  console.warn("[provider-keys] first-key check skipped:", err?.message);
}

try {
  const { installGatewayProviderKeyring } = await import("./keychain/provider-key-box.js");
  const installed = installGatewayProviderKeyring({ crowHome: process.env.CROW_HOME || undefined });
  if (!installed) {
    console.warn("[provider-keys] no usable keychain key: sealed provider keys cannot be read and no key can be saved until it is restored");
  }
  // The masking set's provider keys (review round 1, L2): servers/shared/
  // secret-values-collect.js is bot-reachable and never imports the box, so this
  // HOST process installs the collector that opens the sealed cells for it.
  const { installProviderKeyValuesSource } = await import("./keychain/provider-key-values.js");
  installProviderKeyValuesSource();
} catch (err) {
  console.error("[provider-keys] keyring install failed:", err.message);
}

// The HOME LOCATION copy guard (design 23e §6, C1): install this store into the bot-loadable seam
// BEFORE any route runs, so every writer that stores or sends a model's text — the chat rows, the
// session summary, the voice conversation and hand-off task, the notification builder, the project
// audit log — redacts the owner's street, and the memory, board and web-search tools refuse an
// argument that carries it. Those writers are bot-reachable servers and may not import the store
// (tests/bot-seed-import-guard.test.js), so they ask servers/shared/home-guard.js and this is the
// one process that fills it in. Missing install ⇒ no redaction, so a failure here is loud.
try {
  const { resolveCrowHome } = await import("../shared/crow-home.js");
  const { installHomeGuardSeam } = await import("../shared/home-location.js");
  if (!installHomeGuardSeam({ crowHome: () => resolveCrowHome() })) {
    console.error("[home-location] the copy guard seam was already installed; this boot did not replace it");
  }
} catch (err) {
  console.error("[home-location] the copy guard is NOT installed: stored copies of model text will not be redacted:", err?.code || err?.message);
}

// The profile keyring for the speech/AI/vision profile readers and settings pages
// (a key sealed at rest as `sk1:`). Load only, after the mint above.
try {
  const { installGatewayProfileKeys } = await import("./keychain/profile-keys-install.js");
  installGatewayProfileKeys({ crowHome: process.env.CROW_HOME || undefined });
} catch (err) {
  console.error("[profile-keys] keyring install failed:", err.message);
}

// The ONE seal pass that may REBUILD crow.db (design §3.5, round 2): plaintext
// bytes an earlier write left in a freed page are cleared with
// `secure_delete = ON; VACUUM` plus a truncated WAL checkpoint, which rewrites the
// whole file — so it runs here, after the keyring exists and BEFORE the HTTP
// listeners open, and nowhere else. Migration 0040 (its post-settle child
// included), the post-listen boot pass and the hourly tick pass
// `allowVacuum: false`: they seal, but when they find residue they only leave the
// residue marker (<CROW_HOME>/secrets/provider-keys-state.json) for this pass to
// finish on the next boot. It also seals any plaintext cell an older binary or a
// script left since the migration ran, so nothing is in the clear once a request
// can arrive. Own handle, verified pre-seal copy, never throws.
try {
  const { sealPlaintextKeys } = await import("./keychain/provider-keys-sweep.js");
  const { resolveCrowHome, resolveInstanceDataDir } = await import("../shared/crow-home.js");
  const { join } = await import("node:path");
  const crowHome = resolveCrowHome();
  // The same file `createDbClient()` opens, resolved the same way
  // (crow-home.js), which is also what the pass judges the home against.
  const dbPath = process.env.CROW_DB_PATH
    || join(resolveInstanceDataDir({ ...process.env, CROW_HOME: crowHome }), "crow.db");
  const r = await sealPlaintextKeys(dbPath, { crowHome, allowVacuum: true, log: (line) => console.log(line) });
  if (r.deferred) console.warn(`[provider-keys] seal pass deferred: ${r.reason}`);
} catch (err) {
  console.warn("[provider-keys] seal pass skipped:", err?.message || err);
}

// Keychain AAD era (keychain envelope v2): bind every saved password to the row it belongs
// to, then record the era in which an old-style (`enc:v1:`) value is REFUSED — a blob copied
// into another keychain row from then on fails its tag check instead of being handed to a
// child. It runs HERE, after the provider-key pass and long before listen, so no spawn, reveal
// or export can read a row the converter has not seen; it opens its own handle and never
// throws. A missing key file records nothing (old-style values stay accepted) and says so.
try {
  const { runKeychainAadBoot } = await import("./boot/keychain-aad.js");
  const { resolveCrowHome, resolveInstanceDataDir } = await import("../shared/crow-home.js");
  const { join } = await import("node:path");
  const crowHome = resolveCrowHome();
  const dbPath = process.env.CROW_DB_PATH
    || join(resolveInstanceDataDir({ ...process.env, CROW_HOME: crowHome }), "crow.db");
  // The DB mirror's instance id comes from the gateway's own registry (the pass itself loads
  // no registry: the satellite must never reach it). Best effort: a home with none still gets
  // the state file, which is the primary trigger.
  let mirrorInstanceId = null;
  try {
    const { getOrCreateLocalInstanceId } = await import("./instance-registry.js");
    mirrorInstanceId = getOrCreateLocalInstanceId();
  } catch { /* no registry yet: the state file is enough */ }
  const r = await runKeychainAadBoot({ dbPath, crowHome, mirrorInstanceId, log: (line) => console.log(line) });
  if (r.state === "skipped-key-missing") {
    console.warn("[keychain-aad] no keychain key on this machine: old-style saved passwords stay accepted until it is restored");
  }
} catch (err) {
  console.warn("[keychain-aad] conversion skipped:", err?.message || err);
}

// Shared Storage AAD era (storage.shared.* credentials, release 2). This boot pass NEVER seals or
// writes a credential row: only the owner's Shared Storage save converts them (see
// boot/storage-shared-aad.js). Here it only records the era, in which an old-style (`enc:v1:`) or
// plaintext value is REFUSED, and only once EVERY paired peer advertises `sa>=2` (the fleet gate):
// for an env-only install (no credential rows), or when both rows are ALREADY bound and open for
// the stored address (an owner save that committed before the process died). Anything else is left
// as it is for the next owner save. Never throws; a closed gate or missing identity records nothing.
try {
  const { runStorageSharedAadBoot } = await import("./boot/storage-shared-aad.js");
  const { resolveCrowHome, resolveInstanceDataDir } = await import("../shared/crow-home.js");
  const { join } = await import("node:path");
  const crowHome = resolveCrowHome();
  const dbPath = process.env.CROW_DB_PATH
    || join(resolveInstanceDataDir({ ...process.env, CROW_HOME: crowHome }), "crow.db");
  let localInstanceId = null;
  try {
    const { getOrCreateLocalInstanceId } = await import("./instance-registry.js");
    localInstanceId = getOrCreateLocalInstanceId();
  } catch { /* no registry yet: the gate stays closed */ }
  let identity = null;
  try {
    const { loadIdentityIfPresent } = await import("../sharing/identity.js");
    identity = loadIdentityIfPresent();
  } catch { /* no readable identity: the pass says so and converts nothing */ }
  const gateDb = createDbClient();
  try {
    await runStorageSharedAadBoot({
      dbPath,
      crowHome,
      identity,
      mirrorInstanceId: localInstanceId,
      log: (line) => console.log(line),
      gate: async () => {
        const { peersStorageAadCapable } = await import("../sharing/tailnet-sync.js");
        return peersStorageAadCapable(gateDb, localInstanceId, 2);
      },
    });
  } finally {
    try { gateDb.close(); } catch { /* already closed */ }
  }
} catch (err) {
  console.warn("[storage-aad] conversion skipped:", err?.message || err);
}

// Keyed token verifiers (§8 PR 2 of the keyed-token-hashes design): create or load the
// HMAC key, convert every existing oauth_tokens row of the three families
// (oauth:access / oauth:refresh / dashboard:session) to its `h1.` form, and alarm on any
// old-style row. It runs HERE — after the schema exists and long before listen — so no
// route, OAuth fallback or session reader can validate a row the converter has not seen.
// A lost or invalid key never stops the boot: it logs one loud line and every validator
// then refuses, exactly as the design's §2.6 requires.
try {
  const { runTokenHmacBoot } = await import("./boot/token-hmac.js");
  const _hmacDb = createDbClient();
  try {
    const _hmac = await runTokenHmacBoot({ db: _hmacDb });
    if (_hmac.key !== "ok") {
      console.error(`[token-hmac] boot is running WITHOUT a usable key (${_hmac.key}): ${_hmac.keyPath}`);
    } else if (_hmac.alarms) {
      console.warn(`[token-hmac] ${_hmac.alarms} old-style credential row(s) reported at boot`);
    }
  } finally {
    _hmacDb.close();
  }
} catch (err) {
  // The conversion must never take the gateway down; a failed boot leaves the rows in
  // their current form, which validators handle (legacy only while unconverted).
  console.error("[token-hmac] boot conversion failed:", err.message);
}

// #95 (§4, the in-memory high-water mark): seed it from the session-grant store ONCE, here and long
// before listen — the same rail and reason as the boots above. The floor is the persisted rollback
// guard; the mark is the per-process one, and it exists only after something in this process has read
// or written the store, so without this a rollback that happens AFTER boot but before the first
// `/session` request would be accepted (that first read would be the first to set the mark). It does
// NOT catch a store AND floor rolled back together while the gateway was DOWN: boot seeds from those
// very files, so the seed blesses the generation they carry and the floor agrees with them. Consistent
// files can only be caught by a process that was already running when the rollback happened.
// Read-only and fail-soft: a store that cannot be read is refused by every later read anyway, so this
// logs one line and changes nothing. It runs on a --no-auth gateway too (a companion shares the
// instance's `secrets/`), and on a box that never issued a grant it is the normal empty state.
try {
  const { seedSessionGrantHighWater } = await import("../shared/session-grants.js");
  const seeded = seedSessionGrantHighWater();
  if (!seeded.ok) {
    console.warn(`[session-grants] the store could not be read at boot (${seeded.reason}); the rollback watermark starts empty`);
  }
} catch (err) {
  console.warn("[session-grants] the rollback watermark could not be seeded:", err?.message || err);
}

// The sync outbox's DERIVED key, its SEALED tables, the id high-water marks and the era (F1 §2.3, §2.7).
// Runs here, right after the token-hmac boot created or loaded the master, and long before listen: every
// `emitOrQueue` queue write in this process (a feeds-off gateway, a settings save, a bot's own write)
// then queues a SEALED row, and the gateway's own memory writes find their id marks already seeded —
// `insertMemory` fails closed (`SYNC_OUTBOX_HW_UNSET`) while a table's mark is unset, so the seed MUST
// happen before anything writes. A table whose id sequence fails S28's check stays unset (fail closed)
// with one bell; a box where this step fails logs one line and holds every queued change (the era is
// what lets the drain act). Never creates a master, never throws.
try {
  const { runSyncOutboxMacBoot } = await import("./boot/sync-outbox-mac.js");
  const _syncOutboxDb = createDbClient();
  try {
    const _syncOutbox = await runSyncOutboxMacBoot({ db: _syncOutboxDb });
    if (_syncOutbox.state !== "converted") {
      console.error(`[sync-outbox] boot did not complete (${_syncOutbox.reason || _syncOutbox.state}); every queued sync change stays on HOLD`);
    }
  } finally {
    _syncOutboxDb.close();
  }
} catch (err) {
  console.error("[sync-outbox] boot step failed:", err?.message || err);
}

// Keyed token verifiers, §1a half (§8 PR 3a of the same design): the SETTINGS-BACKED families
// (`mcp_local_token_hash`, board, phone, artifacts, models, peer relay, kiosk announce, the
// cloud door and the path-scoped loopback families). Same rail and the same reason: it runs
// here, after the settings tables exist and long before listen, so `localTokenAuthMiddleware`,
// the model doors, the peer relay and the kiosk announce route only ever see stored values the
// converter has visited — the old-style window is zero. A lost or invalid key never stops the
// boot either; every one of those validators then refuses.
try {
  const { runSettingsTokenHmacBoot } = await import("./boot/token-hmac-settings.js");
  const _settingsDb = createDbClient();
  try {
    const _settingsHmac = await runSettingsTokenHmacBoot({ db: _settingsDb });
    if (_settingsHmac.key !== "ok") {
      console.error(`[token-hmac] boot is running WITHOUT a usable key (${_settingsHmac.key}): ${_settingsHmac.keyPath}`);
    } else if (_settingsHmac.alarms || _settingsHmac.refused) {
      console.warn(`[token-hmac] settings tokens: ${_settingsHmac.alarms} old-style and ${_settingsHmac.refused} unprovable stored value(s) reported at boot`);
    }
  } finally {
    _settingsDb.close();
  }
} catch (err) {
  // Never take the gateway down for it: an unconverted family keeps validating its legacy value
  // until the next boot converts it.
  console.error("[token-hmac] settings-token boot conversion failed:", err.message);
}

// Bot definition tamper evidence (the `bot:def` family): seal every `pi_bot_defs` row with a
// keyed MAC + generation and mark the era. Same rail and the same reason as the two boots above:
// it runs after the schema exists and long before listen, so no spawn (the bridge loads a
// definition per turn) and no authority read can trust a row the converter has not seen. A lost
// or invalid key never stops the boot — it logs one loud line and every definition is refused,
// so no bot spawns until the operator resets the key. Importing the boot also imports
// `servers/shared/bot-def-store.js`, which INSTALLS the bot-loadable write seam for this process.
try {
  const { runBotDefMacBoot } = await import("./boot/bot-def-mac.js");
  const _botDefDb = createDbClient();
  try {
    const _botDef = await runBotDefMacBoot({ db: _botDefDb });
    if (_botDef.key !== "ok") {
      console.error(`[bot-def] boot is running WITHOUT a usable key (${_botDef.key}): ${_botDef.keyPath}`);
    } else if (_botDef.alarms) {
      console.warn(`[bot-def] ${_botDef.alarms} unsealed or changed bot definition(s) reported at boot`);
    }
  } finally {
    _botDefDb.close();
  }
} catch (err) {
  // Never take the gateway down for it, but fail closed: after an unexpected throw, unsealed
  // (no-MAC) definitions are refused for the rest of this process. The conversion re-runs on the
  // next boot (see servers/shared/bot-def-mac.js).
  try {
    const { forceRefuseBotDefUnsealed } = await import("../shared/bot-def-mac.js");
    forceRefuseBotDefUnsealed();
  } catch (e2) {
    console.error("[bot-def] could not force the unsealed refusal:", e2.message);
  }
  console.error("[bot-def] boot conversion failed:", err.message);
}

// Sealed bot JOBS (the `bot:job` family, S26): every legacy `bot_jobs` row is sealed (history) or
// re-sealed (a queued/running job that is not the owner's), every queued/running OWNER job is
// cancelled with one bell (a bot could have planted it), and the era is recorded — all under one
// immediate write transaction, before listen, so no claim (the runner checks each row's seal) can
// see a half-converted table. Importing it also installs the job seal's seam in this process (the
// phone and PM workspace add-ons write jobs through it). Never takes the gateway down: on a failure
// unsealed jobs are HELD (never run, never destroyed) until a boot converts them.
try {
  const { runBotJobMacBoot } = await import("./boot/bot-job-mac.js");
  const _botJobDb = createDbClient();
  try {
    const _botJob = await runBotJobMacBoot({ db: _botJobDb });
    if (_botJob.state !== "converted") console.error(`[bot-job] boot conversion did not complete (${_botJob.reason || _botJob.state})`);
  } finally {
    _botJobDb.close();
  }
} catch (err) {
  console.error("[bot-job] boot conversion failed:", err.message);
}

// Bot-cron SCHEDULES (S26 round 5, F11): record the `bot:schedule` era and ring one bell naming
// every bot routine that is waiting for the owner's approval (nothing is sealed here: an existing
// row could be a bot's). Importing it also installs the schedule seal's seam in this process (the
// memory server's schedule tools seal through it). Never takes the gateway down.
try {
  const { runBotScheduleMacBoot } = await import("./boot/bot-schedule-mac.js");
  // A seal write blocks on its file lock synchronously: bound it in THIS process (the event loop
  // serves every request) to 200 ms; a contended write then fails and its caller says so (review M5).
  (await import("../shared/bot-schedule-seal.js")).setBotScheduleLockBudget(200);
  const _botSchedDb = createDbClient();
  try {
    const _botSched = await runBotScheduleMacBoot({ db: _botSchedDb });
    if (_botSched.state !== "converted" && _botSched.state !== "pre-era") console.error(`[bot-schedule] boot did not complete (${_botSched.reason || _botSched.state})`);
  } finally {
    _botSchedDb.close();
  }
} catch (err) {
  console.error("[bot-schedule] boot failed:", err.message);
}

// Artifact TRUST (lane B hole 1): once, record every version and title the DB columns currently call
// clean in the host record (`secrets/artifact-trust.json`) and write the era marker, so from then on a
// version or a title is clean only when that record proves it — the columns can taint, never clean.
// Importing the boot also installs the record's seam in this process, which is how the artifacts
// bundle's store (bot-reachable, never holding the key) writes and reads the proof. Runs before
// listen so no reader can see a home whose clean rows are still unrecorded. Never fatal: on a failure
// the unrecorded rows read TAINTED (fail closed) until a boot succeeds.
try {
  const { runArtifactTrustEraBoot } = await import("./boot/artifact-trust-era.js");
  // A record write blocks on its file lock synchronously and runs on an artifact SAVE (a request
  // path): bound the wait in THIS process to 200 ms, so a contended lock leaves that version tainted
  // instead of stalling the event loop.
  (await import("../shared/artifact-trust-record.js")).setArtifactTrustLockBudget(200);
  const _artifactTrustDb = createDbClient();
  try {
    const _trust = await runArtifactTrustEraBoot({ db: _artifactTrustDb });
    if (_trust.state === "failed") console.error(`[artifact-trust] boot did not complete (${_trust.reason || _trust.state}); clean versions read tainted`);
  } finally {
    _artifactTrustDb.close();
  }
} catch (err) {
  console.error("[artifact-trust] boot failed:", err.message);
}

// The OWNER SHARE LEDGER: create it empty (never adopting a share row), record the era and say how
// many live rows are now waiting for the owner's approval. Importing the boot also installs the
// ledger's seam in this process, so every share read and write in the gateway decides from the
// ledger. Never takes the gateway down; a failure leaves the era held (no shares at all).
try {
  const { runBotShareLedgerBoot } = await import("./boot/bot-share-ledger.js");
  const _shareDb = createDbClient();
  try {
    const _shares = await runBotShareLedgerBoot({ db: _shareDb });
    if (_shares.state !== "converted") console.error(`[bot-shares] boot did not complete (${_shares.reason || _shares.state}); no project shares apply`);
  } finally {
    _shareDb.close();
  }
} catch (err) {
  // Fail closed: without the ledger module no reader may fall back to the rows.
  try {
    const seam = await import("../shared/bot-share-seam.js");
    seam.installBotShareLedger({ decision: () => "none", snapshot: () => ({ ok: false, doc: null, reason: "unavailable" }) });
  } catch { /* the readers still refuse by their own rules */ }
  console.error("[bot-shares] boot failed:", err.message);
}

// The public blog's PUBLISH seal (116 R1): importing it installs its seam in this process, so the blog
// server mounted here (the `/blog-mcp` mount, the tool router, the operator's own voice turn) can seal a
// post the owner publishes, while a stdio blog server — a bot's, or an owner's own spawn — finds no seal
// installed and refuses to publish. Nothing is sealed here; the ERA step just below records the owner's
// decision about posts that were already public (116 R4).
try {
  const { setBlogPublishLockBudget } = await import("../shared/blog-publish-seal.js");
  // A seal write blocks on its file lock synchronously: bound it in THIS process (the event loop serves
  // every request) to 200 ms; a contended write then fails and its caller says so.
  setBlogPublishLockBudget(200);
} catch (err) {
  console.error("[blog-publish] the publish seal could not be loaded; publishing from this gateway will be refused:", err.message);
}

// The blog's publish ERA (116 R4): record `converted` once — nothing is sealed here — and ring ONE
// owner notice pointing at the confirm page while published+public posts are on hold (at most daily).
// From then on an unsealed public post is not served; the owner confirms theirs from the Blog panel.
// Never takes the gateway down: a failure logs one line and the next boot converts.
try {
  const { runBlogPublishEraBoot } = await import("./boot/blog-publish-era.js");
  const _blogEraDb = createDbClient();
  try {
    const _blogEra = await runBlogPublishEraBoot({ db: _blogEraDb });
    if (_blogEra.state !== "converted") console.error(`[blog-publish] boot did not complete (${_blogEra.reason || _blogEra.state})`);
  } finally {
    _blogEraDb.close();
  }
} catch (err) {
  console.error("[blog-publish] era boot failed:", err.message);
}

// Keyed token verifiers, the PAIRED-INSTANCE family (§1b/§8 PR 4 of the same design): convert every
// legacy (bare sha256) `crow_instances.auth_token_hash` to its `h1.` form, record the pre-conversion
// value the re-pair proof is keyed by (design D4) in `secrets/peer-tokens.json`, and alarm on any
// old-style value that appears afterwards. It runs here, after the other eras and long before
// listen, so `validateInstanceToken`, the cross-host signed-call middleware and the enroll route
// never see a value the converter has not visited — the old-style window is zero. A lost or invalid
// key never stops the boot: it logs one loud line and every peer bearer is then refused.
try {
  const { runPeerTokenHmacBoot } = await import("./boot/token-hmac-peers.js");
  const _peerDb = createDbClient();
  try {
    const _peerHmac = await runPeerTokenHmacBoot({ db: _peerDb });
    if (_peerHmac.key !== "ok") {
      console.error(`[token-hmac] boot is running WITHOUT a usable key (${_peerHmac.key}): ${_peerHmac.keyPath}`);
    } else if (_peerHmac.alarms) {
      console.warn(`[token-hmac] peer bearers: ${_peerHmac.alarms} old-style row(s) reported at boot`);
    }
  } finally {
    _peerDb.close();
  }
} catch (err) {
  // The conversion must never take the gateway down; a failed family refuses its old-style values
  // in this process (forceRefusePeerLegacy) and is converted by the next boot.
  console.error("[token-hmac] peer-token boot conversion failed:", err.message);
}

// Keyed token verifiers, the REPORT LINK family (§8 PR 5a): convert every legacy (bare sha256)
// `report_link_tokens.token_hash` to its `h1.` form before listen, so the public door only ever sees
// values the converter has visited. A lost or invalid key never stops the boot: every link then
// answers `unknown`. A failed conversion refuses old-style values in this process
// (forceRefuseReportLinkLegacy) and the next boot resumes it.
try {
  const { runReportLinkTokenHmacBoot } = await import("./boot/token-hmac-reports.js");
  const _linkDb = createDbClient();
  try {
    const _linkHmac = await runReportLinkTokenHmacBoot({ db: _linkDb });
    if (_linkHmac.key !== "ok") {
      console.error(`[token-hmac] boot is running WITHOUT a usable key (${_linkHmac.key}): ${_linkHmac.keyPath}`);
    }
  } finally {
    _linkDb.close();
  }
} catch (err) {
  console.error("[token-hmac] report-link boot conversion failed:", err.message);
}

// Keyed token verifiers, the DASHBOARD PASSWORD (P1b PR 3b): convert the legacy scrypt `salt:key` in
// `dashboard_settings.password_hash` to its keyed `p2$` form before listen, so a value a contained bot
// writes to that row can never sign in. A lost or invalid key logs one line and never stops the boot; a
// failed conversion refuses an old-style password in this process (forceRefusePasswordLegacy) and the
// next boot resumes it.
try {
  const { runPasswordPepperBoot } = await import("./boot/password-pepper.js");
  const _pwDb = createDbClient();
  try {
    await runPasswordPepperBoot({ db: _pwDb });
  } finally {
    _pwDb.close();
  }
} catch (err) {
  console.error("[token-hmac] password boot conversion failed:", err.message);
}

// Stamp the moment the new/classic shell first existed on this instance, before
// listen, so a device whose session predates it opens classic (shell/mode.js).
try {
  const { stampShellSince } = await import("./dashboard/shell/mode.js");
  const _modeDb = createDbClient();
  try { await stampShellSince(_modeDb); } finally { _modeDb.close(); }
} catch (e) {
  console.warn("[shell] could not stamp shell_since:", e.message);
}

// Card offers (redesign P5): settle or reopen any accept a crash left "accepted, no card", once
// before listen (offer-service.js runOfferSweep; post-listen repeats it every 10 minutes). It
// opens tasks.db only when such an offer exists, and a busy store skips this pass.
try {
  const { runOfferSweep } = await import("./board/offer-service.js");
  const { tasksDbPath: _tdpOffers } = await import("../../scripts/pi-bots/instance-paths.mjs");
  const r = await runOfferSweep(() => createDbClient(), () => createDbClient(_tdpOffers()));
  if (r.settled || r.reopened || r.skipped) console.log(`[card-offers] boot sweep: ${JSON.stringify(r)}`);
} catch (e) {
  console.warn("[card-offers] boot sweep skipped:", e.message);
}

// Clean up old audit log entries (90-day retention)
try {
  const _cleanupDb = createDbClient();
  await _cleanupDb.execute("DELETE FROM audit_log WHERE created_at < datetime('now', '-90 days')");
  _cleanupDb.close();
} catch (e) {
  // audit_log table may not exist yet (first run before init-db)
}

// Run startup migrations (idempotent; each migration self-tracks via dashboard_settings.migrations)
try {
  const { runGatewayMigrations } = await import("./migrations.js");
  const _migDb = createDbClient();
  const results = await runGatewayMigrations(_migDb);
  _migDb.close();
  for (const r of results) {
    if (r.ran) console.log(`[migrations] ${r.id}: applied (profile="${r.profileName}", voice=${r.voice})`);
    else if (r.error) console.warn(`[migrations] ${r.id}: FAILED — ${r.error}`);
  }
} catch (e) {
  console.warn("[migrations] startup migrations skipped:", e.message);
}

// Consolidated session manager
const sessionManager = new SessionManager();

// Create Express app
const app = express();

// Trust X-Forwarded-For only from the proxies the operator declares in
// CROW_TRUSTED_PROXIES (default: none). Tailscale Serve and Funnel need no
// entry: resolveClientMiddleware (below) recognises them from the socket.
// Always an array, never true/false (express-rate-limit validates both).
app.set("trust proxy", trustedProxyList());
// A proxy declared on loopback makes every same-box caller that proxy, so the
// loopback-only doors refuse them: say so once, at boot.
warnLoopbackProxiedDoors();

// `res.redirectAfterPost(url)` → res.redirect(303, url). Turbo Drive treats
// 302-after-POST as "stay on current URL" and 303 as "GET the new URL", so
// any redirect that can be issued in response to a non-GET request should use
// 303. See scripts/migrate-redirect-303.js for the codemod that migrated the
// existing POST handlers.
app.use((req, res, next) => {
  res.redirectAfterPost = (url) => res.redirect(303, url);
  next();
});

// --- Security Middleware ---

// Cached storage-origin for CSP img-src. Set once at first request after
// gateway startup; the storage config is normally ready by then.
let _cspStorageOrigin = null;
async function resolveCspStorageOrigin() {
  if (_cspStorageOrigin !== null) return _cspStorageOrigin;
  try {
    const { getStorageOrigin } = await import("../storage/s3-client.js");
    _cspStorageOrigin = getStorageOrigin() || ""; // "" marks "resolved but unavailable"
  } catch {
    _cspStorageOrigin = "";
  }
  // The markdown renderer keeps an image on the storage origin (a presigned
  // object URL) and must name exactly the origin this CSP allows — one value,
  // resolved here, so the two rules cannot drift. Without it the renderer
  // keeps its stricter rule and shows the image's alt text instead.
  try {
    const { setRendererStorageOrigin } = await import("../blog/renderer.js");
    setRendererStorageOrigin(_cspStorageOrigin || null);
  } catch { /* no renderer module: nothing renders markdown in this process */ }
  return _cspStorageOrigin;
}

// Paired peers' PINNED gateway origins for frame-ancestors, read straight from
// the peer-credentials store (never crow_instances: a bot can write that table).
// The one remaining use: a paired peer's gateway framing this one's pages. (The
// AI Companion federation windows that #464 added this for are retired.)
// Refreshed in the background, never awaited. loadPeerCreds() may reconcile a
// legacy store file itself (once, only while the old file exists); it is called
// once per refresh, not per peer.
let _frameDb = null;
const peerFrameHosts = createPeerFrameHosts(async () => {
  // One query per refresh: which store entries are still trusted (not paused/untrusted).
  // A db error yields no peers (fails closed).
  try {
    _frameDb ||= createDbClient();
    const { rows } = await _frameDb.execute(`SELECT id FROM crow_instances WHERE ${TRUSTED_PEER_SQL}`);
    return pinnedPeerOrigins(loadPeerCreds, new Set(rows.map((r) => r.id)));
  } catch { return []; }
});
const _frameConfigured = configuredFrameOrigins(process.env);
for (const bad of _frameConfigured.rejected) {
  console.warn(`[frame-ancestors] ignoring CROW_FRAME_ANCESTORS_EXTRA entry ${JSON.stringify(bad)}: it must be an exact https origin (https://host[:port]), no wildcard or path`);
}

// Security headers
app.use(async (req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Frame embedding: X-Frame-Options is legacy and doesn't support cross-port.
  // Skip for /proxy/ (proxied apps manage own), /blog/ and /dashboard/ (a panel may be framed).
  // CSP frame-ancestors (below, frame-ancestors.js) provides the actual protection.
  if (!req.path.startsWith("/proxy/") && !req.path.startsWith("/blog") && !req.path.startsWith("/dashboard")) {
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
  }
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  // Content Security Policy — allows Google Fonts (dashboard), podcast audio,
  // data URIs, and (when configured) the storage endpoint so Nest panels can
  // render presigned-URL thumbnails for MinIO-backed assets.
  // Songbook pages additionally get 'wasm-unsafe-eval' — the SunVox backing-track
  // player compiles a pinned WASM engine (bundles/songbook/web/sunvox/). This is
  // narrower than 'unsafe-eval': it permits WebAssembly compilation only, never
  // eval()/new Function(). Scoped to /blog/songbook so no other surface gains it.
  // Crow Studio's page gets it too, for the same reason: its audio worklet runs
  // the same SunVox WASM engine (bundles/studio/engine/). Scoped to that page and
  // its assets only.
  const wasmEval = req.path.startsWith("/blog/songbook") || req.path === "/dashboard/studio" || req.path.startsWith("/dashboard/studio/")
    ? " 'wasm-unsafe-eval'" : "";
  const storageOrigin = await resolveCspStorageOrigin();
  const imgSrc = storageOrigin
    ? `img-src 'self' data: blob: ${storageOrigin}`
    : "img-src 'self' data: blob:";
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    `script-src 'self' 'unsafe-inline'${wasmEval}`,
    imgSrc,
    "media-src 'self' https: blob:",
    "connect-src 'self'",
    "frame-src 'self' https:",
    frameAncestorsFor([..._frameConfigured.origins, ...peerFrameHosts.get()]),
  ].join("; "));
  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});

// Reject Tailscale Funnel traffic for all non-public paths. Public paths
// are blog, feeds, sitemap, robots, setup, .well-known (OAuth metadata),
// health, push subscription endpoints are also blocked here by default —
// if an operator needs a path public, either add it to PUBLIC_FUNNEL_PREFIXES
// or set CROW_DASHBOARD_PUBLIC=true.
// This is defense in depth: a misconfigured `tailscale funnel /` used to
// expose the entire gateway (including the Nest dashboard) to the internet;
// this middleware ensures even that misconfig fails closed.
//
// NOTE (Turbo Streams): /dashboard/streams/* SSE endpoints are private
// and intentionally NOT in PUBLIC_FUNNEL_PREFIXES. Adding any /dashboard
// prefix here would expose all stream-emitted data (unread counts,
// media state, orchestrator events) to the public internet.
// Allowlist + middleware live in ./funnel.js so tests can import
// PUBLIC_FUNNEL_PREFIXES and assert new routes never slip into the public
// surface by accident.
app.use(rejectFunneledMiddleware());

// Containment PR 6: a socket the egress relay opened carries the relay mark
// (127.0.77.1), so it is a contained bot's request and nothing else. Such a
// caller never reaches an /internal route — the signing relay above all —
// whatever the relay's own door allowlist did or did not catch. Mounted here,
// before every router (mountMcpServers mounts the actor-sign route below), so a
// later mount cannot sit in front of it.
app.use(refuseRelayedInternal);

// Classify the peer once (servers/shared/peer-class.js): req.crowPeer, and
// for Serve/Funnel traffic req.ip = the client tailscaled named. Before
// CrowdSec and every rate limiter, which key on req.ip.
app.use(resolveClientMiddleware());

// #95 (design §5): the `/session/*` ADMISSION CHAIN. On those paths a session GRANT (`csg_…`, minted
// by servers/shared/session-grants.js) is the ONLY credential: this middleware admits it or answers
// one fixed 401, and it never falls through — so the full local token, the board/agent/path-scoped
// tokens, a peer's instanceAuth and the OAuth fallback (all tried further down) never see the
// request. Mounted AFTER resolveClientMiddleware (the loopback audience check reads the classified
// peer, never a header) and before every other auth layer. `/session/*` is not in
// PUBLIC_FUNNEL_PREFIXES, so rejectFunneledMiddleware above already refused a Funnel-marked request.
// The doors themselves (`/session/memory`, `/session/projects`, `/session/artifacts`, and PR 2's
// `/session/board` and `/session/router`) are mounted from boot/mcp-mounts.js with the grant this
// chain verified as their base actor (servers/gateway/session-grant-doors.js and
// servers/gateway/session-grant-router.js); a `/session` path this chain admits and no mount serves
// answers 404, exactly like any other unmatched path.
import { sessionGrantAuthMiddleware } from "./session-grant-auth.js";
app.use(sessionGrantAuthMiddleware({ createDb: () => createDbClient() }));

// Fetch-metadata gate (queue item #51 PR-1): a cookie-authenticated POST / PUT /
// PATCH / DELETE to a cookie-authenticated mount (/dashboard, /api, the extension
// proxy /proxy/<id>, the authenticated static apps /apps/<name>) that a BROWSER
// marks same-site or cross-site is refused before any router sees it. ts.net is a public suffix, so
// a sibling host on the tailnet is the same site and SameSite=Lax still sends the
// session; this gate closes that shape, and the server-bound CSRF token
// (dashboard/shared/csrf.js) closes the rest. Requests with no session cookie
// (bearer/MCP clients, the login and reset POSTs, HMAC-signed peer calls) are
// untouched — see the module header. Mounted after resolveClientMiddleware so the
// peer classification and req.protocol are already resolved.
app.use(fetchMetadataGate());

// PR 0: CrowdSec gateway-middleware bouncer (no-op when CROW_CROWDSEC_BOUNCER_KEY is unset).
// Mounted after security headers, before CORS/rate-limit so banned IPs get a fast 403
// without consuming rate-limit budget. Uses synchronous LAPI lookup with 200ms timeout
// and fail-open on any error. See servers/gateway/middleware/crowdsec.js.
app.use(crowdsecMiddleware({ db: createDbClient() }));

// CORS
const corsOrigins = process.env.CORS_ALLOWED_ORIGINS
  ? process.env.CORS_ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : false;
// Boot guard (queue item #51 PR-1): the artifacts origin (and, from PR-2, the
// apps origin) must NEVER be a CORS-allowed origin for the dashboard. A bundle's
// web UI runs on that origin as third-party code; allowing it here would hand it
// credentialed cross-origin reads of the dashboard's own API, defeating the
// whole point of moving it off this origin. Refused entries are dropped with one
// log line naming the variable — never silently.
if (Array.isArray(corsOrigins) && corsOrigins.length > 0) {
  const forbidden = new Set();
  for (const key of ["CROW_ARTIFACT_ORIGIN_URL", "CROW_APPS_ORIGIN_URL"]) {
    const raw = String(process.env[key] || "").trim();
    if (!raw) continue;
    try { forbidden.add(new URL(raw).origin); } catch { /* not a URL: nothing to compare */ }
  }
  if (forbidden.size > 0) {
    const kept = corsOrigins.filter((entry) => {
      let origin = null;
      try { origin = new URL(entry).origin; } catch { /* a bare host is not an origin we compare */ }
      if (origin && forbidden.has(origin)) {
        console.warn(`[cors] refusing CORS_ALLOWED_ORIGINS entry ${entry}: it is a Crow app origin (CROW_ARTIFACT_ORIGIN_URL / CROW_APPS_ORIGIN_URL), which must not be CORS-allowed to the dashboard`);
        return false;
      }
      return true;
    });
    if (kept.length !== corsOrigins.length) {
      corsOrigins.length = 0;
      corsOrigins.push(...kept);
    }
  }
}
app.use(cors({
  origin: corsOrigins && corsOrigins.length > 0 ? corsOrigins : false,
  methods: ["GET", "POST", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "mcp-session-id"],
  credentials: true,
}));

// Rate limiting — general (skip for --no-auth since it's a local-only bridge).
// GATEWAY_RATE_LIMIT_SKIP_PREFIXES: comma-separated extra path prefixes exempted
// from the general limiter, for deployments where many clients share one NAT IP
// behind an already-allowlisted reverse proxy (per-IP buckets collapse to a
// single shared bucket there).
const rateLimitSkipPrefixes = (process.env.GATEWAY_RATE_LIMIT_SKIP_PREFIXES || "")
  .split(",").map((s) => s.trim()).filter(Boolean);
if (!noAuth) {
  app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later" },
    // The exempt list (dashboard, glasses, llm, the Ramble map + API) lives
    // in middleware/rate-limit.js so a test can pin it.
    skip: (req) => generalLimiterSkip(req, rateLimitSkipPrefixes),
  }));
}

// Rate limiting — auth endpoints. ONE limiter for the three OAuth paths, keyed per
// (source, kind, client_id) with a per-source ceiling on top (backlog #100): every
// local MCP client reaches the gateway from the same address, so the old single
// per-address bucket (20 / 15 min) let one client's retries lock every other client
// out, sign-ins included. A refusal is logged as one line per bucket per window.
// Deliberately NOT skipped for --no-auth, exactly like the limiter it replaces.
const oauthLimiter = createOAuthLimiter();
app.use("/authorize", oauthLimiter);
app.use("/token", oauthLimiter);
app.use("/register", oauthLimiter);

// Dashboard login rate limit. Key on req.ip + the tailnet login tailscaled
// asserted (never a client-supplied header; see dashboardLoginKey).
// rejectFunneled blocks Funnel before this fires, but this is defense in
// depth if that middleware is ever bypassed.
//
// Only count POST requests (actual credential submissions). GET requests
// to /dashboard/login are page loads — the browser re-fetches the form on
// every redirect-from-unauth-dashboard-route, and counting those burns
// the 10/15min budget within a normal browsing session.
const dashboardLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  // ipKeyGenerator normalizes IPv6 to its /56 so a v6 user can't rotate
  // within their prefix to dodge the limit (express-rate-limit v8 contract;
  // raw req.ip here triggered the ERR_ERL_KEY_GEN_IPV6 boot warning).
  keyGenerator: dashboardLoginKey,
  skip: (req) => req.method !== "POST",
  message: { error: "Too many login attempts, please try again later" },
});
app.use("/dashboard/login", dashboardLoginLimiter);

// Body parsing with size limit. Routes with their own route-scoped parser must
// be skipped here — otherwise the global 1mb parser 413s a large body before
// the route is reached: /llm (10mb parser; multi-turn voice transcripts with
// tool history + image parts), /s/:surface/feedback (4mb parser in the
// knowledge-base bundle; screenshot-attached feedback), and
// /dashboard/perch-api/interactive/:sid/{files,message} (10mb parsers in
// perch-interactive-api.js — Track 3 Task 9: a 5MB post-decode base64 file
// upload is ~6.7MB of JSON text, and 3 × 2MB post-decode message images are
// ~8.4MB). /artifacts/upload/ (the Artifacts two-step upload's PUT leg) streams
// its own body under the bundle's upload cap. /api/workspace/live/v1/ (Crow Workspace K5 plugin endpoints): the bundle's
// router parses its own body (256kb) only AFTER the editor token was verified.
// /dashboard/services/api/ (project Services): its connect route parses its own 16kb body so a
// malformed one (it may hold a pasted secret) is refused without its parser message being logged.
// /dashboard/messages/api/ (Crow Messages' drafts): its routes parse their own 64kb body, so a
// malformed or oversized draft body is refused by that router's fixed answer, never by the global one.
// /dashboard/bot-builder/api/sharing/ (the bot sharing allow-list): its routes parse their own 32kb
// body, so a malformed one is refused in that router's words (and an allow-list is never a document).
// Express routes case-insensitively, so /llm is compared in lower case too: a
// /LLM/C/... body must not be parsed here before the cloud door's gate.
const _jsonParser = express.json({ limit: "1mb" });
// The credential card's password submit parses its own 4kb body (routes/secret-submit.js); the
// staged-send POSTs parse their own 256kb one (routes/perch-interactive-api.js), because their
// bodies carry a draft's addresses and text and a malformed one must be refused by that router's
// fixed handler, not logged by the global one. Both patterns allow a trailing slash: Express routes
// non-strictly, so `/…/edit/` reaches the same route with its own parser — it must not be handed to
// the global one first. The Artifacts two-step upload's PUT leg (bundles/artifacts/server/uploads.js) is
// here for the same reason: its handler streams the body under the upload cap (4 MiB) and stops at it,
// so the 1mb parser must not eat (or 413) the file first. The owner's Artifacts "Import file"
// (`POST /api/artifacts/<id>/import`, bundles/artifacts/panel/routes.js) is here too: the viewer offers a
// 4 MiB file, and the router's own json({limit:"60mb"}) parses it before its own 4 MiB text cap answers 413.
// Crow Mail's local sync hook (`POST /mail/local/sync-now`, routes/mail-sync-hook.js) parses its own 8kb
// body: a request over that is refused by that router's parser (413), never by the global one.
// TWO LINES, always (a test reads this predicate out of this file with a two-line regex).
const _hasOwnParser = (p) => p.toLowerCase().startsWith("/llm") || p.toLowerCase().startsWith("/api/workspace/live/v1/") || /^\/s\/[^/]+\/feedback$/.test(p) ||
  /^\/dashboard\/perch-api\/interactive\/[^/]+\/(files|message)$/.test(p) || p.toLowerCase().startsWith("/dashboard/services/api/") || /^\/dashboard\/perch-api\/secret\/[^/]+\/?$/i.test(p) || /^\/dashboard\/perch-api\/staged\/[^/]+\/(send|edit|discard)\/?$/i.test(p) || /^\/dashboard\/mail\/api\//i.test(p) || /^\/dashboard\/messages\/api\//i.test(p) || /^\/dashboard\/bot-builder\/api\/sharing\//i.test(p) || p.toLowerCase().startsWith("/artifacts/upload/") || /^\/api\/artifacts\/[^/]+\/import\/?$/i.test(p) || /^\/mail\/local\/sync-now\/?$/i.test(p);
app.use((req, res, next) => (_hasOwnParser(req.path) ? next() : _jsonParser(req, res, next)));

// --- Static files (PWA manifest, service worker, icons) ---
app.use(express.static(join(__gatewayDir, "public"), {
  maxAge: "1h",
  setHeaders: (res, filePath) => {
    // Service worker must not be cached aggressively
    if (filePath.endsWith("sw.js")) {
      res.setHeader("Cache-Control", "no-cache");
    }
  },
}));

// --- Initialize Web Push ---
initWebPush();

// C1: relayDb created here BEFORE module-1 call so .well-known handlers can close over it.
// Also reused by module-5 (peer-public-api.js — relay endpoints + discovery).
const relayDb = createDbClient();

// boot/public-endpoints.js — robots.txt, root redirect, room-validate, TURN creds,
// identity .well-known ×2, /health, /setup, crowMdHandler (exported, mount below)
await mountPublicEndpoints(app, { relayDb, validateRoomToken });

// --- System Health API (protected — exposes RAM, disk, CPU info) ---
// Mounted after dashboard auth setup below (see "Protected API endpoints" section)

// --- OAuth Setup ---
// --- Instance-to-instance auth (bearer token from registered instances) ---
// This runs before OAuth and allows federated requests with pre-shared tokens.
import { instanceAuthMiddleware } from "./instance-registry.js";
app.use(instanceAuthMiddleware(createDbClient()));
// Federated audio stream-proxy: peer-authed, exposure-gated funkwhale streaming
// for cross-instance voice playback. Mounted right after instanceAuthMiddleware
// so req.instanceAuth is populated; under /audio → Funnel-blocked.
import audioProxyRouter from "./routes/audio-proxy.js";
app.use(audioProxyRouter({ createDbClient }));
// F1 PR2 (T10): the read-only peer project lookup — `POST /instance-sync/project-lookup`, the one
// question a paired Crow asks another before it pins a bot's home project (routes/project-lookup.js).
// Mounted right after instanceAuthMiddleware so it can be told apart from it: this route reads NO
// bearer and never consults crow_instances — its only caller authentication is the pair's HMAC under
// secrets/peer-tokens.json, because crow.db is bot-writable and instanceAuthMiddleware's verifier
// lives there. It refuses a relayed socket and a Funnel request itself, and the Funnel middleware
// above refuses it too (the path is not public).
import { projectLookupRouter } from "./routes/project-lookup.js";
app.use(projectLookupRouter({ createDbClient }));
// F6c-2: local MCP token verifier. Runs AFTER instance auth (which wins) and
// BEFORE OAuth. Sets req.localTokenAuth for a valid static token; the MCP
// routes' skipAuthForInstance turns that into full local-operator access.
import { localTokenAuthMiddleware } from "./local-token.js";
app.use(localTokenAuthMiddleware(createDbClient()));

// Crow Mail's local sync hook (POST /mail/local/sync-now): the terminal `crow mail add` writes
// crow.db itself, so it pings this route afterwards to have the already-running supervisor start the
// new account. Mounted after instanceAuthMiddleware (so req.instanceAuth is authoritative for the
// route's loopback check) and outside the dashboard: its own path-scoped MAIL_HOOK_TOKEN is the
// whole auth, and the Funnel middleware above already refuses it (the path is not public).
import mailSyncHookRouter from "./routes/mail-sync-hook.js";
app.use(mailSyncHookRouter({ createDbClient }));

// The ntfy reminder buttons (#72 a): POST /reminder-action/{done,stop,resume}. Session-less and
// tailnet-only: a single-use token in the body is the whole authority (routes/reminder-actions.js).
// After the Funnel middleware (not a public path, so Funnel refuses it), the client classification and
// the JSON parser; before the dashboard router, so no session is read.
import reminderActionsRouter from "./routes/reminder-actions.js";
app.use(reminderActionsRouter({ openDb: () => createDbClient() }));

// --- Instance enrollment (Phase 5-MVP peer pairing) ---
// Off by default; set CROW_ENROLL_ENABLED=1 during the pairing ceremony.
try {
  const { instanceEnrollRouter } = await import("./routes/instance-enroll.js");
  app.use(instanceEnrollRouter(createDbClient()));
  if (process.env.CROW_ENROLL_ENABLED === "1") {
    console.log("⚠ Instance enrollment ENABLED (POST /instance/enroll-request). Disable after pairing.");
    if (String(process.env.CROW_ENROLL_OTC || "").length < 16) {
      console.warn("⚠ CROW_ENROLL_OTC is unset or shorter than 16 characters — every enrollment will be refused. Generate one with `node scripts/cli/instance-pair.js --generate-otc`.");
    }
  }
} catch (err) {
  console.warn("[instance-enroll] Failed to mount:", err.message);
}

let authMiddleware = null;

if (!noAuth) {
  const provider = createOAuthProvider();
  // The consent page (oauth-consent.js) mints codes through this provider; the
  // security audit's finding made a code reachable only through it.
  setOAuthProvider(provider);
  const publicUrl = issuerSource();
  const { url: serverUrl, degraded, reason } = resolveIssuerUrl({ publicUrl, port: PORT });
  if (degraded) {
    console.warn(`[oauth] ${reason}`);
    console.warn(`[oauth] Falling back to issuer ${serverUrl.href} so the gateway can boot. ` +
      `Remote MCP OAuth needs an HTTPS URL: set CROW_OAUTH_ISSUER_URL (or CROW_GATEWAY_URL) in .env (easiest: ` +
      `sudo tailscale serve --bg --https=443 http://127.0.0.1:${PORT}, then ` +
      `CROW_GATEWAY_URL=https://<this-machine>.<tailnet>.ts.net) and restart the gateway.`);
  }

  try {
    // Auth routes (register, authorize, token)
    app.use(mcpAuthRouter({
      provider,
      issuerUrl: serverUrl,
      scopesSupported: ["mcp:tools"],
      // The SDK's own limiters are per-address only, and every local client shares
      // one address, so they are off for exactly the three routes our own limiter
      // covers: oauthLimiter sits in front of them and is per client. /revoke keeps
      // its SDK limiter (`revocationOptions` untouched).
      authorizationOptions: { rateLimit: false },
      tokenOptions: { rateLimit: false },
      clientRegistrationOptions: { rateLimit: false },
    }));

    // Protected resource metadata
    const oauthMetadata = createOAuthMetadata({
      provider,
      issuerUrl: serverUrl,
      scopesSupported: ["mcp:tools"],
    });

    app.use(mcpAuthMetadataRouter({
      oauthMetadata,
      resourceServerUrl: serverUrl,
      scopesSupported: ["mcp:tools"],
      resourceName: "Crow",
    }));
  } catch (err) {
    // Belt-and-suspenders for F-INSTALL-8: a fresh appliance must never be
    // dead-on-arrival because OAuth *discovery* couldn't mount. MCP transports
    // stay behind the bearer middleware (below); only the OAuth dance endpoints
    // are missing in this state.
    console.error(`[oauth] Failed to mount OAuth routes: ${err.message}. ` +
      `Remote MCP OAuth is disabled until CROW_GATEWAY_URL is a valid HTTPS URL.`);
  }

  // Introspection endpoint for token verification
  app.post("/introspect", async (req, res) => {
    try {
      const { token } = req.body;
      if (!token) {
        res.status(400).json({ error: "Token is required" });
        return;
      }
      const tokenInfo = await provider.verifyAccessToken(token);
      res.json({
        active: true,
        client_id: tokenInfo.clientId,
        scope: tokenInfo.scopes.join(" "),
        exp: tokenInfo.expiresAt,
        aud: tokenInfo.resource,
      });
    } catch {
      res.status(401).json({ active: false });
    }
  });

  // Bearer auth middleware
  const tokenVerifier = {
    verifyAccessToken: async (token) => {
      return provider.verifyAccessToken(token);
    },
  };

  // ONE instance for every OAuth fallback in the process, and the one place a
  // relayed (contained-bot) socket is refused it — see bearer-auth.js. A mount
  // that falls back to OAuth therefore cannot forget the relay check.
  authMiddleware = createBearerAuthMiddleware({
    verifier: tokenVerifier,
    requiredScopes: [],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(serverUrl),
  });

  console.log("OAuth 2.1 enabled — Dynamic Client Registration available");
} else {
  console.log("WARNING: Running without authentication (--no-auth). For development only.");
}

// --- Mount crow.md (with auth if enabled) ---
if (authMiddleware) {
  app.get("/crow.md", authMiddleware, crowMdHandler);
} else {
  app.get("/crow.md", crowMdHandler);
}

// --- Generate MCP Instructions (pre-computed, reused across all sessions) ---

const deviceId = process.env.CROW_DEVICE_ID || null;
const instructions = await generateInstructions({ deviceId });
const routerInstructions = await generateInstructions({ routerStyle: true, deviceId });

// boot/mcp-mounts.js — core MCP servers, per-client proxies, router (C2: returns peerExposureGate)
const { peerExposureGate } = await mountMcpServers(app, { authMiddleware, noAuth, instructions, routerInstructions, sessionManager });

// boot/feature-mounts.js — admin backup, storage, blog+embed+songbook, wm, media/kb/tea-maps
// public routes, AI chat, peer messages, notifications, turbo streams, bot-board api,
// fileview, push, settings scope, stt-debug (C3: import.meta.dirname re-anchored)
await mountFeatureRoutes(app, { authMiddleware, dashboardAuth, peerExposureGate, sessionManager, instructions, PORT });

// boot/admin-api.js — /api/health, provider health, LLM migration, provider seed/reconciler, storage wiring
// noAuth gates the provider seed/reconcile/interval (R2-C1: a --no-auth
// companion shares the primary's DB and must not write synced provider rows).
await mountAdminApi(app, { dashboardAuth, noAuth });

// --- Mount Crow's Nest (conditional) ---
try {
  const { default: dashboardRouter } = await import("./dashboard/index.js");
  app.use(dashboardRouter(authMiddleware));
  console.log("Crow's Nest mounted at /dashboard");

  // First run: with no dashboard password yet, make sure the one-time setup
  // token file exists and say where it is — the FILE PATH only, never the token
  // (the journal is broader than the owner). Silent once a password exists
  // (servers/gateway/dashboard/setup-token.js).
  //
  // Before it, the boot catch-up for installs that set a password before the
  // marker existed: the password_hash row is there, so record it in
  // <CROW_HOME>/secrets (password-set-marker.js) — nothing to write when the
  // marker is already there, so a reboot does not rewrite it. Needed before
  // bootSetupToken, which now reads the marker through isPasswordSet().
  try {
    const { bootPasswordSetMarker } = await import("./dashboard/password-set-marker.js");
    await bootPasswordSetMarker();
  } catch (err) {
    console.warn("[auth] could not record the dashboard password state:", err.message);
  }

  try {
    const { bootSetupToken } = await import("./dashboard/setup-token.js");
    await bootSetupToken();
  } catch (err) {
    console.warn("[setup] could not prepare the first-run setup token:", err.message);
  }

  // Mount external panel routes at app root (preserves /api/* paths).
  //
  // GOTCHA: bundles mounted here share the app-root namespace. A panel that
  // does `router.use(middleware)` WITHOUT a path prefix will have that
  // middleware applied to every request that reaches its router — including
  // traffic destined for later-mounted panels (Express forwards unmatched
  // requests through every router in mount order). If that middleware is an
  // auth check, it 302s ALL unmatched traffic to /dashboard/login, silently
  // starving every subsequent panel.
  //
  // We inspect each panel router for that anti-pattern and either (a) log a
  // loud warning in dev, or (b) refuse to mount in production. Bundles must
  // path-scope their auth middleware: `router.use("/api", authMiddleware)`.
  try {
    const { loadExternalPanels, getPanelRoutes } = await import("./dashboard/panel-registry.js");
    await loadExternalPanels();
    // Express 5 marks a `router.use(mw)` (no path prefix) layer with
    // `slash: true` — it matches every request path.
    for (const [id, routerFn] of getPanelRoutes()) {
      const instance = routerFn(dashboardAuth);
      const unscoped = (instance?.stack || []).filter((layer) =>
        !layer.route && layer.slash === true
      );
      // Crow's own dbMiddleware pattern and the first few layers are typically
      // benign pass-throughs (they call next()). The dangerous ones are
      // middleware that terminate the response (redirect/send) without
      // calling next(). We can't know that statically, so we flag count > 0
      // and let STRICT_PANEL_MOUNT=1 enforce.
      if (unscoped.length > 0) {
        const msg = `[panel] ${id}: ${unscoped.length} unpathed router.use(middleware) layer(s). Scope with router.use("/api", ...) or similar — otherwise it can intercept traffic destined for panels mounted AFTER this one.`;
        if (process.env.STRICT_PANEL_MOUNT === "1") {
          console.error(msg, "Refusing to mount (STRICT_PANEL_MOUNT=1).");
          continue;
        }
        console.warn(msg);
      }
      app.use(instance);
      console.log(`  [panel] ${id} routes mounted`);
    }
  } catch (err) {
    console.warn("[panel-routes] Failed to load:", err.message);
  }
} catch (err) {
  // Quiet ONLY for the "no dashboard shipped" minimal deployment (the
  // dashboard entry module itself is absent). Any OTHER failure — including
  // an ERR_MODULE_NOT_FOUND from a broken import INSIDE the dashboard graph —
  // must be LOUD: a one-character import-path typo once took the entire
  // Crow's Nest down fleet-wide with zero log output (2026-06-12).
  const entryMissing = err.code === "ERR_MODULE_NOT_FOUND" &&
    /dashboard[\/]index\.js/.test(err.message || "");
  if (!entryMissing) {
    console.error("[dashboard] FAILED TO MOUNT — Crow's Nest is DOWN:", err.message);
  }
}

// boot/peer-public-api.js — reload endpoint, relay store/fetch, discovery profile/find
await mountPeerPublicApi(app, { authMiddleware, relayDb, loadDynamicBackends });

// --- Start Server ---

// boot/late-mounts.js — calls routes, LLM-router, extension proxy
// S1: returns both handles for WS wiring in the listen callback
const { setupCallsSignaling: _setupCallsSignaling, extensionProxyWsSetup: _extensionProxyWsSetup } = await mountLateRoutes(app, { dashboardAuth });

// After every router mounted here: a body-parser refusal (the global 1mb parser above all)
// answers a fixed { error: "bad_body" } and one fixed log line. Express's default handler would
// log, and echo outside production, the parser's message, which quotes body text that may hold
// a pasted secret (credential card §10.3). Every other error passes on unchanged.
// No router mounted after this point owns a body parser of its own, so a body error can only
// come from the global parser above, which this handler already follows.
const { bodyErrorHandler } = await import("./body-error-handler.js");
app.use(bodyErrorHandler);

// Every upgrade handler in this tree claims its own path before it awaits
// (ws-upgrade-claim.js); this is what answers the paths NOBODY owns — a removed
// surface has to read as refused, not as a socket that never gets an answer.
const { installUnclaimedUpgradeFallback } = await import("../shared/ws-upgrade-claim.js");

let proxyServer = null;
// The reports door listener, when systemd handed this process its fd (null otherwise: no
// activation fd means nothing listens on the door and nothing is logged at warn level).
let reportsDoorServer = null;

const server = app.listen(PORT, BIND, (error) => {
  if (error) {
    console.error("Failed to start gateway:", error);
    process.exit(1);
  }
  // boot/post-listen.js — WS wiring, logging, proxy init, scheduler, health monitor, etc.
  // S2: called fire-and-forget; listen callback cannot await
  runPostListenSetup(server, app, {
    setupCallsSignaling: _setupCallsSignaling,
    extensionProxyWsSetup: _extensionProxyWsSetup,
    PORT,
    BIND,
    noAuth,
  });

  // The dedicated proxy socket (the security audit's finding): SYSTEMD owns the
  // socket (`crow-gateway-proxy.socket`: root:caddy 0660 on
  // /run/crow-proxy/gateway.sock) and hands this process the listening fd via
  // socket activation, so the installer's Caddy dials a unix socket whose mode
  // only Caddy can open — a bot running as the gateway's own user cannot forge
  // an X-Forwarded-For through it. Every connection accepted here is marked and
  // classified `proxy` with the client Caddy named
  // (servers/gateway/proxy-socket.js). Started after the post-listen setup so
  // the sync WS handlers exist; any handler wired later is still seen, because
  // upgrades look them up per request. Skipped under --no-auth (no gate to
  // serve) and when there is no activation fd (a plain `node
  // servers/gateway/index.js` run). Never throws: a socket that cannot start
  // only costs the proxy path.
  if (!noAuth) proxyServer = startActivatedProxySocket(app, server);

  // The public reports door: a recipient's page (`/r/<token>`) and its comment box, on its
  // own systemd-owned unix socket (`crow-report-readers.socket`), never the dashboard's TCP
  // listener and never a Funnel path. Same rule as the proxy socket above: with no activation
  // fd (a dev run, an install whose door unit is not there yet) this listens on NOTHING and
  // says nothing; a door that cannot start only costs the recipient pages, never the gateway.
  // The db is the gateway's own crow.db handle, and deps are the real ones: the keychain seed
  // through the approvals seam, and the artifacts bundle loaded at first click.
  if (!noAuth) reportsDoorServer = startActivatedDoor({ db: relayDb });
});

// Upgrades to a path no handler owns get a 404 and a closed socket (see the import's
// comment above). Registered on the main server; proxy-socket.js replays its listeners
// onto the systemd-activated one, so Caddy's upgrades are answered the same way.
installUnclaimedUpgradeFallback(server);

// A supervised restart closes the TCP listener in post-listen; close the proxy
// listener alongside it, so no connection is left accepted on a dying process.
process.on("crow:shutdown", () => {
  // Planned exits (auto-update restart, bundle install) exit 1 on purpose, so the
  // launcher must be told before the process goes away.
  markPlanned();
  closeProxySocket(proxyServer);
  closeDoorServer(reportsDoorServer);
});

// --- Graceful Shutdown ---
//
// 7-step sequence (per W4-2 spec, total bound ≤ ~15s):
//   1. shuttingDown = true (blocks new requests in middleware that checks it)
//   2. server.close() + closeIdleConnections() — stop accepting; release idle keep-alives
//   3. Drain up to CROW_SHUTDOWN_DRAIN_MS (default 3000) for in-flight requests to finish
//      on BOTH listeners (the TCP server and the systemd-activated proxy socket).
//      NOTE: /health is served by this same listener — a new monitor poll gets
//      ECONNREFUSED during the drain window.  That is the correct restart-window
//      behaviour; up to ~drain-window of monitor-visible refusals is expected.
//   4. server.closeAllConnections() — sever stragglers (SSE/Turbo-Stream sockets are
//      legitimately long-lived; they auto-reconnect after the process restarts).
//   5. sessionManager.closeAll() + shutdownAll() raced vs 10s — unchanged semantics.
//   6. Best-effort WAL checkpoint (try/caught; busy-fail when other processes share the
//      DB is harmless — WAL is crash-safe regardless).
//   7. process.exit(0)

const CROW_SHUTDOWN_DRAIN_MS = parseInt(process.env.CROW_SHUTDOWN_DRAIN_MS || "3000", 10);

let shuttingDown = false;

/** Resolves when a listener has emitted `close`. The listener is registered
 * BEFORE close(), because a second `close(cb)` on an already-closing server
 * would wait for an event that has already fired. Never rejects. */
function closeAndWait(listener) {
  if (!listener) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      listener.once("close", () => resolve());
      listener.close();
    } catch { resolve(); }
  });
}

async function gracefulShutdown() {
  // A child the gateway's own shutdown SIGTERMs is an interruption, not a
  // crash: say so before anything else, so a per-session engine that sees the
  // signal reports it that way instead of as an unexpected exit.
  markGatewayStopping();
  if (shuttingDown) return;
  shuttingDown = true;                                           // step 1
  // SIGTERM/SIGINT is an operator or service-manager stop, never a crash.
  markPlanned();
  console.log("\nShutting down gateway...");

  // Step 1b — stop scheduler first so no new ticks fire during the drain window
  // (avoids racing a checkpoint or a DB write against process teardown).
  try {
    const { stopScheduler } = await import("./scheduler.js");
    stopScheduler();
  } catch {}

  // Step 1b-bis — stop the reports scheduler hook the same way: it unregisters its tick hook and
  // RELEASES the reports lease, so the next start may run reports without waiting for this pid to go
  // away. No-op when this process started none (a --no-auth gateway, a failed boot).
  try {
    const { stopReportsHook } = await import("./boot/post-listen.js");
    await stopReportsHook();
  } catch {}

  // Step 1c — stop Crow Mail's sync supervisor too: its timers, watchers and connections must not
  // outlive the drain window or write to a database being checked in. No-op when mail never started.
  try {
    const { stopMailSync } = await import("./boot/mail-boot.js");
    await stopMailSync();
  } catch {}

  // Step 2 — stop accepting new connections on BOTH listeners; release idle
  // keep-alives. The close promises are collected here so step 3 can wait for
  // both servers to finish, not just the TCP one.
  const tcpClosed = closeAndWait(server);
  server.closeIdleConnections();
  const proxyClosed = closeProxySocket(proxyServer);
  const listenersClosed = Promise.all([tcpClosed, proxyClosed]);
  // The reports door is a third listener. It holds no SSE or Turbo-Stream socket (one JSON line
  // per connection), so it is closed here and awaited with the others.
  const doorClosed = closeDoorServer(reportsDoorServer);

  // Step 3 — wait for in-flight requests (drain window) on either listener
  await Promise.race([
    Promise.all([listenersClosed, doorClosed]),                    // fires when all are closed
    new Promise((resolve) => setTimeout(resolve, CROW_SHUTDOWN_DRAIN_MS)),
  ]);

  // Step 4 — sever any remaining sockets (SSE/Turbo-Stream etc.) on either listener
  server.closeAllConnections();
  closeProxySocket(proxyServer, { force: true });
  closeDoorServer(reportsDoorServer, { force: true });

  // Step 5 — session + proxy shutdown, same semantics as before
  const { shutdownAll } = await import("./proxy.js");
  await Promise.race([
    Promise.allSettled([
      sessionManager.closeAll(),
      shutdownAll(),
      import("./addon-broker/mount.js").then((m) => m.shutdownAddonBroker()),
    ]),
    new Promise((resolve) => setTimeout(resolve, 10_000)),
  ]);

  // Step 5b — kill any long-lived interactive bot children (perch-live).
  //
  // shutdownAll() above only reaps proxy.js's MCP bundle children; it knows
  // nothing about process-supervisor handles. An interactive `pi --mode rpc`
  // child is spawned `detached: true` (its own process group, so it survives a
  // terminal SIGINT) AND holds a model plus a fistful of MCP children. Bounded
  // so a child ignoring SIGTERM must not hold the shutdown open;
  // `createIfMissing:false` so THIS shutdown call itself never mints an
  // engine. It is not a guarantee the process ran no session —
  // routes/perch.js's `GET /bots/:id/sessions` (the board's own list refresh)
  // calls `getInteractiveEngine()` with its default `createIfMissing:true` on
  // any `kind='perch-live'` row, so the singleton (and its lease file) is
  // commonly minted well before any spawn. An engine that exists but never
  // woke a child is `stopAll()`-safe regardless (nothing to kill), and an
  // empty lease file exempts nobody from the host reaper — only a session
  // actually awake does. Rows persist — the sessions hibernate, they are not
  // destroyed.
  // (Follow-up, deliberately NOT fixed here: bot-runtime.js's Discord child
  // has the identical gap and needs its own change + test.)
  try {
    const { getInteractiveEngine } = await import("./perch-interactive.js");
    const engine = getInteractiveEngine({ createIfMissing: false });
    if (engine) await engine.stopAll({ timeoutMs: 5000 });
  } catch {
    // Module missing or stop threw — never block the exit on it.
  }

  // Step 5c — project service connections' children (services/children.js): their own
  // registry, so shutdownAll() above never sees them. Bounded like 5b.
  try {
    const { stopAllChildren } = await import("./services/children.js");
    await Promise.race([stopAllChildren(), new Promise((resolve) => setTimeout(resolve, 5000))]);
  } catch {
    // Never block the exit on it.
  }

  // Step 5d — native model units (CROW_NATIVE_RUNTIME_UNIT=1): a crow-native@<port>
  // unit is not our child, so neither pdeathsig nor our cgroup stops it; stop each
  // one this process started with `systemctl stop`. No-op with the flag unset.
  // Bounded like 5b.
  try {
    const { stopAllNativeUnits } = await import("./models/native-unit.js");
    await Promise.race([stopAllNativeUnits(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  } catch {
    // Never block the exit on it.
  }

  // Step 6 — best-effort WAL checkpoint
  try {
    const _walDb = createDbClient();
    await _walDb.execute({ sql: "PRAGMA wal_checkpoint(TRUNCATE)", args: [] });
    _walDb.close();
  } catch {
    // Checkpoint failed (busy or DELETE-journal DB) — safe to ignore; WAL is crash-safe.
  }

  process.exit(0);                                               // step 7
}

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);

// --- Die-with-session watchdog (Item 2a-FU, finding 4) ---
// A scratch gateway launched from an interactive session can outlive that
// session with no SIGTERM ever delivered — its bundle children then hold the
// prod DB open indefinitely. Watch our ppid: if it changes, the parent died
// and we were re-parented, so run the same gracefulShutdown SIGTERM would
// have (shutdownAll() reaps the bundle children). No-op under systemd
// (INVOCATION_ID set), with CROW_ALLOW_ORPHAN=1, or when started detached
// (initial ppid already <= 1) — see servers/gateway/parent-watch.js.
startParentWatch({
  onOrphaned: () => {
    console.error(
      "[gateway] parent process died (ppid changed) — shutting down so bundle children don't outlive this session holding the DB"
    );
    gracefulShutdown();
  },
});
