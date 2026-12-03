/**
 * ws_docs_accept_changes / ws_docs_reject_changes: resolving the tracked changes Crow itself wrote, plus the three
 * carry-overs from the list_changes reader (nested_in as {type, id}, row_change in unsupported, and
 * has_tracked_changes on ws_drive_read_file).
 * Every fixture is rich.docx's package with only the <w:body> content replaced (the style of
 * workspace-docs-changes.test.js / workspace-docs-propose.test.js), so the root element, its namespaces and the
 * sectPr are the real ones. All text is synthetic; the authors are "Crow" (the default caller, the same string
 * ws_docs_propose_edits writes for it) and "Reviewer A" (a person).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { DOMParser } from "@xmldom/xmldom";
import { startFakeNextcloud } from "./helpers/workspace-fake-nextcloud.js";
import { connectWorkspace } from "./helpers/workspace-client.js";
import { partText } from "./helpers/ooxml-assert.js";
import { NEW_STRINGS_FOR_REVIEW } from "../bundles/workspace/server/ooxml/docx-resolve.js";

const FIX = join(import.meta.dirname, "fixtures", "workspace");
const RICH = join(FIX, "rich.docx");
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const ME = "Crow"; // authorFor(null).author: what propose_edits signs with when nobody is acting
const A = "Reviewer A"; // a person's change
const DATE = "2026-01-02T03:04:05Z";
const INTERNAL = "The edited document failed its own check. Nothing was changed.";
const ONE_OF = "Give exactly one of change_ids, author or all.";
const ACTOR_ENV = ["CROW_ACTOR_KIND", "CROW_ACTOR_BOT_ID", "CROW_ACTOR_BOT_NAME", "CROW_OWNER_NAME"];
const BOT = (name) => ({ kind: "bot", id: name.toLowerCase().replace(/\s+/g, "-"), name });

let fake, call, close, client;

const bytesOf = (p) => fake.node(p).bytes;
const puts = () => fake.calls.filter((c) => c.method === "PUT").length;
const versionsOf = (p) => fake.versionsOf(p).length;
const add = (path, bytes) => fake.addFile(path, bytes, { owner: "admin" });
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

const run = (text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (inner) => `<w:p>${inner}</w:p>`;

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const HEADER_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header";
const FOOTER_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
const CT_HEADER = "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml";
const CT_FOOTER = "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml";
/**
 * rich.docx with `paras` as the body plus one header and/or one footer part holding the given paragraphs (the
 * set ws_docs_propose_edits walks). Returns the bytes and the part names it wrote.
 */
function withParts(paras, { header, footer } = {}) {
  const files = unzipSync(new Uint8Array(readFileSync(RICH)));
  const xml = strFromU8(files["word/document.xml"]);
  const open = xml.indexOf("<w:body>") + "<w:body>".length;
  const sect = xml.indexOf("<w:sectPr");
  files["word/document.xml"] = strToU8(xml.slice(0, open) + paras + xml.slice(sect));
  const appendChild = (doc, inner) => (doc.includes("</Relationships>") ? doc.replace("</Relationships>", `${inner}</Relationships>`)
    : doc.replace(/<Relationships([^>]*)\/>/, `<Relationships$1>${inner}</Relationships>`));
  let rels = strFromU8(files["word/_rels/document.xml.rels"]);
  let ct = strFromU8(files["[Content_Types].xml"]);
  const parts = {};
  let n = Math.max(0, ...Array.from(rels.matchAll(/Id="rId(\d+)"/g), (m) => Number(m[1])));
  for (const [kind, root, rel, contentType, content] of [["header", "w:hdr", HEADER_REL, CT_HEADER, header], ["footer", "w:ftr", FOOTER_REL, CT_FOOTER, footer]]) {
    if (content === undefined) continue;
    n += 1;
    const name = `word/${kind}${n}.xml`;
    files[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<${root} xmlns:w="${W_NS}">${content}</${root}>`);
    rels = appendChild(rels, `<Relationship Id="rId${n}" Type="${rel}" Target="${kind}${n}.xml"/>`);
    ct = ct.replace("</Types>", `<Override PartName="/${name}" ContentType="${contentType}"></Types>`);
    parts[kind] = name;
  }
  files["word/_rels/document.xml.rels"] = strToU8(rels);
  files["[Content_Types].xml"] = strToU8(ct);
  return { bytes: Buffer.from(zipSync(files)), parts };
}
/** The `part` a change in that part carries: its file name without the folder and extension (header1 / footer2). */
const labelOf = (name) => name.slice(name.lastIndexOf("/") + 1).replace(/\.xml$/i, "");
const ins = (id, text, { author = ME, date = DATE } = {}) => `<w:ins w:id="${id}" w:author="${author}" w:date="${date}"><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:ins>`;
const del = (id, text, { author = ME, date = DATE } = {}) => `<w:del w:id="${id}" w:author="${author}" w:date="${date}"><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`;
/** The replace pair propose_edits writes: w:del id n, immediately followed by w:ins id n + 1. */
const pair = (n, oldText, newText, { delAuthor = ME, insAuthor = ME, delDate = DATE, insDate = DATE } = {}) =>
  del(n, oldText, { author: delAuthor, date: delDate }) + ins(n + 1, newText, { author: insAuthor, date: insDate });
const delTwoRuns = (id, first, second) => `<w:del w:id="${id}" w:author="${ME}" w:date="${DATE}"><w:r><w:delText xml:space="preserve">${first}</w:delText></w:r><w:r><w:delText xml:space="preserve">${second}</w:delText></w:r></w:del>`;
/** An insertion that someone deleted later: a w:del inside the w:ins. */
const nested = (insId, delId, { insAuthor = ME, delAuthor = A } = {}) =>
  `<w:ins w:id="${insId}" w:author="${insAuthor}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> added</w:t></w:r><w:del w:id="${delId}" w:author="${delAuthor}" w:date="${DATE}"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins>`;
/** A deletion that carries an insertion inside it: a w:ins inside a w:del. */
const deletedInsertion = (delId, insId, { delAuthor = ME, insAuthor = A } = {}) =>
  `<w:del w:id="${delId}" w:author="${delAuthor}" w:date="${DATE}"><w:r><w:delText>gone</w:delText></w:r><w:ins w:id="${insId}" w:author="${insAuthor}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> kept</w:t></w:r></w:ins></w:del>`;
/** The bot's own insertion holding someone else's insertion: the person's text stood where the bot's insertion is. */
const insInIns = (outerId, innerId) => `<w:ins w:id="${outerId}" w:author="${ME}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> bot</w:t></w:r>`
  + `<w:ins w:id="${innerId}" w:author="${A}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> human</w:t></w:r></w:ins></w:ins>`;
/** The bot's own insertion holding someone else's deletion, which itself holds an insertion. */
const delInsInIns = (outerId, delId, innerId) => `<w:ins w:id="${outerId}" w:author="${ME}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> bot</w:t></w:r>`
  + `<w:del w:id="${delId}" w:author="${A}" w:date="${DATE}"><w:r><w:delText>gone</w:delText></w:r>`
  + `<w:ins w:id="${innerId}" w:author="${A}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> kept</w:t></w:r></w:ins></w:del></w:ins>`;

/** A part of a written file, parsed (the main part by default). */
const dom = (path, part = "word/document.xml") => new DOMParser().parseFromString(partText(bytesOf(path), part), "application/xml");
const all = (node, name) => Array.from(node.getElementsByTagNameNS(W, name));
const childEls = (node, name) => Array.from(node.childNodes).filter((n) => n.nodeType === 1 && n.namespaceURI === W && n.localName === name);
const texts = (node, name) => all(node, name).map((t) => t.textContent).join("");
const markdown = async (path) => (await call("ws_docs_read", { path })).data.markdown;
const changes = async (path) => (await call("ws_docs_list_changes", { path })).data;

before(async () => {
  for (const k of ACTOR_ENV) delete process.env[k]; // no actor in the env: the caller's author string is "Crow"
  fake = await startFakeNextcloud();
  fake.addFolder("S", { owner: "admin" });
  ({ call, close, client } = await connectWorkspace(fake, { actor: null }));
});
after(async () => { await close(); fake.close(); });

// ---- the two changes, resolved each way ---------------------------------------------------------------

test("accepting an insertion unwraps it: the runs inside stay exactly where they stood", async () => {
  add("S/r1.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const r = await call("ws_docs_accept_changes", { path: "S/r1.docx", change_ids: ["5"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["5"]);
  assert.deepEqual(r.data.skipped, []);
  assert.equal(r.data.changed, 1);
  const p = all(dom("S/r1.docx"), "p")[0];
  assert.equal(childEls(p, "ins").length, 0, "the w:ins wrapper is gone");
  assert.deepEqual(childEls(p, "r").map((x) => texts(x, "t")), ["Keep ", "added ", "tail"], "the insertion's run did not move");
  assert.equal(await markdown("S/r1.docx"), "Keep added tail\n");
  assert.equal((await changes("S/r1.docx")).total, 0);
});

test("accepting a deletion removes the w:del with its runs, and the text never comes back", async () => {
  add("S/r2.docx", withBody(para(run("Keep ") + del(6, "gone ") + run("tail"))));
  const r = await call("ws_docs_accept_changes", { path: "S/r2.docx", change_ids: ["6"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["6"]);
  const doc = dom("S/r2.docx");
  assert.equal(all(doc, "del").length, 0);
  assert.equal(all(doc, "delText").length, 0, "the deleted text leaves with the deletion");
  assert.equal(await markdown("S/r2.docx"), "Keep tail\n");
});

test("rejecting an insertion removes the element and its runs", async () => {
  add("S/r3.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const r = await call("ws_docs_reject_changes", { path: "S/r3.docx", change_ids: ["5"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["5"]);
  const doc = dom("S/r3.docx");
  assert.equal(all(doc, "ins").length, 0);
  assert.equal(await markdown("S/r3.docx"), "Keep tail\n");
});

test("rejecting a deletion unwraps it and turns every w:delText back into w:t, keeping xml:space", async () => {
  add("S/r4.docx", withBody(para(run("Start") + delTwoRuns(6, " first ", "second ") + run("end"))));
  const r = await call("ws_docs_reject_changes", { path: "S/r4.docx", change_ids: ["6"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.data.changed, 1);
  const doc = dom("S/r4.docx");
  assert.equal(all(doc, "del").length, 0, "the wrapper is unwrapped");
  assert.equal(all(doc, "delText").length, 0, "no deleted text is left outside a w:del");
  const ts = all(doc, "t");
  assert.deepEqual(ts.map((t) => t.textContent), ["Start", " first ", "second ", "end"]);
  assert.equal(ts[1].getAttributeNS(XML_NS, "space"), "preserve", "the leading space of a restored run is kept");
  assert.equal(ts[2].getAttributeNS(XML_NS, "space"), "preserve", "and so is a trailing one");
  assert.equal(await markdown("S/r4.docx"), "Start first second end\n");
});

test("accept-all of Crow's own changes reads like a plain replace; reject-all gives the original text back exactly", async () => {
  const ORIGINAL = "We cook the old dish today.";
  add("S/a1.docx", withBody(para(run(ORIGINAL))));
  add("S/a3.docx", withBody(para(run(ORIGINAL)))); // the same document, never proposed to
  const proposed = await call("ws_docs_propose_edits", { path: "S/a1.docx", edits: [{ find: "old dish", replace: "new meal" }] });
  assert.equal(proposed.success, true, JSON.stringify(proposed));
  add("S/a2.docx", bytesOf("S/a1.docx"));
  add("S/a4.docx", bytesOf("S/a1.docx"));

  const plain = await call("ws_docs_find_replace", { path: "S/a3.docx", find: "old dish", replace: "new meal" });
  assert.equal(plain.success, true, JSON.stringify(plain));
  const accepted = await call("ws_docs_accept_changes", { path: "S/a2.docx", all: true });
  assert.equal(accepted.success, true, JSON.stringify(accepted));
  assert.equal(accepted.data.changed, 2, "the pair is two changes");
  assert.deepEqual(accepted.data.applied, ["1", "2"]);
  assert.equal(await markdown("S/a2.docx"), await markdown("S/a3.docx"), "accepting everything is the same document as the untracked replace");
  assert.equal(await markdown("S/a2.docx"), "We cook the new meal today.\n");
  assert.equal((await changes("S/a2.docx")).total, 0);

  const rejected = await call("ws_docs_reject_changes", { path: "S/a4.docx", all: true });
  assert.equal(rejected.success, true, JSON.stringify(rejected));
  assert.equal(rejected.data.changed, 2);
  assert.deepEqual(rejected.data.applied, ["1", "2"]);
  assert.equal(await markdown("S/a4.docx"), ORIGINAL + "\n");
  assert.equal((await changes("S/a4.docx")).total, 0);
  assert.equal((await call("ws_docs_read", { path: "S/a4.docx" })).data.has_tracked_changes, undefined);
});

// ---- whose change is it ------------------------------------------------------------------------------

test("a person's change: naming it refuses the whole call, and 'all' skips it while resolving Crow's own", async () => {
  add("S/h1.docx", withBody(para(run("Keep ") + ins(1, "mine ") + ins(2, "theirs ", { author: A }) + run("tail"))));
  const before = Buffer.from(bytesOf("S/h1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/h1.docx");

  const named = await call("ws_docs_accept_changes", { path: "S/h1.docx", change_ids: ["2"] });
  assert.equal(named.success, false, JSON.stringify(named));
  assert.equal(named.code, "not_your_change");
  assert.equal(named.error, "2 was made by Reviewer A. Crow bots can only accept or reject their own changes.");
  assert.equal(puts() - putsBefore, 0, "a refused call writes nothing");
  assert.equal(versionsOf("S/h1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/h1.docx")), 0);

  // a mixed batch is refused whole: the id that WOULD have applied is not applied either
  const mixed = await call("ws_docs_accept_changes", { path: "S/h1.docx", change_ids: ["1", "2"] });
  assert.equal(mixed.code, "not_your_change");
  assert.equal(Buffer.compare(before, bytesOf("S/h1.docx")), 0);

  const r = await call("ws_docs_accept_changes", { path: "S/h1.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, [{ id: "2", reason: "not_your_change" }]);
  assert.equal(r.data.changed, 1);
  assert.equal(await markdown("S/h1.docx"), "Keep mine theirs tail\n");
  const left = await changes("S/h1.docx");
  assert.equal(left.total, 1, "the person's insertion is still there for them to decide");
  assert.deepEqual([left.changes[0].id, left.changes[0].author], ["2", A]);
});

test("the author filter is an exact match: someone else's author resolves nothing, with every change skipped", async () => {
  add("S/h2.docx", withBody(para(run("Keep ") + ins(1, "mine ") + ins(2, "theirs ", { author: A }) + run("tail"))));
  const before = Buffer.from(bytesOf("S/h2.docx"));
  const putsBefore = puts();
  const r = await call("ws_docs_accept_changes", { path: "S/h2.docx", author: A });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.data.changed, 0);
  assert.deepEqual(r.data.applied, []);
  assert.deepEqual(r.data.skipped, [{ id: "2", reason: "not_your_change" }]);
  assert.equal(r.data.version_id, null, "nothing applied, nothing written");
  assert.equal(puts() - putsBefore, 0);
  assert.equal(Buffer.compare(before, bytesOf("S/h2.docx")), 0);

  const mine = await call("ws_docs_accept_changes", { path: "S/h2.docx", author: ME });
  assert.equal(mine.success, true, JSON.stringify(mine));
  assert.deepEqual(mine.data.applied, ["1"]);
});

test("the caller's author string is the one propose_edits wrote: a bot resolves its own change and refuses another's", async () => {
  add("S/o1.docx", withBody(para(run("Shared sentence."))));
  const proposed = await callAs("ws_docs_propose_edits", { path: "S/o1.docx", edits: [{ find: "Shared", replace: "Common" }] }, BOT("Crow Bot"));
  assert.equal(proposed.success, true, JSON.stringify(proposed));
  assert.equal(proposed.data.author, "Crow Bot (bot)");
  const other = await callAs("ws_docs_accept_changes", { path: "S/o1.docx", all: true }, BOT("Other Bot"));
  assert.equal(other.success, true, JSON.stringify(other));
  assert.equal(other.data.changed, 0);
  assert.deepEqual(other.data.skipped, [{ id: "1", reason: "not_your_change" }, { id: "2", reason: "not_your_change" }]);
  const mine = await callAs("ws_docs_accept_changes", { path: "S/o1.docx", all: true }, BOT("Crow Bot"));
  assert.equal(mine.success, true, JSON.stringify(mine));
  assert.deepEqual(mine.data.applied, ["1", "2"]);
  assert.equal(await markdown("S/o1.docx"), "Shared sentence.\n".replace("Shared", "Common"));
});

// ---- bad input ---------------------------------------------------------------------------------------

test("bad_args: none, or two, of change_ids / author / all, refused before the file is opened", async () => {
  add("S/b1.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const before = Buffer.from(bytesOf("S/b1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/b1.docx");
  const cases = [{}, { all: false }, { change_ids: [] }, { all: true, author: ME }, { change_ids: ["5"], author: ME }, { change_ids: ["5"], all: true }, { author: ME, all: true }];
  for (const extra of cases) {
    for (const tool of ["ws_docs_accept_changes", "ws_docs_reject_changes"]) {
      const r = await call(tool, { path: "S/b1.docx", ...extra });
      assert.equal(r.success, false, `${tool} ${JSON.stringify(extra)}`);
      assert.equal(r.code, "bad_args", `${tool} ${JSON.stringify(extra)}`);
      assert.equal(r.error, ONE_OF);
    }
  }
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/b1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/b1.docx")), 0);
  const t = (await client.listTools()).tools.find((x) => x.name === "ws_docs_accept_changes");
  assert.ok(t.description.includes(ONE_OF));
  assert.equal(NEW_STRINGS_FOR_REVIEW.oneOf, ONE_OF);
});

test("change_not_found names the id, writes nothing, and the same text is on the reject tool", async () => {
  add("S/b2.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const before = Buffer.from(bytesOf("S/b2.docx"));
  const putsBefore = puts(), versions = versionsOf("S/b2.docx");
  for (const tool of ["ws_docs_accept_changes", "ws_docs_reject_changes"]) {
    const r = await call(tool, { path: "S/b2.docx", change_ids: ["99"] });
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, "change_not_found");
    assert.equal(r.error, "No tracked change 99 in this document (ws_docs_list_changes lists them).");
  }
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/b2.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/b2.docx")), 0);
});

test("a {type, id} object names one of two changes that share an id", async () => {
  add("S/b3.docx", withBody(para(run("Keep ") + ins(4, " INS") + del(4, " GONE") + run(" tail"))));
  const delOnly = await call("ws_docs_accept_changes", { path: "S/b3.docx", change_ids: [{ type: "delete", id: "4" }] });
  assert.equal(delOnly.success, true, JSON.stringify(delOnly));
  assert.deepEqual(delOnly.data.applied, ["4"]);
  const doc = dom("S/b3.docx");
  assert.equal(all(doc, "del").length, 0, "the named deletion is resolved");
  assert.equal(all(doc, "ins").length, 1, "the insertion with the same id is left alone");
  assert.equal(await markdown("S/b3.docx"), "Keep  INS tail\n");

  add("S/b4.docx", withBody(para(run("Keep ") + ins(4, " INS") + del(4, " GONE") + run(" tail"))));
  const insOnly = await call("ws_docs_reject_changes", { path: "S/b4.docx", change_ids: [{ type: "insert", id: 4 }] });
  assert.equal(insOnly.success, true, JSON.stringify(insOnly));
  assert.deepEqual(insOnly.data.applied, ["4"]);
  assert.equal(all(dom("S/b4.docx"), "ins").length, 0);
  assert.equal(all(dom("S/b4.docx"), "del").length, 1);
});

// ---- nested changes ----------------------------------------------------------------------------------

test("accepting the outer insertion unwraps it and leaves the inner deletion pending", async () => {
  add("S/n1.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const r = await call("ws_docs_accept_changes", { path: "S/n1.docx", change_ids: ["1"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, []);
  assert.equal(await markdown("S/n1.docx"), "keep added~~gone~~ tail\n");
  const left = await changes("S/n1.docx");
  assert.equal(left.total, 1, "the inner deletion is still a pending change");
  assert.deepEqual([left.changes[0].id, left.changes[0].type, left.changes[0].author], ["2", "delete", A]);
  assert.equal(Object.hasOwn(left.changes[0], "nested_in"), false, "it is no longer inside an insertion");
});

test("rejecting the outer insertion removes both, and the inner id is not reported as applied", async () => {
  add("S/n2.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const r = await call("ws_docs_reject_changes", { path: "S/n2.docx", change_ids: ["1"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, [{ id: "2", reason: "superseded" }], "the person's deletion went with the insertion that carried it, and is listed as superseded");
  assert.equal(r.data.changed, 1);
  const doc = dom("S/n2.docx");
  assert.equal(all(doc, "ins").length, 0);
  assert.equal(all(doc, "del").length, 0);
  assert.equal(all(doc, "delText").length, 0);
  assert.equal(await markdown("S/n2.docx"), "keep tail\n");
  assert.equal((await changes("S/n2.docx")).total, 0);
});

test("nested changes resolve one at a time: the inner deletion is its own change with its own author", async () => {
  add("S/n3.docx", withBody(para(run("keep") + nested(1, 2, { delAuthor: ME }) + run(" tail"))));
  const outer = await call("ws_docs_accept_changes", { path: "S/n3.docx", change_ids: ["1"] });
  assert.equal(outer.success, true, JSON.stringify(outer));
  const inner = await call("ws_docs_accept_changes", { path: "S/n3.docx", change_ids: ["2"] });
  assert.equal(inner.success, true, JSON.stringify(inner));
  assert.deepEqual(inner.data.applied, ["2"]);
  assert.equal(await markdown("S/n3.docx"), "keep added tail\n");
  assert.equal((await changes("S/n3.docx")).total, 0);

  // reject-all on the same shape (a person's inner deletion) resolves the outer and carries the inner off
  add("S/n4.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const all = await call("ws_docs_reject_changes", { path: "S/n4.docx", all: true });
  assert.equal(all.success, true, JSON.stringify(all));
  assert.deepEqual(all.data.applied, ["1"]);
  assert.deepEqual(all.data.skipped, [{ id: "2", reason: "superseded" }]);
  assert.equal(await markdown("S/n4.docx"), "keep tail\n");
});

// ---- a person's change nested inside the bot's own (P1 / P2) -------------------------------------------

test("P2: accepting a bot deletion that carries a person's insertion is refused whole, by id", async () => {
  add("S/g1.docx", withBody(para(run("Keep ") + deletedInsertion(1, 2) + run(" tail"))));
  const before = Buffer.from(bytesOf("S/g1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/g1.docx");
  const r = await call("ws_docs_accept_changes", { path: "S/g1.docx", change_ids: ["1"] });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "not_your_change");
  assert.equal(r.error, "2 was made by Reviewer A. Crow bots can only accept or reject their own changes.", "the sentence names the change that would be deleted, not the one that was named");
  assert.equal(puts() - putsBefore, 0, "a refused call writes nothing");
  assert.equal(versionsOf("S/g1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/g1.docx")), 0);

  // the same refusal when the deletion is half of a replace pair: the insertion inside it still blocks the unit
  add("S/g2.docx", withBody(para(run("Keep ") + deletedInsertion(4, 99) + ins(5, " new") + run(" tail"))));
  const before2 = Buffer.from(bytesOf("S/g2.docx"));
  const paired = await call("ws_docs_accept_changes", { path: "S/g2.docx", change_ids: ["5"] });
  assert.equal(paired.success, false, JSON.stringify(paired));
  assert.equal(paired.code, "not_your_change");
  assert.equal(paired.error, "99 was made by Reviewer A. Crow bots can only accept or reject their own changes.");
  assert.equal(Buffer.compare(before2, bytesOf("S/g2.docx")), 0);
});

test("P2: under 'all' the bot's unit is skipped, so the person's insertion survives and other changes resolve", async () => {
  add("S/g3.docx", withBody(para(run("Keep ") + deletedInsertion(1, 2) + ins(3, " mine") + run(" tail"))));
  const r = await call("ws_docs_accept_changes", { path: "S/g3.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["3"], "the bot's other change resolves");
  assert.deepEqual(r.data.skipped, [{ id: "1", reason: "not_your_change" }, { id: "2", reason: "not_your_change" }]);
  assert.equal(r.data.changed, 1);
  const doc = dom("S/g3.docx");
  assert.equal(all(doc, "del").length, 1, "the bot's deletion was not touched");
  assert.equal(texts(doc, "delText"), "gone");
  assert.equal(all(doc, "ins").length, 1, "only the person's insertion is left");
  assert.equal(all(doc, "del")[0].getElementsByTagNameNS(W, "ins").length, 1, "and it still sits inside the bot's deletion");
  assert.equal(texts(all(doc, "del")[0], "t"), " kept");
  const left = await changes("S/g3.docx");
  assert.deepEqual(left.changes.map((c) => [c.id, c.author]), [["1", ME], ["2", A]], "both are still pending for their authors");
});

test("P1: rejecting a bot insertion that carries a person's deletion resolves it and lists that change as superseded", async () => {
  add("S/g4.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const r = await call("ws_docs_reject_changes", { path: "S/g4.docx", change_ids: ["1"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, [{ id: "2", reason: "superseded" }], "the carried-off change is named by a code only");
  assert.equal(await markdown("S/g4.docx"), "keep tail\n");
  assert.equal((await changes("S/g4.docx")).total, 0);

  add("S/g5.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const all = await call("ws_docs_reject_changes", { path: "S/g5.docx", all: true });
  assert.equal(all.success, true, JSON.stringify(all));
  assert.deepEqual(all.data.applied, ["1"]);
  assert.deepEqual(all.data.skipped, [{ id: "2", reason: "superseded" }]);
});

test("R1a: rejecting a bot insertion that carries a person's insertion is refused by id and skipped by 'all'", async () => {
  add("S/r1a.docx", withBody(para(run("keep") + insInIns(1, 2) + run(" tail"))));
  const before = Buffer.from(bytesOf("S/r1a.docx"));
  const putsBefore = puts(), versions = versionsOf("S/r1a.docx");

  const named = await call("ws_docs_reject_changes", { path: "S/r1a.docx", change_ids: ["1"] });
  assert.equal(named.success, false, JSON.stringify(named));
  assert.equal(named.code, "not_your_change");
  assert.equal(named.error, "2 was made by Reviewer A. Crow bots can only accept or reject their own changes.", "the sentence names the person's insertion, not the bot's");

  const all = await call("ws_docs_reject_changes", { path: "S/r1a.docx", all: true });
  assert.equal(all.success, true, JSON.stringify(all));
  assert.equal(all.data.changed, 0, "the bot's insertion is skipped, not applied");
  assert.deepEqual(all.data.applied, []);
  assert.deepEqual(all.data.skipped, [{ id: "1", reason: "not_your_change" }, { id: "2", reason: "not_your_change" }]);

  assert.equal(puts() - putsBefore, 0, "nothing was written either way");
  assert.equal(versionsOf("S/r1a.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/r1a.docx")), 0);
  const left = await changes("S/r1a.docx");
  assert.deepEqual(left.changes.map((c) => [c.id, c.author]), [["1", ME], ["2", A]], "both changes are still pending");
  assert.equal(await markdown("S/r1a.docx"), "keep bot human tail\n", "the person's text is untouched");
});

test("R1b: rejecting a bot insertion carries off a person's deletion and the insertion that deletion holds", async () => {
  add("S/r1b.docx", withBody(para(run("keep") + delInsInIns(1, 2, 3) + run(" tail"))));
  const r = await call("ws_docs_reject_changes", { path: "S/r1b.docx", change_ids: ["1"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, [{ id: "2", reason: "superseded" }, { id: "3", reason: "superseded" }], "both were inside a deletion that was carried off with the insertion");
  assert.equal(r.data.changed, 1);
  assert.equal(await markdown("S/r1b.docx"), "keep tail\n");
  assert.equal((await changes("S/r1b.docx")).total, 0);

  const all = await call("ws_docs_reject_changes", { path: "S/r1b.docx", all: true });
  assert.equal(all.success, true, JSON.stringify(all));
  assert.equal(all.data.changed, 0);
});

test("R1b: an insertion inside a carried-off deletion is superseded only while that deletion is foreign too", async () => {
  const botIns = (inner) => `<w:ins w:id="1" w:author="${ME}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> bot</w:t></w:r>${inner}</w:ins>`;
  const moveTo = `<w:moveTo w:id="3" w:author="${A}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> kept</w:t></w:r></w:moveTo>`;
  const humanDel = `<w:del w:id="2" w:author="${A}" w:date="${DATE}"><w:r><w:delText>gone</w:delText></w:r>${moveTo}</w:del>`;
  add("S/r1d.docx", withBody(para(run("keep") + botIns(humanDel) + run(" tail"))));
  const moved = await call("ws_docs_reject_changes", { path: "S/r1d.docx", change_ids: ["1"] });
  assert.equal(moved.success, true, JSON.stringify(moved));
  assert.deepEqual(moved.data.skipped, [{ id: "2", reason: "superseded" }, { id: "3", reason: "superseded" }], "the foreign deletion took the move inside it");

  // the bot's OWN deletion does not make the person's insertion inside it superseded: that text is the person's
  const ownDel = `<w:del w:id="2" w:author="${ME}" w:date="${DATE}"><w:r><w:delText>gone</w:delText></w:r>`
    + `<w:ins w:id="3" w:author="${A}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> kept</w:t></w:r></w:ins></w:del>`;
  add("S/r1e.docx", withBody(para(run("keep") + botIns(ownDel) + run(" tail"))));
  const before = Buffer.from(bytesOf("S/r1e.docx"));
  const r = await call("ws_docs_reject_changes", { path: "S/r1e.docx", change_ids: ["1"] });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "not_your_change");
  assert.equal(r.error, "3 was made by Reviewer A. Crow bots can only accept or reject their own changes.");
  assert.equal(Buffer.compare(before, bytesOf("S/r1e.docx")), 0, "a refused call writes nothing");
});

test("R1c: rejecting a bot insertion that carries a person's move is refused by id", async () => {
  const moveTo = `<w:moveTo w:id="2" w:author="${A}" w:date="${DATE}"><w:r><w:t xml:space="preserve"> moved</w:t></w:r></w:moveTo>`;
  add("S/r1c.docx", withBody(para(run("keep") + `<w:ins w:id="1" w:author="${ME}" w:date="${DATE}">${run(" bot")}${moveTo}</w:ins>` + run(" tail"))));
  const before = Buffer.from(bytesOf("S/r1c.docx"));
  const r = await call("ws_docs_reject_changes", { path: "S/r1c.docx", change_ids: ["1"] });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "not_your_change");
  assert.equal(r.error, "2 was made by Reviewer A. Crow bots can only accept or reject their own changes.");
  assert.equal(Buffer.compare(before, bytesOf("S/r1c.docx")), 0, "a refused call writes nothing");
  const all = await call("ws_docs_reject_changes", { path: "S/r1c.docx", all: true });
  assert.equal(all.success, true, JSON.stringify(all));
  assert.equal(all.data.changed, 0);
  assert.match(await markdown("S/r1c.docx"), /moved/, "the person's moved text is still there");
});

test("R2: rejecting a bot deletion leaves a person's nested deletion's w:delText exactly as it was", async () => {
  const body = para(run("Keep ") + `<w:del w:id="1" w:author="${ME}" w:date="${DATE}"><w:r><w:delText>BOTDEL</w:delText></w:r>`
    + `<w:del w:id="2" w:author="${A}" w:date="${DATE}"><w:r><w:delText>HUMANDEL</w:delText></w:r></w:del></w:del>` + run(" tail"));
  add("S/r2a.docx", withBody(body));
  const r = await call("ws_docs_reject_changes", { path: "S/r2a.docx", change_ids: ["1"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  const doc = dom("S/r2a.docx");
  const inner = all(doc, "del");
  assert.equal(inner.length, 1, "the person's deletion is still a w:del");
  assert.equal(inner[0].getAttributeNS(W, "id"), "2");
  assert.equal(texts(inner[0], "delText"), "HUMANDEL", "its text stays deleted text");
  assert.equal(all(inner[0], "t").length, 0, "nothing in it was restored as normal text");
  assert.equal(texts(doc, "t"), "Keep BOTDEL tail", "only the bot's own deleted text came back");
  assert.equal(await markdown("S/r2a.docx"), "Keep BOTDEL~~HUMANDEL~~ tail\n");
  const left = await changes("S/r2a.docx");
  assert.equal(left.total, 1, "the person's deletion is still pending");
  assert.deepEqual([left.changes[0].id, left.changes[0].type, left.changes[0].author], ["2", "delete", A]);
});

test("a carried-off change of the bot's own stays unlisted, and an unwrapping resolution never carries one off", async () => {
  add("S/g6.docx", withBody(para(run("keep") + nested(1, 2, { delAuthor: ME }) + run(" tail"))));
  const own = await call("ws_docs_reject_changes", { path: "S/g6.docx", change_ids: ["1"] });
  assert.equal(own.success, true, JSON.stringify(own));
  assert.deepEqual(own.data.skipped, [], "the inner deletion is the bot's own, so it is not listed");

  // accepting an outer insertion unwraps it: the inner deletion stays pending and is not listed either
  add("S/g7.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const unwrapped = await call("ws_docs_accept_changes", { path: "S/g7.docx", change_ids: ["1"] });
  assert.equal(unwrapped.success, true, JSON.stringify(unwrapped));
  assert.deepEqual(unwrapped.data.skipped, []);
  assert.equal((await changes("S/g7.docx")).total, 1, "the person's deletion is still pending");
});

// ---- rules that must not quietly go away -------------------------------------------------------------

test("the own-changes check covers every member of a unit, not only the first", async () => {
  const { foreignMember } = await import("../bundles/workspace/server/ooxml/docx-resolve.js");
  const mine = { author: ME }, theirs = { author: A };
  assert.equal(foreignMember({ members: [mine, theirs] }, ME), theirs, "a foreign second member is found");
  assert.equal(foreignMember({ members: [theirs, mine] }, ME), theirs);
  assert.equal(foreignMember({ members: [mine, mine] }, ME), null);
});

test("the own-changes rule matches w:author exactly: case, a trailing space and a Unicode lookalike are not the caller", async () => {
  const variants = ["crow", "Crow ", "\u0421row"]; // the last one starts with CYRILLIC CAPITAL LETTER ES
  for (const [i, variant] of variants.entries()) {
    const path = `S/e${i}.docx`;
    add(path, withBody(para(run("Keep ") + ins(1, "x", { author: variant }) + run(" tail"))));
    const before = Buffer.from(bytesOf(path));
    const named = await call("ws_docs_accept_changes", { path, change_ids: ["1"] });
    assert.equal(named.success, false, JSON.stringify([variant, named]));
    assert.equal(named.code, "not_your_change", JSON.stringify(variant));
    const r = await call("ws_docs_accept_changes", { path, all: true });
    assert.equal(r.success, true, JSON.stringify(r));
    assert.deepEqual(r.data.applied, [], JSON.stringify(variant));
    assert.deepEqual(r.data.skipped, [{ id: "1", reason: "not_your_change" }], JSON.stringify(variant));
    assert.equal(Buffer.compare(before, bytesOf(path)), 0, JSON.stringify(variant));
  }
});

test("the delText restore does not descend into a nested insertion, deletion or move", async () => {
  const { restoreDelText } = await import("../bundles/workspace/server/ooxml/docx-resolve.js");
  const doc = new DOMParser().parseFromString(
    `<w:p xmlns:w="${W}"><w:del w:id="1" w:author="${ME}"><w:r><w:delText xml:space="preserve">gone</w:delText></w:r>`
    + `<w:ins w:id="2" w:author="${A}"><w:r><w:delText>still deleted</w:delText></w:r></w:ins>`
    + `<w:del w:id="3" w:author="${A}"><w:r><w:delText>inner deletion</w:delText></w:r></w:del>`
    + `<w:moveFrom w:id="4" w:author="${A}"><w:r><w:delText>moved away</w:delText></w:r></w:moveFrom>`
    + `<w:moveTo w:id="5" w:author="${A}"><w:r><w:delText>moved here</w:delText></w:r></w:moveTo></w:del></w:p>`, "application/xml");
  const wrapper = all(doc, "del")[0];
  restoreDelText(wrapper);
  const own = childEls(childEls(wrapper, "r")[0], "t");
  assert.equal(own.length, 1, "the deletion's own w:delText is now a w:t");
  assert.equal(own[0].textContent, "gone");
  assert.equal(own[0].getAttributeNS(XML_NS, "space"), "preserve", "xml:space survived the rename");
  for (const [name, expected] of [["ins", "still deleted"], ["del", "inner deletion"], ["moveFrom", "moved away"], ["moveTo", "moved here"]]) {
    const nested = all(wrapper, name);
    assert.equal(nested.length, 1, `the fixture still holds its nested ${name}`);
    const kept = childEls(childEls(nested[0], "r")[0], "delText");
    assert.equal(kept.length, 1, `a nested ${name}'s run is left exactly as it was`);
    assert.equal(kept[0].textContent, expected, `a nested ${name} keeps its w:delText`);
  }
  assert.deepEqual(all(wrapper, "delText").map((t) => t.textContent), ["still deleted", "inner deletion", "moved away", "moved here"], "every nested change keeps its deleted text");
});

test("a block-level w:ins is not paragraph content: refused by id, skipped by 'all', never listed", async () => {
  add("S/g8.docx", withBody(`<w:ins w:id="8" w:author="${ME}" w:date="${DATE}">${para(run("Block"))}</w:ins>` + para(run("Keep ") + ins(1, "mine") + run(" tail"))));
  const listed = await changes("S/g8.docx");
  assert.equal(listed.total, 1, "only the change inside a paragraph is listed");
  assert.deepEqual(listed.changes.map((c) => c.id), ["1"]);
  const before = Buffer.from(bytesOf("S/g8.docx"));
  const named = await call("ws_docs_accept_changes", { path: "S/g8.docx", change_ids: ["8"] });
  assert.equal(named.success, false, JSON.stringify(named));
  assert.equal(named.code, "unsupported_change");
  assert.equal(Buffer.compare(before, bytesOf("S/g8.docx")), 0, "a refused call writes nothing");
  const r = await call("ws_docs_accept_changes", { path: "S/g8.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, [{ id: "8", reason: "unsupported_change" }]);
});

// ---- a field code, and the last pass ----------------------------------------------------------------

test("rejecting a deletion of a field code turns w:delInstrText back into w:instrText", async () => {
  const field = (id) => `<w:del w:id="${id}" w:author="${ME}" w:date="${DATE}"><w:r><w:delInstrText xml:space="preserve"> PAGE </w:delInstrText></w:r></w:del>`;
  add("S/k1.docx", withBody(para(run("Page ") + field(4) + run(" of two"))));
  const r = await call("ws_docs_reject_changes", { path: "S/k1.docx", change_ids: ["4"] });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["4"]);
  const doc = dom("S/k1.docx");
  assert.equal(all(doc, "del").length, 0, "the wrapper is unwrapped");
  assert.equal(all(doc, "delInstrText").length, 0, "no deleted field code is left behind");
  const instr = all(doc, "instrText");
  assert.equal(instr.length, 1);
  assert.equal(instr[0].textContent, " PAGE ", "the field code comes back exactly");
  assert.equal(instr[0].getAttributeNS(XML_NS, "space"), "preserve", "and so does its xml:space");
});

test("a w:delText or w:delInstrText outside a w:del fails the internal check, and nothing is written", async () => {
  const strays = [["S/k2.docx", `<w:r><w:delText>stray</w:delText></w:r>`], ["S/k3.docx", `<w:r><w:delInstrText>stray</w:delInstrText></w:r>`]];
  for (const [path, stray] of strays) {
    add(path, withBody(para(run("Keep ") + ins(5, "added ") + stray)));
    const before = Buffer.from(bytesOf(path));
    const putsBefore = puts(), versions = versionsOf(path);
    const r = await call("ws_docs_accept_changes", { path, all: true });
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, "internal_check_failed", path);
    assert.equal(r.error, INTERNAL);
    assert.equal(puts() - putsBefore, 0);
    assert.equal(versionsOf(path), versions);
    assert.equal(Buffer.compare(before, bytesOf(path)), 0);
  }
});

test("an orphan delText in a part this call did not change does not block it", async () => {
  const stray = `<w:r><w:delText>stray</w:delText></w:r>`;
  const { bytes, parts } = withParts(para(run("Keep ") + ins(5, "added ") + run("tail")), { header: para(run("Head ") + stray) });
  add("S/k7.docx", bytes);
  const r = await call("ws_docs_accept_changes", { path: "S/k7.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["5"]);
  const h = dom("S/k7.docx", parts.header);
  assert.equal(all(h, "delText").length, 1, "the header part is not this call's business and is left as it was");
  assert.equal(await markdown("S/k7.docx"), "Keep added tail\n");
});

// ---- a cap on units per call -------------------------------------------------------------------------

const MANY = (n) => Array.from({ length: n }, (_, i) => ins(i + 1, "x")).join("");
const TOO_MANY = "This document has more than 2000 tracked changes to resolve at once; name them with change_ids in smaller groups.";

test("more than 2000 units in one call is refused whole, before anything is touched", async () => {
  add("S/k4.docx", withBody(para(run("Start ") + MANY(2001))));
  const before = Buffer.from(bytesOf("S/k4.docx"));
  const putsBefore = puts(), versions = versionsOf("S/k4.docx");
  const r = await call("ws_docs_accept_changes", { path: "S/k4.docx", all: true });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "too_many_changes");
  assert.equal(r.error, TOO_MANY);
  assert.equal(NEW_STRINGS_FOR_REVIEW.tooMany, TOO_MANY, "the sentence is one the owner reviews");
  const byAuthor = await call("ws_docs_reject_changes", { path: "S/k4.docx", author: ME });
  assert.equal(byAuthor.code, "too_many_changes");
  assert.equal(puts() - putsBefore, 0, "nothing was written");
  assert.equal(versionsOf("S/k4.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/k4.docx")), 0);
});

test("R3: the cap counts the units a call selects, so a long redline by others never blocks the bot's own", async () => {
  const body = () => para(run("Start ") + Array.from({ length: 2001 }, (_, i) => ins(i + 1, "x", { author: A })).join("") + ins(2002, "mine"));
  add("S/k8.docx", withBody(body()));
  const byId = await call("ws_docs_accept_changes", { path: "S/k8.docx", change_ids: ["2002"] });
  assert.equal(byId.success, true, JSON.stringify(byId));
  assert.deepEqual(byId.data.applied, ["2002"]);
  assert.deepEqual(byId.data.skipped, []);
  assert.equal((await changes("S/k8.docx")).total, 2001, "every change by another author is still pending");

  add("S/k9.docx", withBody(body()));
  const all = await call("ws_docs_accept_changes", { path: "S/k9.docx", all: true });
  assert.equal(all.success, true, JSON.stringify(all));
  assert.deepEqual(all.data.applied, ["2002"]);
  assert.equal(all.data.changed, 1);
  assert.equal(all.data.skipped.length, 2001, "the person's changes are skipped, one by one");
  assert.ok(all.data.skipped.every((s) => s.reason === "not_your_change"));

  add("S/k10.docx", withBody(para(run("Start ") + MANY(2001))));
  const tooMany = await call("ws_docs_accept_changes", { path: "S/k10.docx", all: true });
  assert.equal(tooMany.success, false, JSON.stringify(tooMany));
  assert.equal(tooMany.code, "too_many_changes");
  assert.equal(tooMany.error, TOO_MANY, "2001 changes of its own is still too many for one call");
});

// ---- an author echoed back is cleaned and capped ------------------------------------------------------

test("an author echoed back is stripped of control characters and capped, while the rule compares the raw value", async () => {
  const LONG = "z".repeat(100000);
  const CAPPED = `${"z".repeat(200)}\u2026`;
  add("S/k5.docx", withBody(para(run("Keep ") + ins(1, "x", { author: LONG }) + run(" tail"))));
  const r = await call("ws_docs_accept_changes", { path: "S/k5.docx", change_ids: ["1"] });
  assert.equal(r.code, "not_your_change");
  assert.equal(r.error, `1 was made by ${CAPPED}. Crow bots can only accept or reject their own changes.`);

  const CTRL = "a\u007Fb\u009Fc\u202Ed\u2066e\u200Bf\u200Cg\u200Dh\u200Ei\u200Fj\uFEFFk";
  add("S/k6.docx", withBody(para(run("Keep ") + ins(1, "x", { author: CTRL }) + run(" tail"))));
  const ctrl = await call("ws_docs_accept_changes", { path: "S/k6.docx", change_ids: ["1"] });
  assert.equal(ctrl.code, "not_your_change");
  assert.equal(ctrl.error, "1 was made by abcdefghijk. Crow bots can only accept or reject their own changes.", "zero-width and BOM markers are removed too");
  const raw = await call("ws_docs_accept_changes", { path: "S/k6.docx", author: CTRL });
  assert.deepEqual(raw.data.skipped, [{ id: "1", reason: "not_your_change" }], "the filter matches the document's raw author");
  const cleaned = await call("ws_docs_accept_changes", { path: "S/k6.docx", author: "abcdefghijk" });
  assert.deepEqual(cleaned.data.skipped, [], "the cleaned form is never compared against");
  assert.equal(cleaned.data.changed, 0);
});

// ---- kinds this build does not resolve ---------------------------------------------------------------

test("formatting, move, paragraph-mark and table-row changes are refused by id and skipped by 'all'", async () => {
  const rPrChange = (id) => `<w:rPr><w:rPrChange w:id="${id}" w:author="${ME}" w:date="${DATE}"><w:rPr><w:b/></w:rPr></w:rPrChange></w:rPr>`;
  const moveTo = (id) => `<w:moveTo w:id="${id}" w:author="${ME}" w:date="${DATE}"><w:r><w:t xml:space="preserve">moved</w:t></w:r></w:moveTo>`;
  const rowChange = (id) => `<w:trPr><w:ins w:id="${id}" w:author="${ME}" w:date="${DATE}"/></w:trPr>`;
  const markChange = (id) => `<w:pPr><w:rPr><w:del w:id="${id}" w:author="${ME}" w:date="${DATE}"/></w:rPr></w:pPr>`;
  add("S/u1.docx", withBody(
    para(run("Own ") + ins(12, "mine") + run(" here."))
    + `<w:p><w:r>${rPrChange(9)}<w:t xml:space="preserve">formatted</w:t></w:r></w:p>`
    + para(moveTo(10))
    + `<w:tbl><w:tr>${rowChange(11)}<w:tc><w:p>${run("cell")}</w:p></w:tc></w:tr></w:tbl>`
    + `<w:p>${markChange(13)}${run("marked")}</w:p>`));
  const before = Buffer.from(bytesOf("S/u1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/u1.docx");

  for (const id of ["9", "10", "11", "13"]) {
    const r = await call("ws_docs_accept_changes", { path: "S/u1.docx", change_ids: [id] });
    assert.equal(r.success, false, `${id}: ${JSON.stringify(r)}`);
    assert.equal(r.code, "unsupported_change", id);
    assert.equal(r.error, `Change ${id} is a formatting or move change; accept it in Word.`);
    const rejected = await call("ws_docs_reject_changes", { path: "S/u1.docx", change_ids: [id] });
    assert.equal(rejected.code, "unsupported_change", id);
  }
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/u1.docx"), versions, "nothing was written for any unsupported kind");
  assert.equal(Buffer.compare(before, bytesOf("S/u1.docx")), 0);

  const r = await call("ws_docs_accept_changes", { path: "S/u1.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["12"]);
  assert.deepEqual(r.data.skipped, ["9", "10", "11", "13"].map((id) => ({ id, reason: "unsupported_change" })));
  assert.equal(r.data.changed, 1);
  const after = await markdown("S/u1.docx");
  for (const kept of ["formatted", "moved", "marked", "cell"]) assert.ok(after.includes(kept), `${kept} stays in the document`);
});

// ---- replace pairs -----------------------------------------------------------------------------------

test("a replace pair resolves as one unit whichever id names it, and reports both ids", async () => {
  const body = para(run("We cook the ") + pair(5, "old dish", "new meal") + run(" today."));
  add("S/p1.docx", withBody(body));
  add("S/p2.docx", withBody(body));
  add("S/p3.docx", withBody(body));

  const byIns = await call("ws_docs_accept_changes", { path: "S/p1.docx", change_ids: ["6"] });
  assert.equal(byIns.success, true, JSON.stringify(byIns));
  assert.deepEqual(byIns.data.applied, ["5", "6"], "naming the insertion resolves the deletion too");
  assert.equal(byIns.data.changed, 2);
  assert.equal(byIns.data.version_label, "Crow: accept 2 changes");
  assert.equal(await markdown("S/p1.docx"), "We cook the new meal today.\n");
  assert.equal((await changes("S/p1.docx")).total, 0);

  const byDel = await call("ws_docs_accept_changes", { path: "S/p2.docx", change_ids: ["5"] });
  assert.equal(byDel.success, true, JSON.stringify(byDel));
  assert.deepEqual(byDel.data.applied, ["5", "6"], "naming the deletion resolves the insertion too");
  assert.equal(await markdown("S/p2.docx"), "We cook the new meal today.\n");

  const rejected = await call("ws_docs_reject_changes", { path: "S/p3.docx", change_ids: ["5"] });
  assert.equal(rejected.success, true, JSON.stringify(rejected));
  assert.deepEqual(rejected.data.applied, ["5", "6"]);
  assert.equal(await markdown("S/p3.docx"), "We cook the old dish today.\n");
});

test("a del/ins with the same ids but a different author or date is not a pair", async () => {
  const body = (opts) => para(run("We cook the ") + pair(5, "old dish", "new meal", opts) + run(" today."));
  add("S/p4.docx", withBody(body({ insAuthor: A })));
  const otherAuthor = await call("ws_docs_accept_changes", { path: "S/p4.docx", change_ids: ["5"] });
  assert.equal(otherAuthor.success, true, JSON.stringify(otherAuthor));
  assert.deepEqual(otherAuthor.data.applied, ["5"], "only the named deletion resolves");
  assert.equal(all(dom("S/p4.docx"), "ins").length, 1, "the other author's insertion is untouched");
  assert.deepEqual((await changes("S/p4.docx")).changes.map((c) => [c.id, c.author]), [["6", A]]);

  add("S/p5.docx", withBody(body({ insDate: "2026-02-02T02:02:02Z" })));
  const otherDate = await call("ws_docs_accept_changes", { path: "S/p5.docx", change_ids: ["5"] });
  assert.equal(otherDate.success, true, JSON.stringify(otherDate));
  assert.deepEqual(otherDate.data.applied, ["5"], "a different date is a different edit");
  assert.equal(all(dom("S/p5.docx"), "ins").length, 1);

  // the other half of a non-pair is still own work: naming it resolves it on its own
  const insAlone = await call("ws_docs_accept_changes", { path: "S/p5.docx", change_ids: ["6"] });
  assert.equal(insAlone.success, true, JSON.stringify(insAlone));
  assert.deepEqual(insAlone.data.applied, ["6"]);
});

// ---- headers and footers ---------------------------------------------------------------------------------

test("a bot's tracked change in a header part is listed with its part and resolved by pointing at it", async () => {
  const { bytes, parts } = withParts(para(run("Body text.")), { header: para(run("Header text.")) });
  add("S/x1.docx", bytes);
  const label = labelOf(parts.header);
  const bot = BOT("Crow Bot");
  const proposed = await callAs("ws_docs_propose_edits", { path: "S/x1.docx", edits: [{ find: "Header text", replace: "Header words" }] }, bot);
  assert.equal(proposed.success, true, JSON.stringify(proposed));
  const l = await changes("S/x1.docx");
  assert.equal(l.total, 2);
  assert.deepEqual(l.changes.map((c) => [c.id, c.type, c.part, c.author]), [
    ["1", "delete", label, "Crow Bot (bot)"],
    ["2", "insert", label, "Crow Bot (bot)"],
  ]);
  assert.deepEqual(l.unsupported, []);

  const putsBefore = puts();
  const r = await callAs("ws_docs_accept_changes", { path: "S/x1.docx", change_ids: ["1"] }, bot);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1", "2"]);
  assert.equal(r.data.changed, 2);
  assert.equal(puts() - putsBefore, 1, "one version for a change outside the body");
  const h = dom("S/x1.docx", parts.header);
  assert.equal(all(h, "ins").length + all(h, "del").length, 0, "the header change is gone");
  assert.equal(all(h, "delText").length, 0);
  assert.equal(texts(h, "t"), "Header words.");
  assert.equal(await markdown("S/x1.docx"), "Body text.\n", "the body is untouched");
  assert.equal((await changes("S/x1.docx")).total, 0);
});

test("reject-all restores a footer proposal to exactly the text it had", async () => {
  const { bytes, parts } = withParts(para(run("Body text.")), { footer: para(run("Page ")) + para(run("Footer text.")) });
  add("S/x2.docx", bytes);
  const label = labelOf(parts.footer);
  const proposed = await call("ws_docs_propose_edits", { path: "S/x2.docx", edits: [{ find: "Footer text", replace: "Footer words" }] });
  assert.equal(proposed.success, true, JSON.stringify(proposed));
  const l = await changes("S/x2.docx");
  assert.deepEqual(l.changes.map((c) => [c.id, c.type, c.part]), [["1", "delete", label], ["2", "insert", label]]);

  const r = await call("ws_docs_reject_changes", { path: "S/x2.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1", "2"]);
  assert.equal(r.data.version_label, "Crow: reject 2 changes");
  const f = dom("S/x2.docx", parts.footer);
  assert.equal(all(f, "ins").length + all(f, "del").length, 0, "nothing tracked is left in the footer");
  assert.equal(all(f, "delText").length, 0);
  assert.equal(all(f, "t").map((t) => t.textContent).join(""), "Page Footer text.", "the footer text is exactly what it was");
  assert.equal((await changes("S/x2.docx")).total, 0);
});

test("a person's change in a footer part is skipped under 'all', and Crow's body change still resolves", async () => {
  const { bytes, parts } = withParts(
    para(run("Keep ") + ins(1, "mine ") + run("tail")),
    { footer: para(run("Foot ") + ins(2, "theirs ", { author: A })) });
  add("S/x3.docx", bytes);
  const r = await call("ws_docs_accept_changes", { path: "S/x3.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["1"]);
  assert.deepEqual(r.data.skipped, [{ id: "2", reason: "not_your_change" }]);
  assert.equal(r.data.changed, 1);
  const f = dom("S/x3.docx", parts.footer);
  assert.equal(all(f, "ins").length, 1, "the person's footer change is still there for them to decide");
  assert.equal(await markdown("S/x3.docx"), "Keep mine tail\n");
  const left = await changes("S/x3.docx");
  assert.equal(left.total, 1);
  assert.deepEqual([left.changes[0].id, left.changes[0].author, left.changes[0].part], ["2", A, labelOf(parts.footer)]);
});

test("has_tracked_changes is true when the only pending change is in a footer part", async () => {
  const { bytes, parts } = withParts(para(run("Body text.")), { footer: para(run("Foot ") + del(7, "gone")) });
  add("S/x4.docx", bytes);
  assert.equal((await call("ws_docs_read", { path: "S/x4.docx" })).data.has_tracked_changes, true);
  assert.equal((await call("ws_drive_read_file", { path: "S/x4.docx" })).data.has_tracked_changes, true);
  const l = await changes("S/x4.docx");
  assert.equal(l.total, 1);
  assert.deepEqual([l.changes[0].id, l.changes[0].part], ["7", labelOf(parts.footer)]);
  const r = await call("ws_docs_accept_changes", { path: "S/x4.docx", change_ids: ["7"] });
  assert.equal(r.success, true, JSON.stringify(r));
  const f = dom("S/x4.docx", parts.footer);
  assert.equal(all(f, "t").map((t) => t.textContent).join(""), "Foot ", "accepting a footer deletion drops the deleted text");
});

test("propose_edits' ids stay unique across parts, so one call resolves body and header changes together", async () => {
  const { bytes, parts } = withParts(para(run("Body text.")), { header: para(run("Header text.")) });
  add("S/x5.docx", bytes);
  const inHeader = await call("ws_docs_propose_edits", { path: "S/x5.docx", edits: [{ find: "Header text", replace: "Header words" }] });
  assert.equal(inHeader.success, true, JSON.stringify(inHeader));
  assert.deepEqual(inHeader.data.results[0].change_ids, ["1", "2"]);
  const inBody = await call("ws_docs_propose_edits", { path: "S/x5.docx", edits: [{ find: "Body text", replace: "Body words" }] });
  assert.equal(inBody.success, true, JSON.stringify(inBody));
  assert.deepEqual(inBody.data.results[0].change_ids, ["3", "4"], "the body proposal continues past the header's ids");
  const l = await changes("S/x5.docx");
  assert.deepEqual(l.changes.map((c) => [c.id, c.part]), [
    ["3", "body"], ["4", "body"],
    ["1", labelOf(parts.header)], ["2", labelOf(parts.header)],
  ]);
  assert.equal(new Set(l.changes.map((c) => c.id)).size, 4, "no id is used twice across parts");

  const putsBefore = puts(), versions = versionsOf("S/x5.docx");
  const r = await call("ws_docs_accept_changes", { path: "S/x5.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.deepEqual(r.data.applied, ["3", "4", "1", "2"], "body first, then the header, all in one call");
  assert.equal(r.data.changed, 4);
  assert.equal(puts() - putsBefore, 1, "one version for a call that reaches two parts");
  assert.equal(versionsOf("S/x5.docx") - versions, 1);
  assert.equal(r.data.version_label, "Crow: accept 4 changes");
  assert.equal(await markdown("S/x5.docx"), "Body words.\n");
  const h = dom("S/x5.docx", parts.header);
  assert.equal(all(h, "t").map((t) => t.textContent).join(""), "Header words.");
  assert.equal((await changes("S/x5.docx")).total, 0);
});

// ---- the version, and when nothing is written --------------------------------------------------------

test("the version label says '1 change' for one and 'changes' for more", async () => {
  add("S/v3.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const accepted = await call("ws_docs_accept_changes", { path: "S/v3.docx", change_ids: ["5"] });
  assert.equal(accepted.success, true, JSON.stringify(accepted));
  assert.equal(accepted.data.changed, 1);
  assert.equal(accepted.data.version_label, "Crow: accept 1 change");
  assert.equal(fake.versionsOf("S/v3.docx").at(-1).label, "Crow: accept 1 change");

  add("S/v4.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const rejected = await call("ws_docs_reject_changes", { path: "S/v4.docx", all: true });
  assert.equal(rejected.success, true, JSON.stringify(rejected));
  assert.equal(rejected.data.changed, 1);
  assert.equal(rejected.data.version_label, "Crow: reject 1 change");
  assert.equal(fake.versionsOf("S/v4.docx").at(-1).label, "Crow: reject 1 change");
});

test("one version per call with its own label; nothing is written when nothing applies", async () => {
  add("S/v1.docx", withBody(para(run("We cook the ") + pair(5, "old dish", "new meal") + run(" today."))));
  const putsBefore = puts(), versions = versionsOf("S/v1.docx");
  const r = await call("ws_docs_reject_changes", { path: "S/v1.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(puts() - putsBefore, 1, "one PUT");
  assert.equal(versionsOf("S/v1.docx") - versions, 1, "one Nextcloud version");
  assert.equal(r.data.version_label, "Crow: reject 2 changes");
  assert.equal(fake.versionsOf("S/v1.docx").at(-1).label, "Crow: reject 2 changes");
  assert.match(r.data.version_id, /^v1\./);
  assert.equal(await markdown("S/v1.docx"), "We cook the old dish today.\n");

  // a document whose only changes are a person's: nothing applied, no version
  add("S/v2.docx", withBody(para(run("Keep ") + ins(2, "theirs ", { author: A }) + run("tail"))));
  const puts2 = puts(), versions2 = versionsOf("S/v2.docx");
  const none = await call("ws_docs_reject_changes", { path: "S/v2.docx", all: true });
  assert.equal(none.success, true, JSON.stringify(none));
  assert.equal(none.data.changed, 0);
  assert.deepEqual(none.data.applied, []);
  assert.equal(none.data.version_id, null);
  assert.equal(puts() - puts2, 0);
  assert.equal(versionsOf("S/v2.docx"), versions2);

  // and the undo of a resolve puts the tracked changes back
  const undone = await call("ws_undo_last_change", { path: "S/v1.docx", version_id: r.data.version_id });
  assert.equal(undone.success, true, JSON.stringify(undone));
  assert.equal((await changes("S/v1.docx")).total, 2);
});

// ---- refusals that come from the write protocol ------------------------------------------------------

test("a .docx open in the editor is refused exactly as propose_edits refuses it", async () => {
  add("S/w1.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  fake.openInEditor("S/w1.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  const before = Buffer.from(bytesOf("S/w1.docx"));
  const putsBefore = puts(), versions = versionsOf("S/w1.docx");
  const r = await call("ws_docs_accept_changes", { path: "S/w1.docx", all: true });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "open_in_editor");
  assert.deepEqual(r.data.open_by, ["Casey"]);
  assert.equal(r.data.can_proceed, true);
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/w1.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/w1.docx")), 0);
});

test("an internal check failure aborts the call: internal_check_failed and nothing written", async () => {
  const { testHook } = await import("../bundles/workspace/server/ooxml/docx-propose.js");
  add("S/w2.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const before = Buffer.from(bytesOf("S/w2.docx"));
  const putsBefore = puts(), versions = versionsOf("S/w2.docx");
  testHook.failInternalCheck = true;
  let r;
  try { r = await call("ws_docs_reject_changes", { path: "S/w2.docx", all: true }); }
  finally { testHook.failInternalCheck = false; }
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "internal_check_failed");
  assert.equal(r.error, INTERNAL);
  assert.equal(puts() - putsBefore, 0);
  assert.equal(versionsOf("S/w2.docx"), versions);
  assert.equal(Buffer.compare(before, bytesOf("S/w2.docx")), 0);
});

test("a non-docx path is refused with wrong_type, and only the main part is rewritten", async () => {
  fake.addFile("S/w3.txt", Buffer.from("plain text"));
  assert.equal((await call("ws_docs_accept_changes", { path: "S/w3.txt", all: true })).code, "wrong_type");
  add("S/w4.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  const before = Buffer.from(bytesOf("S/w4.docx"));
  const r = await call("ws_docs_accept_changes", { path: "S/w4.docx", all: true });
  assert.equal(r.success, true, JSON.stringify(r));
  const a = unzipSync(new Uint8Array(before)), b = unzipSync(new Uint8Array(bytesOf("S/w4.docx")));
  const changedParts = Object.keys(a).filter((n) => !b[n] || Buffer.compare(Buffer.from(a[n]), Buffer.from(b[n])) !== 0);
  assert.deepEqual(changedParts, ["word/document.xml"]);
});

// ---- the three carry-overs from the reader -----------------------------------------------------------

test("carry-over: nested_in carries the {type, id} of the change it sits in", async () => {
  add("S/c1.docx", withBody(para(run("keep") + nested(1, 2) + run(" tail"))));
  const r = await changes("S/c1.docx");
  assert.equal(r.total, 2);
  assert.equal(Object.hasOwn(r.changes[0], "nested_in"), false);
  assert.deepEqual(r.changes[1].nested_in, { type: "insert", id: "1" });
});

test("carry-over: a table-row change is counted under unsupported as row_change", async () => {
  const rowChange = (id, name) => `<w:${name} w:id="${id}" w:author="${A}" w:date="${DATE}"/>`;
  add("S/c2.docx", withBody(
    `<w:tbl><w:tr><w:trPr>${rowChange(21, "ins")}${rowChange(22, "del")}</w:trPr><w:tc><w:p>${run("cell")}</w:p></w:tc></w:tr></w:tbl>`
    + para(run("After the table."))));
  const r = await changes("S/c2.docx");
  assert.equal(r.total, 0, "a row change is never listed as an insert or a delete");
  assert.deepEqual(r.unsupported, [{ kind: "row_change", count: 2 }]);
});

test("carry-over: ws_drive_read_file reports has_tracked_changes for a .docx, false and true", async () => {
  add("S/c3.docx", withBody(para(run("Keep ") + ins(5, "added ") + run("tail"))));
  assert.equal((await call("ws_drive_read_file", { path: "S/c3.docx" })).data.has_tracked_changes, true);
  add("S/c4.docx", readFileSync(RICH));
  const clean = (await call("ws_drive_read_file", { path: "S/c4.docx" })).data;
  assert.equal(clean.has_tracked_changes, false);
  assert.match(clean.text, /Recetas de la semana/);
  const txt = await call("ws_drive_upload_file", { folder: "S", name: "c5.txt", text: "plain text" });
  assert.equal(txt.success, true, JSON.stringify(txt));
  assert.equal(Object.hasOwn((await call("ws_drive_read_file", { path: "S/c5.txt" })).data, "has_tracked_changes"), false, "only a .docx carries the flag");
});

// ---- the registered surface --------------------------------------------------------------------------

test("both tools are registered with the approved descriptions and the one-of-three schema", async () => {
  const tools = (await client.listTools()).tools;
  const accept = tools.find((t) => t.name === "ws_docs_accept_changes");
  const reject = tools.find((t) => t.name === "ws_docs_reject_changes");
  assert.ok(accept, "ws_docs_accept_changes is registered");
  assert.ok(reject, "ws_docs_reject_changes is registered");
  assert.equal(accept.description, "Accept your own tracked changes in a .docx (insertions stay, deletions go). Give exactly one of change_ids, author or all. Only changes you made can be resolved; others are listed as skipped.");
  assert.equal(reject.description, "Reject your own tracked changes in a .docx (insertions go, deletions come back). Give exactly one of change_ids, author or all. Only changes you made can be resolved; others are listed as skipped.");
  for (const t of [accept, reject]) {
    assert.ok(t.description.length <= 1024, t.name);
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ["all", "author", "change_ids", "file_id", "if_open", "path"]);
    assert.equal(t.inputSchema.properties.change_ids.type, "array", t.name);
    assert.equal(t.inputSchema.properties.all.type, "boolean", t.name);
    assert.equal(Object.hasOwn(t.inputSchema.properties, "wait_s"), false, "the input is the design's {path, change_ids?, author?, all?, if_open?}");
  }
});