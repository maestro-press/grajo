/**
 * Crow Sharing — Project Clone Bundle Helpers
 *
 * Factory: createCloneBundleHelpers(ctx) → { buildProjectCloneBundle, applyProjectCloneBundle }
 * ctx provides { db } — other dependencies are module-level imports.
 *
 * SECURITY: the slug-traversal hardening in applyProjectCloneBundle
 * (lines from W2-5B2 commit 27e7c77) must remain byte-identical — do not
 * edit logic or comments in that block.
 */

import { getOrCreateLocalInstanceId } from "../gateway/instance-registry.js";
import {
  AclError,
} from "../shared/project-acl.js";
import { slugify, workspacePathFor, storagePrefixFor } from "../shared/slugify.js";
import { planExplicitProjectSpace, finishProjectSpaceWorkspace } from "../shared/project-spaces.js";
import { mkdirSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { resolveDataDir } from "../db.js";
import { withoutProvenance } from "../research/provenance-schema.js";
import { SHARED_SUMMARY_MAX } from "./shared-source-insert.js";
import { newRowUuid } from "../shared/row-uuid.js";

export function createCloneBundleHelpers(ctx) {
  const { db } = ctx;

  // Build a point-in-time clone bundle for a project. The bundle is the
  // entire payload that travels over Hyperswarm to the recipient. Includes:
  //   - project metadata (project_spaces row, minus instance-specific fields)
  //   - all research_sources + research_notes belonging to the project
  //   - data_backends MANIFESTS (env-var names only; secrets never leave the
  //     origin)
  //   - storage_files manifest (key + size + presigned URL valid 24h);
  //     receivers can pull these out-of-band if they want the blobs
  //   - audit log up to the snapshot timestamp
  // Note: subscription (per-project Hypercore feed) is deferred to a later
  // milestone. Clone is one-shot and stays a frozen snapshot on the receiver.
  async function buildProjectCloneBundle(projectId) {
    const project = (await db.execute({
      sql: `SELECT id, uuid, slug, name, description, type, tags, created_at, updated_at
              FROM project_spaces WHERE id = ?`,
      args: [projectId],
    })).rows[0];
    if (!project) throw new Error(`project #${projectId} not found in project_spaces`);

    // Fetch facts and note provenance are this instance's own judgments about its copy of a
    // page (and fetched_text can be 200k chars): they never ship. The receiver gets the
    // reference and re-fetches it before citing.
    const sources = (await db.execute({
      sql: `SELECT * FROM research_sources WHERE project_id = ?`,
      args: [projectId],
    })).rows.map((r) => withoutProvenance(r, "research_sources"));

    // A note withdrawn here is not part of what the project claims, so it does not ship (nor does
    // the audit row of its withdrawal, below). A pre-0015 DB has no withdrawn_at: every note is live.
    const hasWithdrawn = (await db.execute({ sql: "PRAGMA table_info(research_notes)" }))
      .rows.some((c) => c.name === "withdrawn_at");
    const notes = (await db.execute({
      sql: `SELECT * FROM research_notes WHERE project_id = ?${hasWithdrawn ? " AND withdrawn_at IS NULL" : ""}`,
      args: [projectId],
    })).rows.map((r) => withoutProvenance(r, "research_notes"));

    const backends = (await db.execute({
      sql: `SELECT id, uuid, name, backend_type, connection_ref, tags FROM data_backends WHERE project_id = ?`,
      args: [projectId],
    })).rows;

    const auditLog = (await db.execute({
      sql: `SELECT actor_type, actor_id, action, target, payload, created_at
              FROM project_audit_log
             WHERE project_id = ? AND action != 'note.withdraw'
             ORDER BY created_at ASC`,
      args: [projectId],
    })).rows;

    const files = (await db.execute({
      sql: `SELECT s3_key, original_name, mime_type, size_bytes, bucket, reference_type, reference_id, uuid
              FROM storage_files WHERE project_id = ?`,
      args: [projectId],
    })).rows;

    return {
      bundle_version: 1,
      snapshot_at: new Date().toISOString(),
      origin_instance_id: getOrCreateLocalInstanceId(),
      project,        // includes uuid + slug
      sources,
      notes,
      backends,       // env var names only — no secrets
      audit_log: auditLog,
      file_manifest: files,
    };
  }

  // Apply an incoming clone bundle. Creates a new project_spaces row with a
  // distinct local id + a `-clone-N` slug suffix, then inserts the carried
  // sources/notes/audit with NEW local int IDs (UUIDs preserved). Does NOT
  // open data_backends or transfer files (manifests only — operator action
  // required for backends; files can be pulled out-of-band via the manifest).
  async function applyProjectCloneBundle(bundle, originContactId) {
    if (!bundle || bundle.bundle_version !== 1) {
      throw new Error("incompatible bundle version");
    }
    const orig = bundle.project;

    // SECURITY: never trust the peer's slug verbatim — it flows into a
    // filesystem path (workspacePathFor) and a storage key (storagePrefixFor),
    // so a hostile bundle with slug "../../etc/x" could escape the data dir.
    // Always re-derive locally via slugify (emits only [a-z0-9-]) and assert
    // the shape before using it.
    const baseSlug = slugify(orig.name || orig.slug || "imported");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(baseSlug) || baseSlug.length > 60) {
      throw new Error("invalid project slug derived from clone bundle");
    }

    // ---- PREPARE (async, no transaction): everything the inserts need ----
    // FTS text caps: peer-supplied full_text/abstract/content_summary are
    // FTS5-indexed via triggers (init-db.js:456-478). Cap them here so a
    // hostile/buggy peer cannot insert multi-MB rows straight into FTS5.
    // full_text cap: CROW_CLONE_FULLTEXT_MAX (default 200_000 chars).
    // abstract + content_summary cap: 50_000 chars (mirrors the zod caps in
    // research/server.js:283). Truncation appends a fixed marker so the stored
    // text is self-documenting; the original survives on the origin instance.
    const FULLTEXT_MAX = parseInt(process.env.CROW_CLONE_FULLTEXT_MAX || "200000", 10);
    const SUMMARY_MAX = SHARED_SUMMARY_MAX;
    const TRUNC_MARKER = (origLen) =>
      `\n[truncated at clone import: original ${origLen} chars]`;

    function capText(val, max) {
      if (val == null || typeof val !== "string" || val.length <= max) return val ?? null;
      return val.slice(0, max) + TRUNC_MARKER(val.length);
    }

    let truncatedSourceFieldCount = 0;
    const sourceRows = (bundle.sources || []).map((s) => {
      const rawFullText = s.full_text ?? null;
      const rawAbstract = s.abstract ?? null;
      const rawContentSummary = s.content_summary ?? null;

      const cappedFullText = capText(rawFullText, FULLTEXT_MAX);
      const cappedAbstract = capText(rawAbstract, SUMMARY_MAX);
      const cappedContentSummary = capText(rawContentSummary, SUMMARY_MAX);

      if (cappedFullText !== rawFullText) truncatedSourceFieldCount++;
      if (cappedAbstract !== rawAbstract) truncatedSourceFieldCount++;
      if (cappedContentSummary !== rawContentSummary) truncatedSourceFieldCount++;

      return {
        bundleId: s.id,
        args: [
          s.title ?? "(untitled)",
          s.source_type ?? "other",
          s.url ?? null, s.authors ?? null, s.publication_date ?? null, s.publisher ?? null,
          s.doi ?? null, s.isbn ?? null, cappedAbstract, cappedContentSummary,
          cappedFullText, s.citation_apa ?? "(no citation)",
          s.retrieval_date ?? null, s.retrieval_method ?? null,
          // Never verified here: a peer's verification is a claim about its copy, not ours.
          0, s.verification_notes ?? null,
          s.tags ?? null, s.relevance_score ?? 5,
          // A cloned row ALWAYS gets a fresh uuid (the same rule the cloned project row follows):
          // the bundle's uuid is the ORIGIN row's identity, and uuid is UNIQUE, so keeping it
          // makes a second apply of one bundle, or a clone back onto its own origin, fail.
          // origin_instance_id (below) stays as the link back to where the row came from.
          newRowUuid(), bundle.origin_instance_id ?? null,
        ],
      };
    });
    const noteRows = (bundle.notes || []).map((n) => ({
      bundleSourceId: n.source_id,
      args: [
        n.title ?? null, n.content ?? "",
        n.note_type ?? "note",
        n.tags ?? null,
        // Fresh uuid, same rule as sources (research_notes.uuid is UNIQUE too).
        newRowUuid(), bundle.origin_instance_id ?? null,
      ],
    }));
    const auditRows = (bundle.audit_log || []).map((a) => [
      a.actor_type ?? "system",
      a.actor_id ?? null,
      a.action ?? "(unknown)",
      a.target ?? null,
      a.payload ?? null,
      a.created_at ?? new Date().toISOString(),
    ]);
    // The local share.received entry marks the boundary after the origin's timeline.
    const receivedPayload = JSON.stringify({
      bundle_version: bundle.bundle_version,
      snapshot_at: bundle.snapshot_at,
      origin_instance_id: bundle.origin_instance_id ?? null,
      backends_in_manifest: (bundle.backends || []).length,
      files_in_manifest: (bundle.file_manifest || []).length,
    });

    // Workspace root for the path-containment check below.
    const dataDir = process.env.CROW_DB_PATH
      ? resolvePath(process.env.CROW_DB_PATH, "..")
      : resolveDataDir();
    const resolvedRoot = resolvePath(dataDir);
    const inRoot = (p) => { const r = resolvePath(p); return r === resolvedRoot || r.startsWith(resolvedRoot + "/"); };

    // ---- WRITE: ONE synchronous transaction on the normal connection ----
    // db.runTransaction (servers/db.js) runs `work` inside better-sqlite3's immediate
    // transaction with NO await, so nothing else in this process can interleave and nothing
    // is held across a real await. Any throw rolls everything back (project row, owner,
    // sources, notes, audit). The slug uniqueness check is inside it, so two concurrent applies
    // can never pick the same -clone-N.
    if (typeof db.runTransaction !== "function") {
      throw new Error("applyProjectCloneBundle needs a db with runTransaction");
    }
    const written = await db.runTransaction((run) => {
      let suffix = 1;
      let newSlug = `${baseSlug}-clone-${suffix}`;
      while (run({ sql: "SELECT 1 FROM project_spaces WHERE slug = ?", args: [newSlug] }).rows[0]) {
        suffix += 1;
        newSlug = `${baseSlug}-clone-${suffix}`;
      }
      // explicitSlug mode: we own the -clone-N slug + the containment assertion; the helper
      // derives workspace_dir/storage_prefix from the slug (a fresh folder when <slug>/workspace
      // is already on disk). The folder itself is made AFTER the commit.
      const plan = planExplicitProjectSpace({
        explicitSlug: newSlug,
        name: `${orig.name} (clone)`,
        description: orig.description ?? null,
        type: orig.type ?? "general",
        tags: orig.tags ?? null,
        originInstanceId: bundle.origin_instance_id ?? null,
      });
      // Defense in depth: the derived slug is already sanitized, but confirm the
      // resolved workspace path stays inside dataDir.
      if (!inRoot(plan.workspaceDir)) throw new Error("clone workspace path escaped data dir");
      const newProjectId = Number(run(plan.insert).lastInsertRowid);

      // Owner row for the local user on this clone (mode='clone' records provenance;
      // granted_by_contact_id links to the sender).
      run({
        sql: `INSERT INTO project_members (project_id, contact_id, role, mode, granted_by_contact_id)
              VALUES (?, NULL, 'owner', 'clone', ?)`,
        args: [newProjectId, originContactId ?? null],
      });

      // Source id remap so notes that reference a source still point at the right
      // (newly inserted) row.
      const sourceIdMap = new Map();
      for (const sr of sourceRows) {
        const r = run({
          sql: `INSERT INTO research_sources
                  (project_id, title, source_type, url, authors, publication_date, publisher,
                   doi, isbn, abstract, content_summary, full_text, citation_apa,
                   retrieval_date, retrieval_method, verified, verification_notes,
                   tags, relevance_score, uuid, origin_instance_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [newProjectId, ...sr.args],
        });
        if (sr.bundleId != null) sourceIdMap.set(sr.bundleId, Number(r.lastInsertRowid));
      }
      for (const nr of noteRows) {
        const remappedSourceId = (nr.bundleSourceId != null && sourceIdMap.has(nr.bundleSourceId))
          ? sourceIdMap.get(nr.bundleSourceId)
          : null;
        run({
          sql: `INSERT INTO research_notes
                  (project_id, source_id, title, content, note_type, tags, uuid, origin_instance_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [newProjectId, remappedSourceId, ...nr.args],
        });
      }
      for (const a of auditRows) {
        run({
          sql: `INSERT INTO project_audit_log (project_id, actor_type, actor_id, action, target, payload, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [newProjectId, ...a],
        });
      }
      run({
        sql: `INSERT INTO project_audit_log (project_id, actor_type, actor_id, action, target, payload)
              VALUES (?, 'system', NULL, 'share.received', ?, ?)`,
        args: [newProjectId, originContactId ? `contact:${originContactId}` : null, receivedPayload],
      });
      return { newProjectId, newSlug, plan };
    });
    const { newProjectId, newSlug, plan } = written;

    // ---- AFTER COMMIT: disk effects, all best effort (they never fail the apply) ----
    // The workspace folder, its pin and the file history, exactly as createProjectSpace does
    // them. A failure logs one line and the project rows stay: the write path makes the folder
    // on demand, so each of these is recoverable.
    await finishProjectSpaceWorkspace(db, { id: newProjectId, ...plan });
    try { mkdirSync(resolvePath(plan.workspaceDir), { recursive: true }); } catch {}

    if (truncatedSourceFieldCount > 0) {
      console.warn(
        `[clone-bundle] applyProjectCloneBundle: ${truncatedSourceFieldCount} source field(s) truncated ` +
        `(full_text>${FULLTEXT_MAX} or abstract/content_summary>${SUMMARY_MAX} chars)`
      );
    }

    return {
      project_id: newProjectId,
      slug: newSlug,
      sources_imported: bundle.sources?.length || 0,
      notes_imported: bundle.notes?.length || 0,
      audit_imported: bundle.audit_log?.length || 0,
      backends_in_manifest: bundle.backends?.length || 0,
      files_in_manifest: bundle.file_manifest?.length || 0,
    };
  }

  return { buildProjectCloneBundle, applyProjectCloneBundle };
}
