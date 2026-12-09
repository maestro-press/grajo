/**
 * The LIVE-CHART BINDINGS of a blog post (116 R2) — what a published post draws, recorded so the
 * public chart and map endpoints can tell whether the section they are asked for is still the one
 * the owner published.
 *
 * WHY. `data_case_studies`, `data_case_study_sections` and `data_backends` all live in crow.db, which
 * every contained bot can write. A published post's body points at a case-study section
 * (`<figure class="crow-chart" data-section-id="12">`, or the section's own figure
 * `/blog/figures/12-<hash>.png`), and the public endpoints resolve that id through the database. So a
 * bot could repoint a section of a PUBLIC post at another project's dataset and have the owner's
 * page draw rows the owner never published. The publish seal therefore records, for every section the
 * post's content references: the section id, its case study id, that case study's project, a digest of
 * the section's `config` + `sql`, the backend id and the backend's stored database path. The public
 * readers recompute each of those from the rows and serve the section only when they still match —
 * and then run the query against the SEALED path, never the one the row names now.
 *
 * WHAT ELSE IS RECORDED (116 R4, the dataset tie): the DATASET FILE itself. At publish time the seal
 * resolves the backend's stored path to the file's REAL path and computes `datasetBindingDigest` over
 * that real path plus the file's device and inode. A public reader then requires the current real path
 * of the backend's stored path to EQUAL the sealed one (no prefix, no folder match) and the digest to
 * match, so a row repointed at another file — or a file swapped under the same name — draws nothing.
 * The identity is resolved by the HOST (the seal module, via the owner's dataset-path rule); this
 * module only knows how to digest it.
 *
 * THE PROJECT TIE IS PART OF THE BINDING TOO (#355). A sealed chart reads only its OWN project's
 * dataset: a binding is collected only when the section's case study and the backend row it names are
 * filed under the SAME project, and the seal then resolves the stored path through the project tie
 * #353 applies to a project read (`datasetPathForBackendRow` with that project and no
 * `sharedAllowed`). A section that fails either check is NOT bound — the seal records nothing for it,
 * so it draws nothing publicly — and the publish reports it (`CHART_UNBOUND_REASONS`) so the owner can
 * be told. The backend row and the case study are both bot-writable, so this is why the tie is the case
 * study's own project rather than the row's claim about itself.
 *
 * This module imports `node:crypto` and `node:fs` and nothing else, so bot-loadable code (the blog
 * server, a bundle's panel) can collect bindings without touching a key; the seal module is the only
 * thing that MACs them, and it does that on the host.
 */
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";

/** Most section references one post may seal. Past it the extra references are simply not bound. */
export const MAX_SECTION_IDS = 200;

/**
 * Why a referenced section's chart is NOT bound by a publish — a fixed, machine-readable reason the
 * publish reports (model-facing text, never owner-facing copy):
 *
 *   `project-mismatch` — the backend row the section names is filed under another project (or under
 *                       none), so the section's case study and its dataset disagree;
 *   `other-project`    — the stored path is another project's `databases/` file (or a hard link to one);
 *   `shared-dataset`   — the stored path is in the shared `data/datasets/` folder, which a project-tied
 *                       read may not reach;
 *   `unresolvable`     — there is no backend row, no path, or the path is not a readable dataset file.
 */
export const CHART_UNBOUND_REASONS = Object.freeze([
  "other-project", "shared-dataset", "project-mismatch", "unresolvable",
]);

/** `<figure … data-section-id="12" …>` — the hydration hook the renderer allow-lists. */
const SECTION_ATTR = /data-section-id\s*=\s*["']?(\d{1,15})/gi;

/** A case-study section's own figure, `/blog/figures/<section id>-<hash>.png`. */
const SECTION_FIGURE = /\/blog\/figures\/(\d{1,15})-[0-9a-f]{8,64}\.png/gi;

/** A positive safe integer, or null. */
function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function textOf(value) {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * Every case-study section the post's content references, in ascending order, deduped, capped at
 * MAX_SECTION_IDS. Both spellings count: the hydrating `data-section-id` attribute and the section's
 * own static figure URL.
 * @param {string} content the post's markdown/HTML body
 * @returns {number[]}
 */
export function sectionIdsInContent(content) {
  const body = textOf(content);
  const ids = new Set();
  for (const re of [SECTION_ATTR, SECTION_FIGURE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(body)) !== null) {
      const id = positiveInt(m[1]);
      if (id !== null) ids.add(id);
      if (ids.size >= MAX_SECTION_IDS) break;
    }
    if (ids.size >= MAX_SECTION_IDS) break;
  }
  return [...ids].sort((a, b) => a - b).slice(0, MAX_SECTION_IDS);
}

/**
 * The digest of what a section DRAWS: its `config` text plus its `sql` text, exactly as stored. A
 * change to either after publishing is a different chart, so the seal no longer matches it.
 * @param {string|null} config
 * @param {string|null} sql
 * @returns {string} 64 hex characters
 */
export function sectionBindingDigest(config, sql) {
  return createHash("sha256")
    .update(JSON.stringify({ config: textOf(config), sql: textOf(sql) }))
    .digest("hex");
}

/** One binding in the canonical shape the seal MACs and the readers compare. */
export function canonicalChartBinding(b = {}) {
  const sectionId = positiveInt(b.section_id ?? b.sectionId);
  const caseStudyId = positiveInt(b.case_study_id ?? b.caseStudyId);
  const digest = String(b.digest ?? "");
  if (sectionId === null || caseStudyId === null) return null;
  if (!/^[0-9a-f]{64}$/.test(digest)) return null;
  const projectId = b.project_id === null || b.project_id === undefined ? null : positiveInt(b.project_id);
  const backendId = b.backend_id === null || b.backend_id === undefined ? null : positiveInt(b.backend_id);
  const path = b.path === null || b.path === undefined ? null : String(b.path);
  if (path !== null && path.length > 4096) return null;
  // The dataset file's identity digest (116 R4). A binding sealed before it existed reads as null,
  // which no current file can equal: that section is refused rather than served on a guess.
  const rawDataset = b.dataset_digest === undefined ? null : b.dataset_digest;
  const datasetDigest = rawDataset === null ? null : String(rawDataset);
  if (datasetDigest !== null && !/^[0-9a-f]{64}$/.test(datasetDigest)) return null;
  return [sectionId, caseStudyId, projectId, digest, backendId, path, datasetDigest];
}

/**
 * The digest of one dataset FILE's identity: its real path, its device and its inode (116 R4). Bound
 * INSIDE the publish seal, so a reader that recomputes it over the file the rows name today gets a
 * different answer exactly when the file is not the one the owner published against.
 *
 * WHAT IT DOES NOT COVER, stated: this binds WHICH file (real path, device, inode), never its
 * CONTENTS. Datasets are live data by design, so an in-place rewrite of the very same file keeps the
 * digest and the sealed section then reads the rewritten rows. Reaching that needs write access to the
 * file — uncontained same-uid code on the Crow host (the Tier A boundary this whole seal shares); a
 * contained bot cannot reach a project's `databases/` folder, and every owned file the seal binds is
 * also out of a bot's write paths.
 * @param {{path: string, dev: number, ino: number}} file
 * @returns {string} 64 hex characters
 */
export function datasetBindingDigest({ path, dev, ino }) {
  return createHash("sha256")
    .update(JSON.stringify({ v: 1, path: String(path), dev: Number(dev), ino: Number(ino) }))
    .digest("hex");
}

/**
 * The file a `data_backends` stored path resolves to RIGHT NOW: `{path (the real path), dev, ino,
 * digest}`, or null when it is not a file that can be read. The seal module judges whether the path
 * may be a dataset at all (the owner's rule) at publish time; this is the plain resolution a reader
 * compares against the sealed answer, so it never invents a path or a digest.
 * @param {string|null|undefined} p the backend's stored path
 */
export function datasetFileBinding(p) {
  if (typeof p !== "string" || p === "") return null;
  let real;
  try { real = realpathSync(p); } catch { return null; }
  let st;
  try { st = statSync(real); } catch { return null; }
  if (!st.isFile()) return null;
  return { path: real, dev: st.dev, ino: st.ino, digest: datasetBindingDigest({ path: real, dev: st.dev, ino: st.ino }) };
}

/**
 * A binding list in canonical form: one entry per section id (the first wins), ascending by section
 * id. Junk entries are DROPPED here — this runs on values the caller just collected — while the seal
 * file's own reader treats junk in the file as corruption (fail closed).
 * @param {Array} list
 * @returns {Array<Array>}
 */
export function canonicalChartList(list) {
  if (!Array.isArray(list)) return [];
  const bySection = new Map();
  for (const raw of list) {
    const entry = Array.isArray(raw)
      ? canonicalChartBinding({
        section_id: raw[0], case_study_id: raw[1], project_id: raw[2], digest: raw[3], backend_id: raw[4],
        path: raw[5], dataset_digest: raw[6],
      })
      : canonicalChartBinding(raw);
    if (!entry) continue;
    if (!bySection.has(entry[0])) bySection.set(entry[0], entry);
  }
  return [...bySection.values()].sort((a, b) => a[0] - b[0]);
}

/** `{backend_id}` out of a section's `config` JSON, or null. */
function backendIdOf(configJson) {
  if (!configJson) return null;
  let config;
  try { config = JSON.parse(configJson); } catch { return null; }
  return positiveInt(config?.backend_id);
}

/** `{path}` out of a `data_backends.connection_ref` JSON, or null. */
function backendPathOf(connectionRef) {
  if (!connectionRef) return null;
  try {
    const ref = JSON.parse(connectionRef);
    return typeof ref?.path === "string" && ref.path ? ref.path : null;
  } catch {
    return null;
  }
}

/**
 * Collect the live-chart bindings of one post's content, from the database AS IT STANDS NOW (the
 * caller runs this on the owner's publish, right after the row write).
 *
 * A host without the data-dashboard's tables binds nothing; a reference to a section that does not
 * exist binds nothing. Both are the same answer to the readers: that section is not one this post
 * published, so it does not draw.
 *
 * THE PROJECT TIE (#355) is decided here, on the two bot-writable rows: a section is bound only when
 * its case study and the `data_backends` row its `config` names are filed under the SAME project. The
 * seal then re-judges the stored path against that project (`bindChartDatasets`), so a chart can never
 * be filed under one project and read another project's file — or the shared `datasets/` folder.
 *
 * @param {object} db
 * @param {string} content the post's body
 * @returns {Promise<Array<Array>>} canonical bindings (the sections that ARE bound)
 */
export async function collectChartBindings(db, content) {
  return (await collectChartBindingsDetailed(db, content)).charts;
}

/**
 * `collectChartBindings`, plus the sections it could NOT bind and why — the form a publish uses, so the
 * model can tell the owner which charts will draw nothing (never a whole-publish failure: one untied
 * section must not cost the owner the post).
 *
 * `unbound` entries are `{sectionId, caseStudyId, reason}` with `reason` one of
 * `CHART_UNBOUND_REASONS`. A section whose `config` names NO backend is still bound (there is nothing
 * to tie; it is a section that draws no dataset), exactly as before.
 *
 * @param {object} db
 * @param {string} content the post's body
 * @returns {Promise<{charts: Array<Array>, unbound: Array<{sectionId: number, caseStudyId: number, reason: string}>}>}
 */
export async function collectChartBindingsDetailed(db, content) {
  const ids = sectionIdsInContent(content);
  if (ids.length === 0) return { charts: [], unbound: [] };
  const placeholders = ids.map(() => "?").join(", ");
  let sections = [];
  try {
    ({ rows: sections } = await db.execute({
      sql: `SELECT s.id AS section_id, s.case_study_id, s.config, s.sql, cs.project_id
              FROM data_case_study_sections s
              JOIN data_case_studies cs ON cs.id = s.case_study_id
             WHERE s.id IN (${placeholders})`,
      args: ids,
    }));
  } catch {
    // No data-dashboard tables on this host (the bundle is optional): nothing to bind.
    return { charts: [], unbound: [] };
  }
  if (sections.length === 0) return { charts: [], unbound: [] };

  const backendIds = [...new Set(sections.map((r) => backendIdOf(r.config)).filter((id) => id !== null))];
  const rowByBackend = new Map();
  if (backendIds.length > 0) {
    try {
      const { rows: backends } = await db.execute({
        sql: `SELECT id, project_id, backend_type, connection_ref FROM data_backends
               WHERE id IN (${backendIds.map(() => "?").join(", ")})`,
        args: backendIds,
      });
      for (const b of backends) rowByBackend.set(Number(b.id), b);
    } catch {
      // No data_backends table: every section that NAMES a backend is unbound below (fail closed).
    }
  }

  const charts = [];
  const unbound = [];
  for (const r of sections) {
    const sectionId = positiveInt(r.section_id);
    const caseStudyId = positiveInt(r.case_study_id);
    // A row this module cannot name is not a section a reader could ever be asked for: skip it silently.
    if (sectionId === null || caseStudyId === null) continue;
    const backendId = backendIdOf(r.config);
    const unboundEntry = (reason) => unbound.push({ sectionId, caseStudyId, reason });

    if (backendId === null) {
      // A section with no backend draws no dataset at all: nothing to tie, exactly as before.
      charts.push({
        section_id: sectionId,
        case_study_id: caseStudyId,
        project_id: positiveInt(r.project_id),
        digest: sectionBindingDigest(r.config, r.sql),
        backend_id: null,
        path: null,
      });
      continue;
    }

    const backendRow = rowByBackend.get(backendId) ?? null;
    if (!backendRow || String(backendRow.backend_type) !== "sqlite") {
      unboundEntry("unresolvable");
      continue;
    }
    const caseStudyProjectId = positiveInt(r.project_id);
    const backendProjectId = positiveInt(backendRow.project_id);
    // THE PROJECT TIE (#355): the backend must be filed under the case study's OWN project. Neither
    // value is trusted on its own (both rows are bot-writable), but their disagreement is exactly the
    // repointing a publish must not seal.
    if (caseStudyProjectId === null || backendProjectId === null || backendProjectId !== caseStudyProjectId) {
      unboundEntry("project-mismatch");
      continue;
    }
    const path = backendPathOf(backendRow.connection_ref);
    if (path === null) {
      unboundEntry("unresolvable");
      continue;
    }
    charts.push({
      section_id: sectionId,
      case_study_id: caseStudyId,
      project_id: caseStudyProjectId,
      digest: sectionBindingDigest(r.config, r.sql),
      backend_id: backendId,
      path,
    });
  }

  return { charts: canonicalChartList(charts), unbound };
}

/**
 * Does a sealed binding still describe the section as it stands now?
 *
 * The PATH is compared too: the binding records the backend's stored path at publish time, and the
 * caller passes the path the `data_backends` row names NOW. A row repointed at another dataset is a
 * different chart, so every reader (chart config, chart data, geojson, figure) refuses it — and the
 * readers that run SQL still use `binding[5]`, the sealed path, never the row's.
 *
 * And the FILE's identity is compared too (116 R4): the binding's `dataset_digest` is over the sealed
 * real path, device and inode, and `current.datasetDigest` is recomputed from the file the rows name
 * now. A binding sealed before the digest existed carries null, which never equals a live file's
 * digest — so a tampered or pre-R4 section draws nothing rather than being served on a guess.
 *
 * `current.path` is the backend's stored path resolved to its REAL path NOW (never a prefix and never
 * a folder match): a row repointed anywhere else is a different chart.
 * @param {Array} binding a canonical binding
 * @param {{sectionId: number, caseStudyId: number, projectId: number|null, digest: string,
 *          backendId: number|null, path: string|null, datasetDigest?: string|null}} current what the
 *        rows say now
 * @returns {boolean}
 */
export function chartBindingMatches(binding, current) {
  if (!Array.isArray(binding) || (binding.length !== 6 && binding.length !== 7)) return false;
  const [sectionId, caseStudyId, projectId, digest, backendId, path] = binding;
  const datasetDigest = binding.length === 7 ? binding[6] : null;
  return sectionId === current.sectionId
    && caseStudyId === current.caseStudyId
    && (projectId ?? null) === (current.projectId ?? null)
    && digest === current.digest
    && (backendId ?? null) === (current.backendId ?? null)
    && (path ?? null) === (current.path ?? null)
    && (datasetDigest ?? null) === (current.datasetDigest ?? null);
}