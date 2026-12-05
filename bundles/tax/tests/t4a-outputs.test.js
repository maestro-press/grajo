#!/usr/bin/env node

/**
 * Crow Tax — T4a: the filing outputs, made from one synthetic ledger.
 *
 * The ledger (year 2026, every value synthetic) holds:
 *   - H1  a covered stock sale with a wash-sale code from the broker: box A, a page row;
 *   - H2  a covered stock sale with nothing to adjust: Exception 1 (Schedule D line 1a);
 *   - C1  an uncovered coin sale out of one lot, held over a year: box E... or its digital box;
 *   - Z1  a coin sale on 2026-01-01 carrying the time-zone check (a note, never a block);
 *   - N1  a sale with no lot and no basis: BLOCKED ("needs basis").
 *
 * Run: node --test tests/t4a-outputs.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildForm8949 } from "../engine/forms/f8949.js";
import { buildFfffGuide, FFFF_LIMITS } from "../engine/outputs/ffff-guide.js";
import { buildForm8949Csv, F8949_CSV_COLUMNS } from "../engine/outputs/f8949-csv.js";
import { buildWorksheets, renderWorksheetsText } from "../engine/outputs/worksheets.js";
import { PRESEASON_ITEMS, renderPreseasonText } from "../engine/outputs/preseason.js";
import { buildFilingPacket, PACKET_FILES } from "../engine/outputs/packet.js";
import { TIME_ZONE_REASON } from "../engine/informational-notes.js";
import { acct, ledger, lot, sale } from "./helpers/lots-builders.js";

function book({ withBlocked = true } = {}) {
  return ledger({
    accounts: [
      acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" }),
      acct("EXC", "taxable", "taxpayer", { name: "Sample Exchange" }),
    ],
    lots: [
      lot("L-COIN", "EXC", "COINX", 2, "2024-03-01", 1000, { assetClass: "digital_asset", source: "history-test", sourceRowId: "buy-7" }),
      lot("L-COIN2", "EXC", "COINY", 1, "2025-12-15", 500, { assetClass: "digital_asset" }),
    ],
    dispositions: [
      sale("H1", "BRK", "ACME7", 10, "2026-05-01", 500, {
        assetClass: "stock", reportedForm: "1099-B", box: "A", reportedBasis: 400, basisReported: true,
        acquiredAt: "2026-01-06", adjustments: [{ code: "W", amount: 100 }],
      }),
      sale("H2", "BRK", "ACME8", 10, "2026-05-02", 1000, {
        assetClass: "stock", reportedForm: "1099-B", box: "A", reportedBasis: 700, basisReported: true,
        acquiredAt: "2026-01-05",
      }),
      sale("C1", "EXC", "COINX", 1, "2026-06-10", 900, {
        assetClass: "digital_asset", source: "history-test", sourceRowId: "sell-9", lotId: "L-COIN",
        matchedLots: [{ lotId: "L-COIN", units: 1 }], idMethod: "specific",
      }),
      sale("Z1", "EXC", "COINY", 1, "2026-01-01", 600, {
        assetClass: "digital_asset", lotId: "L-COIN2", matchedLots: [{ lotId: "L-COIN2", units: 1 }],
        idMethod: "specific", needsReview: [TIME_ZONE_REASON],
      }),
      ...(withBlocked ? [sale("N1", "EXC", "BETA", 5, "2026-07-01", 250, { assetClass: "stock", reportedForm: "none", box: "unknown" })] : []),
    ],
  });
}

const packetOf = (b = book()) => buildFilingPacket({ ledger: b, year: 2026 });

describe("T4a: filing outputs", () => {
  it("test_ffff_guide_rows_match_8949", () => {
    const build = buildForm8949(book(), 2026, { exception1: true, allowBlocked: true });
    const guide = buildFfffGuide(build);

    const onForm = build.pages.flatMap((page) => page.rows.map((row, i) => ({ box: page.box, page: page.page, line: i + 1, row })));
    assert.ok(onForm.length >= 2, "the fixture puts several rows on Form 8949");
    assert.equal(guide.rows.length, onForm.length, "one guide row per 8949 row");
    guide.rows.forEach((g, i) => {
      assert.equal(g.order, i + 1, "numbered in entry order");
      assert.equal(g.box, onForm[i].box);
      assert.equal(g.page, onForm[i].page);
      assert.equal(g.line, onForm[i].line);
      assert.equal(g.description, onForm[i].row.a);
      assert.equal(g.proceeds, onForm[i].row.d);
      assert.equal(g.basis, onForm[i].row.e);
      assert.equal(g.codes, onForm[i].row.f);
      assert.equal(g.gainLoss, onForm[i].row.h);
    });
    // The order is the form's own: box letters never go backwards.
    const letters = guide.rows.map((r) => r.box);
    assert.deepEqual([...letters].sort(), letters);
    // The Exception 1 row (H2) is not typed on the form.
    assert.ok(!guide.rows.some((r) => r.description.includes("ACME8")));

    // The limits, in the guide's own words.
    for (const limit of FFFF_LIMITS) assert.ok(guide.text.includes(limit));
    assert.match(guide.text, /no attachments/i);
    assert.match(guide.text, /Form 8453/);
    assert.match(guide.text, /must be mailed/i);
    assert.match(guide.text, /Do the Math/);
    // Boxes G to L are said plainly to be unverified, and the guide says it applies here.
    assert.match(guide.text, /UNVERIFIED[^\n]*boxes G, H, I, J, K and L/);
    assert.match(guide.text, /boxes G to L, so the check above applies/);
    // Every row's figures are on the page.
    for (const g of guide.rows) assert.ok(guide.text.includes(`Box ${g.box} (Part ${g.part}), page ${g.page}, line ${g.line}`));
  });

  it("test_csv_columns", () => {
    const build = buildForm8949(book(), 2026, { exception1: true, allowBlocked: true });
    const [header, ...lines] = buildForm8949Csv(build).trimEnd().split("\r\n");
    assert.deepEqual(header.split(","), [...F8949_CSV_COLUMNS]);
    assert.deepEqual(F8949_CSV_COLUMNS, [
      "part", "box", "page", "row", "description", "date_acquired", "date_sold",
      "proceeds", "cost_basis", "codes", "adjustment", "gain_or_loss", "status", "notes",
    ]);
    const pageRows = build.pages.reduce((n, p) => n + p.rows.length, 0);
    assert.equal(lines.length, pageRows + build.blocked.length, "every page row and every blocked row is a line");
    // H1: 500 - 400 + 100 = 200, code W.
    const h1 = lines.find((l) => l.includes("ACME7"));
    assert.ok(h1.includes(",500.00,400.00,W,100.00,200.00,READY,"), h1);
    // The blocked row is a line, marked, with no figures.
    const blocked = lines.find((l) => l.includes("BLOCKED"));
    assert.ok(blocked.startsWith(",,,,5 BETA sold 07/01/2026 in Sample Exchange,"), blocked);
    assert.match(blocked, /cannot be filed yet/);
  });

  it("test_csv_guards_formula_cells", () => {
    const build = buildForm8949(book(), 2026, { exception1: true, allowBlocked: true });
    build.pages[0].rows[0].a = "=HYPERLINK(\"x\")";
    const csv = buildForm8949Csv(build);
    assert.ok(csv.includes("\"'=HYPERLINK(\"\"x\"\")\""), csv);
  });

  it("test_preseason_items_present", () => {
    const ids = PRESEASON_ITEMS.map((item) => item.id);
    for (const d of ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"]) {
      assert.ok(ids.some((id) => id.startsWith(`${d}-`)), `${d} is on the checklist`);
    }
    const text = renderPreseasonText(2026);
    assert.match(text, /Free File Fillable Forms support for Form 8949 boxes G to L/);
    assert.match(text, /\[UNVERIFIED\]/);
    assert.match(text, /wash-sale/i);
    assert.match(text, /Notice 2026-20/);
    assert.match(text, /Final 2026 forms/);
    // The Exception 2 gate: box totals stay blocked and the checklist says why.
    assert.ok(ids.includes("G1-box-totals"));
    assert.match(text, /Box totals from a broker summary cannot be filed/);
    for (const item of PRESEASON_ITEMS) assert.ok(item.what && item.where && item.status, item.id);
  });

  it("test_blocked_rows_and_checks_are_in_every_output", () => {
    const packet = packetOf();
    assert.equal(packet.ready, false);
    assert.equal(packet.blockedCount, 1);
    const byName = new Map(packet.files.map((f) => [f.name, f.text]));
    for (const name of [PACKET_FILES.guide, PACKET_FILES.csv, PACKET_FILES.worksheets, PACKET_FILES.preseason]) {
      assert.ok(byName.has(name), name);
    }
    const guide = byName.get(PACKET_FILES.guide);
    assert.match(guide, /^FREE FILE[^\n]*\nMade on [^\n]*\n\nSTOP: 1 row cannot be filed yet/);
    assert.match(guide, /5 BETA sold 07\/01\/2026 in Sample Exchange: /);
    assert.match(guide, /basis/i);
    assert.ok(guide.includes(TIME_ZONE_REASON), "the time-zone note is in the guide");
    // Worksheets: blocked section, the note, and a banner above the totals.
    const worksheets = byName.get(PACKET_FILES.worksheets);
    assert.match(worksheets, /NOT READY TO FILE: 1 row/);
    assert.match(worksheets, /5 BETA sold 07\/01\/2026 in Sample Exchange: /);
    assert.ok(worksheets.includes(TIME_ZONE_REASON));
    // CSV: the note rides on its row; the blocked row is a line.
    const csv = byName.get(PACKET_FILES.csv);
    assert.ok(csv.includes(TIME_ZONE_REASON));
    assert.match(csv, /BLOCKED/);
    // The note does not block: Z1 is a ready row.
    assert.match(csv.split("\r\n").find((l) => l.includes("COINY")), /READY/);

    // A clean ledger says so, and the blocked banner is gone.
    const clean = packetOf(book({ withBlocked: false }));
    assert.equal(clean.ready, true);
    assert.ok(!clean.files.find((f) => f.name === PACKET_FILES.guide).text.includes("STOP:"));
  });

  it("test_blocked_digital_asset_question_is_listed", () => {
    // A year whose digital-asset question cannot be answered blocks, and the packet shows it.
    const b = ledger({
      accounts: [acct("EXC", "taxable", "taxpayer", { name: "Sample Exchange" })],
      dispositions: [sale("Q1", "EXC", "COINQ", 1, "2026-02-02", 100, { reportedForm: "none", box: "unknown" })],
    });
    const packet = buildFilingPacket({ ledger: b, year: 2026 });
    assert.equal(packet.ready, false);
    assert.ok(packet.blockedCount >= 1);
    assert.match(packet.files[0].text, /STOP:/);
  });

  it("test_worksheets_audit_trail", () => {
    const b = book();
    const build = buildForm8949(b, 2026, { exception1: true, allowBlocked: true });
    const ws = buildWorksheets({ build, ledger: b, workPapers: [{ line: "1040 line 7", value: 300, explanation: "capital gains" }] });
    assert.equal(ws.ready, false);
    const coin = ws.rows.find((r) => r.description.includes("COINX"));
    assert.equal(coin.trail.dispositionId, "C1");
    assert.equal(coin.trail.lotId, "L-COIN");
    assert.deepEqual(coin.trail.sale, { source: "history-test", sourceRowId: "sell-9" });
    assert.deepEqual(coin.trail.lot, { source: "history-test", sourceRowId: "buy-7" });
    // Each Schedule D line names the rows it is made of, and they add up to its figure.
    const line1a = ws.scheduleDLines.find((l) => l.line === "1a");
    assert.deepEqual(line1a.rowIds, ["H2"]);
    assert.equal(line1a.gainLoss, 300); // 1000 - 700
    for (const line of ws.scheduleDLines.filter((l) => !["1a", "8a"].includes(l.line))) {
      const sum = line.rowIds.reduce((n, id) => n + ws.rows.find((r) => r.rowId === id).gainLoss, 0);
      assert.equal(Math.round(sum * 100) / 100, line.gainLoss, `line ${line.line} is its rows added up`);
    }
    assert.equal(ws.blocked[0].rowId, "N1#1");
    const text = renderWorksheetsText(ws);
    assert.match(text, /comes from: the lot is 2 COINX bought 2024-03-01/);
    assert.match(text, /Row \d+: sale C1 \(history-test, row sell-9\); lot L-COIN \(history-test, row buy-7\)/);
    assert.match(text, /1040 line 7: \$300\.00 - capital gains/);
  });

  it("test_exception_2_statement_is_made_and_box_totals_stay_blocked", () => {
    const packet = packetOf();
    const statement = packet.files.find((f) => f.name === PACKET_FILES.statement);
    assert.ok(statement, "the statement is offered when there are rows");
    assert.match(statement.text, /^part,box,broker,line_type,description/);
    assert.match(statement.text, /Sample Exchange/);
    const guide = packet.files.find((f) => f.name === PACKET_FILES.guide).text;
    assert.match(guide, /OPTION: EXCEPTION 2/);
    assert.match(guide, /statement and Form 8453 must be mailed/);

    // A box total (code M row from a broker's summary page, no transactions) stays blocked.
    const b = ledger({
      accounts: [acct("BRK", "taxable", "taxpayer", { custodian: "Acme Brokerage" })],
      dispositions: [sale("T1", "BRK", "", 0, "2026-12-31", 5000, {
        assetClass: "stock", reportedForm: "1099-B", box: "A", reportedBasis: 4000, basisReported: true,
        acquiredAt: "VARIOUS", adjustments: [{ code: "M", amount: 0 }],
        needsReview: ["A box total can only be filed with an attached statement of the detail (Form 8949, Exception 2), and a box total carries no transactions to attach."],
      })],
    });
    const p = buildFilingPacket({ ledger: b, year: 2026 });
    assert.equal(p.ready, false);
    assert.match(p.files[0].text, /box total/);
  });
});
