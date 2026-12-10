/**
 * boot/mcp-mounts.js — core MCP server mounting loop/blocks.
 *
 * Mounts memory, projects, research (legacy), sharing, per-client filtered
 * proxies, tools, root /mcp, and the router server.
 *
 * C2: RETURNS { peerExposureGate } — consumed by module 3's /storage (:756)
 * and /blog-mcp (:773) mounts. A missed return is a silently-unmounted MCP
 * server; the route-stack diff catches it.
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createMemoryServer } from "../../memory/server.js";
import { createProjectServer } from "../../research/server.js";
import { OWNER, UNKNOWN } from "../../research/actor.js";
import { createSharingServer, getInstanceSyncManager } from "../../sharing/server.js";
import { createDbClient } from "../../db.js";
import { createProxyServer, resolveCrowHome } from "../proxy.js";
import { createRouterServer } from "../router.js";
import { mountMcpServer } from "../routes/mcp.js";
import { enforcePeerExposure } from "../peer-exposure.js";
import { connectedServers } from "../proxy.js";
import { createBoardMcpServer } from "../board-mcp.js";
import { ensureBoardToken, ensurePhoneToken, ensureModelsToken, ensureArtifactsToken, ensurePeerRelayToken, rotateLlmCloudToken, SERVICES_TOKEN, SATELLITE_TOOLS_TOKEN, SECRETS_TOKEN, SHARING_BOT_TOKEN, REPORTS_TOKEN, MEMORY_BOT_TOKEN, PROJECTS_BOT_TOKEN, STORAGE_BOT_TOKEN, SYNC_BOT_TOKEN, ADDON_BOT_TOKEN, MAIL_HOOK_TOKEN, BOX_FILES_BOT_TOKEN } from "../local-token.js";
import { peerRelayRouter } from "../routes/peer-relay.js";
import { addonDoorsRouter } from "../routes/addon-doors.js";
import { actorSignRouter } from "../routes/actor-sign.js";
import { initGatewayActorKey, verifyActorSig, verifyBoardActorSig, verifyArtifactsActorSig, verifyBoardThreadActorSig, verifySecretsActorSig, verifySharingActorSig, verifyReportsActorSig, verifyMemoryActorSig, verifyProjectsActorSig, verifyStorageActorSig, verifyReportPickupActorSig } from "../../../scripts/pi-bots/actor-sig.mjs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { mailEnabled } from "../mail/flag.js";
import { addonBrokerFlagOn } from "../../shared/addon-broker-flag.js";
import { coreDoorsFlagOn } from "../../shared/core-doors-flag.js";
import { boxFilesBotFlagOn } from "../../shared/box-files-bot-flag.js";
import { createNotification } from "../../shared/notifications.js";
import { keptSkillNotification } from "../bundle-skill-sync.js";
import { startOutboxDrain } from "../../sharing/sync-outbox-drain.js";

/**
 * Persist the boot's deployment verdict for `emitOrQueue`'s (the stdio
 * door's) db-persisted eligibility gate — see
 * `servers/shared/sync-emit.js` `isDeploymentEligible()`, which reads this
 * same `sync_deployment_enabled` key.
 *
 * OWNER-ONLY (stdio-sync-outbox Task 3): a `--no-auth` companion also
 * constructs a manager on every boot (feedsDisabled=true, `managers.js:37`)
 * but shares the primary's `crow.db` — an unguarded write would clobber the
 * owner's `'1'` with `'0'` on every companion boot, undoing the spec's
 * round-2 fix (spec "The drain", owner-persisted gate). `noAuth` therefore
 * short-circuits before any write.
 *
 * Extracted as its own function (rather than inlined in
 * `mountMcpServers`) so it's directly unit-testable — the full
 * `mountMcpServers` boot needs a live Express app and the process-wide
 * sync-manager singleton, neither of which a focused test should need to
 * stand up just to exercise this matrix.
 * @param {object} db
 * @param {{feedsDisabled: boolean, noAuth: boolean}} opts
 */
export async function persistSyncDeploymentVerdict(db, { feedsDisabled, noAuth }) {
  if (noAuth) return;
  const { writeSetting } = await import("../dashboard/settings/registry.js");
  await writeSetting(db, "sync_deployment_enabled", feedsDisabled ? "0" : "1", { scope: "local" });
}

/**
 * Roles phase 2 Task 14: the cloud-door token (/llm/c) is ROTATED on every
 * boot, not ensured: a fresh value per start. Running pi processes pick it up
 * on their next request (their models.json apiKey command reads the file each
 * time). Best-effort, like the other boot token blocks: a failure is logged
 * (err.message only) and boot continues. Exported with injectable deps so the
 * failure path is unit-testable without standing up mountMcpServers.
 * @returns {Promise<boolean>} true when the token was rotated
 */
export async function rotateCloudDoorTokenAtBoot({
  createDb = createDbClient, rotate = rotateLlmCloudToken, log = console,
} = {}) {
  try {
    const tokenDb = createDb();
    try {
      await rotate(tokenDb);
      log.log("[gateway] cloud-door token rotated");
      return true;
    } finally {
      try { tokenDb.close(); } catch {}
    }
  } catch (err) {
    log.warn(`[gateway] rotateLlmCloudToken failed: ${err.message}`);
    return false;
  }
}

/**
 * Which path-scoped families a boot rotates: every family, EXCEPT the four the instance flag owns —
 * the add-on broker door (`CROW_BOT_ADDON_BROKER`), the bot sync door and the storage door
 * (`CROW_BOT_CORE_DOORS`), and the Box door (`CROW_BOT_BOX_FILES`). With a flag off its door is not
 * mounted, so a minted token file would only point a bot's block at a path the gateway does not
 * serve (and Box for bots mints nothing at all until the owner grants it).
 *
 * Exported so the rule is testable without standing a boot up: the list IS the gate.
 */
export function familyTokensAtBoot(env = process.env) {
  const all = [
    [SERVICES_TOKEN, "services-tools"], [SATELLITE_TOOLS_TOKEN, "satellite-tools"], [SECRETS_TOKEN, "secrets"],
    [SHARING_BOT_TOKEN, "sharing-bot"], [REPORTS_TOKEN, "reports"], [MEMORY_BOT_TOKEN, "memory-bot"],
    [PROJECTS_BOT_TOKEN, "projects-bot"], [STORAGE_BOT_TOKEN, "storage-bot"], [SYNC_BOT_TOKEN, "sync-bot"],
    [ADDON_BOT_TOKEN, "addon-bot"], [MAIL_HOOK_TOKEN, "mail-hook"], [BOX_FILES_BOT_TOKEN, "box-files-bot"],
  ];
  return all.filter(([tok]) => {
    if (tok === ADDON_BOT_TOKEN && !addonBrokerFlagOn(env)) return false;
    if (tok === SYNC_BOT_TOKEN && !coreDoorsFlagOn(env)) return false;
    if (tok === STORAGE_BOT_TOKEN && !coreDoorsFlagOn(env)) return false;
    if (tok === BOX_FILES_BOT_TOKEN && !boxFilesBotFlagOn(env)) return false;
    return true;
  });
}

/**
 * Boot step: rotate every loopback-mount family token (pathScopedToken), each
 * with its own DB client. A failed rotation has already deleted that family's
 * stored hash (fail closed: not even the previous boot's token validates), so
 * the log says the family is off until the next boot. Four families are rotated
 * (and written) only when THEIR instance flag is on: the add-on broker door's
 * token when `CROW_BOT_ADDON_BROKER` is (with the flag off that door is not
 * mounted, so no token file is made for it), the bot sync door's when
 * `CROW_BOT_CORE_DOORS` is (it is mounted under that same flag, so a minted
 * `secrets/sync-bot-token` with the flag off would only point a bot's block at
 * a path the gateway does not serve), the storage door's under that same
 * core-doors flag (for the same reason: `/storage-bot/mcp` is not mounted with
 * it off), and the Box door's when `CROW_BOT_BOX_FILES` is (with that flag off
 * `/box-files-bot/mcp` is not mounted, and Box for bots mints nothing at all
 * until the owner grants it).
 */
export async function rotateFamilyTokensAtBoot({
  createDb = createDbClient, log = console, env = process.env, tokens = null,
} = {}) {
  for (const [tok, label] of (tokens || familyTokensAtBoot(env))) {
    if (tok === ADDON_BOT_TOKEN && !addonBrokerFlagOn(env)) continue;
    if (tok === SYNC_BOT_TOKEN && !coreDoorsFlagOn(env)) continue;
    if (tok === STORAGE_BOT_TOKEN && !coreDoorsFlagOn(env)) continue;
    if (tok === BOX_FILES_BOT_TOKEN && !boxFilesBotFlagOn(env)) continue;
    try {
      const tokenDb = createDb();
      try {
        await tok.rotate(tokenDb);
        log.log(`[gateway] ${label} token rotated`);
      } finally {
        try { tokenDb.close(); } catch {}
      }
    } catch (err) {
      log.warn(`[gateway] ${label} token rotation failed: ${err.message}; the ${label} mount refuses every request until the next boot`);
    }
  }
}

export async function mountMcpServers(app, deps) {
  const { authMiddleware, noAuth, instructions, routerInstructions, sessionManager } = deps;

  // Initialize sharing managers eagerly (starts Hyperswarm + Nostr + InstanceSync on boot, not on first request)
  createSharingServer(undefined, { instructions });
  // Get the sync manager so memory server can emit change entries
  const syncManager = getInstanceSyncManager();

  // Persist this boot's deployment verdict — owner-only (see
  // persistSyncDeploymentVerdict's doc comment above).
  try {
    if (syncManager) {
      await persistSyncDeploymentVerdict(syncManager.db, { feedsDisabled: syncManager.feedsDisabled, noAuth });
    }
  } catch (err) {
    console.warn(`[instance-sync] sync_deployment_enabled persist failed: ${err.message}`);
  }

  // Phase 5-polish: attach syncManager to providers-db so upsert/disable push
  // to paired peers via emitChange (pull-side already covered by SYNCED_TABLES).
  try {
    const { setProviderSyncManager } = await import("../../shared/providers-db.js");
    setProviderSyncManager(syncManager);
  } catch {}

  // Phase 3 (contacts follow the user): when a contact syncs in from a paired
  // instance, wire it live (subscribe to its DMs / join its topic) so it can
  // receive messages. Guarded; never throws into the apply loop.
  // F-CONTACT-1: onContactDeleted is the mirror of onContactSynced — a synced
  // delete must tear down the wiring a synced insert put up. attachContactSyncHooks
  // sets both together so neither can be forgotten.
  try {
    if (syncManager) {
      const { wireSyncedContact } = await import("../../sharing/contact-promote.js");
      const { unwireContact } = await import("../../sharing/contact-delete.js");
      const { getManagersOrNull } = await import("../../sharing/managers.js");
      const { attachContactSyncHooks } = await import("../../sharing/contact-hooks.js");
      attachContactSyncHooks(syncManager, { wireSyncedContact, unwireContact, getManagers: getManagersOrNull });
    }
  } catch {}

  // CRITICAL: open outFeeds for every paired peer BEFORE any emitChange can
  // fire. Without this, emissions before the first WebSocket handshake land
  // on an empty outFeeds map and are silently dropped while _localCounter
  // still advances — leaving replication permanently ahead of the on-disk
  // feed. See InstanceSyncManager.eagerInitPairedPeers() for the why.
  try {
    if (syncManager?.eagerInitPairedPeers) {
      await syncManager.eagerInitPairedPeers();
    }
  } catch (err) {
    console.warn(`[instance-sync] eagerInitPairedPeers at boot failed: ${err.message}`);
  }

  // stdio-sync-outbox Task 4 ("The drain"): drain sync_outbox rows queued by
  // servers/shared/sync-emit.js's emitOrQueue (the stdio door — a
  // memory/research-server process mounted without a live
  // InstanceSyncManager). Runs a boot pass immediately, then every 60s.
  // AFTER eagerInitPairedPeers so the first pass has a real chance at armed
  // feeds instead of parking everything on cold outFeeds. Never blocks
  // boot — startOutboxDrain's own tick() swallows/logs drain failures.
  try {
    if (syncManager) {
      startOutboxDrain(syncManager, syncManager.db);
    }
  } catch (err) {
    console.warn(`[instance-sync] startOutboxDrain failed: ${err.message}`);
  }

  // 2d C5: reset once-backfill flags whose premise died with a lost out-feed
  // (rotation / restore-from-backup). MUST run BEFORE the once-backfills
  // below so they re-run this same boot (spec §3 C5 / R1 F4 ordering).
  // Also MUST precede the settings-scope heal blocks below: once
  // setSettingsSyncManager wires the manager (just below), those heals emit
  // via writeSetting — a post-heal C5 would see that emission and
  // false-negative the exact rotation-boot premise it exists to catch (T9 review).
  try {
    if (syncManager?.resetBackfillPremiseFlags) {
      await syncManager.resetBackfillPremiseFlags();
    }
  } catch (err) {
    console.warn(`[instance-sync] resetBackfillPremiseFlags failed: ${err.message}`);
  }

  // Scoped-settings sync: wire the registry's writeSetting to emitChange so
  // operator edits on one instance propagate to paired peers. MUST happen
  // BEFORE the heal/re-emit one-shots below (R1 MAJOR-1): the heal promotes
  // via writeSetting, whose emit is a silent no-op — and whose promoted row
  // never gets a lamport stamp — while the manager is unwired.
  try {
    const { setSettingsSyncManager } = await import("../dashboard/settings/registry.js");
    setSettingsSyncManager(syncManager);
  } catch {}

  // Settings-scope coherence D2: one-shot heal — promote instance-scope
  // values stranded in dashboard_settings_overrides by the broken-era
  // upsertSetting downgrade. Deliberately UNGATED (contrast the profile heal
  // below): zero sync side effects, so a --no-auth companion sharing the
  // primary's DB reaches the identical result — and it uses its own
  // createDbClient() so even a null-syncManager boot heals.
  try {
    const { healInstanceScopeOverridesOnce } = await import("../dashboard/settings/instance-scope-heal.js");
    await healInstanceScopeOverridesOnce(createDbClient());
  } catch (err) {
    console.warn(`[settings] healInstanceScopeOverridesOnce failed: ${err.message}`);
  }

  // Cluster B D3: one-shot heal — promote profile values stranded in
  // dashboard_settings_overrides by the broken-era save_profile. Gated on
  // !feedsDisabled: a --no-auth companion shares the primary's DB and must
  // not run it or mark its flag (R2 MAJOR-A). Runs BEFORE the settings
  // re-emit so a promoted value also rides this boot's reconciliation.
  try {
    if (syncManager && !syncManager.feedsDisabled) {
      const { healProfileOverridesOnce } = await import("../dashboard/settings/profile-heal.js");
      await healProfileOverridesOnce(syncManager.db, { feedsDisabled: syncManager.feedsDisabled });
    }
  } catch (err) {
    console.warn(`[settings] healProfileOverridesOnce failed: ${err.message}`);
  }

  // One-shot backfill: re-emit sync-allowlisted dashboard_settings so peers
  // whose pre-fix outFeed silently dropped entries can catch up. Guarded by
  // a flag row; idempotent on subsequent boots.
  try {
    if (syncManager?.reemitSyncableSettingsOnce) {
      await syncManager.reemitSyncableSettingsOnce();
    }
  } catch (err) {
    console.warn(`[instance-sync] reemitSyncableSettingsOnce failed: ${err.message}`);
  }

  // I-4: one-shot re-emit of existing full contacts so a peer can resolve
  // crow_id → local contact_id for contacts that predate PR-A's contact-sync
  // (otherwise every synced message for such a contact is dropped forever).
  // Guarded by a flag row; idempotent on subsequent boots.
  try {
    if (syncManager?.backfillContactsOnce) {
      await syncManager.backfillContactsOnce();
    }
  } catch (err) {
    console.warn(`[instance-sync] backfillContactsOnce failed: ${err.message}`);
  }

  // Phase 3 groups: one-shot re-emit of existing plain groups so peers resolve
  // groups that predate this feature. AFTER contacts backfill so member contacts
  // have a chance to land first. Guarded by a flag row; idempotent on later boots.
  try {
    if (syncManager?.backfillGroupsOnce) {
      await syncManager.backfillGroupsOnce();
    }
  } catch (err) {
    console.warn(`[instance-sync] backfillGroupsOnce failed: ${err.message}`);
  }

  // D7: one-shot providers backfill per NEW peer — per-peer outgoing Hypercores
  // are born empty (no history replay), and D2's no-op suppression removed the
  // accidental per-boot re-emit that used to deliver provider rows to fresh
  // pairings. Guarded by per-peer flag rows; idempotent on later boots.
  try {
    if (syncManager?.backfillProvidersForNewPeers) {
      await syncManager.backfillProvidersForNewPeers();
    }
  } catch (err) {
    console.warn(`[instance-sync] backfillProvidersForNewPeers failed: ${err.message}`);
  }

  // Bundle asset repair: when a bundle is marked installed but its ~/.crow/bundles/<id>/
  // directory is missing user-visible files (settings-section.js, panel/, manifest.json),
  // re-copy them from the app repo. Prevents the bundle-asset migration gap from recurring.
  try {
    const { repairInstalledBundleAssets } = await import("../routes/bundles.js");
    const { repaired, errors, skillsKept = [] } = await repairInstalledBundleAssets();
    if (repaired.length > 0) {
      console.log(`[bundles] Repaired assets: ${repaired.join("; ")}`);
    }
    if (errors.length > 0) {
      console.warn(`[bundles] Asset repair errors:`, errors);
    }
    // Recovery keys: keys an older install kept only in its .env go into the keychain once.
    try {
      const { backfillBundleKeychain } = await import("../routes/bundles.js");
      await backfillBundleKeychain();
    } catch (err) {
      console.warn(`[keychain] backfill skipped: ${err.message}`);
    }
    // Project connections paused by an uninstall come back for every installed bundle (a
    // crash between an install's record and its own restore would leave them paused).
    try {
      const { restoreInstalledBundleServices } = await import("../routes/bundles.js");
      await restoreInstalledBundleServices();
    } catch (err) {
      console.warn(`[services] connection restore skipped: ${err.message}`);
    }
    // Skill sync: one notification per skill the owner EDITED, once per new
    // shipped version (the record's notifiedFor). Unverified copies are never
    // notified — we cannot tell the owner they edited something we cannot verify.
    // notify is only ever true in mode "on" (bundle-skill-sync.js), so a
    // report-mode gateway never posts this.
    const edited = skillsKept.filter((k) => k.notify && k.reason === "edited");
    if (edited.length) {
      const ndb = createDbClient();
      try {
        for (const k of edited) {
          await createNotification(ndb, keptSkillNotification(k)).catch(() => {});
        }
      } finally { try { ndb.close(); } catch {} }
    }
  } catch (err) {
    console.warn("[bundles] Asset repair failed:", err.message);
  }

  // F4a Layer 2a: shared default-deny exposure gate for all peer-instance MCP
  // calls. Bound once; mountMcpServer passes the mount prefix per call.
  const peerExposureGate = async (prefix, req, res) => {
    if (!req.instanceAuth?.instance) return true; // fast path: not a peer call
    const db = createDbClient();
    try {
      return await enforcePeerExposure({ prefix, req, res, db, connectedServers });
    } finally {
      try { db.close(); } catch {}
    }
  };

  // Track 1 Task 6 (D-T1.1): mint the board token at boot when absent
  // (idempotent — a live hash + a readable raw file is a no-op on every
  // subsequent boot). Best-effort: a failure here must not block gateway
  // boot — the board mount still works with the full local token even if
  // the board token mint failed.
  try {
    const tokenDb = createDbClient();
    try {
      const { minted } = await ensureBoardToken(tokenDb);
      if (minted) console.log("[gateway] board token minted");
    } finally {
      try { tokenDb.close(); } catch {}
    }
  } catch (err) {
    console.warn(`[gateway] ensureBoardToken failed: ${err.message}`);
  }

  // Models arc plan 2 Task 6: the path-scoped models token for the lifecycle
  // API (/llm/models). Same shape as the board token above; best-effort.
  try {
    const tokenDb = createDbClient();
    try {
      const { minted } = await ensureModelsToken(tokenDb);
      if (minted) console.log("[gateway] models token minted");
    } finally {
      try { tokenDb.close(); } catch {}
    }
  } catch (err) {
    console.warn(`[gateway] ensureModelsToken failed: ${err.message}`);
  }

  // Item 46 PR-B: the peer relay a pi bot's remote proxy calls instead of a
  // peer (routes/peer-relay.js). Its token is minted here, best-effort like the
  // board token; without it the relay refuses every call (bots lose remote
  // tools, nothing else). The router validates its own token and signed actor;
  // no global middleware authenticates /peer-relay/... (the local-token MCP
  // path match is a single segment, and the relay token is in no MCP check).
  try {
    const tokenDb = createDbClient();
    try {
      const { minted } = await ensurePeerRelayToken(tokenDb);
      if (minted) console.log("[gateway] peer relay token minted");
    } finally {
      try { tokenDb.close(); } catch {}
    }
  } catch (err) {
    console.warn(`[gateway] ensurePeerRelayToken failed: ${err.message}`);
  }
  // Loopback-mount family tokens (pathScopedToken): fresh on every boot.
  await rotateFamilyTokensAtBoot();
  app.use(peerRelayRouter({ createDbClient }));
  // The add-on doors that must run in the gateway (D3: the browser's container restart and
  // proxy recreate). A marked socket plus that spawn's door token, and a fixed docker argv.
  app.use(addonDoorsRouter());
  // Item 46 PR-B: the loopback signing relay for the key-less bot hosts
  // (routes/actor-sign.js). It authenticates the calling process itself (the
  // main process of a live pibot-* unit) and signs with the key minted below;
  // the key never leaves this process.
  app.use(actorSignRouter({ createDbClient }));

  // Roles phase 2 Task 14: rotate the cloud-door token (best-effort).
  await rotateCloudDoorTokenAtBoot();

  // S5: board actor headers count only with a signature from the per-boot
  // in-memory key, so the key must exist before any bot world is built in
  // this process (idempotent; the phone mount below reuses it).
  initGatewayActorKey();
  mountMcpServer(app, "/board", () => createBoardMcpServer({ instructions, verifyActor: verifyBoardActorSig, verifyThread: verifyBoardThreadActorSig }), sessionManager, authMiddleware, peerExposureGate);
  // #95 PR 2 (design §5 "Per door" → board): the SAME board server on `/session/board/mcp`, for a
  // connected session's grant. The `/session/*` admission chain in index.js owns that path (a `csg_`
  // grant is the ONLY credential there), and the mount's caller context is the grant it verified; the
  // board's `resolveActor` has its own explicit `grant` branch. A connected session gets the agent
  // token's eleven verbs (anything else answers `agent_refused`), its project list is exactly the
  // grant's project, and every owner-only guard (`assertNotBot` / `assertNotBotOrAgent`, both
  // positive `isOwner`) refuses it. A failure never blocks boot; the path then answers 404, a refusal.
  try {
    const { mountSessionGrantBoardDoor } = await import("../session-grant-doors.js");
    mountSessionGrantBoardDoor({
      app, sessionManager, instructions,
      verifyActor: verifyBoardActorSig, verifyThread: verifyBoardThreadActorSig,
    });
    console.log("[gateway] session grant board door mounted at /session/board/mcp");
  } catch (err) {
    console.warn(`[gateway] session grant board door skipped: ${err.message}`);
  }
  // Crow Mail (plan 3, Task 8a): the drafting turn's three tools, beside /board. Mounted only when
  // the flag is on (unset: /mail-draft/mcp is not a route at all, like any unmounted path), and
  // behind mailDraftMountAuth: a live per-turn `mdt_` token AND a `mail-draft` actor signature for
  // the same draft and turn. Neither a Funnel path nor a peer-exposed capability: the funnel
  // allowlist has no /mail-draft entry, and this guard is the only thing that admits a request.
  if (mailEnabled()) {
    try {
      const { createMailDraftMcpServer, mailDraftMountAuth } = await import("../mail-draft-mcp.js");
      app.use("/mail-draft", mailDraftMountAuth());
      mountMcpServer(app, "/mail-draft", () => createMailDraftMcpServer({ createDb: createDbClient }), sessionManager, authMiddleware, peerExposureGate);
      console.log("[gateway] mail draft MCP mounted at /mail-draft/mcp");
    } catch (err) {
      console.warn(`[gateway] mail draft mount skipped: ${err.message}`);
    }
  }
  // Project services Task 17: /services-tools/<uuid>/mcp, the bots' only door to the owner's
  // connected accounts (services/mount.js on the shared loopback mount). Loopback only and
  // never a Funnel path; its token was rotated above. The Perch engine accessor is SYNC (the
  // helper asks it on every s: request), so the module is loaded before mounting.
  try {
    const { mountServicesTools, perchEngineAccessor } = await import("../services/mount.js");
    mountServicesTools(app, { sessionManager, createDbClient, perchEngine: await perchEngineAccessor() });
  } catch (err) {
    console.warn(`[gateway] services-tools mount skipped: ${err.message}`);
  }
  // Satellite tools (SAT-7 part B): /satellite-tools/<satellite_id>/<bundle>/mcp, the bots' door to
  // a satellite-hosted bundle (satellites/tools-mount.js), on the same shared loopback mount. It
  // mounts with ownerTurnOnly:false because it applies the operator's Q2 ruling itself (the owner's turn OR
  // the per-bot opt-in), and asks the same SYNC Perch accessor for that check. Independent of the
  // services mount above: one failing never un-mounts the other.
  try {
    const { perchEngineAccessor } = await import("../services/mount.js");
    const { mountSatelliteTools } = await import("../satellites/tools-mount.js");
    mountSatelliteTools(app, { sessionManager, createDbClient, perchEngine: await perchEngineAccessor() });
  } catch (err) {
    console.warn(`[gateway] satellite-tools mount skipped: ${err.message}`);
  }
  // Credential card (spec §10.2): the bot-only /secrets mount, core like /board. Its token
  // (SECRETS_TOKEN) rotates with the families above; crow_request_secret also needs a signed
  // Perch actor whose session is resident and awake in this process (never woken by a check).
  // The card itself rides the request-store.js emitSecretCard seam, wired here to the engine's
  // allowlisted secret_request hook (resident sessions only; never creates an engine). The
  // expiry timer and the submit route emit through the same seam. A failure never blocks boot.
  try {
    const { createSecretsMcpServer } = await import("../secrets/mcp.js");
    const { setEmitSecretCard } = await import("../secrets/request-store.js");
    const { isLiveResidentSession, emitSecretCardToResident } = await import("../perch-interactive.js");
    setEmitSecretCard(emitSecretCardToResident);
    const isLiveSession = async (sid, opts) => isLiveResidentSession(sid, opts);
    mountMcpServer(app, "/secrets", () => createSecretsMcpServer({ verifyActor: verifySecretsActorSig, isLiveSession }), sessionManager, authMiddleware, peerExposureGate);
    console.log("[gateway] secrets MCP mounted at /secrets/mcp");
  } catch (err) {
    console.warn(`[gateway] secrets mount skipped: ${err.message}`);
  }
  // Bot sharing door (bot door + saved message drafts, PR B part 1): /sharing-bot/mcp, the bots' narrow
  // mounting for drafting a message the owner reviews and sends. Mounted HERE (core, like /board and
  // /secrets) behind its own guard: the path-scoped SHARING_BOT_TOKEN (rotated above with the families)
  // AND a signed `sharing` actor, or 401 before any handler. It is NOT /sharing — that mount stays the
  // owner's and is never a door. A failure never blocks boot.
  //
  // THIS MOUNT IS SIGNED, AND IT SAYS SO WHERE IT IS WRITTEN DOWN. The guard and the server factory are
  // handed the same two deps, `verifyActor: verifySharingActorSig` among them: the guard is what runs
  // the signature check (sharingBotMountAuth), and naming the verifier on the mount factory here is
  // what makes a SIGNED bot door readable from this file — a source-level audit of every mount McpServer
  // publishes (scripts/pi-bots/mcp_writer.mjs's owner-mount rule, pinned by
  // tests/mcp-writer-owner-mounts.test.js) reads a factory that names a verifier as signed, so it must
  // stay allowed for a bot and never be classed as an owner-capable mount.
  try {
    const { createSharingBotServer, sharingBotMountAuth } = await import("../sharing-bot-mcp.js");
    app.use("/sharing-bot", sharingBotMountAuth({ createDb: createDbClient, verifyActor: verifySharingActorSig }));
    mountMcpServer(app, "/sharing-bot", () => createSharingBotServer({ createDb: createDbClient, verifyActor: verifySharingActorSig }), sessionManager, authMiddleware, peerExposureGate);
    console.log("[gateway] bot sharing door mounted at /sharing-bot/mcp");
  } catch (err) {
    console.warn(`[gateway] sharing-bot mount skipped: ${err.message}`);
  }
  // Reports door: /reports/mcp, the bots' tools for building a report — creating one, proposing its
  // recipe, steps, recipients and hosts, and asking for a preview. Mounted HERE (core, like /board,
  // /secrets and /sharing-bot) behind its own guard: the path-scoped REPORTS_TOKEN (rotated above
  // with the families) AND a signed `reports` actor, or 401 before any handler. It is NOT a second
  // surface on any owner route: the owner's own report pages stay where they are, and the project a
  // call lands in is derived from the verified bot, never from an argument. A failure never blocks
  // boot.
  //
  // THIS MOUNT IS SIGNED, AND IT SAYS SO WHERE IT IS WRITTEN DOWN. The guard and the server factory
  // are handed the same two deps, `verifyActor: verifyReportsActorSig` among them: the guard is what
  // runs the signature check, and naming the verifier on the mount factory here is what makes a
  // SIGNED bot door readable from this file — a source-level audit of every mount McpServer
  // publishes (scripts/pi-bots/mcp_writer.mjs's owner-mount rule, pinned by
  // tests/mcp-writer-owner-mounts.test.js) reads a factory that names a verifier as signed, so it
  // must stay allowed for a bot and never be classed as an owner-capable mount.
  try {
    const { createReportsMcpServer, reportsMountAuth } = await import("../reports/mcp.js");
    app.use("/reports", reportsMountAuth({ createDb: createDbClient, verifyActor: verifyReportsActorSig }));
    mountMcpServer(app, "/reports", () => createReportsMcpServer({ createDb: createDbClient, verifyActor: verifyReportsActorSig }), sessionManager, authMiddleware, peerExposureGate);
    console.log("[gateway] reports MCP mounted at /reports/mcp");
  } catch (err) {
    console.warn(`[gateway] reports mount skipped: ${err.message}`);
  }
  // Core bot doors (design D2): /memory-bot/mcp and /projects-bot/mcp, the memory and project tools
  // served HERE to a bot, so the bot reaches them without opening crow.db. The storage door
  // (/storage-bot/mcp, backlog 129) joins them: the file tools, under the instance's BOT-SCOPED
  // storage key (one per host, never the instance root credential; the isolation between bots is
  // the gateway's). Mounted core (like /sharing-bot and /reports) behind each door's own guard: that door's
  // path-scoped token (rotated above with the families), a signed actor of that door's kind, and a
  // VERIFIED bot definition that opted in (`core_doors: true`), or 401/403 before any handler. The
  // server is the owner's own factory with the verified bot as its base actor
  // (core-bot-doors.js), so every existing bot rule applies. They are NOT /memory, /projects or
  // /storage — those stay the owner's. A failure never blocks boot.
  //
  // THESE MOUNTS ARE SIGNED, AND SAY SO WHERE THEY ARE WRITTEN DOWN: the factories name the door's
  // verifier (`verifyActor: verifyMemoryActorSig` / `verifyProjectsActorSig` /
  // `verifyStorageActorSig`), which is what the owner-mount audit
  // (tests/mcp-writer-owner-mounts.test.js) reads as a signed bot door.
  try {
    const {
      coreBotDoorMountAuth, coreBotDoorCaller, createMemoryBotServer, createProjectsBotServer, createStorageBotServer,
    } = await import("../core-bot-doors.js");
    const { coreDoorsFlagOn } = await import("../../shared/core-doors-flag.js");
    if (!coreDoorsFlagOn()) throw new Error("the core-doors flag is off");
    const storesOf = (name) => () => [sessionManager.getStore(name, "streamable"), sessionManager.getStore(name, "sse")];
    app.use("/memory-bot", coreBotDoorMountAuth("memory", { createDb: createDbClient, verifyActor: verifyMemoryActorSig, sessionStores: storesOf("memory-bot") }));
    mountMcpServer(app, "/memory-bot", () => createMemoryBotServer({ instructions, syncManager, verifyActor: verifyMemoryActorSig }), sessionManager, authMiddleware, peerExposureGate, { callerFor: coreBotDoorCaller("memory") });
    app.use("/projects-bot", coreBotDoorMountAuth("projects", { createDb: createDbClient, verifyActor: verifyProjectsActorSig, sessionStores: storesOf("projects-bot") }));
    mountMcpServer(app, "/projects-bot", () => createProjectsBotServer({ instructions, verifyActor: verifyProjectsActorSig }), sessionManager, authMiddleware, peerExposureGate, { callerFor: coreBotDoorCaller("projects") });
    app.use("/storage-bot", coreBotDoorMountAuth("storage", { createDb: createDbClient, verifyActor: verifyStorageActorSig, sessionStores: storesOf("storage-bot") }));
    mountMcpServer(app, "/storage-bot", () => createStorageBotServer({ instructions, verifyActor: verifyStorageActorSig }), sessionManager, authMiddleware, peerExposureGate, { callerFor: coreBotDoorCaller("storage") });
    console.log("[gateway] core bot doors mounted at /memory-bot/mcp, /projects-bot/mcp and /storage-bot/mcp");
  } catch (err) {
    console.warn(`[gateway] core bot doors skipped: ${err.message}`);
  }

  // The bot sync door (F1 §3.1, PR2 T12): `POST /sync-bot/enqueue`, the ONE path a contained bot's
  // memory or Ramble write reaches a paired peer through — a sandboxed writer holds no K_sync, so its
  // own `emitOrQueue` writes nothing. A plain JSON route (not an MCP mount), behind the `sync`
  // token family, a signed `sync` actor and a verified, enabled, pinned definition; the route
  // re-reads the live row and emits it (routes/sync-bot-door.js). Mounted under the SAME instance
  // flag as the core doors — no separate switch: a bot reaches this door only when the bot-side
  // doors are rolled out at all, and the door's own per-bot checks decide the rest. A failure never
  // blocks boot.
  try {
    const { coreDoorsFlagOn } = await import("../../shared/core-doors-flag.js");
    if (!coreDoorsFlagOn()) throw new Error("the core-doors flag is off");
    const { syncBotDoorRouter, SYNC_BOT_DOOR_PATH } = await import("../routes/sync-bot-door.js");
    app.use(syncBotDoorRouter({ createDbClient, getSyncManager: () => syncManager }));
    console.log(`[gateway] bot sync door mounted at ${SYNC_BOT_DOOR_PATH}`);
  } catch (err) {
    console.warn(`[gateway] bot sync door skipped: ${err.message}`);
  }

  // THE ADD-ON SYNC DOOR (F1 follow-up): `POST /sync-addon/enqueue`, the path a walled OWNER add-on's
  // sync change reaches the outbox through. An add-on wall binds no `secrets/`, so its own stdio seal
  // cannot install and its `emitOrQueue` writes nothing; the gateway emits the row the add-on posts,
  // under its own live sync manager, so the change rides the normal sealed path. A plain JSON route
  // (not an MCP mount), admitted only on the add-on relay mark with a LIVE per-spawn token of a listed
  // add-on (routes/addon-sync-door.js). Mounted on EVERY boot, NOT behind the bot-core-doors flag: it
  // is the owner's own add-on, not a bot door. A failure never blocks boot.
  try {
    const { addonSyncDoorRouter, ADDON_SYNC_DOOR_PATH } = await import("../routes/addon-sync-door.js");
    app.use(addonSyncDoorRouter({ createDbClient, getSyncManager: () => syncManager }));
    console.log(`[gateway] add-on sync door mounted at ${ADDON_SYNC_DOOR_PATH}`);
  } catch (err) {
    console.warn(`[gateway] add-on sync door skipped: ${err.message}`);
  }

  // Add-on broker door (design D3b): /addon-bot/:id/mcp, ONE installed add-on served to a contained bot
  // from a walled host-side child. Mounted only when CROW_BOT_ADDON_BROKER is on (flag off: the path
  // is not mounted at all). Behind its own guard (addon-bot token + signed `addon` actor + a verified
  // definition that opted in and selects the add-on), not an owner mount. A failure never blocks boot.
  try {
    const { installAddonBrokerDoor } = await import("../addon-broker/mount.js");
    const broker = await installAddonBrokerDoor(app, { sessionManager });
    if (broker) console.log("[gateway] add-on broker door mounted at /addon-bot/:id/mcp");
  } catch (err) {
    console.warn(`[gateway] add-on broker door skipped: ${err.message}`);
  }

  // A report pickup's door: /report-pickup/mcp, the THREE tools a pickup turn may call — a reply in one
  // thread of its own comment batch, a card, and one suggested change. It follows the /reports mount (NOT the mail flag: a report pickup
  // is reports' own turn) and is behind its own guard: a live per-turn `rpk_` token AND a signed
  // `report-pickup` actor over the same pickup and turn, or 401 before any handler. It is not a second
  // surface on any owner route: the report, artifact, bot and thread set are the token's claims, never
  // an argument. A failure never blocks boot.
  //
  // THIS MOUNT IS SIGNED, AND IT SAYS SO WHERE IT IS WRITTEN DOWN. The guard and the server factory are
  // handed the same deps, `verifyActor: verifyReportPickupActorSig` among them: the guard is what runs
  // the signature check, and naming the verifier on the mount factory here is what makes a SIGNED bot
  // door readable from this file — a source-level audit of every mount McpServer publishes
  // (scripts/pi-bots/mcp_writer.mjs's owner-mount rule, pinned by
  // tests/mcp-writer-owner-mounts.test.js) reads a factory that names a verifier as signed, so it must
  // stay allowed for a bot and never be classed as an owner-capable mount.
  try {
    const { createPickupMcpServer, pickupMountAuth } = await import("../reports/pickup-mcp.js");
    // The card and the suggested change are done through functions loaded HERE and handed to the door:
    // the door's own import closure must not reach the board service or the approvals module.
    const { pickupActions } = await import("../reports/pickup-actions.js");
    app.use("/report-pickup", pickupMountAuth({ verifyActor: verifyReportPickupActorSig }));
    mountMcpServer(app, "/report-pickup", () => createPickupMcpServer({ createDb: createDbClient, verifyActor: verifyReportPickupActorSig, actions: pickupActions }), sessionManager, authMiddleware, peerExposureGate);
    console.log("[gateway] report pickup MCP mounted at /report-pickup/mcp");
  } catch (err) {
    console.warn(`[gateway] report pickup mount skipped: ${err.message}`);
  }
  // Phone bundle (plan A): core-mounted like /board, but only when the bundle
  // is installed. The server factory is imported by PATH from the installed
  // copy (ramble-transport precedent). A failure here never blocks boot.
  try {
    const phoneServerDir = join(resolveCrowHome(), "bundles", "phone", "server");
    if (existsSync(join(phoneServerDir, "mcp.js"))) {
      const { createPhoneMcpServer } = await import(pathToFileURL(join(phoneServerDir, "mcp.js")).href);
      const { initPhoneTables } = await import(pathToFileURL(join(phoneServerDir, "init-tables.js")).href);
      const phoneDb = createDbClient();
      await initPhoneTables(phoneDb);
      const { minted } = await ensurePhoneToken(phoneDb);
      if (minted) console.log("[gateway] phone token minted");
      const { readSetting } = await import("../dashboard/settings/registry.js");
      const ownerNumber = async () => (await readSetting(phoneDb, "phone_owner_number")) || null;
      // Spec 2026-10-01 §4.2: the call card in the requesting Perch chat. The
      // engine is looked up per push and never created here; it checks I3 itself.
      let warnedNoEngine = false;
      const notifyCard = async (sid, frame, opts) => {
        const { notifyCardToResident } = await import("../perch-interactive.js");
        const r = await notifyCardToResident(sid, frame, opts);
        if (r && r.reason === "no_engine") { if (!warnedNoEngine) { warnedNoEngine = true; console.warn("[phone] no Perch engine in this process yet: call cards appear when the chat is opened"); } }
        return r;
      };
      // S2: bot actor headers count only with a signature from the per-boot
      // key that lives in this process's memory (scripts/pi-bots/actor-sig.mjs).
      initGatewayActorKey();
      // The owner-approval ledger (host-only): a bot's phone_cancel voids the approval there too.
      const { createPhoneApprovals } = await import("../../shared/phone-approval-seal.js");
      const phoneApprovals = createPhoneApprovals();
      mountMcpServer(app, "/phone", () => createPhoneMcpServer({ db: phoneDb, ownerNumber, McpServer, z, notify: createNotification, notifyCard, verifyActor: verifyActorSig, approvals: phoneApprovals }), sessionManager, authMiddleware, peerExposureGate);
      console.log("[gateway] phone MCP mounted at /phone/mcp");
    }
  } catch (err) {
    console.warn(`[gateway] phone mount skipped: ${err.message}`);
  }
  // Crow Artifacts (spec §3, §7.1): core-mounted like /phone, only when the
  // bundle is installed; the artifact ORIGIN (a separate node:http listener,
  // artifact-origin/server.js) starts only when CROW_ARTIFACT_ORIGIN_PORT is
  // set. Neither failure ever blocks boot.
  try {
    const artDir = join(resolveCrowHome(), "bundles", "artifacts", "server");
    if (existsSync(join(artDir, "mcp.js"))) {
      const imp = (f) => import(pathToFileURL(join(artDir, f)).href);
      const [artMcp, { initArtifactsTables }, { createBlobStore }, artStore, uploads] = await Promise.all(["mcp.js", "init-tables.js", "blob-store-minio.js", "store.js", "uploads.js"].map(imp));
      const { createArtifactsMcpServer } = artMcp;
      const { resolveDataDir } = await import("../../db.js");
      const { markdownBlocks } = await import("../../blog/renderer.js");
      const artDb = createDbClient();
      await initArtifactsTables(artDb);
      const { minted } = await ensureArtifactsToken(artDb);
      if (minted) console.log("[gateway] artifacts token minted");
      // S2a (review M7): once per instance, defs that grant artifact_update
      // get the companion tools written in (cap-guarded) — artifact_find and
      // artifact_attach (the needs_link recovery path) and the two-step upload
      // (artifact_upload_begin + artifact_upload_commit, for a source too big
      // to send in one argument). Off the boot path; never throws.
      setImmediate(async () => {
        try { (await import("../../../scripts/pi-bots/artifacts-companions.mjs")).migrateArtifactsCompanions(artDb, { notify: (n) => createNotification(artDb, n) }).catch(() => {}); }
        catch (e) { console.warn(`[gateway] artifacts companion migration: ${e.message}`); }
      });
      // MinIO when shared storage is available, else local disk (spec §11).
      const blobs = await createBlobStore(artDb, resolveDataDir());
      initGatewayActorKey();
      // R-M3 / Task 3.6: a finished round stops its locked session at once
      // and tells the owner the new version is ready; the sweep below catches
      // timeouts, queued retries and anything missed.
      const { runSweep, roundDoneEffects } = await imp("sweep.js");
      const engineOrNull = async () => { try { return (await import("../perch-interactive.js")).getInteractiveEngine({ createIfMissing: false }); } catch { return null; } };
      const notifyOwner = (n) => createNotification(artDb, n);
      const onRoundDone = async (r) => {
        try { await roundDoneEffects(artDb, r, { engine: await engineOrNull(), notify: notifyOwner }); }
        catch (e) { console.warn(`[gateway] artifacts round-done effects: ${e.message}`); }
      };
      // Chat-first fan-out (spec v1.6 D25): the bundle pushes pointer frames
      // through the engine's resident-only emitExternal hook. Same lookup
      // discipline as the phone card's notifyCard: never creates an engine,
      // never wakes a session — with no engine the frame is dropped and the
      // by-thread history route replays the card on the next open.
      let emitExternalWarned = false;
      const emitExternal = async (threadId, frame, opts) => {
        try { return (await import("../perch-interactive.js")).emitExternalToResident(threadId, frame, opts); }
        catch (e) {
          // L2 (plan review): an import/syntax failure here must not be silent
          // — log it once per process, then degrade to no_engine.
          if (!emitExternalWarned) { emitExternalWarned = true; console.warn(`[gateway] artifacts hub fan-out unavailable: ${(e && e.message) || e}`); }
          return { delivered: false, botId: null, reason: "no_engine" };
        }
      };
      // S2 M5: the needs_link gate lets an owner-made card's session write
      // without a chat link; the bundle cannot open tasks.db, so the gateway
      // answers (fails closed on any error).
      const { cardMadeByOwner } = await import("../board/artifact-card.js");
      // Design kit (spec §4): used only when installed on THIS instance; the
      // installed copy is re-read when its manifest changes (no restart).
      // design.js failing to load degrades to "no kit" (design = null); it
      // never takes the Artifacts mount down (final review M4).
      let design = null;
      try { design = (await imp("design.js")).createDesign({ crowHome: resolveCrowHome(), db: artDb }); }
      catch (e) { console.warn(`[gateway] artifacts: the Design kit seam could not be loaded (${e.message}); saving without the kit`); }
      // The inline 24k cap applies only to a caller that can take the upload
      // path, which includes the bot's OWN shell policy: the same
      // effectiveShellMode the bridge spawns it under (ask/auto run only in a
      // live Perch chat; a channel turn is deny). The installed bundle copy
      // cannot import app modules, so the rule is injected here.
      const { effectiveShellMode } = await import("../../shared/bot-permission-policy.js");
      mountMcpServer(app, "/artifacts", () => createArtifactsMcpServer({ db: artDb, blobs, McpServer, z, verifyActor: verifyArtifactsActorSig, renderDeps: { markdownBlocks, design }, onRoundDone, emitExternal, cardMadeByOwner: (id) => cardMadeByOwner(id), shellMode: effectiveShellMode }), sessionManager, authMiddleware, peerExposureGate);
      // #95 PR 1 (design §5): the SAME artifacts server, on `/session/artifacts/mcp`, for a connected
      // session's grant. The admission chain in index.js owns that prefix (a `csg_` grant is the only
      // credential there), and the mount's caller context is the grant it verified; the bundle scopes
      // every call through `shell_items.project_id` and files what a grant creates into its project.
      // Mounted here so both doors share ONE store, one blob directory and one set of hooks. A failure
      // never takes the owner's mount down (it is already up).
      try {
        const { mountSessionGrantArtifactsDoor } = await import("../session-grant-doors.js");
        mountSessionGrantArtifactsDoor({
          app, sessionManager, createArtifactsMcpServer, db: artDb, blobs, McpServer, z,
          renderDeps: { markdownBlocks, design }, onRoundDone, emitExternal,
          cardMadeByOwner: (id) => cardMadeByOwner(id), shellMode: effectiveShellMode,
          UNATTRIBUTED: artMcp.UNATTRIBUTED,
        });
        console.log("[gateway] session grant artifacts door mounted at /session/artifacts/mcp");
      } catch (err) {
        console.warn(`[gateway] session grant artifacts door skipped: ${err.message}`);
      }
      // The two-step upload's PUT leg (artifact_upload_begin → PUT → commit): the
      // URL path IS the capability (32 random bytes, stored only as a sha256, in
      // memory in uploads.js), so there is no cookie, no token and no CSRF check
      // — a bot has no session cookie. It is NOT a Funnel path (it is not in
      // PUBLIC_FUNNEL_PREFIXES, so the funnel middleware refuses it), and it is
      // not under /dashboard, so nothing else authenticates it. The handler caps
      // the body itself, so it is exempt from the global 1mb JSON parser (see
      // servers/gateway/index.js _hasOwnParser).
      app.put(`${uploads.UPLOAD_PATH_PREFIX}/:upload_id`, uploads.handleUploadPut);
      const { readReservation } = await import("../box-reservation.js");
      const { sweepReserved } = await import("../box-reservation-notify.js");
      // The queued-round retry delivers to a bot, and what it may do comes from this definition: read
      // it VERIFIED (round C, item E4). A row nothing can vouch for answers null, which the delivery
      // refuses by name (`bot_lacks_artifacts`) instead of handing a tampered tool list a session.
      const botDefOf = async (botId) => {
        const { readVerifiedBotDef } = await import("../../shared/bot-def-store.js");
        const read = await readVerifiedBotDef(artDb, botId);
        if (!read.row || !read.ok) {
          if (read.row && !read.ok) {
            console.warn(`[bot-def] ${botId} settings could not be verified (${read.reason}); the artifacts sweep skipped it`);
          }
          return null;
        }
        return read.def;
      };
      // R2-M5/R2-M2: the sweep runs whether or not a Perch engine exists
      // (timeouts and reconciliation need none), once at mount start (off the
      // boot path — it may wait on the write lock, R3-L7), then every 60 s.
      const sweepOnce = async () => {
        // `sweepReserved`: an EXCLUSIVE hold pauses the queued retries, a
        // beside one (a render/video job sharing the card) does not.
        try { await runSweep(artDb, { engine: await engineOrNull(), blobs, notify: notifyOwner, reserved: () => sweepReserved(readReservation()), botDefOf }); }
        catch (e) { console.warn(`[gateway] artifacts sweep: ${e.message}`); }
      };
      setImmediate(sweepOnce);
      const sweepTimer = setInterval(sweepOnce, 60000);
      sweepTimer.unref?.();
      const { networkFsKind } = await imp("blob-store.js");
      try {
        const kind = await networkFsKind(join(resolveDataDir(), "artifacts"));
        if (kind) { console.warn(`[gateway] artifacts store is on ${kind}: cross-process locking is unreliable there`); createNotification(artDb, { title: "Artifact storage is on a network filesystem", body: `${kind}: keep the Crow data directory on a local disk.`, type: "attention", source: "artifacts" }).catch(() => {}); }
      } catch { /* best effort */ }
      console.log("[gateway] artifacts MCP mounted at /artifacts/mcp");
      // The origin listener has its OWN catch (PR A review L6): a typo in
      // CROW_ARTIFACT_ORIGIN_PORT/URL disables artifact viewing with a named
      // warning — it must never take down the MCP mount or the gateway.
      try {
        const origin = await import("../artifact-origin/runtime.js");
        origin.setContentResolver(artStore.contentResolver(artDb, blobs));
        // Not awaited: the bind may be a docker bridge gateway IP that
        // docker.service has not created yet (the gateway unit can start
        // before it), and EADDRNOTAVAIL there must not hold the dashboard's
        // own listen for two minutes. runtime.js retries every 5 s for 2 min
        // and warns; the origin is simply off until a later start otherwise.
        origin.startArtifactOriginWithBindRetry({ env: process.env })
          .then((srv) => {
            if (srv) console.log(`[gateway] artifact origin listening on ${process.env.CROW_ARTIFACT_ORIGIN_BIND || "127.0.0.1"}:${process.env.CROW_ARTIFACT_ORIGIN_PORT}`);
          })
          .catch((err) => console.warn(`[gateway] artifact origin NOT started: ${err.message}`));
      } catch (err) {
        console.warn(`[gateway] artifact origin NOT started: ${err.message}`);
      }
    }
  } catch (err) {
    console.warn(`[gateway] artifacts mount skipped: ${err.message}`);
  }
  // Box files (phase 1): the owner's read-only Box tools at /box-files/mcp (box_list, box_search,
  // box_download). /box-files IS AN OWNER MOUNT: its one credential is the owner's own UNSCOPED local
  // token on a socket that did not come through the egress relay (no OAuth bearer, no peer instance,
  // no path-scoped door token — servers/gateway/box-files/mcp.js boxFilesMountAuth). So it is mounted
  // the ordinary way, with that guard installed just before a plain mountMcpServer line, which is
  // what lets the bot writer's owner-mount audit DERIVE it from this file (scripts/pi-bots/mcp_writer.mjs
  // OWNER_MOUNT_PATH, pinned by tests/mcp-writer-owner-mounts.test.js) and refuse a bot url block
  // here. Do not hide it behind an installer. The keep-alive starts with it: a daily, unref'd check
  // on the credential file's `refreshed_at` (renewed at once right after boot when Box last issued a
  // pair more than a week ago — Box expires an unused refresh token after 60 days), plus the quiet
  // weekly refresh. client.js's starter never throws. A failure never blocks boot: the paths then
  // answer 404, which is a refusal too.
  try {
    const { boxFilesMountAuth, createBoxFilesServer } = await import("../box-files/mcp.js");
    const { startBoxFilesKeepAlive } = await import("../box-files/client.js");
    // `writeTools: true` publishes the four phase-2a STAGING tools beside the three readers, and
    // `taskTools: true` publishes phase-2b's three free reads (box_file_tasks, box_task_assignments,
    // box_file_comments) and its two STAGING tools (box_create_task, box_comment). None of them calls Box
    // to write: each seals a request in `<CROW_HOME>/secrets/box-files-pending/`, which only the OWNER
    // approves (`/dashboard/box-files/pending`, routes/box-files-pending.js) — and a task or a comment
    // resolves every person through the owner's address book (`/dashboard/box-files/people`).
    app.use("/box-files", boxFilesMountAuth());
    mountMcpServer(app, "/box-files", () => createBoxFilesServer({ writeTools: true, taskTools: true }), sessionManager, authMiddleware, peerExposureGate);
    if (!noAuth) startBoxFilesKeepAlive();
    console.log("[gateway] box files MCP mounted at /box-files/mcp");
  } catch (err) {
    console.warn(`[gateway] box files mount skipped: ${err.message}`);
  }

  // BOX FOR BOTS (phase 3): /box-files-bot/mcp, the owner's own Box tools served to a bot the owner
  // GRANTED Box. Mounted only while `CROW_BOT_BOX_FILES` is on (flag off: the path is not a route at
  // all, and no token is rotated) and behind its own guard: the path-scoped BOX_FILES_BOT_TOKEN, a
  // signed `box-files` actor, a VERIFIED definition carrying `box_files.grant`, and an enabled row. A
  // relayed socket is expected there (that is how a contained bot arrives), which is why this door —
  // unlike /box-files — never refuses one.
  //
  // THIS MOUNT IS SIGNED, AND IT SAYS SO WHERE IT IS WRITTEN DOWN: the factory names
  // `verifyActor: verifyBoxFilesActorSig`, which is what the owner-mount audit
  // (tests/mcp-writer-owner-mounts.test.js) reads as a signed bot door. `/box-files` above stays the
  // owner's mount and is never derived as a door. A failure never blocks boot.
  try {
    const { boxFilesBotFlagOn } = await import("../../shared/box-files-bot-flag.js");
    if (!boxFilesBotFlagOn()) throw new Error("the Box-for-bots flag is off");
    const { boxFilesBotMountAuth, boxFilesBotCaller, createBoxFilesBotServer } = await import("../box-files/bot-door.js");
    const { verifyBoxFilesActorSig } = await import("../../../scripts/pi-bots/actor-sig.mjs");
    app.use("/box-files-bot", boxFilesBotMountAuth({ createDb: createDbClient, verifyActor: verifyBoxFilesActorSig }));
    mountMcpServer(app, "/box-files-bot", () => createBoxFilesBotServer({ verifyActor: verifyBoxFilesActorSig }), sessionManager, authMiddleware, peerExposureGate, { callerFor: boxFilesBotCaller });
    console.log("[gateway] box files bot door mounted at /box-files-bot/mcp");
  } catch (err) {
    console.warn(`[gateway] box files bot door skipped: ${err.message}`);
  }

  mountMcpServer(app, "/memory", () => createMemoryServer(undefined, { instructions, syncManager }), sessionManager, authMiddleware, peerExposureGate);
  // Who is calling the project tools: an authenticated mount is the owner; a --no-auth mount
  // (routes/mcp.js serves it unauthenticated) is unknown. Peer-instance calls are downgraded per call.
  const mountActor = noAuth ? UNKNOWN : OWNER;
  const projectServerFactory = () => createProjectServer(undefined, { instructions, actor: mountActor });
  mountMcpServer(app, "/projects", projectServerFactory, sessionManager, authMiddleware, peerExposureGate);
  // #95 PR 1 (design §5): the GRANT doors, `/session/memory/mcp` and `/session/projects/mcp`. The
  // `/session/*` admission chain in index.js owns those paths (a `csg_` grant is the ONLY credential
  // there), and each mount runs the owner's own server factory with the grant as its frozen base
  // actor, home = the grant's project, no shares, owner-only tools refused, web search and page fetch
  // refused. A failure never blocks boot; the paths then answer 404, which is a refusal too.
  try {
    const { mountSessionGrantDoors } = await import("../session-grant-doors.js");
    mountSessionGrantDoors({ app, sessionManager, instructions, syncManager });
    console.log("[gateway] session grant doors mounted at /session/memory/mcp and /session/projects/mcp");
  } catch (err) {
    console.warn(`[gateway] session grant doors skipped: ${err.message}`);
  }
  // Legacy alias — existing remote clients use /research/mcp
  mountMcpServer(app, "/research", projectServerFactory, sessionManager, authMiddleware, peerExposureGate);
  mountMcpServer(app, "/sharing", () => createSharingServer(undefined, { instructions }), sessionManager, authMiddleware, peerExposureGate);

  // --- Per-client filtered proxy mounts (driven by ~/.crow/clients.json) ---
  // Each entry { name: filter } in clients.json mounts /tools-${name}/mcp with
  // the filter applied by createProxyServer. The unfiltered /tools mount stays
  // for admin / diagnostic use.
  const CLIENT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
  const CLIENT_NAME_RESERVED = new Set([
    "tools", "memory", "projects", "research", "sharing", "storage", "router", "blog-mcp", "wm", "board", "phone", "artifacts",
  ]);
  try {
    const clientsPath = join(resolveCrowHome(), "clients.json");
    if (existsSync(clientsPath)) {
      const clients = JSON.parse(readFileSync(clientsPath, "utf8"));
      for (const [name, filter] of Object.entries(clients)) {
        if (!CLIENT_NAME_RE.test(name)) {
          console.warn(`[gateway] clients.json: skipping invalid name ${JSON.stringify(name)}`);
          continue;
        }
        if (CLIENT_NAME_RESERVED.has(name)) {
          console.warn(`[gateway] clients.json: skipping reserved name ${JSON.stringify(name)}`);
          continue;
        }
        mountMcpServer(app, `/tools-${name}`, () => createProxyServer(filter), sessionManager, authMiddleware, peerExposureGate);
        console.log(`[gateway] mount /tools-${name}/mcp (filter: ${JSON.stringify(filter)})`);
      }
    }
  } catch (err) {
    console.warn(`[gateway] clients.json: load failed: ${err.message}`);
  }

  mountMcpServer(app, "/tools", createProxyServer, sessionManager, authMiddleware, peerExposureGate);

  // Also mount at /mcp for single-server compatibility (uses memory)
  mountMcpServer(app, "", () => createMemoryServer(undefined, { instructions, syncManager }), sessionManager, authMiddleware, peerExposureGate);

  // --- Mount Router (consolidated endpoint, ~75% context reduction) ---
  if (process.env.CROW_DISABLE_ROUTER !== "1") {
    mountMcpServer(app, "/router", () => createRouterServer({ instructions: routerInstructions, actor: mountActor }), sessionManager, authMiddleware, peerExposureGate);
    console.log("Router server mounted (category tools instead of the full raw tool surface)");
  }
  // #95 PR 2 (design §5 "Per door" → router, R6): the PER-GRANT router on `/session/router/mcp`. It
  // is not the owner's router and changes nothing about it: it exposes exactly `crow_discover` and
  // `crow_tools`, filtered to the grant's `servers` (verified against the hub's CURRENT install
  // stamps) BEFORE any lookup, refuses `instance_id`, always excludes remote instances and
  // satellites, never offers an owner category, and forwards the grant actor. Mounted whether or not
  // CROW_DISABLE_ROUTER is set: that switch trims the OPERATOR's context, and a connected session's
  // own router is a different surface. A failure never blocks boot.
  try {
    const { mountSessionGrantRouterDoor } = await import("../session-grant-router.js");
    mountSessionGrantRouterDoor({ app, sessionManager, instructions: routerInstructions });
    console.log("[gateway] session grant router door mounted at /session/router/mcp");
  } catch (err) {
    console.warn(`[gateway] session grant router door skipped: ${err.message}`);
  }

  // C2: return peerExposureGate for module-3's /storage and /blog-mcp mounts
  return { peerExposureGate };
}
