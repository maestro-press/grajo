/**
 * The reads behind a report run page (R2-1): the project the path names, the report inside it, one of
 * that report's runs, and the artifact version that run wrote. The links it lists are the allowed links
 * the version's document carries (see `carriedLinks`), not the whole allow-list.
 *
 * WHAT THE PATH PROVES, and nothing else: the slug must be a live project of THIS instance, the report
 * must belong to that project (`reports.project_id`), and the run must belong to that report
 * (`report_runs.report_id`). Any of the three answers null, and the panel renders its not-found page.
 * The run view is reached from a dashboard link in a report email, so a report or run id from elsewhere
 * must not be readable through it.
 *
 * THE VERSION IS FOUND THROUGH THE RUN, not through the report's artifact: a preview run's version
 * lives in the report's separate preview artifact, and `report_versions` (run id + report id) names it
 * whichever artifact it is in. The artifact tables belong to the Artifacts bundle, which may not be
 * installed, and retention may have pruned the version: a missing table or row is "no document", which
 * the page says in words rather than failing on.
 *
 * EVERY ERROR TEXT IS REDACTED HERE, before it leaves this module: `report_runs.error_text` is written by
 * the run engine already redacted, and a stored row is re-checked against this instance's secret values
 * because it is shown on a page.
 *
 * THE LAYERED MAP'S SWITCHES ARE BUILT HERE, never in the markup module. A layered map's drawing is two
 * assets (`layered-map-<blockId>.svg` and `.png`); the switch block is built from the SVG
 * (`reports/layered-map-inline.js`, which rebuilds it from an allow-list) after its bytes are re-hashed
 * against the version's own manifest key and the WHOLE manifest is checked against the digest this run's
 * mail seal signed (`reports/mail-seal.js` `readSealedRun`): `artifact_versions.files_json` is bot-writable,
 * so a manifest no seal names is never followed. Nothing is read when the Artifacts bundle is not installed,
 * when the version has no such asset, when the run has no seal naming this version (a run from before the
 * seal existed, or a preview run sealed before a preview's seal carried its version) or when any check
 * fails: `layeredMaps` is then null and the page renders exactly as it did before. Asset bytes are read
 * from the store's own content addresses, never from a path a row names.
 */
import { createHash } from "node:crypto";
import { ACTIVE_PROJECT_WHERE } from "../../../../shared/shell-items.js";
import { getSecretValues } from "../../../../shared/secret-values.js";
import { redactSecrets } from "../../../../shared/redact-secrets.js";
import { Marked } from "marked";
import { readItemAnchors } from "../../../reports/item-anchors.js";
import { loadArtifactsRuntime } from "../../../reports/artifact-bridge.js";
import { readSealedRun } from "../../../reports/mail-seal.js";
import {
  LAYERED_MAP_SVG_ASSET_RE, MAX_INLINE_MAPS, MAX_INLINE_SVG_BYTES, buildLayeredMapBlock,
} from "../../../reports/layered-map-inline.js";

/**
 * The lexer the artifact renderer reads a report document with (`{gfm: true, breaks: true}`, the same
 * options reports/email/neutralize-links.js reads with), so a shape it calls a link is a shape listed here.
 */
const markdownLexer = new Marked({ gfm: true, breaks: true });

/** How many of the allowed links a run's document carries the page lists. */
export const MAX_SHOWN_LINKS = 200;

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** This instance's secret values, or none: a page must render even if the list cannot be read. */
function secretValues() {
  try {
    const values = getSecretValues();
    return Array.isArray(values) ? values : [];
  } catch {
    return [];
  }
}

/** The live project the slug names, or null. */
async function projectFor(db, slug) {
  if (typeof slug !== "string" || !slug) return null;
  try {
    const { rows } = await db.execute({
      sql: `SELECT id, slug, name FROM project_spaces WHERE slug = ? AND ${ACTIVE_PROJECT_WHERE}`,
      args: [slug],
    });
    const row = rows[0];
    return row
      ? { id: Number(row.id), slug: String(row.slug), name: String(row.name || row.slug) }
      : null;
  } catch {
    return null;
  }
}

/**
 * The http(s) URLs a version recorded (its allow-list), in order, de-duplicated. The column is input (a stored row may be
 * hand-edited), so every entry is parsed again: anything that is not a string carrying an http or https
 * URL is dropped, never repaired.
 *
 * @param {*} json the `allowed_links_json` value
 * @returns {string[]}
 */
export function httpLinks(json) {
  let raw;
  try {
    raw = typeof json === "string" ? JSON.parse(json) : null;
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    let url;
    try {
      url = new URL(entry);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

/**
 * The allowed links the document actually carries, in first-appearance order, de-duplicated. A link
 * target counts (inline, reference, `<url>` autolink, bare GFM URL) only when it EXACTLY equals an entry
 * of `allowed`; a document link that is not allowed is never listed. Display filter only.
 *
 * @param {string|null} markdown
 * @param {string[]} allowed the version's recorded allow-list (already http(s)-only)
 * @returns {string[]}
 */
export function carriedLinks(markdown, allowed) {
  if (typeof markdown !== "string" || !markdown || !allowed.length) return [];
  const allow = new Set(allowed);
  const seen = new Set();
  const out = [];
  try {
    const tokens = markdownLexer.lexer(markdown);
    markdownLexer.walkTokens(tokens, (token) => {
      if (token.type !== "link" || typeof token.href !== "string") return;
      if (!allow.has(token.href) || seen.has(token.href)) return;
      seen.add(token.href);
      out.push(token.href);
    });
  } catch {
    return [];
  }
  return out;
}

/**
 * The source one artifact version was written with, or null when it cannot be read (no artifacts
 * tables, no such version, no markdown in its source): its markdown and its item anchors (re-checked;
 * the stored row is input).
 */
async function versionSource(db, artifactId, n) {
  if (!artifactId) return null;
  let rows;
  try {
    ({ rows } = await db.execute({
      sql: "SELECT source_json FROM artifact_versions WHERE artifact_id = ? AND n = ?",
      args: [artifactId, n],
    }));
  } catch {
    return null;
  }
  const stored = rows[0];
  if (!stored || typeof stored.source_json !== "string") return null;
  let source;
  try {
    source = JSON.parse(stored.source_json);
  } catch {
    return null;
  }
  const markdown = source == null ? null : source.markdown;
  if (typeof markdown !== "string") return null;
  return { markdown, itemAnchors: readItemAnchors(source.itemAnchors) };
}

/** One line of error text: redacted, whitespace collapsed, or null when there is none. */
function errorLine(run, secrets) {
  const flat = redactSecrets(text(run == null ? "" : run.error_text), secrets).replace(/\s+/g, " ").trim();
  return flat || null;
}

/** A manifest key: the blob store's content address, `sha256/<hex>` (as `reports/email/map-image.js` reads it). */
const MANIFEST_KEY_RE = /^sha256\/([0-9a-f]{64})$/;

/** A sha256 digest, lower-case hex, as `mail-seal.js` seals one. */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * The `files_json` digest this run's own mail seal signed for exactly this artifact version, or null.
 *
 * THE ROW IS NOT THE AUTHORITY. `artifact_versions.files_json` names the blob keys a version's assets live
 * at, and a contained bot has crow.db read-write, so a manifest read straight from the row could point a
 * page at drawings the run never wrote. The run engine signs the digest of the exact manifest its own
 * artifact write returned (`mail-seal.js`, `report:mail`), together with the version it names; a manifest
 * that still hashes to that digest, in the version the seal names, is the run's own.
 *
 * Never throws: no seal (a preview run, or a run from before the seal existed), an unreadable one, a seal
 * for another artifact version and a key that cannot be loaded all answer null — "no switches", never a
 * failed page.
 *
 * @param {object} db a libsql-shaped client
 * @param {{reportId?: string, runId?: string, artifactId?: string, n?: number}} input
 * @returns {Promise<string|null>}
 */
async function sealedFilesDigest(db, { reportId = "", runId = "", artifactId = "", n = 0 } = {}) {
  if (typeof reportId !== "string" || !reportId) return null;
  if (typeof runId !== "string" || !runId) return null;
  try {
    const sealed = await readSealedRun(db, { reportId, runId });
    if (!sealed.ok) return null;
    const fields = sealed.fields;
    // The seal is bound to ONE version: a manifest of another version is not this run's.
    if (fields.artifactId !== artifactId || fields.n !== n) return null;
    return SHA256_HEX_RE.test(String(fields.filesSha256 ?? "")) ? fields.filesSha256 : null;
  } catch {
    return null;
  }
}

/**
 * The layer-switch blocks a version's own manifest allows, or null when there are none.
 *
 * Each `layered-map-<blockId>.svg` entry is a candidate, and the block is built only when every rule
 * holds: the RUN SEALED THIS MANIFEST (`sealedFilesDigest`), the entry names a content address, the stored
 * bytes hash to that key, the SVG is inside the block's own budget, and `rebuildLayeredSvg` in
 * `reports/layered-map-inline.js` accepts every byte of it (which is what makes the drawing safe to inline
 * at all, `<style>` included). A blob that cannot be read, an artifacts runtime that cannot be loaded and a
 * malformed manifest are all "no switches", never a failed page.
 *
 * @param {object} db a libsql-shaped client
 * @param {{artifacts?: object}} deps the artifacts runtime seam (`{artifacts}` in a test)
 * @param {{artifactId?: string, n?: number, lang?: string, markdown?: string, reportId?: string,
 *   runId?: string}} input the run's version and the run itself; when the document names no layered map at
 *   all, or the run sealed no manifest for this version, nothing is read
 * @returns {Promise<Map<string, string>|null>} `<blockId>` → switch block
 */
export async function loadLayeredMapBlocks(db, deps = {}, {
  artifactId = "", n = 0, lang = "en", markdown = null, reportId = "", runId = "",
} = {}) {
  if (typeof artifactId !== "string" || !artifactId || !Number.isInteger(n) || n < 1) return null;
  // A document that names no layered map needs no blob read: the switch block has nothing to replace.
  if (typeof markdown === "string" && !markdown.includes("layered-map-")) return null;
  // The manifest this version is allowed to be read by: the one the run SEALED, never the row's word.
  const sealedFiles = await sealedFilesDigest(db, { reportId, runId, artifactId, n });
  if (sealedFiles == null) return null;
  const given = deps != null && typeof deps === "object" ? deps : {};
  let runtime;
  try {
    runtime = await loadArtifactsRuntime({ ...given, db });
  } catch {
    return null;
  }
  const store = runtime == null ? null : runtime.store;
  const blobs = runtime == null ? null : runtime.blobs;
  if (!store || typeof store.getVersion !== "function" || !blobs || typeof blobs.get !== "function") {
    return null;
  }
  let row;
  try {
    row = await store.getVersion(db, artifactId, n);
  } catch {
    return null;
  }
  if (!row || typeof row.files_json !== "string") return null;
  // The exact manifest text the seal signed, and nothing else: a bot can rewrite this row.
  if (createHash("sha256").update(row.files_json, "utf8").digest("hex") !== sealedFiles) return null;
  let files;
  try {
    files = JSON.parse(row.files_json);
  } catch {
    return null;
  }
  if (!Array.isArray(files)) return null;

  const maps = new Map();
  for (const file of files) {
    if (maps.size >= MAX_INLINE_MAPS) break;
    if (file == null || typeof file.path !== "string" || typeof file.key !== "string") continue;
    const asset = LAYERED_MAP_SVG_ASSET_RE.exec(file.path);
    if (!asset) continue;
    const id = asset[1];
    if (maps.has(id)) continue;
    if (!MANIFEST_KEY_RE.test(file.key)) continue;
    let body;
    try {
      body = await blobs.get(file.key);
    } catch {
      continue;
    }
    if (!(body instanceof Uint8Array) || body.length === 0 || body.length > MAX_INLINE_SVG_BYTES) continue;
    const bytes = Buffer.from(body);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (`sha256/${digest}` !== file.key) continue;
    const block = buildLayeredMapBlock({ svg: bytes.toString("utf8"), id, lang });
    if (block) maps.set(id, block);
  }
  return maps.size ? maps : null;
}

/**
 * Everything the run view shows, or null when the path does not name a run this instance has.
 *
 * @param {object} db a libsql-shaped client
 * @param {{slug?: string, reportId?: string, runId?: string, lang?: string, deps?: object}} path the
 *   route's own segments, the page's language and the artifacts runtime seam
 * @returns {Promise<null|{project: object, report: object, run: object, version: object|null,
 *   links: string[], moreLinks: number}>}
 */
export async function loadReportRun(db, {
  slug = "", reportId = "", runId = "", lang = "en", deps = {},
} = {}) {
  const project = await projectFor(db, slug);
  if (!project) return null;
  if (!reportId || !runId) return null;

  const { rows: reportRows } = await db.execute({
    sql: "SELECT id, title, project_id FROM reports WHERE id = ? AND project_id = ?",
    args: [reportId, project.id],
  });
  const report = reportRows[0];
  if (!report) return null;

  const { rows: runRows } = await db.execute({
    sql: `SELECT id, report_id, status, error_text
            FROM report_runs WHERE id = ? AND report_id = ?`,
    args: [runId, report.id],
  });
  const run = runRows[0];
  if (!run) return null;

  const { rows: mappedRows } = await db.execute({
    sql: `SELECT artifact_id, n, allowed_links_json FROM report_versions
           WHERE run_id = ? AND report_id = ? LIMIT 1`,
    args: [run.id, report.id],
  });
  const mapped = mappedRows[0] ?? null;
  const allowed = httpLinks(mapped == null ? null : mapped.allowed_links_json);

  let version = null;
  if (mapped != null) {
    const artifactId = text(mapped.artifact_id);
    const n = Number(mapped.n);
    const source = Number.isInteger(n) ? await versionSource(db, artifactId, n) : null;
    version = {
      artifactId,
      n: Number.isInteger(n) ? n : null,
      markdown: source == null ? null : source.markdown,
      itemAnchors: source == null ? [] : source.itemAnchors,
      // The layer switches the version's own assets allow, or null (the page's inert `<img>` stays).
      layeredMaps: source == null
        ? null
        : await loadLayeredMapBlocks(db, deps, {
          artifactId, n, lang, markdown: source.markdown, reportId: text(report.id), runId: text(run.id),
        }),
    };
  }

  const all = carriedLinks(version == null ? null : version.markdown, allowed);

  return {
    project,
    report: { id: text(report.id), title: text(report.title) },
    run: { id: text(run.id), status: text(run.status), errorText: errorLine(run, secretValues()) },
    version,
    links: all.slice(0, MAX_SHOWN_LINKS),
    moreLinks: Math.max(0, all.length - MAX_SHOWN_LINKS),
  };
}