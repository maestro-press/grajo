/**
 * Tracked changes (revisions) in a .docx. listChanges reads the body's paragraphs; countPending also covers every
 * header and footer part, which is the set of parts find_replace can edit. Supported kinds are an insertion (w:ins)
 * and a deletion (w:del) placed in paragraph content; the other kinds a document can carry are counted so a caller
 * knows they exist, and are never listed.
 */
import { NS, kids, attr } from "./xml.js";
import { partsOfType, REL } from "./opc.js";

const W = NS.w;
const MAX_TEXT = 500;
const MAX_CONTEXT = 200;
const UNSUPPORTED = ["rPrChange", "pPrChange", "moveFrom", "moveTo", "paragraph_mark"];
const isChange = (n) => n.localName === "ins" || n.localName === "del";

/** A paragraph-mark change sits in the paragraph properties' run properties, not in the paragraph's content. */
const isParagraphMark = (n) => isChange(n) && n.parentNode?.localName === "rPr" && n.parentNode.parentNode?.localName === "pPr";

/**
 * The header and footer parts of this document, in relationship order and once each. These are the extra parts
 * find_replace edits, so a pending change in one still reaches countPending.
 */
function headerFooterParts(d) {
  const parts = new Set([...partsOfType(d.pkg, d.part, REL.header), ...partsOfType(d.pkg, d.part, REL.footer)]);
  return [...parts];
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

/** The insertion/deletion nodes of one paragraph in document order, each with the id of the change enclosing it. */
function paragraphChanges(p) {
  const out = [];
  const walk = (n, inside) => {
    for (const c of contentKids(n)) {
      if (isChange(c)) { out.push({ node: c, inside }); walk(c, attr(c, W, "id")); }
      else walk(c, inside);
    }
  };
  walk(p, null);
  return out;
}

const countUnsupported = (body) => {
  const counts = { rPrChange: 0, pPrChange: 0, moveFrom: 0, moveTo: 0, paragraph_mark: 0 };
  const walk = (n) => {
    for (const c of kids(n, W)) {
      if (UNSUPPORTED.includes(c.localName)) counts[c.localName]++;
      else if (isParagraphMark(c)) counts.paragraph_mark++;
      walk(c);
    }
  };
  walk(body);
  return UNSUPPORTED.map((kind) => ({ kind, count: counts[kind] })).filter((x) => x.count > 0);
};

/** How many w:ins / w:del elements the parts the list does not scan carry (each element once). */
const countHeaderFooterChanges = (d) => {
  let n = 0;
  const walk = (node) => {
    for (const c of kids(node, W)) { if (isChange(c)) n++; walk(c); }
  };
  for (const part of headerFooterParts(d)) walk(d.pkg.xml(part).documentElement);
  return n;
};

export function listChanges(d, { author, type, limit } = {}) {
  const paragraphs = Array.from(d.body.getElementsByTagNameNS(W, "p"));
  const indexOf = new Map(paragraphs.map((p, i) => [p, i]));
  const items = [];
  for (const p of paragraphs) {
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
        paragraph_index: indexOf.get(p),
        context: contextAround(view, node),
      };
      if (inside !== null) item.nested_in = inside;
      items.push(item);
    }
  }
  const wanted = items.filter((x) => (author === undefined || author === null || x.author === author) && (!type || x.type === type));
  const unsupported = countUnsupported(d.body);
  const elsewhere = countHeaderFooterChanges(d);
  if (elsewhere > 0) unsupported.push({ kind: "headers_footers", count: elsewhere });
  return { total: wanted.length, changes: wanted.slice(0, limit ?? 500), unsupported };
}

/** How many w:ins / w:del elements the document carries in every editable part (a redline is not silent). */
export function countPending(d) {
  let n = 0;
  const count = (node) => {
    for (const c of kids(node, W)) { if (isChange(c)) n++; count(c); }
  };
  count(d.body);
  for (const part of headerFooterParts(d)) count(d.pkg.xml(part).documentElement);
  return n;
}