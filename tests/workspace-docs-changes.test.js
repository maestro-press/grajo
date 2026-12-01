/**
 * ws_docs_list_changes (read-only) and the reader's view of tracked changes.
 * Every fixture here is rich.docx's package with word/document.xml's body replaced: the root element,
 * its namespaces and the sectPr are the original ones.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { startFakeNextcloud } from "./helpers/workspace-fake-nextcloud.js";
import { connectWorkspace } from "./helpers/workspace-client.js";

const FIX = join(import.meta.dirname, "fixtures", "workspace");
const RICH = join(FIX, "rich.docx");
const A = "Reviewer A";
const B = "Crow Bot";
const DATE = "2026-01-02T03:04:05Z";
let fake, call, close;

const bytesOf = (p) => fake.node(p).bytes;
const puts = () => fake.calls.filter((c) => c.method === "PUT").length;
const add = (path, bytes) => fake.addFile(path, bytes, { owner: "admin" });

/** rich.docx with only the <w:body> content replaced by `paras` (the sectPr after it is kept). */
function withBody(paras) {
  const files = unzipSync(new Uint8Array(readFileSync(RICH)));
  const xml = strFromU8(files["word/document.xml"]);
  const open = xml.indexOf("<w:body>") + "<w:body>".length;
  const sect = xml.indexOf("<w:sectPr");
  files["word/document.xml"] = strToU8(xml.slice(0, open) + paras + xml.slice(sect));
  return Buffer.from(zipSync(files));
}

/** rich.docx with `paras` as the body plus one header and/or footer part holding the given paragraphs. */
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
  let n = Math.max(0, ...Array.from(rels.matchAll(/Id="rId(\d+)"/g), (m) => Number(m[1])));
  for (const [kind, root, rel, contentType, content] of [["header", "w:hdr", HEADER_REL, CT_HEADER, header], ["footer", "w:ftr", FOOTER_REL, CT_FOOTER, footer]]) {
    if (content === undefined) continue;
    n += 1;
    const name = `word/${kind}${n}.xml`;
    files[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<${root} xmlns:w="${W_NS}">${content}</${root}>`);
    rels = appendChild(rels, `<Relationship Id="rId${n}" Type="${rel}" Target="${kind}${n}.xml"/>`);
    ct = ct.replace("</Types>", `<Override PartName="/${name}" ContentType="${contentType}"></Types>`);
  }
  files["word/_rels/document.xml.rels"] = strToU8(rels);
  files["[Content_Types].xml"] = strToU8(ct);
  return Buffer.from(zipSync(files));
}
const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const HEADER_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header";
const FOOTER_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer";
const CT_HEADER = "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml";
const CT_FOOTER = "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml";
const run = (text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const ins = (id, text, { author = A, date = DATE } = {}) => `<w:ins w:id="${id}" w:author="${author}" w:date="${date}"><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:ins>`;
const del = (id, text, { author = A, date = DATE } = {}) => `<w:del w:id="${id}" w:author="${author}" w:date="${date}"><w:r><w:delText xml:space="preserve">${text}</w:delText></w:r></w:del>`;
const delTwoRuns = (id, first, second) => `<w:del w:id="${id}" w:author="${A}" w:date="${DATE}"><w:r><w:delText xml:space="preserve">${first}</w:delText></w:r><w:r><w:delText>${second}</w:delText></w:r></w:del>`;
const para = (inner) => `<w:p>${inner}</w:p>`;
const RICH_MARKDOWN = "# Recetas de la semana\n\n**Tacos al ***pastor* con piña y jalapeño.\n\n## Ingredientes\n\n- Tortillas\n- Cebolla\n- Cilantro\n\n## Pasos\n\n1. Marinar la carne\n1. Asar\n1. Servir\n\n| Día | Plato |\n| --- | --- |\n| Jueves | Tacos |\n\nTab\tseparated text and a line  \nbreak here.\n\n# Notas\n\nÚltima línea antes del final.\n";

before(async () => { fake = await startFakeNextcloud(); fake.addFolder("S", { owner: "admin" }); ({ call, close } = await connectWorkspace(fake)); });
after(async () => { await close(); fake.close(); });

test("an insertion and a deletion are listed with id, type, author, date, text, paragraph_index and context", async () => {
  add("S/c1.docx", withBody(para(`${run("Keep ")}${ins(7, "added words")}${del(8, "removed words", { author: B })}${run(" tail")}`)));
  const r = await call("ws_docs_list_changes", { path: "S/c1.docx" });
  assert.equal(r.success, true);
  assert.equal(r.data.path, "S/c1.docx");
  assert.equal(r.data.total, 2);
  assert.deepEqual(r.data.unsupported, []);
  assert.deepEqual(r.data.changes, [
    { id: "7", type: "insert", author: A, date: DATE, text: "added words", paragraph_index: 0, context: "Keep added wordsremoved words tail" },
    { id: "8", type: "delete", author: B, date: DATE, text: "removed words", paragraph_index: 0, context: "Keep added wordsremoved words tail" },
  ]);
});

test("a deletion spanning two runs is one change whose text is the concatenation", async () => {
  add("S/c2.docx", withBody(para(`${run("Head ")}${delTwoRuns(9, "first half ", "second half")}`)));
  const r = await call("ws_docs_list_changes", { path: "S/c2.docx" });
  assert.equal(r.data.total, 1);
  assert.equal(r.data.changes.length, 1);
  assert.equal(r.data.changes[0].id, "9");
  assert.equal(r.data.changes[0].type, "delete");
  assert.equal(r.data.changes[0].text, "first half second half");
});

test("a change inside a table cell is found, and paragraph_index counts table paragraphs in document order", async () => {
  add("S/c3.docx", withBody(
    para(run("Before the table."))
    + `<w:tbl><w:tr><w:tc><w:p>${run("Cell one.")}</w:p></w:tc><w:tc><w:p>${run("Cell ")}${ins(11, "added in cell")}</w:p></w:tc></w:tr></w:tbl>`
    + para(run("After the table."))));
  const r = await call("ws_docs_list_changes", { path: "S/c3.docx" });
  assert.equal(r.data.total, 1);
  assert.equal(r.data.changes[0].id, "11");
  assert.equal(r.data.changes[0].type, "insert");
  assert.equal(r.data.changes[0].paragraph_index, 2, "paragraph 0 is before the table, 1 the first cell, 2 the second");
  assert.equal(r.data.changes[0].context, "Cell added in cell");
});

test("formatting, move and paragraph-mark changes are reported as unsupported and never listed", async () => {
  const pPrChanged = (id) => `<w:pPr><w:pPrChange w:id="${id}" w:author="${A}" w:date="${DATE}"><w:pPr/></w:pPrChange></w:pPr>`;
  add("S/c4.docx", withBody(
    `<w:p><w:pPr><w:rPr><w:ins w:id="10" w:author="${A}" w:date="${DATE}"/></w:rPr>${pPrChanged(11)}</w:pPr>`
    + `<w:r><w:rPr><w:b/><w:rPrChange w:id="12" w:author="${A}" w:date="${DATE}"><w:rPr><w:b/></w:rPr></w:rPrChange></w:rPr><w:t>Formatted run.</w:t></w:r></w:p>`
    + `<w:p><w:pPr><w:rPr><w:del w:id="13" w:author="${A}" w:date="${DATE}"/></w:rPr></w:pPr>${run("Second paragraph.")}</w:p>`
    + para(`<w:moveFrom w:id="14" w:author="${A}" w:date="${DATE}"><w:r><w:t>moved out</w:t></w:r></w:moveFrom><w:moveTo w:id="15" w:author="${A}" w:date="${DATE}"><w:r><w:t>moved in</w:t></w:r></w:moveTo>`)));
  const r = await call("ws_docs_list_changes", { path: "S/c4.docx" });
  assert.equal(r.data.total, 0);
  assert.deepEqual(r.data.changes, []);
  assert.deepEqual(r.data.unsupported, [
    { kind: "rPrChange", count: 1 },
    { kind: "pPrChange", count: 1 },
    { kind: "moveFrom", count: 1 },
    { kind: "moveTo", count: 1 },
    { kind: "paragraph_mark", count: 2 },
  ]);
});

test("a document with no tracked changes lists nothing, and reads exactly as it did before", async () => {
  add("S/c5.docx", readFileSync(RICH));
  const r = await call("ws_docs_list_changes", { path: "S/c5.docx" });
  assert.deepEqual({ total: r.data.total, changes: r.data.changes, unsupported: r.data.unsupported }, { total: 0, changes: [], unsupported: [] });
  const md = (await call("ws_docs_read", { path: "S/c5.docx" })).data.markdown;
  assert.equal(md, RICH_MARKDOWN);
  assert.doesNotMatch(md, /~~/);
});

test("author, type and limit filter the list; total counts every match before the limit", async () => {
  add("S/c6.docx", withBody(para(`${run("Start ")}${ins(1, "one")}${ins(2, "two")}${ins(3, "three", { author: B })}${del(4, "gone", { author: B })}${run(" end")}`)));
  const ids = async (args) => (await call("ws_docs_list_changes", { path: "S/c6.docx", ...args })).data;
  const all = await ids({});
  assert.equal(all.total, 4);
  assert.deepEqual(all.changes.map((c) => c.id), ["1", "2", "3", "4"]);
  const byAuthor = await ids({ author: A });
  assert.equal(byAuthor.total, 2);
  assert.deepEqual(byAuthor.changes.map((c) => c.id), ["1", "2"]);
  const byType = await ids({ type: "delete" });
  assert.equal(byType.total, 1);
  assert.deepEqual(byType.changes.map((c) => [c.id, c.type]), [["4", "delete"]]);
  const both = await ids({ author: B, type: "insert" });
  assert.equal(both.total, 1);
  assert.deepEqual(both.changes.map((c) => c.id), ["3"]);
  const capped = await ids({ limit: 2 });
  assert.equal(capped.total, 4, "total is never capped");
  assert.deepEqual(capped.changes.map((c) => c.id), ["1", "2"]);
  const cappedFiltered = await ids({ author: B, limit: 1 });
  assert.equal(cappedFiltered.total, 2);
  assert.equal(cappedFiltered.changes.length, 1);
  assert.equal((await ids({ author: "Nobody" })).total, 0);
});

test("ws_docs_find_replace says how many tracked changes the document still carries, and says nothing when there are none", async () => {
  add("S/c7.docx", withBody(para(`${run("Keep ")}${ins(7, "added")}${del(8, "removed")}${run(" tail")}`)));
  const r = await call("ws_docs_find_replace", { path: "S/c7.docx", find: "Keep", replace: "Hold" });
  assert.equal(r.data.tracked_changes_pending, 2);
  assert.equal((await call("ws_docs_list_changes", { path: "S/c7.docx" })).data.total, 2, "the untracked replace left the changes alone");
  add("S/c7-clean.docx", readFileSync(RICH));
  const clean = await call("ws_docs_find_replace", { path: "S/c7-clean.docx", find: "Cebolla", replace: "Cebollín" });
  assert.equal(clean.data.total_changes, 1);
  assert.equal(Object.hasOwn(clean.data, "tracked_changes_pending"), false);
});

test("the reader shows deleted text as ~~text~~, insertions as plain text, and other paragraphs unchanged", async () => {
  add("S/c8.docx", withBody(
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${run("Title")}</w:p>`
    + para(run("Plain paragraph text."))
    + para(`${run("Keep ")}${ins(7, "added words")}${del(8, "removed words")}${run(" tail")}`)));
  const md = (await call("ws_docs_read", { path: "S/c8.docx" })).data.markdown;
  assert.equal(md, "# Title\n\nPlain paragraph text.\n\nKeep added words~~removed words~~ tail\n");
  assert.deepEqual((await call("ws_docs_get_structure", { path: "S/c8.docx" })).data.headings.map((h) => [h.level, h.text]), [[1, "Title"]]);
  // matching still ignores deletions: a word that only exists inside a w:del is not found
  const gone = await call("ws_docs_find_replace", { path: "S/c8.docx", find: "removed", replace: "x" });
  assert.equal(gone.data.total_changes, 0);
  // an inserted word is part of the final view, so it is found as before
  const added = await call("ws_docs_find_replace", { path: "S/c8.docx", find: "added words", replace: "new words" });
  assert.equal(added.data.total_changes, 1);
});

test("the tool is read-only: no PUT, and a non-docx path is refused with wrong_type", async () => {
  add("S/c9.docx", withBody(para(`${run("Head ")}${ins(1, "one")}${del(2, "two")}`)));
  const before = bytesOf("S/c9.docx");
  const versions = fake.versionsOf("S/c9.docx").length;
  const putsBefore = puts();
  assert.equal((await call("ws_docs_list_changes", { path: "S/c9.docx" })).data.total, 2);
  assert.equal(puts() - putsBefore, 0, "listing never writes");
  assert.equal(fake.versionsOf("S/c9.docx").length, versions);
  assert.equal(Buffer.compare(before, bytesOf("S/c9.docx")), 0);
  fake.addFile("S/c9.txt", Buffer.from("plain text"));
  assert.equal((await call("ws_docs_list_changes", { path: "S/c9.txt" })).code, "wrong_type");
});

test("a pending change in a header part is counted by find_replace, and the list names header/footer changes as unsupported", async () => {
  add("S/f1.docx", withParts(para(run("Body text.")), { header: para(`${run("Note ")}${ins(21, "Draft")}`) }));
  const r = await call("ws_docs_find_replace", { path: "S/f1.docx", find: "Draft", replace: "Final" });
  assert.equal(r.data.total_changes, 1, "a header paragraph is edited like a body one");
  assert.equal(r.data.tracked_changes_pending, 1);
  assert.equal((await call("ws_docs_read", { path: "S/f1.docx" })).data.has_tracked_changes, true);
  const l = await call("ws_docs_list_changes", { path: "S/f1.docx" });
  assert.equal(l.data.total, 0, "the list scans the body only");
  assert.deepEqual(l.data.unsupported, [{ kind: "headers_footers", count: 1 }]);
});

test("header and footer parts are counted, and headers_footers is the last unsupported entry", async () => {
  add("S/f2.docx", withParts(
    `<w:p><w:pPr><w:pPrChange w:id="20" w:author="${A}" w:date="${DATE}"><w:pPr/></w:pPrChange></w:pPr>${run("Body text.")}</w:p>`,
    { header: para(`${run("Head ")}${ins(22, "one")}`), footer: para(`${run("Foot ")}${del(23, "two")}`) }));
  const r = await call("ws_docs_find_replace", { path: "S/f2.docx", find: "Foot", replace: "Base" });
  assert.equal(r.data.tracked_changes_pending, 2);
  const l = await call("ws_docs_list_changes", { path: "S/f2.docx" });
  assert.equal(l.data.total, 0);
  assert.deepEqual(l.data.unsupported, [{ kind: "pPrChange", count: 1 }, { kind: "headers_footers", count: 2 }]);
});

test("an insertion wrapping a deletion is listed as two changes; the inner one names the insertion it sits in", async () => {
  add("S/n1.docx", withBody(para(`${run("keep ")}<w:ins w:id="1" w:author="${A}" w:date="${DATE}"><w:r><w:t xml:space="preserve">added </w:t></w:r><w:del w:id="2" w:author="${B}" w:date="${DATE}"><w:r><w:delText>gone</w:delText></w:r></w:del></w:ins>${run(" tail")}`)));
  const r = await call("ws_docs_list_changes", { path: "S/n1.docx" });
  assert.equal(r.data.total, 2);
  const [outer, inner] = r.data.changes;
  assert.equal(outer.id, "1");
  assert.equal(outer.type, "insert");
  assert.equal(outer.text, "added gone", "the insertion's text is its w:t and the w:delText inside it");
  assert.equal(Object.hasOwn(outer, "nested_in"), false);
  assert.equal(outer.context, "keep added gone tail");
  assert.equal(inner.id, "2");
  assert.equal(inner.type, "delete");
  assert.equal(inner.text, "gone");
  assert.equal(inner.nested_in, "1");
  assert.equal(inner.context, "keep added gone tail");
  const md = (await call("ws_docs_read", { path: "S/n1.docx" })).data.markdown;
  assert.equal(md, "keep added ~~gone~~ tail\n");
  const fr = await call("ws_docs_find_replace", { path: "S/n1.docx", find: "keep", replace: "hold" });
  assert.equal(fr.data.total_changes, 1);
  assert.equal(fr.data.tracked_changes_pending, 2);
});

test("a change inside a nested paragraph (a text box) is listed once, under that paragraph", async () => {
  add("S/n2.docx", withBody(para(`${run("Outer text.")}<w:r><w:pict><w:txbxContent><w:p>${run("Box ")}${ins(31, "inner")}</w:p></w:txbxContent></w:pict></w:r>`)));
  const r = await call("ws_docs_list_changes", { path: "S/n2.docx" });
  assert.equal(r.data.total, 1);
  assert.equal(r.data.changes[0].id, "31");
  assert.equal(r.data.changes[0].text, "inner");
  assert.equal(r.data.changes[0].paragraph_index, 1, "the text box paragraph is the second one in body order");
});

test("reads carry has_tracked_changes only when the document holds a pending change", async () => {
  const heading = (text) => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${run(text)}</w:p>`;
  add("S/t1.docx", withBody(heading("Part") + para(`${run("Keep ")}${ins(41, "added")}`)));
  assert.equal((await call("ws_docs_read", { path: "S/t1.docx" })).data.has_tracked_changes, true);
  assert.equal((await call("ws_docs_read_section", { path: "S/t1.docx", heading: "Part" })).data.has_tracked_changes, true);
  add("S/t2.docx", withBody(heading("Part") + para(run("Plain."))));
  assert.equal(Object.hasOwn((await call("ws_docs_read", { path: "S/t2.docx" })).data, "has_tracked_changes"), false);
  assert.equal(Object.hasOwn((await call("ws_docs_read_section", { path: "S/t2.docx", heading: "Part" })).data, "has_tracked_changes"), false);
});

test("a change with no w:id, w:author or w:date lists with empty strings", async () => {
  add("S/a1.docx", withBody(para(`${run("Keep ")}<w:ins><w:r><w:t>added</w:t></w:r></w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del>`)));
  const r = await call("ws_docs_list_changes", { path: "S/a1.docx" });
  assert.equal(r.data.total, 2);
  assert.deepEqual(r.data.changes.map((c) => [c.id, c.author, c.date]), [["", "", ""], ["", "", ""]]);
});

test("the tool is registered with a plain-English description and the pinned schema", async () => {
  const { client } = await connectWorkspace(fake);
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "ws_docs_list_changes");
    assert.ok(tool, "ws_docs_list_changes is registered");
    assert.ok(tool.description.startsWith("List the tracked changes (insertions and deletions) in a .docx"));
    assert.ok(tool.description.length <= 1024);
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["author", "file_id", "limit", "path", "type"]);
    assert.equal(tool.inputSchema.properties.limit.default, 500);
    assert.deepEqual(tool.inputSchema.properties.type.enum, ["insert", "delete"]);
    const tools = (await client.listTools()).tools;
    const DELETED = " Deleted text appears as ~~text~~ in reads and is not searchable by ws_docs_find_replace, so do not copy it into a find.";
    for (const name of ["ws_docs_read", "ws_docs_read_section", "ws_docs_list_changes"]) {
      const t = tools.find((x) => x.name === name);
      assert.ok(t.description.includes(DELETED), name);
      assert.ok(t.description.length <= 1024, name);
    }
    assert.ok(tool.description.includes(" A change is identified by type plus id."));
  } finally { await client.close(); }
});