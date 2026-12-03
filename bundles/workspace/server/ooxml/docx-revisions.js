/**
 * Tracked changes (revisions) in a .docx. listChanges and countPending read every part an edit can write to — the
 * body plus every header and footer part (contentParts / allParagraphs), exactly the set ws_docs_propose_edits
 * walks, so a change a proposal made can never be one a bot cannot see. Supported kinds are an insertion (w:ins)
 * and a deletion (w:del) placed in paragraph content; the other kinds a document can carry are counted so a caller
 * knows they exist, and are never listed.
 *
 * Footnotes, endnotes and comments are counted too (notes_or_comments): a redline there is real, so it makes a read
 * say has_tracked_changes, but this build resolves nothing in those parts.
 */
import { NS, kids, attr } from "./xml.js";
import { contentParts, allParagraphs, partRoot } from "./docx-model.js";
import { partsOfType, REL } from "./opc.js";

const W = NS.w;
const MAX_TEXT = 500;
const MAX_CONTEXT = 200;
const MAX_AUTHOR = 200;
const UNSUPPORTED = ["rPrChange", "pPrChange", "moveFrom", "moveTo", "paragraph_mark", "row_change"];
const isChange = (n) => n.localName === "ins" || n.localName === "del";

/** A paragraph-mark change sits in the paragraph properties' run properties, not in the paragraph's content. */
const isParagraphMark = (n) => isChange(n) && n.parentNode?.localName === "rPr" && n.parentNode.parentNode?.localName === "pPr";

/** A tracked row insert/delete sits in the table row's properties, not in any cell's content. */
const isRowChange = (n) => isChange(n) && n.parentNode?.localName === "trPr";

/**
 * The `part` a reader sees for a change: "body" for the main part, otherwise the part's own file name without its
 * folder and extension ("word/header2.xml" → "header2", the name Word gives the part).
 */
export const partLabel = (d, part) => (part === d.part ? "body" : part.slice(part.lastIndexOf("/") + 1).replace(/\.xml$/i, ""));

/**
 * An author string as the caller reads it back: control characters (C0/C1, the bidi controls that can reorder the
 * sentence around it, the zero-width and BOM markers, and the line/paragraph separators) removed, then capped at
 * 200 characters plus an ellipsis. A w:author is whatever a document holds, so it is never echoed raw. The rules
 * that COMPARE an author use the raw attribute, never this.
 */
export function displayAuthor(value) {
  const cleaned = String(value ?? "").replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
  return cleaned.length > MAX_AUTHOR ? `${cleaned.slice(0, MAX_AUTHOR)}\u2026` : cleaned;
}

/**
 * A paragraph-content walker's children: neither the paragraph properties nor a nested paragraph. Content inside a
 * nested paragraph (a text box) belongs to that paragraph, so a change there is listed under it.
 */
const contentKids = (n) => kids(n, W).filter((c) => c.localName !== "pPr" && c.localName !== "p");

/**
 * One paragraph's text as a reader sees it plus every deleted word: all w:t and w:delText in order, a tab as a
 * tab. For each change node, the [start,end) range its own text occupies; a change nested inside another one is
 * part of the outer range too.
 */
function paragraphView(p) {
  let text = "";
  const spans = new Map();
  const mark = (active, len) => {
    for (const change of active) {
      const s = spans.get(change) || { start: text.length, end: text.length };
      s.end = text.length + len;
      spans.set(change, s);
    }
  };
  const walk = (n, active) => {
    for (const c of contentKids(n)) {
      if (isChange(c)) { walk(c, [...active, c]); continue; }
      if (c.localName === "t" || c.localName === "delText") { const v = c.textContent; mark(active, v.length); text += v; }
      else if (c.localName === "tab") { mark(active, 1); text += "\t"; }
      else walk(c, active);
    }
  };
  walk(p, []);
  return { text, spans };
}

/** Up to MAX_CONTEXT characters of the paragraph view around the change's own text. */
function contextAround(view, node) {
  const total = view.text.length;
  const span = view.spans.get(node) || { start: 0, end: 0 };
  const pad = Math.max(0, Math.floor((MAX_CONTEXT - (span.end - span.start)) / 2));
  let start = Math.max(0, span.start - pad);
  start = Math.min(start, Math.max(0, total - MAX_CONTEXT));
  return view.text.slice(start, Math.min(total, start + MAX_CONTEXT));
}

/** w:t for an insertion (plus the w:delText a deletion nested in it holds), w:delText for a deletion; a tab is a tab. */
function changeText(node) {
  const wanted = node.localName === "ins" ? new Set(["t", "delText"]) : new Set(["delText"]);
  let s = "";
  const walk = (n) => {
    for (const c of contentKids(n)) {
      if (wanted.has(c.localName)) s += c.textContent;
      else if (c.localName === "tab") s += "\t";
      else walk(c);
    }
  };
  walk(node);
  return s;
}

/** The insertion/deletion nodes of one paragraph in document order, each with the {type, id} of the enclosing change. */
function paragraphChanges(p) {
  const out = [];
  const walk = (n, inside) => {
    for (const c of contentKids(n)) {
      if (isChange(c)) { out.push({ node: c, inside }); walk(c, { type: c.localName === "ins" ? "insert" : "delete", id: attr(c, W, "id") }); }
      else walk(c, inside);
    }
  };
  walk(p, null);
  return out;
}

const countUnsupported = (body) => {
  const counts = { rPrChange: 0, pPrChange: 0, moveFrom: 0, moveTo: 0, paragraph_mark: 0, row_change: 0 };
  const walk = (n) => {
    for (const c of kids(n, W)) {
      if (UNSUPPORTED.includes(c.localName)) counts[c.localName]++;
      else if (isParagraphMark(c)) counts.paragraph_mark++;
      else if (isRowChange(c)) counts.row_change++;
      walk(c);
    }
  };
  walk(body);
  return UNSUPPORTED.map((kind) => ({ kind, count: counts[kind] })).filter((x) => x.count > 0);
};

/** How many w:ins / w:del elements the part carries (each element once). */
const countChanges = (node) => {
  let n = 0;
  const walk = (n0) => {
    for (const c of kids(n0, W)) { if (isChange(c)) n++; walk(c); }
  };
  walk(node);
  return n;
};

const NOTES_TYPES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes",
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes",
  REL.comments,
];
const NOTES_NAMES = ["footnotes.xml", "endnotes.xml", "comments.xml"];

/**
 * The parts a tracked change can sit in that this build counts but never resolves: footnotes, endnotes and
 * comments. Found by relationship, and by their usual name beside the main part (a notes part a producer wrote
 * without a relationship still counts), each part once.
 */
export function notesParts(d) {
  const dir = d.part.slice(0, d.part.lastIndexOf("/") + 1);
  const byName = NOTES_NAMES.map((name) => `${dir}${name}`).filter((p) => d.pkg.has(p));
  return [...new Set([...NOTES_TYPES.flatMap((t) => partsOfType(d.pkg, d.part, t)), ...byName])].filter((p) => p !== d.part);
}

/**
 * How many w:ins / w:del elements the notes and comments parts carry (never resolvable here, never silent). A part
 * another producer wrote badly is skipped and counts 0: a read of the body must not fail because a comment part
 * does not parse.
 */
const countNotesChanges = (d) => notesParts(d).reduce((n, part) => {
  try { return n + countChanges(partRoot(d, part)); } catch { return n; }
}, 0);

export function listChanges(d, { author, type, limit } = {}) {
  const items = [];
  // paragraph_index counts paragraphs within the change's own part, which `part` names beside it
  const seen = new Map();
  for (const { p, part } of allParagraphs(d)) {
    const paragraphIndex = seen.get(part) ?? 0;
    seen.set(part, paragraphIndex + 1);
    const found = paragraphChanges(p);
    if (!found.length) continue;
    const view = paragraphView(p);
    for (const { node, inside } of found) {
      const item = {
        id: attr(node, W, "id"),
        type: node.localName === "ins" ? "insert" : "delete",
        author: attr(node, W, "author"),
        date: attr(node, W, "date"),
        text: changeText(node).slice(0, MAX_TEXT),
        paragraph_index: paragraphIndex,
        part: partLabel(d, part),
        context: contextAround(view, node),
      };
      if (inside !== null) item.nested_in = inside;
      items.push(item);
    }
  }
  const wanted = items.filter((x) => (author === undefined || author === null || x.author === author) && (!type || x.type === type));
  const changes = wanted.slice(0, limit ?? 500).map((x) => ({ ...x, author: displayAuthor(x.author) }));
  const unsupported = countUnsupported(d.body);
  const notes = countNotesChanges(d);
  if (notes) unsupported.push({ kind: "notes_or_comments", count: notes });
  return { total: wanted.length, changes, unsupported };
}

/** How many w:ins / w:del elements the document carries in every editable part, notes and comments included (a
 *  redline is not silent). */
export function countPending(d) {
  let n = countNotesChanges(d);
  for (const part of contentParts(d)) n += countChanges(partRoot(d, part));
  return n;
}