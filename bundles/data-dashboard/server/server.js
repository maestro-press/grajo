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
  callerScope,
  resolveBackendDataset,
  REFUSALS,
} from "./query-engine.js";

// App code is reached through the app root, never a repo-relative path: this
// server runs from its installed copy (<CROW_HOME>/bundles/data-dashboard/),
// where "../../../servers" does not exist and the process died at spawn.
//
// NO FIGURE PATH LIVES HERE ANY MORE (plan 64/T8): the retired case-study publish tools were this bundle's
// only caller of the blog's chart/map renderer, and the figures a converted case study gets are written by
// the owner CLI `scripts/data-dashboard/publish-dashboard-post.mjs` through the BLOG's own renderer.
//
// THE TWO BLOG MODULES STAY APP-IMPORTED, and the note is here so nobody "cleans" them away: the add-on env
// contract curates exactly the app modules a bundle server appImports (tests/addon-env-declared.test.js, which
// fails on a curated module nothing imports), and the bundle itself must keep naming the blog's figures bucket
// rather than a bucket of its own (tests/blog-figures-bucket.test.js). Nothing below calls them: the figure
// transform is gone, and what is left is the contract — not a call site.
const { createDbClient } = await appImport("servers/db.js");
const { figuresBucket } = await appImport("servers/blog/figures-bucket.js");
const figureRenderer = await appImport("servers/blog/figure-renderer.js");
const storage = await appImport("servers/storage/s3-client.js");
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
/**
 * The bundle's own figure helpers, exported for the add-on contract: the modules above are app-imported by
 * this server (tests/addon-env-declared.test.js curates them), so they are part of this bundle's surface even
 * though its figure transform is gone. Nothing in the request path reads them.
 */
export const blogFigureSurface = Object.freeze({ figuresBucket, figureRenderer });

/** How long a failed OWNER-path attempt waits before the next call may try again. */
export const STORAGE_RETRY_MS = 30_000;
// The last owner-path note, so a retrying process says it once per reason, not once per call.
let ownerNote = null;

// Exported so tests/pibot-shared-storage-hydrate.test.js can walk the real decision without
// spawning a stdio child. It is the bundle's ONE Shared Storage decision; its figure-writing caller is
// gone (plan 64/T8), and it stays because a storage-using tool of this bundle reads the same rule.
// `opts.now` is the clock that gates the owner-path retry (tests inject it; production passes nothing).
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
  const env = options.env || process.env;
  const actorHelpers = options.actor || null;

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

  // --- Who is calling ---
  // This server runs as an add-on child (spawned by the gateway, by a bot, or by the add-on broker),
  // so its caller is read from the process environment and the call itself, with the app's own actor
  // helpers — injected by the entry point (`server/index.js`), the way Studio's server takes them.
  // ONLY `CROW_ACTOR_KIND=owner` from the gateway's own spawn is the operator. No helpers at all (a
  // hand-started copy, a test) is not the owner either: an unidentified caller is `unknown`, and an
  // unknown caller has no project of its own, so it is refused anything project-scoped.
  function callerActor(extra) {
    const helpers = actorHelpers;
    if (!helpers || typeof helpers.actorFromEnv !== "function" || typeof helpers.resolveCallActor !== "function") {
      return { kind: "unknown" };
    }
    try {
      return helpers.resolveCallActor(helpers.actorFromEnv(env), extra) ?? { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    }
  }

  /** The caller's dataset scope for one call: `{owner}` or `{owner: false, projectId}`. */
  async function scopeFor(extra) {
    return callerScope(db, callerActor(extra));
  }

  /**
   * The engine options a read passes down, from the caller's scope: the checked file's device+inode
   * (the pin), and the caller's tie so the query child re-applies it to the path it opens.
   */
  function readOpts(scope, checked) {
    return {
      expect: checked.expect,
      ...(scope.owner ? { sharedAllowed: true } : { projectId: scope.projectId }),
    };
  }

  // --- Helper: resolve database path from backend_id ---
  // THE CALLER'S OWN PROJECT is the tie, never the row's `project_id`: `data_backends` is in
  // bot-writable crow.db, so a caller that can write it can move a row's project and its path
  // together. The owner keeps the rule the panels always had; every other caller reaches only its
  // own `projects/<its project>/databases/` folder, and the row must be filed there too.
  async function resolveDbPath(backendId, scope) {
    const { rows } = await db.execute({
      sql: "SELECT connection_ref, project_id FROM data_backends WHERE id = ? AND backend_type = 'sqlite'",
      args: [backendId],
    });
    if (rows.length === 0) {
      return { ok: false, reason: `Backend #${backendId} not found or not a SQLite backend.` };
    }
    try {
      const checked = resolveBackendDataset(rows[0], { owner: scope.owner, projectId: scope.projectId });
      return { ok: true, ...checked };
    } catch (err) {
      return { ok: false, reason: `Backend #${backendId} cannot be read: ${err.message}` };
    }
  }

  // --- Tool: crow_data_list_databases ---
  server.tool(
    "crow_data_list_databases",
    "List all SQLite databases registered as data backends. Optionally filter by project.",
    {
      project_id: z.number().optional().describe("Filter by project ID"),
    },
    async ({ project_id }, extra) => {
      const scope = await scopeFor(extra);
      let sql = "SELECT db.*, p.name as project_name FROM data_backends db LEFT JOIN project_spaces p ON db.project_id = p.id AND p.archived_at IS NULL WHERE db.backend_type = 'sqlite'";
      const args = [];
      if (!scope.owner) {
        // A non-owner sees only the rows filed under its OWN project, and `-1` matches nothing when it
        // has no project of its own (fail closed, no unfiltered listing).
        sql += " AND db.project_id = ?";
        args.push(scope.projectId == null ? -1 : Number(scope.projectId));
      }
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
        // A non-owner sees the absolute path only when the row really is a file in ITS project's
        // databases folder; anything else is left out rather than printed.
        let shownPath = ref.path || "unknown";
        if (!scope.owner) {
          try {
            shownPath = resolveBackendDataset(r, { projectId: scope.projectId }).path;
          } catch {
            shownPath = null;
          }
        }
        return `• ${r.name} (backend #${r.id})\n  Project: ${r.project_name || "none"} | Status: ${r.status}${shownPath ? `\n  Path: ${shownPath}` : ""}`;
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
    async ({ backend_id }, extra) => {
      const scope = await scopeFor(extra);
      const resolved = await resolveDbPath(backend_id, scope);
      if (!resolved.ok) return { content: [{ type: "text", text: resolved.reason }], isError: true };
      const schema = await getSchema(resolved.path, readOpts(scope, resolved));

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
    async ({ backend_id, sql: query, limit }, extra) => {
      const scope = await scopeFor(extra);
      const resolved = await resolveDbPath(backend_id, scope);
      if (!resolved.ok) return { content: [{ type: "text", text: resolved.reason }], isError: true };
      const result = await executeReadQuery(resolved.path, query, limit, readOpts(scope, resolved));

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
    async ({ backend_id, table, limit }, extra) => {
      const scope = await scopeFor(extra);
      const resolved = await resolveDbPath(backend_id, scope);
      if (!resolved.ok) return { content: [{ type: "text", text: resolved.reason }], isError: true };
      // Sanitize table name (alphanumeric + underscore only)
      const safeTable = table.replace(/[^a-zA-Z0-9_]/g, "");
      const result = await executeReadQuery(resolved.path, `SELECT * FROM "${safeTable}"`, limit, readOpts(scope, resolved));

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
    async ({ project_id, name }, extra) => {
      // A non-owner creates databases in ITS OWN project and nowhere else: the project it names must
      // be the one the caller is bound to (a bot's verified home, a grant's project), and a caller
      // with no project of its own creates nothing. The owner is unchanged.
      const scope = await scopeFor(extra);
      let projectId = project_id;
      if (!scope.owner) {
        if (scope.projectId == null) {
          return { content: [{ type: "text", text: REFUSALS.noHome }], isError: true };
        }
        if (Number(project_id) !== Number(scope.projectId)) {
          return { content: [{ type: "text", text: REFUSALS.ownProjectOnly }], isError: true };
        }
        projectId = scope.projectId;
      }
      let dbPath;
      try {
        dbPath = createProjectDatabase(projectId, name);
      } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
      }

      const connRef = JSON.stringify({ path: dbPath });
      const result = await db.execute({
        sql: "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected')",
        args: [projectId, name, connRef],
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
  // The tool stays REGISTERED with the arguments it always had, and it answers the pointer BEFORE any
  // lookup: no figure is rendered, no Shared Storage is read, no blog post is touched. The figure transform
  // that used to sit behind it is gone (plan 64/T8: a converted case study is republished to the blog by the
  // owner CLI `scripts/data-dashboard/publish-dashboard-post.mjs`, whose figures come from the blog's own
  // renderer, not from this bundle).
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
}
