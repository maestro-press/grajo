import { readFileSync } from "node:fs";
import { z } from "zod";
import { WsError } from "../result.js";
import { fileRef, writeOpts, refOf } from "./common.js";
import { loadOoxml, ooxmlWrite } from "./ooxml-file.js";
import { defineTools } from "./define.js";
import { uniqueName } from "./drive.js";
import { stat, getFile } from "../nc/dav.js";
import { splitFolder, splitPath } from "../nc/paths.js";
import { createFile } from "../write-protocol.js";
import { openDocx, topBlocks } from "../ooxml/docx-model.js";
import { toMarkdown, structure, sectionRange } from "../ooxml/docx-read.js";
import { listChanges, countPending } from "../ooxml/docx-revisions.js";
import { findReplace, rewritePassages, formatText, appendMarkdown, insertAtHeading, replaceSection, insertImage } from "../ooxml/docx-edit.js";
import { proposeEdits, isoDate, NEW_STRINGS_FOR_REVIEW, isXmlText } from "../ooxml/docx-propose.js";
import { resolveChanges, NEW_STRINGS_FOR_REVIEW as RESOLVE_STRINGS } from "../ooxml/docx-resolve.js";
import { authorFor } from "../actor.js";
import { imageSize } from "../ooxml/image-size.js";

const TEMPLATE = (ext) => readFileSync(new URL(`../templates/blank.${ext}`, import.meta.url));
const MAX_IMAGE = 5 * 1024 * 1024;
const pairsSchema = z.array(z.object({ find: z.string().min(1).max(2000), replace: z.string().max(20000), match_case: z.boolean().optional() })).min(1).max(200);
const proposeSchema = z.array(z.object({
  find: z.string().min(1).max(2000),
  replace: z.string().max(20000).optional().default(""),
  kind: z.enum(["replace", "delete", "insert_after"]).optional().default("replace"),
  match_case: z.boolean().optional().default(true),
  occurrence: z.number().int().min(1).optional().default(1),
})).min(1).max(100);

/**
 * find/replace text a .docx can hold: every find and replace of pairs, and of edits. It runs at the top of the run
 * functions because an argument error in this bundle answers inside the result envelope (code bad_args); a zod
 * refinement would fail the whole call before the envelope exists.
 */
function requireXmlText(pairs) {
  for (const [index, pr] of pairs.entries()) {
    if (!isXmlText(pr.find ?? "") || !isXmlText(pr.replace ?? "")) throw new WsError("bad_args", NEW_STRINGS_FOR_REVIEW.xmlText, { index });
  }
}

const DOCX = Object.freeze({ ext: "docx", noun: "a .docx document", open: openDocx });
export async function loadDocx(cfg, ref) { const { entry, model } = await loadOoxml(cfg, ref, DOCX); return { entry, d: model }; }

/** Run fn(d) on the live file inside the write protocol; one save → one version. */
export const docxWrite = (ctx, args, fn, label = "Crow") => ooxmlWrite(ctx, args, DOCX, fn, label);

/** A read result says a redline is present, and says nothing at all when it is not. */
const withPending = (d) => (countPending(d) > 0 ? { has_tracked_changes: true } : {});

const DELETED_TEXT_NOTE = " Deleted text appears as ~~text~~ in reads and is not searchable by ws_docs_find_replace, so do not copy it into a find.";

/**
 * Change ids as ws_docs_list_changes returns them (a bare id, which that tool identifies together with its type),
 * or {type, id} when a caller wants to name one of two changes that share an id.
 */
const changeIdsSchema = z.array(z.union([
  z.string().max(40),
  z.number().int(),
  z.object({ type: z.enum(["insert", "delete"]), id: z.union([z.string().max(40), z.number().int()]) }),
])).max(1000);

/**
 * ws_docs_accept_changes / ws_docs_reject_changes. Exactly one of change_ids, author or all is required, and that is
 * refused here — before the file is opened, so a bad call never waits on a lock or a queued write. The author is the
 * acting identity (authorFor(__actor)), the same string ws_docs_propose_edits writes, so "my own change" has one
 * meaning across the two tools.
 */
function resolveTool(mode) {
  return (args, ctx) => {
    const given = [args.change_ids !== undefined, args.author !== undefined, args.all === true].filter(Boolean).length;
    if (given !== 1 || (args.change_ids !== undefined && args.change_ids.length === 0)) throw new WsError("bad_args", RESOLVE_STRINGS.oneOf);
    const caller = authorFor(args.__actor).author;
    const input = args.change_ids !== undefined ? { ids: args.change_ids } : args.all === true ? { all: true } : { author: args.author };
    return docxWrite(ctx, args, (d) => {
      const { applied, skipped } = resolveChanges(d, { mode, caller, ...input });
      const data = { applied, skipped };
      if (!applied.length) return { changed: 0, data };
      return { changed: applied.length, summary: `${mode} ${applied.length} change${applied.length === 1 ? "" : "s"}`, data };
    });
  };
}

export const docsReadDefs = [
  { name: "ws_docs_read", description: `Read a .docx as markdown (headings, lists, bold/italic, links, tables). Always reads the live file.${DELETED_TEXT_NOTE}`,
    schema: { ...fileRef },
    run: async (args, { getConfig }) => { const { entry, d } = await loadDocx(getConfig(), refOf(args)); return { path: entry.path, file_id: entry.fileId, title: entry.name.replace(/\.docx$/i, ""), etag: entry.etag, markdown: toMarkdown(d), ...withPending(d) }; } },
  { name: "ws_docs_list_changes", description: `List the tracked changes (insertions and deletions) in a .docx: id, type, part (body, header1, footer2…), author, date, text, paragraph_index (within that part) and context. A change is identified by type plus id. Never truncated silently: total counts every match before the limit. Change kinds this build cannot name (formatting, move, paragraph mark, table row) are counted under unsupported.${DELETED_TEXT_NOTE}`,
    schema: { ...fileRef, author: z.string().max(200).optional(), type: z.enum(["insert", "delete"]).optional(), limit: z.number().int().min(1).max(500).optional().default(500) },
    run: async (args, { getConfig }) => { const { entry, d } = await loadDocx(getConfig(), refOf(args)); return { path: entry.path, file_id: entry.fileId, ...listChanges(d, { author: args.author, type: args.type, limit: args.limit }) }; } },
  { name: "ws_docs_get_structure", description: "Heading outline of a .docx: [{level, text, index}].",
    schema: { ...fileRef },
    run: async (args, { getConfig }) => { const { entry, d } = await loadDocx(getConfig(), refOf(args)); return { path: entry.path, headings: structure(d) }; } },
  { name: "ws_docs_read_section", description: `Markdown of one section: from the heading to the next heading of the same or higher level.${DELETED_TEXT_NOTE}`,
    schema: { ...fileRef, heading: z.string().min(1).max(500) },
    run: async (args, { getConfig }) => { const { entry, d } = await loadDocx(getConfig(), refOf(args)); const r = sectionRange(d, args.heading); return { path: entry.path, heading: args.heading, markdown: toMarkdown(d, topBlocks(d).slice(r.start, r.end)), ...withPending(d) }; } },
];

/** Spec §4.3 edit tools. Deliberately NO full-document replace (D7): edits are find/replace, section- or paragraph-scoped. */
export const docsWriteDefs = [
  { name: "ws_docs_find_replace", description: "Find/replace text in a .docx, keeping formatting. Batch mode (pairs) is atomic: one save, one version. Covers body, tables, headers and footers. Accented text matches however it was typed (NFC/NFD); a match never crosses a tab or line break.",
    schema: { ...fileRef, find: z.string().min(1).max(2000).optional(), replace: z.string().max(20000).optional(), match_case: z.boolean().optional().default(true), pairs: pairsSchema.optional(), ...writeOpts },
    run: (args, ctx) => {
      const pairs = args.pairs || (args.find !== undefined && args.replace !== undefined ? [{ find: args.find, replace: args.replace }] : null);
      if (!pairs) throw new WsError("bad_args", "Provide find+replace or pairs");
      requireXmlText(pairs);
      return docxWrite(ctx, args, (d) => {
        const pending = countPending(d);
        const r = findReplace(d, pairs, args.match_case);
        const data = { results: r.results, total_changes: r.total };
        if (pending > 0) data.tracked_changes_pending = pending;
        return { changed: r.total, summary: `replace ${pairs.map((p) => `"${p.find}"`).join(", ")}`, data };
      });
    } },
  { name: "ws_docs_propose_edits",
    // The author is the acting identity, so `author` is not an input. An undeclared argument would be dropped
    // before this tool runs, so the key is declared only in order to refuse it instead of ignoring it.
    description: "Propose tracked edits (insertions and deletions) in a .docx, signed by the acting Crow identity with the server's date, for a person to accept or reject. Atomic: one save, one version. Covers body, tables, headers and footers; a match never crosses a tab or line break and ignores text that is already deleted.",
    schema: { ...fileRef, author: z.string().max(200).optional().describe("Not accepted: the author is whoever is calling, so a call that sends this is refused."), edits: proposeSchema, ...writeOpts },
    run: (args, ctx) => {
      if (Object.hasOwn(args, "author")) throw new WsError("bad_args", NEW_STRINGS_FOR_REVIEW.authorArgument);
      requireXmlText(args.edits);
      const author = authorFor(args.__actor).author;
      return docxWrite(ctx, args, (d) => {
        const date = isoDate(ctx.clock.now());
        const { results } = proposeEdits(d, args.edits, { author, date });
        const applied = results.length;
        return { changed: applied, summary: `propose ${applied} tracked edits`, data: { author, date, results } };
      });
    } },
  { name: "ws_docs_accept_changes", description: "Accept your own tracked changes in a .docx (insertions stay, deletions go). Give exactly one of change_ids, author or all. Only changes you made can be resolved; others are listed as skipped.",
    schema: { ...fileRef, change_ids: changeIdsSchema.optional().describe("Change ids from ws_docs_list_changes, or {type, id} objects when two changes share an id"), author: z.string().max(200).optional().describe("Resolve every change by this exact author (only yours can be resolved; the rest are skipped)"), all: z.boolean().optional().describe("Resolve every change of yours in the document, headers and footers included"), if_open: writeOpts.if_open },
    run: resolveTool("accept") },
  { name: "ws_docs_reject_changes", description: "Reject your own tracked changes in a .docx (insertions go, deletions come back). Give exactly one of change_ids, author or all. Only changes you made can be resolved; others are listed as skipped.",
    schema: { ...fileRef, change_ids: changeIdsSchema.optional().describe("Change ids from ws_docs_list_changes, or {type, id} objects when two changes share an id"), author: z.string().max(200).optional().describe("Resolve every change by this exact author (only yours can be resolved; the rest are skipped)"), all: z.boolean().optional().describe("Resolve every change of yours in the document, headers and footers included"), if_open: writeOpts.if_open },
    run: resolveTool("reject") },
  { name: "ws_docs_append", description: "Append markdown at the end of a .docx (headings, lists, bold/italic, links, tables).",
    schema: { ...fileRef, markdown: z.string().min(1).max(200000), ...writeOpts },
    run: (args, ctx) => docxWrite(ctx, args, (d) => ({ changed: appendMarkdown(d, args.markdown), summary: "append text", data: {} })) },
  { name: "ws_docs_insert_at_heading", description: "Insert markdown right after a heading. Inserted text never inherits the heading style.",
    schema: { ...fileRef, heading: z.string().min(1).max(500), markdown: z.string().min(1).max(200000), ...writeOpts },
    run: (args, ctx) => docxWrite(ctx, args, (d) => ({ changed: insertAtHeading(d, args.heading, args.markdown), summary: `insert under "${args.heading}"`, data: { heading_inheritance_fix_applied: true } })) },
  { name: "ws_docs_replace_section", description: "Replace everything between a heading and the next heading of the same or higher level (subsections included). Atomic. The heading itself is kept; an empty section can be filled.",
    schema: { ...fileRef, heading: z.string().min(1).max(500), markdown: z.string().max(200000), ...writeOpts },
    run: (args, ctx) => docxWrite(ctx, args, (d) => {
      const r = replaceSection(d, args.heading, args.markdown);
      // an empty section replaced by empty markdown changes nothing → no version (spec §4.1)
      return { changed: r.removed + r.inserted, summary: `replace section "${args.heading}"`, data: { removed_blocks: r.removed, inserted_blocks: r.inserted, heading_inheritance_fix_applied: true } };
    }) },
  { name: "ws_docs_rewrite_passages", description: "Rewrite whole paragraphs found by the start of their text (match_prefix, ≤100 chars, case-sensitive). Keeps paragraph style and the first run's formatting. Atomic. Optional expect_text: the paragraph's full current text; if it differs, that passage is not rewritten (text_changed).",
    schema: { ...fileRef, passages: z.array(z.object({ match_prefix: z.string().max(1000), new_text: z.string().max(20000), expect_text: z.string().max(20000).optional() })).min(1).max(100), ...writeOpts },
    run: (args, ctx) => docxWrite(ctx, args, (d) => { const r = rewritePassages(d, args.passages); const n = r.results.filter((x) => x.matched).length; return { changed: n, summary: `rewrite ${n} paragraph(s)`, data: { total_passages: args.passages.length, matched: n, results: r.results } }; }) },
  { name: "ws_docs_format_text", description: "Style matching text: bold, italic, underline, color_hex, or link_url (http/https/mailto). occurrence 0 = first, -1 = all.",
    schema: { ...fileRef, find: z.string().min(1).max(2000), occurrence: z.number().int().min(-1).optional().default(0), bold: z.boolean().optional(), italic: z.boolean().optional(), underline: z.boolean().optional(), link_url: z.string().max(2000).optional(), color_hex: z.string().max(7).optional(), ...writeOpts },
    run: (args, ctx) => docxWrite(ctx, args, (d) => { const n = formatText(d, args.find, args.occurrence, args); return { changed: n, summary: `format "${args.find}"`, data: { formatted: n } }; }) },
  { name: "ws_docs_insert_image", description: "Insert a PNG/JPEG/GIF from the drive (≤5 MB) replacing anchor_text, or before body block `index` (default 0).",
    schema: { ...fileRef, image_path: z.string().max(4096), anchor_text: z.string().min(1).max(500).optional(), index: z.number().int().min(0).optional(), max_width_pt: z.number().min(10).max(2000).optional().default(450), ...writeOpts },
    run: async (args, ctx) => {
      const img = await getFile(ctx.getConfig(), splitPath(args.image_path), { maxBytes: MAX_IMAGE });
      imageSize(img.bytes); // refuse a non-image before touching the document
      return docxWrite(ctx, args, (d) => ({ changed: 1, summary: "insert image", data: insertImage(d, img.bytes, { anchorText: args.anchor_text, index: args.index, maxWidthPt: args.max_width_pt }) }));
    } },
  { name: "ws_docs_create", description: "Create a .docx in a folder from the blank template, optionally with markdown content. Dedupes by title unless find_existing is false.",
    schema: { folder: z.string().max(4096), title: z.string().min(1).max(200), content: z.string().max(200000).optional().default(""), find_existing: z.boolean().optional().default(true) },
    run: async (args, ctx) => {
      const cfg = ctx.getConfig(); const folder = splitFolder(args.folder);
      const base = args.title.normalize("NFC").replace(/\.docx$/i, "");
      if (/[/\\]/.test(base)) throw new WsError("bad_path", "titles cannot contain / or \\");
      let name = `${base}.docx`;
      if (args.find_existing) { try { const e = await stat(cfg, [...folder, name]); return { created: false, path: e.path, file_id: e.fileId }; } catch (e) { if (e.code !== "not_found") throw e; } }
      else name = await uniqueName(cfg, folder, name);
      const d = openDocx(TEMPLATE("docx"));
      if (args.content) appendMarkdown(d, args.content);
      return { created: true, ...(await createFile(cfg, folder, name, d.pkg.save(), { summary: `create ${name}`, clock: ctx.clock })) };
    } },
];
export function registerDocs(server, ctx, extra = []) { return defineTools(server, ctx, [...docsReadDefs, ...extra]); }
