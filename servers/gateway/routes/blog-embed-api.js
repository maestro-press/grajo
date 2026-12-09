/**
 * Public blog embed API — read-only JSON endpoints that hydrate static
 * <figure> fallbacks into live Chart.js / Leaflet widgets on published
 * case-study posts.
 *
 * Mounted BEFORE blogPublicRouter in gateway/index.js so /blog/api/*
 * does not collide with blog-public.js's /blog/:slug catch-all. The
 * slug handler also has a belt-and-suspenders guard for 'api', 'figures',
 * 'feed.xml', etc.
 *
 * Authorization: there are TWO rules, and each reads its OWN name space:
 * (1) a case-study section (the /blog/api/* endpoints, and a figure named
 * `<sectionId>-<hash>.png`) must belong to a blog post that SERVES on the public
 * site (116: published+public, and — the publish seal's decision — one the
 * owner published as it stands); (2) a figure named `p<postId>-<hash>.png` is
 * granted by a SERVING POST whose own `content` names that exact file
 * (`/blog/figures/<filename>` — the shape the data-dashboard republish writes).
 * The two name spaces exist so neither rule can grant the other's figures: a
 * bare `<digits>-…` name is judged by the SECTION rule ONLY, and a `p<digits>-…`
 * name by the POST rule ONLY, so a private section's figure can never be served
 * because a same-numbered post is public. If the owner flips a post back to
 * private, these endpoints immediately return 404 for that post's sections and
 * figures.
 *
 * 116 R2 — WHAT A SEALED POST SHOWS. A post with no seal entry yet (pre-era, an
 * install that has not reached the epoch) is served as it always was. A post the
 * owner published carries the live-chart BINDINGS of that publish
 * (`servers/blog/chart-bindings.js`) inside its seal, and once that seal
 * verifies, a chart, a map or a section's figure is served ONLY when the seal
 * binds it — same section, case study, project, `config` + `sql` digest,
 * backend and the backend's CURRENT stored path — and the dataset query runs
 * against the SEALED backend path, never the row `data_backends` names now.
 * Repointing a public section at another project's dataset after publishing
 * therefore draws nothing.
 *
 * 116 R4 — THE DATASET FILE IS BOUND EXACTLY. The seal also records the dataset's
 * REAL path and a digest over that path, its device and its inode, and the
 * readers require the backend row's path to resolve to EXACTLY that real path
 * (no prefix and no folder match) with the digest matching (see
 * `currentBackendFile`). So a row repointed at another file and a file swapped
 * under the same name both draw nothing. The project tie #353 applies to a
 * project read applies to a SEALED section too (#355): the sealed path is
 * re-judged against the case study's own project with the shared `datasets/`
 * folder out of reach, which is why the seal itself refuses to bind a
 * `datasets/` file or another project's `databases/` file. An UNSEALED
 * (pre-era) section keeps the tie exactly as before.
 *
 * 116 R3 — THE SECTION DECIDES FIRST. `judgedSection` asks whether ANY live,
 * MAC-verified seal entry binds the section id before it looks at the post the
 * section's case study names NOW: such a binding requires the section's current
 * post to be the binding's own post (so repointing `data_case_studies.blog_post_id`
 * onto an unsealed, pre-era-served post skips nothing) and that post to still
 * serve under its seal. Only a section NO live seal binds falls back to the
 * pre-era row-based rule. The geojson route additionally re-reads
 * `data_backends` before forwarding `backend_id`, because the tea-maps endpoint
 * resolves that id itself: a sealed section is forwarded only while the row
 * still names the sealed path.
 *
 * Rate limits (tieredRateLimit, 60s window). First matching tier wins:
 *   - Tailscale-User-Login header present → 600 req/min per login
 *   - Tailscale-Funnel-Request header present → 200 req/min shared anonymous
 *   - Otherwise (direct tailnet / localhost) → 1200 req/min per IP
 * Keyed via ipKeyGenerator for IPv6 correctness.
 */

import express, { Router } from "express";
import { ipKeyGenerator } from "express-rate-limit";
import { tieredRateLimit } from "../middleware/rate-limit.js";
import { join, resolve } from "node:path";
import { createDbClient } from "../../db.js";
import { runReadOnlyQueryAsync, datasetPathForBackendRow, resolveDatasetPath } from "../../shared/sqlite-datasets.js";
import { getObject } from "../../storage/s3-client.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { figuresBucket, figureGatewayUrl } from "../../blog/figures-bucket.js";
import { PUBLIC_VIEW_COLUMNS } from "../../blog/public-view.js";
import { chartBindingMatches, datasetFileBinding, sectionBindingDigest } from "../../blog/chart-bindings.js";
import { sealedChartBindings, verifyPublicPost } from "../../shared/blog-publish-seal.js";

// Tailscale Serve only exposes /blog/* to the funnel (per the April
// 2026 security fix that narrowed the public surface). The blog-hydrate
// script + its vendored deps (Chart.js, Leaflet, shared renderer) must
// therefore live under /blog/* too — the /bundles/* path works inside
// the tailnet but 404s over the public URL. We static-mount the
// tea-maps bundle's client assets under /blog/assets/* here, from
// CROW_BLOG_HYDRATE_ASSETS_DIR or this instance's installed bundle copy.
function hydrateAssetsDir(env = process.env) {
  return env.CROW_BLOG_HYDRATE_ASSETS_DIR || join(resolveCrowHome(env), "bundles", "tea-maps");
}

const MAX_ROWS = 5000;

// Budget per 60-second window. Each chapter hydrate fetches
// config.json + data.json for every chart (~2× chart count) + 1
// geojson per map — Ch 4D Cleveland alone is 30 × 2 + 5 = 65 calls
// on a fresh load. Previous 60/min ceiling caused widespread 429s
// and alt-text-only rendering. Numbers below accommodate 1–2 chapter
// loads per minute comfortably. First matching tier wins.
const embedLimiter = tieredRateLimit({
  windowMs: 60 * 1000,
  tiers: [
    {
      // Only a login tailscaled asserted (servers/shared/peer-class.js); a
      // client-supplied header is not a tier and not a key.
      match: (req) => !!req.crowPeer?.tailnetLogin,
      key: (req) => `tsuser:${String(req.crowPeer.tailnetLogin).toLowerCase()}`,
      max: 600,
    },
    {
      match: (req) => !!req.headers["tailscale-funnel-request"],
      key: () => "funnel:shared",
      max: 200,
    },
    { key: (req) => `ip:${ipKeyGenerator(req.ip || "")}`, max: 1200 },
  ],
  message: { error: "Too many requests" },
});

async function loadPublishedSection(db, sectionId) {
  const { rows } = await db.execute({
    sql: `SELECT s.*, cs.blog_post_id, cs.project_id AS case_study_project_id,
                 bp.status AS bp_status, bp.visibility AS bp_visibility
            FROM data_case_study_sections s
            JOIN data_case_studies cs ON cs.id = s.case_study_id
            LEFT JOIN blog_posts bp ON bp.id = cs.blog_post_id
           WHERE s.id = ?`,
    args: [sectionId],
  });
  if (rows.length === 0) return null;
  const row = rows[0];
  if (!row.blog_post_id) return null;
  if (row.bp_status !== "published") return null;
  if (row.bp_visibility !== "public") return null;
  return row;
}

/**
 * One case-study section as the rows stand now, with the post its case study names NOW (the columns the
 * two rules below need). `judgedSection` decides what may be served; this only reads.
 */
async function loadSectionRow(db, sectionId) {
  const { rows } = await db.execute({
    sql: `SELECT s.*, cs.blog_post_id, cs.project_id AS case_study_project_id,
                 bp.status AS bp_status, bp.visibility AS bp_visibility
            FROM data_case_study_sections s
            JOIN data_case_studies cs ON cs.id = s.case_study_id
            LEFT JOIN blog_posts bp ON bp.id = cs.blog_post_id
           WHERE s.id = ?`,
    args: [sectionId],
  });
  return rows[0] || null;
}

/** The public-view row of one blog post — what the publish seal hashes (116 R1/R2). */
async function loadPostView(db, postId) {
  const { rows } = await db.execute({
    sql: `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts WHERE id = ?`,
    args: [postId],
  });
  return rows[0] || null;
}

/**
 * A case-study section AS THE PUBLIC MAY SERVE IT (116 R2/R3).
 *
 * THE SECTION DECIDES FIRST (R3). A live, MAC-verified seal entry that BINDS this section id is the
 * authority: the section's CURRENT post must be that binding's own post id and still serve under its
 * seal, and the binding must still describe the section as the rows stand now (case study, project,
 * `config` + `sql` digest, backend, and the backend's CURRENT stored path). Only when NO live seal
 * binds the section may the pre-era row-based rule apply (the section's case study belongs to a
 * published+public post that serves pre-era, exactly as before this change). That ordering is what
 * closes repointing: moving `data_case_studies.blog_post_id` at a sealed section onto an unsealed
 * (pre-era-served) post used to skip the binding entirely.
 *
 * @returns {Promise<{section: object, binding: Array|null}|null>} null means 404
 */
async function judgedSection(db, sectionId) {
  const section = await loadSectionRow(db, sectionId);
  if (!section) return null;
  const postId = section.blog_post_id == null ? null : Number(section.blog_post_id);

  const config = parseConfig(section.config);
  const backendId = config.backend_id == null
    ? null
    : (Number.isSafeInteger(Number(config.backend_id)) ? Number(config.backend_id) : null);
  const current = {
    sectionId: Number(sectionId),
    caseStudyId: Number(section.case_study_id),
    projectId: section.case_study_project_id == null ? null : Number(section.case_study_project_id),
    digest: sectionBindingDigest(section.config, section.sql),
    backendId,
    // Filled below, and only for a section a live seal binds: the backend's file AS IT STANDS NOW (its
    // real path, and the digest over that path, device and inode). A sealed binding names the file the
    // owner published against; a bot repointing `data_backends`, or swapping the file at that path, is
    // a mismatch.
    path: null,
    datasetDigest: null,
  };

  // 1. ANY live seal that binds this section decides it, whatever post the case study names now.
  const bindings = sealedChartBindings(sectionId);
  if (bindings.length > 0) {
    if (postId === null) return null;
    const file = backendId === null ? null : await currentBackendFile(db, backendId);
    current.path = file === null ? null : file.path;
    current.datasetDigest = file === null ? null : file.digest;
    const candidates = bindings.filter((candidate) => candidate.postId === postId);
    if (candidates.length === 0) return null; // repointed at another post: never the binding's own
    const post = await loadPostView(db, postId);
    if (!post) return null;
    if (post.status !== "published" || post.visibility !== "public") return null;
    const verdict = verifyPublicPost(post);
    if (!verdict.serve || verdict.reason !== "sealed") return null;
    for (const candidate of candidates) {
      if (chartBindingMatches(candidate.binding, current)) return { section, binding: candidate.binding };
    }
    return null;
  }

  // 2. No live seal binds this section: the pre-era row-based rule, exactly as before.
  const published = await loadPublishedSection(db, sectionId);
  if (!published) return null;
  const post = await loadPostView(db, published.blog_post_id);
  if (!post) return null;
  const verdict = verifyPublicPost(post);
  if (!verdict.serve) return null;
  if (verdict.reason !== "sealed") return { section: published, binding: null };
  // A sealed post whose seal binds no section here: nothing to serve on a guess.
  return null;
}

/**
 * The second figure rule: the filename is a POST's own figure — `p<digits>-<hash>.png` — the digits are
 * that blog POST's id, and the post SERVES (116 R2: the publish seal's decision, so a row a bot flipped
 * to published or edited after publishing grants nothing) and its own body names THIS file.
 *
 * A pre-era published post serves as it does today, so an install's existing figures keep loading.
 * The two name spaces still exist so neither rule can grant the other's figures (see the header).
 *
 * One parameterized query, `instr(content, ?) > 0` rather than LIKE: a `%`
 * or `_` in an artifact name would be a wildcard under LIKE and mean nothing
 * here. The filename itself is already constrained by the route's regex.
 */
async function loadPublishedPostNamingFigure(db, postId, filename) {
  const post = await loadPostView(db, postId);
  if (!post) return false;
  // The row's own claim FIRST (as the query used to require), then the seal's decision: a draft or a
  // non-public row is not public whatever a pre-era seal would say about the row's contents.
  if (post.status !== "published" || post.visibility !== "public") return false;
  if (!verifyPublicPost(post).serve) return false;
  return String(post.content || "").includes(`/blog/figures/${filename}`);
}

/**
 * `{path, dev, ino, digest}` of the file a `data_backends` row names RIGHT NOW — the REAL path it
 * resolves to and the digest over that path, its device and its inode — or null.
 *
 * This is the comparison side of the SEALED rule (116 R4), never a grant: the caller requires this
 * `path` to equal the sealed real path exactly (no prefix, no folder match) and this `digest` to equal
 * the sealed one. The project tie is applied beside it (`sealedFileAllowedHere`, and the child's own
 * re-application at the read), not here: this is only "which file does the row name right now".
 */
async function currentBackendFile(db, backendId) {
  const { rows } = await db.execute({
    sql: "SELECT connection_ref FROM data_backends WHERE id = ? AND backend_type = 'sqlite'",
    args: [backendId],
  });
  if (rows.length === 0) return null;
  let stored = null;
  try {
    const ref = JSON.parse(String(rows[0].connection_ref ?? ""));
    stored = ref && typeof ref === "object" && typeof ref.path === "string" && ref.path ? ref.path : null;
  } catch { stored = null; }
  return datasetFileBinding(stored);
}

/**
 * May a SEALED section read the file its seal names, HERE and NOW (#355)?
 *
 * The seal binds the dataset through the project tie at publish time (`bindChartDatasets`), so a
 * current seal only ever names the case study's OWN project's `databases/` file. This re-applies the
 * same rule to the path the seal names — `resolveDatasetPath` with the case study's project and NO
 * `sharedAllowed`, exactly as #353 resolves a project read — so a seal written before #355 (which
 * could name the shared `datasets/` folder) stops serving instead of being read under the owner's old
 * approval. `path` is the file's REAL path (sealed and current), and it must be the one the tie
 * accepts.
 * @param {string} sealedPath the sealed real path
 * @param {number} caseStudyProjectId the project the section's case study is filed under
 * @returns {boolean}
 */
function sealedFileAllowedHere(sealedPath, caseStudyProjectId) {
  if (!Number.isSafeInteger(caseStudyProjectId) || caseStudyProjectId < 1) return false;
  try {
    const check = resolveDatasetPath(sealedPath, { projectId: caseStudyProjectId });
    return check.ok === true && check.path === sealedPath;
  } catch {
    return false;
  }
}

/**
 * The dataset file a published section may read, and the device+inode it had when it was judged — or
 * null.
 *
 * THE UNSEALED (PRE-ERA) READER'S RULE, unchanged. THE CALLER IS A PUBLIC VISITOR, so this is a
 * non-owner read with no caller project of its own: the only project it may be tied to is the one the
 * SECTION's own case study is filed under. Both rows live in bot-writable crow.db, so neither is trusted
 * on its own: the backend must be filed under the case study's project (`data_backends.project_id =
 * data_case_studies.project_id`), it is then judged with that project as the tie and the shared
 * `datasets/` folder out of reach, and the answer carries the checked file's device+inode so the query
 * is pinned to THAT file.
 *
 * A SEALED section does not come through here at all (116 R4): its seal names the exact real path and
 * file identity the owner published against, and THAT is the rule it is judged by — plus, since #355,
 * the same project tie (`sealedFileAllowedHere`).
 * RESIDUAL, stated: every column this tie compares is bot-writable
 * (`data_case_studies.project_id`, `data_backends.project_id` and the stored path). For a pre-era
 * section a contained bot can point its own case study at another project, add a backend row filed
 * under that project that points at that project's `databases/` file, and this route then serves that
 * project's rows publicly — no worse than before the tie. The fix for a SEALED post is the one that is
 * built: the binding is sealed at the owner's publish with a host-only MAC, through the project tie
 * (#355), so an edited row or an untied dataset draws nothing.
 */
async function resolveBackendPath(db, backendId, sectionId) {
  const { rows } = await db.execute({
    sql: `SELECT b.connection_ref, b.project_id, cs.project_id AS case_study_project_id
            FROM data_backends b
            JOIN data_case_study_sections s ON s.id = ?
            JOIN data_case_studies cs ON cs.id = s.case_study_id
           WHERE b.id = ? AND b.backend_type = 'sqlite'
             AND b.project_id = cs.project_id`,
    args: [sectionId, backendId],
  });
  if (rows.length === 0) return null;
  const row = rows[0];
  const caseStudyProjectId = Number(row.case_study_project_id);
  if (!Number.isSafeInteger(caseStudyProjectId) || caseStudyProjectId <= 0) return null;
  if (Number(row.project_id) !== caseStudyProjectId) return null;
  try {
    const check = datasetPathForBackendRow(row, { projectId: caseStudyProjectId });
    return check.ok ? check : null;
  } catch {
    // A file that vanished between the check and the stat is not available either.
    return null;
  }
}

// Section SQL runs through the shared dataset helper: the backend path must
// be a dataset (never one of Crow's own databases), the connection is
// read-only, one statement, row and byte caps, in a child process with a
// time limit — this endpoint is public, so it must never block the gateway.
// The `expect` pin is the file the resolver above judged, and the query child
// re-applies the same project tie where it opens the path, so a file swapped in
// between is refused instead of read.
//
// A SEALED section is judged by its seal's own file — real path, device and inode — and by the SAME
// project tie (`sealedFileAllowedHere`, and the child re-applies `projectId` where it opens the path),
// so neither the seal nor the tie can widen the other. The pin still refuses a swapped file.
async function runSectionSql(dbPath, sql, expect, projectId = null) {
  const { columns, rows } = await runReadOnlyQueryAsync(dbPath, sql, {
    maxRows: MAX_ROWS,
    expect,
    ...(projectId == null ? {} : { projectId }),
  });
  return { columns, rows };
}

function parseConfig(configStr) {
  if (!configStr) return {};
  try { return JSON.parse(configStr); } catch { return {}; }
}

export function blogEmbedApiRouter({ storage = {} } = {}) {
  const router = Router();
  // Test seam for the object store (the same one routes/blog-public.js takes):
  // production passes nothing and the storage client is used as-is.
  const storageGetObject = storage.getObject || getObject;

  router.use("/blog/api", embedLimiter);
  // /blog/figures/* is NOT rate-limited: the PNGs are immutable,
  // hash-keyed, cache-control=immutable, and only reachable for a
  // published+public gate (a case-study section of one, for a bare `<id>-…` name,
  // OR a published+public post whose own body names a `p<id>-…` file) checked
  // per request.
  // A single Ch 4D page load embeds 35 figures; a 60/min ceiling
  // broke cross-chapter navigation entirely.

  // Static hydration assets — served under /blog/* so they ride the
  // Tailscale Serve path allowlist. Files are public by design (read-only
  // JS + CSS + image sprites). The underlying bundle dirs are on disk;
  // express.static sets proper Content-Type.
  const staticOpts = { maxAge: "1h", index: false, dotfiles: "deny" };
  const TEA_MAPS_DIR = hydrateAssetsDir();
  router.use(
    "/blog/assets/shared",
    express.static(resolve(TEA_MAPS_DIR, "shared"), staticOpts),
  );
  router.use(
    "/blog/assets/leaflet",
    express.static(
      resolve(TEA_MAPS_DIR, "panel", "vendor", "leaflet-1.9.4"),
      staticOpts,
    ),
  );

  router.get("/blog/api/chart/:section_id(\\d+).json", async (req, res) => {
    const db = createDbClient();
    try {
      const sectionId = Number(req.params.section_id);
      // 116 R2: the section serves only while the post that published it still does, and — once that
      // post is a SEALED one — only while the section is the one the seal binds.
      const judged = await judgedSection(db, sectionId);
      if (!judged || judged.section.section_type !== "chart") return res.status(404).json({ error: "not_found" });
      const section = judged.section;

      const config = parseConfig(section.config);
      res.set("Cache-Control", "public, max-age=300");
      res.json({
        section_id: sectionId,
        title: section.title,
        caption: section.caption || "",
        config,
      });
    } catch (err) {
      console.warn("[blog-embed-api] chart config error:", err.message);
      res.status(500).json({ error: "internal_error" });
    } finally {
      db.close();
    }
  });

  router.get("/blog/api/chart/:section_id(\\d+)/data.json", async (req, res) => {
    const db = createDbClient();
    try {
      const sectionId = Number(req.params.section_id);
      const judged = await judgedSection(db, sectionId);
      if (!judged || judged.section.section_type !== "chart") return res.status(404).json({ error: "not_found" });
      const section = judged.section;
      if (!section.sql) return res.status(400).json({ error: "section_has_no_sql" });
      // A section is readable only while the case study it belongs to still exists: without that
      // project there is no tie to judge its backend against.
      if (!Number.isSafeInteger(Number(section.case_study_project_id))) {
        return res.status(500).json({ error: "backend_unavailable" });
      }

      const config = parseConfig(section.config);
      if (!config.backend_id) return res.status(400).json({ error: "section_missing_backend_id" });
      // THE SEALED FILE (116 R2/R4): a sealed section's query runs against the dataset file sealed at
      // publish time — its REAL path and the file identity sealed with it — never the one `data_backends`
      // names now (that row is bot-writable). `judgedSection` compared both already; this re-read is the
      // pin the query process is held to, so a file swapped after the check is refused instead of read.
      const sealed = judged.binding;
      const sealedFile = sealed ? datasetFileBinding(sealed[5]) : null;
      if (sealed && (!sealedFile || sealedFile.digest !== (sealed[6] ?? null))) {
        return res.status(404).json({ error: "not_found" });
      }
      // A pre-era section (no seal entry) keeps reading its backend row as before.
      const backend = sealed ? null : await resolveBackendPath(db, Number(config.backend_id), sectionId);
      const dbPath = sealed ? sealedFile.path : (backend ? backend.path : null);
      if (!dbPath) return res.status(500).json({ error: "backend_unavailable" });
      // THE PROJECT TIE (#355), for a sealed read too: the sealed file must still be one the section's
      // own project may read (its `databases/` folder and nothing else — never the shared `datasets/`
      // folder), so a seal written before this rule serves nothing rather than a bare read.
      const caseStudyProjectId = Number(section.case_study_project_id);
      if (sealed && !sealedFileAllowedHere(sealedFile.path, caseStudyProjectId)) {
        return res.status(404).json({ error: "not_found" });
      }

      // Both branches read through the SAME project tie: the sealed one against the case study's own
      // project (with the pin on the sealed file's device+inode), the pre-era one against the backend
      // row's file. Neither can reach another project's dataset or the shared `datasets/` folder.
      const { columns, rows } = await runSectionSql(
        dbPath,
        section.sql,
        sealed ? { dev: sealedFile.dev, ino: sealedFile.ino } : (backend ? { dev: backend.dev, ino: backend.ino } : null),
        caseStudyProjectId,
      );
      res.set("Cache-Control", "public, max-age=60");
      res.json({ section_id: sectionId, columns, rows, row_count: rows.length });
    } catch (err) {
      console.warn("[blog-embed-api] chart data error:", err.message);
      res.status(500).json({ error: "internal_error" });
    } finally {
      db.close();
    }
  });

  router.get("/blog/api/geojson/:section_id(\\d+).json", async (req, res) => {
    const db = createDbClient();
    try {
      const sectionId = Number(req.params.section_id);
      const judged = await judgedSection(db, sectionId);
      if (!judged || judged.section.section_type !== "map") return res.status(404).json({ error: "not_found" });
      const section = judged.section;

      // The parameters below are the section's `config` — and for a SEALED post the digest just matched
      // is over exactly that config text, so what is forwarded is the sealed config's own values.
      const config = parseConfig(section.config);
      // 116 R3/R4: the tea-maps endpoint resolves `backend_id` ITSELF, from `data_backends` as it stands
      // now. A sealed section may only be forwarded while that row still names the SEALED file — the real
      // path and the file identity the owner published against, and (#355) a file the section's own
      // project may read — so a bot repointing the backend draws nothing here either.
      if (judged.binding) {
        const sealedPath = typeof judged.binding[5] === "string" && judged.binding[5] ? judged.binding[5] : null;
        const file = config.backend_id == null ? null : await currentBackendFile(db, Number(config.backend_id));
        if (!sealedPath || !file || file.path !== sealedPath || file.digest !== (judged.binding[6] ?? null)) {
          return res.status(404).json({ error: "not_found" });
        }
        if (!sealedFileAllowedHere(sealedPath, Number(section.case_study_project_id))) {
          return res.status(404).json({ error: "not_found" });
        }
      }
      const params = new URLSearchParams();
      if (config.backend_id != null) params.set("backend_id", String(config.backend_id));
      if (config.metric) params.set("metric", config.metric);
      if (config.year) params.set("year", config.year);
      if (config.region) params.set("region", String(config.region));
      if (config.county) params.set("county", config.county);

      const upstreamUrl = `${figureGatewayUrl()}/bundles/tea-maps/api/geojson?${params.toString()}`;
      const upstream = await fetch(upstreamUrl);
      res.status(upstream.status);
      res.set("Cache-Control", "public, max-age=300");
      res.set("Content-Type", upstream.headers.get("content-type") || "application/json");
      const coverage = upstream.headers.get("x-join-coverage");
      if (coverage) res.set("X-Join-Coverage", coverage);
      const body = await upstream.text();
      res.send(body);
    } catch (err) {
      console.warn("[blog-embed-api] geojson proxy error:", err.message);
      res.status(502).json({ error: "geojson_upstream_error" });
    } finally {
      db.close();
    }
  });

  router.get("/blog/figures/:filename", async (req, res) => {
    const filename = String(req.params.filename || "");
    // TWO NAME SPACES, ONE RULE EACH. A bare `<digits>-<8..64 hex>.png` is a case-study SECTION's
    // figure and is judged by the section rule ONLY; `p<digits>-<8..64 hex>.png` is a POST's own
    // figure and is judged by the post rule ONLY. Reading the digits as "either id" was a confused-id
    // grant: a private section S's `S-<h>.png` was served whenever post S happened to be published,
    // public and naming that file in its body. Anything else is the same 400 as before.
    const sectionMatch = /^(\d+)-[0-9a-f]{8,64}\.png$/.exec(filename);
    const postMatch = /^p(\d+)-[0-9a-f]{8,64}\.png$/.exec(filename);
    if (!sectionMatch && !postMatch) return res.status(400).json({ error: "bad_filename" });

    const db = createDbClient();
    try {
      //  (1) `<digits>-<hash>.png`: the digits name a case-study SECTION whose case study belongs to a
      //      published+public post (unchanged), and nothing else is consulted.
      //  (2) `p<digits>-<hash>.png`: the digits name a published+public blog POST whose own body names
      //      this exact filename — what the data-dashboard republish writes. The section rule is never
      //      consulted for a `p…` name.
      // A private/draft post, a post that names another figure, or a name in the wrong space is the
      // same 404 as before.
      // 116 R2: the two name spaces are unchanged; what each rule grants is not. A section grants a
      // figure only while its post serves AND — once that post is sealed — only while the post's seal
      // binds that very section (same case study, project, config+sql digest, backend).
      const granted = sectionMatch
        ? (await judgedSection(db, Number(sectionMatch[1]))) != null
        : await loadPublishedPostNamingFigure(db, Number(postMatch[1]), filename);
      if (!granted) return res.status(404).json({ error: "not_found" });

      const s3Key = `figures/${filename}`;
      try {
        const { stream, stat } = await storageGetObject(s3Key, { bucket: figuresBucket() });
        res.set("Content-Type", stat.metaData?.["content-type"] || "image/png");
        res.set("Cache-Control", "public, max-age=31536000, immutable");
        stream.on("error", (err) => {
          console.warn("[blog-embed-api] figure stream error:", err.message);
          res.destroy();
        });
        stream.pipe(res);
      } catch (err) {
        if (/not.*found|NoSuchKey/i.test(err.message)) {
          return res.status(404).json({ error: "figure_not_found" });
        }
        throw err;
      }
    } catch (err) {
      console.warn("[blog-embed-api] figure proxy error:", err.message);
      if (!res.headersSent) res.status(500).json({ error: "internal_error" });
    } finally {
      db.close();
    }
  });

  return router;
}

export default blogEmbedApiRouter;
