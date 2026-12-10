#!/usr/bin/env node
/**
 * Crow Bot Builder — per-bot MCP config writer + tool-list prober.
 *
 * PRECEDENCE (verified live against pi 0.82.0 + pi-lab main, 2026-08-08):
 * pi-lab/extensions/mcp-client.ts merges ~/.pi/agent/mcp.json FIRST, then every
 * cwd-ancestor .mcp.json from the filesystem root down to cwd — the NEAREST
 * project file WINS. pi-lab commit 671e116 (2026-07-04) changed this; the old
 * "homedir wins on collision" rule this file used to assert is FALSE, and
 * believing it hid three live bugs for a month. A project file may also delete
 * an inherited server with {"name": {"disabled": true}}.
 *
 * So the per-bot <session_dir>/.mcp.json is AUTHORITATIVE, and this writer
 * writes it CLOSED-WORLD: the bot's selected servers with instance-correct
 * bindings, plus {"disabled": true} for every other server named in CANONICAL
 * that pi would otherwise inherit. That makes the file the complete statement
 * of CANONICAL's world, not of the bot's actual world — pi also merges every
 * cwd-ancestor .mcp.json between the filesystem root and the session dir, and
 * a server defined only in one of THOSE files (never in canonical) is neither
 * disabled nor known here, so it can still reach the bot unnarrowed. Omission
 * of a canonical name is NOT narrowing — an unmentioned homedir server still
 * loads.
 *
 * Crow servers are never copied out of the homedir file; they are derived
 * per-instance by crow-server-catalog.mjs. See
 * the private engineering notes
 *
 * Also exports probeServerTools(): a dependency-free MCP stdio `tools/list`
 * (initialize -> notifications/initialized -> tools/list) reusing the
 * same stdio wire plumbing — this is the authoritative GUI tool-picker data
 * source (plan §5: pi's effective mcp.json + a LIVE per-server tools/list, NOT
 * getProxyStatus()). Each tool is flagged `hasPattern` if its inputSchema
 * contains a `pattern`/regex anywhere (drives the Phase-2.3 SOFT-WARN; S4
 * proved the crow-chat --jinja regex scar does NOT reproduce under pi).
 */
import { resolveAddonCommand, checkLauncherArgs } from "../../servers/shared/resolve-command.js";
import { buildBotBaseEnv, withoutOwnerOnlyAddonEnv } from "../../servers/shared/bot-env.js";
import { withoutLoaderEnv } from "../../servers/shared/loader-env.js";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { botsDbPath } from "./instance-paths.mjs";
import { mintRemoteBlocks } from "./remote-blocks.mjs";
import { crowServerCatalog, instanceBinding, rebindBlock, SECRETS_SERVER, addonKeychainNeeds, manifestNeeds, SHARED_STORAGE_NEED, withoutKeychainValues, isBotExcludedServer, isSharingDoorBlock, coreDoorsWanted, addonBrokerWanted, boxFilesBotWanted, decideCoreDoors, CORE_DOOR_SERVERS, sealInertBlocks, pinNoDbIntegrations } from "./crow-server-catalog.mjs";
// The reviewed, code-held storage-consumer table (STORAGE_ENV_CONSUMERS): a bundle manifest's
// `needs` only ASKS — the grant also needs the id on this list, so a store add-on can never
// take this instance's storage credentials by declaring a need in its (operator-writable)
// installed manifest. The same table addon-env.js hands a gateway-spawned child its env from.
import { isStorageEnvConsumer } from "../../servers/gateway/addon-env.js";
import { mcpConfigDelivery } from "./mcp-delivery.mjs";
import { applyActorEnv, actorEnvFor } from "./actor-env.mjs";
import { signMailDraftActor, signReportPickupActor, signSyncActor } from "./actor-sig.mjs";
// The sync door is mounted only while `CROW_BOT_CORE_DOORS` is on (boot/mcp-mounts.js), so its block
// is minted only then too: a block naming a path the gateway does not serve would be a dead door.
import { coreDoorsFlagOn } from "../../servers/shared/core-doors-flag.js";
// F1 §3.6 (T14): the door's three env names, its one path, and the two servers allowed to carry
// them. Pure and frozen, and the SAME copy the gateway's door and `servers/shared/sync-emit.js`
// read, so the minting side and the reading side can never disagree.
import {
  SYNC_DOOR_ENV, SYNC_DOOR_ENV_NAMES, SYNC_DOOR_PATH, SYNC_DOOR_SERVERS, withoutSyncDoorEnv,
} from "../../servers/shared/sync-door-policy.js";
// Task 2.2: the ONLY place on the bot-config path that unseals — and only for an fd turn.
// readAddonSecretsSync is all-or-throw (a name with no active row is ROWS_MISSING), so it is
// never handed another add-on's shared names: those are read through their OWN entry.
import { AddonKeysUnavailableError, ADDON_SECRET_SHARES, keychainEnvNames, readAddonSecretsSync, sharedAddonEnv } from "../../servers/shared/addon-secrets.js";
// The anchored secrets dir (700, fd-anchored): the keychain key is read through it, exactly as
// the bot engine's values collector does, so a plantable path is never followed.
import { anchoredPath } from "../../servers/shared/secret-values.js";
// Shared Storage over the fd pipe. This process IS the host side (the bridge, the gateway, a
// CLI): it reads the instance's BOT storage key — a separate, operator-provisioned, path-scoped
// credential kept in <CROW_HOME>/secrets (never crow.db, which a bot can write) — and pipes only
// the OPENED values into a child's block. The instance's own `storage.shared.*` settings are
// NEVER opened for a bot: those are the instance-wide credential. The identity is not read here
// at all; servers/storage/s3-client.js's adoptHostStorage is what a hydrated child does instead.
import {
  STORAGE_FROM_HOST_ENV,
  STORAGE_SETTING_ENV_NAMES,
} from "../../servers/storage/s3-client.js";
import { BOT_STORAGE_KEY_MISSING, botStorageEnv, readBotStorageKey } from "../../servers/shared/bot-storage-key.js";
// A service add-on's derived env (Render's AUTH_HEADER) must be rendered from the values the
// child will actually get — the unsealed ones — not from the stripped plaintext (Task 2.1).
import { addonDerivedEnv } from "../../servers/gateway/services/legacy-sources.js";
// The owner share ledger seam (import-free). This file is bot-loadable, so it never imports the
// ledger itself: where this process has one (the bot host, the gateway) the ledger decides whether
// the bot holds a share; a process with none (this file run as its own CLI) counts the bot as
// holding one, so no row of the bot-writable table can hand the proxy blocks back.
import { botHoldsAnyShareSealed, botShareDecisionSealed, botShareSnapshotSealed } from "../../servers/shared/bot-share-seam.js";

const HOME = process.env.HOME || homedir();
export const CANONICAL_MCP_PATH = HOME + "/.pi/agent/mcp.json";

export function readCanonicalMcp(path = CANONICAL_MCP_PATH) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    // The errno travels on the error (`ENOENT`, `EACCES`, …). A caller that
    // renders to the operator needs it: a FRESH install has no mcp.json at all,
    // which is a normal state ("no tools yet"), not a failure to report (audit
    // N5-4). The message is unchanged for every existing reader.
    const err = new Error("cannot read canonical mcp.json at " + path + ": " + e.message);
    err.code = e.code || "EREAD";
    throw err;
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    const err = new Error("canonical mcp.json is not valid JSON: " + e.message);
    err.code = "EJSON";
    throw err;
  }
  if (!j || typeof j.mcpServers !== "object" || !j.mcpServers) {
    const err = new Error("canonical mcp.json has no mcpServers object");
    err.code = "ESHAPE";
    throw err;
  }
  return j;
}

/** Distinct MCP server names a bot references via def.tools.crow_mcp. */
export function serversForBot(def) {
  const sel = (def && def.tools && def.tools.crow_mcp) || [];
  const set = new Set();
  for (const entry of sel) {
    if (typeof entry !== "string" || !entry) continue;
    // "server/tool" -> "server"; a bare "server" -> "server"
    set.add(entry.split("/")[0]);
  }
  return [...set];
}

// Credential card (spec §10.2): crow_request_secret is "granted with the browser or Workspace
// tools". A def that selects any of these servers also gets the secrets server (it stays
// selectable on its own too, as `crow-secrets/crow_request_secret`). The browser is the canonical
// `crow-browser` or its add-on id `browser`; Workspace is the Crow Workspace bundle (`workspace`)
// and the Google Workspace server (`google-workspace`).
export const SECRETS_GRANTING_SERVERS = Object.freeze(["crow-browser", "browser", "workspace", "google-workspace"]);

/** The servers a def's selection implies (today only the secrets server; see above). */
export function impliedServers(def) {
  const sel = new Set(serversForBot(def));
  return SECRETS_GRANTING_SERVERS.some((n) => sel.has(n)) ? [SECRETS_SERVER] : [];
}

// ---- locked turns: mail-drafting, report pickup (plan 3 Task 8b; Task 7) ---
//
// A locked turn is not a channel turn: it gets an EXACT tool set and ONE MCP server, and that server
// is this instance's own door for the turn's kind, reached with a per-turn bearer token and an actor
// signature (servers/gateway/mail-draft-mcp.js for `mail-draft`). Nothing else is in its config — no
// bot's selected servers, no implied secrets block, no service, satellite, extension or remote block
// — so a pi spawned for a locked turn never starts a credential-bearing child it could not call
// anyway.
//
// Every kind is one row of LOCKED_TURN_KINDS below: its block name, its exact tool set, its mount
// path, its bearer shape, its actor kind, its `gateway_thread_id` prefix, its own turns folder, its
// local-model floor, and the sentences a refusal uses. bridge.mjs takes every locked-turn check from
// that row, so a second kind is a row rather than a second code path — and no kind can borrow another
// kind's door.
//
// The tool names exist only for these spawns: `toolAllowlist` never builds them, and `buildToolsCsv`
// takes them through the separate `exactTools` option.

/** The block name pi-lab turns into `mcp__<name>__<tool>`, and the single server of a drafting turn. */
export const MAIL_DRAFT_SERVER = "crow-mail-draft";

/** The three names, in the code-unit order `buildToolsCsv`'s canonical ordering uses. */
export const DRAFTING_TURN_TOOLS = Object.freeze([
  `mcp__${MAIL_DRAFT_SERVER}__mail_draft_propose`,
  `mcp__${MAIL_DRAFT_SERVER}__mail_draft_read_context`,
  `mcp__${MAIL_DRAFT_SERVER}__mail_draft_read_thread`,
]);

/** The block name of a report pickup's turn, and the single server block in its config. */
export const REPORT_PICKUP_SERVER = "crow-report-pickup";

/**
 * A pickup turn's whole surface: THREE tools, each confined to the pickup's own report and comment set
 * (servers/gateway/reports/pickup-mcp.js): a reply, a card, and one suggested change the owner must
 * apply. Nothing may be added to this list: a person's comment is untrusted text, so the turn must not
 * be able to send, schedule or fetch anything.
 */
export const REPORT_PICKUP_TURN_TOOLS = Object.freeze([
  `mcp__${REPORT_PICKUP_SERVER}__report_reply`,
  `mcp__${REPORT_PICKUP_SERVER}__report_make_card`,
  `mcp__${REPORT_PICKUP_SERVER}__report_propose_change`,
]);

/**
 * Is `value` exactly `want` — the same names, no more and no less? Order does not matter: both sides
 * are compared sorted, so an added name, a missing one, a renamed one or a repeat (which must drop
 * one of the set) is refused.
 */
function isExactToolSet(value, want) {
  if (!Array.isArray(value) || value.length !== want.length) return false;
  const got = [];
  for (const name of value) {
    if (typeof name !== "string") return false;
    got.push(name);
  }
  const sorted = [...want].sort();
  got.sort();
  return got.every((name, at) => name === sorted[at]);
}

/**
 * Is `value` exactly the drafting tool set — the same three names, no more and no less? The bridge
 * refuses anything else before a turn starts.
 */
export function isDraftingTurnTools(value) {
  return isExactToolSet(value, DRAFTING_TURN_TOOLS);
}

const MAIL_DRAFT_TURN_TOKEN_RE = /^mdt_[0-9a-f]{64}$/;
const REPORT_PICKUP_TURN_TOKEN_RE = /^rpk_[0-9a-f]{64}$/;
/** An id half of the actor tuple: non-empty, and neither whitespace nor a colon (actor-sig.mjs). */
const MAIL_DRAFT_ID_RE = /^[^\s:]+$/;

/**
 * The folder under `<CROW_HOME>` that holds a drafting turn's world roots: one directory per bot,
 * then one per draft. It is NOT under a bot's world root, because a bot can write there.
 */
export const MAIL_DRAFT_TURNS_DIRNAME = "mail-draft-turns";

/** The same for a pickup turn: `<CROW_HOME>/report-pickup-turns/<botId>/<pickupId>`. */
export const REPORT_PICKUP_TURNS_DIRNAME = "report-pickup-turns";

/**
 * One path segment of a locked turn's own directory: a leading letter or digit (so `..` and a
 * hidden name are refused) and then only characters that cannot be a separator. `/` and `\` are
 * outside it by construction, so neither id can move the turn's world root anywhere else.
 */
export const MAIL_DRAFT_DIR_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Is `value` usable as one half of `<CROW_HOME>/mail-draft-turns/<botId>/<draftId>`? */
export function isMailDraftDirSegment(value) {
  return typeof value === "string" && MAIL_DRAFT_DIR_SEGMENT_RE.test(value);
}

/**
 * EVERY locked-turn kind, and everything that differs between them. Frozen, and keyed by the kind a
 * caller names in `handleInbound`'s `lockedTurn` option. The mail-draft row is built from the same
 * constants turn.js and bridge.mjs already used, so their values are unchanged.
 *
 * `refusals` holds the exact sentence each check throws (after `<refusalLabel> refused: `), because a
 * mail-draft refusal is operator- and test-visible text that must not change by one byte.
 *
 * `modelFloor` is the LOCAL-MODEL floor the bridge enforces before the caller's own `checkModel`: `null`
 * for no floor (mail behaves exactly as before), `"local-only"` when the turn's prompt carries text
 * written by people OUTSIDE this instance (a report pickup), so the model must be provably local
 * whatever the launcher's check answered. It is a value, never a function: the table stays data.
 *
 * `requiresContained` is the TIER a kind may run in: `true` when the turn must run in the contained
 * (sandboxed) tier or not at all, `false` when the tier is the operator's business as it always was.
 * A pickup is `true` because its prompt is written by outside people AND its local-model floor is
 * judged from a row a bot can rewrite: only the contained tier reaches the model through this
 * gateway's door, where the judged endpoint can be pinned (servers/gateway/routes/llm-router.js).
 * The bridge refuses a kind that requires containment when the spawn is not contained — before
 * anything is written or spawned — and then again once the launch is built. Also a value, never a
 * function.
 */
export const LOCKED_TURN_KINDS = Object.freeze({
  "mail-draft": Object.freeze({
    kind: "mail-draft",
    server: MAIL_DRAFT_SERVER,
    exactTools: DRAFTING_TURN_TOOLS,
    urlPath: "/mail-draft/mcp",
    tokenRe: MAIL_DRAFT_TURN_TOKEN_RE,
    tokenPrefix: "mdt_",
    actorKind: "mail-draft",
    threadPrefix: "mail-draft:",
    dirname: MAIL_DRAFT_TURNS_DIRNAME,
    /** The name the thread prefix is read for: `mail-draft:<draftId>`. */
    idField: "draftId",
    turnLabel: "drafting turn",
    /** No local-model floor: Crow Mail's own gate (the caller's checkModel) is unchanged. */
    modelFloor: null,
    /** Mail runs in whichever tier the operator gave this bot: unchanged in both. */
    requiresContained: false,
    /** The refusal prefix: unchanged for a drafting turn, whatever option carried it. */
    refusalLabel: "draftingTurn",
    refusals: Object.freeze({
      tools: "exactTools is not the drafting tool set",
      blockUrl: "the block is not this box's /mail-draft/mcp",
      actorKind: "the block's actor kind is not mail-draft",
      thread: "the thread is not a drafting thread",
      id: "the thread names no draft",
      sessionDir: "the session dir is not <CROW_HOME>/mail-draft-turns/<botId>/<draftId>",
      symlink: "the session dir is a symlink or not its real path",
    }),
    sign: signMailDraftActor,
    blockBuilder: "mailDraftBlock",
  }),
  "report-pickup": Object.freeze({
    kind: "report-pickup",
    server: REPORT_PICKUP_SERVER,
    exactTools: REPORT_PICKUP_TURN_TOOLS,
    urlPath: "/report-pickup/mcp",
    tokenRe: REPORT_PICKUP_TURN_TOKEN_RE,
    tokenPrefix: "rpk_",
    actorKind: "report-pickup",
    threadPrefix: "report-pickup:",
    dirname: REPORT_PICKUP_TURNS_DIRNAME,
    idField: "pickupId",
    turnLabel: "pickup turn",
    /** A pickup's prompt is written by outside people: it must run on a provably local model. */
    modelFloor: "local-only",
    /** ...and only the contained tier can hold that judgement (see the table's own comment). */
    requiresContained: true,
    /**
     * The turn's prompt is EXACTLY the caller's message: the bridge adds no project header, gateway hint,
     * tracker block, generic reply tail or [Dates] line (they contradict the locked turn's own prompt).
     */
    barePrompt: true,
    refusalLabel: "lockedTurn",
    refusals: Object.freeze({
      /** The tier refusal: the same sentence the bridge's early check and its late belt throw. */
      contained: "this kind runs only in the contained tier",
      /** The pin could not be made: fail closed rather than run an unpinnable turn. */
      pin: "the local model could not be pinned to a provider row",
      tools: "exactTools is not the pickup turn's tool set",
      blockUrl: "the block is not this box's /report-pickup/mcp",
      actorKind: "the block's actor kind is not report-pickup",
      thread: "the thread is not a pickup thread",
      id: "the thread names no pickup",
      sessionDir: "the session dir is not <CROW_HOME>/report-pickup-turns/<botId>/<pickupId>",
      symlink: "the session dir is a symlink or not its real path",
    }),
    sign: signReportPickupActor,
    blockBuilder: "reportPickupBlock",
  }),
});

/** The LOCKED_TURN_KINDS row for `kind`, or null. Own keys only: the prototype is not a kind. */
export function lockedTurnKindOf(kind) {
  if (typeof kind !== "string") return null;
  return Object.hasOwn(LOCKED_TURN_KINDS, kind) ? LOCKED_TURN_KINDS[kind] : null;
}

/** Throwing form of lockedTurnKindOf, for the helpers that cannot do anything with an unknown kind. */
function requireLockedTurnKind(kind, fnName) {
  const entry = lockedTurnKindOf(kind);
  if (!entry) throw new TypeError(fnName + ": unknown locked-turn kind");
  return entry;
}

/**
 * Is `value` exactly `kind`'s tool set — the same names, no more and no less, in any order? False for
 * an unknown kind, so a caller that never checked the kind refuses rather than widens.
 */
export function isLockedTurnTools(kind, value) {
  const entry = lockedTurnKindOf(kind);
  return entry ? isExactToolSet(value, entry.exactTools) : false;
}

/**
 * The ONE path a locked turn's world root may be: `<CROW_HOME>/<dirname>/<botId>/<id>`. `null` when
 * either id cannot be one path segment or no home was resolved — the caller refuses. The kind's
 * launcher builds its dir with this and bridge.mjs checks the sessionDir it is handed against it, so
 * the two cannot drift into two different paths.
 */
export function lockedTurnDir(kind, crowHome, botId, id) {
  const entry = requireLockedTurnKind(kind, "lockedTurnDir");
  if (typeof crowHome !== "string" || crowHome === "") return null;
  if (!isMailDraftDirSegment(botId) || !isMailDraftDirSegment(id)) return null;
  return join(crowHome, entry.dirname, botId, id);
}

/**
 * The ONE path a drafting turn's world root may be: `<CROW_HOME>/mail-draft-turns/<botId>/<draftId>`.
 * turn.js builds its dir with this and bridge.mjs checks the sessionDir it is handed against it.
 */
export function mailDraftTurnDir(crowHome, botId, draftId) {
  return lockedTurnDir("mail-draft", crowHome, botId, draftId);
}

/** `p` with the links of its deepest existing ancestor resolved (a path that does not exist yet stays a path). */
function realHomePath(p) {
  let cur = resolve(p);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * The ONE path a drafting turn's world root may be, with the home's links resolved:
 * `<realpath(CROW_HOME)>/mail-draft-turns/<botId>/<draftId>`.
 *
 * A Crow home linked onto another disk is a supported layout, and so is a link on an ancestor of it.
 * The turn's dirs are therefore created at the home's REAL path — every directory below it is checked
 * for being its own real path — so the expected path has to be built from that same real path. Built
 * from the unresolved home instead, the two disagree on a linked install and every drafting turn is
 * refused. turn.js and bridge.mjs both take the path from here, so they cannot drift again.
 *
 * @param {string|null|undefined} crowHome this instance's home (default: the resolved CROW_HOME)
 * @param {string} botId the bot the turn runs as
 * @param {string} draftId the draft the turn is for
 * @returns {string|null} null when the home or an id cannot be one path segment
 */
export function resolvedMailDraftTurnDir(crowHome, botId, draftId) {
  return resolvedLockedTurnDir("mail-draft", crowHome, botId, draftId);
}

/**
 * The same path for ANY locked-turn kind, with the home's links resolved:
 * `<realpath(CROW_HOME)>/<dirname>/<botId>/<id>`.
 *
 * A Crow home linked onto another disk is a supported layout, and so is a link on an ancestor of it.
 * The turn's dirs are therefore created at the home's REAL path — every directory below it is checked
 * for being its own real path — so the expected path has to be built from that same real path. Built
 * from the unresolved home instead, the two disagree on a linked install and every locked turn is
 * refused. The kind's launcher and bridge.mjs both take the path from here, so they cannot drift.
 *
 * @param {string} kind the LOCKED_TURN_KINDS key
 * @param {string|null|undefined} crowHome this instance's home (default: the resolved CROW_HOME)
 * @param {string} botId the bot the turn runs as
 * @param {string} id the kind's own id (a draft id, a pickup id)
 * @returns {string|null} null when the home or an id cannot be one path segment
 */
export function resolvedLockedTurnDir(kind, crowHome, botId, id) {
  const entry = requireLockedTurnKind(kind, "resolvedLockedTurnDir");
  const home = crowHome == null ? resolveCrowHome() : crowHome;
  if (typeof home !== "string" || home === "") return null;
  return lockedTurnDir(entry.kind, realHomePath(home), botId, id);
}

/**
 * The server block for one locked turn: this instance's gateway, the turn's own bearer, and the actor
 * headers the kind's mount verifies. The signature is made HERE, in this process — the same way the
 * board entry gets its own (crow-server-catalog.mjs) — so the caller must be a process that holds the
 * gateway's per-boot actor key (`initGatewayActorKey`). A process without it gets a refusal, never an
 * unsigned block: an unsigned block would only fail at the mount, after a spawn.
 *
 * The kind decides every value: its block name, its mount path, its bearer shape, its actor kind and
 * its signer. A `mdt_` token can therefore never board a `report-pickup` block, and vice versa.
 */
function lockedTurnBlock(kind, { botId, secondId, turnId, token, port } = {}) {
  const entry = requireLockedTurnKind(kind, "lockedTurnBlock");
  const fn = entry.blockBuilder;
  const id = (value, field) => {
    const text = value == null ? "" : String(value);
    if (!MAIL_DRAFT_ID_RE.test(text)) throw new TypeError(`${fn} needs a ${field}`);
    return text;
  };
  const bot = id(botId, "botId");
  const second = id(secondId, entry.idField);
  const turn = id(turnId, "turnId");
  const bearer = token == null ? "" : String(token);
  if (!entry.tokenRe.test(bearer)) throw new TypeError(`${fn} needs a turn token (${entry.tokenPrefix} and 32 bytes as hex)`);
  const sig = entry.sign({ botId: bot, [entry.idField]: second, turnId: turn });
  if (!sig) throw new Error(`${fn}: this process holds no actor key, so the ${entry.turnLabel}'s block cannot be signed`);
  // The same loopback-gateway convention as the board entry (crow-server-catalog.mjs).
  const gatewayPort = Number(port || process.env.CROW_GATEWAY_PORT || 3001);
  if (!Number.isInteger(gatewayPort) || gatewayPort <= 0 || gatewayPort > 65535) throw new TypeError(`${fn} needs a gateway port`);
  return {
    url: `http://127.0.0.1:${gatewayPort}${entry.urlPath}`,
    headers: {
      Authorization: "Bearer " + bearer,
      "X-Crow-Actor-Kind": entry.actorKind,
      "X-Crow-Actor-Id": bot,
      "X-Crow-Actor-Sig": sig,
    },
  };
}

/**
 * The `crow-mail-draft` block for one drafting turn (see lockedTurnBlock).
 * @param {{botId: string, draftId: string, turnId: string, token: string, port?: number|string}} opts
 * @returns {{url: string, headers: Record<string, string>}}
 */
export function mailDraftBlock({ botId, draftId, turnId, token, port } = {}) {
  return lockedTurnBlock("mail-draft", { botId, secondId: draftId, turnId, token, port });
}

/**
 * The `crow-report-pickup` block for one pickup turn: the same shape, keyed on the pickup, signed with
 * the `report-pickup` actor kind.
 * @param {{botId: string, pickupId: string, turnId: string, token: string, port?: number|string}} opts
 * @returns {{url: string, headers: Record<string, string>}}
 */
export function reportPickupBlock({ botId, pickupId, turnId, token, port } = {}) {
  return lockedTurnBlock("report-pickup", { botId, secondId: pickupId, turnId, token, port });
}

/**
 * The WHOLE config a locked turn of `kind` hands pi: that kind's own mount and nothing else ACTIVE.
 *
 * pi-lab's mcp-client loads the operator's global `~/.pi/agent/mcp.json` in BOTH delivery modes, so a
 * config that merely omits the operator's servers would still start every one of them as a child of
 * a turn that must have exactly one server. A normal bot config answers that by disabling every
 * unselected canonical name (buildBotMcp's closed-world pass); this one runs the same pass with an
 * empty selection, so the only enabled block is the turn's own.
 *
 * @param {string} kind the LOCKED_TURN_KINDS key
 * @param {{url: string, headers: Record<string, string>}} block the kind's block builder's result
 * @returns {{mcpServers: Record<string, object>}}
 */
export function lockedTurnMcpConfig(kind, block, { canonical, canonicalPath } = {}) {
  const entry = lockedTurnKindOf(kind);
  if (!entry) throw new TypeError("lockedTurnMcpConfig: unknown locked-turn kind");
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    throw new TypeError(entry.refusalLabel + "McpConfig needs the turn's server block");
  }
  const canon = canonical || canonicalOrEmpty(canonicalPath);
  const out = { mcpServers: {} };
  forEachUnselectedServer(canon, new Set([entry.server]), (name) => { out.mcpServers[name] = { disabled: true }; });
  // Set last, so the turn's own server is enabled even if the global file happens to name it.
  out.mcpServers[entry.server] = { ...block };
  return out;
}

/**
 * The WHOLE config a drafting turn hands pi: this box's `/mail-draft/mcp` and nothing else ACTIVE.
 * @param {{url: string, headers: Record<string, string>}} block mailDraftBlock's result
 * @returns {{mcpServers: Record<string, object>}}
 */
export function draftingTurnMcpConfig(block, opts = {}) {
  return lockedTurnMcpConfig("mail-draft", block, opts);
}

// The gateway mounts that serve the project tools with a gateway token's authority: routes/mcp.js
// treats a valid local MCP token as the owner, and a url block gets no actor env, so a bot handed
// one of these would act as the owner. Each mount (mountMcpServer) answers on <prefix>/mcp,
// <prefix>/sse and <prefix>/messages; the prefixes are /router, /projects, /research, /memory,
// /sharing, /storage, /blog-mcp, /box-files, /tools and /tools-<name> (servers/gateway/boot/mcp-mounts.js
// for the first group, boot/feature-mounts.js for /storage and /blog-mcp). These paths exist
// only on Crow gateways (any host, any scheme: loopback, LAN, a Serve HTTPS front); legitimate peer
// access goes through stdio crow-remote-proxy blocks. Board/secrets/phone/artifacts mounts carry
// signed actor headers instead, so they are deliberately absent here. /sharing-bot is the same kind of
// mount (a path-scoped token plus a signed `sharing` actor, boot/mcp-mounts.js), so it is absent too:
// a bot that selects the sharing door gets its catalog block, never the owner's /sharing. /memory and /storage too: a
// bot reaching them with the gateway token would run as an unknown caller (e.g. able to change the
// operator's writing rules, or read every project's files). /sharing reaches the operator's
// contacts the same way. /box-files reads the account the owner connected at Box, behind its own
// guard (servers/gateway/box-files/mcp.js boxFilesMountAuth: the owner's UNSCOPED local token, never
// a scoped door token, never a relayed socket) — that guard is the credential, so the mount is an
// owner mount all the same and boot installs it as a plain mountMcpServer line so this audit sees it.
// The gateway's root /mcp is matched only on a
// loopback host (isOwnerProjectUrl): `/mcp` is the ordinary path of third-party remote MCP servers.
// The gateway reached by a tailnet or LAN name at its root is a known limit until bot containment
// keeps the gateway token from bots.
const OWNER_MOUNT_PATH = /^\/(router|projects|research|memory|sharing|storage|blog-mcp|box-files|tools(-[a-z0-9-]+)?)\/(mcp|sse|messages)$/;

/** True if a url block reaches a Crow gateway's owner-capable mounts. */
export function isOwnerProjectUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl)); } catch { return false; } // new URL resolves dot segments
  let path;
  try { path = decodeURIComponent(u.pathname); } catch { return true; } // undecodable: refuse it
  path = path.toLowerCase().replace(/\/+$/, "");
  if (OWNER_MOUNT_PATH.test(path)) return true;
  // The gateway's root mount (/mcp, /sse, /messages) on THIS box: a loopback host can only be
  // the local gateway or something the operator runs here, never a third-party remote server.
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = host === "localhost" || host === "::1" || /^127\./.test(host) || host === "0.0.0.0";
  return loopback && /^\/(mcp|sse|messages)$/.test(path);
}

/** True if a server block touches crow.db (so the journal guard applies). */
function touchesCrowDb(block) {
  return !!(block && block.env && block.env.CROW_DB_PATH);
}

/**
 * The bot identity a writer call carries, in ONE shape. The two call styles differ —
 * `buildBotMcp` takes `opts.actor` ({botId, displayName, threadId}), `writeBotMcp` takes the flat
 * `opts.botId`/`displayName`/`threadId` — so a caller that passes either (or `buildBotMcp` with
 * only `opts.botId`) still gets the actor. A flat id wins when both are given. null when the call
 * names no bot (a caller that predates the actor plumbing stays byte-identical).
 */
function actorOf(opts = {}) {
  const nested = opts.actor && typeof opts.actor === "object" ? opts.actor : null;
  const botId = opts.botId || (nested && nested.botId) || null;
  if (!botId) return null;
  const pick = (flat, fromNested) => (flat !== undefined ? flat : (fromNested === undefined ? undefined : fromNested));
  return {
    botId: String(botId),
    displayName: pick(opts.displayName, nested ? nested.displayName : undefined),
    threadId: pick(opts.threadId, nested ? nested.threadId : undefined),
  };
}

/** Reported instead of a remote-proxy block while the bot holds a live project share. */
const REMOTE_SHARE_OFF_WARNING = "remote tools are off while this bot holds a project share";

/** Keys that name WHO the caller is: an actor env or the engine-reserved bot-session marker. */
const ACTOR_ENV_NAME = /^CROW_ACTOR_/;
const ENGINE_ACTOR_KEYS = new Set(["CROW_BOT_SESSION"]);

/** True for a name a block must not set: it would let a file choose the caller's identity. */
function isActorEnvName(key) {
  return ACTOR_ENV_NAME.test(String(key)) || ENGINE_ACTOR_KEYS.has(String(key));
}

/**
 * Strip every actor-identity name from every block's env (replacing, never mutating, a block).
 * A block's env is laid OVER the env the child inherits from pi (pi-lab's mcp-client), so a value
 * left in a block would win over the one the engine wrote into pi's own env: a canonical file
 * generated for the owner (CROW_ACTOR_KIND=owner), a hand-edited block naming another bot, or a
 * CROW_BOT_SESSION marker would otherwise let a file choose whose scope a bot runs with.
 */
function stripActorEnv(mcpServers) {
  for (const [name, block] of Object.entries(mcpServers || {})) {
    if (!block || typeof block !== "object" || !block.env || typeof block.env !== "object") continue;
    const env = Object.fromEntries(Object.entries(block.env).filter(([k]) => !isActorEnvName(k)));
    if (Object.keys(env).length === Object.keys(block.env).length) continue;
    mcpServers[name] = { ...block, env };
  }
}

// ---- F1 §3.6 (T14): the bot sync door's env, on a policy server's stdio block ----
//
// A contained bot's stdio `crow-memory` child has no `secrets/`, so it cannot seal an
// outbox row (`servers/shared/sync-emit.js`: no seal, no row). The engine therefore hands it the
// door: the URL of THIS instance's own `/sync-bot/enqueue`, this boot's `secrets/sync-bot-token`, and
// the signed `sync` actor over (bot, thread, gateway). The child POSTs `{table, op, key}`; the
// gateway re-reads the live row and emits that. (`ramble` is NOT a policy server: no Ramble table is
// served by the door, so a Ramble block carries none of these names and its writes stay local.)
//
// The precedent is the existing door blocks (`sharingBotBlock`, `reportsBlock`, the core doors): the
// token is read HERE, outside the sandbox, from `<CROW_HOME>/secrets` — the 0700 dir the pi sandbox
// masks — and it travels only inside the per-turn config the engine builds and hands to pi, exactly
// as those blocks carry their own door tokens. Nothing is ever written into the bot's world root.
// `sharingBotBlock`'s rule is the other half: a block is emitted only when it can be COMPLETE (the
// token file exists, the caller named a bot, this process holds the per-boot actor key or a
// presigned tuple). An incomplete one would only be refused at the door after a spawn.

/** The door's env for one bot turn, or null when a complete block cannot be minted. */
function syncDoorEnvFor(crowHome, { botId, threadId, gatewayType, port } = {}) {
  if (botId == null || String(botId).trim() === "") return null;
  let token;
  try {
    token = readFileSync(join(crowHome, "secrets", "sync-bot-token"), "utf8").trim();
  } catch {
    return null;
  }
  if (!token) return null;
  const sig = signSyncActor({ botId: String(botId), threadId, gatewayType });
  // No key in this process (a GUI/CLI build for a validation): an unsigned actor would be refused at
  // the door, so it is not emitted at all.
  if (!sig) return null;
  const gatewayPort = port || process.env.CROW_GATEWAY_PORT || 3001;
  const actor = { kind: "sync", id: String(botId), sig };
  if (threadId) actor.thread = String(threadId);
  if (gatewayType) actor.gateway = String(gatewayType);
  return {
    [SYNC_DOOR_ENV.URL]: `http://127.0.0.1:${gatewayPort}${SYNC_DOOR_PATH}`,
    [SYNC_DOOR_ENV.TOKEN]: token,
    [SYNC_DOOR_ENV.ACTOR]: JSON.stringify(actor),
  };
}

/**
 * Put the door's three names on a bot turn's POLICY server only (`SYNC_DOOR_SERVERS`: crow-memory —
 * the door serves no Ramble table, so a Ramble block gets none of them), and strip them from EVERY
 * other block — whatever its source (a canonical copy, an add-on
 * entry) — and from every owner spawn (`botId` absent). A `{url, headers}` door block spawns no child
 * of ours and is left alone; a disabled block is not in the config at all.
 *
 * Gate (e): none of this happens while `CROW_BOT_CORE_DOORS` is off. The gateway mounts
 * `/sync-bot/enqueue` under that flag and rotates `secrets/sync-bot-token` under it too, so a minted
 * block with the flag off would carry a stale token and a path the gateway does not serve. The
 * names are still STRIPPED either way.
 *
 * Exported so a test can judge it without spawning, and so a caller that assembles its own config can
 * apply the same rule.
 * @param {Record<string, object>} mcpServers mutated in place (each changed block is replaced)
 * @returns {Record<string, object>} the same map
 */
export function applySyncDoorEnv(mcpServers, { crowHome, botId, threadId, gatewayType, port, env } = {}) {
  if (!mcpServers || typeof mcpServers !== "object") return mcpServers;
  const doorEnv = typeof crowHome === "string" && crowHome !== "" && coreDoorsFlagOn(env || process.env)
    ? syncDoorEnvFor(crowHome, { botId, threadId, gatewayType, port })
    : null;
  for (const [name, block] of Object.entries(mcpServers)) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const env = block.env && typeof block.env === "object" ? block.env : undefined;
    const stripped = env ? withoutSyncDoorEnv(env) : env;
    const eligible = doorEnv && SYNC_DOOR_SERVERS.includes(name)
      && typeof block.command === "string" && !block.url && block.disabled !== true;
    if (eligible) {
      mcpServers[name] = { ...block, env: { ...stripped, ...doorEnv } };
      continue;
    }
    if (stripped !== env) mcpServers[name] = { ...block, env: stripped };
  }
  return mcpServers;
}

// ---- the operator's relay allowlist (CROW_NOSTR_RELAYS) on a sharing block ----
//
// A bot's pi does not inherit the operator's environment: servers/shared/bot-env.js is an
// explicit allowlist and does not carry this name. A sharing server a bot starts as its own
// stdio child would therefore dial DEFAULT_RELAYS while the gateway dials the operator's list.
// The writer copies the value from ITS OWN env (this process: the bridge, the gateway, a CLI)
// onto the bot blocks that run the sharing server, and it does so LAST — after every other env
// source — so neither a def's spawn_env nor any other block value can replace it. Unset (or
// blank): nothing is added, and every block stays exactly as it is today. A `{url, headers}`
// door block spawns no child of ours and is left alone.

/** The env name the parser reads (servers/shared/nostr-relay-allowlist.js). */
export const NOSTR_RELAYS_ENV = "CROW_NOSTR_RELAYS";

/** The bot blocks that run the sharing server (the combined core entry included). */
export const NOSTR_RELAY_SERVERS = Object.freeze(["crow-sharing", "crow-core"]);

/**
 * Put this instance's relay allowlist on every bot block that runs the sharing server.
 * Returns the same map; a block with nothing to do keeps its identity.
 * @param {Record<string, object>} mcpServers
 * @param {{env?: Record<string, string | undefined>}} [opts]
 */
export function applyNostrRelayEnv(mcpServers, { env = process.env } = {}) {
  if (!mcpServers || typeof mcpServers !== "object") return mcpServers;
  const raw = env ? env[NOSTR_RELAYS_ENV] : undefined;
  if (typeof raw !== "string" || raw.trim() === "") return mcpServers;
  for (const name of NOSTR_RELAY_SERVERS) {
    const block = mcpServers[name];
    if (!block || typeof block !== "object" || Array.isArray(block) || block.disabled === true) continue;
    if (typeof block.command !== "string") continue; // a door block spawns no child
    const base = block.env && typeof block.env === "object" ? block.env : {};
    mcpServers[name] = { ...block, env: { ...base, [NOSTR_RELAYS_ENV]: raw } };
  }
  return mcpServers;
}

// ---- A5: extension addon servers -> minted per-bot pi blocks ---------------
/**
 * This instance's peer-relay token, read here (outside the pi sandbox): its
 * file is in <crowHome>/secrets, which the sandbox hides from pi and every
 * child it spawns, the remote proxy included. Empty when not minted yet.
 */
function readRelayToken(crowHome) {
  try { return readFileSync(join(crowHome, "secrets", "peer-relay-token"), "utf8").trim(); } catch { return ""; }
}

// A bot may select an MCP server that lives in <crowHome>/mcp-addons.json but
// is ABSENT from the canonical ~/.pi/agent/mcp.json (e.g. texas-gov-data,
// bots-sql-mcp, tasks on MPA). pi-lab's additive merge (CONFIRMED against the
// installed v0.74.2 and re-verified on v0.82.0 (2026-07-25 probe run): extensions/mcp-client.ts reverses the path list so homedir
// is Object.assign'd LAST and wins on key collision; the per-bot sessionDir
// /.mcp.json is a cwd-self entry and is the SOLE source for absent-from-homedir
// servers) means we can safely ADD such servers in the per-bot file — never
// mutating the canonical homedir config. We mint a pi-compatible block from the
// addon block, defaulting cwd exactly as the gateway proxy and pi-lab require.
//
// kept local (no ext_registry import) so the lower-level writer has no cycle.
const _HOME_FOR_CROW = HOME;
function resolveCrowHome() {
  return process.env.CROW_HOME || _HOME_FOR_CROW + "/.crow";
}
function readAddons(crowHome) {
  try {
    return JSON.parse(readFileSync(join(crowHome, "mcp-addons.json"), "utf8")) || {};
  } catch {
    return {};
  }
}
/**
 * Default an addon block's cwd the SAME way the gateway proxy does
 * (proxy.js:197) and pi-lab requires (mcp-client spawns `cwd: cfg.cwd` with NO
 * default — a cwd-less addon would run `node server/index.js` from the bot's
 * sessionDir and MODULE_NOT_FOUND). Returns a shallow copy with cwd filled.
 */
function addonSpawnBlock(serverId, block, crowHome) {
  // The launcher is resolved and verified (servers/shared/resolve-command.js);
  // one that fails is OMITTED — never passed on for a PATH lookup.
  const cwd = block.cwd || join(crowHome, "bundles", serverId);
  const rc = resolveAddonCommand(block.command, { sha256: block.command_sha256, cwd });
  const argProblem = rc.missing ? null : checkLauncherArgs(rc.command, block.args);
  if (rc.missing || argProblem) {
    console.warn(`[pi-bots] add-on '${serverId}' omitted: ${rc.reason || argProblem}`);
    return null;
  }
  // `keychainEnv` lists NAMES whose values live in the keychain, and is not part of a spawn
  // block: no bot's .mcp.json may carry it, and no value is produced HERE. The block this
  // function mints is key-less by construction; the values are owed back as `needsKeys` and
  // only writeBotMcp's fd-only `addonKeys: "hydrate"` turn unseals them (see below).
  const { command_sha256: _pin, keychainEnv: _keychainEnv, env: entryEnv, ...rest } = block;
  // The entry's env is handed to the child as-is EXCEPT loader/injection names
  // (NODE_OPTIONS, LD_PRELOAD, …): those run code before the server itself does — and except
  // a sealed name's plain value, which is stale by definition (the keychain value wins).
  // A block with no env stays without one. `env` is taken OUT of `rest` above, so an emptied
  // env cannot survive by not being overridden.
  const kept = withoutKeychainValues(block, entryEnv);
  // A block whose env held ONLY sealed names has nothing left to pass: it must not gain an
  // empty `env` object the entry never had.
  const emptied = kept && typeof kept === "object" && kept !== entryEnv && Object.keys(kept).length === 0;
  const env = kept && typeof kept === "object" && !emptied ? { env: withoutLoaderEnv(kept) } : {};
  // The pin rides along so pi-lab re-verifies it at spawn time.
  return { ...rest, ...env, ...(rc.resolved ? { command: rc.command } : {}), ...(rc.sha256 ? { command_sha256: rc.sha256 } : {}),
    cwd };
}

/**
 * Mint pi-compatible blocks for the bot's selected servers that are ABSENT from
 * canonical but present in <crowHome>/mcp-addons.json. Returns
 * `{ servers, needsKeys, needsSharedStorage, sharedStorageUnreviewed }`: a `{name: block}`
 * map (cwd defaulted; the journal guard is applied later by buildBotMcp on the clone) plus,
 * per sealed add-on, the env NAMES it owes the keychain (values are never read here). Servers
 * absent from BOTH canonical and addons are left out so buildBotMcp surfaces them as a
 * warning. `sharedStorageUnreviewed` names the bundles that asked for shared storage in their
 * manifest and are NOT on the reviewed allow-list (see WARN_SHARED_STORAGE_NOT_REVIEWED).
 *
 * @param {object} opts.canonical  pre-read canonical (avoids a second read)
 */
export function extraServersFromExtensions(def, crowHome = resolveCrowHome(), opts = {}) {
  const want = serversForBot(def);
  const canonical = opts.canonical || readCanonicalMcp(opts.canonicalPath);
  const addons = readAddons(crowHome);
  const servers = {};
  const needsKeys = {};
  const needsSharedStorage = [];
  // Declared `needs: ["shared-storage"]` and refused: not a reviewed storage consumer.
  const sharedStorageUnreviewed = [];
  for (const name of want) {
    // The catalog (crow-server-catalog.mjs) already covers every Crow server on
    // this instance and is consulted first by buildBotMcp, so this path only
    // ever fills a NON-Crow name absent from canonical. Kept as a seam for
    // callers that pass their own canonical without a catalog.
    if (canonical.mcpServers[name]) continue;
    const addon = addons[name];
    if (!addon) continue; // absent from both -> buildBotMcp warns
    // A satellite-hosted bundle's tools arrive through crow's satellite entry, never through a pi
    // MCP block on this host (spec §9.1). Part 2 of SAT-7 adds the bot mount.
    if (addon.transport === "satellite") continue;
    const blk = addonSpawnBlock(name, addon, crowHome);
    if (!blk) continue;
    servers[name] = blk;
    const needs = addonKeychainNeeds(name, addon, { addons });
    if (needs.length > 0) needsKeys[name] = needs;
    // The declaration ASKS; the grant needs the reviewed id too (isStorageEnvConsumer).
    if (manifestNeeds(crowHome, name).includes(SHARED_STORAGE_NEED)) {
      if (isStorageEnvConsumer(name)) needsSharedStorage.push(name);
      else sharedStorageUnreviewed.push(name);
    }
  }
  return { servers, needsKeys, needsSharedStorage, sharedStorageUnreviewed };
}

/**
 * The closed-world pass both configs below make: every name in the canonical (global) file that this
 * one does not select is offered to `fn`. pi-lab's mcp-client loads `~/.pi/agent/mcp.json` itself, in
 * BOTH delivery modes, so a per-turn file that simply omits a server does not stop it from starting.
 * Sorted, so a written config is diffable.
 */
function forEachUnselectedServer(canonical, selected, fn) {
  for (const name of Object.keys((canonical && canonical.mcpServers) || {}).sort()) {
    if (selected.has(name)) continue;
    fn(name);
  }
}

/**
 * The canonical file's names, or none when there is no file at all.
 *
 * Only `ENOENT` may mean "no global servers": a fresh install has no `~/.pi/agent/mcp.json`, and that
 * is a normal state. Any other read or parse failure (EACCES, a directory in its place, invalid JSON,
 * a wrong shape) means this process does not know which servers pi would inherit from that file, so a
 * config that only disables the names it could read would let the rest start as children of a turn
 * that must have exactly one server. It throws instead, and the drafting turn is refused before a
 * spawn.
 */
function canonicalOrEmpty(canonicalPath) {
  try {
    return readCanonicalMcp(canonicalPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { mcpServers: {} };
    throw err;
  }
}

/**
 * Build the per-bot `.mcp.json` object. CLOSED-WORLD — see the file header.
 *
 * Resolution order for a selected name:
 *   1. catalog   — instance-derived, always correct. Wins.
 *   2. canonical — for names the catalog does not know (third-party servers,
 *                  crow-browser). Rebound onto this instance as a belt.
 *   3. extraServers — the mcp-addons seam retained for callers without a catalog.
 * Then every OTHER canonical name is emitted as {"disabled": true}, because
 * canonical is exactly what pi would otherwise inherit.
 *
 * @returns {{ json, servers, warnings, journalGuarded, minted, rebound, disabled }}
 *   `servers` lists ACTIVE names only; disabled names are in `disabled`.
 */
export function buildBotMcp(def, canonical, opts = {}) {
  // opts.ensureServers (Track 3 acceptance F2): names unioned into the
  // selection BEFORE catalog resolution, so a card-bound session gets the
  // board entry (it must be able to call board_report_result — that call is
  // what ends the run) even when the def never selected board/*. An ensured
  // name absent from the catalog rides the same unconfigured/soft-warning
  // path as a selected-but-absent server.
  const ensure = (opts.ensureServers || []).filter((n) => typeof n === "string" && n);
  const catalog = opts.catalog || {};
  // An IMPLIED name (impliedServers) joins only when the catalog has it: unlike an explicit or
  // ensured name it never warns (an instance without the secrets token just doesn't offer it).
  // Only for an interactive (Perch) spawn, the same gate as bridge.mjs buildToolsCsv: a channel
  // or job bot could never use crow_request_secret, so it gets no entry at all.
  const implied = opts.interactive === true ? impliedServers(def).filter((n) => catalog[n]) : [];
  const want = [...new Set([...serversForBot(def), ...ensure, ...implied])];
  const unconfigured = opts.unconfigured || {};
  const binding = opts.binding;
  const crowHome = opts.crowHome;
  const extra = opts.extraServers || {};
  const out = { mcpServers: {} };
  const warnings = [];
  const journalGuarded = [];
  const minted = [];
  const rebound = [];
  const disabled = [];
  const active = [];

  const disable = (name, reason) => {
    out.mcpServers[name] = { disabled: true };
    disabled.push(name);
    if (reason) warnings.push(`server '${name}' ${reason}`);
  };

  // `minted` keeps its A5 meaning: resolved from somewhere canonical does NOT
  // have it. A core server present in BOTH the catalog and canonical is not
  // minted — logging it as "minted from extensions" would be false on the
  // commonest path (bot-world.mjs and the regen message both print this).
  const noteMinted = (name) => { if (!canonical.mcpServers[name]) minted.push(name); };
  // `journalGuarded` exists to make the WAL-unlink guard OBSERVABLE, so it
  // reports every active crow.db server carrying the guard — uniformly, on
  // whichever path resolved it. Reporting only the blocks this function
  // happened to flip would hide the catalog path, which is now the common one.
  const noteGuard = (name, block) => { if (touchesCrowDb(block)) journalGuarded.push(name); };

  for (const name of want) {
    // A Crow server a bot may never hold as a STDIO block (BOT_EXCLUDED_SERVERS in
    // crow-server-catalog.mjs): the catalog does not emit the stdio shape, and the operator's own
    // canonical mcp.json must not hand it to a bot either. ONE exception — the bot sharing door: the
    // catalog emits `crow-sharing` as an http `{url, headers}` block at this instance's
    // /sharing-bot/mcp, and that block IS what a def selecting `crow-sharing/*` should get. A stdio
    // block under the same name (from canonical, or from a catalog a caller built itself) is still
    // refused; isSharingDoorBlock is the only discriminator.
    const catalogBlock = catalog[name];
    if (isBotExcludedServer(name) && !isSharingDoorBlock(catalogBlock)) {
      disable(name, unconfigured[name] || "is not available to bots");
      continue;
    }
    if (catalogBlock) {
      out.mcpServers[name] = catalogBlock;
      active.push(name);
      noteMinted(name);
      noteGuard(name, catalogBlock);
      continue;
    }
    if (unconfigured[name]) {
      disable(name, unconfigured[name]);
      continue;
    }
    const source = canonical.mcpServers[name] || extra[name];
    if (!source) {
      warnings.push(
        "server '" + name + "' is selected but absent from the instance catalog, " +
        "canonical mcp.json AND mcp-addons.json — pi will NOT have it"
      );
      continue;
    }
    // No binding means a caller that predates instance binding (tests, CLI):
    // fall back to the old verbatim copy + journal guard rather than crash.
    if (!binding) {
      const clone = JSON.parse(JSON.stringify(source));
      if (touchesCrowDb(clone)) {
        clone.env = clone.env || {};
        if (clone.env.CROW_JOURNAL_MODE !== "DELETE") {
          clone.env.CROW_JOURNAL_MODE = "DELETE";
          journalGuarded.push(name);
        }
      }
      out.mcpServers[name] = clone;
      active.push(name);
      noteMinted(name);
      continue;
    }
    const r = rebindBlock(name, source, binding, crowHome);
    if (r.disabled) {
      disable(name, r.reason);
      continue;
    }
    if (r.rebound.length) rebound.push({ name, keys: r.rebound });
    noteGuard(name, r.block);
    out.mcpServers[name] = r.block;
    active.push(name);
    noteMinted(name);
  }

  // Closed-world. Sorted so the written file is diffable.
  forEachUnselectedServer(canonical, new Set(want), (name) => disable(name, null));

  // A bot must never reach the project tools through a gateway mount (a gateway token is the owner).
  for (const name of [...active]) {
    const block = out.mcpServers[name];
    if (block && block.url && isOwnerProjectUrl(block.url)) {
      disable(name, "was disabled: a bot must not reach the operator's research tools with a gateway token (owner authority)");
      active.splice(active.indexOf(name), 1);
      for (const list of [journalGuarded, minted]) {
        const i = list.indexOf(name);
        if (i >= 0) list.splice(i, 1);
      }
    }
  }

  // A canonical file generated for the owner (scripts/generate-mcp-config.js) marks its project
  // server CROW_ACTOR_KIND=owner; a bot must never inherit that — nor any other actor name a block
  // carries (another bot's id, the engine's bot-session marker). Stripped BEFORE applyActorEnv
  // below, which then writes this turn's actor onto every stdio block.
  stripActorEnv(out.mcpServers);
  // THE BOX DOOR'S CREDENTIAL LIVES ON ITS OWN BLOCK (Box for bots, phase 3): the catalog's `box-files`
  // block carries this instance's door bearer and the signed `box-files` actor headers, and no other
  // block may carry them (nor point at the door's path under another name). Stripped here, BEFORE the
  // actor env, so a hand-written canonical block can never borrow the door's credential.
  for (const name of stripBoxDoorCredentials(out.mcpServers)) {
    if (!out.mcpServers[name] || out.mcpServers[name].disabled !== true) continue;
    const i = active.indexOf(name);
    if (i >= 0) active.splice(i, 1);
    for (const list of [journalGuarded, minted]) {
      const j = list.indexOf(name);
      if (j >= 0) list.splice(j, 1);
    }
    if (!disabled.includes(name)) disabled.push(name);
  }

  const actor = actorOf(opts);
  if (actor) applyActorEnv(out.mcpServers, actorEnvFor(actor));

  return { json: out, servers: active, warnings, journalGuarded, minted, rebound, disabled };
}

export const BOX_DOOR_PATH_PREFIX = "/box-files-bot/";
/** The ONE block name that may carry the Box door's credential (crow-server-catalog.mjs's name). */
export const BOX_DOOR_SERVER = "box-files";

/**
 * Keep the Box door's credential on the Box door's block, and nowhere else.
 *
 * The catalog emits ONE block for the bot's Box door (`box-files`: an http `{url, headers}` block at
 * `/box-files-bot/mcp`, under the door's own path-scoped token and a signed `box-files` actor). A
 * different block that carries those same headers — a canonical `~/.pi/agent/mcp.json` entry, an
 * add-on's block — would hand the door's bearer to whatever host it names, so every other block loses
 * exactly the values the door's block carries (its bearer, its `box-files` actor signature); and a
 * second block pointing at the door's path is dropped for the same reason. Another door's own headers
 * (`memory`, `board`, …) are untouched: only the values on THIS door's block are searched for.
 * Mutates the map in place; returns the names it cleaned, so the caller can move a dropped block out
 * of its active list.
 */
export function stripBoxDoorCredentials(mcpServers) {
  const cleaned = [];
  if (!mcpServers || typeof mcpServers !== "object") return cleaned;
  const isDoorBlock = (block) => !!block && typeof block.url === "string" && block.url.includes(BOX_DOOR_PATH_PREFIX);
  const doorBlock = isDoorBlock(mcpServers[BOX_DOOR_SERVER]) ? mcpServers[BOX_DOOR_SERVER] : null;
  // The exact values the door's block carries (never a header NAME: every door has its own bearer).
  const secrets = new Set();
  if (doorBlock && doorBlock.headers && typeof doorBlock.headers === "object") {
    for (const value of Object.values(doorBlock.headers)) {
      if (typeof value !== "string" || value === "") continue;
      secrets.add(value);
      if (value.startsWith("Bearer ")) secrets.add(value.slice("Bearer ".length));
    }
  }
  for (const [name, block] of Object.entries(mcpServers)) {
    if (!block || typeof block !== "object" || block.disabled === true) continue;
    if (name === BOX_DOOR_SERVER) continue;
    if (isDoorBlock(block)) {
      // A second block aimed at the door is not a bot's Box block: drop it entirely.
      mcpServers[name] = { disabled: true };
      cleaned.push(name);
      continue;
    }
    if (!block.headers || typeof block.headers !== "object" || secrets.size === 0) continue;
    let touched = false;
    for (const [header, value] of Object.entries(block.headers)) {
      if (typeof value === "string" && secrets.has(value)) { delete block.headers[header]; touched = true; }
    }
    if (touched) cleaned.push(name);
  }
  return cleaned;
}

/**
 * S6-CROW: remove a file-mode `.mcp.json` left behind, once it is older than
 * a grace age. The grace exists because delivery mode is chosen per process:
 * a file-mode process may have JUST written this file for a pi that has not
 * read it yet (warmModel can take tens of seconds), and an fd-mode turn or a
 * Bot Builder save for the same bot must not pull it out from under that pi.
 * Signatures are per gateway boot, so a stale file outlives its value at the
 * next restart anyway. Returns true when a file was removed.
 */
export const STALE_MCP_GRACE_MS = 10 * 60 * 1000;
export function removeStaleBotMcp(path, graceMs = STALE_MCP_GRACE_MS) {
  try {
    const st = statSync(path);
    if (Date.now() - st.mtimeMs < graceMs) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
}

/**
 * The two sentences a sealed add-on's block is reported with when it cannot be hydrated.
 * Both carry the add-on ID and nothing else — never a value, never a fragment of one.
 */
export const WARN_ADDON_KEYS_FILE_MODE = (id) =>
  `add-on ${id}: its keys are in the keychain and file-mode MCP delivery cannot carry them; the add-on is left out`;
export const WARN_ADDON_KEYS_UNREADABLE = (id) =>
  `add-on ${id}: its saved keys could not be read; left out of this turn`;

// ---- shared storage: the same rule as a sealed add-on ----------------------
//
// A block that declares `needs: ["shared-storage"]` runs as a child that CANNOT read this
// instance's identity file, and it must not hold this instance's storage credential either. So
// for a GRANTED block the bridge reads the instance's BOT storage key — a separate, scoped key
// provisioned by the operator at <CROW_HOME>/secrets/bot-storage.json
// (scripts/ops/minio-bot-storage.sh) — and pipes exactly the opened values: endpoint, region,
// prefix, access key, secret key. Never the shared `storage.shared.*` settings (the
// instance-wide credential), never the seed, never the "crow-secret-box-v1" sub-key. The child
// sees CROW_STORAGE_FROM_HOST=1 and skips identity.js entirely (servers/storage/s3-client.js
// adoptHostStorage).
//
// NO BOT BLOCK OPENS `storage.shared.*` ANY MORE, in any mode: the key file is outside crow.db
// because crow.db is bot-writable and a sealed value there is not bound to its setting name.
// With no key file the block is storage-OFF with one warning
// (WARN_SHARED_STORAGE_NO_BOT_KEY), and an unreadable/unsafe file is storage-OFF with a
// DIFFERENT warning naming the reason (WARN_SHARED_STORAGE_BOT_KEY_UNREADABLE) — a fault the
// operator has to see, never a silent fallback.
//
// THE GRANT HAS TWO HALVES. The core crow-storage server is granted by its registry entry
// (code in this repo). A BUNDLE is granted only when BOTH hold: its installed manifest declares
// `needs: ["shared-storage"]` AND its id is on the reviewed, code-held allow-list
// (isStorageEnvConsumer — STORAGE_ENV_CONSUMERS in servers/gateway/addon-env.js, today studio,
// sunvox-studio, data-dashboard, artifacts). A declaration alone grants NOTHING: the installed
// manifest is operator-writable and a store add-on is not reviewed code, so honouring it by
// itself would hand a bot storage key to any add-on that asked. A bundle
// that declares the need and is not on the list is storage-OFF (marker 0, no credentials) with
// ONE warning naming it (WARN_SHARED_STORAGE_NOT_REVIEWED) — silence would read as a working
// storage block to its author.
//
// `addonKeys: "hydrate"` is the switch for both kinds of value (a sealed add-on's keys and the
// bot storage key): both travel on the fd the bridge pipes to pi, and both
// are refused for a file write. A FILE-MODE turn cannot carry them, so the block gets the
// marker with no settings and one warning: the child then runs with no shared storage at all,
// never with a silent fallback to whatever env it inherited (for a sandboxed bot that is
// localhost:9000, where nothing listens — which is exactly the quiet breakage this replaces).
//
// The marker is on EVERY active stdio block: `1` on the ones whose declaration was hydrated, and
// `0` on every other one (see the marker-0 pass below). A block that does not declare
// shared-storage never receives the key, so a child that imports servers/storage/s3-client.js
// anyway — a bundle from before its `needs` bump, one that has no declaration at all — is OFF
// with no identity read, instead of quietly taking the OWNER path inside a bot.
//
// THE INSTANCE'S ENVIRONMENT IS NOT A FALLBACK FOR A BOT: on a MinIO install the S3_* and
// MINIO_* names are the operator's root credential, so a bot turn with no bot storage key is
// simply OFF (one warning). And every block's storage credential names are
// stripped before this section runs — see withoutStorageCredentials /
// WARN_STORAGE_CREDENTIALS_STRIPPED.

/** The one warning a file-delivery turn shows for a storage-using block. Fixed sentence. */
export const WARN_SHARED_STORAGE_FILE_MODE = (id) =>
  `${id}: shared storage needs fd delivery — this turn's MCP config is a file, so ${id} has no shared storage`;
/**
 * The same, when this instance has no bot storage key at all (the normal state of an instance
 * whose operator has not run scripts/ops/minio-bot-storage.sh). Fixed sentence.
 */
export const WARN_SHARED_STORAGE_NO_BOT_KEY = (id) =>
  `${id}: this instance has no bot storage key, so ${id} has no shared storage`;
/**
 * The same, when the key FILE exists and cannot be used (group/world readable, a symlink, too
 * large, not JSON, a missing field). A different sentence from "no key", because it is a fault
 * the operator has to see. Carries the reason sentence, never a value.
 */
export const WARN_SHARED_STORAGE_BOT_KEY_UNREADABLE = (id, reason) =>
  `${id}: the bot storage key file could not be read (${reason}), so ${id} has no shared storage`;
/**
 * The one warning a bundle gets when its manifest ASKS for shared storage and its id is not on
 * the reviewed allow-list. Fixed sentence, no value: the declaration is not a grant.
 */
export const WARN_SHARED_STORAGE_NOT_REVIEWED = (id) =>
  `${id}: its manifest declares shared storage, but ${id} is not a reviewed storage consumer, so ${id} has no shared storage`;

/**
 * Every env name that carries a storage credential. A bot block never keeps one from this
 * instance's environment, whatever its source: the core registry's ``mcpEnv`` template (which
 * resolves MINIO_* and S3_* out of the repo .env), a bundle's ``mcp-addons.json`` env, or a
 * canonical copy of a third-party server. On a MinIO install those values ARE the instance's
 * root credential, and a bot's only storage credential is the scoped bot storage key
 * the engine pipes for THIS turn (CROW_STORAGE_FROM_HOST=1).
 *
 * All MINIO_* names are credentials by class; the S3_* side is the six names the hydration
 * itself uses (STORAGE_SETTING_ENV_NAMES in servers/storage/s3-client.js), so the two can
 * never drift.
 */
export const STORAGE_CREDENTIAL_ENV_NAMES = Object.freeze([...STORAGE_SETTING_ENV_NAMES]);

/** True for an env name a bot block may never keep from the environment it inherited. */
export function isStorageCredentialEnv(name) {
  const n = String(name || "");
  return n.startsWith("MINIO_") || STORAGE_CREDENTIAL_ENV_NAMES.includes(n);
}

/**
 * `env` with every storage credential name removed, in BOTH delivery modes and for EVERY
 * bot block (not just the storage-using ones: an add-on whose entry lists MINIO_ROOT_* must
 * not board them either). Returns the SAME object when there was nothing to remove, so a
 * block that never carried one keeps today's identity.
 */
export function withoutStorageCredentials(env) {
  if (!env || typeof env !== "object") return env;
  const names = Object.keys(env).filter(isStorageCredentialEnv);
  if (names.length === 0) return env;
  const out = { ...env };
  for (const name of names) delete out[name];
  return out;
}

/** The one warning shown when a block arrived carrying storage credentials. No values. */
export const WARN_STORAGE_CREDENTIALS_STRIPPED = (id) =>
  `${id}: its MCP env carried storage credentials from this instance's environment; a bot only ever gets the scoped bot storage key the engine pipes, so they were left out`;

/**
 * The per-bot spawn-log note (the boot line): one sentence, in the same place the
 * `[containment]` line goes, so an operator sees a degraded feature instead of a silent
 * localhost fallback. Exactly the states a bot turn can be in.
 */
export const SHARED_STORAGE_NOTE_OVER_FD = "shared storage: over fd";
export const SHARED_STORAGE_NOTE_OFF_FILE = "shared storage: off (file delivery)";
export const SHARED_STORAGE_NOTE_OFF_NO_BOT_KEY = "shared storage: off (no bot storage key on this instance)";
/** The key file exists but cannot be used; the reason sentence is appended (never a value). */
export const SHARED_STORAGE_NOTE_OFF_KEY_UNREADABLE = (reason) =>
  `shared storage: off (the bot storage key file could not be read: ${reason})`;
/** A validate-only turn built no config for a spawn: nothing was piped, nothing was decided. */
export const SHARED_STORAGE_NOTE_DEFERRED = "shared storage: not piped in this turn";

// ---- the shared-settings table: one frozen table, no production override -----
/**
 * The table add-on shares are hydrated from (ADDON_SECRET_SHARES). It is NOT a writeBotMcp
 * option: the share switch is a code change in servers/shared/addon-secrets.js, so a caller
 * (a bridge, a panel, a CLI) must not be able to point a bot at a different add-on's keys.
 * Tests that need a different table set it here and set it back.
 */
let addonSecretSharesTable = ADDON_SECRET_SHARES;

/** TEST ONLY: replace the share table for the rest of this process; returns the previous one. */
export function _setAddonSecretSharesForTest(table) {
  const prev = addonSecretSharesTable;
  addonSecretSharesTable = table && typeof table === "object" ? table : ADDON_SECRET_SHARES;
  return prev;
}

/**
 * Is `crowHome` the instance THIS process resolves its DB and keychain key from?
 *
 * writeBotMcp reads the add-on entries from `crowHome` (opts.crowHome, or CROW_HOME, or
 * ~/.crow), but botsDbPath() and anchoredPath() resolve from the process env. When the two
 * name different instances, hydrating would read THIS process's keychain rows for ANOTHER
 * instance's entries — and anchoring would create a secrets dir under the wrong home. The
 * hydrate step therefore refuses in that case (WARN_ADDON_KEYS_UNREADABLE, add-on dropped);
 * compare the resolved paths, since `~/.crow` and a trailing slash name the same home.
 */
export function addonUnsealInstanceMatches(crowHome, env = process.env) {
  if (typeof crowHome !== "string" || crowHome === "") return false;
  const envHome = (env && env.CROW_HOME) || _HOME_FOR_CROW + "/.crow";
  return resolve(crowHome) === resolve(envHome);
}

/**
 * This instance's BOT storage key, read HOST-SIDE for a bot turn.
 *
 * The key lives OUTSIDE crow.db on purpose: crow.db is bot-writable, and a sealed value there is
 * not bound to its setting name, so a bot that could write the row could point its own child at
 * any credential. <CROW_HOME>/secrets/bot-storage.json is in the directory a bot sandbox is
 * never bound, is written 0600 by scripts/ops/minio-bot-storage.sh, and is refused (with the
 * reason) when the secrets DIRECTORY is a symlink, another user's or not exactly 0700, when the
 * file is a symlink, not a regular file, not this user's or readable by group/other, and when it
 * is too large, not JSON, or missing a required field (servers/shared/bot-storage-key.js).
 *
 * THERE IS NO ENV FALLBACK FOR A BOT, and the shared `storage.shared.*` settings are NOT
 * consulted, deliberately: both are this instance's credential (on a MinIO install, the root
 * credential) and neither is ever piped to a bot. An instance without the file therefore
 * simply has no bot storage (one warning), which is visible instead of a silent grant.
 * @returns {{config: object|null, reason: string|null}} see readBotStorageKey
 */
function openBotStorageKey(crowHome) {
  return readBotStorageKey({ crowHome });
}

/**
 * The boot line the bot engine logs ONCE when the secrets dir cannot be anchored (unsafe
 * ancestors while CROW_BOT_UID is set): every unseal then fails closed, so a sealed add-on is
 * left out of every bot turn. Fixed sentence, no path, no value.
 */
export const ADDON_KEYS_BOT_UNAVAILABLE =
  "[addon-secrets] bots cannot read add-on keys: the secrets folder is not safe for the bot user; sealed add-ons are left out of bot turns";

/**
 * Bot-engine startup check: log ADDON_KEYS_BOT_UNAVAILABLE when the keychain key cannot be
 * reached through the anchored secrets dir (anchoredPath returns null: the ancestors are not
 * safe for the bot uid, so every read fails closed). Returns true when it logged. `anchor` is
 * the seam (the real anchoredPath by default); it is the same call the hydrate step makes, so
 * a null here means the hydrate step will drop sealed add-ons too.
 */
export function warnIfAddonKeysUnanchorable(log = (m) => console.warn(m), { env = process.env, anchor = anchoredPath } = {}) {
  let path = null;
  try { path = anchor(env, "keychain.key"); } catch { path = null; }
  if (path) return false;
  log(ADDON_KEYS_BOT_UNAVAILABLE);
  return true;
}

/**
 * Write `<session_dir>/.mcp.json` for a bot. Idempotent (full rewrite each
 * call). Throws only on a missing session_dir in the def or an unreadable
 * canonical; a selected-but-absent server is a soft warning (returned).
 *
 * M3b: callers may override session_dir via opts.sessionDir — the bridge
 * uses this when a project_space workspace resolves to a different path
 * than the legacy def.session_dir. Without the override, mcp.json drifts
 * out of sync with the actual pi cwd and the bot relies solely on the
 * canonical ~/.pi/agent/mcp.json fallback.
 *
 * Task 2.2: `opts.addonKeys` is "omit" (default — a sealed add-on's block stays key-less) or
 * "hydrate" (unseal its keychain values into the returned config; FD DELIVERY ONLY, so it
 * throws when combined with a file write). A file-mode turn leaves a sealed add-on out of the
 * config entirely, with one warning: a file cannot carry its keys, and a key-less spawn would
 * fail later instead. Hydration reads the same instance the entries came from or nothing: a
 * `crowHome` that is not this process's CROW_HOME drops the add-on (WARN_ADDON_KEYS_UNREADABLE).
 * The ADDON_SECRET_SHARES table is NOT an option (see _setAddonSecretSharesForTest).
 */
function writeBotMcpPass(def, opts, doorsOn) {
  const sessionDir = opts.sessionDir || (def && def.session_dir);
  if (!sessionDir) throw new Error("bot def has no session_dir (and no opts.sessionDir override)");
  const canonical = opts.canonical || readCanonicalMcp(opts.canonicalPath);
  // A5: resolve the active instance + mint addon blocks for selected servers
  // absent from canonical. opts.crowHome lets the bridge/GUI/CLI pin the
  // instance explicitly; otherwise CROW_HOME env (MPA service) or ~/.crow.
  const crowHome = opts.crowHome || resolveCrowHome();
  // Both sources report the env names a sealed add-on owes the keychain (`needsKeys`). The
  // build itself never produces a value — it only keeps stale plaintext out of the block (see
  // addonSpawnBlock); the fd-only "hydrate" turn below is the ONE place in this file that
  // unseals them. A caller-supplied opts.extraServers map is trusted verbatim and carries no
  // needsKeys (the CLI/test seam: nothing is ever unsealed on its behalf).
  const extra = opts.extraServers
    ? { servers: opts.extraServers, needsKeys: {}, needsSharedStorage: [], sharedStorageUnreviewed: [] }
    : extraServersFromExtensions(def, crowHome, { canonical });
  // The instance catalog is the FIRST source for any Crow server. opts.binding
  // lets tests and the panel pin an instance without mutating process.env.
  const binding = opts.binding || instanceBinding(crowHome, opts);
  // botId/jobId (Track 1 Task 7): threaded into the catalog's board entry so
  // its X-Crow-Actor-Id/X-Crow-Job-Id headers carry THIS turn's identity —
  // see crow-server-catalog.mjs's boardBlock(). Absent for callers that
  // predate the job_id plumbing (the GUI regen handler, the CLI): the board
  // entry then omits those headers. S5: board-mcp.js's resolveActor honours
  // the headers only with the X-Crow-Actor-Sig the catalog adds when this
  // process holds the actor key; anything else on the board token resolves
  // to an unattributed bot (never 'session').
  // Core bot doors (design D2): the instance flag CROW_BOT_CORE_DOORS AND the def's own
  // `core_doors: true` make the catalog emit crow-memory / crow-projects as HTTP door blocks
  // (/memory-bot/mcp, /projects-bot/mcp) instead of stdio children. Either half off: exactly
  // today's stdio blocks. `opts.env` is the test seam for the flag.
  // `doorsOn` is decided by writeBotMcp (all-or-nothing, decideCoreDoors), never here.
  const wantDoors = doorsOn === true;
  const { servers: catalog, unconfigured, needsKeys: catalogNeedsKeys, needsSharedStorage: catalogSharedStorage, sharedStorageUnreviewed: catalogStorageUnreviewed, coreDoors, addonBroker: brokerInfo } = crowServerCatalog(crowHome, {
    binding, botId: opts.botId, jobId: opts.jobId, threadId: opts.threadId, gatewayType: opts.gatewayType,
    coreDoors: wantDoors,
    // Add-on broker (D3b): independent of the core doors decision above.
    addonBroker: addonBrokerWanted(def, opts.env || process.env), def,
    // Box for bots (phase 3): the instance flag AND the bot's own grant, exactly like the core doors.
    // Independent of them: a bot with both keeps its database-free tier (the Box block is a door).
    boxFiles: boxFilesBotWanted(def, opts.env || process.env),
  });
  // A brokered or left-out add-on never comes back as a stdio block from mcp-addons.json (no keys, no storage).
  if (brokerInfo) {
    const gone = new Set([...brokerInfo.brokered, ...brokerInfo.leftOut]);
    const dropFrom = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !gone.has(k)));
    extra.servers = dropFrom(extra.servers);
    extra.needsKeys = dropFrom(extra.needsKeys);
    for (const k of ["needsSharedStorage", "sharedStorageUnreviewed"]) extra[k] = (extra[k] || []).filter((n) => !gone.has(n));
  }
  const built = buildBotMcp(def, canonical, {
    extraServers: extra.servers, catalog, unconfigured, binding, crowHome,
    ensureServers: opts.ensureServers,
    interactive: opts.interactive === true,
    actor: actorOf(opts) || undefined,
  });
  // Only SELECTED add-ons are named in the log.
  if (brokerInfo) {
    const sel = new Set(serversForBot(def));
    for (const [id, line] of Object.entries(brokerInfo.lines)) if (sel.has(id)) built.warnings.push(line);
  }
  // F4a L2b: merge cross-instance forward-proxy blocks when the caller has
  // confirmed feature_flags.remote_invocation is on (the DB read is done by the
  // caller — bridge/panel/CLI — since this module is DB-agnostic). Default
  // off: callers that don't pass remoteEnabled get byte-identical output.
  //
  // Phase 1 project shares: a bot holding a live share gets NO remote-proxy
  // block. Its relayed calls arrive at the peer as a relayed actor, not as this
  // bot, so the gate there is not the bot's (P2 adds signed identity
  // forwarding). A live share blocks the proxy whether or not it is currently
  // suspended, so a suspension can never be used to regain it; the decision is
  // re-made on EVERY build, so a revoke restores the blocks at the next spawn.
  // opts.holdsShare is false/absent for every caller without the DB at hand,
  // which keeps the flag-off output byte-identical.
  let remoteWarnings = [];
  if (opts.holdsShare) {
    remoteWarnings = [REMOTE_SHARE_OFF_WARNING];
  } else if (opts.remoteEnabled) {
    const node = opts.node || process.execPath;
    const proxyPath = opts.proxyPath || join(import.meta.dirname, "crow-remote-proxy.mjs");
    // Item 46 PR-B: the proxy calls THIS gateway's loopback relay (same port
    // convention as the board block), never the peer, and holds no peer
    // credential. The relay token is this instance's; the actor is this turn's.
    const gatewayPort = opts.gatewayPort || process.env.CROW_GATEWAY_PORT || 3001;
    // opts.sessionId: this turn's bot_sessions.id, which the relay signature
    // binds (actor-sig.mjs v2) and the relay resolves and checks.
    const actor = opts.botId ? { botId: opts.botId, sessionId: opts.sessionId, threadId: opts.threadId, gatewayType: opts.gatewayType } : undefined;
    const { blocks, warnings } = mintRemoteBlocks(def, {
      peerGatewayUrls: opts.peerGatewayUrls || {},
      proxyPath,
      node,
      relayBaseUrl: `http://127.0.0.1:${gatewayPort}`,
      relayToken: readRelayToken(crowHome),
      actor,
    });
    // Like every other stdio block, the proxy carries the bot's actor env.
    const actorEnv = actorOf(opts);
    if (actorEnv) applyActorEnv(blocks, actorEnvFor(actorEnv));
    remoteWarnings = warnings;
    for (const [name, block] of Object.entries(blocks)) built.json.mcpServers[name] = block;
  }
  // ---- Task 2.2: a sealed add-on is hydrated ONLY for an fd turn -------------
  // A sealed add-on's values live in the keychain (Task 2.1's merged `needsKeys` names them).
  // `addonKeys: "hydrate"` unseals them into the IN-MEMORY config the bridge pipes to pi on
  // its inherited fd (mcp-delivery.mjs); `"omit"` (the default) leaves the block key-less, for
  // a caller that only validates. The two never mix with a file: `.mcp.json` is readable by
  // every process that can reach the session dir, so a file-mode turn can never carry a value.
  // Such an add-on is therefore left OUT of the config with one warning, rather than spawned
  // with a partial env that would only fail later.
  const addonKeys = opts.addonKeys === undefined ? "omit" : opts.addonKeys;
  if (addonKeys !== "omit" && addonKeys !== "hydrate") {
    throw new Error('writeBotMcp: opts.addonKeys must be "hydrate" or "omit"');
  }
  const fileMode = opts.write !== false;
  // Internal assertion (see above): a hydrated block carries plaintext, so it must never be
  // written to disk. Stated as a throw rather than a branch so a later refactor cannot make
  // the two coexist silently.
  if (addonKeys === "hydrate" && fileMode) {
    throw new Error('writeBotMcp: addonKeys "hydrate" is fd delivery only (opts.write === false); a hydrated block is never written to .mcp.json');
  }
  const hydratedAddons = new Set();
  // Only an ACTIVE block owes keys: a name the build disabled (unconfigured, owner-authority,
  // forgotten with the closed world) is not in the config, so nothing is left to hydrate.
  const owedKeys = [];
  for (const [name, names] of Object.entries({ ...catalogNeedsKeys, ...extra.needsKeys })) {
    const block = built.json.mcpServers[name];
    if (block && block.disabled !== true && block.command && Array.isArray(names) && names.length > 0) owedKeys.push([name, names]);
  }
  if (owedKeys.length > 0) {
    // The unseal paths: the DB this process's bridge/panel resolves, and the keychain key read
    // through the anchored secrets dir (never through a path another principal could plant).
    // botsDbPath() is resolveDbPath()'s file for every layout (pinned by the test) — the SAME
    // rows the gateway sealed, never a second instance's. So they are used ONLY when the
    // entries came from this same instance: `crowHome` is what the blocks were read from, and
    // when it names another home the two disagree — a mismatch fails closed below.
    const sameInstance = addonUnsealInstanceMatches(crowHome);
    let unseal = null;
    const unsealPaths = () => {
      if (!unseal) {
        unseal = { unsealer: "bot-engine", dbPath: botsDbPath(), keyPath: anchoredPath(process.env, "keychain.key") };
      }
      return unseal;
    };
    const addonEntries = readAddons(crowHome);
    // A name this turn drops moves the block into `disabled` and takes its bookkeeping with
    // it: it is not active, so it journals nothing and mints nothing.
    const drop = (name, warning) => {
      built.json.mcpServers[name] = { disabled: true };
      const i = built.servers.indexOf(name);
      if (i >= 0) built.servers.splice(i, 1);
      for (const list of [built.journalGuarded, built.minted]) {
        const j = list.indexOf(name);
        if (j >= 0) list.splice(j, 1);
      }
      if (!built.disabled.includes(name)) built.disabled.push(name);
      built.warnings.push(warning);
    };
    for (const [id, names] of owedKeys) {
      if (fileMode) { drop(id, WARN_ADDON_KEYS_FILE_MODE(id)); continue; }
      if (addonKeys === "omit") continue; // key-less block: the caller only validates it
      if (!sameInstance) { drop(id, WARN_ADDON_KEYS_UNREADABLE(id)); continue; } // never another instance's rows
      try {
        const entry = addonEntries[id];
        const own = keychainEnvNames(entry);
        const secrets = own.length > 0 ? readAddonSecretsSync(id, own, unsealPaths()) : {};
        // Another add-on's settings this one reads (ADDON_SECRET_SHARES, R6): hydrated through
        // the SOURCE's own entry, so its rows are read under its own id, never this one's. The
        // table is the frozen module constant (or a test's replacement) — never a caller option.
        const shared = sharedAddonEnv(id, (sourceId) => addonEntries[sourceId] ?? null, {
          ...unsealPaths(),
          shares: addonSecretSharesTable,
        });
        const block = built.json.mcpServers[id];
        // The derived env is rendered from `{ ...block.env, ...secrets }` — the values the child
        // really gets. Rendering it from the entry's own (stripped) env is what would put a
        // stale plaintext back into the block through Render's `AUTH_HEADER`.
        block.env = {
          ...block.env,
          ...withoutLoaderEnv(secrets),
          ...withoutLoaderEnv(shared),
          ...withoutLoaderEnv(addonDerivedEnv(id, { ...block.env, ...secrets }, undefined, {})),
          CROW_HOME: crowHome,
        };
        hydratedAddons.add(id);
      } catch (err) {
        // Never a value and never a driver message: the fixed sentence plus the add-on id.
        if (!(err instanceof AddonKeysUnavailableError)) throw err;
        drop(id, WARN_ADDON_KEYS_UNREADABLE(id));
      }
    }
  }
  // ---- no bot block keeps a storage credential from this instance -----------
  // EVERY block, of every kind, loses every storage credential name here — in BOTH delivery
  // modes and BEFORE the marker or the hydration below. The sources are all covered because
  // this runs on the finished config: the core registry's `mcpEnv` template (which resolves
  // MINIO_* and S3_* from the repo .env), a bundle entry's own env, a sealed add-on's keychain
  // values, a canonical copy of a third-party server, a remote-proxy block. On a MinIO install
  // those values are the instance's ROOT credential; a bot's only storage credential is what
  // the hydration below pipes for this turn (or nothing at all).
  for (const [name, block] of Object.entries(built.json.mcpServers)) {
    if (!block || block.disabled === true || !block.env) continue;
    const stripped = withoutStorageCredentials(block.env);
    if (stripped !== block.env) {
      block.env = stripped;
      built.warnings.push(WARN_STORAGE_CREDENTIALS_STRIPPED(name));
    }
    // No bot block carries the gateway-supervised marker or pm-workspace's cron switch, from
    // ANY source (an entry's env, a keychain value, a canonical copy): a bot's add-on copy is
    // always in its add-on's bot mode. Silent: the names carry no secret.
    block.env = withoutOwnerOnlyAddonEnv(block.env);
  }
  // ---- Shared Storage over the fd pipe (see the constants above) ------------
  // Only an ACTIVE block owes it: a name the build disabled (unconfigured, owner authority,
  // forgotten by the closed world) is not in the config, so there is nothing to pipe.
  const sharedStorageIds = [];
  for (const name of [...(catalogSharedStorage || []), ...(extra.needsSharedStorage || [])]) {
    const block = built.json.mcpServers[name];
    // A {url, headers} door block carries no env: only a stdio block is ever hydrated.
    if (block && block.disabled !== true && block.command && !sharedStorageIds.includes(name)) sharedStorageIds.push(name);
  }
  // The bundles that DECLARED the need and were refused because they are not reviewed storage
  // consumers. They are deliberately NOT in sharedStorageIds, so the marker-0 pass at the end
  // decides them (storage off, no credentials, no identity read); what they owe is one warning
  // naming them, in every mode — the operator (and the bundle's author) has to see that the
  // declaration bought no storage. Only an ACTIVE stdio block: an unconfigured or unusable
  // add-on is not in the config at all.
  const storageUnreviewed = [];
  for (const name of [...(catalogStorageUnreviewed || []), ...(extra.sharedStorageUnreviewed || [])]) {
    const block = built.json.mcpServers[name];
    if (!block || block.disabled === true || !block.command) continue;
    if (!storageUnreviewed.includes(name)) storageUnreviewed.push(name);
  }
  for (const id of storageUnreviewed) built.warnings.push(WARN_SHARED_STORAGE_NOT_REVIEWED(id));
  /** Leave `id` with NO shared storage: the marker with no settings, plus its one warning. */
  const sharedStorageOff = (id, warning) => {
    // The core storage server is ABSENT for a bot with no usable storage (its tools vanish rather
    // than every call erroring), the same shape as any other dropped block. A reviewed bundle
    // keeps its block with the marker: its other tools still work.
    if (id === "crow-storage") {
      built.json.mcpServers[id] = { disabled: true };
      for (const list of [built.servers, built.journalGuarded, built.minted]) {
        const i = list.indexOf(id);
        if (i >= 0) list.splice(i, 1);
      }
      if (!built.disabled.includes(id)) built.disabled.push(id);
      if (warning) built.warnings.push(warning);
      return;
    }
    const block = built.json.mcpServers[id];
    block.env = { ...block.env, [STORAGE_FROM_HOST_ENV]: "0" };
    if (warning) built.warnings.push(warning);
  };
  // The per-bot spawn line the caller logs next to its [containment] line.
  let sharedStorage = null; // { servers, note }
  if (sharedStorageIds.length > 0) {
    if (fileMode) {
      // A file cannot carry credentials. The child runs with NO shared storage rather than
      // falling back to the env it inherited; one fixed sentence names it for the operator.
      for (const id of sharedStorageIds) sharedStorageOff(id, WARN_SHARED_STORAGE_FILE_MODE(id));
      sharedStorage = { servers: [...sharedStorageIds], note: SHARED_STORAGE_NOTE_OFF_FILE };
    } else if (addonKeys !== "hydrate") {
      // A validate-only turn (the Bot Builder regen, a CLI check): nothing is opened, the block
      // stays exactly as built, and the caller is told what a spawn would need piped.
      sharedStorage = { servers: [...sharedStorageIds], note: SHARED_STORAGE_NOTE_DEFERRED };
    } else {
      // The bot's OWN key, from <CROW_HOME>/secrets/bot-storage.json. The instance's shared
      // `storage.shared.*` rows are never read for a bot block (see openBotStorageKey).
      const key = openBotStorageKey(crowHome);
      if (key.config) {
        const env = botStorageEnv(key.config);
        for (const id of sharedStorageIds) {
          const block = built.json.mcpServers[id];
          block.env = { ...block.env, ...env };
        }
        sharedStorage = { servers: [...sharedStorageIds], note: SHARED_STORAGE_NOTE_OVER_FD };
      } else if (key.reason === BOT_STORAGE_KEY_MISSING) {
        // No key file: the normal state of an instance that has not provisioned one. Storage is
        // OFF — never the shared settings, never the operator's environment.
        for (const id of sharedStorageIds) sharedStorageOff(id, WARN_SHARED_STORAGE_NO_BOT_KEY(id));
        sharedStorage = { servers: [...sharedStorageIds], note: SHARED_STORAGE_NOTE_OFF_NO_BOT_KEY };
      } else {
        // The file exists and cannot be used (unsafe mode, a symlink, not JSON, a missing
        // field): a fault with its own sentence, so the operator sees a broken key rather than
        // an absent one.
        for (const id of sharedStorageIds) {
          sharedStorageOff(id, WARN_SHARED_STORAGE_BOT_KEY_UNREADABLE(id, key.reason));
        }
        sharedStorage = { servers: [...sharedStorageIds], note: SHARED_STORAGE_NOTE_OFF_KEY_UNREADABLE(key.reason) };
      }
    }
  }
  // ---- every OTHER active stdio block is OFF, marker and all ---------------
  // The marker must be on every block a bot's pi can spawn, not only on the declared ones: an
  // UNDECLARED consumer — a bundle that imports servers/storage/s3-client.js without a `needs`
  // declaration, or an INSTALLED copy from before its manifest bump — would otherwise reach the
  // s3-client with no marker at all, and no marker is exactly the OWNER path (adoptHostStorage
  // returns null and the child opens the instance identity). Writing `0` closes that: the child
  // is storage-OFF with no identity read, which is what a bot block always is unless the engine
  // hydrated it. No warning — this is the ordinary state of a block with nothing to do with
  // storage. The ONE exception is a bundle that DECLARED the need and was refused as an
  // unreviewed consumer: its warning was pushed above, and it lands in this pass for the marker
  // (0) and for the absence of credentials. A `{url, headers}` block spawns no child of ours and
  // is left alone; a disabled one is not in the config at all.
  for (const [name, block] of Object.entries(built.json.mcpServers)) {
    if (!block || block.disabled === true || !block.command) continue;
    if (sharedStorageIds.includes(name)) continue; // decided above (hydrated, or off with a warning)
    block.env = { ...block.env, [STORAGE_FROM_HOST_ENV]: "0" };
  }
  // ---- F1 §3.6 (T14): the bot sync door, on a policy server's stdio block ----
  // After every env source has been settled (catalog, canonical, add-on, keychain hydration, the
  // storage marker) and BEFORE the pinned reviewed integrations below, which judge a block's env by
  // an exact allow-set: the door names go only to `SYNC_DOOR_SERVERS`, and are stripped from every
  // other block (and from every owner spawn) here.
  applySyncDoorEnv(built.json.mcpServers, {
    crowHome, botId: opts.botId, threadId: opts.threadId, gatewayType: opts.gatewayType, port: opts.gatewayPort,
    env: opts.env || process.env,
  });
  // ---- pinned reviewed integrations (brave-search): check the root-owned install, pin the env ----
  // Last, so the env it pins is the env the child gets. A failed check leaves the block out
  // (pinNoDbIntegrations); the names it blanks include every npm_config_* name pi could inherit
  // (this process's env, the def's spawn_env, and the contain plan's npm_config_cache).
  {
    const inheritedNames = [...Object.keys(process.env), ...Object.keys((def && def.spawn_env) || {})];
    const pin = pinNoDbIntegrations(built.json.mcpServers, { inheritedNames, check: opts.noDbPinCheck });
    for (const name of pin.dropped) {
      for (const list of [built.servers, built.journalGuarded, built.minted]) {
        const i = list.indexOf(name);
        if (i >= 0) list.splice(i, 1);
      }
      if (!built.disabled.includes(name)) built.disabled.push(name);
    }
    built.warnings.push(...pin.warnings);
  }
  // ---- the operator's relay allowlist, set LAST ----
  // After every other env source above (catalog, canonical, add-on, hydration, the storage
  // marker, the sync door, the pinned integrations), so nothing a def or a block carries can
  // replace the operator's value. `opts.env` is the test seam, as for the flags above.
  applyNostrRelayEnv(built.json.mcpServers, { env: opts.env || process.env });
  // S6-CROW: opts.write === false is fd delivery (mcp-delivery.mjs) — the
  // config is returned for the bridge to pipe to pi, NOTHING is written, and a
  // stale <sessionDir>/.mcp.json left by an earlier file-mode turn is removed
  // once past the grace age (removeStaleBotMcp; opts.staleGraceMs overrides).
  // Absent/true keeps the file write byte-identical to before.
  const path = join(sessionDir, ".mcp.json");
  let removedStale = false;
  if (opts.write === false) {
    removedStale = removeStaleBotMcp(path, opts.staleGraceMs);
  } else {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(path, JSON.stringify(built.json, null, 2) + "\n", { mode: 0o600 });
  }
  // What is still OWED to a caller: a hydrated block already carries its values, a block
  // this function disabled is not in the config at all, and a block a file-mode turn left
  // with no shared storage was DECIDED (one warning, the marker in its env) — never owed.
  const needsKeys = {};
  for (const [name, names] of Object.entries({ ...catalogNeedsKeys, ...extra.needsKeys })) {
    if (hydratedAddons.has(name)) continue;
    const block = built.json.mcpServers[name];
    // A url block (no command) spawns no child of ours: it owes nothing (the same rule as owedKeys).
    if (block && block.disabled !== true && block.command && Array.isArray(names) && names.length > 0) needsKeys[name] = names;
  }
  // Only a validate-only turn owes the hydration (the same rule as needsKeys): a hydrated
  // block already carries the settings, and an off one is decided.
  const needsSharedStorage = sharedStorage && sharedStorage.note === SHARED_STORAGE_NOTE_DEFERRED
    ? [...sharedStorage.servers]
    : [];
  return {
    path: opts.write === false ? null : path,
    json: built.json,
    removedStale,
    needsKeys,
    sharedStorage,
    needsSharedStorage,
    servers: built.servers,
    warnings: built.warnings,
    journalGuarded: built.journalGuarded,
    minted: built.minted,
    rebound: built.rebound,
    disabled: built.disabled,
    remoteWarnings,
    // Core bot doors (D2): which of crow-memory / crow-projects the catalog served as door blocks
    // this pass, and why any door could not be minted. null when this pass did not ask for doors.
    coreDoors: coreDoors && coreDoors.requested ? coreDoors : null,
  };
}

/**
 * Build (and, in file mode, write) a bot's MCP config. Core bot doors are ALL OR NOTHING per spawn
 * (design D5a): with the instance flag and the def's `core_doors: true`, a probe pass builds the
 * config with door blocks and decideCoreDoors judges the FINAL servers. Only when every active
 * server is a gateway door is `noDb` true and the door config kept (the contain plan then binds no
 * database, see buildContainPlan `noDb`); otherwise the opt-in is inert for this spawn: the config
 * is rebuilt with no door blocks (every server stays stdio) and ONE warning names the blockers.
 * The result carries `noDb` and `coreDoorsDecision`; callers hand `noDb` to the contain plan, never
 * recompute it. The non-contained (uncontained tier) path has no sandbox to strip a database from,
 * so it only uses the door config the decision allows and `noDb` is simply not consumed there.
 */
export function writeBotMcp(def, opts = {}) {
  const requested = coreDoorsWanted(def, opts.env || process.env);
  if (!requested) {
    const r = writeBotMcpPass(def, opts, false);
    return { ...r, noDb: false, coreDoorsDecision: decideCoreDoors({ requested: false }) };
  }
  // Probe: never writes a file, never hydrates a key; only its servers are read.
  const probe = writeBotMcpPass(def, { ...opts, write: false, addonKeys: "omit" }, true);
  const botLabel = opts.botId || (def && (def.bot_id || def.id)) || "bot";
  const decision = decideCoreDoors({ requested: true, mcpServers: probe.json.mcpServers, botLabel: String(botLabel) });
  if (decision.noDb) {
    // The stdio blocks the core doors would have had, built exactly as the inert path builds them
    // (same hydration), kept ONLY in memory on the decision: finalizeCoreDoors swaps them in if a
    // block merged after this point makes the bot need the database (a door never coexists with a
    // crow.db bind). Non-enumerable so no log/JSON of the decision can carry a hydrated value.
    const inert = writeBotMcpPass(def, { ...opts, write: false }, false);
    const inertBlocks = {};
    for (const n of Object.keys(CORE_DOOR_SERVERS)) {
      const b = inert.json.mcpServers && inert.json.mcpServers[n];
      if (b && typeof b === "object" && !b.disabled && b.command) inertBlocks[n] = b;
    }
    Object.defineProperty(decision, "inertBlocks", { value: sealInertBlocks(inertBlocks), enumerable: false });
    const r = writeBotMcpPass(def, opts, true);
    return { ...r, noDb: true, coreDoorsDecision: decision };
  }
  const r = writeBotMcpPass(def, opts, false);
  r.warnings.push(decision.warning);
  return { ...r, noDb: false, coreDoorsDecision: decision, coreDoors: null };
}

// ---- dependency-free MCP stdio tools/list (GUI picker source) -------------

/**
 * True if a tool's `inputSchema` contains a `pattern`/regex ANYWHERE (nested included).
 * Exported because every source of Bot Builder tools must answer `hasPattern` the same
 * way: a sealed add-on's tools come from the gateway's LIVE connection (raw MCP tool
 * objects) instead of this probe, and ext_registry maps them with this.
 */
export function deepHasPattern(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 12) return false;
  if (Object.prototype.hasOwnProperty.call(schema, "pattern")) return true;
  for (const k of Object.keys(schema)) {
    const v = schema[k];
    if (v && typeof v === "object" && deepHasPattern(v, depth + 1)) return true;
  }
  return false;
}

/**
 * MCP tool annotations the Bot Builder uses to sort a source's tools into
 * "only looks" / "changes things" (Read-only mode). Only boolean hints are
 * carried; anything else is left out so the name heuristic decides.
 */
function toolHints(t) {
  const a = (t && t.annotations) || {};
  const out = {};
  if (typeof a.readOnlyHint === "boolean") out.readOnlyHint = a.readOnlyHint;
  if (typeof a.destructiveHint === "boolean") out.destructiveHint = a.destructiveHint;
  return out;
}

/**
 * Live `tools/list` for a URL-based (streamable HTTP) MCP server block.
 * Mirrors the stdio probe's return shape. Never throws.
 */
async function probeHttpServerTools(block, timeoutMs) {
  let client, transport;
  try {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/streamableHttp.js"
    );
    const requestInit = {};
    if (block.headers && typeof block.headers === "object") requestInit.headers = block.headers;
    transport = new StreamableHTTPClientTransport(new URL(block.url), { requestInit });
    client = new Client({ name: "pibot-picker", version: "0" });
    let timer;
    await Promise.race([
      client.connect(transport),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error("connect timeout")), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    const list = await client.listTools();
    const tools = (list && list.tools ? list.tools : []).map((t) => ({
      name: t.name,
      description: (t.description || "").slice(0, 240),
      hasPattern: deepHasPattern(t.inputSchema),
      ...toolHints(t),
    }));
    return { ok: true, serverName: block.url, tools };
  } catch (e) {
    return { ok: false, error: "http probe failed: " + (e.message || String(e)) };
  } finally {
    try { await client?.close(); } catch { /* ignore */ }
    try { await transport?.close(); } catch { /* ignore */ }
  }
}

/**
 * The environment a probe spawns a server block with: what a bot's pi child would
 * really give it — the bot env allowlist (servers/shared/bot-env.js) plus the
 * block's own env, minus loader/injection names — never the gateway's environment
 * this prober runs inside. Under CROW_BOT_ENV_PASSTHROUGH=1 that allowlist is the
 * whole environment minus credential keys, which is exactly what bots get under
 * that switch.
 * The block here may be a raw mcp-addons entry from the Tools tab, not a block
 * run through rebindBlock, so it is stripped here: NODE_OPTIONS --require and
 * LD_PRELOAD would run code before the server itself. withoutLoaderEnv returns a
 * new object and maps a missing env to {}, so an env-less block gains nothing.
 * Exported so a test can judge the env without spawning.
 */
export function probeSpawnEnv(block, source = process.env) {
  // A raw entry may store the gateway-supervised marker or pm-workspace's cron switch; a probe
  // child is a short-lived copy, never the gateway's own (OWNER_ONLY_ADDON_ENV).
  return withoutOwnerOnlyAddonEnv(Object.assign({}, buildBotBaseEnv(source), withoutLoaderEnv(block?.env)));
}

/**
 * Live `tools/list` for one MCP server block. Handles both stdio servers
 * (command/args/cwd/env exactly as pi-lab/mcp-client would spawn it) and
 * URL-based streamable-HTTP servers. Never throws — returns {ok:false,error}.
 * @returns {Promise<{ok:boolean, serverName?:string, tools?:Array<{name:string,description:string,hasPattern:boolean}>, error?:string}>}
 */
export function probeServerTools(block, opts = {}) {
  const timeoutMs = opts.timeoutMs || 15000;
  // URL-based (streamable HTTP) MCP server — probe over HTTP, never stdio spawn.
  // spawn(undefined) throws "The 'file' argument must be of type string".
  if (block && block.url && !block.command) {
    return probeHttpServerTools(block, timeoutMs);
  }
  // Removed / half-installed addon: its cwd points at a bundle dir that no
  // longer exists, so spawn() would throw ENOENT ("proc error: spawn node
  // ENOENT"). Report it cleanly instead of a cryptic error / 15s hang.
  if (block && block.cwd && !existsSync(block.cwd)) {
    return Promise.resolve({ ok: false, error: "not installed (missing " + block.cwd + ")" });
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* gone */
      }
      resolve(r);
    };
    let child;
    try {
      child = spawn(block.command, block.args || [], {
        cwd: block.cwd,
        env: probeSpawnEnv(block),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      return resolve({ ok: false, error: "spawn failed: " + e.message });
    }
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (e) => finish({ ok: false, error: "proc error: " + e.message }));
    const hardTimer = setTimeout(
      () => finish({ ok: false, error: "timeout (stderr: " + stderr.slice(-300) + ")" }),
      timeoutMs
    );

    let buf = "";
    const pending = new Map();
    let nextId = 1;
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id != null && pending.has(msg.id)) {
          const { resolve: rs, reject: rj } = pending.get(msg.id);
          pending.delete(msg.id);
          msg.error ? rj(new Error(JSON.stringify(msg.error))) : rs(msg.result);
        }
      }
    });
    const rpc = (method, params) => {
      const id = nextId++;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return new Promise((rs, rj) => {
        pending.set(id, { resolve: rs, reject: rj });
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            rj(new Error("rpc timeout " + method));
          }
        }, timeoutMs);
      });
    };
    const notify = (method, params) =>
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");

    (async () => {
      try {
        const init = await rpc("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "pibot-picker", version: "0" },
        });
        notify("notifications/initialized", {});
        const list = await rpc("tools/list", {});
        clearTimeout(hardTimer);
        const tools = (list && list.tools ? list.tools : []).map((t) => ({
          name: t.name,
          description: (t.description || "").slice(0, 240),
          hasPattern: deepHasPattern(t.inputSchema),
          ...toolHints(t),
        }));
        finish({
          ok: true,
          serverName: (init && init.serverInfo && init.serverInfo.name) || "?",
          tools,
        });
      } catch (e) {
        clearTimeout(hardTimer);
        finish({ ok: false, error: e.message + " (stderr: " + stderr.slice(-200) + ")" });
      }
    })();
  });
}

// CLI: write <botId> | probe <serverName> | list-servers
if (import.meta.url === "file://" + process.argv[1]) {
  const cmd = process.argv[2];
  const arg = process.argv[3];
  const CROW_DB = botsDbPath();
  if (cmd === "list-servers") {
    const c = readCanonicalMcp();
    console.log(Object.keys(c.mcpServers).join("\n"));
    process.exit(0);
  }
  if (cmd === "probe" && arg) {
    // This CLI reads the canonical ~/.pi/agent/mcp.json only, never this instance's
    // mcp-addons.json: an add-on entry that lists `keychainEnv` names is never seen here, so
    // this path can neither spawn it key-less nor unseal it (the Bot Builder probe handles
    // that — scripts/pi-bots/ext_registry.mjs extensionTools).
    const c = readCanonicalMcp();
    const block = c.mcpServers[arg];
    if (!block) {
      console.error("no such server: " + arg);
      process.exit(2);
    }
    probeServerTools(block).then((r) => {
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    });
  } else if (cmd === "write" && arg) {
    // load the bot def from crow.db
    import("better-sqlite3").then((m) => {
      const Database = m.default;
      const d = new Database(CROW_DB);
      d.pragma("busy_timeout = 10000");
      const row = d
        .prepare("SELECT definition, display_name FROM pi_bot_defs WHERE bot_id=?")
        .get(arg);
      // Phase 1 shares: this CLI has the DB open, so it can tell whether the bot holds a live share
      // (the better-sqlite3 mirror of botHoldsLiveShare, servers/shared/project-bot-shares.js) and
      // keep the remote-proxy blocks out of the config it writes. FAIL CLOSED: a read error counts
      // as a share, so a broken read can never hand the proxy blocks back; only a DB that predates
      // the table (`no such table`) is "no share".
      // THE OWNER SHARE LEDGER answers where this process HAS one: the bot host runs this file
      // IN-process, with bridge.mjs's ledger installed. Run as its OWN process (`write <bot>` from a
      // shell) it has no ledger, and it may not import one: the ledger module loads the token-mac
      // key, so this bot-loadable file would only reach it through the import-free seam. With no
      // ledger in the process a row decides nothing — a bot can write, revoke or delete its own —
      // so the bot counts as HOLDING a share and the proxy blocks stay off.
      let holdsShare = true;
      try {
        const decision = botShareDecisionSealed();
        if (decision === null || decision === "ledger") {
          const snap = decision === null ? null : botShareSnapshotSealed();
          // No ledger here (this CLI's own process), or one that could not be read: report a share,
          // so neither a forged row nor a broken read ever hands the blocks back.
          holdsShare = snap && snap.ok ? botHoldsAnyShareSealed(snap.doc, String(arg)) : true;
        } else if (decision === "rows") {
          holdsShare = !!d.prepare("SELECT 1 AS x FROM project_bot_shares WHERE bot_id=? AND revoked_at IS NULL LIMIT 1").get(arg);
        } else {
          holdsShare = false; // held: no share applies
        }
      } catch (err) { holdsShare = !/no such table/i.test(String((err && err.message) || "")); }
      d.close();
      if (!row) {
        console.error("no such bot: " + arg);
        process.exit(2);
      }
      const def = JSON.parse(row.definition || "{}");
      // A5: thread the active instance (CROW_HOME env -> ~/.crow-mpa on MPA)
      // so minted addon blocks resolve against the same instance as CROW_DB.
      // S6-CROW: honour the delivery mode — in fd mode the bridge pipes the
      // config per turn, so this only validates (and removes a stale file).
      // The bot's identity (botId + display name) rides along so every stdio
      // block carries the actor, as a bridge-written config does.
      // Never print the built config: it carries signed headers and tokens.
      const res = writeBotMcp(def, { crowHome: resolveCrowHome(), botId: arg, displayName: row.display_name, holdsShare,
        write: mcpConfigDelivery() === "file" });
      const { json: _omit, ...printable } = res;
      console.log(JSON.stringify(printable, null, 2));
      process.exit(0);
    });
  } else {
    console.error(
      "usage: mcp_writer.mjs list-servers | probe <server> | write <botId>"
    );
    process.exit(2);
  }
}
