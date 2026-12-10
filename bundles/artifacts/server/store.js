// Crow Artifacts — artifacts, immutable versions, access and audit
// (spec §4.1–§4.3, §7.1, §7.4).
//
// Actors (resolved by mcp.js / the panel routes, never from user input):
//   { kind: "session" }            the operator (dashboard session or full local token)
//   { kind: "bot", id, thread, gateway }   a bot with a VERIFIED signature
//   { kind: "unattributed" }       anything else: sees nothing (fail closed)
import { randomBytes, createHash } from "node:crypto";
import { LIMITS } from "./limits.js";
import { renderVersion } from "./render.js";
import { appImport } from "./app-root.js";
// R2-H2: the OS-released cross-process lock (servers/shared/sqlite-lock.js).
const { withSqliteLock } = await appImport("servers/shared/sqlite-lock.js");
// The trust rule, shared with core (Task 4.5), plus lane B hole 1: `isTainted` / `isTitleTainted`
// are where CLEAN is decided, and clean needs the host record (servers/shared/artifact-trust-record.js)
// through this import-free seam. With no record installed in this process nothing can be proven, so
// every version and title reads tainted.
const { flagUntrusted, isTainted, isTitleTainted, filesDigest, sourceDigest } = await appImport("servers/shared/artifact-trust.js");
const { recordCleanTitle, recordCleanVersion, reportAnchorOf } = await appImport("servers/shared/artifact-trust-seam.js");
// #95 R3: positive owner identification. `isOwner` refuses every kind it does not know, so a
// connected session's `grant` actor (and every other non-owner kind) is never promoted to the
// operator by a "not a bot" default. `isGrant` is the connected session's own kind: it is scoped by
// the artifact's `shell_items` project (design §5), never by `created_by_bot`.
const { isOwner, isGrant } = await appImport("servers/research/actor.js");
// The ONE definition of "where an item started", run inside a grant's create transaction.
const { ensureItemStatement } = await appImport("servers/shared/shell-items.js");
// A report artifact drawn from a private boundary set is not something any bot or connected session is handed
// (servers/gateway/reports/layer-privacy.js: the re-judge, on the artifact's reports and their runs) unless the
// OWNER released exactly what it drew for that requester (`bot:<id>` / `grant:<id>`).
const {
  PRIVATE_LAYER_BOT_TEXT, PRIVATE_ONLY_PROJECT, PRIVATE_ONLY_PROJECT_TEXT,
  artifactPrivateLayerRefusal,
} = await appImport("servers/gateway/reports/layer-privacy.js");
const { DEST_BLOG, DEST_PUBLISH, botDestination, grantDestination } = await appImport(
  "servers/shared/private-layer-destinations.js");
// The private-layer RELEASE, asked through the import-free seam: `servers/gateway/reports/private-release.js`
// holds the MAC key (`token-mac.js`), so it can never sit on a bot-reachable load path. The seam answers
// `null` / `true` when no host half is installed in this process (a bundle's own harness, a bot's stdio
// child); see `publishPrivateGate` and `shownVersion` for why that is the safe direction here.
const { publishRefusal, privateReleaseInstalled, versionClear } = await appImport(
  "servers/shared/private-release-seam.js");
// The approved API wording for the owner's private-layer question (`private-layer-api-copy.js`, key-free).
const { PRIVATE_LAYER_CHOICE_TEXT } = await appImport("servers/gateway/reports/private-layer-api-copy.js");

/** The two refusal CODES go-live and the owner's page already use, spelled out here because the module that
 *  owns them (`private-release.js`) is host-only and cannot be imported from this file. `private_layer_choice`
 *  and `private_layer_public_link` are pinned against the host constants in
 *  `tests/artifact-publish-private-layer.test.js`. */
const PRIVATE_LAYER_CHOICE = "private_layer_choice";
const PRIVATE_LAYER_PUBLIC_LINK = "private_layer_public_link";

/**
 * The destination a VERIFIED actor asks as: `bot:<id>` or `grant:<id>`, or "" for the owner and anybody this
 * store does not admit. Never the request's own claim: the actor was resolved by the caller's admission chain.
 */
export function privateLayerDestinationOf(actor) {
  if (!actor || typeof actor !== "object") return "";
  if (isGrant(actor)) return grantDestination(actor.id);
  if (actor.kind === "bot" && actor.id) return botDestination(actor.id);
  return "";
}

const err = (code, message, extra) => Object.assign(new Error(message || code), { code }, extra || {});
const now = () => Date.now();

export function newArtifactId() { return "art_" + randomBytes(9).toString("base64url"); }

/**
 * The render options a save passes on: a FIXED list, never `...deps`.
 *
 * The one chart cap a save may name is `specsLimit` (render.js), and it is NOT read from `deps`: a
 * mount's render deps (`{ markdownBlocks, design }`, what the artifacts MCP tools and the panel routes
 * hand in) could otherwise carry it and widen the cap from a surface a bot reaches. Only
 * `addVersion`'s own input names it, and the reports bridge is its only caller (a dashboard's 40).
 */
function renderOptions(deps, extra = null) {
  return {
    markdownBlocks: deps.markdownBlocks,
    design: deps.design ?? null,
    houseStyle: deps.houseStyle ?? null,
    ...extra,
  };
}

export async function audit(db, { artifactId = null, actor, action, target = null, detail = null }) {
  await db.execute({
    sql: "INSERT INTO artifact_audit (artifact_id, actor_kind, actor_id, action, target, detail_json) VALUES (?,?,?,?,?,?)",
    args: [artifactId, actor?.kind || "system", actor?.id || null, action, target, detail == null ? null : JSON.stringify(detail).slice(0, 4000)],
  });
}

export async function getArtifact(db, id) {
  const { rows } = await db.execute({ sql: "SELECT * FROM artifacts WHERE id=? AND deleted_at IS NULL", args: [String(id)] });
  return rows[0] || null;
}

/* ── #95: the connected session's scope is its project's `shell_items` filing ────────────────
 *
 * Design §5, lane B's 12-02 ruling: `shell_items` IS the project link for an artifact (no new
 * column, no migration). A `grant` actor sees, edits and lists exactly the artifacts whose
 * `shell_items` row names its project, checked AT REQUEST TIME — never a stored field on the
 * artifact, which a bot could write. A row that is missing, NULL-filed, or names a project that is
 * gone, archived or a learner profile is NOT this grant's: it reads as not found, the same answer a
 * missing id gets, so there is no existence oracle.
 */
const GRANT_ACTIVE_PROJECT = `p.archived_at IS NULL AND (p.status IS NULL OR p.status <> 'archived')
    AND (p.type IS NULL OR p.type <> 'learner_profile')`;
const GRANT_FILED = `shell_items s JOIN project_spaces p ON p.id = s.project_id AND ${GRANT_ACTIVE_PROJECT}`;

/** The project a grant actor is scoped to (a positive integer), or null when its record carries none. */
export function grantProjectOf(actor) {
  const id = Number(actor?.projectId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Does this artifact belong to the grant's project (`shell_items` filing only)? The ACCESS rule, without the
 * private-layer judgement — a caller that must know "could this actor reach it at all" asks this first
 * (round 3, item 2: access first, then the private-layer answer).
 */
async function grantHasArtifact(db, actor, artifactId) {
  const projectId = grantProjectOf(actor);
  if (projectId == null) return false;
  try {
    const { rows } = await db.execute({
      sql: `SELECT 1 AS n FROM ${GRANT_FILED}
             WHERE s.item_kind = 'artifact' AND s.item_ref = ? AND s.project_id = ? LIMIT 1`,
      args: [String(artifactId), projectId],
    });
    return rows.length > 0;
  } catch {
    return false;
  }
}

/**
 * Does this artifact belong to the grant's project, AND is it not a report artifact a private map layer keeps
 * in the owner's hands? A REPORT artifact drawn from a private boundary set answers NO as well, whatever
 * project it is filed in: the set's receipt allows it in the owner's own household reports and nowhere else,
 * and a connected session is not the owner.
 */
export async function grantSeesArtifact(db, actor, artifactId) {
  if (!(await grantHasArtifact(db, actor, artifactId))) return false;
  try {
    return !(await artifactPrivateLayerRefusal(db, artifactId, {
      nonOwner: true, destination: grantDestination(actor.id),
    }));
  } catch {
    return false;
  }
}

/**
 * Is this artifact a report's whose drawn map keeps it in the owner's hands? ONE question, asked by every
 * non-owner path (a bot's access, a connected session's scope, a list, a find), so a get and a list never
 * disagree. Fail closed: a check that throws (or an artifact id that cannot be read) counts as private.
 *
 * `nonOwner` is passed on, with the REQUESTER the caller verified (`bot:<id>` / `grant:<id>`): such a reader
 * also needs every version to be accounted for by a seal that verifies, and needs the owner's release for
 * exactly what it drew, so deleting the map row or forging the record refuses instead of opening
 * (`layer-privacy.js`).
 */
export async function privateLayerRefused(db, artifactId, destination = "") {
  try {
    return !!(await artifactPrivateLayerRefusal(db, artifactId, { nonOwner: true, destination }));
  } catch {
    return true;
  }
}

/**
 * The private-layer refusal for one artifact read by one actor, as the code and static sentence a caller may
 * put on its wire: `null` when nothing refuses it. `private_layer` carries the approved AI-facing sentence
 * (string 6), and `private_only_project` the approved private-only sentence (string 10).
 *
 * @param {object} db
 * @param {object} actor
 * @param {string} artifactId
 * @returns {Promise<{code: string, message: string}|null>}
 */
export async function privateLayerRefusalOf(db, actor, artifactId) {
  const destination = privateLayerDestinationOf(actor);
  let refused;
  try {
    refused = await artifactPrivateLayerRefusal(db, artifactId, { nonOwner: true, destination });
  } catch {
    refused = "private_layer";
  }
  if (!refused) return null;
  if (refused === PRIVATE_ONLY_PROJECT) return { code: PRIVATE_ONLY_PROJECT, message: PRIVATE_ONLY_PROJECT_TEXT };
  // The CODE stays the established not-found (no existence oracle, and the tools' and the bridge's existing
  // contract), while the MESSAGE is the approved AI-facing sentence the owner's question deserves.
  return { code: "not_found", message: PRIVATE_LAYER_BOT_TEXT };
}

/**
 * The rows of a non-owner's own query it may still see: every row EXCEPT a report artifact whose versions
 * came from a run (or a recipe) that names a private boundary set. A row the check cannot judge is withheld
 * (the helper answers a refusal code for anything it cannot prove), so a list and a get never disagree.
 */
export async function withholdPrivateLayerArtifacts(db, rows, destination = "") {
  const kept = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!(await privateLayerRefused(db, row && row.id, destination))) kept.push(row);
  }
  return kept;
}

/**
 * The grant's title search, as one statement: the same `shell_items` project rule as get/list, and
 * the same "no tainted titles" rule a bot's search has (substring probing would read outside text
 * one bit at a time). `null` when the grant names no usable project, so the caller answers "no such
 * artifact" rather than searching everything.
 */
export function grantTitleSearchStatement(actor, like, limit = 11) {
  const projectId = grantProjectOf(actor);
  if (projectId == null) return null;
  return {
    sql: `SELECT a.* FROM artifacts a
            JOIN shell_items s ON s.item_ref = a.id AND s.item_kind = 'artifact'
            JOIN project_spaces p ON p.id = s.project_id AND ${GRANT_ACTIVE_PROJECT}
           WHERE a.deleted_at IS NULL AND s.project_id = ? AND a.received = 0 AND a.title_tainted = 0
             AND lower(a.title) LIKE ? ESCAPE '\\'
           ORDER BY a.updated_at DESC LIMIT ?`,
    args: [projectId, like, limit],
  };
}

/**
 * ACCESS, WITHOUT the private-layer part: may this actor reach this artifact AT ALL on its own rules (the
 * owner; a connected session's `shell_items` project with the artifact outside the private layer; a bot
 * that made it or was granted it)? This is the check that runs FIRST — an artifact the actor could not
 * otherwise reach answers exactly like a missing id, with no ask recorded and no notice rung.
 */
export async function canAccessIgnoringPrivateLayer(db, actor, art) {
  if (!art || !actor) return false;
  if (isOwner(actor)) return true;
  // A received artifact stays the owner's: a grant never sees one, the same conservative rule a bot
  // already has (`flagUntrusted`). A received row in the grant's project would otherwise be editable
  // by a connected session that never received it.
  if (isGrant(actor)) return !flagUntrusted(art.received) && grantHasArtifact(db, actor, art.id);
  if (actor.kind !== "bot" || !actor.id) return false;
  if (flagUntrusted(art.received)) return false;   // received, or unknown → no bot access
  if (art.created_by_bot === actor.id) return true;
  const { rows } = await db.execute({ sql: "SELECT 1 FROM artifact_bot_access WHERE artifact_id=? AND bot_id=?", args: [art.id, actor.id] });
  return rows.length > 0;
}

/** H6: operator sees everything; a connected session sees what is filed in ITS project; a verified
 *  bot sees what it made or what was explicitly shared with it, never received artifacts; nobody
 *  else sees anything.
 *
 *  A report artifact drawn from a PRIVATE boundary set is the owner's alone, for EVERY caller this admits
 *  (fix round 3): the access a bot or a connected session already holds — a `artifact_bot_access` row, the
 *  creator's own artifact, a `shell_items` filing — is refused while the set stays private, and comes back
 *  when the owner removes the private layer. Nothing is deleted: the grant row stays, the refusal is made
 *  at each read. A check that cannot answer refuses (fail closed).
 *
 *  `canAccessIgnoringPrivateLayer` is the access half on its own: `requireAccess` asks that first, so an
 *  actor with no access gets the plain not-found and the owner is never told it asked (round 3, item 2). */
export async function canAccess(db, actor, art) {
  if (!(await canAccessIgnoringPrivateLayer(db, actor, art))) return false;
  if (isOwner(actor)) return true;
  return !(await privateLayerRefused(db, art.id, privateLayerDestinationOf(actor)));
}

export async function requireAccess(db, actor, id) {
  const art = await getArtifact(db, id);
  // ACCESS FIRST (round 3, item 2): missing, someone else's and "filed in another project" all answer the
  // SAME not_found, and nothing is asked or rung for a caller that could not reach the artifact anyway.
  if (!art || !(await canAccessIgnoringPrivateLayer(db, actor, art))) throw err("not_found", "no such artifact");
  // Only an actor that would otherwise have access gets the private-layer answer, and it is SAID: the
  // requester is answered the approved AI-facing sentence (string 6), because the question was already put to
  // the owner and a bot that cannot see why would just retry.
  if (!isOwner(actor)) {
    const refusal = await privateLayerRefusalOf(db, actor, art.id);
    if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.code });
  }
  return art;
}

export async function listArtifacts(db, actor, { limit = 50 } = {}) {
  if (isOwner(actor)) {
    return (await db.execute({ sql: "SELECT * FROM artifacts WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?", args: [limit] })).rows;
  }
  // #95: a grant lists exactly what it may get — the same `shell_items` project rule, in one query, minus
  // the report artifacts a private boundary set keeps out of a connected session's hands.
  if (isGrant(actor)) {
    const projectId = grantProjectOf(actor);
    if (projectId == null) return [];
    let rows = [];
    try {
      rows = (await db.execute({
        sql: `SELECT a.* FROM artifacts a
                JOIN shell_items s ON s.item_ref = a.id AND s.item_kind = 'artifact'
                JOIN project_spaces p ON p.id = s.project_id AND ${GRANT_ACTIVE_PROJECT}
               WHERE a.deleted_at IS NULL AND s.project_id = ? AND a.received = 0
               ORDER BY a.updated_at DESC LIMIT ?`,
        args: [projectId, limit],
      })).rows;
    } catch {
      return [];
    }
    return withholdPrivateLayerArtifacts(db, rows, privateLayerDestinationOf(actor));
  }
  if (actor?.kind !== "bot" || !actor.id) return [];
  const rows = (await db.execute({
    sql: "SELECT * FROM artifacts WHERE deleted_at IS NULL AND received=0 AND (created_by_bot=? OR id IN (SELECT artifact_id FROM artifact_bot_access WHERE bot_id=?)) ORDER BY updated_at DESC LIMIT ?",
    args: [actor.id, actor.id, limit],
  })).rows;
  // Fix round 3: a bot's list never names a report artifact a private boundary set keeps out of its hands,
  // whatever grant or creator claim it holds — the same withholding `artifact_get`/`artifact_find` apply.
  return withholdPrivateLayerArtifacts(db, rows, privateLayerDestinationOf(actor));
}

/**
 * One writer at a time per process (spec §4.3 quota): the quota check, the
 * blob writes and the version row happen inside this lock, so two concurrent
 * writes cannot both pass a check meant for one. The MCP mount and the panel
 * routes live in the same gateway process and share this module.
 */
let chain = Promise.resolve();
export function withWriteLock(fn, blobs = null) {
  const inner = blobs && blobs.lockPath ? () => withSqliteLock(blobs.lockPath, fn) : fn;
  const run = chain.then(inner, inner);
  chain = run.catch(() => {});
  return run;
}

/** REAL usage: bytes of objects on disk (decoded, deduplicated, every version,
 *  orphans included until GC) plus the source copies held in the DB. Never a
 *  size a client declared. */
export async function instanceUsage(db, blobs) {
  const src = Number((await db.execute({ sql: "SELECT COALESCE(SUM(length(CAST(source_json AS BLOB))),0) AS n FROM artifact_versions", args: [] })).rows[0].n);
  return (blobs ? await blobs.usage() : 0) + src;
}

/** Plan the files WITHOUT writing: keys, sizes, and how many bytes are new. */
async function planFiles(blobs, files, sourceJson) {
  if (files.length > LIMITS.filesPerVersion) throw err("too_many_files", `over ${LIMITS.filesPerVersion} files`);
  const size = files.reduce((n, f) => n + f.body.length, 0) + Buffer.byteLength(sourceJson);
  if (size > LIMITS.versionBytes) throw err("too_large", `version is ${size} bytes; the cap is ${LIMITS.versionBytes}`);
  const manifest = files.map((f) => ({ path: f.path, key: blobs.keyOf(f.body), contentType: f.contentType, size: f.body.length, body: f.body }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const seen = new Set();
  let newBytes = Buffer.byteLength(sourceJson);
  for (const m of manifest) if (!seen.has(m.key) && !(await blobs.has(m.key))) { seen.add(m.key); newBytes += m.size; }
  const contentHash = createHash("sha256").update(JSON.stringify(manifest.map((m) => [m.path, m.key, m.contentType]))).digest("hex");
  return { manifest, size, newBytes, contentHash };
}
async function writePlanned(blobs, plan, db) {
  // R3-M3: never write into a store that is not this database's (first use
  // of an empty store claims it).
  if (db) { const m = await storeMatches(db, blobs); if (!m.ok) throw err("store_mismatch", `artifact store does not belong to this database: ${m.reason}`); }
  for (const m of plan.manifest) await blobs.put(m.body);
  return plan.manifest.map(({ body, ...rest }) => rest);
}

/** Every object key any version row references. */
async function liveKeys(db) {
  const { rows } = await db.execute({ sql: "SELECT files_json FROM artifact_versions", args: [] });
  const live = new Set();
  for (const r of rows) for (const f of JSON.parse(r.files_json)) live.add(f.key);
  return { live, rows: rows.length };
}

/**
 * R3-M3: is this blob store the one this DB describes? The DB holds a
 * store_id (artifact_store_meta); the store holds a marker file. A missing
 * marker is written only when the store is EMPTY (first use). Anything else —
 * no DB id, a different marker, a marker-less store that already has objects —
 * is a mismatch, and nothing is deleted.
 */
export async function storeMatches(db, blobs) {
  const r = (await db.execute({ sql: "SELECT value FROM artifact_store_meta WHERE key='store_id'", args: [] })).rows[0];
  const dbId = r && r.value;
  if (!dbId || !blobs.readMarker) return { ok: false, reason: "no store id" };
  const marker = await blobs.readMarker();
  if (!marker) {
    if ((await blobs.keys()).length) return { ok: false, reason: "store has objects but no marker" };
    try { await blobs.writeMarker(dbId); } catch { return { ok: false, reason: "marker write failed" }; }
    return { ok: true };
  }
  return marker === dbId ? { ok: true } : { ok: false, reason: "marker does not match this database" };
}

/** Targeted: delete exactly these keys if no version references them now
 *  (after a prune, a drop or a failed insert released them). */
export async function gcKeys(db, blobs, keys) {
  if (!keys || !keys.length) return 0;
  if (!(await storeMatches(db, blobs)).ok) return 0;
  const { live } = await liveKeys(db);
  let n = 0;
  for (const k of new Set(keys)) if (!live.has(k)) { await blobs.del(k); n++; }
  return n;
}

/**
 * Full reclaim of unreferenced objects (the sweep). Refuses — deleting
 * nothing and reporting why — when the store does not match the DB, when the
 * DB has no versions but the store has objects, or when the dry-run count
 * looks like a mismatch (more than `maxOrphans`, or more than `maxFraction`
 * of a store of at least 20 objects). Objects younger than `minAgeMs` are
 * never deleted.
 */
export async function gcBlobs(db, blobs, { minAgeMs = 10 * 60 * 1000, maxOrphans = 200, maxFraction = 0.5, now = Date.now(), log = (m) => console.warn(m) } = {}) {
  const match = await storeMatches(db, blobs);
  if (!match.ok) { log(`[artifacts] reclaim refused: ${match.reason}`); return { deleted: 0, refused: match.reason }; }
  const { live, rows } = await liveKeys(db);
  const all = await blobs.keys();
  if (rows === 0 && all.length) { log("[artifacts] reclaim refused: the database has no versions but the store has objects"); return { deleted: 0, refused: "empty database" }; }
  const orphans = [];
  for (const k of all) if (!live.has(k)) { const m = await blobs.mtimeOf(k); if (m != null && now - m >= minAgeMs) orphans.push(k); }
  if (orphans.length > maxOrphans || (all.length >= 20 && orphans.length > maxFraction * all.length)) {
    log(`[artifacts] reclaim refused: ${orphans.length} of ${all.length} objects look orphaned — a store/database mismatch is more likely than real orphans`);
    return { deleted: 0, refused: "too many orphans", count: orphans.length };
  }
  if (orphans.length) log(`[artifacts] reclaim: deleting ${orphans.length} unreferenced object(s)`);
  for (const k of orphans) await blobs.del(k);
  return { deleted: orphans.length };
}

/**
 * R2-M2: crash-safe accounting. Under the write lock: delete objects no
 * version references (stored before a crash, never recorded) and temp files
 * older than `tmpMaxAgeMs` (a crash inside put()). Run at mount start and by
 * the sweep. Nothing a live writer holds can be touched: writers hold the lock.
 */
export async function reconcileBlobs(db, blobs, { tmpMaxAgeMs = 5 * 60 * 1000, now = Date.now(), ...gc } = {}) {
  return withWriteLock(async () => {
    const g = await gcBlobs(db, blobs, { now, ...gc });
    const objects = g.deleted;
    if (g.refused) return { objects: 0, temps: 0, refused: g.refused };
    let temps = 0;
    if (blobs.tmpFiles) for (const f of await blobs.tmpFiles()) if (now - f.mtimeMs > tmpMaxAgeMs) { await blobs.delTmp(f.name); temps++; }
    return { objects, temps };
  }, blobs);
}

/** §4.3: a full quota BLOCKS (never deletes) and says what holds the space. */
async function assertQuota(db, blobs, extra) {
  const used = await instanceUsage(db, blobs);
  if (used + extra <= LIMITS.instanceBytes) return;
  const { rows } = await db.execute({ sql: "SELECT id, title, published_version, published_mode FROM artifacts WHERE deleted_at IS NULL AND (published_version IS NOT NULL OR published_mode IS NOT NULL)", args: [] });
  throw err("quota_full", `artifact storage is full (${used} of ${LIMITS.instanceBytes} bytes)`, { holders: rows.map((r) => ({ id: r.id, title: r.title, published_version: r.published_version, published_mode: r.published_mode ?? null })) });
}

export async function createArtifact(db, blobs, { title, type, source, actor, changeNote = null, origin = {}, untrusted = false }, deps = {}) {
  // #95: a connected session's grant may create — filed into ITS project in the create's own
  // transaction (below), and only there. An owner or a verified bot create exactly as before.
  const grantProject = isGrant(actor) ? grantProjectOf(actor) : null;
  if (!actor || (!isOwner(actor) && !(actor.kind === "bot" && actor.id) && grantProject == null)) throw err("forbidden", "an attributed caller is required");
  const t = String(title || "").trim().slice(0, LIMITS.titleChars);
  if (!t) throw err("bad_request", "title required");
  const rendered = await renderVersion(type, source, renderOptions(deps));
  const sourceJson = JSON.stringify(source);
  const bot = actor.kind === "bot" ? actor.id : null;
  return withWriteLock(async () => {
  const plan = await planFiles(blobs, rendered.files, sourceJson);
  // Review M10: a client that timed out and retried must not make a second
  // artifact. Only for a bot in a real chat (a thread): that is where MCP
  // retries happen. Nothing is written and no card frame is sent.
  if (bot && actor.thread) {
    const dup = (await db.execute({
      sql: `SELECT a.id FROM artifacts a JOIN artifact_versions v ON v.artifact_id=a.id AND v.n=1
            WHERE a.created_by_bot=? AND a.origin_session IS ? AND a.title=? AND a.type=? AND v.content_hash=?
              AND a.deleted_at IS NULL AND a.created_at > datetime('now','-10 minutes') ORDER BY a.created_at DESC LIMIT 1`,
      args: [bot, origin.session || actor.thread || null, t, type, plan.contentHash],
    })).rows[0];
    if (dup) return { id: dup.id, versionN: 1, design: rendered.design || null, duplicate: true };
  }
  await assertQuota(db, blobs, plan.newBytes);
  const manifest = await writePlanned(blobs, plan, db);
  const { size, contentHash } = plan;
  // The exact manifest text the row stores, and whose digest the host record binds (lane B hole 1).
  const filesJson = JSON.stringify(manifest);
  const id = newArtifactId();
  // M3/B6 (plan PR-3 Task 3.2): the origin link rides the SAME batch as the
  // artifact row — bound to the signed actor's OWN thread (never
  // origin.session) and only for a Perch actor (a channel or job turn's
  // thread can never receive a card or a Send).
  const linkOrigin = bot && actor.gateway === "perch" && actor.thread ? [{ sql: "INSERT INTO artifact_links (artifact_id,bot_id,thread_id,linked_by) VALUES (?,?,?,'origin')", args: [id, bot, String(actor.thread)] }] : [];
  // #95: the SAME transaction files the artifact into the grant's project — `ensureItem`'s own
  // statement, so "where an item started" keeps ONE definition — and then RE-READS the row. A grant
  // create lands only when that row is ITS project, so a bot that pre-planted a `shell_items` row for
  // a predicted id (the ids are 9 random bytes, `art_…`) cannot push the artifact into another
  // project, and a NULL-filed row is not accepted either (design §5).
  const statements = [
    { sql: "INSERT INTO artifacts (id,title,type,created_by_bot,origin_session,origin_card,current_version,title_tainted,received) VALUES (?,?,?,?,?,?,1,?,0)", args: [id, t, type, bot, origin.session || actor.thread || null, origin.card || null, untrusted ? 1 : 0] },
    ...linkOrigin,
    ...(grantProject == null ? [] : [ensureItemStatement("artifact", id, { projectId: grantProject, setBy: "origin" })]),
    { sql: "INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,made_by_bot,change_note,anchor_map_json,untrusted_input) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [id, 1, "current", filesJson, sourceJson, size, contentHash, bot ? "bot" : "user", bot, changeNote ? String(changeNote).slice(0, LIMITS.changeNoteChars) : null, rendered.anchorMap ? JSON.stringify(rendered.anchorMap) : null, untrusted ? 1 : 0] },
  ];
  try {
    if (grantProject == null) await db.batch(statements);
    else await commitGrantCreate(db, statements, id, grantProject);
  } catch (e) { await gcKeys(db, blobs, manifest.map((m) => m.key)); throw e; }
  await audit(db, { artifactId: id, actor, action: "create", target: "v1" });
  // Lane B hole 1: the host record is the POSITIVE proof that v1 (and a clean title) is clean. It is
  // written after the commit, so a create that rolled back leaves no proof; if it cannot be written,
  // this version simply reads tainted (fail closed).
  if (!untrusted) {
    // The stored SOURCE is part of the proof too (`sourceDigest`): History's restore replays it.
    recordCleanVersion(id, 1, contentHash, "save", filesDigest(filesJson), sourceDigest(sourceJson));
    recordCleanTitle(id, t);
  }
  return { id, versionN: 1, design: rendered.design || null };
  }, blobs);
}

/**
 * #95: run a grant's create as ONE transaction and keep it only when the `shell_items` row it
 * re-reads is the grant's project. The filing (`INSERT OR IGNORE`, `ensureItem`'s statement) never
 * overrides a row that is already there, so the re-read is what decides: a row pre-planted for this
 * id in another project — or with no project at all — throws, and the whole create (artifact,
 * versions, blobs aside) rolls back with it.
 *
 * `runTransaction` is the client's read→compare→write unit (`servers/db.js`: one synchronous
 * callback on one connection, no `await` inside). A client without it cannot prove the filing, so a
 * grant create is refused rather than filed unverified.
 */
async function commitGrantCreate(db, statements, id, grantProject) {
  if (typeof db.runTransaction !== "function") throw err("forbidden", "this store cannot file a connected session's artifact");
  try {
    await db.runTransaction((run) => {
      for (const statement of statements) run({ sql: statement.sql, args: statement.args });
      const row = run({ sql: "SELECT project_id FROM shell_items WHERE item_kind = 'artifact' AND item_ref = ?", args: [String(id)] }).rows[0];
      const filed = row && row.project_id != null ? Number(row.project_id) : null;
      if (filed !== grantProject) throw err("project_filed_elsewhere", "that artifact id is already filed in another project");
      return null;
    });
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) throw err("not_migrated", "this Crow is waiting for the project filing table, so it cannot file an artifact yet");
    throw e;
  }
}

// flagUntrusted (only an explicit 0 is clean), isTainted (a version: the columns may taint it, and
// only the host record may make it clean) and isTitleTainted (the same, for a title) live in core, so
// Make's previews apply the same rule: servers/shared/artifact-trust.js. Re-exported here for the
// bundle's modules.
export { flagUntrusted, isTainted, isTitleTainted };

/**
 * The owner's explicit approval (the Publish/approve action): the ONLY thing
 *  that clears taint. Audited. The host record is written here (cleared_by "approve"), which is
 *  what makes the version read clean afterwards — the column alone proves nothing.
 *
 * REV 3: THE APPROVE BINDS WHAT THE OWNER SAW. The panel posts the version's `content_hash` and the
 * digest of its file manifest as it displayed them (`contentHash` / `filesSha256`). When both match
 * the live row, THOSE values are what the record proves (`cleared_by: "approve"`) and the row's own
 * `untrusted_input`/`trust_cleared_at` are set to the approved state — whether or not the guarded
 * UPDATE below changed a row, so a version a bot already forged clean can still be approved for real.
 * An `n === 1` approve also carries the title's sha256 (`titleSha256`) and clears the title ONLY when
 * it matches the live title; without it the version is approved and the title stays tainted.
 * A caller that posts a binding which no longer matches the row is refused (`stale`: the panel's own
 * existing "the bot changed meanwhile; reload and try again" — no new owner-facing words) and NOTHING
 * is recorded — not the version, not the title. A caller that posts
 * no binding at all (the owner's own tooling and tests) keeps the legacy behaviour: the live row is
 * re-read after the UPDATE and that is what is recorded.
 *
 * REV 6: THE SOURCE IS PART OF THE BINDING. A version's `source_json` is what History's restore
 * REPLAYS into a new clean version, so the record proves its digest too: `sourceSha256` is
 * `sourceDigest(source_json)` as the page showed it. Supplied and different from the live row's → the
 * same `stale` refusal, nothing recorded.
 *
 * REV 7: ALL THREE OR NONE. A caller that gives ANY binding field is giving a binding, so it must give
 * all three: `contentHash`, `filesSha256` AND `sourceSha256` (a missing or non-string one is the same
 * `stale` refusal). Only a direct store call with NO binding at all (the owner's own tooling and tests)
 * keeps the legacy path, which re-reads the live row after the UPDATE and records that. The digest
 * recorded is always the LIVE row's, so an approval proves the bytes the row holds at that moment.
 */
export async function approveVersion(db, { artifactId, n, actor, contentHash = null, filesSha256 = null, titleSha256 = null, sourceSha256 = null }) {
  if (!isOwner(actor)) throw err("forbidden", "only the owner approves a version");
  const nn = Number(n);
  const live = (await db.execute({ sql: "SELECT content_hash, files_json, source_json FROM artifact_versions WHERE artifact_id=? AND n=?", args: [artifactId, nn] })).rows[0];
  const bound = contentHash != null || filesSha256 != null || sourceSha256 != null;
  const liveFiles = live ? filesDigest(live.files_json) : null;
  const liveSource = live ? sourceDigest(live.source_json) : null;
  if (bound) {
    const sameHash = !!live && typeof contentHash === "string" && String(live.content_hash).toLowerCase() === contentHash.toLowerCase();
    const sameFiles = !!live && typeof filesSha256 === "string" && liveFiles != null && liveFiles === filesSha256.toLowerCase();
    // All three halves are required once ANY is given (rev 7): a source digest that is absent or not a
    // string is no longer "the caller left it out", it is an incomplete binding and is refused.
    const sameSource = !!live && typeof sourceSha256 === "string" && liveSource != null && liveSource === sourceSha256.toLowerCase();
    if (!sameHash || !sameFiles || !sameSource) throw err("stale", "the bot changed meanwhile; reload and try again");
  }
  const r = await db.execute({ sql: "UPDATE artifact_versions SET trust_cleared_at=datetime('now') WHERE artifact_id=? AND n=? AND (untrusted_input IS NULL OR untrusted_input<>0) AND trust_cleared_at IS NULL", args: [artifactId, nn] });
  let approved = Number(r.rowsAffected) === 1;
  // Lane B hole 1: the approval is the proof, and it covers THIS version's bytes.
  if (bound) {
    // The columns are set to the approved state as well (this also clears a row a bot had already
    // written as clean: the proof below is what makes it CLEAN, the columns only stop tainting it).
    const clear = await db.execute({
      sql: "UPDATE artifact_versions SET untrusted_input=0, trust_cleared_at=COALESCE(trust_cleared_at, datetime('now')) WHERE artifact_id=? AND n=?",
      args: [artifactId, nn],
    });
    if (Number(clear.rowsAffected) === 1) approved = true;
    recordCleanVersion(artifactId, nn, String(live.content_hash), "approve", liveFiles, liveSource);
  } else if (live) {
    recordCleanVersion(artifactId, nn, live.content_hash, "approve", liveFiles, liveSource);
  }
  if (approved) await audit(db, { artifactId, actor, action: "approve", target: `v${n}` });
  // Rev 3b: v1 carries the title, so an approval of v1 may clear it — but only when the request also
  // carries the title digest the page SHOWED and it still matches the live title. A missing or stale
  // title digest records nothing: the title stays tainted (the version approval above stands, they are
  // separate proofs). A DIRECT store call with no binding at all keeps the legacy behaviour (the
  // owner's own tooling and tests), exactly like the no-binding version path above.
  if (nn === 1) {
    const art = (await db.execute({ sql: "SELECT title FROM artifacts WHERE id=?", args: [artifactId] })).rows[0];
    const titleShown = !bound
      || (!!art && typeof titleSha256 === "string" && titleDigestOf(art.title) === titleSha256.toLowerCase());
    if (titleShown && art) {
      await db.execute({ sql: "UPDATE artifacts SET title_tainted=0 WHERE id=?", args: [artifactId] });
      recordCleanTitle(artifactId, art.title);
    }
  }
  return { approved };
}

/** The title digest the owner's Approve binds (the same sha256 the host record stores). */
const titleDigestOf = (title) => createHash("sha256").update(String(title), "utf8").digest("hex");

/**
 * A new version (§4.2, §7.4). Compare-and-set: when `baseVersion` is given and
 * the artifact's current version has moved, the result is stored PROPOSED and
 * the owner chooses. `untrusted` marks a version made by a round that held
 * non-owner text (§7.3). A version appears only once all its files are stored.
 *
 * `extraStatements(n) => [{sql, args}]` (optional, last input) lets the caller
 * write its OWN row in the SAME `db.batch`: the reports bridge records which
 * run produced version n, and that row must exist exactly when the version
 * does. It cannot be done from outside: `withWriteLock` is a non-reentrant
 * promise chain that addVersion already takes, so a caller cannot hold the
 * lock around it (calling in from inside deadlocks), and writing after it
 * returns leaves a window where a crash leaves a version with no row. The
 * statements ride the batch, so a failing one rolls the version back with it
 * (no version row, current_version unchanged, and the blobs written for it are
 * garbage-collected by the catch path below). A plain `{sql, args}` object.
 * The callback is called BEFORE the batch, so a callback that throws would
 * otherwise leave the objects it never referenced: that throw is caught here
 * too, the same `gcKeys` cleanup runs, and the error is rethrown as it came —
 * no version, no caller row, no orphan blob.
 *
 * `specsLimit` (optional) is the ONE chart cap a save may name (render.js), clamped by the renderer to
 * `MAX_SPECS_PER_VERSION`; the reports bridge is the only caller that sets it, and only for a dashboard
 * run. `deps` cannot carry it: the render options are built from a fixed list (`renderOptions`).
 */
export async function addVersion(db, blobs, { artifactId, source, actor, baseVersion = null, roundId = null, madeBy = null, changeNote = null, untrusted = false, proposedReason = null, extraStatements = null, specsLimit = null }, deps = {}) {
  const art = await requireAccess(db, actor, artifactId);
  if (flagUntrusted(art.received)) throw err("forbidden", "a received artifact cannot be edited");
  // Review M10: an unchanged spec reuses the base version's render.
  const priorRenders = await priorRendersFor(db, blobs, artifactId, baseVersion != null ? Number(baseVersion) : Number(art.current_version));
  const rendered = await renderVersion(art.type, source, renderOptions(deps, { priorRenders, specsLimit }));
  const sourceJson = JSON.stringify(source);
  const bot = actor.kind === "bot" ? actor.id : null;
  return withWriteLock(async () => {
  const plan = await planFiles(blobs, rendered.files, sourceJson);
  // Review M10 + ruling F11: a client retry returns the current version when
  // it has the same content, was made by the same bot under the SAME round
  // (or both under none) and is under 10 minutes old. A different round id is
  // never swallowed: that round's update must do its own bookkeeping.
  if (bot && actor.thread) {
    const cur = (await db.execute({
      sql: `SELECT v.artifact_id, v.n, v.content_hash, v.files_json, v.source_json, v.made_by_bot, v.untrusted_input, v.trust_cleared_at, (v.created_at > datetime('now','-10 minutes')) AS recent
            FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id AND a.current_version=v.n
            WHERE v.artifact_id=? AND v.round_id IS ?`,
      args: [artifactId, roundId == null ? null : Number(roundId)],
    })).rows[0];
    if (cur && cur.content_hash === plan.contentHash && cur.made_by_bot === bot && Number(cur.recent) === 1) {
      return { n: Number(cur.n), state: "current", anchorMap: rendered.anchorMap, untrusted: isTainted(cur), design: rendered.design || null, duplicate: true };
    }
  }
  await assertQuota(db, blobs, plan.newBytes);
  const manifest = await writePlanned(blobs, plan, db);
  const { size, contentHash } = plan;
  // Number and CAS inside one transaction (better-sqlite3 batch).
  for (let attempt = 0; attempt < 3; attempt++) {
    const { rows } = await db.execute({ sql: "SELECT COALESCE(MAX(n),0)+1 AS n, (SELECT current_version FROM artifacts WHERE id=?) AS cur FROM artifact_versions WHERE artifact_id=?", args: [artifactId, artifactId] });
    const n = Number(rows[0].n), cur = Number(rows[0].cur);
    const stale = baseVersion != null && Number(baseVersion) !== cur;
    const state = stale || proposedReason ? "proposed" : "current";
    // Taint is INHERITED (§7.3): a version derived from a tainted one — by a
    // later round, an owner edit, a hand-off, a revert — stays tainted until
    // the owner approves it. Both the declared base and the current version
    // count, since the author may have read either.
    const derivedFrom = baseVersion != null ? Number(baseVersion) : cur;
    // Lane B hole 1: a parent is clean only if its columns say so AND the host record proves that
    // exact version, so the identity columns ride this read (an unproven parent taints the child).
    const parents = (await db.execute({ sql: "SELECT artifact_id, n, content_hash, files_json, source_json, untrusted_input, trust_cleared_at FROM artifact_versions WHERE artifact_id=? AND n IN (?,?)", args: [artifactId, derivedFrom, cur] })).rows;
    const tainted = untrusted || parents.some(isTainted);
    // The exact manifest text the row stores, also handed back to the caller (the reports bridge seals
    // it), so nobody has to read the row back to learn what was written.
    const filesJson = JSON.stringify(manifest);
    const stmts = [
      { sql: "INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,made_by_bot,round_id,untrusted_input,derived_from,change_note,anchor_map_json,proposed_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        args: [artifactId, n, state, filesJson, sourceJson, size, contentHash, madeBy || (bot ? "bot" : "user"), bot, roundId, tainted ? 1 : 0, derivedFrom, changeNote ? String(changeNote).slice(0, LIMITS.changeNoteChars) : null, rendered.anchorMap ? JSON.stringify(rendered.anchorMap) : null, stale ? "base_moved" : proposedReason] },
    ];
    if (state === "current") {
      stmts.push({ sql: "UPDATE artifact_versions SET state='past' WHERE artifact_id=? AND n=? AND state='current'", args: [artifactId, cur] });
    }
    // The caller's own rows (the reports bridge's run→version record) join this
    // batch BEFORE the CAS, so the CAS result stays the last statement and a
    // lost CAS rolls the caller's row back too. Built before the batch, so a
    // callback that throws leaves the version unwritten while its blobs are
    // already stored: collect them and rethrow.
    if (typeof extraStatements === "function") {
      let extra;
      try { extra = extraStatements(n); } catch (e) { await gcKeys(db, blobs, manifest.map((m) => m.key)); throw e; }
      for (const st of extra || []) stmts.push(st);
    }
    if (state === "current") {
      // The CAS: only moves when current is still what we read.
      stmts.push({ sql: "UPDATE artifacts SET current_version=?, updated_at=datetime('now') WHERE id=? AND current_version=?", args: [n, artifactId, cur] });
    }
    try {
      const res = await db.batch(stmts);
      if (state === "current" && Number(res.at(-1).rowsAffected) !== 1) throw err("cas_lost");
      await audit(db, { artifactId, actor, action: state === "current" ? "version" : "version-proposed", target: `v${n}`, detail: { base: baseVersion, roundId, untrusted: tainted } });
      // Lane B hole 1: a save this gateway judged clean is recorded in the host record (after the
      // commit), and that record — never the column — is what proves it clean to every reader.
      if (!tainted) recordCleanVersion(artifactId, n, contentHash, "save", filesDigest(filesJson), sourceDigest(sourceJson));
      const pruned = await prune(db, artifactId);
      if (pruned.keys.length) await gcKeys(db, blobs, pruned.keys);
      return { n, state, anchorMap: rendered.anchorMap, untrusted: tainted, design: rendered.design || null, filesJson };
    } catch (e) {
      if (attempt < 2 && (e.code === "cas_lost" || /UNIQUE|PRIMARY KEY/.test(String(e.message)))) continue;
      await gcKeys(db, blobs, manifest.map((m) => m.key));
      throw e;
    }
  }
  await gcKeys(db, blobs, manifest.map((m) => m.key));
  throw err("busy", "could not store the version");
  }, blobs);
}

/** The owner makes a proposed version current (or drops it). */
export async function decideProposed(db, { artifactId, n, accept, actor, blobs = null }) {
  if (!isOwner(actor)) throw err("forbidden", "only the owner decides proposed versions");
  const { rows } = await db.execute({ sql: "SELECT state FROM artifact_versions WHERE artifact_id=? AND n=?", args: [artifactId, n] });
  if (!rows[0] || rows[0].state !== "proposed") throw err("not_found", "no such proposed version");
  if (!accept) {
    const files = JSON.parse((await db.execute({ sql: "SELECT files_json FROM artifact_versions WHERE artifact_id=? AND n=?", args: [artifactId, n] })).rows[0].files_json);
    await db.execute({ sql: "DELETE FROM artifact_versions WHERE artifact_id=? AND n=? AND state='proposed'", args: [artifactId, n] });
    if (blobs) await withWriteLock(() => gcKeys(db, blobs, files.map((f) => f.key)), blobs);
    await audit(db, { artifactId, actor, action: "proposed-dropped", target: `v${n}` });
    return { dropped: true };
  }
  await db.batch([
    { sql: "UPDATE artifact_versions SET state='past' WHERE artifact_id=? AND state='current'", args: [artifactId] },
    { sql: "UPDATE artifact_versions SET state='current' WHERE artifact_id=? AND n=?", args: [artifactId, n] },
    { sql: "UPDATE artifacts SET current_version=?, updated_at=datetime('now') WHERE id=?", args: [n, artifactId] },
  ]);
  await audit(db, { artifactId, actor, action: "proposed-accepted", target: `v${n}` });
  return { current: n };
}

/** `until` as the store's own datetime text (`YYYY-MM-DD HH:MM:SS`, UTC).
 *  prune() compares the column against `datetime('now')`, so a hold written in
 *  any other shape (an epoch number, an ISO `...T...Z` string, a zone offset)
 *  would compare as text and either never expire or expire at once: every
 *  value is normalised here. A number, or a string of digits, is epoch
 *  MILLISECONDS; any other string is read by SQLite's own `datetime()`. A
 *  value SQLite cannot read (it answers NULL) is a bad_request, never a hold
 *  that silently never ends. null/undefined means no end and stays NULL. */
async function normaliseUntil(db, until) {
  if (until == null) return null;
  const raw = typeof until === "string" ? until.trim() : until;
  const epochMs = typeof raw === "number"
    ? (Number.isFinite(raw) ? raw : null)
    : (/^-?\d+$/.test(raw) ? Number(raw) : null);
  const row = (await db.execute(epochMs == null
    ? { sql: "SELECT datetime(?) AS t", args: [String(raw)] }
    : { sql: "SELECT datetime(?/1000,'unixepoch') AS t", args: [epochMs] })).rows[0];
  const at = row ? row.t : null;
  if (typeof at !== "string" || !at) throw err("bad_request", "until is not a valid time");
  return at;
}

/** Retention (D14): a version that was SENT to anyone, or that a public link
 *  points at, must keep rendering after it leaves the current slot — a link in
 *  a mail is a promise. A hold names who holds it (`report-send:<id>`,
 *  `report-link:<id>`) and until when; `until` NULL means no end. prune()
 *  skips every live hold. Holds are additive state only: releasing one never
 *  deletes a version, it only lets the normal retention rule prune it.
 *  A second hold for the same (version, holder) replaces that holder's own
 *  row, so the same holder can never extend its own hold by sending twice.
 *  `until` (a Date-less value: epoch ms, a numeric string, or any string
 *  SQLite's `datetime()` reads) is stored normalised, and the normalised value
 *  is what this returns. */
export async function holdVersion(db, { artifactId, n, holder, until = null }) {
  if (typeof holder !== "string" || !holder.trim() || holder.length > 200) throw err("bad_request", "a holder is required (200 characters at most)");
  const art = await getArtifact(db, artifactId);
  const version = Number(n);
  const v = art && Number.isInteger(version) ? (await db.execute({ sql: "SELECT 1 FROM artifact_versions WHERE artifact_id=? AND n=?", args: [art.id, version] })).rows[0] : null;
  if (!v) throw err("not_found", "no such version");
  const at = await normaliseUntil(db, until);
  await db.execute({ sql: "INSERT OR REPLACE INTO artifact_version_holds (artifact_id, n, holder, until) VALUES (?,?,?,?)", args: [art.id, version, holder, at] });
  return { artifactId: art.id, n: version, holder, until: at };
}

/** Drop one holder's row for one version (a revoked link, a send withdrawn).
 *  Returns the number of rows removed. */
export async function releaseVersionHold(db, { artifactId, n, holder }) {
  const r = await db.execute({ sql: "DELETE FROM artifact_version_holds WHERE artifact_id=? AND n=? AND holder=?", args: [String(artifactId), Number(n), String(holder)] });
  return Number(r.rowsAffected) || 0;
}

/** Drop every row of one holder (revoking a recipient releases both its send
 *  and its link holds). Returns the number of rows removed. */
export async function releaseHolds(db, { holder }) {
  if (typeof holder !== "string" || !holder) return 0;
  const r = await db.execute({ sql: "DELETE FROM artifact_version_holds WHERE holder=?", args: [holder] });
  return Number(r.rowsAffected) || 0;
}

/** §4.3 pruning: keep the last N versions; never current, published (pinned, or the clean
 *  version a follow-latest publish shows — decided by newestApprovedVersion(), the ONE rule,
 *  so this can never delete the version getPublication() reports), proposed
 *  (the owner has not decided), flagged, the base of an active round, or one
 *  someone still holds (a version that was sent, or that a link points at).
 *
 *  HELD VERSIONS COUNT TOWARD `LIMITS.versionsKept`, and this is intended: the
 *  count is of rows that exist, not of rows eligible to prune, so with many
 *  live holds (a report sent every week to a recipient who never revokes) the
 *  excess only ever removes UNHELD past versions — eventually all of them,
 *  leaving an artifact whose history is nothing but held versions. That is the
 *  point of a hold: a link in a mail is a promise, and the promise outranks the
 *  history cap. Releasing a hold restores the normal count on the next prune. */
export async function prune(db, artifactId) {
  // The version a follow-latest publication shows, from the ONE rule (newestApprovedVersion):
  // these exact bytes are spared, so pruning can never delete what the published page renders.
  // A null answer spares nothing here (-1 matches no version).
  const shown = await newestApprovedVersion(db, artifactId);
  const { rows } = await db.execute({
    sql: `SELECT v.n FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id
          WHERE v.artifact_id=? AND v.state='past' AND v.flagged_reason IS NULL
            AND (a.published_version IS NULL OR a.published_version<>v.n)
            AND NOT (a.published_mode='latest' AND v.n=?)
            AND v.n NOT IN (SELECT base_version FROM artifact_rounds WHERE artifact_id=? AND status IN ('queued','pending','delivering','working'))
            AND NOT EXISTS (SELECT 1 FROM artifact_version_holds h
                             WHERE h.artifact_id=v.artifact_id AND h.n=v.n
                               AND (h.until IS NULL OR h.until > datetime('now')))
          ORDER BY v.n DESC`,
    args: [artifactId, shown == null ? -1 : shown, artifactId],
  });
  const total = Number((await db.execute({ sql: "SELECT COUNT(*) AS c FROM artifact_versions WHERE artifact_id=?", args: [artifactId] })).rows[0].c);
  const excess = total - LIMITS.versionsKept;
  if (excess <= 0) return { victims: [], keys: [] };
  const victims = rows.slice(-excess).map((r) => Number(r.n));
  const keys = [];
  for (const n of victims) {
    const v = (await db.execute({ sql: "SELECT files_json FROM artifact_versions WHERE artifact_id=? AND n=?", args: [artifactId, n] })).rows[0];
    if (v) for (const f of JSON.parse(v.files_json)) keys.push(f.key);
    await db.execute({ sql: "DELETE FROM artifact_versions WHERE artifact_id=? AND n=?", args: [artifactId, n] });
  }
  return { victims, keys };
}

/** Review M10: the renders of version n (from its __render/index.json), so an
 *  unchanged spec is never re-rendered. Map<key, svg>; empty on any problem.
 *  Only Crow writes __render/ (cleanAssetPath refuses it for bot assets), and
 *  render.js re-checks every cached SVG before it is used. */
export async function priorRendersFor(db, blobs, artifactId, n) {
  const out = new Map();
  try {
    const v = await getVersion(db, artifactId, n);
    if (!v) return out;
    const files = JSON.parse(v.files_json);
    const idx = files.find((f) => f.path === "__render/index.json");
    if (!idx) return out;
    const items = JSON.parse((await blobs.get(idx.key)).toString("utf8")).items || [];
    for (const it of items.slice(0, 64)) {
      const f = it && typeof it.path === "string" && it.path.startsWith("__render/") && files.find((x) => x.path === it.path);
      const body = f && await blobs.get(f.key);
      if (body && typeof it.key === "string") out.set(it.key, body.toString("utf8"));
    }
  } catch { return new Map(); }
  return out;
}

export async function getVersion(db, artifactId, n) {
  const { rows } = await db.execute({ sql: "SELECT * FROM artifact_versions WHERE artifact_id=? AND n=?", args: [artifactId, Number(n)] });
  return rows[0] || null;
}

/** The artifact origin's content provider (core server.js resolveContent). */
export function contentResolver(db, blobs) {
  return async ({ artifactId, versionN, path }) => {
    const v = await getVersion(db, artifactId, versionN);
    if (!v || v.flagged_reason) return null;
    const f = JSON.parse(v.files_json).find((x) => x.path === path);
    if (!f) return null;
    const body = await blobs.get(f.key);
    return body ? { body, contentType: f.contentType } : null;
  };
}

/** §5.1 tripwire: the version tried to leave its frame. */
export async function flagVersion(db, { artifactId, n, reason, actor }) {
  await db.execute({ sql: "UPDATE artifact_versions SET flagged_reason=? WHERE artifact_id=? AND n=? AND flagged_reason IS NULL", args: [String(reason).slice(0, 64), artifactId, Number(n)] });
  await audit(db, { artifactId, actor, action: "tripwire", target: `v${n}`, detail: { reason } });
}

// ── Publishing (#37) ─────────────────────────────────────────────────────
// One publish state per artifact: the version shown and how it is chosen, plus one
// artifact_publications row per destination (app, blog). Only the owner publishes, only an
// artifact made here (never one received from a contact), and only a CLEAN version — not
// proposed, not untrusted without the owner's clearance, not flagged by the §5.1 tripwire —
// and, under follow-latest, never one numbered above the artifact's current version.

/** The mode a publish uses when the caller names no version. Q1 (Kevin) may flip it to "latest". */
export const PUBLISH_DEFAULT_MODE = "pinned";
export const PUBLISH_TARGETS = Object.freeze(["app", "blog"]);
/** Targets a publish may name today; "blog" waits for its post and public view (#37 step 4). */
export const PUBLISH_TARGETS_OPEN = Object.freeze(["app"]);
const ICON_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Clean enough to publish: not proposed (the owner has decided), not untrusted (or the owner
 *  cleared the trust explicitly) and not flagged by the §5.1 tripwire. These are the same three
 *  conditions newestApprovedVersion()'s SQL states, so a pinned publish and follow-latest agree. */
function approvedAndDecided(v) {
  return !!v && v.state !== "proposed" && !isTainted(v) && !v.flagged_reason;
}

/** THE one rule for the version a follow-latest publication shows: the newest version of an
 *  artifact that is clean (not proposed, not untrusted without the owner's clearance, not
 *  flagged) and NOT numbered above the artifact's current_version — accepting an older proposed
 *  version moves current_version back (decideProposed), so a number the owner has moved away
 *  from is never shown. getPublication(), publishArtifact()'s latest branch and prune() all
 *  decide with this, so the history cap can never delete the version a publication shows.
 *  Returns the version n, or null when no version is eligible. */
export async function newestApprovedVersion(db, artifactId) {
  const { rows } = await db.execute({
    sql: `SELECT v.artifact_id, v.n, v.content_hash, v.files_json, v.source_json, v.untrusted_input, v.trust_cleared_at
            FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id
           WHERE v.artifact_id=? AND v.n<=COALESCE(a.current_version, v.n)
             AND v.state<>'proposed' AND v.flagged_reason IS NULL
             AND (v.untrusted_input=0 OR (v.trust_cleared_at IS NOT NULL AND v.trust_cleared_at<>''))
           ORDER BY v.n DESC`,
    args: [artifactId],
  });
  // Lane B hole 1: that SQL is only the PRE-FILTER (it is also the index-friendly half). The DECISION
  // is the shared predicate, newest first: a version whose clean-looking columns were forged, or whose
  // bytes moved after it was recorded, is skipped instead of served.
  for (const row of rows) if (!isTainted(row)) return Number(row.n);
  return null;
}

/** The publish destination a target names in the private-layer release enum (#347), or "" for a target this
 *  product does not map. `app` is the artifact public link (`/a/<token>`); `blog` is the public blog post,
 *  closed today (`PUBLISH_TARGETS_OPEN`) but mapped so the release check is already right when it opens. */
const PUBLISH_DESTINATIONS = Object.freeze({ app: DEST_PUBLISH, blog: DEST_BLOG });

/** The release destinations a list of publication targets names (each a target string, or a publication
 *  target row), deduplicated, in the order given. */
function publishDestinationsOf(targets) {
  const out = [];
  for (const entry of Array.isArray(targets) ? targets : []) {
    const name = typeof entry === "string" ? entry : entry && entry.target;
    const destination = PUBLISH_DESTINATIONS[name];
    if (destination && !out.includes(destination)) out.push(destination);
  }
  return out;
}

/** Only a MISSING table means "this database has no reports half at all". Any other read fault means nothing
 *  here can say what an artifact is. */
function isMissingTable(err) {
  return /no such table/i.test(String(err == null ? "" : (err.message ?? err)));
}

/** One evidence read: `{rows}` for an answer, `{rows: [], missing: true}` for a table that is not there, and
 *  `{rows: [], error: true}` for any other fault (which the caller refuses on). */
async function evidenceRead(db, sql, artifactId) {
  try {
    const { rows } = await db.execute({ sql, args: [String(artifactId)] });
    return { rows: Array.isArray(rows) ? rows : [] };
  } catch (err) {
    const missing = isMissingTable(err);
    return { rows: [], missing, error: !missing };
  }
}

/** Does this database hold ANY evidence that the artifact is a report's — a `report_versions` row, or a
 *  report still naming it as its own primary artifact (`reports.artifact_id`, the column a go-live seal
 *  covers)? Both halves are asked because both rows are bot-writable: deleting the mapping row must not
 *  turn a report artifact into an ordinary one (#366). Each half in its OWN read, so one table that is gone
 *  never hides what the other one still says.
 *
 *  A MISSING table is an ordinary artifact (`member: false`, readable): this process holds no host half, so a
 *  database that never had a reports half — a bundle's own harness, a bot's stdio child on an
 *  artifacts-only store — has nothing to judge. Every OTHER read fault is `unreadable: true` and the callers
 *  REFUSE on it: a table that cannot be read is not "ordinary", and #366's whole point is that no `catch`
 *  may open the publish gate. */
async function reportArtifactMembership(db, artifactId) {
  const versions = await evidenceRead(db,
    "SELECT 1 AS n FROM report_versions WHERE artifact_id = ? LIMIT 1", artifactId);
  const claims = versions.rows.length
    ? { rows: [] }
    : await evidenceRead(db, "SELECT 1 AS n FROM reports WHERE artifact_id = ? LIMIT 1", artifactId);
  if (versions.error || claims.error) return { member: false, unreadable: true };
  return { member: versions.rows.length > 0 || claims.rows.length > 0, unreadable: false };
}

/**
 * THE PUBLISH-TIME PRIVATE-LAYER GATE (#347 + #37), asked BEFORE any write. Publishing an artifact at the
 * artifact public link shows it outside Crow, so a report artifact whose sealed versions draw a private map
 * layer needs the owner's RELEASE for `publish` first — the same rule a share link, a bot and go-live already
 * follow. The judgement is host-side (`private-release.js`, which holds the release MAC key) and is asked
 * through the import-free seam, never imported here.
 *
 *   nothing private / every sealed run already covered → returns, the publish goes ahead as before;
 *   `private_only_project`   → that project's reports can never leave Crow (the approved sentence);
 *   `private_layer_choice`   → the owner has not answered: the refusal carries the checked tuple (layers,
 *                              destinations, recipe revision, digest), and NEVER a way for the caller to answer
 *                              it — only the owner's own page writes a release;
 *   anything else            → go-live's hard refusal (`private_layer_public_link`).
 *
 * Nothing is written and nothing is audited on any refusal. A process with no host half installed answers
 * `null` from the seam — but a REPORT artifact (`reportArtifactMembership`: any `report_versions` row, or a
 * report still claiming it through `reports.artifact_id`) cannot be cleared by a process that cannot judge it,
 * so that case is the hard refusal too. Nor can a read FAULT: only a MISSING table makes an artifact ordinary
 * here, and any other error is the hard refusal (#366 — a table nothing can read must never open the gate).
 *
 * NOTE FOR #37'S SERVING STEP: this is the publish-time gate plus `getPublication`'s shown-version rule, and
 * nothing more. Whatever serves a published artifact to somebody other than the owner (the public link) must
 * ask `privateReleaseCovers` on EVERY request: a release withdrawn after the publish must stop the page, and
 * only a per-request judgement can do that.
 */
async function publishPrivateGate(db, { art, target }) {
  const destination = PUBLISH_DESTINATIONS[target];
  if (!destination) return; // a target with no release destination: the target rule above decides
  const answer = await publishRefusal(db, { artifactId: art.id, destination });
  if (answer == null) {
    if (privateReleaseInstalled()) return; // nothing private is drawn, or the owner covered all of it
    // Lane A (backlog 128): the host ANCHOR is the positive proof that this artifact is a report's. A
    // process with no private-layer host half still holds this one (both are installed by the same
    // gateway boot), and an anchored artifact cannot be cleared by a process that cannot judge it.
    if (reportAnchorOf(art.id).listed === true) throw err(PRIVATE_LAYER_PUBLIC_LINK, PRIVATE_LAYER_PUBLIC_LINK);
    const membership = await reportArtifactMembership(db, art.id);
    // A reports half that cannot be READ is not "ordinary": nobody here can say what the artifact is (#366).
    if (membership.unreadable) throw err(PRIVATE_LAYER_PUBLIC_LINK, PRIVATE_LAYER_PUBLIC_LINK);
    if (!membership.member) return; // an ordinary artifact, nothing a release covers
    throw err(PRIVATE_LAYER_PUBLIC_LINK, PRIVATE_LAYER_PUBLIC_LINK); // nobody here can judge a report artifact
  }
  if (answer.refusal === PRIVATE_ONLY_PROJECT) throw err(PRIVATE_ONLY_PROJECT, PRIVATE_ONLY_PROJECT_TEXT);
  if (answer.refusal === PRIVATE_LAYER_CHOICE && answer.choice) {
    throw err(PRIVATE_LAYER_CHOICE, PRIVATE_LAYER_CHOICE_TEXT, { choice: answer.choice });
  }
  throw err(PRIVATE_LAYER_PUBLIC_LINK, PRIVATE_LAYER_PUBLIC_LINK);
}

/**
 * IS THE VERSION A PUBLICATION WOULD SHOW CLEAR TO SHOW, today, at every destination it is published to?
 * `false` means it is WITHHELD (`version: null, withheld: "private_layer"`) — never that an older version is
 * shown instead: a publication shows one version or nothing.
 *
 * A version no report mapping row names is an ordinary artifact version and is always clear; a report version
 * is judged by the same rule the publish gate uses (see `private-release.js` `artifactVersionClear`). A
 * report artifact in a process with no host half installed is NOT clear: nothing here can say what it drew.
 * Neither is one whose reports half cannot be read (`reportArtifactMembership`), only one whose reports tables
 * are MISSING.
 */
async function shownVersionClear(db, { artifactId, n, targets }) {
  const destinations = publishDestinationsOf(targets);
  if (!destinations.length) return true;
  // A process with no host half cannot judge a REPORT version, and shows nothing rather than guessing. The
  // seam answers `true` for "nothing to say", which is right for an ordinary artifact and wrong here. A read
  // FAULT is withheld too: only a MISSING table is an ordinary artifact (#366). The host ANCHOR (lane A,
  // backlog 128) is asked first: an artifact the record names a report's is one whatever crow.db says.
  if (!privateReleaseInstalled()) {
    if (reportAnchorOf(artifactId).listed === true) return false;
    const membership = await reportArtifactMembership(db, artifactId);
    return !membership.member && !membership.unreadable;
  }
  return versionClear(db, { artifactId, n, destinations });
}

/** { mode, version, targets:[{target,name,icon}], withheld? } or null when the artifact is not published.
 *  `version` is the version a viewer of the published artifact sees now, or null when the version that would
 *  be shown is WITHHELD (`withheld: "private_layer"`).
 *
 *  THE SHOWN-VERSION RULE (#347 + #37): under follow-latest the version is `newestApprovedVersion` — the one
 *  rule — and is shown only when that version is clear at every destination the publication reaches (a private
 *  map layer it drew needs the owner's release for `publish`/`blog`, now). Under pinned mode the stored
 *  `published_version` is re-checked the same way, so a release withdrawn after the publish withholds it too.
 *  NOTHING FALLS BACK to an older version: a publication shows one version or nothing.
 *
 *  NOTE FOR #37'S SERVING STEP: this decides WHICH version a publication shows at the moment it is read.
 *  Whatever serves a published artifact to somebody other than the owner must still call
 *  `privateReleaseCovers` on EVERY request (`private-release.js`): this answer is one judgement at one moment,
 *  and a release can be withdrawn between it and the page.
 */
export async function getPublication(db, artifactId) {
  const art = (await db.execute({ sql: "SELECT published_version, published_mode FROM artifacts WHERE id=? AND deleted_at IS NULL", args: [artifactId] })).rows[0];
  if (!art) return null;
  const targets = (await db.execute({ sql: "SELECT target, name, icon FROM artifact_publications WHERE artifact_id=? ORDER BY target", args: [artifactId] })).rows
    .map((r) => ({ target: r.target, name: r.name ?? null, icon: r.icon ?? null }));
  if (!targets.length) return null;
  const mode = art.published_mode === "latest" ? "latest" : "pinned";
  const found = mode === "latest" ? await newestApprovedVersion(db, artifactId) : (art.published_version == null ? null : Number(art.published_version));
  if (found == null) return { mode, version: null, targets };
  if (!(await shownVersionClear(db, { artifactId, n: found, targets }))) {
    return { mode, version: null, targets, withheld: "private_layer" };
  }
  return { mode, version: found, targets };
}

/**
 * Publish an artifact to one destination (#37). `version` is a version number (pinned), the
 * string "latest" (follow the newest clean version up to the current one, newestApprovedVersion),
 * or omitted (PUBLISH_DEFAULT_MODE, on the current version when pinned). The mode and version are
 * the artifact's, shared by its destinations: publishing again sets them for every destination.
 * Audited.
 *
 * THE PRIVATE-LAYER GATE COMES FIRST, before anything is written or audited (`publishPrivateGate`): a report
 * artifact whose sealed versions draw a private map layer is published only once the OWNER has released those
 * layers for this destination. The caller can never bring that answer with it — the tool's schema has no
 * digest or choice argument, on purpose: an AI holding the owner's connection must not approve its own
 * publish. Nor does this function reveal the published artifact: see the note in `getPublication`.
 */
export async function publishArtifact(db, { artifactId, target, version, name, icon, actor }) {
  if (!isOwner(actor)) throw err("forbidden", "only the owner publishes an artifact");
  if (!PUBLISH_TARGETS.includes(target)) throw err("invalid", "target must be app or blog");
  if (!PUBLISH_TARGETS_OPEN.includes(target)) throw err("not_available", "publishing to this target is not available yet");
  const art = await requireAccess(db, actor, artifactId);
  if (Number(art.received) !== 0) throw err("forbidden", "only an artifact made here can be published");
  if (name != null && (typeof name !== "string" || !name.trim() || name.trim().length > 60)) throw err("invalid", "name must be 1 to 60 characters");
  if (icon != null && (typeof icon !== "string" || !ICON_KEY.test(icon))) throw err("invalid", "icon must be an icon key");
  // #347 + #37: the owner's release for a private map layer, asked BEFORE the version is resolved, so a refusal
  // leaves no trace of an attempt. Nothing is written or audited below this line when it throws.
  await publishPrivateGate(db, { art, target });
  const mode = version === "latest" ? "latest" : version == null ? PUBLISH_DEFAULT_MODE : "pinned";
  let n;
  if (mode === "latest") {
    n = await newestApprovedVersion(db, art.id);
    if (n == null) throw err("not_approved", "no approved version to publish yet");
  } else {
    n = version == null || version === "latest" ? Number(art.current_version) : Number(version);
    if (!Number.isInteger(n) || n < 1) throw err("invalid", "version must be a version number or latest");
    const v = await getVersion(db, art.id, n);
    if (!v) throw err("not_found", "no such version");
    if (v.state === "proposed") throw err("not_approved", "a proposed version cannot be published; choose it first");
    if (!approvedAndDecided(v)) throw err("not_approved", "approve this version before publishing it");
  }
  // An app needs a name; the title serves when it is clean.
  // Lane B hole 1: a clean title needs the host record too (a forged `title_tainted=0` names nothing).
  const label = name != null ? name.trim() : (target === "app" && !isTitleTainted(art) ? String(art.title).slice(0, 60) : null);
  if (target === "app" && !label) throw err("invalid", "an app needs a name");
  // Pinned stores its version. Follow-latest stores none: the version shown is computed each time
  // (newestApprovedVersion, the one rule), and prune() spares exactly that one.
  await db.execute({ sql: "UPDATE artifacts SET published_version=?, published_mode=?, updated_at=datetime('now') WHERE id=?", args: [mode === "pinned" ? n : null, mode, art.id] });
  await db.execute({
    sql: `INSERT INTO artifact_publications (artifact_id, target, name, icon) VALUES (?,?,?,?)
          ON CONFLICT(artifact_id, target) DO UPDATE SET name=excluded.name, icon=excluded.icon, updated_at=datetime('now')`,
    args: [art.id, target, label, icon ?? null],
  });
  await audit(db, { artifactId: art.id, actor, action: "publish", target, detail: { mode, version: n } });
  return getPublication(db, art.id);
}

/** Take an artifact off one destination. With no destination left, nothing is published. Audited. */
export async function unpublishArtifact(db, { artifactId, target, actor }) {
  if (!isOwner(actor)) throw err("forbidden", "only the owner unpublishes an artifact");
  if (!PUBLISH_TARGETS.includes(target)) throw err("invalid", "target must be app or blog");
  const art = await requireAccess(db, actor, artifactId);
  const r = await db.execute({ sql: "DELETE FROM artifact_publications WHERE artifact_id=? AND target=?", args: [art.id, target] });
  const left = Number((await db.execute({ sql: "SELECT COUNT(*) AS c FROM artifact_publications WHERE artifact_id=?", args: [art.id] })).rows[0].c);
  if (!left) await db.execute({ sql: "UPDATE artifacts SET published_version=NULL, published_mode=NULL, updated_at=datetime('now') WHERE id=?", args: [art.id] });
  if (Number(r.rowsAffected) > 0) await audit(db, { artifactId: art.id, actor, action: "unpublish", target });
  return { unpublished: Number(r.rowsAffected) > 0, publication: await getPublication(db, art.id) };
}
