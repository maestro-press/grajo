/**
 * ws_docs_propose_edits: tracked changes written into the .docx by Crow, for a person to accept or reject.
 * Every fixture is rich.docx's package with only the <w:body> content replaced (the style of
 * workspace-docs-changes.test.js), so the root element, its namespaces and the sectPr are the real ones.
 * All text is synthetic; the only authors are "Reviewer A" (a person's existing change) and "Crow Bot".
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { DOMParser } from "@xmldom/xmldom";
import { startFakeNextcloud } from "./helpers/workspace-fake-nextcloud.js";
import { connectWorkspace } from "./helpers/workspace-client.js";
import { partText, assertOnlyPartsChanged, bodyBlocks } from "./helpers/ooxml-assert.js";
import { openDocx } from "../bundles/workspace/server/ooxml/docx-model.js";
import { checkTrackedXml, isXmlText, NEW_STRINGS_FOR_REVIEW } from "../bundles/workspace/server/ooxml/docx-propose.js";

const FIX = join(import.meta.dirname, "fixtures", "workspace");
const RICH = join(FIX, "rich.docx");
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const A = "Reviewer A"; // the author of the changes a fixture already carries
const DATE = "2026-01-02T03:04:05Z"; // and their date
const OVERLAP = "That text is already part of a tracked change. Accept or reject it first.";
const NOT_PLAIN = "that paragraph holds a link, field, image, tracked change or note reference; edit it with ws_docs_find_replace instead";
const INTERNAL = "The edited document failed its own check. Nothing was changed.";
const ACTOR_ENV = ["CROW_ACTOR_KIND", "CROW_ACTOR_BOT_ID", "CROW_ACTOR_BOT_NAME", "CROW_OWNER_NAME"];
const BOT = (name) => ({ kind: "bot", id: name.toLowerCase().replace(/\s+/g, "-"), name });

let fake, call, close, client, clock;

const bytesOf = (p) => fake.node(p).bytes;
const puts = () => fake.calls.filter((c) => c.method === "PUT").length;
const versionsOf = (p) => fake.versionsOf(p).length;
const add = (path, bytes) => fake.addFile(path, bytes, { owner: "admin" });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
/** A gateway-run bot call: the actor rides on the request's _meta, never on the arguments. */
const callAs = async (name, args, actor) => JSON.parse((await client.callTool({ name, arguments: args, _meta: { "crow/actor": actor } })).content[0].text);

/** rich.docx with only the <w:body> content replaced by `paras` (the sectPr after it is kept). */
function withBody(paras) {
  const files = unzipSync(new Uint8Array(readFileSync(RICH)));
  const xml = strFromU8(files["word/document.xml"]);
  const open = xml.indexOf("<w:body>") + "<w:body>".length;
  const sect = xml.indexOf("<w:sectPr");
  files["word/document.xml"] = strToU8(xml.slice(0, open) + paras + xml.slice(sect));
  return Buffer.from(zipSync(files));
}

/** rich.docx with `paras` as the body plus one new header part holding `header`; returns its part name too. */
function withHeader(paras, header) {
  const files = unzipSync(new Uint8Array(readFileSync(RICH)));
  const xml = strFromU8(files["word/document.xml"]);
  const open = xml.indexOf("<w:body>") + "<w:body>".length;
  const sect = xml.indexOf("<w:sectPr");
  files["word/document.xml"] = strToU8(xml.slice(0, open) + paras + xml.slice(sect));
  const appendChild = (doc, inner) => (doc.includes("</Relationships>") ? doc.replace("</Relationships>", `${inner}</Relationships>`)
    : doc.replace(/<Relationships([^>]*)\/>/, `<Relationships$1>${inner}</Relationships>`));
  let rels = strFromU8(files["word/_rels/document.xml.rels"]);
  let ct = strFromU8(files["[Content_Types].xml"]);
  let n = Math.max(0, ...Array.from(rels.matchAll(/Id="rId(\d+)"/g), (m) => Number(m[1])));
  n += 1;
  const name = `word/header${n}.xml`;
  files[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:hdr xmlns:w="${W}">${header}</w:hdr>`);
  rels = appendChild(rels, `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header${n}.xml"/>`);
  ct = ct.replace("</Types>", `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"></Types>`);
  files["word/_rels/document.xml.rels"] = strToU8(rels);
  files["[Content_Types].xml"] = strToU8(ct);
  return { bytes: Buffer.from(zipSync(files)), part: name };
}

const run = (text, rpr = "") => `<w:r>${rpr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const BOLD = "<w:rPr><w:b/></w:rPr>";
const UNDERLINE = '<w:rPr><w:u w:val="single"/></w:rPr>';
const para = (inner) => `<w:p>${inner}</w:p>`;
const ins = (id, text, { author = A, date = DATE } = {}) => `<w:ins w:id="${id}" w:author="${author}" w:date="${date}"><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:ins>`;
const del = (id, text, { author = A, date = DATE } = {}) => `<w:del w:id="${id}" w:author="${author}" w:date="${date}"><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`;

/** The main part of a written file, parsed. */
const dom = (path) => new DOMParser().parseFromString(partText(bytesOf(path), "word/document.xml"), "application/xml");
const all = (node, name) => Array.from(node.getElementsByTagNameNS(W, name));
const childEls = (node, name) => Array.from(node.childNodes).filter((n) => n.nodeType === 1 && n.namespaceURI === W && n.localName === name);
const texts = (node, name) => all(node, name).map((t) => t.textContent).join("");
const idsOf = (doc) => all(doc, "*").map((e) => e.getAttributeNS(W, "id")).filter((v) => v !== null && v !== "");

before(async () => {
  for (const k of ACTOR_ENV) delete process.env[k]; // no actor in the env: the default author is "Crow"
  fake = await startFakeNextcloud();
  fake.addFolder("S", { owner: "admin" });
  ({ call, close, client, clock } = await connectWorkspace(fake, { actor: null }));
});
after(async () => { await close(); fake.close(); });

test("replace: one w:del holding delText, and immediately after it a w:ins holding the new run with a clone of the deleted run's rPr", async () => {
  add("S/pr1.docx", withBody(para(run("We cook the ", BOLD) + run("old dish", UNDERLINE) + run(" today."))));
  const r = await call("ws_docs_propose_edits", { path: "S/pr1.docx", edits: [{ find: "old dish", replace: "new meal" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.data.changed, 1);
  assert.equal(r.data.author, "Crow");
  assert.equal(r.data.results[0].applied, true);
  const p = all(dom("S/pr1.docx"), "p")[0];
  const dels = childEls(p, "del"), inss = childEls(p, "ins");
  assert.equal(dels.length, 1); assert.equal(inss.length, 1);
  assert.equal(dels[0].nextSibling, inss[0], "the w:ins is the w:del's next sibling");
  assert.equal(texts(dels[0], "delText"), "old dish");
  assert.equal(all(dels[0], "t").length, 0, "no w:t is left inside the deletion");
  assert.equal(texts(inss[0], "t"), "new meal");
  assert.equal(all(dels[0], "delText")[0].getAttributeNS(XML_NS, "space"), "preserve");
  const insRPr = childEls(childEls(inss[0], "r")[0], "rPr")[0];
  assert.equal(all(insRPr, "u").length, 1, "the replacement inherits the deleted run's formatting");
});

test("delete wraps the matched runs in one w:del and writes no w:ins", async () => {
  add("S/dl1.docx", withBody(para(run("Delete this word now."))));
  const r = await call("ws_docs_propose_edits", { path: "S/dl1.docx", edits: [{ find: "this word", kind: "delete" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const p = all(dom("S/dl1.docx"), "p")[0];
  assert.equal(childEls(p, "del").length, 1);
  assert.equal(childEls(p, "ins").length, 0, "a plain delete inserts nothing");
  assert.equal(texts(p, "delText"), "this word");
  assert.equal((await call("ws_docs_read", { path: "S/dl1.docx" })).data.markdown, "Delete ~~this word~~ now.\n");
});

test("insert_after keeps the match and adds only a w:ins right after the last matched run", async () => {
  add("S/ia1.docx", withBody(para(run("Add after this."))));
  const r = await call("ws_docs_propose_edits", { path: "S/ia1.docx", edits: [{ find: "after", replace: " that", kind: "insert_after" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const p = all(dom("S/ia1.docx"), "p")[0];
  assert.equal(childEls(p, "del").length, 0, "insert_after never deletes");
  const inss = childEls(p, "ins");
  assert.equal(inss.length, 1);
  assert.equal(texts(inss[0], "t"), " that");
  assert.equal(inss[0].previousSibling.localName, "r", "the insertion sits right after the matched run");
  assert.equal((await call("ws_docs_read", { path: "S/ia1.docx" })).data.markdown, "Add after that this.\n");
  const empty = await call("ws_docs_propose_edits", { path: "S/ia1.docx", edits: [{ find: "Add", kind: "insert_after" }] });
  assert.equal(empty.success, false);
  assert.equal(empty.code, "bad_args");
  assert.equal(empty.data.index, 0);
});

test("match_case: true (the default) misses a differently cased spelling, false finds it and keeps the document's casing in the deletion", async () => {
  add("S/mc1.docx", withBody(para(run("Cook the Old Dish today."))));
  const strict = await call("ws_docs_propose_edits", { path: "S/mc1.docx", edits: [{ find: "old dish", replace: "new meal" }] });
  assert.equal(strict.code, "not_found");
  assert.equal(strict.error, '"old dish" was not found (the search ignores text that is already deleted).');
  const folded = await call("ws_docs_propose_edits", { path: "S/mc1.docx", edits: [{ find: "old dish", replace: "new meal", match_case: false }] });
  assert.equal(folded.success, true, JSON.stringify(folded));
  assert.equal(texts(all(dom("S/mc1.docx"), "p")[0], "delText"), "Old Dish");
  assert.equal((await call("ws_docs_read", { path: "S/mc1.docx" })).data.markdown, "Cook the ~~Old Dish~~new meal today.\n");
});

test("occurrence picks the k-th match in document order; a short occurrence is refused with the count", async () => {
  const body = para(run("One dish here.")) + para(run("Two dish here.")) + para(run("Three dish here."));
  add("S/occ1.docx", withBody(body));
  const r = await call("ws_docs_propose_edits", { path: "S/occ1.docx", edits: [{ find: "dish", replace: "plate", occurrence: 2 }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const paras = all(dom("S/occ1.docx"), "p");
  assert.equal(childEls(paras[0], "del").length, 0);
  assert.equal(childEls(paras[1], "del").length, 1);
  assert.equal(childEls(paras[2], "del").length, 0);
  assert.equal(texts(paras[1], "delText"), "dish");
  add("S/occ2.docx", withBody(body));
  const short = await call("ws_docs_propose_edits", { path: "S/occ2.docx", edits: [{ find: "dish", replace: "plate", occurrence: 9 }] });
  assert.equal(short.code, "occurrence_not_found");
  assert.equal(short.error, 'Only 3 match(es) of "dish"; occurrence 9 does not exist.');
  assert.equal(short.data.index, 0);
});

test("a find spanning two runs with different formatting deletes both runs and takes the first run's rPr for the replacement", async () => {
  add("S/span1.docx", withBody(para(run("Order a large ", BOLD) + run("pizza now", UNDERLINE))));
  const r = await call("ws_docs_propose_edits", { path: "S/span1.docx", edits: [{ find: "large pizza", replace: "huge pie" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const p = all(dom("S/span1.docx"), "p")[0];
  const d = childEls(p, "del")[0], i = childEls(p, "ins")[0];
  assert.deepEqual(all(d, "delText").map((t) => t.textContent), ["large ", "pizza"]);
  assert.equal(all(d, "u").length, 1, "the second run keeps its own formatting inside the deletion");
  assert.equal(all(i, "b").length, 1);
  assert.equal(all(i, "u").length, 0, "the replacement takes the FIRST deleted run's rPr");
  assert.equal((await call("ws_docs_read", { path: "S/span1.docx" })).data.markdown, "**Order a **~~large pizza~~**huge pie** now\n");
});

test("a match inside a table cell is edited in place and the other cells are untouched", async () => {
  const table = `<w:tbl><w:tr><w:tc><w:p>${run("Cell one.")}</w:p></w:tc><w:tc><w:p>${run("Cell two.")}</w:p></w:tc></w:tr></w:tbl>`;
  add("S/cell1.docx", withBody(para(run("Before.")) + table + para(run("After."))));
  const before = await bodyBlocks(bytesOf("S/cell1.docx"));
  const r = await call("ws_docs_propose_edits", { path: "S/cell1.docx", edits: [{ find: "Cell two", replace: "Cell 2" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const doc = dom("S/cell1.docx");
  const cells = all(doc, "tc");
  assert.equal(childEls(all(cells[0], "p")[0], "del").length, 0);
  assert.equal(texts(all(cells[1], "p")[0], "delText"), "Cell two");
  assert.equal(texts(all(cells[1], "p")[0], "t"), "Cell 2.");
  const after = await bodyBlocks(bytesOf("S/cell1.docx"));
  assert.equal(after[0], before[0], "the paragraph before the table is byte-identical");
  assert.equal(after[2], before[2], "the paragraph after the table is byte-identical");
});

test("a change in a header part is edited too, and the new ids clear the ids that part already uses", async () => {
  const { bytes, part } = withHeader(para(run("Body text.")), para(`${ins(30, "Draft ")}${run("Header text.")}`));
  add("S/hdr1.docx", bytes);
  const r = await call("ws_docs_propose_edits", { path: "S/hdr1.docx", edits: [{ find: "Header text", replace: "Header words" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const header = new DOMParser().parseFromString(partText(bytesOf("S/hdr1.docx"), part), "application/xml");
  assert.equal(all(header, "delText").map((t) => t.textContent).join(""), "Header text");
  const p = all(header, "p")[0];
  assert.deepEqual(childEls(p, "ins").map((i) => texts(i, "t")), ["Draft ", "Header words"]);
  const newIds = [childEls(p, "del")[0].getAttributeNS(W, "id"), childEls(p, "ins")[1].getAttributeNS(W, "id")];
  assert.deepEqual(newIds, ["31", "32"], "the header's own w:ins 30 is counted");
  assert.equal((await call("ws_docs_read", { path: "S/hdr1.docx" })).data.markdown, "Body text.\n");
});

test("a match inside an existing insertion, and a match across an existing deletion, are refused as overlaps_tracked_change", async () => {
  add("S/ov1.docx", withBody(para(run("Keep ") + ins(5, "added words") + run(" tail"))));
  const before = Buffer.from(bytesOf("S/ov1.docx"));
  const inside = await call("ws_docs_propose_edits", { path: "S/ov1.docx", edits: [{ find: "added", replace: "x" }] });
  assert.equal(inside.code, "overlaps_tracked_change");
  assert.equal(inside.error, OVERLAP);
  assert.deepEqual(inside.data, { index: 0 });
  assert.equal(Buffer.compare(before, bytesOf("S/ov1.docx")), 0);

  add("S/ov2.docx", withBody(para(run("Hello ") + del(9, "gone") + run("world"))));
  const across = await call("ws_docs_propose_edits", { path: "S/ov2.docx", edits: [{ find: "Hello world", replace: "Hi" }] });
  assert.equal(across.code, "overlaps_tracked_change");
  assert.equal(across.error, OVERLAP);

  // deleted text is not part of the searchable text at all
  const gone = await call("ws_docs_propose_edits", { path: "S/ov2.docx", edits: [{ find: "gone", replace: "x" }] });
  assert.equal(gone.code, "not_found");
});

test("edits apply in order, so a later edit that hits an earlier edit's own change is an overlap", async () => {
  add("S/order1.docx", withBody(para(run("We cook the old dish today."))));
  const before = Buffer.from(bytesOf("S/order1.docx"));
  const r = await call("ws_docs_propose_edits", { path: "S/order1.docx", edits: [
    { find: "old dish", replace: "new meal" },
    { find: "new meal", replace: "supper" },
  ] });
  assert.equal(r.code, "overlaps_tracked_change");
  assert.equal(r.error, OVERLAP);
  assert.deepEqual(r.data, { index: 1 });
  assert.equal(Buffer.compare(before, bytesOf("S/order1.docx")), 0, "nothing was written");
});

test("a paragraph with a link, or with a field, is refused with not_plain_text", async () => {
  const link = para(run("See ") + '<w:hyperlink w:anchor="marca"><w:r><w:t>the recipe</w:t></w:r></w:hyperlink>');
  const field = para(run("Page ") + '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>');
  add("S/np1.docx", withBody(link + field));
  const l = await call("ws_docs_propose_edits", { path: "S/np1.docx", edits: [{ find: "the recipe", replace: "the list" }] });
  assert.equal(l.code, "not_plain_text");
  assert.equal(l.error, NOT_PLAIN);
  assert.deepEqual(l.data, { index: 0 });
  const f = await call("ws_docs_propose_edits", { path: "S/np1.docx", edits: [{ find: "Page", replace: "Sheet" }] });
  assert.equal(f.code, "not_plain_text");
  assert.equal(f.error, NOT_PLAIN);
});

test("all-or-nothing: a batch whose second edit is not found writes nothing, makes no version and leaves the bytes alone", async () => {
  add("S/atomic1.docx", withBody(para(run("One.")) + para(run("Two."))));
  const before = Buffer.from(bytesOf("S/atomic1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/atomic1.docx");
  const r = await call("ws_docs_propose_edits", { path: "S/atomic1.docx", edits: [{ find: "One", replace: "Uno" }, { find: "Nope", replace: "x" }] });
  assert.equal(r.code, "not_found");
  assert.equal(r.error, '"Nope" was not found (the search ignores text that is already deleted).');
  assert.deepEqual(r.data, { index: 1 });
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/atomic1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/atomic1.docx")), 0);
});

test("an author argument is refused before anything is read: no write, no version", async () => {
  add("S/auth1.docx", withBody(para(run("Plain sentence here."))));
  const before = Buffer.from(bytesOf("S/auth1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/auth1.docx");
  for (const author of ["Casey", ""]) {
    const r = await call("ws_docs_propose_edits", { path: "S/auth1.docx", edits: [{ find: "Plain", replace: "Simple" }], author });
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, "bad_args");
  }
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/auth1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/auth1.docx")), 0);
});

test("the author is the acting identity: two actors write two different authors, neither of them the owner", async () => {
  add("S/actor1.docx", withBody(para(run("Shared sentence."))));
  add("S/actor2.docx", withBody(para(run("Shared sentence."))));
  const one = await callAs("ws_docs_propose_edits", { path: "S/actor1.docx", edits: [{ find: "Shared", replace: "Common" }] }, BOT("Crow Bot"));
  const two = await callAs("ws_docs_propose_edits", { path: "S/actor2.docx", edits: [{ find: "Shared", replace: "Common" }] }, BOT("Reviewer A"));
  assert.equal(one.data.author, "Crow Bot (bot)");
  assert.equal(two.data.author, "Reviewer A (bot)");
  assert.equal(all(dom("S/actor1.docx"), "del")[0].getAttributeNS(W, "author"), "Crow Bot (bot)");
  assert.equal(all(dom("S/actor2.docx"), "del")[0].getAttributeNS(W, "author"), "Reviewer A (bot)");
});

test("new ids clear every w:id the document already uses (insertions, deletions, comments, bookmarks) and stay unique", async () => {
  add("S/ids1.docx", withBody(para(`${ins(5, "added ")}${run("keep this ")}${del(9, "gone ")}<w:bookmarkStart w:id="20" w:name="mark20"/><w:commentRangeStart w:id="12"/>${run("target text")}<w:commentRangeEnd w:id="12"/>${run(" end.")}`)));
  const r = await call("ws_docs_propose_edits", { path: "S/ids1.docx", edits: [{ find: "target text", replace: "new text" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const doc = dom("S/ids1.docx");
  const p = all(doc, "p")[0];
  assert.deepEqual(r.data.results[0].change_ids, ["21", "22"], "max existing id is the bookmark's 20");
  assert.equal(childEls(p, "del")[1].getAttributeNS(W, "id"), "21");
  assert.equal(childEls(p, "ins")[1].getAttributeNS(W, "id"), "22");
  const changeIds = [...all(doc, "ins"), ...all(doc, "del")].map((n) => n.getAttributeNS(W, "id"));
  assert.equal(new Set(changeIds).size, changeIds.length, "no change id repeats");
  const everything = idsOf(doc);
  assert.deepEqual(everything.filter((v) => v === "21" || v === "22"), ["21", "22"], "the new ids appear once each and nowhere else");
});

test("date is the server clock as ISO UTC with Z and no milliseconds, the same for the pair", async () => {
  add("S/date1.docx", withBody(para(run("Stamp this text."))));
  const want = iso(clock.now());
  const r = await call("ws_docs_propose_edits", { path: "S/date1.docx", edits: [{ find: "this", replace: "that" }] });
  assert.equal(r.data.date, want);
  assert.match(r.data.date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const p = all(dom("S/date1.docx"), "p")[0];
  assert.equal(childEls(p, "del")[0].getAttributeNS(W, "date"), want);
  assert.equal(childEls(p, "ins")[0].getAttributeNS(W, "date"), want);
});

test("N edits are one PUT and one version labelled 'Crow: propose N tracked edits', and version_id undoes it", async () => {
  add("S/ver1.docx", withBody(para(run("First line here.")) + para(run("Second line here.")) + para(run("Third line here."))));
  const before = Buffer.from(bytesOf("S/ver1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/ver1.docx");
  const r = await call("ws_docs_propose_edits", { path: "S/ver1.docx", edits: [
    { find: "First", replace: "1st" }, { find: "Second", kind: "delete" }, { find: "Third", replace: "3rd" },
  ] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.data.changed, 3);
  assert.equal(r.data.results.length, 3);
  assert.equal(r.data.version_label, "Crow: propose 3 tracked edits");
  assert.match(r.data.version_id, /^v1\./);
  assert.equal(puts() - putsBefore, 1);
  assert.equal(versionsOf("S/ver1.docx") - versions, 1);
  const u = await call("ws_undo_last_change", { path: "S/ver1.docx", version_id: r.data.version_id });
  assert.equal(u.success, true, JSON.stringify(u));
  assert.equal(Buffer.compare(before, bytesOf("S/ver1.docx")), 0, "the undo restores the bytes from before the proposal");
});

test("a replacement with a line break stays one insertion run, split by w:br, and the deletion still holds the old text", async () => {
  add("S/nl1.docx", withBody(para(run("One line."))));
  const r = await call("ws_docs_propose_edits", { path: "S/nl1.docx", edits: [{ find: "One line", replace: "First line\nSecond line" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const p = all(dom("S/nl1.docx"), "p")[0];
  const i = childEls(p, "ins")[0];
  assert.equal(childEls(i, "r").length, 1, "one run holds the whole insertion");
  assert.equal(all(i, "br").length, 1);
  assert.deepEqual(all(i, "t").map((t) => t.textContent), ["First line", "Second line"]);
  assert.equal(texts(childEls(p, "del")[0], "delText"), "One line");
  assert.equal((await call("ws_docs_read", { path: "S/nl1.docx" })).data.markdown, "~~One line~~First line  \nSecond line.\n");
});

test("list_changes reads the proposal back with the same author, date, type and text", async () => {
  add("S/lc1.docx", withBody(para(run("The old dish stays."))));
  const want = iso(clock.now());
  const r = await callAs("ws_docs_propose_edits", { path: "S/lc1.docx", edits: [{ find: "old dish", replace: "new meal" }] }, BOT("Crow Bot"));
  assert.equal(r.success, true, JSON.stringify(r));
  const l = await call("ws_docs_list_changes", { path: "S/lc1.docx" });
  assert.equal(l.data.total, 2);
  const [d0, d1] = l.data.changes;
  assert.deepEqual([d0.type, d0.author, d0.date, d0.text], ["delete", "Crow Bot (bot)", want, "old dish"]);
  assert.deepEqual([d1.type, d1.author, d1.date, d1.text], ["insert", "Crow Bot (bot)", want, "new meal"]);
});

test("the replace pair is two adjacent siblings, w:del id n then w:ins id n+1, same author and date, reported as [n, n+1]", async () => {
  add("S/pair1.docx", withBody(para(run("Some old words here."))));
  const r = await call("ws_docs_propose_edits", { path: "S/pair1.docx", edits: [{ find: "old words", replace: "new words" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const p = all(dom("S/pair1.docx"), "p")[0];
  const d = childEls(p, "del")[0], i = childEls(p, "ins")[0];
  const n = Number(d.getAttributeNS(W, "id"));
  assert.equal(Number(i.getAttributeNS(W, "id")), n + 1);
  assert.deepEqual(r.data.results[0].change_ids, [String(n), String(n + 1)]);
  assert.equal(d.nextSibling, i);
  assert.equal(d.getAttributeNS(W, "author"), i.getAttributeNS(W, "author"));
  assert.equal(d.getAttributeNS(W, "date"), i.getAttributeNS(W, "date"));
  const l = await call("ws_docs_list_changes", { path: "S/pair1.docx" });
  assert.deepEqual(l.data.changes.map((c) => [c.id, c.type]), [[String(n), "delete"], [String(n + 1), "insert"]]);
});

test("ws_docs_read shows the old text as ~~old~~ immediately followed by the new text", async () => {
  add("S/rd1.docx", withBody(para(run("We cook the old dish today."))));
  await call("ws_docs_propose_edits", { path: "S/rd1.docx", edits: [{ find: "old dish", replace: "new meal" }] });
  assert.equal((await call("ws_docs_read", { path: "S/rd1.docx" })).data.markdown, "We cook the ~~old dish~~new meal today.\n");
});

test("a file open in the editor is refused as open_in_editor by the write protocol, and nothing is written", async () => {
  add("S/open1.docx", withBody(para(run("Locked sentence here."))));
  fake.openInEditor("S/open1.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  const before = Buffer.from(bytesOf("S/open1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/open1.docx");
  const r = await call("ws_docs_propose_edits", { path: "S/open1.docx", edits: [{ find: "Locked", replace: "Busy" }] });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "open_in_editor");
  assert.deepEqual(r.data.open_by, ["Casey"]);
  assert.equal(r.data.can_proceed, true);
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/open1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/open1.docx")), 0);
});

test("an internal check failure aborts the call: internal_check_failed and nothing written", async () => {
  const { testHook } = await import("../bundles/workspace/server/ooxml/docx-propose.js");
  add("S/check1.docx", withBody(para(run("Checked sentence here."))));
  const before = Buffer.from(bytesOf("S/check1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/check1.docx");
  testHook.failInternalCheck = true;
  let r;
  try { r = await call("ws_docs_propose_edits", { path: "S/check1.docx", edits: [{ find: "Checked", replace: "Audited" }] }); }
  finally { testHook.failInternalCheck = false; }
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "internal_check_failed");
  assert.equal(r.error, INTERNAL);
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/check1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/check1.docx")), 0);
});

test("the orphan delText check reads only the parts a proposal changed", async () => {
  const stray = `<w:r><w:delText>stray</w:delText></w:r>`;
  // a header another producer wrote badly is not this call's business
  const { bytes } = withHeader(para(run("Body text.")), para(run("Header text.") + stray));
  add("S/check2.docx", bytes);
  const r = await call("ws_docs_propose_edits", { path: "S/check2.docx", edits: [{ find: "Body text", replace: "Body words" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.results[0].change_ids, ["1", "2"], "the header's stray w:delText did not block the body edit");

  // a stray in the part this call writes is still refused
  add("S/check3.docx", withBody(para(run("Body text.") + stray)));
  const before = Buffer.from(bytesOf("S/check3.docx"));
  const putsBefore = puts();
  const bad = await call("ws_docs_propose_edits", { path: "S/check3.docx", edits: [{ find: "Body text", replace: "Body words" }] });
  assert.equal(bad.success, false, JSON.stringify(bad));
  assert.equal(bad.code, "internal_check_failed");
  assert.equal(bad.error, INTERNAL);
  assert.equal(puts() - putsBefore, 0);
  assert.equal(Buffer.compare(before, bytesOf("S/check3.docx")), 0);
});

test("a paragraph the call does not hit stays byte-identical, bookmark and formatting included", async () => {
  const untouched = para(`<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Second paragraph </w:t></w:r><w:bookmarkStart w:id="3" w:name="mark3"/>${run("stays put.")}<w:bookmarkEnd w:id="3"/>`);
  add("S/plain1.docx", withBody(para(run("Touch this one.")) + untouched));
  const before = Buffer.from(bytesOf("S/plain1.docx"));
  const r = await call("ws_docs_propose_edits", { path: "S/plain1.docx", edits: [{ find: "Touch", replace: "Edit" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  assertOnlyPartsChanged(before, bytesOf("S/plain1.docx"), ["word/document.xml"]);
  const after = await bodyBlocks(bytesOf("S/plain1.docx"));
  const was = await bodyBlocks(before);
  assert.equal(after[1], was[1], "the untouched paragraph is byte-equal");
  assert.doesNotMatch(after[1], /<w:ins |<w:del /, "and it carries no marker");
  assert.match(after[0], /<w:del /);
});

test("the tool is registered with the design's caps in the schema", async () => {
  const tool = (await client.listTools()).tools.find((t) => t.name === "ws_docs_propose_edits");
  assert.ok(tool, "ws_docs_propose_edits is registered");
  assert.ok(tool.description.length <= 1024);
  assert.match(tool.description, /tracked/i);
  const props = tool.inputSchema.properties;
  assert.equal(props.edits.type, "array");
  assert.equal(props.edits.minItems, 1);
  assert.equal(props.edits.maxItems, 100);
  assert.equal(props.edits.items.properties.find.maxLength, 2000);
  assert.equal(props.edits.items.properties.replace.maxLength, 20000);
  assert.deepEqual(props.edits.items.properties.kind.enum, ["replace", "delete", "insert_after"]);
  assert.equal(props.edits.items.properties.match_case.default, true);
  assert.equal(props.edits.items.properties.occurrence.minimum, 1);
  assert.deepEqual(Object.keys(props).filter((k) => ["path", "file_id", "edits", "if_open", "wait_s"].includes(k)).sort(), ["edits", "file_id", "if_open", "path", "wait_s"]);
});

// ---- text a .docx cannot store, the id space, rPr cloning and the counting cap --------------

const XML_SENTENCE = NEW_STRINGS_FOR_REVIEW.xmlText;
const TOO_MANY = NEW_STRINGS_FOR_REVIEW.tooManyMatches;
const BAD_TEXT = ["a\u0001b\uFFFEc", "\u0000", "\u000B", "\uFFFF", "\uD800"];

/** rich.docx with `paras` as the body plus one part named `name`, related from the main part. */
function withPart(paras, name, xml, { relType, contentType }) {
  const files = unzipSync(new Uint8Array(readFileSync(RICH)));
  const doc = strFromU8(files["word/document.xml"]);
  const open = doc.indexOf("<w:body>") + "<w:body>".length;
  const sect = doc.indexOf("<w:sectPr");
  files["word/document.xml"] = strToU8(doc.slice(0, open) + paras + doc.slice(sect));
  const appendChild = (s, inner) => (s.includes("</Relationships>") ? s.replace("</Relationships>", `${inner}</Relationships>`)
    : s.replace(/<Relationships([^>]*)\/>/, `<Relationships$1>${inner}</Relationships>`));
  const rels = strFromU8(files["word/_rels/document.xml.rels"]);
  const n = Math.max(0, ...Array.from(rels.matchAll(/Id="rId(\d+)"/g), (m) => Number(m[1]))) + 1;
  files[name] = strToU8(xml);
  files["word/_rels/document.xml.rels"] = strToU8(appendChild(rels, `<Relationship Id="rId${n}" Type="${relType}" Target="${name.split("/").pop()}"/>`));
  const ct = strFromU8(files["[Content_Types].xml"]);
  files["[Content_Types].xml"] = strToU8(ct.replace("</Types>", `<Override PartName="/${name}" ContentType="${contentType}"></Types>`));
  return Buffer.from(zipSync(files));
}

const NOTE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes";
const NOTE_CT = "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml";
const footnotesXml = (ids) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:footnotes xmlns:w="${W}">${ids.map((id) => `<w:footnote w:id="${id}"><w:p><w:r><w:t xml:space="preserve">note ${id}</w:t></w:r></w:p></w:footnote>`).join("")}</w:footnotes>`;

test("text a .docx cannot store is refused as bad_args, as a find too, and nothing is written", async () => {
  for (const s of BAD_TEXT) assert.equal(isXmlText(s), false, JSON.stringify(s));
  assert.equal(isXmlText("plain\ttab\nline\r\nend ñ"), true);
  add("S/ctl1.docx", withBody(para(run("Plain sentence here."))));
  const before = Buffer.from(bytesOf("S/ctl1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/ctl1.docx");
  for (const s of BAD_TEXT) {
    for (const edit of [{ find: "Plain", replace: s }, { find: s, replace: "x" }]) {
      const r = await call("ws_docs_propose_edits", { path: "S/ctl1.docx", edits: [edit] });
      assert.equal(r.success, false, JSON.stringify(r));
      assert.equal(r.code, "bad_args");
      assert.equal(r.error, XML_SENTENCE);
      assert.deepEqual(r.data, { index: 0 });
    }
  }
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/ctl1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/ctl1.docx")), 0);
});

test("checkTrackedXml refuses a text node holding a character XML cannot store", () => {
  for (const s of BAD_TEXT) {
    const d = openDocx(withBody(para(run("Plain sentence here."))));
    all(d.doc, "t")[0].appendChild(d.doc.createTextNode(s));
    assert.throws(() => checkTrackedXml(d), (e) => e.code === "internal_check_failed" && e.message === INTERNAL);
  }
});

test("a replacement's \"\\r\\n\" and bare \"\\r\" are one line break each", async () => {
  add("S/crlf1.docx", withBody(para(run("One line."))));
  const r = await call("ws_docs_propose_edits", { path: "S/crlf1.docx", edits: [{ find: "One line", replace: "First\r\nSecond\rThird" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const i = childEls(all(dom("S/crlf1.docx"), "p")[0], "ins")[0];
  assert.equal(all(i, "br").length, 2, "one w:br per line break, never two for \\r\\n");
  assert.deepEqual(all(i, "t").map((t) => t.textContent), ["First", "Second", "Third"]);
});

test("an existing change with no date, and two existing changes sharing an id, do not block an edit elsewhere", async () => {
  const undated = `<w:ins w:id="4" w:author="${A}"><w:r><w:t xml:space="preserve">added </w:t></w:r></w:ins>`;
  add("S/old1.docx", withBody(para(undated + run("keep this.")) + para(run("Target text here."))));
  const one = await call("ws_docs_propose_edits", { path: "S/old1.docx", edits: [{ find: "Target text", replace: "New text" }] });
  assert.equal(one.success, true, JSON.stringify(one));
  add("S/old2.docx", withBody(para(ins(6, "one ") + ins(6, "two ") + run("keep this.")) + para(run("Target text here."))));
  const two = await call("ws_docs_propose_edits", { path: "S/old2.docx", edits: [{ find: "Target text", replace: "New text" }] });
  assert.equal(two.success, true, JSON.stringify(two));
  assert.equal(texts(all(dom("S/old2.docx"), "p")[1], "t"), "New text here.");
});

test("a cloned rPr drops another author's w:rPrChange (and any w:ins/w:del in it); the deleted run keeps its own", async () => {
  const changed = `<w:rPr><w:b/><w:ins w:id="11" w:author="${A}" w:date="${DATE}"/><w:rPrChange w:id="9" w:author="${A}" w:date="${DATE}"><w:rPr><w:i/></w:rPr></w:rPrChange></w:rPr>`;
  const runWith = (text) => `<w:r>${changed}<w:t xml:space="preserve">${text}</w:t></w:r>`;
  add("S/rpr1.docx", withBody(para(run("We cook the ") + runWith("old dish") + run(" today."))));
  const beforeIds = idsOf(dom("S/rpr1.docx"));
  assert.deepEqual([beforeIds.filter((v) => v === "9").length, beforeIds.filter((v) => v === "11").length], [1, 1]);
  const r = await call("ws_docs_propose_edits", { path: "S/rpr1.docx", edits: [{ find: "old dish", replace: "new meal" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  const p = all(dom("S/rpr1.docx"), "p")[0];
  const insRPr = childEls(childEls(childEls(p, "ins")[0], "r")[0], "rPr")[0];
  assert.equal(all(insRPr, "rPrChange").length, 0, "no other author's rPrChange in the clone");
  assert.equal(childEls(insRPr, "ins").length, 0, "no change marker cloned either");
  assert.equal(all(insRPr, "b").length, 1, "the rest of the formatting stays");
  const afterIds = idsOf(dom("S/rpr1.docx"));
  assert.equal(afterIds.filter((v) => v === "9").length, 1, "w:id=\"9\" appears as often as before the edit");
  assert.equal(afterIds.filter((v) => v === "11").length, 1);
  assert.equal(all(childEls(p, "del")[0], "rPrChange").length, 1, "the deleted original keeps its rPr");

  add("S/rpr2.docx", withBody(para(runWith("anchor"))));
  const ins = await call("ws_docs_propose_edits", { path: "S/rpr2.docx", edits: [{ find: "anchor", replace: "-more", kind: "insert_after" }] });
  assert.equal(ins.success, true, JSON.stringify(ins));
  const added = childEls(childEls(all(dom("S/rpr2.docx"), "p")[0], "ins")[0], "r")[0];
  assert.equal(all(childEls(added, "rPr")[0], "rPrChange").length, 0);
  assert.equal(idsOf(dom("S/rpr2.docx")).filter((v) => v === "9").length, 1);
});

test("ids used by footnotes.xml are counted, so a proposal never collides with a note", async () => {
  add("S/fn1.docx", withPart(para(run("Target text here.")), "word/footnotes.xml", footnotesXml([0, 1, 2, 3, 4, 5, 6, 7]), { relType: NOTE_REL, contentType: NOTE_CT }));
  const r = await call("ws_docs_propose_edits", { path: "S/fn1.docx", edits: [{ find: "Target text", replace: "New text" }] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.results[0].change_ids, ["8", "9"]);
});

test("a next id above 2147483647 is internal_check_failed and nothing is written", async () => {
  const max = "2147483647";
  add("S/idsmax.docx", withBody(para(`<w:bookmarkStart w:id="${max}" w:name="mark"/><w:bookmarkEnd w:id="${max}"/>` + run("Target text here."))));
  const before = Buffer.from(bytesOf("S/idsmax.docx"));
  const putsBefore = puts(), versions = versionsOf("S/idsmax.docx");
  const r = await call("ws_docs_propose_edits", { path: "S/idsmax.docx", edits: [{ find: "Target text", replace: "New text" }] });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "internal_check_failed");
  assert.equal(r.error, INTERNAL);
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/idsmax.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/idsmax.docx")), 0);
});

test("an occurrence past the counting cap on a find with more matches is bad_args, and nothing is written", async () => {
  const line = "xxxxxxxxxxxxxxxxxxxxxxxxxx"; // 26 hits per paragraph, so 400 short paragraphs pass 10000
  add("S/cap1.docx", withBody(Array.from({ length: 400 }, () => para(run(line))).join("")));
  const before = Buffer.from(bytesOf("S/cap1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/cap1.docx");
  const r = await call("ws_docs_propose_edits", { path: "S/cap1.docx", edits: [{ find: "x", replace: "y", occurrence: 10001 }] });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "bad_args");
  assert.equal(r.error, TOO_MANY);
  assert.deepEqual(r.data, { index: 0 });
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/cap1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/cap1.docx")), 0);
  const inside = await call("ws_docs_propose_edits", { path: "S/cap1.docx", edits: [{ find: "x", replace: "y", occurrence: 9999 }] });
  assert.equal(inside.success, true, JSON.stringify(inside));
});

test("100 edits on a 2000-paragraph document stay inside the time bound and all apply", async () => {
  add("S/many1.docx", withBody(Array.from({ length: 2000 }, (_, i) => para(run(`Item ${i} needs a change.`))).join("")));
  const edits = Array.from({ length: 100 }, (_, k) => ({ find: `Item ${k * 20} needs`, replace: `Entry ${k * 20} wants` }));
  const started = Date.now();
  const r = await call("ws_docs_propose_edits", { path: "S/many1.docx", edits });
  const ms = Date.now() - started;
  assert.equal(r.success, true, JSON.stringify(r).slice(0, 300));
  assert.equal(r.data.changed, 100);
  assert.equal(r.data.results.length, 100);
  assert.ok(ms < 20000, `100 edits took ${ms} ms`);
});