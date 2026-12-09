/**
 * The blog PUBLISH seal (116 R1) — host-only.
 *
 * WHY. `blog_posts` lives in crow.db, which every contained bot can write. The blog TOOLS refuse a
 * bot (`servers/blog/bot-owner-only.js`), but a bot can still run
 * `UPDATE blog_posts SET status = 'published', visibility = 'public'` itself, or edit a published
 * row's content, and the public `/blog*` routes sit on Funnel and would trust those columns. So the
 * owner's publish SEALS what the post's public page shows, and every public reader serves a row only
 * when that seal still verifies.
 *
 * WHAT IS SEALED. One keyed MAC (token-mac family `blog:publish`) per post over
 *   `{ v, post_id, slug, view_digest, charts, generation }`
 * where `view_digest` is `publicViewDigest(publicViewOf(row))` — the digest of the ONE canonical
 * object every public template prints (`servers/blog/public-view.js`). Because the digest covers the
 * whole object, a field a renderer starts printing tomorrow is covered by construction; because the
 * id and the slug are sealed too, a seal cannot be moved onto another row.
 *
 * WHERE THE SEAL LIVES. NOT in crow.db: `<secrets>/blog-publish-seals.json`, written through the
 * shared host-ledger engine (`servers/shared/host-ledger.js`: a hardened `O_NOFOLLOW` read judged
 * from the open fd, a cross-process `<file>.lock`, and an atomic 0600 write) — the same machinery
 * `secrets-file-lock.js` implements for the other host ledgers. The document is
 *   `{ v, next, posts: { <post id>: { generation, state, slug, view_digest, charts, mac, at } } }`
 * with `state` one of `live` / `withdrawn`. So a bot can neither copy a seal onto another row nor
 * plant one of its own: it can reach neither the file nor the key.
 *
 * THE CHART BINDINGS (R2/R4). `charts` is the post's live-chart binding list (`servers/blog/chart-bindings.js`):
 * for every case-study section the published content references, the section id, its case study, that
 * case study's project, a digest of the section's config + sql, the backend id and the backend's stored
 * path. They ride INSIDE the same MAC, so repointing a public section at another project's dataset (or
 * editing its SQL) after publishing draws nothing on the public pages.
 *
 * R4 — THE DATASET FILE IS BOUND TOO. At seal time each binding's path is resolved to the file's REAL
 * path through the project tie (the case study's own project, `datasetPathForBackendRow` with no
 * `sharedAllowed` — the rule #353 applies to a project read) and a digest over that real path, its
 * device and its inode is recorded beside it. Every reader then requires the backend row's path to
 * resolve to EXACTLY that real path and the digest to match, so a row repointed elsewhere — or a file
 * swapped under the same name — draws nothing. A section that is not filed under the case study's own
 * project, or whose file is another project's or in the shared `datasets/` folder, is NOT bound (it is
 * dropped from `charts` and reported in the seal's `unbound` list with a fixed machine reason), so a
 * published chart can only ever read its own project's dataset.
 *
 * THE SETTINGS SEAL (R2/R3) is a SECOND record in its own host file, `<secrets>/blog-settings-seal.json`,
 * family `blog:settings`: one MAC over the map of values the OWNER saved. The record stores the VALUES
 * themselves, key by key — never a digest of the live rows — because crow.db is bot-writable and an
 * unsubmitted key's row must never be blessed by an owner action that did not touch it (R3's settings
 * seal laundering). An owner save submits EXACTLY the keys it wrote: the rest of the record is carried
 * forward from the PREVIOUS record only when that record still VERIFIES, and any public key neither
 * carries nor submits is sealed at its CODE DEFAULT (`servers/blog/public-settings.js`). A public page
 * renders the sealed values, never the rows; a record that does not exist yet is decided by the same
 * era record the posts use (no new era file), so a pre-era install renders its rows exactly as before.
 *
 * THE SETTINGS ISOLATION (R3). Because the record holds values rather than a digest of rows, a bot that
 * writes `blog_tagline` after the owner sealed one changes nothing a visitor sees, and an owner save
 * of a DIFFERENT form (the Theme section, say) keeps the sealed tagline: the unsubmitted keys come
 * from the verified record, not from the row. The owner's own forms render the sealed values too, so
 * submitting a form unchanged re-seals exactly what was sealed.
 *
 * STATED LIMITS (R3/R4). The chart binding is exact from R4 on: the file's real path, device and inode
 * are sealed, so replacing the file at that path is caught as well as a repointed row. What it does
 * NOT catch is an in-place write to the same file (datasets are live data by design; reaching that
 * needs uncontained same-uid access to the file — the Tier A boundary this seal shares — and a
 * contained bot cannot reach a project's `databases/` folder), and a seal written BEFORE R4 carries no
 * dataset digest, so its sections refuse to draw until the post is published again. The seals file's
 * per-process generation floor is in-process only: a whole-file restore to an older record passes
 * after a restart (the era rule then decides unsealed rows), which
 * is the same-uid Tier A boundary as the other host ledgers — a bot cannot reach either file, so no
 * path from a sandbox leads here.
 *
 * THE GENERATION AND REPLAY. Every seal and every withdrawal mints a NEW generation (the file's
 * `next`), and this process remembers the highest generation it has written or accepted per post. An
 * entry below that mark is refused, so putting an older `live` entry back after the owner withdrew
 * the post does not serve it, even if the file is restored from a copy taken while it was live. The
 * mark lives in this process: stated limit, a restart forgets it, and a whole-file restore to an
 * older generation is then only caught by the era rule below. A bot cannot write either file, so
 * neither path is reachable from a sandbox.
 *
 * THE ERA (`<secrets>/blog-publish-era.json`). A published public row with NO entry is decided by the
 * era record, which the hold/convert round writes (NOTHING in R1 or R2 writes it, and R2 adds no new
 * era file):
 *   absent, or `{state:"pre-era"}` → PRE-ERA: served as today, so nothing on an install goes dark
 *                                    before the owner has decided what to do with posts that were
 *                                    already public;
 *   `{state:"converted"}`          → not served (an unsealed row is not one the owner published);
 *   anything else / unreadable     → not served, with one log line (fail closed, never fail open).
 * A post WITH an entry is always decided by the entry, whatever the era says.
 *
 * Bot-loadable code reaches this module only through `servers/shared/blog-publish-seam.js`, which
 * this module installs into when it is imported. `tests/bot-seed-import-guard.test.js` keeps it off
 * every bot-reachable chain (it imports the token-mac key module, which that guard walks to).
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { macToken, tokenMacKeyPath, verifyMacValue } from "./token-mac.js";
import { readBotDefEraState, writeBotDefEraState } from "./bot-def-mac.js";
import { readLedgerFile, withLedgerLock, writeLedgerFile } from "./host-ledger.js";
import { publicViewOf, publicViewDigest } from "../blog/public-view.js";
import { canonicalChartList, chartBindingMatches, datasetFileBinding } from "../blog/chart-bindings.js";
import {
  DATASET_HARD_LINK, DATASET_OTHER_PROJECT, DATASET_SHARED_REFUSED, datasetPathForBackendRow,
} from "./sqlite-datasets.js";
import {
  completePublicBlogSettings, publicBlogSettingRows,
} from "../blog/public-settings.js";
import { installBlogPublishSealImpl } from "./blog-publish-seam.js";

/** The family domain of a published post's MAC. */
export const BLOG_PUBLISH_FAMILY = "blog:publish";
/** The family domain of the blog-wide public settings MAC (R2). */
export const BLOG_SETTINGS_FAMILY = "blog:settings";
export const BLOG_PUBLISH_SEALS_FILENAME = "blog-publish-seals.json";
export const BLOG_PUBLISH_ERA_FILENAME = "blog-publish-era.json";
export const BLOG_SETTINGS_SEAL_FILENAME = "blog-settings-seal.json";
/** What a ledger entry can be. Only `live` serves. */
export const BLOG_PUBLISH_STATES = Object.freeze(["live", "withdrawn"]);

const SEALS_VERSION = 1;
const SETTINGS_VERSION = 1;
const SEALS_MAX_BYTES = 4 * 1024 * 1024;
const POST_ID_RE = /^[1-9][0-9]{0,15}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
/** Lock attempts at 5 ms apart; the default is bot-schedule's ~2 s budget. */
const LOCK_SLEEP_MS = 5;
let lockAttempts = 400;

/**
 * Bound the synchronous lock wait in this process. The gateway sets a short budget at boot so a
 * contended seal write never stalls its event loop for long (it then fails with
 * `BLOG_PUBLISH_SEALS_LOCKED` and its caller reports it); a CLI keeps the default.
 */
export function setBlogPublishLockBudget(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n >= LOCK_SLEEP_MS) lockAttempts = Math.min(Math.max(1, Math.floor(n / LOCK_SLEEP_MS)), 2000);
  return lockAttempts * LOCK_SLEEP_MS;
}

/** A coded failure of the seals FILE (never of a post). */
export class BlogPublishSealError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BlogPublishSealError";
    this.code = code;
  }
}

// ─── the seal record ───────────────────────────────────────────────────────

/**
 * The canonical MAC input of one entry. `state` is the FILE's, and the file is host-side only.
 * The chart bindings are part of it: repointing a section after publishing is a different record.
 */
export function canonicalPublishSeal({ postId, slug, viewDigest, generation, charts }) {
  // Key order is fixed here and the MAC input is this JSON, so the record a verifier rebuilds and
  // the record a writer sealed are the same bytes.
  return JSON.stringify({
    v: 1,
    post_id: Number(postId),
    slug: String(slug),
    view_digest: String(viewDigest),
    charts: canonicalChartList(charts),
    generation: Number(generation),
  });
}

/** The positive whole-number id of a `blog_posts` row, or null. */
function postIdOf(row) {
  const id = Number(row?.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// ─── paths and the era ─────────────────────────────────────────────────────

function keyLocation(opts = {}) {
  const out = {};
  for (const key of ["crowHome", "path", "statePath"]) {
    if (opts[key] !== undefined) out[key] = opts[key];
  }
  return out;
}

function secretsDirOf(opts = {}) {
  return dirname(tokenMacKeyPath(keyLocation(opts)));
}

export function blogPublishSealsPath(opts = {}) {
  return opts.sealsPath || join(secretsDirOf(opts), BLOG_PUBLISH_SEALS_FILENAME);
}

export function blogPublishEraStatePath(opts = {}) {
  return opts.eraStatePath || join(secretsDirOf(opts), BLOG_PUBLISH_ERA_FILENAME);
}

export function blogSettingsSealPath(opts = {}) {
  return opts.settingsSealPath || join(secretsDirOf(opts), BLOG_SETTINGS_SEAL_FILENAME);
}

/**
 * The era record, read hardened through the bot-def era reader (the same reader the bot-cron
 * schedule era uses: one hardened reader for every host-side era file).
 * @returns {{state: "absent"|"unreadable"|"converted"|"failed"|"skipped"|"pre-era", doc?: object}}
 */
export function readBlogPublishEraState(opts = {}) {
  let path;
  try { path = blogPublishEraStatePath(opts); } catch { return { state: "unreadable" }; }
  return readBotDefEraState({ ...keyLocation(opts), eraStatePath: path });
}

/**
 * Record the era. R1 never calls this: the owner decides between holding and trusting posts that are
 * already public, and R2's converter writes `converted` once that decision is made. "converted" is
 * final (the underlying writer refuses to replace it).
 */
export function writeBlogPublishEraState(state, meta = {}, opts = {}) {
  return writeBotDefEraState(state, meta, { ...keyLocation(opts), eraStatePath: blogPublishEraStatePath(opts) });
}

// ─── the seals file ────────────────────────────────────────────────────────

const isoOrNull = (v) => (typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);

const positiveId = (v) => Number.isSafeInteger(Number(v)) && Number(v) > 0;

/**
 * The chart bindings exactly as the file must hold them. A missing `charts` reads as "no bindings"
 * (an R1-era entry); anything shaped differently is corruption, so every reader fails closed.
 *
 * Both lengths are accepted: an R2-era entry has six fields (path only) and reads with a null dataset
 * digest — which no live file's digest equals, so its section refuses to draw rather than being served
 * unbound. Everything this module writes now has seven.
 * @returns {Array<Array>|null} null means the file is not one this module wrote
 */
function cleanCharts(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 500) return null;
  const out = [];
  for (const raw of value) {
    if (!Array.isArray(raw) || (raw.length !== 6 && raw.length !== 7)) return null;
    const [sectionId, caseStudyId, projectId, digest, backendId, path, rawDatasetDigest = null] = raw;
    if (!positiveId(sectionId) || !positiveId(caseStudyId)) return null;
    if (projectId !== null && !positiveId(projectId)) return null;
    if (backendId !== null && !positiveId(backendId)) return null;
    if (typeof digest !== "string" || !DIGEST_RE.test(digest)) return null;
    if (path !== null && (typeof path !== "string" || path.length > 4096)) return null;
    if (rawDatasetDigest !== null && (typeof rawDatasetDigest !== "string" || !DIGEST_RE.test(rawDatasetDigest))) return null;
    out.push([
      Number(sectionId),
      Number(caseStudyId),
      projectId === null ? null : Number(projectId),
      digest,
      backendId === null ? null : Number(backendId),
      path,
      rawDatasetDigest,
    ]);
  }
  return out;
}

function cleanEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const generation = Number(entry.generation);
  if (!Number.isSafeInteger(generation) || generation < 1) return null;
  if (!BLOG_PUBLISH_STATES.includes(entry.state)) return null;
  if (typeof entry.slug !== "string" || entry.slug === "") return null;
  if (typeof entry.view_digest !== "string" || !DIGEST_RE.test(entry.view_digest)) return null;
  if (typeof entry.mac !== "string" || entry.mac.length > 256) return null;
  const charts = cleanCharts(entry.charts);
  if (charts === null) return null;
  return {
    generation,
    state: entry.state,
    slug: entry.slug,
    view_digest: entry.view_digest,
    charts,
    mac: entry.mac,
    at: isoOrNull(entry.at),
  };
}

/**
 * Read the seals file, hardened. A missing file is EMPTY (no owner has published here yet); anything
 * unsafe or unparseable is reported, never read as empty, so every reader fails closed on it.
 * @returns {{path: string, exists: boolean, unsafe: boolean, corrupt: boolean, next: number,
 *            posts: Record<string, object>}}
 */
export function readBlogPublishSeals(opts = {}) {
  const path = blogPublishSealsPath(opts);
  const empty = { path, exists: false, unsafe: false, corrupt: false, next: 0, posts: {} };
  let read;
  try {
    read = readLedgerFile(path, { label: "the blog publish seals file", maxBytes: SEALS_MAX_BYTES });
  } catch {
    return { ...empty, exists: true, unsafe: true };
  }
  if (read.unsafe) return { ...empty, exists: true, unsafe: true };
  if (!read.exists) return empty;
  if (read.corrupt) return { ...empty, exists: true, corrupt: true };
  const doc = read.doc;
  const next = Number(doc?.next);
  const posts = doc?.posts;
  if (!Number.isSafeInteger(next) || next < 0 || !posts || typeof posts !== "object" || Array.isArray(posts)) {
    return { ...empty, exists: true, corrupt: true };
  }
  const out = {};
  for (const [id, entry] of Object.entries(posts)) {
    // A record this module cannot read is NOT dropped: dropping it would fall through to the era rule
    // and could SERVE a post whose seal is missing or damaged. The whole file is reported corrupt, which
    // every reader refuses with one log line.
    if (!POST_ID_RE.test(id)) return { ...empty, exists: true, corrupt: true };
    const cleaned = cleanEntry(entry);
    if (!cleaned) return { ...empty, exists: true, corrupt: true };
    out[id] = cleaned;
  }
  return { path, exists: true, unsafe: false, corrupt: false, next, posts: out };
}

/**
 * Read-modify-write the seals file under its cross-process lock. A corrupt or unsafe file is never
 * written (throwing is the fail-closed answer and the file stays as it is).
 */
function lockedUpdate(opts, mutate) {
  const path = blogPublishSealsPath(opts);
  return withLedgerLock(path, () => {
    const seals = readBlogPublishSeals(opts);
    if (seals.unsafe || seals.corrupt) {
      throw new BlogPublishSealError(
        "BLOG_PUBLISH_SEALS_CORRUPT",
        `the blog publish seals file ${path} is ${seals.unsafe ? "not a private regular file" : "corrupt"}; left untouched`,
      );
    }
    const posts = { ...seals.posts };
    const res = mutate({ seals, posts });
    if (res && res.write === false) return res.value;
    writeLedgerFile(path, {
      v: SEALS_VERSION,
      next: res?.next ?? seals.next,
      posts,
      updated_at: new Date().toISOString(),
    });
    return res?.value;
  }, {
    label: "the blog publish seals file",
    lockedCode: "BLOG_PUBLISH_SEALS_LOCKED",
    attempts: lockAttempts,
    sleepMs: LOCK_SLEEP_MS,
  });
}

// ─── per-process generation floor, and the verdict cache ──────────────────

/**
 * `<seals path>\0<post id>` → the highest generation this process has written or accepted. An entry
 * BELOW it is one this process has already moved past (a withdrawal, a newer seal, a restored copy),
 * so it is refused. Cleared only by `forgetBlogPublishFloors()` (the test seam).
 */
const generationFloors = new Map();

function floorKey(path, id) {
  return `${path}\u0000${id}`;
}

function raiseFloor(path, id, generation) {
  const key = floorKey(path, id);
  const current = generationFloors.get(key);
  if (current === undefined || generation > current) generationFloors.set(key, generation);
}

/** Test seam: forget the in-process generation floors and the verdict cache. */
export function forgetBlogPublishFloors() {
  generationFloors.clear();
  verdictCache.clear();
  settingsFloor.value = 0;
}

/**
 * Verification verdicts, keyed by (post id, generation, state, view digest, MAC) — the whole
 * identity of the decision, so a withdrawal (a new generation and state) can never be answered from
 * a cached "serve" and a row edited after publishing (a new digest) never is either.
 */
const verdictCache = new Map();
const VERDICT_CACHE_MAX = 512;

const onceLogged = new Set();
function logOnce(reason, message) {
  if (onceLogged.has(reason)) return;
  onceLogged.add(reason);
  console.warn(message);
}

// ─── seal / withdraw ───────────────────────────────────────────────────────

/**
 * BIND each chart binding's dataset FILE (116 R4), THROUGH THE PROJECT TIE (#355): resolve the stored
 * path exactly as #353 resolves it for a caller bound to a project — `datasetPathForBackendRow` with the
 * binding's project (the case study's own) and NO `sharedAllowed` — to its real path, and record a
 * digest over that real path, its device and its inode.
 *
 * A section that fails the tie is NOT bound at all (it is dropped from the binding list, so no reader
 * ever sees it and the section draws nothing publicly) and is reported to the caller with a fixed
 * machine reason: `other-project` (another project's `databases/` file, or a hard link to one),
 * `shared-dataset` (the shared `datasets/` folder), `project-mismatch` (no project to tie the file to)
 * and `unresolvable` (no file, not a dataset, outside the data dir, one of Crow's own databases). One
 * untied chart never fails the whole publish — a bot-writable row must not be able to stop the owner
 * publishing — but it is never silently served either.
 *
 * The rows this reads are bot-writable, so the judge is this module's, on the host, never the caller's.
 * @param {Array<Array>} charts canonical bindings
 * @returns {{charts: Array<Array>, unbound: Array<{sectionId: number, caseStudyId: number, reason: string}>}}
 */
function bindChartDatasets(charts) {
  const bound = [];
  const unbound = [];
  for (const binding of charts) {
    const stored = binding[5];
    if (stored === null) {
      bound.push(binding);
      continue;
    }
    const projectId = binding[2];
    const judged = bindOneDataset(projectId, stored);
    if (!judged.ok) {
      unbound.push({ sectionId: binding[0], caseStudyId: binding[1], reason: judged.reason });
      continue;
    }
    bound.push([binding[0], binding[1], binding[2], binding[3], binding[4], judged.file.path, judged.file.digest]);
  }
  return { charts: bound, unbound };
}

/**
 * One binding's dataset file, judged by the project tie and resolved to its real path + identity digest.
 * The `data_backends` row is rebuilt from the binding (its project is the binding's, already checked
 * against the case study's by `collectChartBindings`), so the ROW the rule sees is the one the binding
 * names and never whatever the table says now.
 * @returns {{ok: true, file: {path: string, digest: string}} | {ok: false, reason: string}}
 */
function bindOneDataset(projectId, stored) {
  if (!Number.isSafeInteger(Number(projectId)) || Number(projectId) <= 0) return { ok: false, reason: "project-mismatch" };
  let check;
  try {
    check = datasetPathForBackendRow(
      { connection_ref: JSON.stringify({ path: stored }), project_id: Number(projectId) },
      { projectId: Number(projectId) },
    );
  } catch {
    return { ok: false, reason: "unresolvable" };
  }
  if (!check.ok) {
    if (check.reason === DATASET_OTHER_PROJECT || check.reason === DATASET_HARD_LINK) return { ok: false, reason: "other-project" };
    if (check.reason === DATASET_SHARED_REFUSED) return { ok: false, reason: "shared-dataset" };
    return { ok: false, reason: "unresolvable" };
  }
  let file = null;
  try { file = datasetFileBinding(check.path); } catch { file = null; }
  if (!file) return { ok: false, reason: "unresolvable" };
  return { ok: true, file };
}

/**
 * Seal one post AS IT STANDS (the owner's publish only). A row without an id or a slug is refused.
 * The NEXT content of the row must match exactly, or the seal no longer verifies.
 *
 * `opts.charts` is the binding list the caller collected with `collectChartBindings`
 * (`servers/blog/chart-bindings.js`) right after the row write; omitted means the post draws no
 * live chart, which the public chart endpoints honour. Each binding's dataset file is resolved and
 * bound here (`bindChartDatasets`), so the readers can refuse a repointed row or a swapped file — and a
 * binding that fails the project tie is dropped and reported in `unbound`.
 * @returns {{generation: number, viewDigest: string, charts: Array<Array>,
 *            unbound: Array<{sectionId: number, caseStudyId: number, reason: string}>}}
 */
export function sealPublicPost(row, opts = {}) {
  const postId = postIdOf(row);
  const slug = typeof row?.slug === "string" ? row.slug : null;
  if (postId === null || !slug) {
    throw new BlogPublishSealError("BLOG_PUBLISH_NOT_SEALABLE", "only a post with an id and a slug can be sealed");
  }
  const viewDigest = publicViewDigest(publicViewOf(row));
  const { charts, unbound } = bindChartDatasets(canonicalChartList(opts.charts));
  const path = blogPublishSealsPath(opts);
  const result = lockedUpdate(opts, ({ seals, posts }) => {
    const generation = seals.next + 1;
    const mac = macToken(
      BLOG_PUBLISH_FAMILY,
      canonicalPublishSeal({ postId, slug, viewDigest, generation, charts }),
      keyLocation(opts),
    );
    posts[String(postId)] = {
      generation, state: "live", slug, view_digest: viewDigest, charts, mac, at: new Date().toISOString(),
    };
    return { next: generation, value: { generation, viewDigest, charts, unbound } };
  });
  raiseFloor(path, String(postId), result.generation);
  verdictCache.clear();
  return result;
}

/**
 * Turn a post's entry `withdrawn` — BEFORE the row leaves the public site. The digest and the slug
 * are kept (so replaying the old content later cannot be mistaken for a live seal: the STATE is what
 * refuses it), and a new generation is minted.
 * @returns {boolean} true when a live entry was withdrawn; false when there was none to withdraw
 */
export function withdrawPublicPost(id, opts = {}) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) throw new TypeError("a post id is a positive integer");
  const path = blogPublishSealsPath(opts);
  const wrote = lockedUpdate(opts, ({ seals, posts }) => {
    const current = posts[String(n)];
    if (!current) return { write: false, value: false };
    const generation = seals.next + 1;
    const mac = macToken(
      BLOG_PUBLISH_FAMILY,
      canonicalPublishSeal({
        postId: n,
        slug: current.slug,
        viewDigest: current.view_digest,
        generation,
        charts: current.charts,
      }),
      keyLocation(opts),
    );
    posts[String(n)] = {
      generation, state: "withdrawn", slug: current.slug, view_digest: current.view_digest,
      charts: current.charts || [], mac, at: new Date().toISOString(),
    };
    return { next: generation, value: true };
  });
  if (wrote) {
    raiseFloor(path, String(n), readBlogPublishSeals(opts).posts[String(n)]?.generation ?? 0);
    verdictCache.clear();
  }
  return wrote === true;
}

// ─── the reader's decision ─────────────────────────────────────────────────

/**
 * Does this row serve? The ONE rule every public reader uses.
 *
 * @param {object} row a `blog_posts` row (already filtered to published+public by the caller)
 * @param {{path?: string, sealsPath?: string, eraStatePath?: string, crowHome?: string}} [opts]
 * @returns {{serve: boolean, reason: string, generation?: number}}
 */
export function verifyPublicPost(row, opts = {}) {
  return postVerdict(row, readBlogPublishSeals(opts), opts);
}

/** `verifyPublicPost` as a boolean, for the readers that only branch on it. */
export function servePublicPost(row, opts = {}) {
  return verifyPublicPost(row, opts).serve === true;
}

/** The rows of `rows` that serve, in order, reading the seals file ONCE (the list readers' form). */
export function servedPublicPosts(rows, opts = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const seals = readBlogPublishSeals(opts);
  return rows.filter((row) => postVerdict(row, seals, opts).serve);
}

/**
 * The rows of `rows` that are HELD — every one whose verdict is anything but `sealed`, reading the seals
 * file ONCE (116 R4).
 *
 * This is the ERA-INDEPENDENT question: a row the owner sealed as it stands is not held, and every other
 * published+public row is — whether the install is pre-era (where such a row still SERVES) or converted
 * (where it does not). So the boot notice and the owner's confirm page name exactly the posts a
 * conversion would take off the public site.
 */
export function heldPublicPosts(rows, opts = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const seals = readBlogPublishSeals(opts);
  return rows.filter((row) => postVerdict(row, seals, opts).reason !== "sealed");
}

function postVerdict(row, seals, opts) {
  const postId = postIdOf(row);
  if (postId === null) return { serve: false, reason: "row" };
  if (seals.unsafe || seals.corrupt) {
    logOnce(
      `seals-${seals.path}`,
      `[blog-publish] the publish seals file ${seals.path} is ${seals.unsafe ? "not a private regular file" : "corrupt"}; no public post is served until it is restored`,
    );
    return { serve: false, reason: "seals-file" };
  }
  const entry = seals.posts[String(postId)];
  if (!entry) return unsealedVerdict(opts);

  // A generation this process has already moved past is a replay: nothing below it serves.
  const floor = generationFloors.get(floorKey(seals.path, String(postId)));
  if (floor !== undefined && entry.generation < floor) return { serve: false, reason: "replayed" };

  const digest = publicViewDigest(publicViewOf(row));
  const cacheKey = `${seals.path}\u0000${postId}:${entry.generation}:${entry.state}:${digest}:${entry.mac}`;
  const cached = verdictCache.get(cacheKey);
  if (cached !== undefined) return { serve: cached, reason: cached ? "sealed" : "not-served" };

  let verdict;
  if (entry.state !== "live") {
    verdict = { serve: false, reason: "withdrawn" };
  } else {
    const mac = verifyMacValue(
      BLOG_PUBLISH_FAMILY,
      canonicalPublishSeal({
        postId,
        slug: entry.slug,
        viewDigest: entry.view_digest,
        generation: entry.generation,
        charts: entry.charts,
      }),
      entry.mac,
      keyLocation(opts),
    );
    if (!mac.ok) {
      verdict = { serve: false, reason: mac.reason ? `key-${mac.reason}` : "mac" };
    } else if (digest !== entry.view_digest) {
      // The row changed after the owner published it: the edited text is never served.
      verdict = { serve: false, reason: "changed" };
    } else {
      verdict = { serve: true, reason: "sealed", generation: entry.generation };
    }
  }

  raiseFloor(seals.path, String(postId), entry.generation);
  if (verdictCache.size >= VERDICT_CACHE_MAX) verdictCache.clear();
  verdictCache.set(cacheKey, verdict.serve);
  return verdict;
}

/** A published public row with NO seal: the era decides. */
function unsealedVerdict(opts) {
  const era = readBlogPublishEraState(opts);
  if (era.state === "absent" || era.state === "pre-era") return { serve: true, reason: "pre-era" };
  if (era.state === "converted") return { serve: false, reason: "unsealed" };
  logOnce(
    `era-${era.state}`,
    `[blog-publish] the publish era record could not be read (${era.state}); no unsealed public post is served`,
  );
  return { serve: false, reason: `era-${era.state}` };
}

/**
 * The chart bindings a SERVED post's seal names for one case-study section (116 R2).
 *
 * Every entry whose MAC verifies and whose state is `live` and which carries a binding for
 * `sectionId` is returned in canonical form; the caller then checks that the post it names still
 * serves (`verifyPublicPost`) and that the binding still matches the section as the rows stand now
 * (`chartBindingMatches`, the dataset file's real path, device and inode included), and runs the
 * dataset query against `binding[5]` (the SEALED real path) pinned to `binding[6]`'s file.
 *
 * An unreadable or unsafe ledger returns nothing: a chart is not served on a guess.
 * @param {number} sectionId
 * @returns {Array<{postId: number, binding: Array}>}
 */
export function sealedChartBindings(sectionId, opts = {}) {
  const id = Number(sectionId);
  if (!Number.isSafeInteger(id) || id < 1) return [];
  const seals = readBlogPublishSeals(opts);
  if (seals.unsafe || seals.corrupt) return [];
  const out = [];
  for (const [postId, entry] of Object.entries(seals.posts)) {
    if (entry.state !== "live") continue;
    const binding = (entry.charts || []).find((chart) => chart[0] === id);
    if (!binding) continue;
    const mac = verifyMacValue(
      BLOG_PUBLISH_FAMILY,
      canonicalPublishSeal({
        postId,
        slug: entry.slug,
        viewDigest: entry.view_digest,
        generation: entry.generation,
        charts: entry.charts,
      }),
      entry.mac,
      keyLocation(opts),
    );
    if (!mac.ok) continue;
    out.push({ postId: Number(postId), binding });
  }
  return out;
}

/** The binding `chartBindingMatches` should judge for a section, or null. */
export function sealedChartBindingFor(sectionId, current, opts = {}) {
  for (const candidate of sealedChartBindings(sectionId, opts)) {
    if (chartBindingMatches(candidate.binding, current)) return candidate;
  }
  return null;
}

// ─── the blog-wide public SETTINGS seal (R2/R3) ───────────────────────────

const SETTINGS_MAX_KEYS = 200;
const SETTINGS_MAX_VALUE = 64 * 1024;

/**
 * The canonical form of a settings map: `blog_*` keys only, sorted, values as stored (string or null).
 * The MAC input is this JSON, so the record a verifier rebuilds and the record a writer sealed are the
 * same bytes whatever order the map was built in.
 */
function canonicalSettingsObject(settingsMap) {
  const settings = {};
  for (const key of Object.keys(settingsMap || {}).sort()) {
    if (typeof key !== "string" || !key.startsWith("blog_")) continue;
    const value = settingsMap[key];
    settings[key] = value === undefined ? null : value;
  }
  return settings;
}

export function canonicalBlogSettings(settingsMap) {
  return JSON.stringify({ v: 1, settings: canonicalSettingsObject(settingsMap) });
}

/** The digest of a settings map (the record carries it beside the values, for a fast comparison). */
export function blogSettingsDigest(settingsMap) {
  return createHash("sha256").update(canonicalBlogSettings(settingsMap)).digest("hex");
}

/** The MAC input of the settings record: the SEALED VALUES and the generation. */
export function canonicalBlogSettingsSeal({ settings, generation }) {
  return JSON.stringify({ v: 1, settings: canonicalSettingsObject(settings), generation: Number(generation) });
}

/**
 * A settings map from the seal file, or null when it is not one this module wrote. A record whose
 * values are not plain `blog_*` strings/null is corruption, so a reader refuses the whole record
 * rather than render part of it.
 */
function cleanSealedSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > SETTINGS_MAX_KEYS) return null;
  const out = {};
  for (const [key, raw] of entries) {
    if (typeof key !== "string" || !key.startsWith("blog_")) return null;
    if (raw === null) { out[key] = null; continue; }
    if (typeof raw !== "string" || raw.length > SETTINGS_MAX_VALUE) return null;
    out[key] = raw;
  }
  return out;
}

/**
 * The keys an owner action SUBMITTED, as the seal records them. Anything that is not a `blog_*` name
 * is dropped (a settings save never accepts a key outside the public blog's own namespace).
 * @param {Record<string, unknown>|null|undefined} submitted
 * @returns {Record<string, string|null>}
 */
function submittedSettings(submitted) {
  const out = {};
  if (!submitted || typeof submitted !== "object") return out;
  for (const [key, raw] of Object.entries(submitted)) {
    if (typeof key !== "string" || !key.startsWith("blog_")) continue;
    if (raw === undefined) continue;
    out[key] = raw === null ? null : String(raw);
  }
  return out;
}

/**
 * Read the settings seal, hardened. A missing file is "no record yet" (the era then decides); an
 * unsafe or unparseable one is reported, so the public pages fall back to the code defaults.
 * @returns {{path: string, exists: boolean, unsafe: boolean, corrupt: boolean, generation: number,
 *            digest: string|null, settings: Record<string, string|null>|null, mac: string|null,
 *            at: string|null}}
 */
export function readBlogSettingsSeal(opts = {}) {
  const path = blogSettingsSealPath(opts);
  const empty = {
    path, exists: false, unsafe: false, corrupt: false, generation: 0, digest: null, settings: null, mac: null, at: null,
  };
  let read;
  try {
    read = readLedgerFile(path, { label: "the blog settings seal", maxBytes: 2 * 1024 * 1024 });
  } catch {
    return { ...empty, exists: true, unsafe: true };
  }
  if (read.unsafe) return { ...empty, exists: true, unsafe: true };
  if (!read.exists) return empty;
  if (read.corrupt) return { ...empty, exists: true, corrupt: true };
  const doc = read.doc;
  const generation = Number(doc?.generation);
  const digest = doc?.digest;
  const settings = cleanSealedSettings(doc?.settings);
  const mac = doc?.mac;
  if (!Number.isSafeInteger(generation) || generation < 1) return { ...empty, exists: true, corrupt: true };
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) return { ...empty, exists: true, corrupt: true };
  if (settings === null) return { ...empty, exists: true, corrupt: true };
  if (typeof mac !== "string" || mac.length > 256) return { ...empty, exists: true, corrupt: true };
  return {
    path, exists: true, unsafe: false, corrupt: false, generation, digest, settings, mac, at: isoOrNull(doc.at),
  };
}

/** The highest settings generation this process has written or accepted (see `generationFloors`). */
const settingsFloor = { value: 0 };

function raiseSettingsFloor(generation) {
  if (generation > settingsFloor.value) settingsFloor.value = generation;
}

/** The MAC verdict for a record as it was read, without raising any floor. */
function settingsRecordVerifies(seal, opts) {
  if (!seal.exists || seal.unsafe || seal.corrupt || !seal.settings) return false;
  const mac = verifyMacValue(
    BLOG_SETTINGS_FAMILY,
    canonicalBlogSettingsSeal({ settings: seal.settings, generation: seal.generation }),
    seal.mac,
    keyLocation(opts),
  );
  return mac.ok === true;
}

/**
 * Seal the blog-wide PUBLIC settings after an OWNER save (116 R2/R3).
 *
 * `submitted` is EXACTLY the key/value map the owner's action wrote — never a row read-back. A key the
 * action did not submit keeps the value the PREVIOUS record sealed (only when that record still
 * verifies); with no verified record, or a public key neither carries nor submits, the CODE DEFAULT is
 * sealed. So a bot's write to an untouched key can never be blessed by an owner save.
 *
 * @param {Record<string, unknown>} submitted the keys this owner action wrote
 * @returns {{generation: number, digest: string, settings: Record<string, string|null>}}
 */
export function sealPublicBlogSettings(submitted, opts = {}) {
  const path = blogSettingsSealPath(opts);
  const result = withLedgerLock(path, () => {
    const current = readBlogSettingsSeal(opts);
    if (current.unsafe || current.corrupt) {
      throw new BlogPublishSealError(
        "BLOG_SETTINGS_SEAL_CORRUPT",
        `the blog settings seal ${path} is ${current.unsafe ? "not a private regular file" : "corrupt"}; left untouched`,
      );
    }
    // Carry forward ONLY what the previous record SEALED and still verifies (and is not a replay of a
    // generation this process already moved past). A record that does not verify carries nothing: the
    // first seal after it uses the code defaults for unsubmitted keys.
    const carry = current.exists && current.generation >= settingsFloor.value && settingsRecordVerifies(current, opts)
      ? current.settings
      : {};
    const settings = completePublicBlogSettings({ ...carry, ...submittedSettings(submitted) });
    const digest = blogSettingsDigest(settings);
    const generation = Math.max(current.generation || 0, settingsFloor.value) + 1;
    const mac = macToken(
      BLOG_SETTINGS_FAMILY,
      canonicalBlogSettingsSeal({ settings, generation }),
      keyLocation(opts),
    );
    writeLedgerFile(path, { v: SETTINGS_VERSION, generation, digest, settings, mac, at: new Date().toISOString() });
    return { generation, digest, settings };
  }, {
    label: "the blog settings seal",
    lockedCode: "BLOG_SETTINGS_SEAL_LOCKED",
    attempts: lockAttempts,
    sleepMs: LOCK_SLEEP_MS,
  });
  raiseSettingsFloor(result.generation);
  return result;
}

/**
 * What a PUBLIC page may render.
 *
 * `use` is true when the settings record VERIFIES — and then `values` is the SEALED map (the values the
 * owner saved, each unsealed public key at its code default), never the rows. With no record written
 * yet, `use` is true only while the install is PRE-ERA (the era file is absent or says `pre-era`) and
 * `values` is the rows as they stand, so an install that has not reached the epoch renders exactly
 * what it renders today. Every other answer is false: a forged or replayed record, a corrupt file, and
 * a converted install with no record all fall back to the code defaults, which is the one outcome a
 * bot cannot influence.
 *
 * @returns {{use: boolean, reason: string, values: Record<string, string|null>|null}}
 */
export function publicBlogSettingsVerdict(rowMap, opts = {}) {
  const seal = readBlogSettingsSeal(opts);
  if (seal.unsafe || seal.corrupt) {
    logOnce(
      `settings-${seal.path}`,
      `[blog-publish] the settings seal ${seal.path} is ${seal.unsafe ? "not a private regular file" : "corrupt"}; public pages render the code defaults`,
    );
    return { use: false, reason: "seal-file", values: null };
  }
  if (!seal.exists) {
    const era = readBlogPublishEraState(opts);
    if (era.state === "absent" || era.state === "pre-era") {
      return { use: true, reason: "pre-era", values: publicBlogSettingRows(rowMap) };
    }
    if (era.state === "converted") return { use: false, reason: "no-record", values: null };
    logOnce(
      `settings-era-${era.state}`,
      `[blog-publish] the publish era record could not be read (${era.state}); public pages render the code defaults`,
    );
    return { use: false, reason: `era-${era.state}`, values: null };
  }
  if (seal.generation < settingsFloor.value) return { use: false, reason: "replayed", values: null };
  const mac = verifyMacValue(
    BLOG_SETTINGS_FAMILY,
    canonicalBlogSettingsSeal({ settings: seal.settings, generation: seal.generation }),
    seal.mac,
    keyLocation(opts),
  );
  if (!mac.ok) return { use: false, reason: mac.reason ? `key-${mac.reason}` : "mac", values: null };
  raiseSettingsFloor(seal.generation);
  return { use: true, reason: "sealed", values: completePublicBlogSettings(seal.settings) };
}

/** `publicBlogSettingsVerdict` as a boolean. */
export function publicBlogSettingsSealed(rowMap, opts = {}) {
  return publicBlogSettingsVerdict(rowMap, opts).use === true;
}

/**
 * The values a VERIFIED settings record holds (`{generation, values}`), or null. The owner's settings
 * forms render these (R3), so the form can never be filled from a row a bot wrote and then re-sealed
 * by an unchanged submit.
 */
export function sealedBlogSettingsView(opts = {}) {
  const seal = readBlogSettingsSeal(opts);
  if (seal.unsafe || seal.corrupt || !seal.exists) return null;
  if (seal.generation < settingsFloor.value) return null;
  if (!settingsRecordVerifies(seal, opts)) return null;
  raiseSettingsFloor(seal.generation);
  return { generation: seal.generation, values: completePublicBlogSettings(seal.settings) };
}

/** (Re)install this module into the import-free seam. Done once on import. */
export function installBlogPublishSeal() {
  installBlogPublishSealImpl({
    seal: (row, options) => sealPublicPost(row, options),
    withdraw: (id) => withdrawPublicPost(id),
    verify: (row) => verifyPublicPost(row),
    served: (rows) => servedPublicPosts(rows),
    sealSettings: (submitted) => sealPublicBlogSettings(submitted),
    settingsView: () => sealedBlogSettingsView(),
  }, { replace: true });
}
installBlogPublishSeal();