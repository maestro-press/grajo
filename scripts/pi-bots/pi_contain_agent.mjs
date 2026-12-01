/**
 * The pi agent dir a CONTAINED spawn gets: generated, door-only, per spawn.
 *
 * The contain tier (pi_contain.mjs) gives pi an empty root, so the per-spawn
 * copy of the operator's agent dir (pi_contain.mjs prepareAgentShadow, before
 * this module) was the one place provider keys still went in: it copied
 * auth.json, the operator's models.json (literal apiKeys for cloud rows,
 * LAN/tailnet baseUrls no door serves) and models-store.json, plus mcp.json
 * with token paths. This module writes the dir instead:
 *
 *   models.json   DOOR-ONLY. Every provider entry points at this gateway's
 *                 loopback door: `/llm/p/<row>/v1` for a row the provider door
 *                 serves (native, external engine, bundle, door_forward
 *                 opt-in) and `/llm/c/<row>` for a cloud row this box
 *                 consented to (the existing door entry: key `!cat
 *                 <cloudTokenPath>`, never the provider key). A row with no
 *                 door is reported in `missing` and the spawn is refused
 *                 (pi_sandbox.mjs wrapPiSpawn), never run keyless.
 *   mcp.json      exactly {"mcpServers":{}}: the bot's servers arrive on the
 *                 MCP config fd (mcp-delivery.mjs), never from this file.
 *   settings.json, keybindings.json   copied from the operator's agent dir
 *                 (pi reads its packages[] from settings.json; those package
 *                 paths stay bound read-only by pi_contain.mjs, as before).
 *                 A source file that is itself a symlink is copied by
 *                 CONTENT: the generated dir gets a regular 0600 file, never a
 *                 link out of itself (the packages[] gate must still load).
 *   everything else absent: no auth.json (the operator's pi logins are not a
 *                 bot's), no models-store.json, no skills/ entry, no symlink.
 *   model-roles.json   a 0600 copy of the instance's role snapshot, so the
 *                 spawned CROW_MODEL_ROLES_FILE names a file inside the dir
 *                 instead of <CROW_HOME> (which is not bound).
 *
 * It also owns the door a contained bot's bash `auto` safety classifier goes
 * through (containedClassifierBlock): the classifier is a second model URL in
 * the same spawn, and an endpoint the bot can reach only through a door.
 *
 * The cloud-door token path this module is given is RESOLVED here, and that
 * resolved path is both what a `/llm/c` entry's `!cat` apiKey names and what
 * the caller binds (pi_contain.mjs): one file, whichever way the home is
 * reached. `cloudTokenPath` comes back non-null only when the generated
 * models.json really carries a `/llm/c` entry, so a spawn with no cloud model
 * binds no token at all.
 *
 * Why not buildManagedEntries (servers/shared/pi-models-sync.js): it keeps a
 * bundle/external row's OWN baseUrl, and that file's import graph reaches the
 * gateway's settings registry, which the bridge must never load
 * (tests/pibot-model-resolver-roles.test.js). The entry shapes here are the
 * same ones that module writes, built from the same door helpers
 * (providerDoorUrl/cloudDoorUrl, doorKindOf, consentVerdict, piCompatFor).
 */
import { chmodSync, copyFileSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";
import { providerDoorUrl, cloudDoorUrl } from "../../servers/gateway/models/door.js";
import { doorKindOf, isLocalClassTarget, isForbiddenTarget } from "../../servers/gateway/models/door-resolve.js";
import { isKnownLocalModelTargetCached } from "../../servers/gateway/models/local-model-servers.js";
import { cloudDoorEligible, consentVerdict } from "../../servers/shared/cloud-consent.js";
import { DOOR_ID_PREFIX, doorEntryId, piCompatFor } from "../../servers/shared/pi-compat.js";
import { AGENT_RO_SUBDIRS } from "./pi_contain.mjs";
import { doorProviderOf, ownRow } from "../../servers/shared/bot-bash-policy.js";
import { isDoorPath } from "../../servers/shared/bot-doors.js";

/** Agent files copied from the operator's dir, unchanged. */
export const AGENT_COPIED_FILES = Object.freeze(["settings.json", "keybindings.json"]);
/** The role snapshot's name inside the generated dir. */
export const CONTAINED_ROLES_FILE = "model-roles.json";

/**
 * The header a LOCKED TURN's generated models.json entry carries: `X-Crow-Pin-Base`, a sha256 of the
 * base URL the bridge's local-model floor judged. pi sends a provider entry's `headers` on every
 * request, and the gateway's provider door (`/llm/p/<row>/v1`, routes/llm-router.js) compares the pin
 * with the row it would forward to AT REQUEST TIME, refusing when they disagree. That is what closes
 * the flip race: crow.db is bot-writable, so the row can be pointed at another (still local-class)
 * address between the floor's judgement and the dial; the pinned request then names an endpoint the
 * turn was never judged on and is refused instead of dialled.
 *
 * Every other spawn's entries carry no pin, and a request with no pin header keeps the door's
 * behaviour byte for byte.
 */
export const CONTAINED_PIN_HEADER = "X-Crow-Pin-Base";

/**
 * The pin for one base URL: sha256, hex, of the URL with its trailing slashes trimmed — the same
 * normalisation models/door-resolve.js applies when it builds the URL a forward dials, so the door and
 * this file hash the same string. The gateway's door repeats this over the row's CURRENT base URL
 * (routes/llm-router.js pinBaseValue); the two must agree or a legitimate pinned turn would be
 * refused, which is why buildContainedAgentDir and that door are covered by one test.
 */
export function pinOfBaseUrl(baseUrl) {
  return createHash("sha256").update(String(baseUrl == null ? "" : baseUrl).replace(/\/+$/, "")).digest("hex");
}

/** <CROW_HOME>/llm-cloud-token — the same file servers/gateway/local-token.js
 *  rotates every boot (llmCloudTokenPath). Not imported from there: that
 *  module loads the dashboard settings registry, which the bridge must never
 *  load; this is the servicesTokenPath pattern (service-blocks.mjs). */
/**
 * The cloud-door token file to bind, or null. Only the real token itself: the path, once its
 * PARENT is resolved (a symlinked Crow home is fine), must name a regular file that is not a
 * symlink. A token swapped for a link to some other file (a key, another instance's secret)
 * would otherwise be bound into the sandbox under the token's name.
 */
export function cloudTokenFile(p) {
  if (typeof p !== "string" || !p) return null;
  try {
    const parent = realpathSync(dirname(p));
    const at = join(parent, basename(p));
    const st = lstatSync(at);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return realpathSync(at) === at ? at : null;
  } catch { return null; }
}

export function containedCloudTokenPath() { return join(resolveCrowHome(), "llm-cloud-token"); }

const OPENAI_TYPES = new Set([null, undefined, "", "openai-compat", "openai"]);
/** Task tags that are not chat models for pi (pi-models-sync's NON_CHAT). */
const NON_CHAT = new Set(["embed", "embedding", "rerank", "score"]);
const PI_DEFAULT_MAX_TOKENS = 16384;

const posInt = (v) => {
  const n = typeof v === "number" ? v : (typeof v === "string" && v.trim() ? Number(v) : NaN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/** pi's model definitions for a row's chat models, with the same contextWindow
 *  / maxTokens rules pi-models-sync's chatModels uses (half the window keeps
 *  room for the prompt, never above pi's own 16384 default). */
function modelEntries(models) {
  return (Array.isArray(models) ? models : [])
    .map((m) => (typeof m === "string" ? { id: m } : m))
    .filter((m) => m && typeof m.id === "string" && m.id.trim() && !NON_CHAT.has(m.task))
    .map((m) => {
      const out = { id: m.id };
      if (typeof m.name === "string" && m.name.trim()) out.name = m.name.trim();
      if (typeof m.reasoning === "boolean") out.reasoning = m.reasoning;
      if (Array.isArray(m.input)) {
        const input = [...new Set(m.input.filter((x) => x === "text" || x === "image"))];
        if (input.length) out.input = input;
      }
      const ctx = posInt(m.contextWindow) ?? posInt(m.contextLen) ?? posInt(m.context_len);
      if (ctx !== undefined) out.contextWindow = ctx;
      const rowMax = posInt(m.maxTokens);
      if (ctx !== undefined) out.maxTokens = Math.min(rowMax ?? PI_DEFAULT_MAX_TOKENS, Math.floor(ctx / 2));
      else if (rowMax !== undefined) out.maxTokens = rowMax;
      return out;
    });
}

/** A path as one /bin/sh single-quoted word (pi runs the `!cat` apiKey under
 *  /bin/sh on every auth resolve): each ' becomes '\''. */
function shellQuote(path) { return "'" + String(path).replace(/'/g, "'\\''") + "'"; }


/** Copy a source file's CONTENT (a symlinked source is followed, so the copy is
 *  a regular file inside `dir`, never a link out of it). False when there is
 *  nothing regular to copy. */
function copyRegular(src, dst) {
  try {
    if (!statSync(src).isFile()) return false;
    copyFileSync(src, dst);
    chmodSync(dst, 0o600);
    return true;
  } catch { return false; }
}

const doorBaseFor = (gatewayPort) => `http://127.0.0.1:${gatewayPort}/llm/v1`;

/** True for a URL this gateway's door serves: loopback, its own port, /llm/p or /llm/c. */
function isContainedDoorUrl(url, gatewayPort) {
  return typeof url === "string" && new RegExp("^http://127\\.0\\.0\\.1:" + gatewayPort + "/llm/(?:p|c)/").test(url);
}

/** The row behind a provider id pi was told to spawn with (pi folds ids to
 *  lower case, so a case-insensitive match counts too). */
function rowFor(rows, id) {
  if (typeof id !== "string" || !id) return null;
  const exact = rows.find((r) => r && r.id === id);
  if (exact) return exact;
  const lower = id.toLowerCase();
  return rows.find((r) => r && typeof r.id === "string" && r.id.toLowerCase() === lower) || null;
}

/** A row the provider door `/llm/p` actually forwards for: a loopback, private
 *  or tailnet target Crow manages (native, external engine, bundle, opt-in).
 *  doorKindOf's "unmanaged" rows (a plain LAN/tailnet endpoint nothing routes
 *  for) are exactly the ones `/llm/p` refuses with NOT_FORWARDABLE. */
export function doorRow(r) {
  const c = doorCandidate(r);
  if (!c) return null;
  // The row's OWN address must be one a model server vouches for, or /llm/p would
  // refuse the spawn's every turn (a bot can write this row): an own-host port
  // with no docker/compose/native/pin vouch is the "unverified-local" class, and
  // a contained spawn is not offered it. The cached (vouch-only) predicate is the
  // right one here — generating an agent dir must never dial anything.
  if (!isKnownLocalModelTargetCached(c.baseUrl).local) return null;
  return c;
}

/** Everything `doorRow` requires EXCEPT the vouch (shared so the two cannot drift). */
function doorCandidate(r) {
  if (!r || typeof r.baseUrl !== "string" || !r.baseUrl) return null;
  if (isForbiddenTarget(r.baseUrl) || !isLocalClassTarget(r.baseUrl)) return null;
  if (doorKindOf(r) === "unmanaged") return null;
  return r;
}

/** The base URLs a contained spawn will judge with `doorRow`'s vouch check, for the
 *  provider ids it will build doors for (the same id -> row mapping as the agent dir,
 *  including the crow-c-* spelling). `ensureLocalModelVouch({targets})` uses it to
 *  refresh the vouch cache before that SYNC decision when one of them is not vouched. */
export function doorVouchTargets(rows, providerIds) {
  const list = Array.isArray(rows) ? rows : [];
  const out = [];
  for (const raw of Array.isArray(providerIds) ? providerIds : []) {
    if (typeof raw !== "string" || !raw) continue;
    const id = raw.toLowerCase().startsWith(DOOR_ID_PREFIX) ? raw.slice(DOOR_ID_PREFIX.length) : raw;
    const row = rowFor(list, id);
    const c = doorCandidate(row);
    if (c && !out.includes(c.baseUrl)) out.push(c.baseUrl);
  }
  return out;
}

/** The line one contained spawn logs when the bash `auto` classifier cannot be
 *  put on a door. Fixed text: an operator greps for it. */
export const CONTAINED_CLASSIFIER_NO_DOOR =
  "[pi-bots] bash=auto: the safety classifier is not reachable from a contained bot (not a provider door), so commands will be asked (live chat) or refused (unattended)";

/** The line logged when the operator endpoint is moved to THIS gateway's door for that row. */
const CONTAINED_CLASSIFIER_HOST_MOVED =
  "[pi-bots] bash=auto: the safety classifier endpoint's host was moved to this gateway's provider door for a contained bot";

/** A base URL reduced to what the endpoint map compares: scheme, host, port and
 *  path, with only a trailing slash ignored. null when it is not a usable URL. */
function baseUrlKey(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch { return null; }
}

/** A row's model ids, from the camelCase array or the stored JSON text. */
function rowModelIds(row) {
  let models = row && row.models;
  if (typeof models === "string") { try { models = JSON.parse(models); } catch { models = []; } }
  return (Array.isArray(models) ? models : [])
    .map((m) => (m && typeof m === "object" ? m.id : m))
    .filter((x) => typeof x === "string");
}

/** A camelCase provider object as the snake_case shape `ownRow` reads.
 *  `instance_id` is copied straight across: `providerRowToObject` always sets the
 *  key, and `ownRow` reads the origin by that name. */
function ownRowShape(row) {
  return { host: row.host, base_url: row.baseUrl ?? row.base_url, instance_id: row.instance_id };
}

/** Does the row OBJECT carry an origin at all? An absent `instance_id` key is not a
 *  stored NULL: `ownRow` trusts a NULL/empty origin for a LOOPBACK row (a local
 *  seed), so a hand-built object that never selected the column must not read as
 *  that seed. Every rule below that adopts a row asks this first (fail closed). */
function hasRowOrigin(row) {
  return Object.prototype.hasOwnProperty.call(row, "instance_id");
}

/** The endpoint map's row rule WITHOUT the own-host vouch (`doorRow`'s cached
 *  check) and WITHOUT the own-row check: this instance's own, enabled, OpenAI-shaped
 *  row that serves the model at that base URL (scheme, host, port and path; a
 *  trailing slash only). Shared by the map itself, `classifierEndpointVouchTargets`
 *  and `classifierEndpointForeignRows` below, so none of the three can drift about
 *  WHICH rows are candidates. */
function endpointRowShapeMatches(r, want, model) {
  if (!r || typeof r !== "object" || r.disabled) return false;
  if (!OPENAI_TYPES.has(r.provider_type)) return false;
  if (!hasRowOrigin(r)) return false;
  if (!rowModelIds(r).includes(model)) return false;
  return baseUrlKey(r.baseUrl ?? r.base_url) === want;
}

function endpointRowMatches(r, want, model, ownInstanceId) {
  return endpointRowShapeMatches(r, want, model) && ownRow(ownRowShape(r), ownInstanceId);
}

/** The same rule with the own-row check inverted: a row that stands at that
 *  address and serves the model, but was written by ANOTHER instance. */
function endpointForeignRowMatches(r, want, model, ownInstanceId) {
  return endpointRowShapeMatches(r, want, model) && !ownRow(ownRowShape(r), ownInstanceId);
}

/**
 * The base URLs a RAW classifier endpoint will be judged on by the endpoint map, i.e.
 * the rows `endpointRowMatches` accepts, BEFORE `doorRow`'s own-host vouch check.
 *
 * `ensureLocalModelVouch({targets})` warms the vouch snapshot these addresses are
 * decided with. Without them a COLD bridge cache judged a row unvouched, dropped the
 * classifier and rang the owner's bell, while the gateway's already-warm cache showed
 * Bot Builder's hint as ready — one selection, two answers. Only the candidate rows'
 * own base URLs go in, nothing else, and nothing is dialled: this fills the snapshot.
 */
export function classifierEndpointVouchTargets({ url, model, rows = [], ownInstanceId = null } = {}) {
  const want = baseUrlKey(url);
  if (!want) return [];
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!endpointRowMatches(r, want, model, ownInstanceId)) continue;
    const at = r.baseUrl ?? r.base_url;
    if (typeof at === "string" && at && !out.includes(at)) out.push(at);
  }
  return out;
}

/**
 * THE endpoint map: the one own providers row a RAW classifier endpoint stands
 * for, or null. Shared by the contained spawn (containedClassifierDoorId, below)
 * and Bot Builder's hint (dashboard/panels/bot-builder/classifier-status.js), so
 * the two can never disagree about whether a contained bot could reach it.
 *
 * A row matches only when EVERY rule the classifier already relies on holds:
 *   - this instance's OWN row (bot-bash-policy.js `ownRow`, unchanged — a peer's
 *     synced row is never ours);
 *   - enabled (a disabled row serves nothing);
 *   - door-eligible, INCLUDING the own-host vouch (`doorRow`), and
 *     OpenAI-shaped, exactly as the named-provider branch requires;
 *   - it serves the classifier's model; and
 *   - its base URL equals the endpoint's (scheme, host, port and path; a
 *     trailing slash only).
 * Exactly ONE row may match. Zero and more than one are both null: never pick
 * one of two rows arbitrarily.
 *
 * `rows` are the camelCase provider objects (providerRowToObject) — shape the
 * own-row rule is given through its snake_case fields by name here.
 */
export function classifierEndpointRow({ url, model, rows = [], ownInstanceId = null } = {}) {
  const want = baseUrlKey(url);
  if (!want) return null;
  const hits = (Array.isArray(rows) ? rows : []).filter((r) => endpointRowMatches(r, want, model, ownInstanceId) && doorRow(r));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * The rows that stand at a RAW classifier endpoint but are NOT this instance's own
 * (another instance's `instance_id`), judged by the SAME rules as the endpoint map
 * (`classifierEndpointRow`) minus the own-row check — so the two cannot drift.
 *
 * This only chooses WHICH hint Bot Builder shows. `ownRow` false means a contained
 * bot can never reach that row (it is another instance's), so the "nothing is served
 * there" wording would be wrong; the map (and the spawn) answer is still null. Door
 * eligibility and the own-host vouch are deliberately NOT asked here: the wording is
 * about who wrote the row, not about whether this spawn could ride it.
 *
 * A row that does not carry the origin column at all is neither own nor another
 * instance's, so it is not returned (fail closed, as the map does).
 */
export function classifierEndpointForeignRows({ url, model, rows = [], ownInstanceId = null } = {}) {
  const want = baseUrlKey(url);
  if (!want) return [];
  return (Array.isArray(rows) ? rows : []).filter((r) => endpointForeignRowMatches(r, want, model, ownInstanceId));
}

/**
 * The provider-door id a CONTAINED spawn's bash `auto` classifier rides, or null
 * when a contained bot could not reach it. One answer for the spawn
 * (containedClassifierBlock) and for Bot Builder's hint.
 *   - `providerId` (the selection named a row): that exact row's door, and only
 *     for a door-eligible, OpenAI-shaped row;
 *   - otherwise a URL that already IS a provider door: that door's id;
 *   - otherwise the RAW endpoint map (classifierEndpointRow).
 */
export function containedClassifierDoorId({ providerId = null, url = null, model = null, rows = [], ownInstanceId = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (typeof providerId === "string" && providerId) {
    // Exact id: the selection named a real row, so a case-folded look-alike is never stood in.
    const row = doorRow(list.find((r) => r && r.id === providerId) || null);
    return row && OPENAI_TYPES.has(row.provider_type) ? row.id : null;
  }
  const named = doorProviderOf(url);
  if (named) return named;
  const row = classifierEndpointRow({ url, model, rows: list, ownInstanceId });
  return row ? row.id : null;
}

/**
 * The bash `auto` safety-classifier block for a CONTAINED spawn (bridge.mjs
 * applies this only when the spawn is contained; an uncontained one keeps the
 * raw endpoint). A contained bot reaches exactly one host port — its own
 * gateway's — and there only the door paths, so the classifier must ride the
 * same door the generated models.json uses:
 *   - the selection names a provider row: `/llm/p/<row>/v1` on this gateway,
 *     and only for a row that really has a provider door AND is OpenAI-shaped
 *     (the door speaks chat-completions). The model is unchanged;
 *   - the operator named a RAW endpoint: rewritten when it is already a
 *     `/llm/p/<row>/v1` door, or when exactly one of THIS instance's own
 *     door-eligible rows is served at that base URL and serves the model
 *     (classifierEndpointRow). A bare `/llm/v1`, a `/llm/c/<row>` cloud door, an
 *     address no row of this instance stands for, or two candidate rows is not
 *     something this spawn can reach.
 * Anything else gives null (no classifier block) + the fixed log line, so
 * pi-lab fails closed as it does with no classifier: ask in a live chat,
 * refuse unattended. Never a `/llm/c/` URL: the classifier selection already
 * refuses a cloud model, and this rewrite must not find a cloud door.
 * The built URL must also still be a door PATH after normalisation: a row id
 * need not be a plain slug, and what the relay would refuse is dropped here
 * rather than handed to pi-lab as a dead URL.
 *
 * `onUnreachable` is the owner-notice seam (servers/shared/bot-classifier-bell.js,
 * wired by bridge.mjs): called once, synchronously, exactly where the drop is
 * logged. It is NEVER awaited and never fails the drop — a throwing seam is
 * swallowed and a rejected one is caught here (an unrejected rejection would
 * take the bridge process down).
 */
export function containedClassifierBlock(block, sel, { gatewayPort, rows = [], ownInstanceId = null, log = (l) => console.error(l), onUnreachable = null } = {}) {
  if (!block) return null;
  const providerId = sel && typeof sel.providerId === "string" && sel.providerId ? sel.providerId : null;
  const named = containedClassifierDoorId({ providerId, url: block.url, model: block.model, rows, ownInstanceId });
  if (named) {
    const url = providerDoorUrl(doorBaseFor(gatewayPort), named);
    try {
      if (isDoorPath(new URL(url).pathname)) {
        // An endpoint naming another host's door (or a raw row endpoint) is moved to THIS
        // gateway's door of that id: say so, since it changes the host the operator chose.
        if (!providerId && new URL(block.url).host !== `127.0.0.1:${gatewayPort}`) {
          log(CONTAINED_CLASSIFIER_HOST_MOVED);
        }
        return { ...block, url };
      }
    } catch { /* not a URL */ }
  }
  log(CONTAINED_CLASSIFIER_NO_DOOR);
  if (typeof onUnreachable === "function") {
    try {
      const pending = onUnreachable();
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch { /* the notice is best-effort: the drop and the spawn go on */ }
  }
  return null;
}

/** The consented cloud door entry for a row (the shape pi-models-sync writes),
 *  or null when the row is not one this box agreed to serve. */
function cloudDoorEntry(r, { gatewayPort, cloudTokenPath, consent, consentSalt }) {
  if (!r || typeof cloudTokenPath !== "string" || !cloudTokenPath) return null;
  if (!cloudDoorEligible(r)) return null;
  if (!OPENAI_TYPES.has(r.provider_type) && r.provider_type !== "anthropic") return null;
  const entry = consent && typeof consent === "object" && Object.hasOwn(consent, r.id) ? consent[r.id] : null;
  if (consentVerdict(r, entry, { salt: consentSalt }) !== "ok") return null;
  const models = modelEntries(r.models);
  if (!models.length) return null;
  const anthropic = r.provider_type === "anthropic";
  return {
    baseUrl: cloudDoorUrl(gatewayPort, r.id, r.provider_type),
    apiKey: "!cat " + shellQuote(cloudTokenPath),
    api: anthropic ? "anthropic-messages" : "openai-completions",
    models: anthropic ? models : models.map((m) => {
      const compat = piCompatFor(r.baseUrl, m.id);
      return compat ? { ...m, compat } : m;
    }),
  };
}

/**
 * Write the door-only agent dir for one contained spawn.
 *
 * @param {object} a
 * @param {string} a.piAgentDir       the operator's agent dir (settings/keybindings source)
 * @param {string} a.dir              the dir to fill (a fresh per-spawn dir)
 * @param {string[]} [a.providerIds]  the providers this spawn needs (pi ids: a row id, or crow-c-<row>)
 * @param {object[]} [a.rows]         this instance's providers rows (providerRowToObject shape). A row
 *   carrying `pinBase` (a LOCKED TURN whose kind requires containment: bridge.mjs pinSnapshotRows) has
 *   that pin written as the header of ITS provider-door entry (CONTAINED_PIN_HEADER).
 * @param {object|null} [a.consent]   dashboard_settings.llm_cloud_door_rows
 * @param {string|null} [a.consentSalt]
 * @param {number} a.gatewayPort      the spawner's own gateway port
 * @param {string|null} [a.cloudTokenPath]  <CROW_HOME>/llm-cloud-token (resolved here)
 * @param {string|null} [a.modelRolesFile]  the instance's role snapshot
 * @returns {{dir: string, missing: Array<{provider: string, reason: string}>, env: object, roleSnapshotPath: string|null, cloudTokenPath: string|null}}
 *   `missing` names every needed provider no door serves; `env` is the spawn
 *   env this dir needs (CROW_MODEL_ROLES_FILE inside the dir);
 *   `cloudTokenPath` is the resolved token file to bind, or null when no
 *   `/llm/c` entry was generated (nothing to read it then).
 */
export function buildContainedAgentDir({
  piAgentDir, dir, providerIds = [], rows = [], consent = null, consentSalt = null,
  gatewayPort, cloudTokenPath = null, modelRolesFile = null,
} = {}) {
  if (!dir) throw new Error("buildContainedAgentDir: dir is required");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const doorBase = doorBaseFor(gatewayPort);
  // Resolved once: the `!cat` apiKey and the caller's read-only bind must name
  // the same file, whether <CROW_HOME> (or the token) is reached through a
  // symlink or not.
  const tokenPath = cloudTokenFile(cloudTokenPath);
  const providers = {};
  const missing = [];
  const seen = new Set();
  for (const raw of Array.isArray(providerIds) ? providerIds : []) {
    if (typeof raw !== "string" || !raw || seen.has(raw)) continue;
    seen.add(raw);
    const asCloudEntry = raw.toLowerCase().startsWith(DOOR_ID_PREFIX);
    const row = asCloudEntry ? rowFor(rows, raw.slice(DOOR_ID_PREFIX.length)) : rowFor(rows, raw);
    const label = row ? row.id : raw;
    let entry = null;
    let key = null;
    if (asCloudEntry) {
      // pi was spawned as crow-c-<row>: only that id, and only as a door entry.
      if (row) { entry = cloudDoorEntry(row, { gatewayPort, cloudTokenPath: tokenPath, consent, consentSalt }); key = raw; }
    } else if (doorRow(row)) {
      const models = modelEntries(row.models);
      if (OPENAI_TYPES.has(row.provider_type) && models.length) {
        entry = { baseUrl: providerDoorUrl(doorBase, row.id), apiKey: "none", api: "openai-completions", models };
        key = row.id;
      }
    }
    if (!entry && row) {
      // A cloud row reaches a bot only as its consented crow-c-* entry, and pi
      // must then be spawned with that id.
      const doorId = doorEntryId(row.id);
      const cloud = cloudDoorEntry(row, { gatewayPort, cloudTokenPath: tokenPath, consent, consentSalt });
      if (cloud) { entry = cloud; key = doorId; }
    }
    if (!entry || !isContainedDoorUrl(entry.baseUrl, gatewayPort)) {
      missing.push({ provider: label, reason: "provider " + label + " has no door" });
      continue;
    }
    // A LOCKED TURN's judged endpoint: the pin rides the provider door entry's headers, and ONLY that
    // kind of entry can carry it (the gateway's /llm/c cloud door does not check a pin, so a pinned row
    // that resolves to a cloud-door entry is refused here rather than run unpinned — the spawn then
    // fails closed in wrapPiSpawn instead of dialling an endpoint nothing pinned).
    if (row && typeof row.pinBase === "string" && row.pinBase) {
      const atProviderDoor = typeof entry.baseUrl === "string" && entry.baseUrl.includes("/llm/p/");
      if (!atProviderDoor) {
        missing.push({ provider: label, reason: "provider " + label + " has no pinned door" });
        continue;
      }
      entry = { ...entry, headers: { ...(entry.headers || {}), [CONTAINED_PIN_HEADER]: row.pinBase } };
    }
    providers[key] = entry;
  }

  const write = (name, data) => {
    const p = join(dir, name);
    writeFileSync(p, data, { mode: 0o600 });
    chmodSync(p, 0o600);
    return p;
  };
  write("models.json", JSON.stringify({ providers, "$crowManaged": Object.keys(providers).sort() }, null, 2) + "\n");
  write("mcp.json", JSON.stringify({ mcpServers: {} }) + "\n");

  for (const f of AGENT_COPIED_FILES) {
    // statSync (follows), not lstatSync: a settings.json that is itself a
    // symlink is copied as its regular TARGET's content, so the generated dir
    // never holds a link out of itself and pi still loads the packages[] gate.
    copyRegular(join(piAgentDir || "", f), join(dir, f));
  }
  // Mount points only: pi_contain.mjs binds the operator's real subdirs (code,
  // prompts, pkg) read-only on top of them. No skills/ entry is created.
  for (const d of AGENT_RO_SUBDIRS) {
    try { if (lstatSync(join(piAgentDir || "", d)).isDirectory()) mkdirSync(join(dir, d), { mode: 0o700 }); } catch { /* absent */ }
  }

  // The role snapshot lives under <CROW_HOME>, which a contained spawn never
  // binds: the spawn env names a copy inside this dir instead.
  const roleSnapshotPath = join(dir, CONTAINED_ROLES_FILE);
  const copied = modelRolesFile && copyRegular(modelRolesFile, roleSnapshotPath) ? roleSnapshotPath : null;

  // Bind the cloud-door token only when a `/llm/c` entry really needs it.
  const usesCloudDoor = Object.values(providers).some((e) => typeof e.baseUrl === "string" && e.baseUrl.includes("/llm/c/"));
  return { dir, missing, env: { CROW_MODEL_ROLES_FILE: roleSnapshotPath }, roleSnapshotPath: copied,
    cloudTokenPath: usesCloudDoor ? tokenPath : null };
}