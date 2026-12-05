#!/usr/bin/env node

/**
 * Crow Tax — T4a review fixes: the Exception 2 summary rows are in the packet, the statement
 * is grouped and ties to them, row names are plain words, the wash sale shows on its row,
 * a stale statement file is removed, and the printable statement is encrypted at rest.
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t4a-fix.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";
import { join } from "node:path";

const KEY = "test-key-5b5b5b5b5b5b5b5b";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t4a-fix-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { buildForm8949 } from "../engine/forms/f8949.js";
import { buildFilingPacket, PACKET_FILES, TIE_FAILURE_MESSAGE } from "../engine/outputs/packet.js";
import { isUsableSsn, packetSummaryText } from "../server/packet.js";
import { buildStatement, statementCsv, statementTies } from "../engine/outputs/statement.js";
import { WORKSHEETS_APPENDIX_MARKER } from "../engine/outputs/worksheets.js";
import { parse1099Summary } from "../engine/ingest/form1099-b-da.js";
import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring, listOutputs, readOutput, taxOutputDir } from "../server/at-rest.js";
import { MAGIC } from "../server/documents-crypto.js";
import { upsertRecord, readLedger } from "../server/ledger-db.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";
import { RAW_LEAKS } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** Two brokers, Part I and Part II boxes, an engine-found wash sale, ugly internal ids. */
function book() {
  const ugly = "h-0123456789abcdef-3";
  return ledger({
    accounts: [
      acct("BRK", "taxable", "taxpayer", { name: "Main Brokerage", custodian: "Acme Brokerage" }),
      acct("BRK2", "taxable", "taxpayer", { name: "Other Account", custodian: "Other Broker" }),
    ],
    lots: [
      lot("a1b2c3d4-0000-4000-8000-000000000001", "BRK", "WSHX", 10, "2026-01-02", 1000, { assetClass: "stock", source: "coinbase-history", sourceRowId: `${ugly}:lot` }),
      lot("a1b2c3d4-0000-4000-8000-000000000002", "BRK", "WSHX", 10, "2026-03-10", 500, { assetClass: "stock" }),
    ],
    dispositions: [
      // Broker rows (covered, with a wash adjustment so they stay on the pages).
      sale("D1", "BRK", "ACME7", 10, "2026-05-01", 500, { assetClass: "stock", reportedForm: "1099-B", box: "A", reportedBasis: 400, basisReported: true, acquiredAt: "2026-01-06", adjustments: [{ code: "W", amount: 100 }] }),
      sale("D2", "BRK", "ACME8", 10, "2026-05-02", 800, { assetClass: "stock", reportedForm: "1099-B", box: "A", reportedBasis: 900, basisReported: true, acquiredAt: "2026-01-07", adjustments: [{ code: "B", amount: -50 }] }),
      sale("D3", "BRK2", "OTHR1", 10, "2026-05-04", 600, { assetClass: "stock", reportedForm: "1099-B", box: "A", reportedBasis: 610, basisReported: true, acquiredAt: "2026-01-08", adjustments: [{ code: "E", amount: -5 }] }),
      sale("D4", "BRK2", "LONG1", 10, "2026-06-04", 900, { assetClass: "stock", reportedForm: "1099-B", box: "D", reportedBasis: 700, basisReported: true, acquiredAt: "2020-01-08", adjustments: [{ code: "E", amount: -5 }] }),
      sale("D5", "BRK", "LONG2", 10, "2026-06-05", 300, { assetClass: "stock", reportedForm: "1099-B", box: "E", reportedBasis: 250, basisReported: false, acquiredAt: "2020-01-08" }),
      // The engine's own wash sale: a loss, then the same stock bought again within 30 days.
      sale(`${ugly}-sale`, "BRK", "WSHX", 10, "2026-03-01", 600, { assetClass: "stock", reportedForm: "none", box: "unknown", lotId: "a1b2c3d4-0000-4000-8000-000000000001", matchedLots: [{ lotId: "a1b2c3d4-0000-4000-8000-000000000001", units: 10 }], idMethod: "specific", source: "coinbase-history", sourceRowId: `${ugly}:sale` }),
      sale("@BAD", "BRK2", "ZZ", 5, "2026-07-01", 250, { assetClass: "stock", reportedForm: "none", box: "unknown" }),
    ],
  });
}

const packetOf = () => buildFilingPacket({ ledger: book(), year: 2026, madeOn: "2026-11-30", ledgerRef: "abc123def456" });
const textOf = (packet, name) => packet.files.find((f) => f.name === name)?.text;
const userText = (packet) => [PACKET_FILES.guide, PACKET_FILES.csv, PACKET_FILES.worksheets, PACKET_FILES.summaryRows, PACKET_FILES.statement]
  .map((name) => textOf(packet, name) ?? "")
  .map((text) => text.split(WORKSHEETS_APPENDIX_MARKER)[0])
  .join("\n");

describe("T4a fixes", () => {
  it("test_summary_rows_in_guide_and_csv_tie_to_the_statement", () => {
    const packet = packetOf();
    const e2 = buildForm8949(book(), 2026, { exception1: true, exception2: true, allowBlocked: true });
    const summaryRows = e2.pages.flatMap((p) => p.rows);
    assert.ok(summaryRows.length >= 3);
    const guide = textOf(packet, PACKET_FILES.guide);
    const csv = textOf(packet, PACKET_FILES.summaryRows);
    for (const row of summaryRows) {
      assert.ok(row.a.endsWith("see attached statement"));
      assert.ok(guide.includes(`(a) Description: ${row.a}`), `guide lists ${row.a}`);
      assert.ok(guide.includes(`(f) Code(s): ${row.f}`));
      assert.ok(csv.includes(`${row.a},,,`) || csv.includes(`"${row.a}",,,`), `csv has ${row.a}`);
      assert.ok(row.f.includes("M"));
    }
    // The CSV of the lines has the same columns as the main 8949 CSV.
    assert.equal(csv.split("\r\n")[0], textOf(packet, PACKET_FILES.csv).split("\r\n")[0]);

    // Every broker subtotal on the statement equals its summary row, to the cent.
    const statement = buildStatement(e2);
    assert.equal(statementTies(statement), true);
    assert.equal(packet.ready, false, "a blocked row keeps the packet not ready");
    for (const part of statement.parts) for (const box of part.boxes) for (const b of box.brokers) {
      const row = summaryRows.find((r) => r.rowId === `summary:${box.box}:${b.broker}`);
      for (const key of ["d", "e", "g", "h"]) assert.equal(b.totals[key], row[key], `${box.box} ${b.broker} ${key}`);
    }
    // A statement that does not tie is not ready.
    statement.parts[0].boxes[0].brokers[0].totals.d += 1;
    assert.equal(statementTies(statement), false);
  });

  it("test_statement_grouped_by_part_box_broker_with_subtotals", () => {
    const e2 = buildForm8949(book(), 2026, { exception1: true, exception2: true, allowBlocked: true });
    const statement = buildStatement(e2);
    assert.deepEqual(statement.parts.map((p) => p.part), ["I", "II"]);
    const boxesOf = (part) => statement.parts.find((p) => p.part === part).boxes.map((b) => b.box);
    assert.deepEqual(boxesOf("I"), ["A", "C"]);
    assert.deepEqual(boxesOf("II"), ["D", "E"]);
    const boxA = statement.parts[0].boxes[0];
    assert.deepEqual(boxA.brokers.map((b) => b.broker), ["Acme Brokerage", "Other Broker"]);
    // Box A at Acme: D1 500/400/+100/200 and D2 800/900/-50/-150: 1300, 1300, 50, 50.
    const acme = boxA.brokers[0];
    assert.deepEqual(acme.totals, { d: 1300, e: 1300, g: 50, h: 50 });
    assert.deepEqual(boxA.totals, { d: 1900, e: 1910, g: 45, h: 35 });

    const csv = statementCsv(statement).trimEnd().split("\r\n");
    const types = csv.slice(1).map((l) => l.split(",")[3]);
    // Detail lines, then the broker subtotal, then the next broker, then the box total.
    assert.ok(types.indexOf("BROKER SUBTOTAL") > types.indexOf("DETAIL"));
    assert.equal(types.filter((t) => t === "BOX TOTAL").length, statement.parts.flatMap((p) => p.boxes).length);
    // Part I lines all come before Part II lines.
    const partsInOrder = csv.slice(1).map((l) => l.split(",")[0]);
    assert.deepEqual(partsInOrder, [...partsInOrder].sort());
    assert.ok(csv.some((l) => l.startsWith("I,A,Acme Brokerage,BROKER SUBTOTAL,Subtotal for Acme Brokerage,,,1300.00,1300.00,,50.00,50.00")));
    assert.ok(csv.some((l) => l.startsWith("I,A,,BOX TOTAL,Total for box A,,,1900.00,1910.00,,45.00,35.00")));
  });

  it("test_no_raw_ids_in_user_text", () => {
    const text = userText(packetOf());
    assert.ok(text.length > 1000);
    for (const pattern of RAW_LEAKS) assert.doesNotMatch(text, pattern, `${pattern} leaked`);
    assert.ok(!text.includes("a1b2c3d4-0000"));
    assert.ok(!text.includes("h-0123456789abcdef"));
    assert.ok(!text.includes("@BAD"));
    // Blocked and check lines read as words: what was sold, when, where.
    assert.match(text, /5 ZZ sold 07\/01\/2026 in Other Broker/);
    // One naming rule: the custodian, in labels and on summary lines alike.
    // (The list of every recorded account in the notes names accounts as the person entered them.)
    const rowText = text.split("\n").filter((line) => !line.includes("cross-account check")).join("\n");
    assert.ok(!rowText.includes("Other Account") && !rowText.includes("Main Brokerage"));
    assert.match(text, /Other Broker see attached statement/);
    // The ids are in the worksheets' appendix and nowhere above it.
    const worksheets = textOf(packetOf(), PACKET_FILES.worksheets);
    assert.ok(worksheets.split(WORKSHEETS_APPENDIX_MARKER)[1].includes("h-0123456789abcdef"));
  });

  it("test_wash_link_shows_on_the_w_row", () => {
    const packet = packetOf();
    const worksheets = textOf(packet, PACKET_FILES.worksheets);
    const row = worksheets.split("\n").findIndex((l) => l.includes("10 WSHX"));
    assert.ok(row > 0);
    const block = worksheets.split("\n").slice(row, row + 5).join("\n");
    assert.match(block, /codes W/);
    // 600 - 1000 = -400 loss, all of it washed by the 10 units bought on 2026-03-10.
    assert.match(block, /wash sale: \$400\.00 of the loss is not allowed because 10 replacement units were bought 2026-03-10/);
    const trace = packet.build.trace.find((t) => t.washedBy.length > 0);
    assert.deepEqual(trace.washedBy, [{ amount: 400, units: 10, boughtOn: "2026-03-10" }]);
  });

  it("test_schedule_d_lines_in_order", () => {
    const packet = packetOf();
    assert.deepEqual(packet.worksheets.scheduleDLines.map((l) => l.line), ["1a", "1b", "2", "3", "8a", "8b", "9", "10"]);
    const text = textOf(packet, PACKET_FILES.worksheets);
    const at = (line) => text.indexOf(`  Line ${line}:`);
    assert.ok(at("1a") < at("1b") && at("1b") < at("2") && at("3") < at("8a") && at("8a") < at("8b") && at("9") < at("10"));
  });

  it("test_blocked_rows_notes_in_csv_line_and_formula_guard_mentioned", () => {
    const packet = packetOf();
    const csv = textOf(packet, PACKET_FILES.csv);
    const blocked = csv.split("\r\n").find((l) => l.includes("BLOCKED"));
    assert.match(blocked, /cannot be filed yet/);
    assert.match(textOf(packet, PACKET_FILES.guide), /put in front of it, so a spreadsheet does not run it as a formula/);
    // Limits are stated as last season's, with the check to repeat.
    assert.match(textOf(packet, PACKET_FILES.guide), /As of the program's tax year 2025 limitations page/);
    assert.doesNotMatch(textOf(packet, PACKET_FILES.guide), /add up the totals/);
    assert.match(textOf(packet, PACKET_FILES.guide), /item D2/);
  });

  it("test_files_say_when_and_from_which_ledger", () => {
    const packet = packetOf();
    for (const name of [PACKET_FILES.guide, PACKET_FILES.worksheets, PACKET_FILES.preseason]) {
      assert.match(textOf(packet, name).split("\n")[1], /^Made on 2026-11-30\. Made from ledger reference abc123def456\.$/);
    }
  });

  it("test_m1_box_total_without_adjustments_names_exception_1", () => {
    const make = (extra) => JSON.stringify(parse1099Summary(
      { form: "1099-DA", taxYear: 2026, payer: "Example Digital Exchange", boxes: [{ code: "G", proceeds: "5000", basis: "3010", ...extra }] },
      { accountId: "A" },
    ));
    assert.match(make({}), /nothing to adjust, so the form allows it to go straight onto Schedule D/);
    assert.match(make({}), /line 1a for short-term, line 8a for long-term/);
    // A total with an adjustment cannot go that way: it still names the attached statement.
    const adjusted = make({ washDisallowed: "100" });
    assert.doesNotMatch(adjusted, /nothing to adjust/);
    assert.match(adjusted, /Exception 2/);
  });
});

describe("T4a fixes: the stored packet", () => {
  async function setup(name) {
    const dir = join(ROOT, name);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "tax.db");
    const db = createDbClient(path);
    opened.push(db);
    await initTaxTables(db);
    const server = createTaxServer(path);
    await server.ledgerReady;
    return { db, server };
  }
  const hex = (text) => Buffer.from(text, "latin1").toString("hex").toUpperCase();
  // pdf-lib deflates each page's content: open them so the drawn text can be searched.
  const pdfText = (bytes) => {
    const out = [];
    let at = 0;
    for (;;) {
      const start = bytes.indexOf("stream", at, "latin1");
      if (start < 0) break;
      const from = start + (bytes[start + 6] === 13 ? 8 : 7);
      const end = bytes.indexOf("endstream", from, "latin1");
      if (end < 0) break;
      try { out.push(inflateSync(bytes.subarray(from, end)).toString("latin1")); } catch { /* not a deflated stream */ }
      at = end + 9;
    }
    return out.join("\n").toUpperCase();
  };
  const call = (server, tool, params) => server._registeredTools[tool].handler(params, {});
  const files = (dir) => readdirSync(dir).flatMap((e) => (statSync(join(dir, e)).isDirectory() ? files(join(dir, e)) : [join(dir, e)]));

  async function seedRows(db, keyring, withDetail) {
    const accountId = (await upsertRecord(db, keyring, "accounts", { householdId: "default", source: "t4a-fix", sourceRowId: "acct", name: "Sample Brokerage", accountType: "taxable", owner: "taxpayer" })).id;
    if (withDetail) {
      await upsertRecord(db, keyring, "dispositions", {
        householdId: "default", source: "t4a-fix", sourceRowId: "row-1", accountId, asset: "ACMEZ", assetClass: "stock",
        units: 10, disposedAt: "2026-05-01", proceeds: 500, reportedForm: "1099-B", box: "A", reportedBasis: 400,
        basisReported: true, acquiredAt: "2026-01-06", adjustments: [{ code: "W", amount: 100 }],
      });
    }
    return accountId;
  }

  it("test_packet_removes_stale_statement_and_encrypts_the_pdf", async () => {
    const { db, server } = await setup("stale");
    const id = (await call(server, "crow_tax_new_return", { tax_year: 2026, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "123456789" })).content[0].text.match(/ID: (tr-\S+)/)[1];
    const keyring = await getKeyring(db, { key: KEY });
    await seedRows(db, keyring, true);

    const first = await call(server, "crow_tax_filing_packet", { return_id: id });
    assert.ok(!first.isError, first.content[0].text);
    assert.match(first.content[0].text, /name and Social Security number from your return/);
    let names = await listOutputs(taxOutputDir(), id);
    assert.ok(names.includes(PACKET_FILES.statement) && names.includes(PACKET_FILES.statementPdf) && names.includes(PACKET_FILES.summaryRows));

    // The PDF is sealed on disk, opens with the key as a PDF, and the SSN is nowhere plain.
    for (const file of files(join(process.env.CROW_HOME, "tax-output"))) {
      const bytes = readFileSync(file);
      assert.ok(bytes.subarray(0, MAGIC.length).equals(MAGIC), file);
      assert.ok(!bytes.includes(Buffer.from("123456789")) && !bytes.includes(Buffer.from("%PDF")), file);
    }
    const pdf = await readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.statementPdf, keys: [KEY] });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");

    // The rows go away; a new packet removes the statement files, so no old figure stays.
    await db.execute({ sql: "DELETE FROM tax_dispositions", args: [] });
    const second = await call(server, "crow_tax_filing_packet", { return_id: id });
    assert.ok(!second.isError, second.content[0].text);
    names = await listOutputs(taxOutputDir(), id);
    for (const gone of [PACKET_FILES.statement, PACKET_FILES.statementPdf, PACKET_FILES.summaryRows]) {
      assert.ok(!names.includes(gone), `${gone} is removed`);
    }
    assert.ok(names.includes(PACKET_FILES.guide));
  });

  it("test_statement_name_and_ssn_blank_when_the_return_holds_none", async () => {
    const { db, server } = await setup("blank");
    const id = (await call(server, "crow_tax_new_return", { tax_year: 2026, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "000000000" })).content[0].text.match(/ID: (tr-\S+)/)[1];
    // Replace the return's data with one that has no Social Security number.
    const { sealJson, aadFor, openJson } = await import("../server/at-rest.js");
    const keyring = await getKeyring(db, { key: KEY });
    const row = (await db.execute({ sql: "SELECT data FROM tax_returns WHERE id = ?", args: [id] })).rows[0];
    const data = await openJson(keyring, row.data, aadFor("tax_returns", "data", id));
    data.taxpayer.ssn = "";
    await db.execute({ sql: "UPDATE tax_returns SET data = ? WHERE id = ?", args: [await sealJson(keyring, data, aadFor("tax_returns", "data", id)), id] });
    await seedRows(db, keyring, true);
    const made = await call(server, "crow_tax_filing_packet", { return_id: id });
    assert.ok(!made.isError, made.content[0].text);
    assert.match(made.content[0].text, /blank lines for your name and Social Security number, because they were not on your return/);
    assert.doesNotMatch(made.content[0].text, /did not ask for or store/);
    // No number is printed: the blank lines are, and the placeholder is not.
    const pdf = await readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.statementPdf, keys: [KEY] });
    assert.ok(pdfText(pdf).includes(hex("___-__-____")), "blank SSN line");
    assert.ok(!pdfText(pdf).includes(hex("000-00-0000")));
    assert.ok(!pdfText(pdf).includes(hex("taken from your return")));
  });

  it("test_placeholder_ssn_is_never_printed", async () => {
    for (const bad of ["000000000", "000121234", "666121234", "900121234", "999121234", "123001234", "123450000", "12345678", ""]) {
      assert.equal(isUsableSsn(bad), false, bad);
    }
    assert.equal(isUsableSsn("123456789"), true);
    const { db, server } = await setup("placeholder");
    // crow_tax_new_return with the 000000000 the prepare tool stores when it has no number.
    const id = (await call(server, "crow_tax_new_return", { tax_year: 2026, filing_status: "single", taxpayer_name: "A Sample", taxpayer_ssn: "000000000" })).content[0].text.match(/ID: (tr-\S+)/)[1];
    await seedRows(db, await getKeyring(db, { key: KEY }), true);
    const made = await call(server, "crow_tax_filing_packet", { return_id: id });
    assert.match(made.content[0].text, /because they were not on your return/);
    const pdf = await readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.statementPdf, keys: [KEY] });
    assert.ok(pdfText(pdf).includes(hex("___-__-____")));
    assert.ok(!pdfText(pdf).includes(hex("000-00-0000")) && !pdfText(pdf).includes(hex("taken from your return")));
  });

  it("test_valid_ssn_and_spouse_are_printed_from_the_return", async () => {
    const { db, server } = await setup("valid");
    const id = (await call(server, "crow_tax_new_return", { tax_year: 2026, filing_status: "mfj", taxpayer_name: "A Sample", taxpayer_ssn: "123456789", spouse_name: "B Sample", spouse_ssn: "987654321" })).content[0].text.match(/ID: (tr-\S+)/)[1];
    await seedRows(db, await getKeyring(db, { key: KEY }), true);
    const made = await call(server, "crow_tax_filing_packet", { return_id: id });
    assert.match(made.content[0].text, /name and Social Security number from your return/);
    const pdf = await readOutput({ dir: taxOutputDir(), returnId: id, name: PACKET_FILES.statementPdf, keys: [KEY] });
    assert.ok(pdfText(pdf).includes(hex("Name: A Sample")) || pdfText(pdf).includes(hex("A Sample")));
    assert.ok(pdfText(pdf).includes(hex("123-45-6789")));
    assert.ok(pdfText(pdf).includes(hex("Spouse: B Sample")), "the spouse is named on a joint return");
  });

  it("test_tie_failure_has_its_own_message_and_the_guide_says_it", () => {
    const packet = buildFilingPacket({ ledger: book(), year: 2026, madeOn: "2026-11-30", ledgerRef: "abc", tieCheck: () => false });
    assert.equal(packet.tied, false);
    assert.equal(packet.ready, false);
    const guide = packet.files.find((f) => f.name === PACKET_FILES.guide).text;
    assert.ok(guide.includes(TIE_FAILURE_MESSAGE));
    assert.match(guide.split("\n")[1], /^Made on/);
    // With nothing blocked, the message is the tie failure alone, not "0 rows".
    const text = packetSummaryText({ names: ["a"], ready: false, tied: false, blockedCount: 0, identity: null });
    assert.match(text, /does not add up to its summary lines/);
    assert.doesNotMatch(text, /0 rows|NOT READY TO FILE/);
    assert.ok(packetOk(true));
  });
});

function packetOk(value) { return value === true; }
