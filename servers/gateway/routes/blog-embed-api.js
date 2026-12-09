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
 * `<sectionId>-<hash>.png`) must belong to a blog post with status='published'
 * AND visibility='public'; (2) a figure named `p<postId>-<hash>.png` is granted
 * by a published+public POST whose own `content` names that exact file
 * (`/blog/figures/<filename>` — the shape the data-dashboard republish writes).
 * The two name spaces exist so neither rule can grant the other's figures: a
 * bare `<digits>-…` name is judged by the SECTION rule ONLY, and a `p<digits>-…`
 * name by the POST rule ONLY, so a private section's figure can never be served
 * because a same-numbered post is public. If the owner flips a post back to
 * private, these endpoints immediately return 404 for that post's sections and
 * figures.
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
import { runReadOnlyQueryAsync, datasetPathForBackendRow } from "../../shared/sqlite-datasets.js";
import { getObject } from "../../storage/s3-client.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { figuresBucket, figureGatewayUrl } from "../../blog/figures-bucket.js";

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
 * The second figure rule: the filename is a POST's own figure — `p<digits>-<hash>.png` — the digits are
 * that blog POST's id, the post is published+public, and its own body names THIS file. The republish names
 * a figure after its post (`p<postId>-<hash>.png`) and the post carries `/blog/figures/<name>`, so this is
 * the grant that makes the published post's own images load — and it can never expose a figure the body
 * does not name. It is reached for `p…` names ONLY: a bare `<digits>-…` name is a case-study SECTION's and
 * is judged by the section rule alone (see the route below).
 *
 * One parameterized query, `instr(content, ?) > 0` rather than LIKE: a `%`
 * or `_` in an artifact name would be a wildcard under LIKE and mean nothing
 * here. The filename itself is already constrained by the route's regex.
 */
async function loadPublishedPostNamingFigure(db, postId, filename) {
  const { rows } = await db.execute({
    sql: `SELECT id
            FROM blog_posts
           WHERE id = ?
             AND status = 'published'
             AND visibility = 'public'
             AND instr(content, ?) > 0`,
    args: [postId, `/blog/figures/${filename}`],
  });
  return rows.length > 0;
}

/**
 * The dataset file a published section may read, and the device+inode it had when it was judged — or
 * null.
 *
 * THE CALLER IS A PUBLIC VISITOR, so this is a non-owner read with no caller project of its own: the
 * only project it may be tied to is the one the SECTION's own case study is filed under. Both rows
 * live in bot-writable crow.db, so neither is trusted on its own: the backend must be filed under the
 * case study's project (`data_backends.project_id = data_case_studies.project_id`), it is then judged
 * with that project as the tie and the shared `datasets/` folder out of reach, and the answer carries
 * the checked file's device+inode so the query is pinned to THAT file.
 *
 * RESIDUAL, stated and not built here: every column this tie compares is bot-writable
 * (`data_case_studies.project_id`, `data_backends.project_id` and the stored path). A contained bot
 * can point its own case study at another project, mark the post published, and add a backend row
 * filed under that project that points at that project's `databases/` file; this route then serves
 * that project's rows publicly. That is no worse than before the tie, and the tie does not close it.
 * The fix is sealing the section's binding at the owner's publish, with a host-only MAC (a follow-up).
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
async function runSectionSql(dbPath, sql, expect, projectId) {
  const { columns, rows } = await runReadOnlyQueryAsync(dbPath, sql, { maxRows: MAX_ROWS, expect, projectId });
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
      const section = await loadPublishedSection(db, sectionId);
      if (!section || section.section_type !== "chart") return res.status(404).json({ error: "not_found" });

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
      const section = await loadPublishedSection(db, sectionId);
      if (!section || section.section_type !== "chart") return res.status(404).json({ error: "not_found" });
      if (!section.sql) return res.status(400).json({ error: "section_has_no_sql" });
      // A section is readable only while the case study it belongs to still exists: without that
      // project there is no tie to judge its backend against.
      if (!Number.isSafeInteger(Number(section.case_study_project_id))) {
        return res.status(500).json({ error: "backend_unavailable" });
      }

      const config = parseConfig(section.config);
      if (!config.backend_id) return res.status(400).json({ error: "section_missing_backend_id" });
      const backend = await resolveBackendPath(db, config.backend_id, sectionId);
      if (!backend) return res.status(500).json({ error: "backend_unavailable" });

      const { columns, rows } = await runSectionSql(
        backend.path,
        section.sql,
        { dev: backend.dev, ino: backend.ino },
        Number(section.case_study_project_id),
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
      const section = await loadPublishedSection(db, sectionId);
      if (!section || section.section_type !== "map") return res.status(404).json({ error: "not_found" });

      const config = parseConfig(section.config);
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
      const granted = sectionMatch
        ? (await loadPublishedSection(db, Number(sectionMatch[1]))) != null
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
