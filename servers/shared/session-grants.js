/**
 * THE SESSION-GRANT STORE (#95) — the record of truth for a connected Claude session's credential.
 *
 * A grant is what lets a session that the owner started talk to Crow's `/session/*` doors: one
 * project, one audience, a closed set of doors, a required expiry, revocable. `crow.db` holds no
 * grant data at all (it is bound read-write into every contained bot), so the whole store is a
 * host-only file pair under `<CROW_HOME>/secrets/`:
 *
 *   session-grants.json          the store: `{version, generation, grants[], tombstones[]}`
 *   session-grants.floor         the ROLLBACK FLOOR: the highest file generation ever accepted
 *   session-grants/<id>.token    the raw token, one 0600 file per grant, never inside the store
 *
 * WHY A FLOOR. A keyed MAC alone does not stop a RESTORE: putting back an older `session-grants.json`
 * (a backup, a copy taken before a revocation) would resurrect a revoked grant with a perfectly valid
 * MAC. So every write bumps the store's `generation`, stamps the records it changed with that number,
 * and then raises the floor to it. A read accepts a store only when its file `generation` is ≥ the
 * floor and every record's MAC'd `generation` is ≤ the file `generation`; a store below the floor is
 * refused (fail closed) and the owner recovers deliberately with
 * `node scripts/cli/session-grant.mjs reset-floor`.
 *
 * The floor file is written and fsynced BEFORE the store's first write, so "store present, floor
 * missing" cannot happen after a crash; after every rename the `secrets/` directory itself is
 * fsynced. A backup that restores BOTH files rolls both back — that limit is stated in the design.
 *
 * THE THREE MACS (all under `<CROW_HOME>/secrets/token-hmac.key`, which no bot can read):
 *
 *   token_mac   family `session:grant`        — a verifier over the presented raw token, so admission
 *                                               can find a grant by the token it was given. It is
 *                                               itself part of `record_mac`, so swapping two records'
 *                                               verifiers gives one token another grant's doors and
 *                                               refuses BOTH records;
 *   record_mac  family `session:grant-record` — a MAC over the canonical serialization of EVERY
 *                                               authority field (`v, id, kind, level, project,
 *                                               audience, doors, servers+stamps, holder, expires_at,
 *                                               revoked_at, generation, token_mac`), like `bot:def`.
 *                                               A record whose MAC does not verify refuses the whole
 *                                               store;
 *   store_mac   family `session:grant-store`  — a MAC over the canonical whole document
 *                                               (`version, generation, [id, generation, record_mac]…`
 *                                               sorted by id, and the tombstones sorted), so a
 *                                               removed tombstone, a dropped record or a doctored
 *                                               file generation refuses the store. A missing or bad
 *                                               store MAC refuses the whole store.
 *
 * THE IN-MEMORY HIGH-WATER MARK. A restore of BOTH `session-grants.json` and its floor file at an
 * older generation cannot be seen on disk (both are genuine files), so this process also remembers
 * the highest generation it accepted, wrote or blessed and refuses a store below it. The mark is
 * per store path and lasts for this process only; a restart relies on the floor (which is why the
 * floor is persisted).
 *
 * CLOSED ENUMS. `v`, `kind`, `level`, `audience`, `doors`, `holder` and `created_via` are closed
 * sets; an unknown value refuses the record (and, because the store is one owner-written document,
 * the store).
 *
 * `servers` entries carry `{id, installed_at}` and must match the hub's CURRENT install stamp of
 * that id (`<CROW_HOME>/installed.json`, `installedAt`/`installed_at` — the same value
 * `installStampOf` in servers/gateway/bundle-api-token.js reads), so an add-on removed and re-added
 * under the same id does not inherit an old grant. A mismatch or a missing id refuses THAT SERVER
 * only (the design's §4), which `currentInstallStamps` + `grantServersUsable` implement. Every id is
 * granted like any other (#95 PR 2: the owner decided a warning, not a refusal, is the right
 * treatment), and issuing one RETURNS its warning — see `sessionGrantWarnings`.
 *
 * CAPS. 20 live grants per project, 100 per instance, 10 issues per minute per instance. "Live"
 * means not revoked and not expired.
 *
 * EXPIRY IS REQUIRED, NEVER NULL. A keeper grant lasts 24 h (the keeper renews it while the session
 * runs); a local grant defaults to 30 days and is capped at 90.
 *
 * AUDIT. `grant.issue`, `grant.revoke`, `grant.refused` and `grant.floor-reset` go to
 * `project_audit_log` through the caller's db client with the grant id, kind and label only — never
 * as authority, and never a token.
 *
 * HOST-ONLY, and enforced the way `servers/shared/bot-def-mac.js` is: this module imports
 * `servers/shared/token-mac.js` (which is on the guard's host-only list), so ANY bot-reachable chain
 * that imports it is a seed-guard violation by construction (tests/bot-seed-import-guard.test.js).
 * Nothing bot-reachable imports it today.
 */
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { resolveCrowHome } from "./crow-home.js";
import { ensureSecretsDir } from "./secrets-dir.js";
import { macToken, verifyMacValue } from "./token-mac.js";

// ─── the frozen format (design §4) ─────────────────────────────────────────

/** The token-mac family of a grant's raw-token verifier. */
export const SESSION_GRANT_FAMILY = "session:grant";
/** The token-mac family of a grant's whole-record MAC. */
export const SESSION_GRANT_RECORD_FAMILY = "session:grant-record";
/** The token-mac family of the store-wide MAC. */
export const SESSION_GRANT_STORE_FAMILY = "session:grant-store";

export const STORE_FILE = "session-grants.json";
export const FLOOR_FILE = "session-grants.floor";
export const TOKEN_DIR = "session-grants";
export const STORE_VERSION = 1;
/** A store larger than this is not one this instance wrote: it is refused unread. */
export const STORE_MAX_BYTES = 256 * 1024;

export const GRANT_KINDS = Object.freeze(["grant"]);
export const GRANT_LEVELS = Object.freeze([1, 2, 3]);
export const GRANT_DOORS = Object.freeze(["memory", "projects", "board", "artifacts", "router"]);
export const GRANT_HOLDERS = Object.freeze(["keeper", "local"]);
export const GRANT_CREATED_VIA = Object.freeze(["dashboard", "cli", "keeper-start"]);

/**
 * ADD-ONS THAT REACH THE WHOLE INSTANCE (#95 PR 2, lane B MED-1c; fix round 2 = WARN, not refuse).
 *
 * The per-grant router hands a granted server the GRANT actor, and Crow's own servers read it — but an
 * installed add-on largely does not: its server opens this instance's `crow.db` (or `tasks.db`) and
 * the owner's own account for that service DIRECTLY, at the whole-instance level, and nothing in it
 * looks at who is calling. Ticking one for a connected session lends that session the owner's whole
 * add-on, across every project, with no scope to narrow and no audit line saying a session did it.
 *
 * THE OWNER'S DECISION (review round 2, and fix round 3's inverted default): such a grant is ALLOWED
 * and is granted like any other server
 * — the operator may want exactly that — but it WARNS, once per ticked listed add-on, in the words
 * `instanceWideWarning` builds. It is never refused, never recorded differently and never filtered
 * out of a stored grant. `issueSessionGrant` returns those lines as `warnings`, the CLI prints them
 * before the token, and the dashboard's issue dialog shows the same string.
 *
 * The list is code-held, not a setting: it is a review decision, and
 * `tests/session-grant-instance-wide-addons.test.js` fails when a bundle whose server imports the
 * database client is on neither this list nor the reviewed `GRANT_AWARE_ADDONS` one, so a new add-on
 * cannot slip in unreviewed. The REASONS live beside the ids (one line each) as the reviewer's note
 * of what that add-on reaches.
 */
const INSTANCE_WIDE_REASONS = Object.freeze({
  // One instance-wide admin account, its own token rows in crow.db, and no per-caller scope: a
  // session would act as the operator's whole identity on that network.
  funkwhale: "it acts as your one Funkwhale account for the whole instance",
  gotosocial: "it acts as your one GoToSocial account for the whole instance",
  lemmy: "it acts as your one Lemmy account for the whole instance",
  mastodon: "it acts as your one Mastodon account for the whole instance",
  "matrix-dendrite": "it acts as your one Matrix account for the whole instance",
  peertube: "it acts as your one PeerTube account for the whole instance",
  pixelfed: "it acts as your one Pixelfed account for the whole instance",
  writefreely: "it acts as your one WriteFreely account for the whole instance",
  // Content / library servers that keep their own rows in crow.db and act for the whole instance.
  campaigns: "it reads and writes every campaign in Crow's database, not one project's",
  "data-dashboard": "it reads and republishes every dataset in Crow's database",
  iptv: "it manages one instance-wide channel list in Crow's database",
  "knowledge-base": "it reads and writes the whole knowledge base in Crow's database",
  "maker-lab": "it manages every maker project and its erasure list in Crow's database",
  media: "it manages the whole media library in Crow's database",
  nominatim: "it queries one instance-wide place database and Crow's own tables",
  "pm-workspace": "it reads the whole tracker and tasks databases and sends your digest mail",
  ramble: "it manages your whole Ramble library in Crow's database",
  reader: "it manages the whole feed reader and its rows in Crow's database",
  "sunvox-studio": "it manages every SunVox song in Crow's database",
  tax: "it reads and writes your whole tax ledger, which is nobody else's to see",
  // A device's server: photos and note sessions keyed by device, never by caller.
  "meta-glasses": "it reads every glasses photo and note session, keyed by device and not by caller",
  // No database at all, but the owner's own Google account.
  "google-workspace": "it acts as your own Google account across all your projects",
});

/** The add-on ids that reach the whole instance (every reason above has one). */
export const GRANT_INSTANCE_WIDE_ADDONS = Object.freeze(Object.keys(INSTANCE_WIDE_REASONS));

/** The reviewer's note for that add-on (one line, no secrets), or null when it is not on the list. */
export function instanceWideAddonReason(id) {
  const key = String(id ?? "");
  return Object.prototype.hasOwnProperty.call(INSTANCE_WIDE_REASONS, key) ? INSTANCE_WIDE_REASONS[key] : null;
}

/**
 * ADD-ONS REVIEWED AS GRANT-AWARE: their own server code reads the caller's actor and scopes a
 * connected session (`studio`'s author normalisation downgrades a grant to an agent; `workspace`
 * refuses it the queue and never authors it as "Crow"; `artifacts` scopes it by `shell_items`
 * project through the gateway's own door, and gets its database injected rather than opened). A
 * bundle whose server imports the database client must be on this list or
 * `GRANT_INSTANCE_WIDE_ADDONS` (see the instance-wide test's scan).
 */
export const GRANT_AWARE_ADDONS = Object.freeze(["artifacts", "studio", "workspace"]);

/** Is this add-on id one that is on the instance-wide list (so its tick warns in those words)? */
export function isGrantInstanceWideAddon(id) {
  return instanceWideAddonReason(id) !== null;
}

/** Is this add-on id one reviewed as GRANT-AWARE (so its tick warns about nothing)? */
export function isGrantAwareAddon(id) {
  const key = String(id ?? "");
  return GRANT_AWARE_ADDONS.includes(key);
}

/**
 * THE WARNING A TICKED INSTANCE-WIDE ADD-ON GETS (#95 PR 2, fix round 3).
 *
 * The wording lives HERE, in one constant-shaped function, so the CLI and (PR 3) the dashboard's issue
 * dialog say exactly the same thing and can never drift. `name` is the add-on's display name, which
 * `addonDisplayName` reads from its manifest (its id when the manifest cannot be read). Nothing else
 * is interpolated: the warning is produced from the code-held list, never from a column, a flag or
 * anything else the caller passes.
 *
 * @param {string} name the add-on's display name
 * @returns {string} the exact line to show the operator
 */
export function instanceWideWarning(name) {
  return `Warning: ${name} can read and change data in ALL your projects, not just this one. `
    + "Tick it only if you trust this session with everything.";
}

/**
 * THE WARNING EVERY OTHER TICKED ADD-ON GETS (#95 PR 2, fix round 3: unreviewed NEVER means silent).
 *
 * Only a `GRANT_AWARE_ADDONS` id is reviewed as scoping a connected session itself. Every other
 * add-on — an account integration, an unfamiliar third-party one, an id nobody has reviewed at all —
 * acts with the owner's own account for that service, so a tick lends the session that account. The
 * line says exactly that, naming the add-on the same way `instanceWideWarning` does (its manifest
 * name, its id when that cannot be read) in BOTH places.
 *
 * @param {string} name the add-on's display name
 * @returns {string} the exact line to show the operator
 */
export function accountWarning(name) {
  return `Warning: ${name} acts with your own ${name} account, not just this project. `
    + "Tick it only if you trust this session with that account.";
}

/** One add-on id, as a single safe path segment (no `.`/`..`, no separator, no NUL). */
const ADDON_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A manifest `name` with control / bidi characters dropped, trimmed and bounded (it is PRINTED). */
function displayNameOf(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim()
    .slice(0, 80);
}

/**
 * An add-on's DISPLAY NAME for the warning: its manifest's `name`, falling back to the id when the
 * manifest cannot be read. The installed copy (`<CROW_HOME>/bundles/<id>/manifest.json`) is tried
 * first, then this checkout's own `bundles/<id>/manifest.json`.
 *
 * @param {string} id the add-on id
 * @param {{crowHome?: string}} [opts]
 * @returns {string}
 */
export function addonDisplayName(id, opts = {}) {
  const key = String(id ?? "");
  if (!ADDON_ID_RE.test(key)) return key;
  const candidates = [];
  let home = null;
  try { home = opts.crowHome || resolveCrowHome(); } catch { home = null; }
  if (home) candidates.push(join(home, "bundles", key, "manifest.json"));
  candidates.push(join(import.meta.dirname, "..", "..", "bundles", key, "manifest.json"));
  for (const file of candidates) {
    let doc;
    try { doc = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    const name = displayNameOf(doc?.name);
    if (name) return name;
  }
  return key;
}

/**
 * The warnings a grant issue must show: exactly ONE line per DISTINCT ticked id, in the caller's
 * order, and none for a `GRANT_AWARE_ADDONS` id (the one reviewed as scoping a grant itself). Every
 * other ticked id earns a line: `instanceWideWarning` for a `GRANT_INSTANCE_WIDE_ADDONS` id,
 * `accountWarning` for anything else — an account integration, a third-party add-on, or an id no one
 * has reviewed (#95 PR 2, fix round 3: the default is WARN, so an unreviewed add-on is never silent).
 * This is the ONE place the code-held lists decide whether a tick warns and in which words, so no
 * caller can skip or invent a warning.
 *
 * @param {string[]} serverIds the ids the operator ticked (or the issue recorded)
 * @param {{crowHome?: string}} [opts]
 * @returns {string[]}
 */
export function sessionGrantWarnings(serverIds, opts = {}) {
  const out = [];
  const seen = new Set();
  for (const id of Array.isArray(serverIds) ? serverIds : []) {
    const key = String(id ?? "");
    if (seen.has(key)) continue;
    seen.add(key);
    if (isGrantAwareAddon(key)) continue;
    const name = addonDisplayName(key, opts);
    out.push(isGrantInstanceWideAddon(key) ? instanceWideWarning(name) : accountWarning(name));
  }
  return out;
}

export const GRANT_ID_RE = /^sg_[A-Za-z0-9_-]{22}$/;
export const GRANT_TOKEN_RE = /^csg_[A-Za-z0-9_-]{43}$/;
/** An `origin:` audience is an exact scheme://host:port. */
export const GRANT_ORIGIN_RE = /^origin:https?:\/\/[A-Za-z0-9.[\]:-]+$/;

export const MAX_LIVE_PER_PROJECT = 20;
export const MAX_LIVE_PER_INSTANCE = 100;
export const ISSUES_PER_MINUTE = 10;
export const ISSUE_WINDOW_MS = 60 * 1000;

export const KEEPER_TTL_MS = 24 * 60 * 60 * 1000;
export const LOCAL_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LOCAL_MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** Every refusal reason this module can answer. Fixed strings, never a value from the store. */
export const GRANT_REFUSALS = Object.freeze([
  "missing",
  "floor-missing",
  "floor-invalid",
  "store-below-floor",
  "store-below-watermark",
  "store-mac",
  "store-invalid",
  "store-too-large",
  "store-permissions",
  "store-unreadable",
  "record-invalid",
  "record-enum",
  "record-mac",
  "generation-ahead",
  "record-missing",
  "record-revoked",
  "record-expired",
  "door-not-granted",
  "project-mismatch",
  "project-inactive",
  "caps-project",
  "caps-instance",
  "rate-limited",
  "token-file",
  "id-exhausted",
]);

// ─── paths + hardened file I/O ─────────────────────────────────────────────

function secretsDirOf(opts = {}) {
  if (opts.dir) return opts.dir;
  const home = opts.crowHome || resolveCrowHome();
  return join(home, "secrets");
}

/** `<secrets>/session-grants.json` (or the test seam's `storePath`). */
export function sessionGrantsPath(opts = {}) {
  return opts.storePath || join(secretsDirOf(opts), STORE_FILE);
}

/** `<secrets>/session-grants.floor` (beside the store it guards). */
export function sessionGrantsFloorPath(opts = {}) {
  return opts.floorPath || join(secretsDirOf(opts), FLOOR_FILE);
}

/** `<secrets>/session-grants/` — one `<id>.token` per grant, 0700. */
export function sessionGrantTokenDir(opts = {}) {
  return opts.tokenDir || join(secretsDirOf(opts), TOKEN_DIR);
}

/** `<secrets>/session-grants/<id>.token`. The id is pattern-checked first (never a path). */
export function sessionGrantTokenPath(id, opts = {}) {
  const value = String(id ?? "");
  if (!GRANT_ID_RE.test(value)) throw new TypeError("a session grant id must be sg_ + 22 base64url characters");
  return join(sessionGrantTokenDir(opts), `${value}.token`);
}

/** `<CROW_HOME>/installed.json` — the hub's install records (the `servers` stamps come from here). */
export function installedRecordsPath(opts = {}) {
  if (opts.installedPath) return opts.installedPath;
  const home = opts.crowHome || resolveCrowHome();
  return join(home, "installed.json");
}

/**
 * Read a file the store owns: opened `O_NOFOLLOW`, judged on the very descriptor (a regular file,
 * this user's, no group/other bits, at most `maxBytes`), read from that same fd.
 *
 * @returns {{state: "missing"|"ok"|"fault", raw?: string, reason?: string}}
 */
function readPrivateFile(path, maxBytes) {
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    if (err && err.code === "ENOENT") return { state: "missing" };
    if (err && err.code === "ELOOP") return { state: "fault", reason: "store-permissions" };
    return { state: "fault", reason: "store-unreadable" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: "fault", reason: "store-permissions" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) {
      return { state: "fault", reason: "store-permissions" };
    }
    if ((Number(st.mode) & 0o077) !== 0) return { state: "fault", reason: "store-permissions" };
    if (Number(st.size) > maxBytes) return { state: "fault", reason: "store-too-large" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { state: "ok", raw: buf.subarray(0, off).toString("utf8") };
  } catch {
    return { state: "fault", reason: "store-unreadable" };
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** Write a 0600 file crash-atomically: temp + fsync + rename + fsync the directory. */
function writePrivateFile(path, text, { mode = 0o600 } = {}) {
  ensureSecretsDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", mode);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  fsyncDir(dirname(path));
  return path;
}

/** fsync a directory (best effort: a filesystem that refuses it is not a refusal of the write). */
function fsyncDir(dir) {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* best effort */ }
}

// ─── the canonical record + its MAC ────────────────────────────────────────

/**
 * The canonical serialization of a grant's AUTHORITY fields — the record_mac's input.
 *
 * Object keys are sorted recursively and no whitespace is emitted, so the value (never the text it
 * arrived in) decides the MAC. `doors` is sorted (a set) and `servers` is sorted by id, so the same
 * grant written twice MACs the same.
 */
export function canonicalGrantRecord(row) {
  const project = row && typeof row.project === "object" && row.project ? row.project : {};
  const doors = Array.isArray(row?.doors) ? [...row.doors].sort() : row?.doors;
  const servers = Array.isArray(row?.servers)
    ? [...row.servers]
      .map((s) => ({ id: String(s?.id ?? ""), installed_at: String(s?.installed_at ?? "") }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    : row?.servers;
  const authority = {
    v: row?.v ?? null,
    id: row?.id ?? null,
    kind: row?.kind ?? null,
    level: row?.level ?? null,
    project: {
      id: project.id ?? null,
      uuid: project.uuid ?? null,
      slug: project.slug ?? null,
    },
    audience: row?.audience ?? null,
    doors: doors ?? null,
    servers: servers ?? null,
    holder: row?.holder ?? null,
    expires_at: row?.expires_at ?? null,
    revoked_at: row?.revoked_at ?? null,
    generation: row?.generation ?? null,
    // MED 1: the token verifier is authority too. Without it, a store writer could swap two
    // records' `token_mac` values and hand one token another grant's doors while every record MAC
    // still verified.
    token_mac: row?.token_mac ?? null,
  };
  return canonicalJson(authority);
}

/** The `h1.` record MAC of one grant, under the `session:grant-record` family. */
export function macGrantRecord(row, opts = {}) {
  return macToken(SESSION_GRANT_RECORD_FAMILY, canonicalGrantRecord(row), opts);
}

/**
 * The canonical serialization of the WHOLE store — the store_mac's input.
 *
 * Records are reduced to `[id, generation, record_mac]` (their own MAC covers every other field) and
 * sorted by id; tombstones are the full objects, sorted by id. Key order inside a tombstone is
 * canonical, so the same store written twice MACs the same.
 */
export function canonicalGrantStore(store) {
  const grants = (Array.isArray(store?.grants) ? store.grants : [])
    .map((row) => [String(row?.id ?? ""), Number(row?.generation ?? 0), String(row?.record_mac ?? "")])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const tombstones = (Array.isArray(store?.tombstones) ? store.tombstones : [])
    .map((t) => ({
      id: String(t?.id ?? ""),
      expires_at: String(t?.expires_at ?? ""),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return canonicalJson({
    version: Number(store?.version ?? STORE_VERSION),
    generation: Number(store?.generation ?? 0),
    grants,
    tombstones,
  });
}

/** The `h1.` whole-store MAC, under the `session:grant-store` family. */
export function macGrantStore(store, opts = {}) {
  return macToken(SESSION_GRANT_STORE_FAMILY, canonicalGrantStore(store), opts);
}

/** The `h1.` token verifier of one raw token, under the `session:grant` family. */
export function macGrantToken(token, opts = {}) {
  return macToken(SESSION_GRANT_FAMILY, String(token), opts);
}

/** Canonical JSON: keys sorted recursively, no whitespace (the `bot:def` rule, smaller). */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    const prim = JSON.stringify(value);
    return prim === undefined ? "null" : prim;
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

// ─── validation ────────────────────────────────────────────────────────────

const oneOf = (list, value) => list.includes(value);

/**
 * Every closed-enum and shape check for one record. Answers a fixed reason or null.
 * The MAC is NOT checked here (the store reader does that, with the key).
 */
export function grantRecordProblem(row) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return "record-invalid";
  if (row.v !== 1) return "record-enum";
  if (typeof row.id !== "string" || !GRANT_ID_RE.test(row.id)) return "record-invalid";
  if (!oneOf(GRANT_KINDS, row.kind)) return "record-enum";
  if (!oneOf(GRANT_LEVELS, row.level)) return "record-enum";
  if (typeof row.audience !== "string" || (row.audience !== "loopback" && !GRANT_ORIGIN_RE.test(row.audience))) {
    return "record-enum";
  }
  if (!Array.isArray(row.doors) || row.doors.length === 0) return "record-enum";
  if (row.doors.some((d) => !oneOf(GRANT_DOORS, d))) return "record-enum";
  if (new Set(row.doors).size !== row.doors.length) return "record-invalid";
  if (!Array.isArray(row.servers) || row.servers.some((s) => !s || typeof s !== "object" || typeof s.id !== "string")) {
    return "record-invalid";
  }
  if (!oneOf(GRANT_HOLDERS, row.holder)) return "record-enum";
  if (!oneOf(GRANT_CREATED_VIA, row.created_via)) return "record-enum";
  if (typeof row.label !== "string" || row.label === "") return "record-invalid";
  if (typeof row.created_at !== "string") return "record-invalid";
  // Expiry is REQUIRED, never null (design §4).
  if (typeof row.expires_at !== "string" || !Number.isFinite(Date.parse(row.expires_at))) return "record-invalid";
  if (row.revoked_at !== null && (typeof row.revoked_at !== "string" || !Number.isFinite(Date.parse(row.revoked_at)))) {
    return "record-invalid";
  }
  if (row.revoked_via !== null && typeof row.revoked_via !== "string") return "record-invalid";
  if (!Number.isSafeInteger(row.generation) || row.generation < 0) return "record-invalid";
  const p = row.project;
  if (!p || typeof p !== "object") return "record-invalid";
  if (!Number.isSafeInteger(p.id) || p.id <= 0) return "record-invalid";
  if (typeof p.uuid !== "string" || p.uuid === "") return "record-invalid";
  if (typeof p.slug !== "string" || p.slug === "") return "record-invalid";
  if (typeof row.token_mac !== "string" || !row.token_mac.startsWith("h1.")) return "record-invalid";
  if (typeof row.record_mac !== "string" || !row.record_mac.startsWith("h1.")) return "record-invalid";
  return null;
}

// ─── reading ───────────────────────────────────────────────────────────────

const emptyStore = () => ({ version: STORE_VERSION, generation: 0, grants: [], tombstones: [] });

/** Read the floor file: `{state: "missing"|"ok"|"fault", generation?, reason?}`. */
export function readSessionGrantFloor(opts = {}) {
  const f = readPrivateFile(sessionGrantsFloorPath(opts), 4096);
  if (f.state === "missing") return { state: "missing" };
  if (f.state === "fault") return { state: "fault", reason: f.reason === "store-too-large" ? "floor-invalid" : f.reason };
  let doc;
  try { doc = JSON.parse(f.raw); } catch { return { state: "fault", reason: "floor-invalid" }; }
  if (!doc || typeof doc !== "object" || doc.v !== 1 || !Number.isSafeInteger(doc.generation) || doc.generation < 0) {
    return { state: "fault", reason: "floor-invalid" };
  }
  return { state: "ok", generation: doc.generation };
}

/**
 * Read + validate the whole store.
 *
 * @returns {{ok: true, store: {version: number, generation: number, grants: object[],
 *            tombstones: object[]}, floor: number, path: string}
 *          | {ok: false, reason: string}}
 *
 * A missing store with no floor is the normal empty state. A store present with a missing floor is
 * a REFUSAL (`floor-missing`), as is a store below the floor, any record whose MAC or enums fail,
 * any record generation above the file generation, oversize, a symlink, and wrong permissions.
 */
export function readSessionGrants(opts = {}) {
  const storePath = sessionGrantsPath(opts);
  const floor = readSessionGrantFloor(opts);
  const raw = readPrivateFile(storePath, STORE_MAX_BYTES);

  if (raw.state === "missing") {
    // No store yet. With no floor either, this box has never issued a grant: the normal empty state.
    if (floor.state === "missing") return { ok: true, store: emptyStore(), floor: 0, path: storePath };
    if (floor.state === "fault") return { ok: false, reason: floor.reason };
    if (floor.generation < highWaterFor(storePath)) return { ok: false, reason: "store-below-watermark" };
    noteHighWater(storePath, floor.generation);
    return { ok: true, store: { ...emptyStore(), generation: floor.generation }, floor: floor.generation, path: storePath };
  }
  if (raw.state === "fault") return { ok: false, reason: raw.reason };
  // A store exists: its floor MUST exist (it is written before the store's first write, so this
  // can only be a lost file — which is exactly the state that must not be read as "no rollback").
  if (floor.state === "missing") return { ok: false, reason: "floor-missing" };
  if (floor.state === "fault") return { ok: false, reason: floor.reason };

  let doc;
  try { doc = JSON.parse(raw.raw); } catch { return { ok: false, reason: "store-invalid" }; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { ok: false, reason: "store-invalid" };
  if (doc.version !== STORE_VERSION) return { ok: false, reason: "store-invalid" };
  if (!Number.isSafeInteger(doc.generation) || doc.generation < 0) return { ok: false, reason: "store-invalid" };
  if (!Array.isArray(doc.grants) || !Array.isArray(doc.tombstones)) return { ok: false, reason: "store-invalid" };

  // THE FLOOR (design §4, N1): the file generation may not be below it.
  if (doc.generation < floor.generation) return { ok: false, reason: "store-below-floor" };
  // THE IN-MEMORY HIGH-WATER MARK (MED 1): a store and a floor BOTH rolled back together pass the
  // floor check, but not this one. The mark is raised only after a store read the whole way.
  if (doc.generation < highWaterFor(storePath)) return { ok: false, reason: "store-below-watermark" };

  for (const t of doc.tombstones) {
    if (!t || typeof t !== "object" || typeof t.id !== "string" || !GRANT_ID_RE.test(t.id)
      || typeof t.expires_at !== "string" || !Number.isFinite(Date.parse(t.expires_at))) {
      return { ok: false, reason: "record-invalid" };
    }
  }
  for (const row of doc.grants) {
    const problem = grantRecordProblem(row);
    if (problem) return { ok: false, reason: problem };
    // Every record's MAC'd generation is at most the file's.
    if (row.generation > doc.generation) return { ok: false, reason: "generation-ahead" };
    const verdict = verifyMacValue(SESSION_GRANT_RECORD_FAMILY, canonicalGrantRecord(row), row.record_mac, opts);
    if (!verdict.ok) return { ok: false, reason: verdict.reason ? verdict.reason : "record-mac" };
  }
  // THE WHOLE-STORE MAC (MED 1): a missing or bad value refuses the store. It covers the file
  // generation, every record's (id, generation, record_mac) and the tombstones, so removing a
  // tombstone or dropping a revoked record is refused even when the remaining records verify.
  const storeVerdict = verifyMacValue(SESSION_GRANT_STORE_FAMILY, canonicalGrantStore(doc), doc.store_mac, opts);
  if (!storeVerdict.ok) return { ok: false, reason: "store-mac" };
  noteHighWater(storePath, doc.generation);
  noteHighWater(storePath, floor.generation);
  return {
    ok: true,
    store: { version: STORE_VERSION, generation: doc.generation, grants: doc.grants, tombstones: doc.tombstones },
    floor: floor.generation,
    path: storePath,
  };
}

// ─── the read cache (admission re-reads per request) ───────────────────────

/** `storePath` → `{key, value}`. The key is the two files' identity (mtime + size). */
const readCache = new Map();

/**
 * `storePath` → the highest generation this process accepted, wrote or blessed. A restore of BOTH
 * the store and its floor at an older generation cannot be told from the disk alone; this can, for
 * as long as this process lives (design §4's promise).
 */
const highWater = new Map();

function highWaterFor(storePath) {
  return highWater.get(storePath) || 0;
}

function noteHighWater(storePath, generation) {
  const value = Number(generation);
  if (!Number.isSafeInteger(value) || value < 0) return;
  if (value > highWaterFor(storePath)) highWater.set(storePath, value);
}

/** Test seam: forget every in-memory high-water mark (a fresh home, a deliberate restart). */
export function forgetSessionGrantHighWater() {
  highWater.clear();
}

/**
 * Seed the in-memory high-water mark from the store on disk, once, at gateway boot (#95 PR 2).
 *
 * The FLOOR is the persisted guard; this mark is the second, per-process one, and it only exists once
 * something in this process has read or written the store. Seeding at boot means the mark covers a
 * rollback that happens AFTER boot but BEFORE the first `/session` request (which would otherwise be
 * the first read, and would accept it). It does NOT cover a store AND floor rolled back together
 * while the gateway was DOWN: boot seeds from those very files, so the seed blesses whatever
 * generation the restored files carry, and the floor agrees with them — a rollback that leaves both
 * files consistent is only visible to a process that was already running when it happened (review
 * LOW). Fail-soft on purpose: a store that cannot be read is refused by every later read anyway, so
 * this returns the reason and changes nothing; the caller logs one line.
 *
 * @param {object} [opts] the usual store path options
 * @returns {{ok: true, generation: number, floor: number}|{ok: false, reason: string}}
 */
export function seedSessionGrantHighWater(opts = {}) {
  let read;
  try {
    read = readSessionGrants(opts);
  } catch (err) {
    return { ok: false, reason: err?.message || "store-unreadable" };
  }
  if (!read || read.ok !== true) return { ok: false, reason: read?.reason || "store-unreadable" };
  return { ok: true, generation: read.store.generation, floor: read.floor };
}

function statKey(path) {
  try {
    const st = lstatSync(path);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "absent";
  }
}

/** Test seam: forget the cached store reads (a fixture wrote the files directly). */
export function forgetSessionGrantCache() {
  readCache.clear();
}

/**
 * `readSessionGrants`, memoised on the store's and the floor's identity (mtime + size + inode). The
 * generation lives inside the store, so a restore that puts an older file back changes the mtime and
 * therefore the key; the floor file is in the key too, so a `reset-floor` is seen at once.
 */
export function readSessionGrantsCached(opts = {}) {
  const storePath = sessionGrantsPath(opts);
  const floorPath = sessionGrantsFloorPath(opts);
  const key = `${statKey(storePath)}|${statKey(floorPath)}`;
  const hit = readCache.get(storePath);
  if (hit && hit.key === key) return hit.value;
  const value = readSessionGrants(opts);
  readCache.set(storePath, { key, value });
  return value;
}

// ─── writing ───────────────────────────────────────────────────────────────

/** Write the floor file (0600, atomic). The floor only ever rises: a lower value is refused. */
export function writeSessionGrantFloor(generation, opts = {}) {
  if (!Number.isSafeInteger(generation) || generation < 0) throw new TypeError("a session-grant floor is a non-negative integer");
  const current = readSessionGrantFloor(opts);
  if (current.state === "ok" && generation < current.generation) {
    throw new Error(`session-grant floor never goes down (${current.generation} -> ${generation})`);
  }
  writePrivateFile(sessionGrantsFloorPath(opts), JSON.stringify({ v: 1, generation }) + "\n");
  return generation;
}

/**
 * Write the store (0600, atomic: temp + fsync + rename + fsync `secrets/`). The caller has already
 * validated and MAC'd every record it is about to write.
 */
export function writeSessionGrants(store, opts = {}) {
  const storePath = sessionGrantsPath(opts);
  // The mark covers writes too: a writer may never put back a generation this process already
  // moved past (that would be the rollback the high-water mark exists to refuse).
  if (Number(store.generation) < highWaterFor(storePath)) {
    throw new Error(`session-grant store generation never goes down (${highWaterFor(storePath)} -> ${store.generation})`);
  }
  const body = {
    version: STORE_VERSION,
    generation: store.generation,
    grants: store.grants,
    tombstones: store.tombstones,
  };
  // The ONE writer mints the store MAC, so a caller can never forget it.
  body.store_mac = macGrantStore(body, opts);
  const text = JSON.stringify(body, null, 2) + "\n";
  if (Buffer.byteLength(text) > STORE_MAX_BYTES) throw new Error("the session-grant store would exceed its 256 KiB cap");
  writePrivateFile(storePath, text);
  noteHighWater(storePath, body.generation);
  return body;
}

/**
 * The FIRST-WRITE rule (design §4, rev 3.1): the floor file (generation 0) is written and fsynced
 * BEFORE the store's first write, so a crash at any point can never leave "store present, floor
 * missing". Idempotent: with a floor already there nothing is written.
 */
export function ensureSessionGrantFloor(opts = {}) {
  const current = readSessionGrantFloor(opts);
  if (current.state === "ok") return current.generation;
  if (current.state === "fault") throw new Error(`the session-grant floor is unusable (${current.reason})`);
  return writeSessionGrantFloor(0, opts);
}

// ─── install stamps (`servers` entries) ───────────────────────────────────

/** The stamp an `installed.json` entry carries — the same rule as `installStampOf`. */
export function installStampOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.installedAt === "string" && entry.installedAt) return entry.installedAt;
  if (typeof entry.installed_at === "string" && entry.installed_at) return entry.installed_at;
  return null;
}

/**
 * The hub's CURRENT install stamps: `{<id>: <installed_at>}` from `<CROW_HOME>/installed.json`.
 * A missing or unreadable file is an empty map (nothing is installed, so no server is usable).
 */
export function currentInstallStamps(opts = {}) {
  let raw;
  try { raw = readFileSync(installedRecordsPath(opts), "utf8"); } catch { return {}; }
  let doc;
  try { doc = JSON.parse(raw); } catch { return {}; }
  const out = {};
  const entries = Array.isArray(doc)
    ? doc.map((e) => (typeof e === "string" ? { id: e } : e))
    : Object.entries(doc && typeof doc === "object" ? doc : {}).map(([id, v]) => ({ id, ...(v && typeof v === "object" ? v : {}) }));
  for (const entry of entries) {
    const id = entry && typeof entry.id === "string" ? entry.id : null;
    if (!id) continue;
    const stamp = installStampOf(entry);
    if (stamp) out[id] = stamp;
  }
  return out;
}

/**
 * The servers of a grant that are still usable: each `{id, installed_at}` must match the hub's
 * current stamp (the per-grant router re-reads this on EVERY call, so an uninstall takes effect
 * immediately). A mismatch or a missing id refuses THAT SERVER only (design §4), so a store whose
 * `servers` list went stale loses a router tool, not the grant. An add-on on
 * `GRANT_INSTANCE_WIDE_ADDONS` is NOT special here: the owner decided (#95 PR 2, fix round 2) that it
 * is granted like any other and merely warns at issue time.
 */
export function grantServersUsable(grant, stamps) {
  const list = Array.isArray(grant?.servers) ? grant.servers : [];
  return list.filter((s) => s && typeof s.id === "string" && stamps[s.id] === s.installed_at);
}

// ─── caps + the issue rate ─────────────────────────────────────────────────

const isLive = (row, at) => !row.revoked_at && Date.parse(row.expires_at) > at;

/** Live grants (not revoked, not expired). */
export function liveGrants(store, at = Date.now()) {
  return (store?.grants || []).filter((row) => isLive(row, at));
}

/** Project ids a store's live grants cover, with counts. */
export function liveGrantsPerProject(store, at = Date.now()) {
  const counts = new Map();
  for (const row of liveGrants(store, at)) {
    const id = Number(row.project?.id);
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

/** The process-wide issue timestamps (a sliding one-minute window per instance). */
let issueTimes = [];
/** Test seam: forget this process's issue-rate window. */
export function forgetSessionGrantIssueRate() {
  issueTimes = [];
}

/** Refuse the (n+1)th issue inside one minute: `10 issues/min/instance` (design §4). */
export function noteSessionGrantIssue(at = Date.now()) {
  issueTimes = issueTimes.filter((t) => at - t < ISSUE_WINDOW_MS);
  if (issueTimes.length >= ISSUES_PER_MINUTE) return { ok: false, reason: "rate-limited" };
  issueTimes.push(at);
  return { ok: true };
}

// ─── the project triple ────────────────────────────────────────────────────

/**
 * The project a slug names, as the verified `{id, uuid, slug}` triple — or a refusal.
 * A project must exist and be ACTIVE (`archived_at IS NULL` and not `status = 'archived'`).
 *
 * @returns {Promise<{ok: true, project: {id: number, uuid: string, slug: string}}|{ok: false, reason: string}>}
 */
export async function activeProjectBySlug(db, slug) {
  if (!db || typeof db.execute !== "function") return { ok: false, reason: "project-inactive" };
  const wanted = String(slug ?? "").trim();
  if (wanted === "") return { ok: false, reason: "project-mismatch" };
  let rows;
  try {
    ({ rows } = await db.execute({
      sql: `SELECT id, uuid, slug FROM project_spaces
             WHERE slug = ? AND archived_at IS NULL
               AND (status IS NULL OR status != 'archived') LIMIT 1`,
      args: [wanted],
    }));
  } catch {
    return { ok: false, reason: "project-inactive" };
  }
  const row = rows && rows[0];
  if (!row || row.id == null || !row.uuid || !row.slug) return { ok: false, reason: "project-inactive" };
  return { ok: true, project: { id: Number(row.id), uuid: String(row.uuid), slug: String(row.slug) } };
}

/**
 * Does a grant's recorded triple still name the same ACTIVE project? All three must match — the id
 * alone would let a deleted-and-recreated project inherit a grant.
 *
 * @returns {Promise<{ok: true}|{ok: false, reason: string}>}
 */
export async function verifyGrantProject(db, project) {
  if (!project || !Number.isSafeInteger(Number(project.id))) return { ok: false, reason: "project-mismatch" };
  if (!db || typeof db.execute !== "function") return { ok: false, reason: "project-inactive" };
  let rows;
  try {
    ({ rows } = await db.execute({
      sql: `SELECT id, uuid, slug FROM project_spaces
             WHERE id = ? AND archived_at IS NULL
               AND (status IS NULL OR status != 'archived') LIMIT 1`,
      args: [Number(project.id)],
    }));
  } catch {
    return { ok: false, reason: "project-inactive" };
  }
  const row = rows && rows[0];
  if (!row) return { ok: false, reason: "project-inactive" };
  if (String(row.uuid) !== String(project.uuid) || String(row.slug) !== String(project.slug)) {
    return { ok: false, reason: "project-mismatch" };
  }
  return { ok: true };
}

// ─── audit ─────────────────────────────────────────────────────────────────

/**
 * One `project_audit_log` row: the grant id, its kind and its label, NOTHING else — never a token,
 * never a door list, never as authority. `actor_type` stays "local" because the table's CHECK allows
 * only local/contact/bot/system (a grant is not a bot, and no schema change is in this PR).
 */
export async function auditGrant(db, projectId, action, { id, kind, label } = {}) {
  if (!db || typeof db.execute !== "function") return;
  if (!Number.isSafeInteger(Number(projectId)) || Number(projectId) <= 0) return;
  try {
    await db.execute({
      sql: `INSERT INTO project_audit_log (project_id, actor_type, actor_id, action, target, payload)
            VALUES (?, 'local', NULL, ?, ?, ?)`,
      args: [
        Number(projectId),
        String(action),
        `grant:${String(id ?? "")}`,
        JSON.stringify({ id: String(id ?? ""), kind: String(kind ?? ""), label: String(label ?? "").slice(0, 200) }),
      ],
    });
  } catch { /* the audit log is best effort: the write already happened or did not */ }
}

// ─── issue / revoke / reset-floor ─────────────────────────────────────────

function newGrantId() {
  return `sg_${randomBytes(16).toString("base64url").slice(0, 22)}`;
}

function newGrantToken() {
  return `csg_${randomBytes(32).toString("base64url")}`;
}

/**
 * How long a grant of this holder may live. A keeper grant is 24 h (renewed by the keeper while its
 * session runs); a local grant defaults to 30 days and may ask for up to 90.
 */
export function expiryForHolder(holder, { ttlMs = null, at = Date.now() } = {}) {
  if (holder === "keeper") {
    const span = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, KEEPER_TTL_MS) : KEEPER_TTL_MS;
    return new Date(at + span).toISOString();
  }
  const span = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.min(ttlMs, LOCAL_MAX_TTL_MS) : LOCAL_DEFAULT_TTL_MS;
  return new Date(at + span).toISOString();
}

/**
 * Mint a grant.
 *
 * @param {{db?: object, project: {id, uuid, slug}, doors: string[], level?: 1|2|3,
 *          audience?: string, servers?: Array<{id, installed_at}>, tickedServerIds?: string[],
 *          holder: "keeper"|"local", label: string, createdVia: "dashboard"|"cli"|"keeper-start",
 *          ttlMs?: number,
 *          at?: number, crowHome?: string, dir?: string, storePath?: string, floorPath?: string,
 *          tokenDir?: string}} args
 * @returns {Promise<{ok: true, grant: object, token: string, warnings: string[]}
 *          |{ok: false, reason: string}>}
 *
 * `warnings` is the list of warning lines the issued grant earned: one per recorded or ticked id
 * that is not on `GRANT_AWARE_ADDONS`, in the caller's order (`instanceWideWarning` for an
 * instance-wide id, `accountWarning` for any other) — empty only when every ticked id is grant-aware.
 */
export async function issueSessionGrant(args = {}, opts = {}) {
  const at = Number.isFinite(args.at) ? args.at : Date.now();
  const location = { ...opts, ...pickLocation(args) };
  const read = readSessionGrants(location);
  if (!read.ok) {
    await auditGrant(args.db, args.project?.id, "grant.refused", { id: null, kind: "grant", label: args.label });
    return { ok: false, reason: read.reason };
  }
  // The project must still be exactly the triple the caller verified.
  const projectCheck = await verifyGrantProject(args.db, args.project);
  if (!projectCheck.ok) return { ok: false, reason: projectCheck.reason };

  const doors = Array.isArray(args.doors) ? args.doors : [];
  if (doors.length === 0 || doors.some((d) => !oneOf(GRANT_DOORS, d))) return { ok: false, reason: "record-enum" };

  const holder = args.holder;
  if (!oneOf(GRANT_HOLDERS, holder)) return { ok: false, reason: "record-enum" };
  const createdVia = args.createdVia;
  if (!oneOf(GRANT_CREATED_VIA, createdVia)) return { ok: false, reason: "record-enum" };
  if (!oneOf(GRANT_LEVELS, args.level ?? 1)) return { ok: false, reason: "record-enum" };
  const audience = args.audience ?? "loopback";
  if (typeof audience !== "string" || (audience !== "loopback" && !GRANT_ORIGIN_RE.test(audience))) {
    return { ok: false, reason: "record-enum" };
  }
  if (typeof args.label !== "string" || args.label.trim() === "") return { ok: false, reason: "record-invalid" };

  // EVERY ADD-ON IS GRANTED, WITH ITS WARNING (#95 PR 2, fix round 3 — the owner's decision).
  // An id is recorded exactly like any other server; the warning comes from the code-held lists
  // through `sessionGrantWarnings` (one line per non-grant-aware id), spends nothing, and is returned
  // so EVERY issue path can show it.
  const requestedServers = Array.isArray(args.servers)
    ? args.servers.map((s) => ({ id: String(s?.id ?? ""), installed_at: String(s?.installed_at ?? "") }))
    : [];
  // `tickedServerIds` is what the operator TICKED when that is wider than what got RECORDED (the CLI
  // records only installed ids): a listed id the operator ticked still warns. It can only ADD ids —
  // every recorded id is checked too — so no caller can narrow a warning away.
  const tickedIds = Array.isArray(args.tickedServerIds) ? args.tickedServerIds.map((v) => String(v ?? "")) : [];
  const warnings = sessionGrantWarnings([...requestedServers.map((s) => s.id), ...tickedIds], location);

  // CAPS. A refused issue spends no budget and writes nothing.
  const perProject = liveGrantsPerProject(read.store, at);
  if ((perProject.get(Number(args.project.id)) || 0) >= MAX_LIVE_PER_PROJECT) {
    await auditGrant(args.db, args.project.id, "grant.refused", { id: null, kind: "grant", label: args.label });
    return { ok: false, reason: "caps-project" };
  }
  if (liveGrants(read.store, at).length >= MAX_LIVE_PER_INSTANCE) {
    await auditGrant(args.db, args.project.id, "grant.refused", { id: null, kind: "grant", label: args.label });
    return { ok: false, reason: "caps-instance" };
  }
  const rate = noteSessionGrantIssue(at);
  if (!rate.ok) {
    await auditGrant(args.db, args.project.id, "grant.refused", { id: null, kind: "grant", label: args.label });
    return { ok: false, reason: rate.reason };
  }

  let id = newGrantId();
  for (let attempt = 0; attempt < 5 && read.store.grants.some((g) => g.id === id); attempt += 1) id = newGrantId();
  if (read.store.grants.some((g) => g.id === id)) return { ok: false, reason: "id-exhausted" };

  const token = newGrantToken();
  const generation = read.store.generation + 1;
  // EXPIRY IS CAPPED AT THE KIND'S MAXIMUM (LOW): a caller may not mint a keeper grant that
  // outlives 24 h or a local grant that outlives 90 days by naming `expiresAt` directly. An
  // unparsable value is refused like any other bad field.
  const maxExpiry = at + (holder === "keeper" ? KEEPER_TTL_MS : LOCAL_MAX_TTL_MS);
  let expiresAt;
  if (args.expiresAt !== undefined && args.expiresAt !== null) {
    const wanted = Date.parse(String(args.expiresAt));
    if (!Number.isFinite(wanted)) return { ok: false, reason: "record-invalid" };
    expiresAt = new Date(Math.min(wanted, maxExpiry)).toISOString();
  } else {
    expiresAt = expiryForHolder(holder, { ttlMs: args.ttlMs, at });
  }
  const row = {
    v: 1,
    id,
    kind: "grant",
    level: args.level ?? 1,
    project: {
      id: Number(args.project.id),
      uuid: String(args.project.uuid),
      slug: String(args.project.slug),
    },
    audience,
    doors: [...new Set(doors)],
    servers: requestedServers,
    holder,
    label: args.label.trim().slice(0, 200),
    created_at: new Date(at).toISOString(),
    created_via: createdVia,
    expires_at: expiresAt,
    generation,
    token_mac: macGrantToken(token, location),
    record_mac: "",
    revoked_at: null,
    revoked_via: null,
  };
  row.record_mac = macGrantRecord(row, location);

  // The token file first: a store row whose token was never written would be a grant nothing can use.
  try {
    const dir = sessionGrantTokenDir(location);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivateFile(join(dir, `${id}.token`), token + "\n");
  } catch {
    return { ok: false, reason: "token-file" };
  }

  // The FIRST-WRITE rule, then the store, then the floor rise (design §4).
  try {
    ensureSessionGrantFloor(location);
  } catch {
    dropTokenFile(id, location);
    return { ok: false, reason: "floor-invalid" };
  }
  const next = {
    version: STORE_VERSION,
    generation,
    grants: [...read.store.grants, row],
    tombstones: pruneTombstones(read.store.tombstones, at),
  };
  try {
    writeSessionGrants(next, location);
  } catch {
    dropTokenFile(id, location);
    return { ok: false, reason: "store-invalid" };
  }
  try { writeSessionGrantFloor(generation, location); } catch { /* the store is now AHEAD of the floor, which reads fine */ }
  forgetSessionGrantCache();
  await auditGrant(args.db, row.project.id, "grant.issue", row);
  return { ok: true, grant: row, token, warnings };
}

function pickLocation(args) {
  const out = {};
  for (const key of ["dir", "storePath", "floorPath", "tokenDir", "crowHome", "installedPath"]) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

function dropTokenFile(id, opts) {
  try { unlinkSync(sessionGrantTokenPath(id, opts)); } catch { /* already gone */ }
}

/** A tombstone lives until the grant would have expired (design §4). */
function pruneTombstones(tombstones, at) {
  return (tombstones || []).filter((t) => Date.parse(t.expires_at) > at);
}

/**
 * Revoke a grant: `revoked_at` + `revoked_via`, a tombstone `{id, expires_at}` kept until the grant
 * would have expired, a fresh generation and a raised floor. Revoking an already-revoked grant is a
 * no-op. Only a LIVE grant is rewritten; an expired one is refused (`record-expired`), because
 * nothing it could still do exists.
 *
 * @returns {Promise<{ok: true, grant: object}|{ok: false, reason: string}>}
 */
export async function revokeSessionGrant({ db = null, id, via = "cli", at = Date.now(), ...location } = {}) {
  const read = readSessionGrants(location);
  if (!read.ok) return { ok: false, reason: read.reason };
  const wanted = String(id ?? "");
  if (!GRANT_ID_RE.test(wanted)) return { ok: false, reason: "record-invalid" };
  const row = read.store.grants.find((g) => g.id === wanted);
  if (!row) return { ok: false, reason: "record-missing" };
  if (row.revoked_at) return { ok: true, grant: row };
  const generation = read.store.generation + 1;
  const revoked = {
    ...row,
    revoked_at: new Date(at).toISOString(),
    revoked_via: String(via).slice(0, 40),
    generation,
  };
  revoked.record_mac = macGrantRecord(revoked, location);
  const tombstones = pruneTombstones(read.store.tombstones, at).filter((t) => t.id !== wanted);
  tombstones.push({ id: wanted, expires_at: row.expires_at });
  try {
    writeSessionGrants({
      version: STORE_VERSION,
      generation,
      grants: read.store.grants.map((g) => (g.id === wanted ? revoked : g)),
      tombstones,
    }, location);
  } catch {
    return { ok: false, reason: "store-invalid" };
  }
  try { writeSessionGrantFloor(generation, location); } catch { /* the store is ahead of the floor: fine */ }
  forgetSessionGrantCache();
  await auditGrant(db, revoked.project?.id, "grant.revoke", revoked);
  return { ok: true, grant: revoked };
}

/**
 * The owner's recovery command's engine half: read the store IGNORING the floor, and (with
 * `confirm: true`) raise the floor to its current generation. The CLI refuses while the gateway runs
 * and requires an explicit flag; this function refuses without `confirm`.
 *
 * @returns {Promise<{ok: true, storeGeneration: number, floor: number|null, written: boolean}
 *          | {ok: false, reason: string}>}
 */
export async function resetSessionGrantFloor({ db = null, confirm = false, at = Date.now(), ...location } = {}) {
  const storePath = sessionGrantsPath(location);
  const raw = readPrivateFile(storePath, STORE_MAX_BYTES);
  const floor = readSessionGrantFloor(location);
  if (raw.state === "fault") return { ok: false, reason: raw.reason };
  let storeGeneration = 0;
  let projectIds = [];
  if (raw.state === "ok") {
    let doc;
    try { doc = JSON.parse(raw.raw); } catch { return { ok: false, reason: "store-invalid" }; }
    if (!doc || typeof doc !== "object" || doc.v === undefined && doc.version !== STORE_VERSION) {
      return { ok: false, reason: "store-invalid" };
    }
    if (!Number.isSafeInteger(doc.generation) || doc.generation < 0) return { ok: false, reason: "store-invalid" };
    // A reset blesses a generation, never a doctored document: the store MAC must verify too.
    const storeVerdict = verifyMacValue(SESSION_GRANT_STORE_FAMILY, canonicalGrantStore(doc), doc.store_mac, location);
    if (!storeVerdict.ok) return { ok: false, reason: "store-mac" };
    // The records must still be intact: a reset-floor blesses a generation, never a broken record.
    for (const row of Array.isArray(doc.grants) ? doc.grants : []) {
      const problem = grantRecordProblem(row);
      if (problem) return { ok: false, reason: problem };
      const verdict = verifyMacValue(SESSION_GRANT_RECORD_FAMILY, canonicalGrantRecord(row), row.record_mac, location);
      if (!verdict.ok) return { ok: false, reason: verdict.reason ? verdict.reason : "record-mac" };
      if (Number.isSafeInteger(Number(row.project?.id))) projectIds.push(Number(row.project.id));
    }
    storeGeneration = doc.generation;
  } else if (raw.state === "missing") {
    storeGeneration = floor.state === "ok" ? floor.generation : 0;
  }
  if (floor.state === "fault") return { ok: false, reason: floor.reason };
  const currentFloor = floor.state === "ok" ? floor.generation : null;
  if (!confirm) return { ok: true, storeGeneration, floor: currentFloor, written: false };
  if (currentFloor === storeGeneration) return { ok: true, storeGeneration, floor: currentFloor, written: false };
  if (currentFloor !== null && storeGeneration < currentFloor) {
    // The store is BEHIND the floor: raising the floor cannot help, only a restore of the newer
    // store can. Refuse, and say so with the reason the read path already uses.
    return { ok: false, reason: "store-below-floor" };
  }
  try {
    writeSessionGrantFloor(storeGeneration, location);
  } catch {
    return { ok: false, reason: "floor-invalid" };
  }
  noteHighWater(storePath, storeGeneration);
  if (currentFloor !== null) noteHighWater(storePath, currentFloor);
  forgetSessionGrantCache();
  // The audit line needs a project id; a floor reset is instance-wide, so it lands on the project
  // the caller named, else on the first grant the store still carries.
  const projectId = Number.isSafeInteger(Number(location.auditProjectId))
    ? Number(location.auditProjectId)
    : (projectIds.length ? projectIds[0] : null);
  if (db && projectId) await auditGrant(db, projectId, "grant.floor-reset", { id: null, kind: "grant", label: `floor ${currentFloor ?? "none"} -> ${storeGeneration}` });
  return { ok: true, storeGeneration, floor: storeGeneration, written: true };
}

// ─── the token files ──────────────────────────────────────────────────────

/**
 * The raw token of one grant, read HARDENED (`O_NOFOLLOW`, a regular 0600 file this user owns, a
 * small size cap) and pattern-checked. Used by the CLI's `list` (never to print it) and by the
 * owner-side tools; admission never reads it (it derives the verifier from what the caller sent).
 *
 * @returns {{ok: true, token: string}|{ok: false, reason: string}}
 */
export function readSessionGrantToken(id, opts = {}) {
  let path;
  try { path = sessionGrantTokenPath(id, opts); } catch { return { ok: false, reason: "record-invalid" }; }
  const f = readPrivateFile(path, 4096);
  if (f.state === "missing") return { ok: false, reason: "token-file" };
  if (f.state === "fault") return { ok: false, reason: "token-file" };
  const token = String(f.raw || "").trim();
  if (!GRANT_TOKEN_RE.test(token)) return { ok: false, reason: "token-file" };
  return { ok: true, token };
}

/**
 * Find the grant a presented raw token belongs to — the admission path's only lookup.
 *
 * The store is read through the cache (mtime + size + the floor file); the token is turned into its
 * `session:grant` verifier and compared with each record's `token_mac` in constant time by
 * `verifyMacValue`'s timing-safe compare. Revoked, expired and tombstoned records are refused by
 * name, and every refusal in this function is a fixed reason with no value taken from the store.
 *
 * @returns {{ok: true, store: object, grant: object}|{ok: false, reason: string}}
 */
export function findSessionGrantByToken(token, opts = {}) {
  if (typeof token !== "string" || !GRANT_TOKEN_RE.test(token)) return { ok: false, reason: "record-missing" };
  const read = readSessionGrantsCached(opts);
  if (!read.ok) return { ok: false, reason: read.reason };
  let expected;
  try {
    expected = macGrantToken(token, opts);
  } catch {
    return { ok: false, reason: "record-mac" };
  }
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  for (const row of read.store.grants) {
    if (!macValuesEqual(row.token_mac, expected)) continue;
    if (read.store.tombstones.some((t) => t.id === row.id)) return { ok: false, reason: "record-revoked" };
    if (row.revoked_at) return { ok: false, reason: "record-revoked" };
    if (!(Date.parse(row.expires_at) > now)) return { ok: false, reason: "record-expired" };
    return { ok: true, store: read.store, grant: row };
  }
  return { ok: false, reason: "record-missing" };
}

/** Constant-time compare of two `h1.` MAC strings (equal length only; anything else is false). */
function macValuesEqual(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  return left.length === right.length && (left.length === 0 || timingSafeEqual(left, right));
}

/** The store's grants for a listing: newest first, never with a token. */
export function listSessionGrants(opts = {}) {
  const read = readSessionGrantsCached(opts);
  if (!read.ok) return { ok: false, reason: read.reason, grants: [], tombstones: [] };
  const at = Number.isFinite(opts.now) ? opts.now : Date.now();
  const grants = [...read.store.grants]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
    .map((row) => ({ ...row, live: isLive(row, at) }));
  return { ok: true, grants, tombstones: read.store.tombstones, generation: read.store.generation };
}