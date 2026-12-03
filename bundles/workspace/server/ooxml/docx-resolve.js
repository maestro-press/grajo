/**
 * ws_docs_accept_changes / ws_docs_reject_changes (spec §4.3): resolve the tracked changes Crow itself wrote, in
 * place in the OOXML, so a document returns to a clean state without a person opening Word.
 *
 * The set scanned, and the identity used, are exactly ws_docs_list_changes': every paragraph of every part an edit
 * can write to (the body plus every header and footer part, contentParts), a change named by its type plus its
 * w:id. Accepting an insertion (w:ins) unwraps it — the runs inside stay exactly where they
 * are; accepting a deletion (w:del) removes it with its runs. Rejecting an insertion removes it with its runs;
 * rejecting a deletion unwraps it and turns every w:delText back into a w:t and every w:delInstrText back into a
 * w:instrText (attributes kept, so xml:space survives), which is the text the reader saw as deleted and now reads
 * as normal.
 *
 * A replace pair — a w:del with id n immediately followed by a w:ins with id n + 1, same author and same date, as
 * ws_docs_propose_edits writes them — is ONE unit: naming either id resolves both, and both ids are reported.
 *
 * Only the caller's own changes can be resolved (a bot never accepts or rejects a person's edit): a named change
 * by another author refuses the whole call, and with `all` or an `author` filter the other author's changes are
 * reported as skipped. Kinds this build does not resolve — a formatting change (w:rPrChange / w:pPrChange), a
 * move, a paragraph-mark change and a table-row change — are refused by id and skipped by `all`.
 *
 * A change can carry other changes inside it, and resolving it must not quietly decide them:
 *  - accepting a deletion, or rejecting an insertion, DELETES the node and everything under it. A foreign change
 *    carried off that way refuses the call by id (`not_your_change`, naming that change and its author) and is
 *    skipped by `all`/`author` instead of the bot's own unit — except for the design's own rule, that text which
 *    was going away anyway goes with it: under a rejected insertion a foreign w:del, and a foreign w:ins / move
 *    that sits inside such a carried-off foreign w:del, are reported as `superseded`. Any other foreign change
 *    the removal would take with it is a person's text standing where the bot's insertion was, so it blocks.
 *  - unwrapping a node (accepting an insertion, rejecting a deletion) keeps every inner change in place, still
 *    pending. Carried-off changes of the caller's own are not listed, in either column.
 *
 * Nothing here mutates on a refusal: the whole call is planned (ids found, authorship, kinds, what each resolution
 * would carry off) before the first node is touched, and the caller saves only when something was applied.
 */
import { WsError } from "../result.js";
import { NS, kids, attr, el } from "./xml.js";
import { contentParts, partRoot } from "./docx-model.js";
import { displayAuthor } from "./docx-revisions.js";
import { checkTrackedXml } from "./docx-propose.js";

const W = NS.w;

/** The sentences this file coins, exactly as the owner approved them ({} tokens are filled in by `fill`): owner-approved 2026-11-30 (tooMany approved separately the same day). */
export const NEW_STRINGS_FOR_REVIEW = Object.freeze({
  oneOf: "Give exactly one of change_ids, author or all.",
  notYours: "{id} was made by {author}. Crow bots can only accept or reject their own changes.",
  notFound: "No tracked change {id} in this document (ws_docs_list_changes lists them).",
  unsupported: "Change {id} is a formatting or move change; accept it in Word.",
  tooMany: "This document has more than 2000 tracked changes to resolve at once; name them with change_ids in smaller groups.",
});
const fill = (template, values) => template.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(values, k) ? String(values[k]) : m));

const REASONS = Object.freeze({ notYours: "not_your_change", unsupported: "unsupported_change", superseded: "superseded" });

/** How many units one call may resolve, so a huge redline never becomes one unbounded plan. */
const MAX_UNITS = 2000;
/** The change elements whose own text a removal takes with it: a formatting change carries no text of its own. */
const NESTED_CHANGE = new Set(["ins", "del", "moveFrom", "moveTo"]);

// ---- what the document carries -------------------------------------------------------------------------

/** The element names a tracked change can take: the two this build resolves, and the rest it reports instead. */
const CHANGE_NAMES = new Set(["ins", "del", "rPrChange", "pPrChange", "moveFrom", "moveTo"]);
/** An ancestor that makes a w:ins / w:del a change of something other than paragraph content. */
const UNSUPPORTED_ANCESTOR = new Set(["rPr", "trPr", "moveFrom", "moveTo"]);
const NUMERIC_ID = /^\d{1,10}$/;

/**
 * "insert" / "delete" for a change holding paragraph content (the kinds list_changes lists), "unsupported" for the
 * rest: a formatting change, a move, a paragraph-mark change (a w:ins / w:del in the paragraph properties' rPr —
 * that is what "the paragraph mark was inserted" is) and a table-row change (one in the row's trPr).
 */
function classify(node) {
  for (let n = node.parentNode; n && n.nodeType === 1; n = n.parentNode) {
    if (n.namespaceURI !== W) continue;
    if (UNSUPPORTED_ANCESTOR.has(n.localName)) return "unsupported";
    if (n.localName === "p") return node.localName === "ins" ? "insert" : "delete";
    if (n.localName === "body") return "unsupported"; // block-level or otherwise outside a paragraph
  }
  return "unsupported";
}

const recordOf = (node) => ({
  node,
  id: attr(node, W, "id"),
  author: attr(node, W, "author"),
  date: attr(node, W, "date"),
  kind: node.localName === "ins" || node.localName === "del" ? classify(node) : "unsupported",
});

/** Every change element of every part an edit can write to, in document order within each part, with its part. */
function collect(d) {
  const records = [];
  const walk = (node, part) => {
    for (const c of kids(node)) {
      if (c.namespaceURI === W && CHANGE_NAMES.has(c.localName)) records.push({ ...recordOf(c), part });
      walk(c, part);
    }
  };
  for (const part of contentParts(d)) walk(partRoot(d, part), part);
  return records;
}

const nextElement = (node) => {
  for (let n = node.nextSibling; n; n = n.nextSibling) if (n.nodeType === 1) return n;
  return null;
};

/** The replace pair rule: ids n and n + 1, adjacent, the w:ins immediately after the w:del, same author and date. */
const isPair = (del, ins) => NUMERIC_ID.test(del.id) && NUMERIC_ID.test(ins.id)
  && Number(ins.id) === Number(del.id) + 1 && del.author === ins.author && del.date === ins.date;

/**
 * The units a call resolves: one change, or the two halves of a replace pair. In document order; a pair sits at the
 * position of its w:del.
 */
function unitsOf(records) {
  const byNode = new Map(records.map((r) => [r.node, r]));
  const unitOf = new Map();
  const units = [];
  for (const rec of records) {
    if (unitOf.has(rec.node)) continue;
    const members = [rec];
    if (rec.kind === "delete") {
      const next = nextElement(rec.node);
      const partner = next ? byNode.get(next) : null;
      if (partner && partner.kind === "insert" && isPair(rec, partner)) members.push(partner);
    }
    const ids = [...new Set(members.map((m) => m.id))];
    const unit = { members, ids, part: members[0].part, author: members[0].author, kind: members.length > 1 ? "pair" : rec.kind };
    for (const m of members) unitOf.set(m.node, unit);
    units.push(unit);
  }
  return units;
}

// ---- writing -------------------------------------------------------------------------------------------

/** Move every child of `node` to where `node` stands, then drop the wrapper (the runs inside stay put). */
function unwrap(node) {
  const parent = node.parentNode;
  while (node.firstChild) parent.insertBefore(node.firstChild, node);
  parent.removeChild(node);
}

/** Rename every w:delText / w:delInstrText in `node` back to w:t / w:instrText, attributes kept (so
 *  xml:space="preserve" survives); a nested change's own text is left alone — a w:ins (as proposeEdits leaves it
 *  when it builds the deletion) and equally a w:del, w:moveFrom or w:moveTo, which is a change of its own and stays
 *  pending with its deleted text exactly as its author wrote it. Exported so the rule can be tested on its own. */
export function restoreDelText(node) {
  for (const c of kids(node, W)) {
    if (c.localName === "delText" || c.localName === "delInstrText") {
      const t = el(c.ownerDocument, W, c.localName === "delText" ? "w:t" : "w:instrText", {});
      for (const a of Array.from(c.attributes)) t.setAttributeNS(a.namespaceURI, a.name, a.value);
      t.textContent = c.textContent;
      c.parentNode.replaceChild(t, c);
    } else if (!NESTED_CHANGE.has(c.localName)) restoreDelText(c);
  }
}

/** Is `node` still in the part this call is editing (not carried off by an enclosing change that was resolved)? */
function attached(node, d, part) {
  const root = partRoot(d, part);
  const top = root === d.body ? d.doc.documentElement : root;
  for (let n = node; n; n = n.parentNode) if (n === top) return true;
  return false;
}

/** The first member of a unit that is not the caller's own change (exact w:author match), or null. Every member
 *  counts, never just the first: a unit is resolved as a whole, so it is only the caller's if all of it is. */
export function foreignMember(unit, caller) {
  return unit.members.find((m) => m.author !== caller) || null;
}

/** Resolving this change REMOVES its node (with everything inside) rather than unwrapping it. */
const removesNode = (member, mode) => (mode === "accept" ? member.kind === "delete" : member.kind === "insert");

/** Every change element under `node`, in document order: the ones a removal would carry off with it. */
function carriedChanges(node) {
  const out = [];
  const walk = (n) => {
    for (const c of kids(n)) {
      if (c.namespaceURI === W && CHANGE_NAMES.has(c.localName)) out.push(recordOf(c));
      walk(c);
    }
  };
  walk(node);
  return out;
}

/**
 * Is `node` inside a foreign w:del that this removal carries off too? The subtree walked stops at the member being
 * removed (that member is not its own ancestor).
 */
function insideForeignDel(node, stop, caller) {
  for (let n = node.parentNode; n && n !== stop; n = n.parentNode) {
    if (n.nodeType === 1 && n.namespaceURI === W && n.localName === "del" && attr(n, W, "author") !== caller) return true;
  }
  return false;
}

/**
 * What resolving `unit` would carry off, worked out while planning and before anything is touched. `blocked` is a
 * foreign change a removal would DELETE (the unit must not be resolved); `superseded` are the foreign changes a
 * rejected insertion carries off, which the design removes with it and which are reported by a code only.
 *
 * A carried-off foreign change is only `superseded` when its own content was going away anyway (P1): under a
 * rejected insertion that is a w:del (the text was deleted either way) and a w:ins / w:moveTo / w:moveFrom that
 * sits inside such a carried-off foreign w:del (the deletion already took it). A change that carries no text at all
 * — a formatting change — goes with the content it formats. Every other foreign change is content someone added
 * where the bot's insertion stood, so it BLOCKS the unit (P2): the bot never deletes a person's text. Accepting a
 * deletion removes its content outright, so there every foreign change it carries off blocks.
 */
function carriedOff(unit, mode, caller) {
  const superseded = [];
  let blocked = null;
  for (const member of unit.members) {
    if (!removesNode(member, mode)) continue;
    const rejectingInsertion = mode === "reject" && member.kind === "insert";
    for (const change of carriedChanges(member.node)) {
      if (change.author === caller) continue; // the bot's own carried-off change: never listed, in either column
      if (rejectingInsertion) {
        const name = change.node.localName;
        const textBearing = name === "ins" || name === "moveTo" || name === "moveFrom";
        if (!textBearing || name === "del" || insideForeignDel(change.node, member.node, caller)) {
          superseded.push(change);
          continue;
        }
      }
      if (!blocked) blocked = change;
    }
  }
  return { superseded, blocked };
}

/** Apply one unit. Accept: an insertion unwraps, a deletion goes. Reject: an insertion goes, a deletion comes back. */
function applyUnit(d, unit, mode) {
  for (const rec of unit.members) {
    if (rec.kind === "insert") { if (mode === "accept") unwrap(rec.node); else rec.node.parentNode.removeChild(rec.node); }
    else if (mode === "accept") rec.node.parentNode.removeChild(rec.node);
    else { restoreDelText(rec.node); unwrap(rec.node); }
  }
  d.pkg.markDirty(unit.part);
}

// ---- the call ------------------------------------------------------------------------------------------

/** A change id as list_changes returns it (a bare id), or {type, id} when the caller is being explicit. */
const tokenOf = (x) => (x && typeof x === "object"
  ? { id: String(x.id ?? ""), type: x.type === undefined ? undefined : String(x.type) }
  : { id: String(x) });

/** The units a call selects, in the order they resolve; throws change_not_found for an id the document does not carry. */
function select(units, { ids, author, all }) {
  if (ids) {
    const picked = [];
    for (const raw of ids) {
      const token = tokenOf(raw);
      const matches = units.filter((u) => u.members.some((m) => m.id === token.id && (token.type === undefined || m.kind === token.type)));
      if (!matches.length) throw new WsError("change_not_found", fill(NEW_STRINGS_FOR_REVIEW.notFound, { id: token.id }));
      for (const unit of matches) if (!picked.some((p) => p.unit === unit)) picked.push({ unit, id: token.id });
    }
    return picked;
  }
  const pool = all ? units : units.filter((u) => u.author === author);
  return pool.map((unit) => ({ unit, id: unit.members[0].id }));
}

/**
 * Accept or reject tracked changes. `mode` is "accept" or "reject"; exactly one of `ids` (an array of ids or
 * {type, id} objects), `author` (an exact w:author filter) or `all` selects what is resolved, and `caller` is the
 * author string the caller signs as (authorFor(__actor), exactly what propose_edits writes).
 *
 * Returns { applied: [ids], skipped: [{id, reason}] }: `applied` names every id resolved (both ids of a replace
 * pair), in resolution order; `skipped` names the changes left alone, with reason "not_your_change" or
 * "unsupported_change", plus every foreign change a rejected insertion carried off (reason "superseded"). A named
 * id that is not the caller's, or is an unsupported kind, throws and leaves the document untouched. A call that
 * would resolve more than MAX_UNITS of its own units is refused whole (`too_many_changes`) before anything is
 * planned against the tree: the cap counts what this call SELECTED, so a long redline by other authors never stops
 * a bot from resolving its own few changes.
 */
export function resolveChanges(d, { mode, ids = null, author = null, all = false, caller }) {
  if (mode !== "accept" && mode !== "reject") throw new Error(`resolveChanges: unknown mode ${mode}`);
  const units = unitsOf(collect(d));
  const named = ids !== null && ids !== undefined;
  // The own-change filter, applied once: the cap counts what survives it, and the plan reads the same answer (a
  // unit is only the caller's if EVERY member is).
  const selected = select(units, { ids: named ? ids : null, author, all })
    .map((pick) => ({ ...pick, foreign: foreignMember(pick.unit, caller) }));
  // The cap counts the units this call would resolve — after the selection and the own-change filter — before
  // anything is planned against the tree: another author's 5000 changes are skipped one by one, not planned.
  if (selected.filter((pick) => !pick.foreign).length > MAX_UNITS) {
    throw new WsError("too_many_changes", NEW_STRINGS_FOR_REVIEW.tooMany);
  }
  const plans = [];
  for (const { unit, id, foreign } of selected) {
    if (foreign) {
      if (named) throw new WsError("not_your_change", fill(NEW_STRINGS_FOR_REVIEW.notYours, { id, author: displayAuthor(foreign.author) }));
      plans.push({ kind: "skip", unit, reason: REASONS.notYours });
      continue;
    }
    if (unit.kind === "unsupported") {
      if (named) throw new WsError("unsupported_change", fill(NEW_STRINGS_FOR_REVIEW.unsupported, { id }));
      plans.push({ kind: "skip", unit, reason: REASONS.unsupported });
      continue;
    }
    const { superseded, blocked } = carriedOff(unit, mode, caller);
    if (blocked) {
      // resolving this unit would delete a person's change with it: never on the bot's word
      if (named) throw new WsError("not_your_change", fill(NEW_STRINGS_FOR_REVIEW.notYours, { id: blocked.id, author: displayAuthor(blocked.author) }));
      plans.push({ kind: "skip", unit, reason: REASONS.notYours });
      continue;
    }
    plans.push({ kind: "work", unit, superseded });
  }
  const applied = [];
  const resolved = new Set();
  const add = (id) => { if (!applied.includes(id)) applied.push(id); };
  for (const plan of plans) {
    if (plan.kind !== "work") continue;
    const { unit } = plan;
    if (!unit.members.every((m) => attached(m.node, d, m.part))) continue; // already carried off by an enclosing change
    applyUnit(d, unit, mode);
    resolved.add(unit);
    for (const id of unit.ids) add(id);
  }
  const skipped = [];
  for (const plan of plans) {
    if (plan.kind === "skip") {
      if (!plan.unit.members.some((m) => attached(m.node, d, m.part))) continue; // gone with the change that carried it
      for (const id of plan.unit.ids) skipped.push({ id, reason: plan.reason });
    } else if (resolved.has(plan.unit)) {
      for (const change of plan.superseded) skipped.push({ id: change.id, reason: REASONS.superseded });
    }
  }
  if (applied.length) checkTrackedXml(d);
  return { applied, skipped };
}