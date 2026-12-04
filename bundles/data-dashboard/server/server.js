/**
 * Data Dashboard — MCP Server Factory
 *
 * MCP tools for data exploration, query execution and visualization, operating on user-owned secondary
 * databases, never the core crow.db.
 *
 * THE CASE-STUDY TOOLS ARE POINTERS (plan 64/T6): case studies moved to Crow's own dashboards, whose tools
 * live on the reports door (`crow_dashboard_create`, `crow_dashboard_update`, `crow_dashboard_run`,
 * `crow_dashboard_list`). `crow_data_case_study_create`/`_publish`/`_rerender_figures` keep their names and
 * argument shapes so an old caller gets a plain sentence instead of "unknown tool", and they write nothing.
 * `crow_data_write` stays disabled for the reason it always was.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { appImport } from "./app-root.js";
import { initDataDashboardTables } from "./init-tables.js";
import {
  executeReadQuery,
  getSchema,
  createProjectDatabase,
} from "./query-engine.js";

// App code is reached through the app root, never a repo-relative path: this
// server runs from its installed copy (<CROW_HOME>/bundles/data-dashboard/),
// where "../../../servers" does not exist and the process died at spawn.
const { createDbClient } = await appImport("servers/db.js");
const { renderChart, renderMap, cacheKey, s3KeyFor } = await appImport("servers/blog/figure-renderer.js");
const storage = await appImport("servers/storage/s3-client.js");
const { uploadObject, getClient: getStorageClient } = storage;
// The instance's Shared Storage settings (DB), not the MINIO_* env this child inherits
// from the gateway (that env pointed at localhost:9000, where nothing listens). Opened
// with the identity, whose key buffers are wiped straight away and CACHED for the life of the
// process once it works — unless a bot turn was HYDRATED by the spawning process, in which case
// the opened config is already in this process's env and identity.js is never read at all.
let storageFromDb = false;
// A bot turn is decided ONCE: CROW_STORAGE_FROM_HOST cannot change inside one process, and a
// child that was not hydrated must not keep re-deciding (`off` stays off). undefined = the marker
// has not been read yet; null = an OWNER's spawn; "hydrated"/"off" = a bot turn.
let hostStorageMode;
// The OWNER path's two facts: a SUCCESS is cached for the life of the process, while a FAILURE
// (a one-off DB error) is retried on the next call — but not sooner than STORAGE_RETRY_MS, so one
// bad read cannot pin this process to the inherited environment (and its crow-files bucket) for
// its whole life, and a broken DB cannot be hammered on every publish.
let ownerRetryAt = 0;
/** How long a failed OWNER-path attempt waits before the next call may try again. */
export const STORAGE_RETRY_MS = 30_000;
// The last owner-path note, so a retrying process says it once per reason, not once per call.
let ownerNote = null;

// Exported so tests/pibot-shared-storage-hydrate.test.js can walk the real decision without
// spawning a stdio child (the same call the publish tools make). `opts.now` is the clock that
// gates the owner-path retry (tests inject it; production passes nothing).
export async function useInstanceStorage(db, { now = Date.now } = {}) {
  if (storageFromDb) return;
  // "hydrated" (settings piped by the spawning process) or "off" (a file-delivery turn, or a
  // block that declares no shared storage): decided upstream, and the identity is never read
  // (s3-client adoptHostStorage). Read once — the marker cannot change inside one process.
  if (hostStorageMode === undefined) {
    hostStorageMode = (typeof storage.adoptHostStorage === "function" ? storage.adoptHostStorage() : null) || null;
  }
  if (hostStorageMode) return;
  // The OWNER's own spawn: the s3-client opens the sealed settings itself (the one place that
  // reads the identity) and keeps only the opened config. A success is cached for this process;
  // a failure (no settings YET, or a DB open that throws) is retried on a later call instead of
  // being final — see STORAGE_RETRY_MS.
  if (typeof storage.useDbStorageConfigFromInstance !== "function") return;
  if (now() < ownerRetryAt) return;
  let wired = false;
  let note = "[data-dashboard] no Shared Storage settings could be opened for this instance; the inherited environment stays in effect (retried on a later call)";
  try {
    wired = await storage.useDbStorageConfigFromInstance(db);
  } catch {
    // A DB open that threw: the env fallback stays active and the next call tries again.
    wired = false;
    note = "[data-dashboard] the Shared Storage settings could not be opened for this instance; the inherited environment stays in effect (retried on a later call)";
  }
  if (wired) {
    storageFromDb = true;
    return;
  }
  ownerRetryAt = now() + STORAGE_RETRY_MS;
  if (note !== ownerNote) { ownerNote = note; console.error(note); }
}

// Read per call (CROW_BLOG_FIGURES_BUCKET / BLOG_FIGURE_GATEWAY_URL, passed
// through from the gateway's environment).
const { figuresBucket, figureGatewayUrl } = await appImport("servers/blog/figures-bucket.js");

let _tablesInitialized = false;

/**
 * The one sentence the three retired case-study tools answer (plan 64/T6). Case studies moved to Crow's
 * own dashboards, whose tools live on the reports door; these tools keep their names so an old caller is
 * answered in plain words instead of "unknown tool", and they write nothing.
 */
const CASE_STUDY_MOVED = "Case studies moved to dashboards: use crow_dashboard_create, "
  + "crow_dashboard_update, crow_dashboard_run and crow_dashboard_list.";

export async function createDataDashboardServer(dbPath, options = {}) {
  const db = createDbClient(dbPath);

  // Initialize bundle tables on first use — awaited+fatal (spec C5).
  // rebuildDashboardFKsToProjectSpaces runs inside initDataDashboardTables;
  // a mid-rebuild failure ROLLBACKs and rethrows so the server never starts
  // with a partially-rebuilt table or an abandoned open transaction.
  if (!_tablesInitialized) {
    _tablesInitialized = true;
    await initDataDashboardTables(db);
  }

  const server = new McpServer(
    { name: "crow-data-dashboard", version: "1.0.0" },
    options.instructions ? { instructions: options.instructions } : undefined
  );

  // --- Helper: resolve database path from backend_id ---
  async function resolveDbPath(backendId) {
    const { rows } = await db.execute({
      sql: "SELECT connection_ref FROM data_backends WHERE id = ? AND backend_type = 'sqlite'",
      args: [backendId],
    });
    if (rows.length === 0) throw new Error(`Backend #${backendId} not found or not a SQLite backend.`);
    const ref = JSON.parse(rows[0].connection_ref);
    return ref.path;
  }

  // --- Tool: crow_data_list_databases ---
  server.tool(
    "crow_data_list_databases",
    "List all SQLite databases registered as data backends. Optionally filter by project.",
    {
      project_id: z.number().optional().describe("Filter by project ID"),
    },
    async ({ project_id }) => {
      let sql = "SELECT db.*, p.name as project_name FROM data_backends db LEFT JOIN project_spaces p ON db.project_id = p.id AND p.archived_at IS NULL WHERE db.backend_type = 'sqlite'";
      const args = [];
      if (project_id) {
        sql += " AND db.project_id = ?";
        args.push(project_id);
      }
      sql += " ORDER BY db.updated_at DESC";

      const { rows } = await db.execute({ sql, args });

      if (rows.length === 0) {
        return { content: [{ type: "text", text: "No SQLite databases registered. Use crow_data_create_database to create one." }] };
      }

      const formatted = rows.map(r => {
        const ref = JSON.parse(r.connection_ref || "{}");
        return `• ${r.name} (backend #${r.id})\n  Project: ${r.project_name || "none"} | Status: ${r.status}\n  Path: ${ref.path || "unknown"}`;
      }).join("\n\n");

      return { content: [{ type: "text", text: `SQLite databases (${rows.length}):\n\n${formatted}` }] };
    }
  );

  // --- Tool: crow_data_schema ---
  server.tool(
    "crow_data_schema",
    "Get the schema (tables, columns, types, row counts, indexes) for a registered SQLite database.",
    {
      backend_id: z.number().describe("Data backend ID"),
    },
    async ({ backend_id }) => {
      const dbPath = await resolveDbPath(backend_id);
      const schema = await getSchema(dbPath);

      const formatted = schema.tables.map(t => {
        const cols = t.columns.map(c =>
          `    ${c.name} ${c.type}${c.pk ? " PK" : ""}${c.notnull ? " NOT NULL" : ""}${c.default_value ? ` DEFAULT ${c.default_value}` : ""}`
        ).join("\n");
        return `${t.name} (${t.rowCount} rows)\n${cols}${t.indexes.length > 0 ? `\n    Indexes: ${t.indexes.join(", ")}` : ""}`;
      }).join("\n\n");

      return { content: [{ type: "text", text: `Schema for backend #${backend_id}:\n\n${formatted}` }] };
    }
  );

  // --- Tool: crow_data_query ---
  server.tool(
    "crow_data_query",
    "Execute a read-only SQL query on a user-owned SQLite database. Only SELECT, EXPLAIN, PRAGMA, and WITH are allowed. Max 5000 rows, 10s timeout.",
    {
      backend_id: z.number().describe("Data backend ID"),
      sql: z.string().max(10000).describe("SQL query (SELECT/EXPLAIN/PRAGMA/WITH only)"),
      limit: z.number().max(5000).default(100).describe("Max rows to return"),
    },
    async ({ backend_id, sql: query, limit }) => {
      const dbPath = await resolveDbPath(backend_id);
      const result = await executeReadQuery(dbPath, query, limit);

      if (result.rowCount === 0) {
        return { content: [{ type: "text", text: `Query returned 0 rows (${result.executionMs}ms)` }] };
      }

      // Format as text table
      const cols = result.columns;
      const rows = result.rows.map(r =>
        cols.map(c => String(r[c] ?? "NULL")).join(" | ")
      );
      const header = cols.join(" | ");
      const separator = cols.map(() => "---").join(" | ");

      return {
        content: [{
          type: "text",
          text: `${result.rowCount} rows (${result.executionMs}ms)\n\n${header}\n${separator}\n${rows.join("\n")}`,
        }],
      };
    }
  );

  // --- Tool: crow_data_preview ---
  server.tool(
    "crow_data_preview",
    "Quick preview of a table's first N rows.",
    {
      backend_id: z.number().describe("Data backend ID"),
      table: z.string().max(200).describe("Table name"),
      limit: z.number().max(100).default(10).describe("Number of rows"),
    },
    async ({ backend_id, table, limit }) => {
      const dbPath = await resolveDbPath(backend_id);
      // Sanitize table name (alphanumeric + underscore only)
      const safeTable = table.replace(/[^a-zA-Z0-9_]/g, "");
      const result = await executeReadQuery(dbPath, `SELECT * FROM "${safeTable}"`, limit);

      if (result.rowCount === 0) {
        return { content: [{ type: "text", text: `Table "${safeTable}" is empty.` }] };
      }

      const cols = result.columns;
      const rows = result.rows.map(r =>
        cols.map(c => {
          const val = String(r[c] ?? "NULL");
          return val.length > 50 ? val.substring(0, 47) + "..." : val;
        }).join(" | ")
      );

      return {
        content: [{
          type: "text",
          text: `${safeTable} (${result.rowCount} rows shown):\n\n${cols.join(" | ")}\n${cols.map(() => "---").join(" | ")}\n${rows.join("\n")}`,
        }],
      };
    }
  );

  // --- Tool: crow_data_create_database ---
  server.tool(
    "crow_data_create_database",
    "Create a new empty SQLite database in the project's databases folder and register it as a data backend. Crow does not write to it (crow_data_write is disabled); fill it with your own tools.",
    {
      project_id: z.number().int().positive().describe("Project ID to associate with"),
      name: z.string().max(200).describe("Database name (e.g., 'survey-results')"),
    },
    async ({ project_id, name }) => {
      let dbPath;
      try {
        dbPath = createProjectDatabase(project_id, name);
      } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
      }

      const connRef = JSON.stringify({ path: dbPath });
      const result = await db.execute({
        sql: "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected')",
        args: [project_id, name, connRef],
      });

      const backendId = Number(result.lastInsertRowid);
      return {
        content: [{
          type: "text",
          text: `Database created and registered.\n\nName: ${name}\nBackend ID: ${backendId}\nPath: ${dbPath}\n\nCrow reads it read-only; load data into it with your own tools (for example the sqlite3 command line).`,
        }],
      };
    }
  );

  // --- Tool: crow_data_write (disabled) ---
  // Writing through an AI tool reached Crow's own databases (a sqlite backend
  // could point at crow.db). Disabled while the Data Dashboard is retired;
  // kept registered so a caller gets a plain answer instead of "unknown tool".
  server.tool(
    "crow_data_write",
    "Disabled. Crow no longer writes to data backends; it only reads them. Load data into a dataset with your own tools.",
    {
      backend_id: z.number().describe("Data backend ID"),
      sql: z.string().max(50000).describe("Ignored"),
    },
    async () => ({
      content: [{
        type: "text",
        text: "crow_data_write is disabled: Crow only reads data backends now. Put data into a dataset with your own tools (it must live in the data folder's datasets/ or a project's databases/ folder), then query it with crow_data_query.",
      }],
      isError: true,
    })
  );

  // --- Tool: crow_data_save_query ---
  server.tool(
    "crow_data_save_query",
    "Save a named query or chart configuration for reuse.",
    {
      backend_id: z.number().describe("Data backend ID"),
      project_id: z.number().optional().describe("Project ID"),
      name: z.string().max(200).describe("Name for this saved item"),
      item_type: z.enum(["query", "chart"]).describe("Type: query or chart"),
      sql: z.string().max(10000).optional().describe("SQL query"),
      config: z.string().max(10000).optional().describe("JSON config (chart type, axes, filters)"),
      description: z.string().max(1000).optional().describe("Description"),
    },
    async ({ backend_id, project_id, name, item_type, sql: query, config, description }) => {
      const result = await db.execute({
        sql: "INSERT INTO data_dashboard_items (project_id, backend_id, name, item_type, sql, config, description) VALUES (?, ?, ?, ?, ?, ?, ?)",
        args: [project_id ?? null, backend_id, name, item_type, query ?? null, config ?? null, description ?? null],
      });

      return {
        content: [{ type: "text", text: `Saved ${item_type} "${name}" (id: ${Number(result.lastInsertRowid)})` }],
      };
    }
  );

  // --- Tool: crow_data_list_saved ---
  server.tool(
    "crow_data_list_saved",
    "List saved queries, charts, and case studies.",
    {
      project_id: z.number().optional().describe("Filter by project ID"),
      item_type: z.enum(["query", "chart"]).optional().describe("Filter by type"),
    },
    async ({ project_id, item_type }) => {
      // Saved items
      let itemSql = "SELECT * FROM data_dashboard_items WHERE 1=1";
      const itemArgs = [];
      if (project_id) { itemSql += " AND project_id = ?"; itemArgs.push(project_id); }
      if (item_type) { itemSql += " AND item_type = ?"; itemArgs.push(item_type); }
      itemSql += " ORDER BY updated_at DESC LIMIT 50";
      const { rows: items } = await db.execute({ sql: itemSql, args: itemArgs });

      // Case studies
      let csSql = "SELECT * FROM data_case_studies WHERE 1=1";
      const csArgs = [];
      if (project_id) { csSql += " AND project_id = ?"; csArgs.push(project_id); }
      csSql += " ORDER BY updated_at DESC LIMIT 20";
      const { rows: studies } = await db.execute({ sql: csSql, args: csArgs });

      const parts = [];
      if (items.length > 0) {
        parts.push(`Saved items (${items.length}):\n${items.map(i => `  • [${i.item_type}] ${i.name} (id: ${i.id})${i.description ? ` — ${i.description}` : ""}`).join("\n")}`);
      }
      if (studies.length > 0) {
        parts.push(`Case studies (${studies.length}):\n${studies.map(s => `  • ${s.title} (id: ${s.id})${s.blog_post_id ? " [published]" : ""}`).join("\n")}`);
      }

      if (parts.length === 0) {
        return { content: [{ type: "text", text: "No saved items or case studies yet." }] };
      }

      return { content: [{ type: "text", text: parts.join("\n\n") }] };
    }
  );

  // --- Tool: crow_data_case_study_create (retired → dashboards) ---
  // Case studies moved to Crow's own dashboards (plan 64/T6): the tools live on the reports door
  // (crow_dashboard_create, crow_dashboard_update, crow_dashboard_run, crow_dashboard_list). The three
  // case-study tools stay REGISTERED, with the argument shapes they always had, so a bot definition or a
  // skill that still names one gets a plain sentence instead of "unknown tool" — and they WRITE NOTHING:
  // no data_case_studies row, no section, no blog post and no figure.
  server.tool(
    "crow_data_case_study_create",
    "Retired: case studies moved to Crow's dashboards. Use crow_dashboard_create. This tool writes nothing and answers one fixed sentence.",
    {
      project_id: z.number().optional().describe("Ignored"),
      title: z.string().max(500).describe("Ignored"),
      description: z.string().max(2000).optional().describe("Ignored"),
      sections: z.array(z.object({
        section_type: z.enum(["text", "chart", "map"]),
        title: z.string().max(500).optional(),
        content: z.string().max(50000).optional(),
        sql: z.string().max(10000).optional(),
        config: z.string().max(10000).optional(),
      })).optional().describe("Ignored"),
    },
    async () => ({ content: [{ type: "text", text: CASE_STUDY_MOVED }] })
  );

  // --- Tool: crow_data_case_study_publish (retired → dashboards) ---
  server.tool(
    "crow_data_case_study_publish",
    "Retired: case studies moved to Crow's dashboards. Use crow_dashboard_run. This tool writes nothing (no blog post, no figure) and answers one fixed sentence.",
    {
      case_study_id: z.number().describe("Ignored"),
      overwrite: z.boolean().optional().describe("Ignored"),
    },
    async () => ({ content: [{ type: "text", text: CASE_STUDY_MOVED }] })
  );

  // --- Tool: crow_data_case_study_rerender_figures (retired → dashboards) ---
  // The figure transform at the bottom of this factory (`renderSectionFigure` and its helpers) is kept but
  // UNREACHED: its only callers were these two retired tools. It answers the pointer BEFORE any lookup, so
  // a retired tool can neither render a figure nor read Shared Storage, and the transform stays the one
  // the bundle's figure path is reviewed as (`tests/blog-figures-bucket.test.js`).
  server.tool(
    "crow_data_case_study_rerender_figures",
    "Retired: case studies moved to Crow's dashboards. Use crow_dashboard_run. This tool writes nothing (no figure, no storage read) and answers one fixed sentence.",
    {
      case_study_id: z.number().int().positive().describe("Ignored"),
      force: z.boolean().optional().describe("Ignored"),
    },
    async () => ({ content: [{ type: "text", text: CASE_STUDY_MOVED }] })
  );

  return server;

  // ── Helpers scoped to the publish transform ──────────────────────

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  /**
   * Compute the cache key for a chart/map section, skip upload if the
   * cache-keyed object already exists (when opts.skipIfCached), else
   * render the PNG and upload to MinIO. Always returns the <figure>
   * HTML + s3 key + whether a cache hit was taken.
   */
  async function renderSectionFigure(section, study, opts = {}) {
    const skipIfCached = opts.skipIfCached === true;
    const config = section.config ? JSON.parse(section.config) : {};
    const backendId = config.backend_id ?? null;

    let digestInput, geojson, rows;
    if (section.section_type === "chart") {
      if (!section.sql) throw new Error("chart section missing sql");
      if (!backendId) throw new Error("chart section missing config.backend_id");
      const dbPath = await resolveDbPath(backendId);
      const result = await executeReadQuery(dbPath, section.sql);
      rows = result.rows;
      digestInput = rows;
    } else if (section.section_type === "map") {
      geojson = await fetchGeojsonForSection(config);
      digestInput = (geojson.features || []).map((f) => f.properties?.metric_data ?? null);
    } else {
      throw new Error(`unsupported section_type ${section.section_type}`);
    }

    const key = cacheKey({
      sectionId: section.id,
      config,
      sql: section.sql || "",
      dataDigestInput: digestInput,
    });
    const s3Key = s3KeyFor(section.id, key);

    await useInstanceStorage(db);
    let cached = false;
    if (skipIfCached && (await figureObjectExists(s3Key))) {
      cached = true;
    } else {
      const buffer = section.section_type === "chart"
        ? await renderChart({ config: { ...config, title: section.title }, rows })
        : await renderMap({ config: { ...config, title: section.title }, title: section.title || "", geojson });
      await uploadObject(s3Key, buffer, {
        bucket: figuresBucket(),
        contentType: "image/png",
      });
    }

    const html = buildFigureHtml(section, config, backendId, s3Key);
    return { s3Key, cached, html };
  }

  async function figureObjectExists(s3Key) {
    try {
      const client = getStorageClient();
      if (!client) return false;
      await client.statObject(figuresBucket(), s3Key);
      return true;
    } catch {
      return false;
    }
  }

  function buildFigureHtml(section, config, backendId, s3Key) {
    const cls = section.section_type === "chart" ? "crow-chart" : "crow-map";
    const imgUrl = `/blog/${s3Key}`;
    const dataBackend = backendId ? ` data-backend-id="${backendId}"` : "";
    let mapData = "";
    if (section.section_type === "map") {
      if (config.metric) mapData += ` data-metric="${escapeHtml(config.metric)}"`;
      if (config.field) mapData += ` data-field="${escapeHtml(config.field)}"`;
    }
    const caption = section.caption || "";
    const figcaption = [section.title, caption].filter(Boolean).map(escapeHtml).join(". ");

    return [
      `<figure class="${cls}" data-section-id="${section.id}"${dataBackend}${mapData}>`,
      `  <img src="${imgUrl}" alt="${escapeHtml(section.title || section.section_type)}" loading="lazy" width="1200" height="800">`,
      figcaption ? `  <figcaption>${figcaption}</figcaption>` : "",
      `</figure>`,
    ].filter(Boolean).join("\n");
  }

  async function fetchGeojsonForSection(config) {
    const params = new URLSearchParams();
    if (config.backend_id != null) params.set("backend_id", String(config.backend_id));
    if (config.metric) params.set("metric", config.metric);
    if (config.year) params.set("year", config.year);
    if (config.region) params.set("region", String(config.region));
    if (config.county) params.set("county", config.county);
    const url = `${figureGatewayUrl()}/bundles/tea-maps/api/geojson?${params.toString()}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`tea-maps geojson fetch failed: ${resp.status} ${resp.statusText}`);
    return resp.json();
  }
}
