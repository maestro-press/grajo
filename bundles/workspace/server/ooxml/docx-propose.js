/**
 * ws_docs_propose_edits (spec §4, §6): tracked changes written straight into the OOXML, for a person to accept
 * or reject in Word or in the editor.
 *
 * A proposal never changes the visible text. A deletion moves the matched runs into ONE w:del (their w:t become
 * w:delText, keeping xml:space) and a replacement adds the new text as a w:ins right after it. Nothing turns
 * tracking on: w:ins / w:del stand on their own, and w:trackRevisions is the owner's setting, never touched here.
 *
 * The search runs over the final view exactly like find_replace: textMap descends into w:ins and never into
 * w:del, so inserted text is found and deleted text is not, and a match never crosses a tab or a break (textMap
 * puts SEP there and scanMap skips a match containing it). Accents match however they were typed (NFC/NFD).
 *
 * Edits apply in call order against the tree the previous edits left, so a later find sees an earlier edit's
 * w:ins text and never its w:del text; touching either is overlaps_tracked_change. Every refusal throws before
 * the caller saves, so a batch is all-or-nothing: one version, or no write at all.
 */
import { unzipSync } from "fflate";
import { WsError } from "../result.js";
import { NS, kids, kid, el, all, insertAfter, parseXml, serializeXml } from "./xml.js";
import { RUN_CONTAINERS, SEP, allParagraphs, textMap, preserve } from "./docx-model.js";
import { isolate } from "./docx-edit.js";
import { scanMap, normalizeSegs } from "./text-find.js";
import { partsOfType, REL } from "./opc.js";

const W = NS.w;

/** The sentences this file coins; every other string a caller reads is the spec's own wording. */
export const NEW_STRINGS_FOR_REVIEW = Object.freeze({
  authorArgument: "Crow signs as the caller; the author argument is not accepted.",
  emptyInsert: "insert_after needs text to insert.",
  xmlText: "That text has a character a .docx cannot store.",
  tooManyMatches: "That find matches more than 10000 times; narrow it or use a lower occurrence.",
});

const OVERLAPS = "That text is already part of a tracked change. Accept or reject it first.";
const INTERNAL_CHECK_FAILED = "The edited document failed its own check. Nothing was changed.";
// the sentence docx-edit.js writes for the same refusal, so one reason reads one way whichever tool hits it
const NOT_PLAIN_TEXT = "that paragraph holds a link, field, image, tracked change or note reference; edit it with ws_docs_find_replace instead";
const notFoundMessage = (find) => `"${find}" was not found (the search ignores text that is already deleted).`;
const occurrenceMessage = (found, find, occurrence) => `Only ${found} match(es) of "${find}"; occurrence ${occurrence} does not exist.`;

/** w:date shape: ISO UTC, whole seconds, Z. */
export const isoDate = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The characters XML 1.0 stores in text: #x9, #xA, #xD, #x20-#xD7FF, #xE000-#xFFFD, #x10000-#x10FFFF. */
const XML_TEXT = /^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;
/**
 * True for text a .docx can hold. A control character, U+FFFE/U+FFFF or a lone surrogate makes the file one a
 * word processor refuses to open, so no edit may write it. The `u` flag reads a lone surrogate as its own code
 * point in D800-DFFF, which is outside every range above.
 */
export const isXmlText = (s) => XML_TEXT.test(String(s));
/** "\r\n" and a bare "\r" are the one line break "\n": the runs are built from this form. */
const plainNewlines = (s) => String(s).replace(/\r\n?/g, "\n");

/** 2^31-1: the largest w:id a word processor reads. */
const MAX_W_ID = 2147483647;
/** How many matches one edit counts: enough for the reported total, and it stops a runaway scan. */
const HIT_CAP = 10000;

/** Test-only lever (a module flag, never a tool argument) that forces the last pass to fail. */
export const testHook = { failInternalCheck: false };

// ---- ids ---------------------------------------------------------------------------------------------
// Many parts share one w:id space with the body (insertions, deletions, comments, bookmarks, notes, numbering),
// so a new id has to clear every part find_replace can touch plus the parts of that space.

const ID_SPACE_NAMES = ["footnotes.xml", "endnotes.xml", "numbering.xml"];

/** The parts whose w:id values a proposal must not collide with: main, headers, footers, comments, notes, numbering. */
function trackedParts(d) {
  const dir = d.part.slice(0, d.part.lastIndexOf("/") + 1);
  // the notes parts have no relation-type constant here, so they are found by their usual name beside the main part
  const byName = ID_SPACE_NAMES.map((name) => `${dir}${name}`).filter((p) => d.pkg.has(p));
  return [...new Set([
    d.part,
    ...partsOfType(d.pkg, d.part, REL.header), ...partsOfType(d.pkg, d.part, REL.footer),
    ...partsOfType(d.pkg, d.part, REL.comments), ...partsOfType(d.pkg, d.part, REL.numbering),
    ...byName,
  ])];
}

/** The largest integer w:id in those parts (an insertion, a deletion, a comment, a bookmark, a note …), or -1. */
function maxWId(d) {
  let max = -1;
  for (const part of trackedParts(d)) {
    for (const e of all(d.pkg.xml(part), W, "*")) {
      const v = e.getAttributeNS(W, "id");
      if (v && /^\d{1,10}$/.test(v)) max = Math.max(max, Number(v));
    }
  }
  return max;
}

// ---- which paragraphs a proposal may edit ------------------------------------------------------------

const RUN = new Set(["r"]);
const TRACKED = new Set(["ins", "del"]);
const KEEP = new Set(["pPr", "bookmarkStart", "bookmarkEnd", "commentRangeStart", "commentRangeEnd", "proofErr"]);
// what a plain-text run may hold (delText included: that is how a deletion's runs read)
const PLAIN_RUN_CHILD = new Set(["rPr", "t", "delText", "tab", "br", "cr", "lastRenderedPageBreak", "softHyphen", "noBreakHyphen"]);
const COMMENT_RUN = new Set(["rPr", "commentReference"]);
const isW = (c, names) => c.namespaceURI === W && names.has(c.localName);
const isCommentRef = (c) => c.namespaceURI === W && c.localName === "r" && kids(c, W, "commentReference").length > 0 && kids(c).every((k) => isW(k, COMMENT_RUN));
const plainRun = (r) => kids(r).every((k) => isW(k, PLAIN_RUN_CHILD));
const plainChange = (n) => kids(n).every((c) => (isW(c, TRACKED) && plainChange(c)) || (isW(c, RUN) && plainRun(c)));

/**
 * A paragraph a proposal may edit: plain runs, comment markers and range anchors, plus — deliberately more than
 * isPlainTextParagraph allows — existing w:ins / w:del the match does not touch. A link, a field, an image, a
 * content control, a note reference or a move is still refused, exactly as a paragraph rewrite refuses it.
 */
const proposable = (p) => kids(p).every((c) => isW(c, KEEP) || (isW(c, RUN) && (isCommentRef(c) || plainRun(c))) || (isW(c, TRACKED) && plainChange(c)));

// ---- where the existing tracked changes sit -----------------------------------------------------------

const INVISIBLE_CHANGE = new Set(["del", "moveFrom"]);
const VISIBLE_CHANGE = new Set(["ins", "moveTo"]);
const isChangeNode = (n) => n.namespaceURI === W && (INVISIBLE_CHANGE.has(n.localName) || VISIBLE_CHANGE.has(n.localName));

/**
 * Every tracked-change node of a paragraph with the span its text occupies in the final view: the same view
 * textMap reads, so an insertion has width and a deletion is a zero-width position where it stands.
 */
function changeSpans(p) {
  const out = []; const state = { at: 0 };
  const walk = (n) => {
    for (const c of kids(n, W)) {
      if (isChangeNode(c)) {
        const rec = { node: c, start: state.at, end: state.at };
        out.push(rec);
        if (VISIBLE_CHANGE.has(c.localName)) { walk(c); rec.end = state.at; }
        continue;
      }
      if (c.localName === "t") { state.at += c.textContent.length; continue; }
      if (SEP.has(c.localName)) { state.at += 1; continue; }
      if (isW(c, RUN) || RUN_CONTAINERS.has(c.localName)) walk(c);
    }
  };
  walk(p);
  return out;
}

/**
 * Does [start,end) touch a change node? True for matched text inside one (an existing insertion), and for a
 * change node standing between the first and last matched character (an existing deletion in the middle, which
 * has no width of its own) — including an insertion point that falls inside an existing insertion.
 */
const touchesChange = (spans, start, end) => spans.some((s) => (s.start < end && s.end > start) || (start < s.start && s.start < end));

// ---- writing the change nodes ------------------------------------------------------------------------

/** A clone of a run's w:rPr with no other author's change markers in it (a w:rPrChange, a nested w:ins/w:del). */
function cleanRPr(rPr) {
  if (!rPr) return null;
  const copy = rPr.cloneNode(true);
  for (const c of kids(copy, W)) if (c.localName === "rPrChange" || c.localName === "ins" || c.localName === "del") copy.removeChild(c);
  return copy;
}

/** One run holding `text`: a newline becomes w:br and a tab w:tab, so an insertion keeps the shape it was given. */
function insertionRun(doc, text, rPr) {
  const r = el(doc, W, "w:r");
  const fmt = cleanRPr(rPr);
  if (fmt) r.appendChild(fmt);
  String(text).split("\n").forEach((line, i) => {
    if (i) r.appendChild(el(doc, W, "w:br"));
    line.split("\t").forEach((piece, j) => {
      if (j) r.appendChild(el(doc, W, "w:tab"));
      if (!piece) return;
      const t = el(doc, W, "w:t", {}, [piece]); preserve(t); r.appendChild(t);
    });
  });
  return r;
}

/** Rename w:t to w:delText (attributes kept, so xml:space survives), leaving a nested insertion's text alone. */
function toDelText(node) {
  for (const c of kids(node, W)) {
    if (c.localName === "t") {
      const dt = el(c.ownerDocument, W, "w:delText", {});
      for (const a of Array.from(c.attributes)) dt.setAttributeNS(a.namespaceURI, a.name, a.value);
      dt.textContent = c.textContent;
      c.parentNode.replaceChild(dt, c);
    } else if (c.localName !== "ins") toDelText(c);
  }
}

/** Wrap every sibling from `first` to `last` (inclusive) in one w:del; the runs inside become delText. */
function wrapDeleted(p, first, last, attrs) {
  const del = el(p.ownerDocument, W, "w:del", attrs);
  p.insertBefore(del, first);
  for (let n = first; n;) { const next = n.nextSibling; del.appendChild(n); if (n === last) break; n = next; }
  toDelText(del);
  return del;
}

// ---- the last pass -----------------------------------------------------------------------------------

/** Every text node under `node` (element children only; comments and CDATA are not text a w:t holds). */
function textNodesOf(node, out = []) {
  for (const c of Array.from(node.childNodes || [])) {
    if (c.nodeType === 3) out.push(c);
    else if (c.nodeType === 1) textNodesOf(c, out);
  }
  return out;
}

/**
 * Is this node inside a w:del? A w:delText / w:delInstrText outside one is not a deletion's text, it is text no
 * word processor will show, so it must never be written — by a proposal, or by a resolution that restored only
 * part of a deletion.
 */
function insideDel(node) {
  for (let n = node.parentNode; n && n.nodeType === 1; n = n.parentNode) {
    if (n.namespaceURI === W && n.localName === "del") return true;
  }
  return false;
}

/**
 * Before the caller saves: every part that shares the id space reparses from what will be written, every text
 * node in them still holds only characters XML can store, no w:delText / w:delInstrText sits outside a w:del in a
 * part THIS call changed, the w:ins / w:del THIS call created carry id, author and date and their ids are unique,
 * and the package zips and unpacks again. Older changes are left as their author wrote them; only the new ids have
 * to clear every w:id the parts already use. The orphan check reads only the parts the call changed (d.pkg.changed())
 * so a header another producer wrote badly never blocks an edit somewhere else. A failure throws, so nothing
 * doubtful is written rather than a document a word processor would refuse.
 */
export function checkTrackedXml(d, created = []) {
  try {
    if (testHook.failInternalCheck) throw new Error("forced by the test hook");
    const mine = new Set();
    for (const node of created) {
      const id = node.getAttributeNS(W, "id"), author = node.getAttributeNS(W, "author"), date = node.getAttributeNS(W, "date");
      if (!id || !author || !date) throw new Error(`a new w:${node.localName} has no id, author or date`);
      if (mine.has(id)) throw new Error(`change id ${id} is used twice by this call`);
      mine.add(id);
    }
    const changed = d.pkg.changed();
    const seen = new Map();
    for (const part of trackedParts(d)) {
      const doc = parseXml(serializeXml(d.pkg.xml(part)), part);
      for (const t of textNodesOf(doc)) if (!isXmlText(t.nodeValue ?? "")) throw new Error(`${part}: a text node holds a character XML cannot store`);
      for (const e of all(doc, W, "*")) {
        if (changed.has(part) && (e.localName === "delText" || e.localName === "delInstrText") && !insideDel(e)) throw new Error(`${part}: a w:${e.localName} sits outside a w:del`);
        const v = e.getAttributeNS(W, "id");
        if (v) seen.set(v, (seen.get(v) || 0) + 1);
      }
    }
    for (const id of mine) if (seen.get(id) !== 1) throw new Error(`change id ${id} is not the part's only one`);
    unzipSync(d.pkg.save());
    return true;
  } catch {
    throw new WsError("internal_check_failed", INTERNAL_CHECK_FAILED);
  }
}

// ---- the edit ----------------------------------------------------------------------------------------

/**
 * Author every edit as `author` at `date` (both supplied by the caller: actor and server clock). Returns
 * { results: [{ index, applied, change_ids }] } in call order; any refusal throws with `{ index }` and leaves
 * the caller nothing to save. `edits` items: { find, replace = "", kind = "replace", match_case = true,
 * occurrence = 1 }.
 */
export function proposeEdits(d, edits, { author = "Crow", date } = {}) {
  const results = [];
  const created = [];
  let nextId = maxWId(d) + 1;
  if (nextId > MAX_W_ID) throw new WsError("internal_check_failed", INTERNAL_CHECK_FAILED);
  const takeId = (index) => {
    if (nextId > MAX_W_ID) throw new WsError("internal_check_failed", INTERNAL_CHECK_FAILED, { index });
    return String(nextId++);
  };
  for (const [index, edit] of edits.entries()) {
    const kind = edit.kind || "replace";
    const rawFind = String(edit.find ?? ""), rawReplace = String(edit.replace ?? "");
    // text a w:t cannot hold would give a file Word will not open, so it is a bad argument, never an edit
    if (!isXmlText(rawFind) || !isXmlText(rawReplace)) throw new WsError("bad_args", NEW_STRINGS_FOR_REVIEW.xmlText, { index });
    const find = rawFind.normalize("NFC");
    const replacement = plainNewlines(rawReplace).normalize("NFC");
    const occurrence = Number.isInteger(edit.occurrence) && edit.occurrence > 0 ? edit.occurrence : 1;
    const matchCase = edit.match_case !== false;
    if (!find) throw new WsError("bad_args", "find text cannot be empty", { index });
    if (kind === "insert_after" && !replacement) throw new WsError("bad_args", NEW_STRINGS_FOR_REVIEW.emptyInsert, { index });
    // Counted up to HIT_CAP: the total is what occurrence_not_found reports, and past the cap only a requested
    // occurrence beyond it is refused, because the count can no longer say how many matches there really are.
    const hits = [];
    for (const { p, part } of allParagraphs(d)) {
      const scan = scanMap(textMap(p), find, matchCase);
      if (!scan.hits.length) continue;
      for (const at of scan.hits) hits.push({ p, part, at, normalized: scan.normalized });
      if (hits.length > HIT_CAP) break;
    }
    if (hits.length > HIT_CAP && occurrence > HIT_CAP) throw new WsError("bad_args", NEW_STRINGS_FOR_REVIEW.tooManyMatches, { index });
    if (!hits.length) throw new WsError("not_found", notFoundMessage(String(edit.find ?? "")), { index });
    if (hits.length < occurrence) throw new WsError("occurrence_not_found", occurrenceMessage(hits.length, String(edit.find ?? ""), occurrence), { index });
    const hit = hits[occurrence - 1];
    const end = hit.at + find.length;
    if (!hit.normalized) normalizeSegs(textMap(hit.p).segs); // only the paragraph actually edited, as find_replace does
    if (touchesChange(changeSpans(hit.p), hit.at, end)) throw new WsError("overlaps_tracked_change", OVERLAPS, { index });
    if (!proposable(hit.p)) throw new WsError("not_plain_text", NOT_PLAIN_TEXT, { index });
    const runs = isolate(hit.p, hit.at, end);
    if (!runs.length) throw new WsError("internal_check_failed", INTERNAL_CHECK_FAILED, { index });
    const doc = hit.p.ownerDocument;
    const stamp = { "w:author": author, "w:date": date };
    const changeIds = [];
    if (kind === "insert_after") {
      const id = takeId(index);
      const node = el(doc, W, "w:ins", { "w:id": id, ...stamp }, [insertionRun(doc, replacement, kid(runs.at(-1), W, "rPr"))]);
      insertAfter(node, runs.at(-1));
      created.push(node); changeIds.push(id);
    } else {
      const delId = takeId(index);
      const rPr = kid(runs[0], W, "rPr"); // the replacement takes the FIRST deleted run's formatting
      const del = wrapDeleted(hit.p, runs[0], runs.at(-1), { "w:id": delId, ...stamp });
      created.push(del); changeIds.push(delId);
      if (kind === "replace" && replacement) {
        const insId = takeId(index);
        // THE PAIRING, which PR 3 (accept/reject) resolves as one unit: two adjacent siblings, w:del with id n
        // and immediately after it w:ins with id n + 1, same author and same date; change_ids is [n, n + 1].
        const node = el(doc, W, "w:ins", { "w:id": insId, ...stamp }, [insertionRun(doc, replacement, rPr)]);
        insertAfter(node, del);
        created.push(node); changeIds.push(insId);
      }
    }
    d.pkg.markDirty(hit.part);
    results.push({ index, applied: true, change_ids: changeIds });
  }
  checkTrackedXml(d, created);
  return { results };
}