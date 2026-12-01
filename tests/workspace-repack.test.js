/**
 * Desktop Word refuses .docx/.xlsx/.pptx files saved by ONLYOFFICE 9.4 ("unreadable content", and its recovery
 * fails): ONLYOFFICE stores `[Content_Types].xml` and `_rels/.rels` uncompressed and stamps every central-directory
 * entry "made by 0.0" (MS-DOS, zip 0.0). Two real ONLYOFFICE-saved samples live in tests/fixtures/workspace-word/.
 * This pins the three layers of the fix: the container reader/rewriter, the close-time hook that runs it once per
 * (file, etag) through the write protocol, and Crow's own writers (docx/xlsx/pptx saves always standard).
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { unzipSync, zipSync, strToU8 } from "fflate";
import { startFakeNextcloud } from "./helpers/workspace-fake-nextcloud.js";
import { connectWorkspace } from "./helpers/workspace-client.js";
import { assertOnlyPartsChanged, partText } from "./helpers/ooxml-assert.js";
import { needsRepack, repack, readCentralDirectory, STANDARD_ATTRS } from "../bundles/workspace/server/ooxml/repack.js";
import { OoxmlPackage, ZIP_LIMITS, assertPackageLimits, INFLATE_STATS, resetInflateStats } from "../bundles/workspace/server/ooxml/zip.js";
import { REPACK_PER_TICK_MAX, beginRepackTick, repackOnClose, repackStats, resetRepackStats } from "../bundles/workspace/server/queue/word-repack.js";
import { checkCommentIds, repairCommentIds } from "../bundles/workspace/server/ooxml/comment-ids.js";
import { openDocx } from "../bundles/workspace/server/ooxml/docx-model.js";
import { toMarkdown } from "../bundles/workspace/server/ooxml/docx-read.js";

const WORD = join(import.meta.dirname, "fixtures", "workspace-word");
const FIX = join(import.meta.dirname, "fixtures", "workspace");
const ROOT = join(import.meta.dirname, "..");
const OO_DOCX = join(WORD, "onlyoffice-saved.docx");
const OO_COMMENTS = join(WORD, "onlyoffice-saved-comments.docx");
const LABEL = "Crow: made Word-compatible";

/**
 * ONLYOFFICE-style container from a standard package: `[Content_Types].xml` and `_rels/.rels` STORED, and every
 * central-directory entry "made by" host 0 version 0 with the internal "text" bit — exactly what the two real
 * fixtures show. (fflate always stamps 20/3-style records, so the made-by field is patched in the raw directory.)
 */
function onlyOfficeStyle(bytes) {
  const files = unzipSync(new Uint8Array(bytes));
  const order = Object.keys(files);
  const stored = new Set(["[Content_Types].xml", "_rels/.rels"].filter((n) => order.includes(n)));
  const data = Object.create(null);
  for (const n of order) data[n] = [files[n], { level: stored.has(n) ? 0 : 6 }];
  const out = Buffer.from(zipSync(data));
  const dir = readCentralDirectory(out);
  let eocd = out.length - 22;
  while (out.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  let p = out.readUInt32LE(eocd + 16);
  for (const e of dir) {
    out.writeUInt16LE(0, p + 4); // "version made by" 0.0 = MS-DOS host, zip version 0
    if (!stored.has(e.name)) out.writeUInt16LE(1, p + 36); // the "text" attribute bit ONLYOFFICE sets
    p += 46 + out.readUInt16LE(p + 28) + out.readUInt16LE(p + 30) + out.readUInt16LE(p + 32);
  }
  return out;
}

const names = (bytes) => Object.keys(unzipSync(new Uint8Array(bytes)));
const dirOf = (bytes) => readCentralDirectory(new Uint8Array(bytes));

let fake, call, close, home, db, getConfig, Q, W;
before(async () => {
  fake = await startFakeNextcloud(); fake.addFolder("S", { owner: "admin" });
  ({ call, close, home } = await connectWorkspace(fake));
  const dbPath = join(home, "data", "crow.db");
  execFileSync(process.execPath, [join(ROOT, "scripts", "init-db.js")], { cwd: ROOT, env: { ...process.env, CROW_HOME: home, CROW_DATA_DIR: join(home, "data"), CROW_DB_PATH: dbPath, CROW_DISABLE_NOSTR: "1", CROW_DISABLE_INSTANCE_SYNC: "1" }, stdio: "pipe" });
  db = await (await import("../bundles/workspace/server/db.js")).openWorkspaceDb(dbPath);
  Q = await import("../bundles/workspace/server/queue/store.js");
  W = await import("../bundles/workspace/server/queue/worker.js");
  ({ getConfig } = await import("../bundles/workspace/server/config.js"));
});
after(async () => { await close(); fake.close(); });

const tick = () => W.makeTick({ db, getConfig, clock: { now: () => Date.now(), sleep: async () => {} } })();
const closeSession = (path, key) => { fake.node(path).lock = null; fake.state.sessions.delete(key); };
const putsTo = (path) => fake.calls.filter((c) => c.method === "PUT" && decodeURIComponent(c.url).endsWith(path)).length;
const versionLabels = (path) => fake.versionsOf(path).map((v) => String(v.label || "").replace(/&quot;/g, '"').replace(/&amp;/g, "&")).filter(Boolean);
const envPath = () => join(home, "bundles", "workspace", ".env");
const BASE_ENV = "WORKSPACE_BOOTSTRAP_DONE=1\nWORKSPACE_PUBLIC_HOST=crow.test\nWORKSPACE_BOT_APP_PASSWORD=pw-secret-123\nWORKSPACE_ONLYOFFICE_JWT_SECRET=jwt\n";
beforeEach(() => { writeFileSync(envPath(), BASE_ENV, { mode: 0o600 }); });

const PUT_TEXT = { find: "End of paragraph.", replace: "End of section." };

/** The plugin applied a change live and acknowledged it: the file has work (applied_live, unverified) with no queued write. */
async function liveApplied(path) {
  const n = fake.node(path);
  const row = await Q.enqueue(db, { fileId: n.fileId, path, tool: "ws_docs_find_replace", args: { path, ...PUT_TEXT }, precondition: null });
  assert.equal(await Q.cas(db, row.id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin" }), true);
  assert.equal(await Q.cas(db, row.id, "claimed_live", "applied_live", {}), true);
  return row;
}

// ---- the container -----------------------------------------------------------------------------------

test("needsRepack: true for both ONLYOFFICE-saved samples, false for a repacked file and for a Crow-written docx", () => {
  for (const f of [OO_DOCX, OO_COMMENTS]) {
    const bytes = readFileSync(f);
    assert.equal(needsRepack(bytes), true, `${f} is an ONLYOFFICE container`);
    assert.equal(needsRepack(repack(bytes)), false);
  }
  const crow = Buffer.from(openDocx(readFileSync(join(FIX, "oo-rich.docx"))).pkg.save());
  assert.equal(needsRepack(crow), false, "a Crow save is already standard");
  assert.equal(needsRepack(Buffer.from("not a zip")), false, "not a zip: nothing is known to be wrong");
  assert.equal(needsRepack(Buffer.alloc(0)), false);
});

test("needsRepack catches each half of the ONLYOFFICE container on its own", () => {
  const standard = Buffer.from(openDocx(readFileSync(join(FIX, "rich.docx"))).pkg.save());
  const storedOnly = onlyOfficeStyle(standard);
  assert.equal(needsRepack(storedOnly), true);
  // a STORED .xml on its own, with standard made-by fields
  const stored = Buffer.from(zipSync({ "[Content_Types].xml": [unzipSync(new Uint8Array(standard))["[Content_Types].xml"], { level: 0 }], "word/document.xml": unzipSync(new Uint8Array(standard))["word/document.xml"] }, { os: 3, attrs: STANDARD_ATTRS }));
  assert.equal(needsRepack(stored), true, "a stored .xml part alone is enough");
});

test("repack keeps every part's bytes, puts [Content_Types].xml first, and stamps the standard attributes", () => {
  for (const f of [OO_DOCX, OO_COMMENTS]) {
    const before = readFileSync(f);
    const after = Buffer.from(repack(before));
    const a = unzipSync(new Uint8Array(before)), b = unzipSync(new Uint8Array(after));
    assert.deepEqual(Object.keys(b), ["[Content_Types].xml", ...Object.keys(a).filter((n) => n !== "[Content_Types].xml")], "Content_Types first, then the original order");
    // The comments fixture also gets its comment ids REPAIRED (see the comment-id tests below: Word refuses
    // ONLYOFFICE's broken threading parts on its own), so the two parts the repair writes are checked there.
    const commentParts = f === OO_COMMENTS ? ["word/commentsExtended.xml", "word/commentsIds.xml"] : [];
    for (const n of Object.keys(a)) if (!commentParts.includes(n)) assert.equal(Buffer.compare(Buffer.from(a[n]), Buffer.from(b[n])), 0, `${n} kept its bytes`);
    const dir = dirOf(after);
    for (const e of dir) {
      assert.equal(e.host, 3, `${e.name}: unix host`);
      assert.equal(e.version, 20, `${e.name}: version 2.0`);
      assert.equal(e.internalAttrs, 0, `${e.name}: no internal attributes`);
      assert.equal(e.externalAttrs, STANDARD_ATTRS, `${e.name}: external attributes of a 0644 file`);
      assert.equal(e.flags & 0x0808, 0, `${e.name}: no data descriptor`);
      if (/\.(xml|rels)$/i.test(e.name)) assert.equal(e.method, 8, `${e.name}: deflated`);
    }
    // no archive comment, and the package still opens with the repo's reader
    assert.equal(after.readUInt16LE(after.length - 22 + 20), 0, "no zip comment");
    const d = openDocx(after);
    assert.match(toMarkdown(d), /paragraph|Intro\./, "the repo's docx reader still opens it");
  }
});

test("repack is idempotent and a repacked file needs no second pass", () => {
  const once = repack(readFileSync(OO_DOCX));
  const twice = repack(once);
  assert.deepEqual(names(twice), names(once));
  assert.equal(needsRepack(twice), false);
  for (const n of names(once)) assert.equal(Buffer.compare(Buffer.from(unzipSync(new Uint8Array(once))[n]), Buffer.from(unzipSync(new Uint8Array(twice))[n])), 0);
});

// ---- the close-time hook -----------------------------------------------------------------------------

test("a closed ONLYOFFICE-saved doc is repacked once, as one version labelled Crow: made Word-compatible", async () => {
  fake.addFile("S/w1.docx", readFileSync(OO_DOCX), { owner: "admin" });
  const key = fake.openInEditor("S/w1.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await liveApplied("S/w1.docx");
  await tick(); // the session is live: nothing
  const putsBefore = putsTo("S/w1.docx");
  closeSession("S/w1.docx", key);
  await tick();
  assert.equal(putsTo("S/w1.docx"), putsBefore + 1, "exactly one write");
  assert.equal(needsRepack(fake.node("S/w1.docx").bytes), false, "the saved bytes are standard now");
  assert.deepEqual(versionLabels("S/w1.docx"), [LABEL], "one version, and only the new one is labelled");
  const put = fake.calls.filter((c) => c.method === "PUT" && decodeURIComponent(c.url).endsWith("S/w1.docx")).at(-1);
  assert.match(String(put.headers["if-match"]), /^".+"$/, "If-Match on the etag just read");

  // a second look at the same bytes (reopened and closed without a save: same etag) does nothing
  const before = fake.node("S/w1.docx").bytes;
  const k2 = fake.openInEditor("S/w1.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await tick();
  closeSession("S/w1.docx", k2);
  await tick();
  assert.equal(putsTo("S/w1.docx"), putsBefore + 1, "no second write for the same etag");
  assert.equal(fake.node("S/w1.docx").bytes, before);
});

test("the docx markdown ws_docs_read gives is the same before and after the repack", async () => {
  const md = (await call("ws_docs_read", { path: "S/w1.docx" })).data.markdown;
  fake.addFile("S/w2.docx", readFileSync(OO_DOCX), { owner: "admin" });
  const before = (await call("ws_docs_read", { path: "S/w2.docx" })).data.markdown;
  const key = fake.openInEditor("S/w2.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await tick();
  closeSession("S/w2.docx", key);
  await tick();
  const after = (await call("ws_docs_read", { path: "S/w2.docx" })).data.markdown;
  assert.equal(after, before);
  assert.equal(md, before);
});

test("a file reopened before the write is skipped: no version, one log line", async () => {
  fake.addFile("S/w3.docx", readFileSync(OO_DOCX), { owner: "admin" });
  const key = fake.openInEditor("S/w3.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await liveApplied("S/w3.docx");
  await tick(); // seen open
  closeSession("S/w3.docx", key);
  // the editor takes the file again right after the repack read the bytes
  const lines = []; const warn = console.warn; console.warn = (s) => lines.push(String(s));
  try {
    fake.state.afterGetHook = (n) => { if (n.path === "S/w3.docx") { n.lock = { type: 1, owner: null, displayName: null, time: 1 }; fake.state.sessions.set(`k${n.fileId}`, { path: n.path, users: ["ocinst_admin"], releaseAfterMs: 10 ** 9 }); } };
    const versions = fake.versionsOf("S/w3.docx").length;
    await tick();
    assert.equal(fake.versionsOf("S/w3.docx").length, versions, "no version");
    assert.equal(needsRepack(fake.node("S/w3.docx").bytes), true, "left exactly as ONLYOFFICE saved it");
    assert.ok(lines.some((l) => /\[workspace\] repack: file \d+: not now/.test(l)), `one log line (got ${JSON.stringify(lines)})`);
  } finally { fake.state.afterGetHook = null; console.warn = warn; }
});

test("WORKSPACE_REPACK_FOR_WORD=0 does nothing (no read-side write, no version)", async () => {
  writeFileSync(envPath(), `${BASE_ENV}WORKSPACE_REPACK_FOR_WORD=0\n`, { mode: 0o600 });
  assert.equal(getConfig().repackForWord, false);
  fake.addFile("S/w4.docx", readFileSync(OO_DOCX), { owner: "admin" });
  const key = fake.openInEditor("S/w4.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await liveApplied("S/w4.docx");
  await tick();
  closeSession("S/w4.docx", key);
  const versions = fake.versionsOf("S/w4.docx").length;
  await tick();
  assert.equal(fake.versionsOf("S/w4.docx").length, versions);
  assert.equal(needsRepack(fake.node("S/w4.docx").bytes), true);
  writeFileSync(envPath(), BASE_ENV, { mode: 0o600 });
  assert.equal(getConfig().repackForWord, true, "on by default");
});

test("an already-standard file is untouched: no version", async () => {
  fake.addFile("S/w5.docx", readFileSync(join(FIX, "rich.docx")), { owner: "admin" });
  const key = fake.openInEditor("S/w5.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await liveApplied("S/w5.docx");
  await tick();
  closeSession("S/w5.docx", key);
  const puts = putsTo("S/w5.docx"), versions = fake.versionsOf("S/w5.docx").length;
  await tick();
  assert.equal(putsTo("S/w5.docx"), puts);
  assert.equal(fake.versionsOf("S/w5.docx").length, versions);
});

test("a queued change for the same close is not preceded by a separate repack (its own write is standard)", async () => {
  fake.addFile("S/w6.docx", readFileSync(OO_DOCX), { owner: "admin" });
  const key = fake.openInEditor("S/w6.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  const r = await call("ws_docs_find_replace", { path: "S/w6.docx", ...PUT_TEXT });
  assert.equal(r.data.queued, true);
  await tick(); // the session is live
  closeSession("S/w6.docx", key);
  await tick();
  assert.deepEqual(versionLabels("S/w6.docx"), ['Before Crow (queued): replace "End of paragraph."', 'Crow (queued): replace "End of paragraph."'], "one write for one close: no separate repack version");
  assert.equal(needsRepack(fake.node("S/w6.docx").bytes), false, "and it is standard");
  assert.match((await call("ws_docs_read", { path: "S/w6.docx" })).data.markdown, /End of section\./);
});

// ---- Crow's own writers ------------------------------------------------------------------------------

test("a tiny edit through ws_docs_append repairs an ONLYOFFICE container: only the edited part changes", async () => {
  fake.addFile("S/w7.docx", readFileSync(OO_DOCX), { owner: "admin" });
  const before = fake.node("S/w7.docx").bytes;
  const r = await call("ws_docs_append", { path: "S/w7.docx", markdown: "Nota final." });
  assert.equal(r.success, true);
  const after = fake.node("S/w7.docx").bytes;
  assert.equal(needsRepack(after), false);
  const a = unzipSync(new Uint8Array(before)), b = unzipSync(new Uint8Array(after));
  const changed = Object.keys(a).filter((n) => Buffer.compare(Buffer.from(a[n]), Buffer.from(b[n])) !== 0);
  assert.deepEqual(changed, ["word/document.xml"], "only the edited part");
  assert.deepEqual(Object.keys(b), Object.keys(a), "same parts, same order");
  const dir = dirOf(after);
  for (const e of dir) { assert.equal(e.host, 3); assert.equal(e.version, 20); assert.equal(e.internalAttrs, 0); assert.equal(e.externalAttrs, STANDARD_ATTRS); }
  assert.match((await call("ws_docs_read", { path: "S/w7.docx" })).data.markdown, /Nota final\./);
});

test("ws_sheets_write repairs an ONLYOFFICE-style xlsx", async () => {
  fake.addFile("S/w8.xlsx", onlyOfficeStyle(readFileSync(join(FIX, "rich.xlsx"))), { owner: "admin" });
  const before = fake.node("S/w8.xlsx").bytes;
  assert.equal(needsRepack(before), true, "the input really is ONLYOFFICE-style");
  const r = await call("ws_sheets_write", { path: "S/w8.xlsx", range: "Recetas!B2", values: [[7]] });
  assert.equal(r.success, true, JSON.stringify(r));
  const after = fake.node("S/w8.xlsx").bytes;
  assert.equal(needsRepack(after), false);
  const a = unzipSync(new Uint8Array(before)), b = unzipSync(new Uint8Array(after));
  assert.deepEqual(Object.keys(a).filter((n) => Buffer.compare(Buffer.from(a[n]), Buffer.from(b[n])) !== 0), ["xl/worksheets/sheet1.xml"]);
  for (const e of dirOf(after)) { assert.equal(e.host, 3); assert.equal(e.version, 20); assert.equal(e.externalAttrs, STANDARD_ATTRS); }
  assert.equal((await call("ws_sheets_read", { path: "S/w8.xlsx", range: "Recetas!B2" })).data.values[0][0], "7");
});

test("ws_slides_find_replace repairs an ONLYOFFICE-style pptx", async () => {
  fake.addFile("S/w9.pptx", onlyOfficeStyle(readFileSync(join(FIX, "rich.pptx"))), { owner: "admin" });
  const before = fake.node("S/w9.pptx").bytes;
  assert.equal(needsRepack(before), true);
  const r = await call("ws_slides_find_replace", { path: "S/w9.pptx", find: "Agua de jamaica", replace: "Agua de jamaica fría" });
  assert.equal(r.success, true, JSON.stringify(r));
  const after = fake.node("S/w9.pptx").bytes;
  assert.equal(needsRepack(after), false);
  const a = unzipSync(new Uint8Array(before)), b = unzipSync(new Uint8Array(after));
  for (const n of Object.keys(a)) if (Buffer.compare(Buffer.from(a[n]), Buffer.from(b[n])) !== 0) assert.match(n, /^ppt\/slides\/slide\d+\.xml$/, `only slide parts change (${n})`);
  for (const e of dirOf(after)) { assert.equal(e.host, 3); assert.equal(e.version, 20); assert.equal(e.externalAttrs, STANDARD_ATTRS); }
  const read = await call("ws_slides_read", { path: "S/w9.pptx" });
  assert.match(JSON.stringify(read.data.slides), /Agua de jamaica fría/);
});

// ---- comment ids: the threading parts ONLYOFFICE writes broken ---------------------------------------
//
// Word refuses ONLYOFFICE 9.4's comment threading parts on its own, whatever the container says: every
// `w15:paraId` in word/commentsExtended.xml and every `w16cid:paraId` in word/commentsIds.xml is `00000001`
// while word/comments.xml keeps the real `w14:paraId`s, and a reply's `w15:paraIdParent` is `00000001` too, so
// it points at itself. `repairCommentIds` (called by `repack` and by every Crow save) maps the rows back onto
// the comments and re-derives a reply's parent from the document anchors, never from row order.

/** The w15:commentEx rows of a package, in order: { paraId, parent } (parent null when the row has none). */
const exRowsOf = (bytes) => [...partText(bytes, "word/commentsExtended.xml").matchAll(/<w15:commentEx\b([^>]*?)\/?>/g)].map((m) => ({
  paraId: /w15:paraId="([^"]*)"/.exec(m[1])?.[1] ?? "",
  parent: /w15:paraIdParent="([^"]*)"/.exec(m[1])?.[1] ?? null,
}));
/** The w16cid:commentId rows of a package, in order: { paraId, durableId }. */
const idsRowsOf = (bytes) => [...partText(bytes, "word/commentsIds.xml").matchAll(/<w16cid:commentId\b([^>]*?)\/?>/g)].map((m) => ({
  paraId: /w16cid:paraId="([^"]*)"/.exec(m[1])?.[1] ?? "",
  durableId: /w16cid:durableId="([^"]*)"/.exec(m[1])?.[1] ?? "",
}));
const checkOf = (bytes) => checkCommentIds(OoxmlPackage.open(new Uint8Array(bytes)));

const commentXml = (id, text, pid) => `<w:comment w:id="${id}" w:author="R${id}" w:date="2026-11-2${id}T09:00:00Z" w:initials="R${id}"><w:p w14:paraId="${pid}"><w:r><w:t>${text}</w:t></w:r></w:p></w:comment>`;
const exXml = (paraId, parent) => `<w15:commentEx w15:paraId="${paraId}"${parent ? ` w15:paraIdParent="${parent}"` : ""} w15:done="0"/>`;
const cidXml = (paraId, durableId) => `<w16cid:commentId w16cid:paraId="${paraId}" w16cid:durableId="${durableId}"/>`;

/** A package built on the ONLYOFFICE comments fixture, with its comment parts and body replaced. */
function commentsPackage({ comments, ex, ids, body }) {
  const files = Object.assign(Object.create(null), unzipSync(new Uint8Array(readFileSync(OO_COMMENTS))));
  const text = (n) => Buffer.from(files[n]).toString("utf8");
  const swap = (name, root, inner) => {
    const xml = text(name);
    const open = xml.indexOf(`<${root}`);
    const gt = xml.indexOf(">", open) + 1;
    const close = xml.lastIndexOf(`</${root}`);
    assert.ok(open >= 0 && gt > 0 && close > gt, `${name} has a <${root}> root`);
    files[name] = strToU8(`${xml.slice(0, gt)}${inner}${xml.slice(close)}`);
  };
  swap("word/comments.xml", "w:comments", comments);
  swap("word/commentsExtended.xml", "w15:commentsEx", ex);
  swap("word/commentsIds.xml", "w16cid:commentsIds", ids);
  if (body !== undefined) swap("word/document.xml", "w:document", body);
  return onlyOfficeStyle(zipSync(files));
}

/** Comment A at "alfa", comment B at "beta" with a reply at B's own anchor (all ids ONLYOFFICE-broken). */
const TWO_THREADS = `<w:body>`
  + `<w:p><w:r><w:t>Uno. </w:t></w:r><w:commentRangeStart w:id="0"/><w:r><w:t>alfa</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>`
  + `<w:p><w:r><w:t>Dos. </w:t></w:r><w:commentRangeStart w:id="1"/><w:commentRangeStart w:id="2"/><w:r><w:t>beta</w:t></w:r><w:commentRangeEnd w:id="1"/><w:commentRangeEnd w:id="2"/><w:r><w:commentReference w:id="1"/><w:commentReference w:id="2"/></w:r></w:p>`
  + `</w:body>`;
const TWO_THREAD_COMMENTS = commentXml(0, "Sobre alfa.", "0A0A0A01") + commentXml(1, "Sobre beta.", "0A0A0A02") + commentXml(2, "Respuesta a beta.", "0A0A0A03");
const THREE_BROKEN_EX = exXml("00000001") + exXml("00000001") + exXml("00000001", "00000001");
const THREE_BROKEN_IDS = cidXml("00000001", "D0000001") + cidXml("00000001", "D0000002") + cidXml("00000001", "D0000003");

test("the ONLYOFFICE-saved comments fixture is repaired: real paraIds, the reply under comment 0, nothing else touched", async () => {
  const before = readFileSync(OO_COMMENTS);
  assert.equal(checkOf(before).ok, false, "the fixture's threading parts are broken — that is what Word refuses");
  const after = Buffer.from(repack(before));
  const ex = exRowsOf(after), ids = idsRowsOf(after);
  assert.deepEqual(ex.map((r) => r.paraId), ["1A2B3C01", "1A2B3C02"], "each commentEx row names its comment's last paragraph");
  assert.deepEqual(ex.map((r) => r.parent), [null, "1A2B3C01"], "the reply points at comment 0, never at itself");
  assert.deepEqual(ids.map((r) => r.paraId), ["1A2B3C01", "1A2B3C02"], "commentsIds follows, by order");
  assert.deepEqual(ids.map((r) => r.durableId), ["09DFAF1A", "0124D647"], "durableIds are never touched");
  assert.deepEqual(checkOf(after), { ok: true, problems: [] });
  assert.deepEqual(assertOnlyPartsChanged(before, after, ["word/commentsExtended.xml", "word/commentsIds.xml"]).sort(), ["word/commentsExtended.xml", "word/commentsIds.xml"], "no other part changes");
  // the repo's own comment reader now threads the reply under comment 0
  fake.addFile("S/wc1.docx", after, { owner: "admin" });
  const l = await call("ws_docs_list_comments", { path: "S/wc1.docx" });
  assert.equal(l.data.comments.length, 1, "one thread, not two");
  assert.equal(l.data.comments[0].id, "0");
  assert.equal(l.data.comments[0].resolved, false);
  assert.deepEqual(l.data.comments[0].replies.map((r) => r.content), ["Checked, it is correct."]);
});

test("two threads at different anchors: the reply hangs off the comment at ITS anchor, not the first one", () => {
  const before = commentsPackage({ comments: TWO_THREAD_COMMENTS, ex: THREE_BROKEN_EX, ids: THREE_BROKEN_IDS, body: TWO_THREADS });
  assert.equal(checkOf(before).ok, false);
  const after = Buffer.from(repack(before));
  const ex = exRowsOf(after);
  assert.deepEqual(ex.map((r) => r.paraId), ["0A0A0A01", "0A0A0A02", "0A0A0A03"]);
  assert.deepEqual(ex.map((r) => r.parent), [null, null, "0A0A0A02"], "the reply's parent is B, never A");
  assert.deepEqual(idsRowsOf(after).map((r) => r.paraId), ["0A0A0A01", "0A0A0A02", "0A0A0A03"]);
  assert.deepEqual(checkOf(after), { ok: true, problems: [] });
});

test("an ambiguous reply (no comment anchored at its point) loses paraIdParent instead of being guessed", () => {
  // the reply's own paragraph: no other commentRangeStart is adjacent to its anchor
  const body = TWO_THREADS.replace("</w:body>", `<w:p><w:commentRangeStart w:id="2"/><w:r><w:t>suelta</w:t></w:r><w:commentRangeEnd w:id="2"/><w:r><w:commentReference w:id="2"/></w:r></w:p></w:body>`)
    .replace(`<w:commentRangeStart w:id="2"/><w:r><w:t>beta</w:t></w:r>`, `<w:r><w:t>beta</w:t></w:r>`)
    .replace(`<w:commentRangeEnd w:id="2"/>`, "");
  const before = commentsPackage({ comments: TWO_THREAD_COMMENTS, ex: THREE_BROKEN_EX, ids: THREE_BROKEN_IDS, body });
  const after = Buffer.from(repack(before));
  const ex = exRowsOf(after);
  assert.deepEqual(ex.map((r) => r.paraId), ["0A0A0A01", "0A0A0A02", "0A0A0A03"]);
  assert.deepEqual(ex.map((r) => r.parent), [null, null, null], "no parent: the reply becomes a top-level comment (safe for Word)");
  assert.deepEqual(checkOf(after), { ok: true, problems: [] });
});

test("comment rows that cannot be matched one to one are left exactly as they are, with one log line", () => {
  // three comments, two commentEx rows: never guess which row belongs to which comment
  const before = commentsPackage({ comments: TWO_THREAD_COMMENTS, ex: exXml("00000001") + exXml("00000001", "00000001"), ids: THREE_BROKEN_IDS, body: TWO_THREADS });
  const lines = []; const warn = console.warn; console.warn = (s) => lines.push(String(s));
  let after;
  try { after = Buffer.from(repack(before)); } finally { console.warn = warn; }
  assert.deepEqual(assertOnlyPartsChanged(before, after, []), [], "every part is byte-identical");
  assert.equal(checkOf(after).ok, false, "still as the editor wrote it");
  const said = lines.filter((l) => /comments/.test(l));
  assert.equal(said.length, 1, `exactly one log line (got ${JSON.stringify(lines)})`);
  assert.match(said[0], /3 comments/);
});

test("a standard container with broken comment ids still needs a repack, and one repack fixes both", () => {
  const files = Object.assign(Object.create(null), unzipSync(new Uint8Array(readFileSync(OO_COMMENTS))));
  const standard = Buffer.from(zipSync(files, { os: 3, attrs: STANDARD_ATTRS, level: 6 }));
  for (const e of dirOf(standard)) { assert.equal(e.host, 3); assert.equal(e.version, 20); assert.equal(e.method, 8, `${e.name}: deflated`); }
  assert.equal(needsRepack(standard), true, "the container is already standard; the comment ids are what is broken");
  const after = Buffer.from(repack(standard));
  assert.deepEqual(checkOf(after), { ok: true, problems: [] });
  assert.equal(needsRepack(after), false, "nothing left for a second pass");
});

test("a Crow write on the ONLYOFFICE comments fixture repairs the ids and is never stored", async () => {
  fake.addFile("S/wc2.docx", readFileSync(OO_COMMENTS), { owner: "admin" });
  const r = await call("ws_docs_append", { path: "S/wc2.docx", markdown: "Nota final." });
  assert.equal(r.success, true, JSON.stringify(r));
  const after = fake.node("S/wc2.docx").bytes;
  assert.deepEqual(checkOf(after), { ok: true, problems: [] }, "the saved comment ids verify");
  const ex = exRowsOf(after);
  assert.deepEqual(ex.map((x) => x.paraId), ["1A2B3C01", "1A2B3C02"]);
  assert.deepEqual(ex.map((x) => x.parent), [null, "1A2B3C01"]);
  assert.equal(needsRepack(after), false, "and the write is standard (nothing stored)");
  for (const e of dirOf(after)) if (/\.(xml|rels)$/i.test(e.name)) assert.equal(e.method, 8, `${e.name}: deflated`);
  assert.match((await call("ws_docs_read", { path: "S/wc2.docx" })).data.markdown, /Nota final\./);
});

test("repairCommentIds is a no-op on a package whose comment ids already verify", () => {
  const pkg = OoxmlPackage.open(new Uint8Array(repack(readFileSync(OO_COMMENTS))));
  assert.deepEqual(repairCommentIds(pkg), { changed: [], ok: true });
  assert.deepEqual([...pkg.changed()], [], "nothing marked dirty");
});

test("a comment whose last paragraph has no w14:paraId gets a fresh unique one (< 0x80000000), and it is used", () => {
  // comment 1 has no paraId at all; the row counts do match, so the mapping is known and the id can be minted
  const comments = commentXml(0, "Primera.", "0B0B0B01")
    + `<w:comment w:id="1" w:author="R1" w:date="2026-11-21T09:00:00Z" w:initials="R1"><w:p><w:r><w:t>Sin id.</w:t></w:r></w:p></w:comment>`;
  const before = commentsPackage({ comments, ex: exXml("00000001") + exXml("00000001"), ids: cidXml("00000001", "E0000001") + cidXml("00000001", "E0000002"), body: TWO_THREADS });
  assert.equal(checkOf(before).ok, false);
  const after = Buffer.from(repack(before));
  const ex = exRowsOf(after), ids = idsRowsOf(after);
  assert.equal(ex[0].paraId, "0B0B0B01");
  assert.match(ex[1].paraId, /^[0-7][0-9A-F]{7}$/, "a fresh 8-hex id below 0x80000000");
  assert.notEqual(ex[1].paraId, "0B0B0B01", "unique across the package");
  assert.deepEqual(ids.map((r) => r.paraId), [ex[0].paraId, ex[1].paraId], "commentsIds follows by order");
  assert.deepEqual(ids.map((r) => r.durableId), ["E0000001", "E0000002"], "durableIds are never touched");
  assert.match(partText(after, "word/comments.xml"), new RegExp(`<w:p w14:paraId="${ex[1].paraId}"`), "the comment paragraph itself carries it now");
  assert.deepEqual(checkOf(after), { ok: true, problems: [] });
  assert.equal(needsRepack(after), false);
});

// ---- the caps: a hostile zip never reaches this process's memory -------------------------------------
//
// `repack` (and `needsRepack`, and the close-time hook that calls them) runs inside the GATEWAY process on bytes
// anyone with Nextcloud access can upload — a bot included. They all go through ONE guard (`ZIP_LIMITS` in
// ooxml/zip.js): entry count, total and per-entry uncompressed size, the per-XML-part cap, the compression ratio
// (only above its floor, so a small part of repeated bytes is never refused) and the part names Crow writes back.
// The central directory's DECLARED sizes are judged first, so nothing is inflated before the verdict.

/** Patch the uncompressed size a named entry's central-directory record declares (a directory that lies). */
function declareSize(bytes, name, size) {
  const buf = Buffer.from(bytes);
  const at = buf.lastIndexOf(Buffer.from(name, "latin1")); // the central directory comes after every local header
  assert.ok(at > 46, `${name} has a central-directory record`);
  assert.equal(buf.readUInt32LE(at - 46), 0x02014b50, "the record's signature");
  buf.writeUInt32LE(size, at - 46 + 24); // the "uncompressed size" field of the central record
  return buf;
}

/** An ONLYOFFICE-style container (a STORED .xml part, so `needsRepack` says yes) hiding `entries`' payload. */
function onlyOfficeBomb(entries) {
  const data = Object.create(null);
  data["[Content_Types].xml"] = [strToU8("<Types/>"), { level: 0 }]; // stored, like ONLYOFFICE writes it
  for (const [name, bytes] of Object.entries(entries)) data[name] = [bytes, { level: 9 }];
  return Buffer.from(zipSync(data));
}

/** `megabytes` of zeros: the real thing a zip bomb is made of. */
const zeros = (megabytes) => new Uint8Array(megabytes * 1024 * 1024);

test("a zip whose central directory claims a huge uncompressed size is refused before anything is inflated", () => {
  const honest = Buffer.from(openDocx(readFileSync(join(FIX, "rich.docx"))).pkg.save());
  const liar = declareSize(honest, "word/document.xml", 300 * 1024 * 1024); // 300 MB declared, a few KB stored
  // WORK, not wall clock: the verdict is the declared sizes', so not one part ever reaches the inflater.
  resetInflateStats();
  assert.throws(() => repack(liar), (e) => (e.code === "malformed_document" || e.code === "too_large") && /more than 200 MB|larger than/.test(e.message));
  assert.equal(INFLATE_STATS.entries, 0, "no part was handed to the inflater");
  assert.equal(INFLATE_STATS.bytes, 0, "nothing was inflated: the refusal costs the directory read alone");
  assert.equal(needsRepack(liar), false, "a package over a cap is never repacked");
  // the raw input itself is bounded by the same cap the rest of the bundle downloads under (50 MB)
  assert.equal(ZIP_LIMITS.maxBytes, 50 * 1024 * 1024);
  const small = Buffer.from(zipSync({ "[Content_Types].xml": strToU8("<Types/>") }));
  assert.throws(() => assertPackageLimits(small, { ...ZIP_LIMITS, maxBytes: 10 }), (e) => e.code === "too_large");
});

test("a real zip bomb (50 MB of zeros, deflated) is refused, and refused at once", () => {
  const bomb = onlyOfficeBomb({ "word/media/pad.bin": zeros(50) });
  assert.ok(bomb.length < 1024 * 1024, `the bomb itself is tiny (${bomb.length} bytes) and unpacks to 50 MB`);
  resetInflateStats();
  assert.throws(() => repack(bomb), (e) => e.code === "malformed_document" && /compress/.test(e.message));
  // WORK, not wall clock: the ratio signature is read from the directory, so this costs no memory — never 50 MB of
  // inflate.
  assert.equal(INFLATE_STATS.entries, 0, "not one part was handed to the inflater");
  assert.equal(INFLATE_STATS.bytes, 0, "nothing was inflated");
  assert.equal(needsRepack(bomb), false, "and the close hook has nothing to do with it");
});

test("a zip with too many entries is refused (entry-count cap, from the directory)", () => {
  const data = Object.create(null);
  data["[Content_Types].xml"] = [strToU8("<Types/>"), { level: 0 }];
  for (let i = 0; i <= ZIP_LIMITS.maxEntries; i++) data[`word/p${i}.xml`] = strToU8("<x/>");
  const many = Buffer.from(zipSync(data));
  assert.throws(() => repack(many), (e) => e.code === "malformed_document" && /too many parts/.test(e.message));
  assert.equal(needsRepack(many), false);
});

test("a part named __proto__, or one that escapes the package, is refused", () => {
  // fflate collects entries in a plain object: an entry named __proto__ replaces its prototype. Built under a
  // same-length placeholder and renamed in the raw bytes (local + central headers), as the core test does.
  const raw = Buffer.from(zipSync({ "[Content_Types].xml": strToU8("<Types/>"), "__xxxxx__": strToU8("p") }));
  const proto = Buffer.from(raw.toString("latin1").split("__xxxxx__").join("__proto__"), "latin1");
  assert.throws(() => repack(proto), (e) => e.code === "malformed_document" && /__proto__/.test(e.message));
  assert.equal(needsRepack(proto), false);
  for (const name of ["../outside.xml", "/etc/outside.xml", "word/../../outside.xml", "word\\outside.xml"]) {
    const escaping = Buffer.from(zipSync({ "[Content_Types].xml": strToU8("<Types/>"), [name]: strToU8("x") }));
    assert.throws(() => repack(escaping), (e) => e.code === "malformed_document" && /not a path inside the package/.test(e.message), name);
    assert.throws(() => OoxmlPackage.open(escaping), (e) => e.code === "malformed_document", name);
    assert.equal(needsRepack(escaping), false, name);
  }
});

test("a part named like an Object.prototype member is refused by the repack rail (the reader keeps it a plain name)", () => {
  const z = Buffer.from(zipSync({ "[Content_Types].xml": strToU8("<Types/>"), constructor: strToU8("c"), prototype: strToU8("p") }));
  assert.equal(Buffer.from(OoxmlPackage.open(z).bytes("constructor")).toString(), "c", "a pinned part name for the reader");
  assert.throws(() => repack(z), (e) => e.code === "malformed_document" && /not a part name Crow writes back/.test(e.message));
  assert.equal(needsRepack(z), false);
});

test("needsRepack on a bomb reads only the directory: no inflate, and no repack", () => {
  // a directory that CLAIMS 300 MB for a part: over every cap, so inflating it is exactly what must not happen
  const liar = declareSize(Buffer.from(openDocx(readFileSync(join(FIX, "rich.docx"))).pkg.save()), "word/document.xml", 300 * 1024 * 1024);
  resetInflateStats();
  assert.equal(needsRepack(liar), false);
  assert.equal(INFLATE_STATS.entries, 0, "judged from the directory: no part is inflated");
  // the real thing, in the container that WOULD need a repack (a stored .xml part): still judged without inflating
  const bomb = onlyOfficeBomb({ "word/media/pad.bin": zeros(50) });
  resetInflateStats();
  assert.equal(needsRepack(bomb), false);
  assert.equal(INFLATE_STATS.entries, 0, "a 50 MB bomb costs no memory here: no part is inflated");
  assert.equal(INFLATE_STATS.bytes, 0);
});

test("a docx with a small part of repeated bytes (ratio well over 200) is still repacked", () => {
  const files = Object.assign(Object.create(null), unzipSync(new Uint8Array(readFileSync(join(FIX, "rich.docx")))));
  files["customXml/space.bin"] = new Uint8Array(8192).fill(0x20); // 8 KB of spaces: a real document does this
  const doc = onlyOfficeStyle(Buffer.from(zipSync(files, { level: 9 })));
  const entry = dirOf(doc).find((e) => e.name === "customXml/space.bin");
  assert.ok(entry.size < ZIP_LIMITS.maxRatioFloor, `${entry.size} bytes: under the ratio floor, so never judged on ratio`);
  assert.ok(entry.size / entry.compressedSize > ZIP_LIMITS.maxRatio, `the entry does compress over ${ZIP_LIMITS.maxRatio}x (${(entry.size / entry.compressedSize).toFixed(0)}x)`);
  assert.equal(needsRepack(doc), true);
  const out = Buffer.from(repack(doc));
  assert.equal(unzipSync(new Uint8Array(out))["customXml/space.bin"].length, 8192, "the small part survives unchanged");
  assert.equal(needsRepack(out), false);
});

test("the close hook skips a file over a cap: one log line, no version, the saved bytes untouched", async () => {
  const bomb = onlyOfficeBomb({ "word/media/pad.bin": zeros(5) }); // 5 MB of zeros: over the ratio floor and ratio
  fake.addFile("S/wb1.docx", bomb, { owner: "admin" });
  const key = fake.openInEditor("S/wb1.docx", ["admin"], { releaseAfterMs: 10 ** 9 });
  await liveApplied("S/wb1.docx");
  await tick(); // the session is seen open
  const puts = putsTo("S/wb1.docx"), versions = fake.versionsOf("S/wb1.docx").length;
  const lines = []; const warn = console.warn; console.warn = (s) => lines.push(String(s));
  try { closeSession("S/wb1.docx", key); await tick(); } finally { console.warn = warn; }
  assert.equal(putsTo("S/wb1.docx"), puts, "no write");
  assert.equal(fake.versionsOf("S/wb1.docx").length, versions, "no version written");
  assert.deepEqual(versionLabels("S/wb1.docx"), [], "and none labelled Crow");
  assert.equal(Buffer.compare(Buffer.from(fake.node("S/wb1.docx").bytes), bomb), 0, "left exactly as ONLYOFFICE saved it");
  const said = lines.filter((l) => /^\[workspace\] repack: file \d+: /.test(l));
  assert.equal(said.length, 1, `exactly one log line (got ${JSON.stringify(lines)})`);
  assert.match(said[0], /over the limits \(malformed_document\): .*compressed suspiciously well/);
});

// ---- one check at a time, and only a few per tick --------------------------------------------------------
//
// A repack check reads a whole document into the gateway process and writes it back, so the close hook must never
// stack them: one at a time, process-wide, and at most REPACK_PER_TICK_MAX per worker tick. A file over the per-tick
// cap is answered {skipped: "later"} before anything is read — and the WORKER keeps that file for a later tick (its
// "seen open" memory and its queued work both stay), so the deferral is a delay, never a drop.

const CLOCK = { now: () => Date.now(), sleep: async () => {} };

test("concurrent closes: at most REPACK_PER_TICK_MAX checks, ONE at a time, the rest answered later", async () => {
  const paths = ["S/q1.docx", "S/q2.docx", "S/q3.docx", "S/q4.docx", "S/q5.docx"];
  for (const p of paths) fake.addFile(p, readFileSync(OO_DOCX), { owner: "admin" });
  beginRepackTick();
  resetRepackStats();
  // five closes in the SAME turn: the in-flight counter (repackStats) is what proves they did not stack
  const out = await Promise.all(paths.map((p) => repackOnClose(getConfig(), { db, clock: CLOCK }, { file_id: fake.node(p).fileId, path: p })));
  assert.equal(repackStats.checks, REPACK_PER_TICK_MAX, `at most ${REPACK_PER_TICK_MAX} checks in one tick (got ${repackStats.checks})`);
  assert.equal(repackStats.peak, 1, `never two checks at once (peak in flight: ${repackStats.peak})`);
  assert.equal(repackStats.deferred, paths.length - REPACK_PER_TICK_MAX, "the rest are deferred, not dropped");
  assert.equal(out.filter((o) => o.skipped === "later").length, paths.length - REPACK_PER_TICK_MAX, "and they say so");
  assert.equal(out.filter((o) => o.repacked).length, REPACK_PER_TICK_MAX, "three files were repacked");
  assert.equal(paths.filter((p) => versionLabels(p).length).length, REPACK_PER_TICK_MAX, "three versions were written");
  for (const p of paths) if (versionLabels(p).length === 0) assert.equal(needsRepack(fake.node(p).bytes), true, `${p} is still exactly as ONLYOFFICE saved it`);
  resetRepackStats();
});

test("five files end in one worker tick: three are repacked, and the other two follow on the next tick", async () => {
  const paths = ["S/r1.docx", "S/r2.docx", "S/r3.docx", "S/r4.docx", "S/r5.docx"];
  const keys = [];
  for (const p of paths) {
    fake.addFile(p, readFileSync(OO_DOCX), { owner: "admin" });
    keys.push(fake.openInEditor(p, ["admin"], { releaseAfterMs: 10 ** 9 }));
    await liveApplied(p);
  }
  await tick(); // every session is seen open: that memory is what a later tick repacks from
  for (let i = 0; i < paths.length; i++) closeSession(paths[i], keys[i]);
  resetRepackStats();
  await tick(); // five closes land in ONE tick
  assert.equal(repackStats.checks, REPACK_PER_TICK_MAX, `one tick checks at most ${REPACK_PER_TICK_MAX} files (got ${repackStats.checks})`);
  assert.equal(repackStats.peak, 1, `never two checks at once (peak in flight: ${repackStats.peak})`);
  assert.equal(repackStats.deferred, paths.length - REPACK_PER_TICK_MAX, "the two over the cap were deferred");
  assert.equal(paths.filter((p) => versionLabels(p).length > 0).length, REPACK_PER_TICK_MAX, "three versions written in this tick");
  await tick(); // the deferred files kept their "seen open" memory AND their queued work
  assert.equal(repackStats.checks, paths.length, `the remaining checks ran on the next tick (got ${repackStats.checks} in all)`);
  assert.equal(repackStats.peak, 1, "still one at a time");
  for (const p of paths) {
    assert.deepEqual(versionLabels(p), [LABEL], `${p} got exactly one version, labelled as usual`);
    assert.equal(needsRepack(fake.node(p).bytes), false, `${p} is standard now`);
  }
  resetRepackStats();
});