#!/usr/bin/env node

/**
 * Crow Tax — the fixes from the whole-PR security review of #207.
 *
 * H1 sealed values leave no plaintext in freed pages or the WAL, M1 no plaintext read after
 * the migration window closes, M2 the backup holds the tax tables only, L1 no test hook in
 * production, L2 no raw error text in a response, L3 backup names only, L4 no ledger
 * migration while plaintext is unsealed, SSN masking in every tool answer.
 *
 * Synthetic values only.
 * Run: node --test tests/pr207-review.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { aadFor, atRestPassDone, documentMac, getKeyring, migrateAtRest, openJson, sealJson, TaxEraError } from "../server/at-rest.js";
import { backupDatabase } from "../server/ledger-db.js";
import { listBackups } from "../server/backups.js";
import { maskTins, maskResult } from "../server/mask.js";
import Database from "better-sqlite3";
import { createTaxServer } from "../server/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const SSN = "123-45-6789";
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-pr207-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const DOCS_DDL = `CREATE TABLE IF NOT EXISTS tax_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT NOT NULL, doc_type TEXT NOT NULL,
  owner TEXT DEFAULT 'taxpayer', file_path TEXT NOT NULL, status TEXT DEFAULT 'uploaded',
  return_id TEXT, extracted_data TEXT, confidence TEXT, warnings TEXT,
  uploaded_at TEXT DEFAULT (datetime('now')), ingested_at TEXT);`;

let n = 0;
async function freshDb() {
  const file = join(ROOT, `db-${++n}.db`);
  const db = createDbClient(file);
  opened.push(db);
  await initTaxTables(db);
  await db.execute(DOCS_DDL);
  return { db, file };
}

function rawBytes(file) {
  let all = Buffer.alloc(0);
  for (const f of [file, `${file}-wal`]) if (existsSync(f)) all = Buffer.concat([all, readFileSync(f)]);
  return all;
}

async function addPlainDoc(db, data = { employeeSsn: SSN, employeeName: "A Sample" }) {
  const res = await db.execute({
    sql: "INSERT INTO tax_documents (filename, doc_type, file_path, extracted_data, warnings) VALUES ('w2.pdf','w2','/x', ?, ?)",
    args: [JSON.stringify(data), JSON.stringify(["note " + SSN])],
  });
  return Number(res.lastInsertRowid);
}

describe("H1 sealing leaves no plaintext behind", () => {
  it("the database file and its WAL no longer hold a sealed SSN", async () => {
    const { db, file } = await freshDb();
    const keyring = await getKeyring(db, { key: KEY });
    for (let i = 0; i < 5; i++) await addPlainDoc(db);
    await db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.ok(rawBytes(file).includes(SSN), "precondition: the plaintext is on disk");

    const pass = await migrateAtRest(db, keyring, { log: () => {}, scrub: true });
    assert.ok(pass.sealed >= 5);
    assert.equal(rawBytes(file).includes(SSN), false, "no SSN bytes in the db file or WAL");
    assert.equal(rawBytes(file).includes("A Sample"), false);
  });
});

describe("M1 plaintext is never read after the window closes", () => {
  it("a deleted marker plus a forged plaintext row is not read and not sealed", async () => {
    const { db } = await freshDb();
    const k1 = await getKeyring(db, { key: KEY });
    await migrateAtRest(db, k1, { log: () => {} });
    await db.execute("DELETE FROM tax_meta WHERE key = 'at_rest_v2_done'");
    const id = await addPlainDoc(db, { employeeSsn: "000-00-0000", wages: 999999 });

    const k2 = await getKeyring(db, { key: KEY });
    const forged = (await db.execute({ sql: "SELECT extracted_data AS v FROM tax_documents WHERE id = ?", args: [id] })).rows[0].v;
    await assert.rejects(() => openJson(k2, forged, aadFor("tax_documents", "extracted_data", id)));
    const pass = await migrateAtRest(db, k2, { log: () => {} });
    assert.equal(pass.sealed, 0, "the forged value is not sealed into a genuine one");
    const row = (await db.execute({ sql: "SELECT extracted_data AS v FROM tax_documents WHERE id = ?", args: [id] })).rows[0];
    assert.ok(row.v.startsWith("{"), "left exactly as it was");
  });

  it("the legacy window still seals rows an older release left", async () => {
    const { db } = await freshDb();
    const k = await getKeyring(db, { key: KEY });
    const id = await addPlainDoc(db);
    const pass = await migrateAtRest(db, k, { log: () => {} });
    assert.ok(pass.sealed >= 1);
    const row = (await db.execute({ sql: "SELECT extracted_data AS v FROM tax_documents WHERE id = ?", args: [id] })).rows[0];
    assert.equal(row.v.includes(SSN), false);
  });
});

describe("M2 the backup holds the tax tables only", () => {
  it("copies tax_* and tax_meta and nothing else", async () => {
    const { db } = await freshDb();
    await getKeyring(db, { key: KEY });
    await db.execute("CREATE TABLE memories (id INTEGER PRIMARY KEY, body TEXT)");
    await db.execute("INSERT INTO memories (body) VALUES ('OTHER-BUNDLE-SECRET-777')");
    const target = await backupDatabase(db, { backupDir: join(ROOT, "bk") });
    const bk = createDbClient(target);
    opened.push(bk);
    const names = (await bk.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map((r) => String(r.name));
    assert.ok(names.includes("tax_meta"));
    assert.ok(names.every((x) => x.startsWith("tax_") || x === "sqlite_sequence"), names.join(","));
    assert.equal(rawBytes(target).includes("OTHER-BUNDLE-SECRET-777"), false);
    const salt = await bk.execute("SELECT value FROM tax_meta WHERE key='kdf_salt'");
    assert.equal(salt.rows.length, 1);
  });

  it("L3 the listing carries names, not absolute paths", async () => {
    const { db } = await freshDb();
    const kr = await getKeyring(db, { key: KEY });
    const dir = join(ROOT, "bk3");
    await backupDatabase(db, { backupDir: dir });
    const list = await listBackups(db, kr, { backupDir: dir });
    assert.equal(list.length, 1);
    assert.equal("path" in list[0], false);
  });
});

describe("L1 no test hook in production", () => {
  it("CROW_TAX_LEGACY_PDF_DIR is no longer honoured", async () => {
    const dir = join(ROOT, "env-pdfs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "keep.pdf"), "%PDF");
    process.env.CROW_TAX_LEGACY_PDF_DIR = dir;
    try {
      const { db } = await freshDb();
      const kr = await getKeyring(db, { key: KEY });
      await migrateAtRest(db, kr, { log: () => {} });
      assert.ok(existsSync(join(dir, "keep.pdf")));
    } finally { delete process.env.CROW_TAX_LEGACY_PDF_DIR; }
  });
});

describe("L2 no raw error text in a response", () => {
  it("routes.js never puts err.message in a response body", () => {
    const src = readFileSync(join(here, "../panel/routes.js"), "utf8");
    const bad = src.split("\n").filter((l) => /res\.status\(\d+\)\.json\(/.test(l) && /(err|error)\.message/.test(l));
    assert.deepEqual(bad, []);
  });
});

describe("L5 one database resolver", () => {
  it("the panel honours CROW_TAX_DB_PATH like the MCP server", () => {
    const src = readFileSync(join(here, "../panel/routes.js"), "utf8");
    assert.match(src, /CROW_TAX_DB_PATH/);
  });
});

describe("SSN masking in tool answers", () => {
  async function setup() {
    const file = join(ROOT, `srv-${++n}.db`);
    const db = createDbClient(file);
    opened.push(db);
    await initTaxTables(db);
    await db.execute(DOCS_DDL);
    const server = createTaxServer(file);
    await server.ledgerReady;
    const call = (name, params) => server._registeredTools[name].handler(params, {});
    return { db, server, call };
  }
  const text = (r) => r.content.map((c) => c.text).join("\n");

  it("get_documents shows the last four only; the stored value stays whole", async () => {
    const { db, call } = await setup();
    const kr = await getKeyring(db, { key: KEY });
    await migrateAtRest(db, kr, { log: () => {} });
    const id = (await db.execute({
      sql: "INSERT INTO tax_documents (filename, doc_type, file_path, status, extracted_data) VALUES ('w2.pdf','w2','/x','confirmed',?)",
      args: [await sealJson(kr, { employeeSsn: SSN, spouseSsn: "987654321", wages: 100 }, aadFor("tax_documents", "extracted_data", 1))],
    })).lastInsertRowid;
    assert.equal(Number(id), 1);
    // The row's own status, owner and type are sealed beside the figures.
    await db.execute({
      sql: "UPDATE tax_documents SET doc_mac = ? WHERE id = ?",
      args: [documentMac(kr, { id: Number(id), status: "confirmed", owner: "taxpayer", doc_type: "w2" }), Number(id)],
    });
    const out = text(await call("crow_tax_get_documents", {}));
    assert.equal(out.includes(SSN), false);
    assert.equal(out.includes("987654321"), false);
    assert.ok(out.includes("***-**-6789"), out);
    assert.ok(out.includes("*****4321"), out);
    const stored = await openJson(kr, (await db.execute("SELECT extracted_data AS v FROM tax_documents WHERE id=1")).rows[0].v, aadFor("tax_documents", "extracted_data", 1));
    assert.equal(stored.employeeSsn, SSN, "the sealed record keeps the full value");
  });

  it("no tool answer carries a full SSN, and the return keeps it internally", async () => {
    const { db, call } = await setup();
    const made = text(await call("crow_tax_new_return", { tax_year: 2025, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "123456789" }));
    const id = made.match(/ID: (tr-\S+)/)[1];
    const outs = [made];
    for (const [tool, p] of [["crow_tax_validate", { return_id: id }], ["crow_tax_calculate", { return_id: id }], ["crow_tax_filing_guide", { return_id: id }], ["crow_tax_get_form", { return_id: id, form: "f1040" }]]) {
      try { outs.push(text(await call(tool, p))); } catch { /* a tool may need more input */ }
    }
    for (const o of outs) { assert.equal(o.includes("123456789"), false); assert.equal(o.includes(SSN), false); }
    const kr = await getKeyring(db, { key: KEY });
    const row = (await db.execute({ sql: "SELECT data FROM tax_returns WHERE id=?", args: [id] })).rows[0];
    const data = await openJson(kr, row.data, aadFor("tax_returns", "data", id));
    assert.equal(data.taxpayer.ssn, "123456789", "forms are filled from the full stored value");
  });
});

describe("maskTins", () => {
  it("keeps the last four of every TIN shape and leaves money alone", () => {
    assert.equal(maskTins("SSN 123-45-6789"), "SSN ***-**-6789");
    assert.equal(maskTins("employeeSsn: 123456789"), "employeeSsn: *****6789");
    assert.equal(maskTins('{"spouseSsn":"123 45 6789"}'), '{"spouseSsn":"*** ** 6789"}');
    assert.equal(maskTins("recipientTin: 12-3456789"), "recipientTin: **-***6789");
    assert.equal(maskTins("wages: $123456.00 total 1,234,567"), "wages: $123456.00 total 1,234,567");
  });

  it("a dependent's SSN is masked in the tool answer", async () => {
    const file = join(ROOT, `dep-${++n}.db`);
    const db = createDbClient(file);
    opened.push(db);
    await initTaxTables(db);
    await db.execute(DOCS_DDL);
    const server = createTaxServer(file);
    await server.ledgerReady;
    const call = (name, params) => server._registeredTools[name].handler(params, {});
    const made = (await call("crow_tax_new_return", { tax_year: 2025, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "123456789" })).content[0].text;
    const id = made.match(/ID: (tr-\S+)/)[1];
    const dep = await call("crow_tax_add_dependent", { return_id: id, name: "B Sample", ssn: SSN, relationship: "child", date_of_birth: "2015-01-01", months_lived: 12 });
    const out = dep.content.map((c) => c.text).join("\n");
    assert.equal(out.includes(SSN), false, out);
    assert.equal(out.includes("123456789"), false, out);
  });
});

// ---- re-review of 0bdd6efc8 -------------------------------------------------------------
function recording(db) {
  const sql = [];
  return {
    sql,
    execute: (arg) => { sql.push(typeof arg === "string" ? arg : String(arg?.sql)); return db.execute(arg); },
    batch: (a) => db.batch(a),
  };
}
const rowOf = async (db, id) => (await db.execute({ sql: "SELECT extracted_data AS v FROM tax_documents WHERE id = ?", args: [id] })).rows[0].v;

describe("B1 the window cannot be reopened by deleting the key rows", () => {
  it("index_key + marker deleted, plaintext inserted after real sealed data: not sealed, not read", async () => {
    const { db } = await freshDb();
    const k1 = await getKeyring(db, { key: KEY });
    const real = await sealJson(k1, { employeeSsn: SSN }, aadFor("tax_documents", "extracted_data", 1));
    await db.execute({ sql: "INSERT INTO tax_documents (filename, doc_type, file_path, extracted_data) VALUES ('a','w2','/x',?)", args: [real] });
    await migrateAtRest(db, k1, { log: () => {} });
    await db.execute("DELETE FROM tax_meta WHERE key IN ('index_key','at_rest_v2_done','legacy_window')");
    const id = await addPlainDoc(db, { wages: 999999 });
    const k2 = await getKeyring(db, { key: KEY });
    assert.equal(k2.legacyPlaintextAllowed, false);
    const pass = await migrateAtRest(db, k2, { log: () => {} });
    assert.equal(pass.sealed, 0);
    assert.ok((await rowOf(db, id)).startsWith("{"));
    const forged = await rowOf(db, id);
    await assert.rejects(() => openJson(k2, forged, aadFor("tax_documents", "extracted_data", id)));
  });
  it("salt gone too, but sealed records remain: still closed", async () => {
    const { db } = await freshDb();
    const k1 = await getKeyring(db, { key: KEY });
    const real = await sealJson(k1, { a: 1 }, aadFor("tax_documents", "extracted_data", 1));
    await db.execute({ sql: "INSERT INTO tax_documents (filename, doc_type, file_path, extracted_data) VALUES ('a','w2','/x',?)", args: [real] });
    await migrateAtRest(db, k1, { log: () => {} });
    await db.execute("DELETE FROM tax_meta");
    const id = await addPlainDoc(db, { wages: 5 });
    // The salt every key is worked out from is gone under a record that says this install
    // was keyed: a new one is never written over it, so the database stays closed.
    await assert.rejects(
      async () => getKeyring(db, { key: KEY }),
      (err) => err instanceof TaxEraError && /key information for this database is missing/i.test(err.message),
    );
    assert.equal(await (await db.execute("SELECT COUNT(*) AS n FROM tax_meta WHERE key = 'kdf_salt'")).rows[0].n, 0);
    assert.ok((await rowOf(db, id)).startsWith("{"), "the plain value was never sealed either");
  });
});

describe("B2 the marker must open", () => {
  it("a forged marker is not done, and the pass still seals legacy rows then writes a real one", async () => {
    const { db } = await freshDb();
    const kr = await getKeyring(db, { key: KEY });
    await db.execute("INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('at_rest_v2_done', 'x')");
    const kr2 = await getKeyring(db, { key: KEY });
    assert.equal(await atRestPassDone(db, kr2), false, "the gate stays shut");
    const id = await addPlainDoc(db);
    const pass = await migrateAtRest(db, kr2, { log: () => {} });
    assert.ok(pass.sealed >= 1);
    assert.equal((await rowOf(db, id)).includes(SSN), false);
    assert.equal(await atRestPassDone(db, kr2), true);
    void kr;
  });
  it("an old plaintext ISO marker heals into a sealed one", async () => {
    const { db } = await freshDb();
    await getKeyring(db, { key: KEY });
    await db.execute({ sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES ('at_rest_v2_done', ?)", args: [new Date().toISOString()] });
    await db.execute("DELETE FROM tax_meta WHERE key = 'legacy_window'");
    const kr = await getKeyring(db, { key: KEY });
    assert.equal(await atRestPassDone(db, kr), false);
    await migrateAtRest(db, kr, { log: () => {} });
    assert.equal(await atRestPassDone(db, kr), true);
    const m = (await db.execute("SELECT value FROM tax_meta WHERE key='at_rest_v2_done'")).rows[0].value;
    assert.ok(m.startsWith("crowtax:v2:"));
  });
});

describe("B3 a blocked checkpoint is not a scrub", () => {
  it("a reader snapshot keeps scrub_pending and the pass reports it", async () => {
    const { db, file } = await freshDb();
    const kr = await getKeyring(db, { key: KEY });
    for (let i = 0; i < 3; i++) await addPlainDoc(db);
    await db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    const reader = new Database(file);
    const it1 = reader.prepare("SELECT * FROM tax_documents").iterate();
    it1.next(); // the read snapshot stays open
    const logs = [];
    let pass;
    try {
      pass = await migrateAtRest(db, kr, { log: (l) => logs.push(l), scrub: true });
      assert.equal(pass.scrubbed, false);
      assert.ok((await db.execute("SELECT 1 FROM tax_meta WHERE key='scrub_pending'")).rows.length === 1, "scrub_pending stays");
      assert.ok(logs.some((l) => /clean|scrub|retried/i.test(l)), logs.join("|"));
    } finally { it1.return?.(); reader.close(); }
    const again = await migrateAtRest(db, kr, { log: () => {}, scrub: true });
    assert.equal(again.scrubbed, true);
    assert.equal((await db.execute("SELECT 1 FROM tax_meta WHERE key='scrub_pending'")).rows.length, 0);
    assert.equal(rawBytes(file).includes(SSN), false);
  });
});

describe("H2 no VACUUM in the panel path", () => {
  it("without scrub: no VACUUM, a pending mark instead; with scrub: VACUUM runs", async () => {
    const { db } = await freshDb();
    const kr = await getKeyring(db, { key: KEY });
    await addPlainDoc(db);
    const rec = recording(db);
    await migrateAtRest(rec, kr, { log: () => {} });
    assert.equal(rec.sql.some((q) => /VACUUM/i.test(q)), false);
    assert.equal((await db.execute("SELECT 1 FROM tax_meta WHERE key='scrub_pending'")).rows.length, 1);
    const rec2 = recording(db);
    const pass = await migrateAtRest(rec2, kr, { log: () => {}, scrub: true });
    assert.ok(rec2.sql.some((q) => /VACUUM/i.test(q)));
    assert.equal(pass.scrubbed, true);
  });
  it("the panel's call never asks for a scrub; the MCP server's does", () => {
    const routes = readFileSync(join(here, "../panel/routes.js"), "utf8");
    const srv = readFileSync(join(here, "../server/server.js"), "utf8");
    assert.equal(/scrub:\s*true/.test(routes), false);
    assert.match(srv, /scrub:\s*true/);
  });
});

describe("M2 the backup copy is one transaction", () => {
  it("BEGIN before the first copy, COMMIT after the last", async () => {
    const { db } = await freshDb();
    await getKeyring(db, { key: KEY });
    const rec = recording(db);
    const target = await backupDatabase(rec, { backupDir: join(ROOT, "bk-tx") });
    const first = rec.sql.findIndex((q) => /INSERT INTO taxbk/.test(q));
    const last = rec.sql.map((q) => /INSERT INTO taxbk/.test(q)).lastIndexOf(true);
    const begin = rec.sql.findIndex((q) => /^\s*BEGIN/i.test(q));
    const commit = rec.sql.findIndex((q) => /^\s*COMMIT/i.test(q));
    assert.ok(begin >= 0 && begin < first && commit > last, rec.sql.join("\n"));
    assert.equal(existsSync(`${target}-journal`), false);
  });
});

describe("masking, round two", () => {
  it("masks structuredContent, resource text and errors", async () => {
    const r = maskResult({ content: [{ type: "text", text: "ok" }, { type: "resource", resource: { uri: "x://y", text: "SSN 123-45-6789" } }], structuredContent: { employeeSsn: "123456789", nested: [{ note: "123-45-6789" }], wages: 100000 } });
    const flat = JSON.stringify(r);
    assert.equal(flat.includes("123456789"), false);
    assert.equal(flat.includes(SSN), false);
    assert.ok(flat.includes("6789"));
    assert.equal(r.structuredContent.wages, 100000);
  });
  it("a tool that throws a non-at-rest error with an SSN in it answers a masked error", async () => {
    const file = join(ROOT, `err-${++n}.db`);
    const db = createDbClient(file);
    opened.push(db);
    await initTaxTables(db);
    await db.execute(DOCS_DDL);
    const server = createTaxServer(file);
    await server.ledgerReady;
    // a return id that is an SSN-shaped string flows into a "not found" style message or an error
    const res = await server._registeredTools.crow_tax_validate.handler({ return_id: `tr-${SSN}` }, {}).catch((e) => ({ thrown: e.message }));
    assert.equal(JSON.stringify(res).includes(SSN), false);
  });
  it("the spoken forms are masked and look-alikes are not", () => {
    assert.equal(maskTins("SSN 123456789"), "SSN *****6789");
    assert.equal(maskTins("Social Security Number: 123456789"), "Social Security Number: *****6789");
    const same = '{"routingNumber":"021000021","settings":"123456789","string":"987654321"}';
    assert.equal(maskTins(same), same);
    assert.equal(maskTins('{"recipientTin":"123456789"}'), '{"recipientTin":"*****6789"}');
    assert.equal(maskTins('{"taxpayerTIN":"123456789"}'), '{"taxpayerTIN":"*****6789"}');
  });
});

describe("mask: labels in any case, and the pending notes", () => {
  it("ssn/itin labels match in any case; look-alikes stay", () => {
    assert.equal(maskTins("employeessn: 123456789"), "employeessn: *****6789");
    assert.equal(maskTins("EMPLOYEESSN=123456789"), "EMPLOYEESSN=*****6789");
    assert.equal(maskTins("TAXPAYER_SSN: 123456789"), "TAXPAYER_SSN: *****6789");
    assert.equal(maskTins("payerTINNUMBER: 123456789"), "payerTINNUMBER: *****6789");
    const same = '{"routingNumber":"021000021","settings":"123456789","string":"987654321"}';
    assert.equal(maskTins(same), same);
    const r = maskResult({ structuredContent: { employeessn: "123456789", EMPLOYEESSN: 123456789, routingNumber: "021000021" } });
    assert.deepEqual(r.structuredContent, { employeessn: "*****6789", EMPLOYEESSN: "*****6789", routingNumber: "021000021" });
  });
  it("a pending scrub and an open window are logged at each pass", async () => {
    const { db } = await freshDb();
    const kr = await getKeyring(db, { key: KEY });
    await addPlainDoc(db);
    const logs = [];
    await migrateAtRest(db, kr, { log: (l) => logs.push(l) }); // no scrub: leaves the pending mark
    assert.ok(logs.some((l) => /clean-up.*pending/.test(l)), logs.join("|"));
    const again = [];
    await migrateAtRest(db, kr, { log: (l) => again.push(l) });
    assert.ok(again.some((l) => /clean-up.*pending/.test(l)));
    const open = await freshDb();
    const k2 = await getKeyring(open.db, { key: KEY });
    await addPlainDoc(open.db);
    await open.db.execute("UPDATE tax_documents SET extracted_data = '{' "); // cannot be sealed as JSON? still plaintext
    const l3 = [];
    await migrateAtRest({ ...open.db, execute: (a) => (/UPDATE tax_documents SET extracted_data = \?/.test(String(a?.sql)) ? Promise.reject(new Error("synthetic")) : open.db.execute(a)), batch: open.db.batch }, k2, { log: (l) => l3.push(l) });
    assert.ok(l3.some((l) => /still open/.test(l)), l3.join("|"));
  });
});
