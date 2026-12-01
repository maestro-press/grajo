/**
 * Comment threading ids, as desktop Word requires them (spec §5.8 neighbour, the second half of the fix).
 *
 * A normal re-zip of an ONLYOFFICE-saved document is still refused by Word ("unreadable content") when the comment
 * threading parts are broken, which is exactly what ONLYOFFICE 9.4 writes:
 *   - every `w15:paraId` in word/commentsExtended.xml and every `w16cid:paraId` in word/commentsIds.xml is
 *     `00000001`, while word/comments.xml keeps the real `w14:paraId`s (of each comment's LAST paragraph);
 *   - a reply's `w15:paraIdParent` is `00000001` too, so it points at itself.
 * `repairCommentIds` maps every commentEx row back onto a comment and re-derives a reply's parent from the document
 * anchors. It never guesses: rows are mapped only when comments, commentEx rows and commentsIds rows count exactly
 * one to one; a parent is set only when exactly ONE earlier top-level comment is anchored at the same point, and
 * otherwise the `paraIdParent` attribute is dropped (the reply becomes a top-level comment — safe for Word).
 *
 * The whole repair works on copies of the three comment parts and is committed only when the result verifies
 * (`checkCommentIds`), so a package this module cannot fix comes back exactly as it went in, with one log line.
 * Word's `w16cex:durableId` (word/commentsExtensible.xml) and the `w16cid:durableId` values are never touched.
 *
 * This module never opens bytes itself: it works only on a package `OoxmlPackage.open` accepted, i.e. a zip the
 * shared guard in ooxml/zip.js (`unzipGuarded`) already held to `ZIP_LIMITS` (entry count, total, per-entry and
 * per-XML-part size, compression ratio above its floor, part names) — from a Crow write or from the repack rail.
 */
import { randomBytes } from "node:crypto";
import { NS, attr, kids, el, parseXml, serializeXml } from "./xml.js";
import { mainPart, partsOfType, REL } from "./opc.js";
import { OoxmlPackage } from "./zip.js";

const W = NS.w, W14 = NS.w14, W15 = NS.w15, W16CID = NS.w16cid;
const WORD_MAIN_RE = /^word\/document[^/]*\.xml$/i;
const PARA_ID_RE = /\bw14:(?:paraId|textId)="([0-9A-Fa-f]{1,8})"/g;

const log = (msg) => console.warn(`[workspace] comments: ${msg}`);
const key = (v) => String(v || "").toUpperCase();
const lastParaOf = (comment) => kids(comment, W, "p").at(-1) || null;
const partOf = (pkg, main, type) => { try { return partsOfType(pkg, main, type)[0] || null; } catch { return null; } };
const typeParts = (pkg, main, type) => { try { return partsOfType(pkg, main, type); } catch { return []; } };
const wordMain = (pkg) => { try { const m = mainPart(pkg); return WORD_MAIN_RE.test(m) ? m : null; } catch { return null; } };

/** 8 hex digits below 0x80000000, as Word requires for paraId/textId/durableId. */
const hexId = (taken) => { for (;;) { const v = (randomBytes(4).readUInt32BE(0) & 0x7fffffff) || 1; const s = v.toString(16).toUpperCase().padStart(8, "0"); if (!taken.has(s)) { taken.add(s); return s; } } };

/** The current text of a part: the pending edit when one is loaded, the raw bytes otherwise. */
const textOf = (pkg, part) => Buffer.from(pkg.bytes(part)).toString("utf8");

/** The parts a comment thread lives in: the main part plus every header and footer. */
const anchorParts = (pkg, main) => [main, ...typeParts(pkg, main, REL.header), ...typeParts(pkg, main, REL.footer)];

/** comment id → the FIRST `w:commentRangeStart w:id=<id>` element, across the main part and every header/footer. */
function anchorIndex(pkg, parts) {
  const out = new Map();
  for (const part of parts) {
    let doc; try { doc = pkg.xml(part); } catch { continue; }
    const walk = (node) => {
      for (const c of Array.from(node.childNodes || [])) {
        if (c.nodeType !== 1) continue;
        if (c.namespaceURI === W && c.localName === "commentRangeStart") {
          const id = attr(c, W, "id");
          if (id && !out.has(id)) out.set(id, c);
        }
        walk(c);
      }
    };
    walk(doc.documentElement);
  }
  return out;
}

/**
 * The comment ids anchored at the SAME point as `start`: the run of `w:commentRangeStart` elements immediately before
 * it in the same parent element. The run ends at the first other node (formatting whitespace aside), so a comment
 * anchored elsewhere — even in the previous paragraph — is never a candidate.
 */
function adjacentStartIds(start) {
  const out = [];
  for (let n = start.previousSibling; n; n = n.previousSibling) {
    if (n.nodeType === 3 && !String(n.textContent || "").trim()) continue;
    if (n.nodeType !== 1) break;
    if (n.namespaceURI === W && n.localName === "commentRangeStart") { const id = attr(n, W, "id"); if (id) out.push(id); continue; }
    break;
  }
  return out;
}

/**
 * The three comment parts as one state: the rows in order (comments, commentEx rows, commentsIds rows) and each
 * comment's last-paragraph paraId. `override` serves the copies the repair mutates instead of the package's own docs.
 */
function stateOf(pkg, main, override) {
  const docOf = (part) => (override && override.has(part) ? override.get(part) : pkg.xml(part));
  const commentsPart = partOf(pkg, main, REL.comments);
  const exPart = partOf(pkg, main, REL.commentsExtended);
  const idsPart = partOf(pkg, main, REL.commentsIds);
  const comments = commentsPart ? kids(docOf(commentsPart).documentElement, W, "comment") : [];
  const exs = exPart ? kids(docOf(exPart).documentElement, W15, "commentEx") : [];
  const idRows = idsPart ? kids(docOf(idsPart).documentElement, W16CID, "commentId") : [];
  return { commentsPart, exPart, idsPart, comments, exs, idRows, paraIds: comments.map((c) => attr(lastParaOf(c), W14, "paraId")) };
}

/** The invariants the two threading parts must hold — every one of them is what Word's own reader assumes. */
function checkState(st) {
  const problems = [];
  if (!st.commentsPart || (!st.exPart && !st.idsPart)) return { ok: true, problems };
  const ids = st.comments.map((c) => attr(c, W, "id"));
  st.paraIds.forEach((p, i) => { if (!p) problems.push(`comment ${ids[i] || i + 1} has no w14:paraId on its last paragraph`); });
  const seen = new Set();
  for (const p of st.paraIds) {
    if (!p) continue;
    if (seen.has(key(p))) problems.push(`two comments share the paraId ${key(p)}`);
    seen.add(key(p));
  }
  const commentPids = st.paraIds.filter(Boolean).map(key);
  const exPids = st.exs.map((e) => key(attr(e, W15, "paraId")));
  const exByPid = new Map(st.exs.map((e) => [key(attr(e, W15, "paraId")), e]));
  if (st.exPart) {
    if (st.exs.length !== st.comments.length) problems.push(`${st.comments.length} comments but ${st.exs.length} commentEx rows`);
    if (new Set(exPids).size !== exPids.length) problems.push("the commentEx paraIds are not unique");
    for (const p of exPids) if (!commentPids.includes(p)) problems.push(`commentEx paraId ${p || "(empty)"} is no comment's last paragraph`);
    st.exs.forEach((e) => {
      const own = key(attr(e, W15, "paraId")); const parent = key(attr(e, W15, "paraIdParent"));
      if (!parent) return;
      if (parent === own) problems.push(`commentEx ${own} is its own parent`);
      else if (!exByPid.has(parent)) problems.push(`commentEx ${own} names a parent (${parent}) that is no comment's paraId`);
      else if (attr(exByPid.get(parent), W15, "paraIdParent")) problems.push(`commentEx ${own} names a reply (${parent}) as its parent`);
    });
  }
  if (st.idsPart) {
    const idsPids = st.idRows.map((r) => key(attr(r, W16CID, "paraId")));
    const want = st.exPart ? exPids : commentPids;
    if (idsPids.length !== want.length) problems.push(`${st.idRows.length} commentsIds rows for ${want.length} comments`);
    else if (new Set(idsPids).size !== idsPids.length) problems.push("the commentsIds paraIds are not unique");
    else if (!idsPids.every((p) => want.includes(p)) || !want.every((p) => idsPids.includes(p))) problems.push("the commentsIds paraIds do not match the commentEx paraIds");
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Does this package's comment threading verify? A package with no comments part, or with no threading parts at all
 * (a plain docx whose comments carry no paraIds — perfectly valid), verifies: there is nothing to keep in step.
 */
export function checkCommentIds(pkg) {
  const main = wordMain(pkg);
  if (!main) return { ok: true, problems: [] };
  try { return checkState(stateOf(pkg, main)); } catch { return { ok: true, problems: [] }; }
}

/** Byte-level `checkCommentIds` for `needsRepack`: false when the bytes are not a package we can read. */
export function commentIdsNeedRepair(bytes) {
  let pkg;
  try { pkg = OoxmlPackage.open(bytes); } catch { return false; }
  return !checkCommentIds(pkg).ok;
}

/** Every paragraph id the package already uses (comment parts, body, headers/footers, notes): never reused. */
function takenIds(pkg, main) {
  const taken = new Set();
  const parts = new Set([main, ...anchorParts(pkg, main), "word/footnotes.xml", "word/endnotes.xml",
    ...typeParts(pkg, main, REL.comments), ...typeParts(pkg, main, REL.commentsExtended),
    ...typeParts(pkg, main, REL.commentsIds), ...typeParts(pkg, main, REL.commentsExtensible)]);
  for (const part of parts) {
    if (!pkg.has(part)) continue;
    for (const m of textOf(pkg, part).matchAll(PARA_ID_RE)) taken.add(m[1].toUpperCase());
  }
  return taken;
}

/**
 * Repair the comment threading ids in place (the caller saves once). Mutates `pkg` only when the result verifies.
 * Returns { changed: [part, …], ok } — `ok: false` means the parts were left exactly as they were, and one log line
 * says why.
 */
export function repairCommentIds(pkg) {
  const untouched = { changed: [], ok: true };
  const main = wordMain(pkg);
  if (!main) return untouched;
  let st;
  try { st = stateOf(pkg, main); } catch { return untouched; }
  if (!st.commentsPart || (!st.exPart && !st.idsPart)) return untouched;
  if (checkState(st).ok) return untouched;
  const n = st.comments.length;
  if ((st.exPart && st.exs.length !== n) || (st.idsPart && st.idRows.length !== n)) {
    log(`${n} comments but ${st.exPart ? `${st.exs.length} commentEx rows` : `${st.idRows.length} commentsIds rows`}: the comment parts were left as the editor wrote them`);
    return { changed: [], ok: false };
  }
  try {
    // Work on copies of the three comment parts: nothing is written unless the planned result verifies.
    const override = new Map();
    for (const part of [st.commentsPart, st.exPart, st.idsPart]) if (part) override.set(part, parseXml(textOf(pkg, part), part));
    const cl = stateOf(pkg, main, override);

    // 1. Every comment's paraId, in comments.xml order. A comment without one gets a fresh, package-unique id.
    const taken = takenIds(pkg, main);
    const assigned = cl.paraIds.map((p) => p || hexId(taken));
    if (new Set(assigned.map(key)).size !== assigned.length) {
      log("two comments would share a paraId: the comment parts were left as they are");
      return { changed: [], ok: false };
    }
    cl.comments.forEach((c, i) => {
      let p = lastParaOf(c);
      if (!p) { p = el(override.get(cl.commentsPart), W, "w:p"); c.appendChild(p); }
      if (!attr(p, W14, "paraId")) p.setAttributeNS(W14, "w14:paraId", assigned[i]);
    });
    // the check below must see the ids as they are NOW, not as they were read
    cl.paraIds = cl.comments.map((c) => attr(lastParaOf(c), W14, "paraId"));

    // 2. The commentEx rows and the commentsIds rows correspond, in order, to the comments.
    cl.exs.forEach((e, i) => e.setAttributeNS(W15, "w15:paraId", assigned[i]));
    cl.idRows.forEach((r, i) => r.setAttributeNS(W16CID, "w16cid:paraId", assigned[i]));

    // 3. A reply's parent comes from the anchors — never from row order.
    const anchors = anchorIndex(pkg, anchorParts(pkg, main));
    const indexOfId = new Map();
    cl.comments.forEach((c, i) => { const id = attr(c, W, "id"); if (id && !indexOfId.has(id)) indexOfId.set(id, i); });
    const hadParent = cl.exs.map((e) => attr(e, W15, "paraIdParent") !== "");
    cl.exs.forEach((e, i) => {
      if (!hadParent[i]) return;
      const anchor = anchors.get(attr(cl.comments[i], W, "id"));
      const candidates = anchor ? adjacentStartIds(anchor).map((id) => indexOfId.get(id)).filter((j) => j !== undefined) : [];
      // an EARLIER comment that is not itself a reply, at the same anchor point — exactly one, or none at all
      const roots = [...new Set(candidates)].filter((j) => j !== i && j < i && !hadParent[j]);
      const parent = roots.length === 1 ? assigned[roots[0]] : null;
      if (parent && key(parent) !== key(assigned[i])) e.setAttributeNS(W15, "w15:paraIdParent", parent);
      else e.removeAttributeNS(W15, "paraIdParent");
    });

    const after = checkState(cl);
    if (!after.ok) {
      log(`the repaired comment ids did not verify (${after.problems[0]}); the comment parts were left as they are`);
      return { changed: [], ok: false };
    }

    const changed = [];
    for (const part of [cl.commentsPart, cl.exPart, cl.idsPart]) {
      if (!part) continue;
      const doc = override.get(part);
      if (serializeXml(doc) === serializeXml(pkg.xml(part))) continue; // untouched parts keep their bytes
      pkg.setXml(part, doc); changed.push(part);
    }
    return { changed, ok: true };
  } catch (err) {
    log(`could not repair them (${err?.code || err?.message || "error"}): the comment parts were left as they are`);
    return { changed: [], ok: false };
  }
}