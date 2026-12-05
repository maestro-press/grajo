#!/usr/bin/env node

/**
 * Crow Tax — T3c: the upload-and-confirm import flow (preview, confirm, cancel), the held
 * duplicates, the Send/Receive classification, the basis a person fixed by hand (L4) and
 * the CORRECTED mark on a 1099 entry (N7).
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-import-flow.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-flow-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { previewImport, confirmImport, cancelImport, reviewLedger } from "../server/import-flow.js";
import { setLotBasis } from "../server/ledger-db.js";
import { scratchHousehold, countsOf, HISTORY_CSV, HISTORY_ONE_BUY, ENGINE_CSV, B_ROW, B_ENTRY } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const history = (hh, text = HISTORY_CSV, extra = {}) => ({
  householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-history", text, ...extra,
});

describe("T3c: preview writes nothing, confirm writes, cancel writes nothing", () => {
  it("test_preview_writes_nothing", async () => {
    const hh = await scratchHousehold(ROOT, "preview", opened);
    const before = await countsOf(hh);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    assert.equal(preview.ok, true, preview.message);
    assert.ok(preview.importId);
    assert.ok(preview.review.willWrite.length === 2, "the review lists what will be saved");
    assert.match(preview.review.headline, /nothing has been saved yet/i);
    assert.deepEqual(await countsOf(hh), before, "a preview changes nothing in the ledger");
  });

  it("test_confirm_writes_what_the_preview_showed", async () => {
    const hh = await scratchHousehold(ROOT, "confirm", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const done = await confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId });
    assert.equal(done.ok, true, done.message);
    const ledger = await hh.read();
    assert.equal(ledger.lots.length, 2, "both purchases are saved");
    assert.equal(ledger.lots.filter((lot) => lot.needsBasis === true).length, 1, "the purchase with no cost asks for one");
    assert.equal(ledger.transfers.length + ledger.dispositions.length, 0, "the Send and the Receive wait for the person");
    assert.match(done.message, /saved/i);
    // The same preview cannot be confirmed twice.
    const again = await confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId });
    assert.equal(again.ok, false);
  });

  it("test_cancel_writes_nothing", async () => {
    const hh = await scratchHousehold(ROOT, "cancel", opened);
    const before = await countsOf(hh);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    assert.equal((await cancelImport(preview.importId)).ok, true);
    const done = await confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId });
    assert.equal(done.ok, false);
    assert.match(done.message, /upload.*again|expired|cancel/i);
    assert.deepEqual(await countsOf(hh), before);
  });

  it("test_import_is_refused_for_an_account_outside_the_household", async () => {
    const hh = await scratchHousehold(ROOT, "stranger", opened);
    const refused = await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: hh.strangerAccountId });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /not one of this household's accounts/i);
    const missing = await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: "no-such-account" });
    assert.equal(missing.ok, false);
  });

  it("test_import_owner_must_match_the_account", async () => {
    const hh = await scratchHousehold(ROOT, "owner", opened);
    const refused = await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: hh.spouseAccountId, owner: "taxpayer" });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /spouse/i);
    const ok = await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: hh.spouseAccountId, owner: "spouse" });
    assert.equal(ok.ok, true, ok.message);
  });

  it("a file Crow cannot read is refused in plain words and nothing is staged", async () => {
    const hh = await scratchHousehold(ROOT, "badfile", opened);
    const refused = await previewImport(hh.db, hh.keyring, history(hh, "this,is,not\na,coinbase,file\n"));
    assert.equal(refused.ok, false);
    assert.match(refused.message, /nothing was imported/i);
  });
});

describe("T3c: held duplicates, with an 'add anyway' choice (T3a re-review N4)", () => {
  it("test_add_anyway", async () => {
    const hh = await scratchHousehold(ROOT, "anyway", opened);
    const first = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-fills", text: ENGINE_CSV });
    assert.equal(first.ok, true, first.message);
    assert.equal((await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId })).ok, true);
    assert.equal((await hh.read()).lots.length, 1);

    // The same purchase, seen again in a history file: held, not added a second time.
    const second = await previewImport(hh.db, hh.keyring, history(hh, HISTORY_ONE_BUY));
    assert.equal(second.ok, true, second.message);
    assert.ok(second.review.duplicates.length >= 1, "the likely repeat is shown");
    const held = second.review.duplicates[0];
    assert.match(held.text, /XRP/);
    assert.ok(held.options.some((o) => /add it anyway/i.test(o.label)));
    assert.ok(held.options.some((o) => /add as a separate sale/i.test(o.label)));
    assert.equal(second.review.willWrite.length, 0, "nothing new is planned");

    // Confirmed without a choice: still held, still one lot.
    const noChoice = await previewImport(hh.db, hh.keyring, history(hh, HISTORY_ONE_BUY));
    const left = await confirmImport(hh.db, hh.keyring, { importId: noChoice.importId, householdId: hh.householdId });
    assert.equal(left.ok, true, left.message);
    assert.equal((await hh.read()).lots.length, 1, "a held row is not written unless the person says so");

    // Confirmed with "add it anyway": both purchases are in the ledger.
    const key = held.key;
    const done = await confirmImport(hh.db, hh.keyring, {
      importId: second.importId, householdId: hh.householdId, choices: { addAnyway: [key] },
    });
    assert.equal(done.ok, true, done.message);
    assert.equal((await hh.read()).lots.length, 2, "the person's choice adds the held purchase");
  });
});

describe("T3c: classify a Send or a Receive", () => {
  it("test_classify_send", async () => {
    const hh = await scratchHousehold(ROOT, "classify", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const rows = preview.review.needsClassification;
    const send = rows.find((row) => row.direction === "out");
    const receive = rows.find((row) => row.direction === "in");
    assert.ok(send && receive, "the Send and the Receive are listed");
    assert.deepEqual(send.options.map((o) => o.value).filter((v) => v !== "skip").sort(), ["self_transfer", "spend"]);
    assert.deepEqual(receive.options.map((o) => o.value).filter((v) => v !== "skip").sort(), ["gift", "self_transfer", "unknown_basis"]);
    assert.match(send.text, /Sent 0\.1 ETH/);

    // A Send between the person's own accounts is a transfer, not a sale.
    const done = await confirmImport(hh.db, hh.keyring, {
      importId: preview.importId, householdId: hh.householdId,
      choices: { classify: {
        [send.key]: { choice: "self_transfer", otherAccountId: hh.walletId },
        [receive.key]: { choice: "unknown_basis" },
      } },
    });
    assert.equal(done.ok, true, done.message);
    const ledger = await hh.read();
    assert.equal(ledger.transfers.length, 1);
    assert.equal(ledger.transfers[0].fromAccountId, hh.accountId);
    assert.equal(ledger.transfers[0].toAccountId, hh.walletId);
    assert.equal(ledger.transfers[0].units, 0.1);
    assert.equal(ledger.transfers[0].asset, "ETH");
    const sol = ledger.lots.find((lot) => lot.asset === "SOL");
    assert.ok(sol, "a Receive with no known cost becomes a lot that asks for its basis");
    assert.equal(sol.needsBasis, true);
    assert.equal(ledger.dispositions.length, 0);
  });

  it("a Send called a spend is a sale at the dollar value on the row", async () => {
    const hh = await scratchHousehold(ROOT, "spend", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const send = preview.review.needsClassification.find((row) => row.direction === "out");
    const done = await confirmImport(hh.db, hh.keyring, {
      importId: preview.importId, householdId: hh.householdId,
      choices: { classify: { [send.key]: { choice: "spend" } } },
    });
    assert.equal(done.ok, true, done.message);
    const sale = (await hh.read()).dispositions[0];
    assert.equal(sale.type, "spend");
    assert.equal(sale.proceeds, 300);
    assert.equal(sale.asset, "ETH");
  });

  it("a self-transfer to an account outside the household is refused and nothing is written", async () => {
    const hh = await scratchHousehold(ROOT, "classify-bad", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const send = preview.review.needsClassification.find((row) => row.direction === "out");
    const before = await countsOf(hh);
    const done = await confirmImport(hh.db, hh.keyring, {
      importId: preview.importId, householdId: hh.householdId,
      choices: { classify: { [send.key]: { choice: "self_transfer", otherAccountId: hh.strangerAccountId } } },
    });
    assert.equal(done.ok, false);
    assert.match(done.message, /not one of this household's accounts/i);
    assert.deepEqual(await countsOf(hh), before, "a refused confirm writes nothing at all");
  });
});

describe("T3c L4: a basis fixed by hand survives a re-import", () => {
  it("test_reimport_keeps_user_basis", async () => {
    const hh = await scratchHousehold(ROOT, "l4", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const lot = (await hh.read()).lots.find((l) => l.needsBasis === true);
    assert.ok(lot);

    const fixed = await setLotBasis(hh.db, hh.keyring, { householdId: hh.householdId, lotId: lot.id, cost: 3500, note: "from my records" });
    assert.equal(fixed.ok, true, fixed.message);
    let after = (await hh.read()).lots.find((l) => l.id === lot.id);
    assert.equal(after.cost, 3500);
    assert.ok(!after.needsBasis, "a lot with a basis no longer asks for one");

    // The same file again: the preview says it keeps the typed basis, and so does the store.
    const again = await previewImport(hh.db, hh.keyring, history(hh));
    assert.equal(again.review.keptYourBasis.length, 1);
    assert.match(again.review.keptYourBasis[0].text, /3,500\.00/);
    await confirmImport(hh.db, hh.keyring, { importId: again.importId, householdId: hh.householdId });
    after = (await hh.read()).lots.find((l) => l.id === lot.id);
    assert.equal(after.cost, 3500, "the re-import did not overwrite the basis the person typed");
    assert.ok(!after.needsBasis);
    assert.equal((await hh.read()).lots.length, 2, "and it did not add a second lot");
  });

  it("a basis cannot be set on a lot of another household", async () => {
    const hh = await scratchHousehold(ROOT, "l4-other", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const lot = (await hh.read()).lots[0];
    const refused = await setLotBasis(hh.db, hh.keyring, { householdId: hh.otherHousehold, lotId: lot.id, cost: 1 });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /not one of this household's lots/i);
    const negative = await setLotBasis(hh.db, hh.keyring, { householdId: hh.householdId, lotId: lot.id, cost: -5 });
    assert.equal(negative.ok, false);
  });

  it("a basis typed on the review screen is saved with the import", async () => {
    const hh = await scratchHousehold(ROOT, "l4-inline", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    assert.equal(preview.review.needsBasis.length, 1);
    const done = await confirmImport(hh.db, hh.keyring, {
      importId: preview.importId, householdId: hh.householdId,
      choices: { basis: { [preview.review.needsBasis[0].key]: 4100 } },
    });
    assert.equal(done.ok, true, done.message);
    const eth = (await hh.read()).lots.find((l) => l.asset === "ETH");
    assert.equal(eth.cost, 4100);
    assert.ok(!eth.needsBasis);
  });
});

describe("T3c N7: the CORRECTED mark, the already-stored and replaced lists, `existing`", () => {
  const form = (hh, entry, extra = {}) => ({
    householdId: hh.householdId, accountId: hh.accountId, source: "1099-b", entry, ...extra,
  });

  it("test_corrected_1099", async () => {
    const hh = await scratchHousehold(ROOT, "corrected", opened);
    const first = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    assert.equal(first.ok, true, first.message);
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const fixedRow = { ...B_ROW, box1d: "2,600.00", box1e: "1,100.00" };

    // Without the mark the changed figures are held for the person, not written over the sale.
    const unmarked = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(fixedRow)));
    assert.equal(unmarked.review.duplicates.length, 1);
    assert.match(unmarked.review.duplicates[0].reason, /corrected/i);
    assert.equal(unmarked.review.willWrite.length, 0);

    // With the mark the sale is updated in place: one sale, the new figures.
    const marked = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(fixedRow), { corrected: true }));
    assert.equal(marked.review.duplicates.length, 0);
    assert.equal(marked.review.willWrite.length, 1);
    assert.match(marked.review.willWrite[0].text, /corrects an earlier entry/i);
    await confirmImport(hh.db, hh.keyring, { importId: marked.importId, householdId: hh.householdId });
    const sales = (await hh.read()).dispositions;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].proceeds, 2600);
    assert.equal(sales[0].reportedBasis, 1100);
    assert.equal(sales[0].corrected, undefined, "the mark is an instruction, never stored as data");
  });

  it("a held correction can be accepted on the review screen", async () => {
    const hh = await scratchHousehold(ROOT, "corrected-late", opened);
    const first = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const unmarked = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY({ ...B_ROW, box1d: "2,600.00", box1e: "1,100.00" })));
    const held = unmarked.review.duplicates[0];
    assert.ok(held.options.some((o) => /corrects an earlier entry/i.test(o.label)));
    await confirmImport(hh.db, hh.keyring, {
      importId: unmarked.importId, householdId: hh.householdId, choices: { corrections: [held.key] },
    });
    const sales = (await hh.read()).dispositions;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].proceeds, 2600);
  });

  it("an entry repeated exactly is listed as already stored, and can be added as a separate sale", async () => {
    const hh = await scratchHousehold(ROOT, "repeat", opened);
    const first = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const again = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    assert.equal(again.review.alreadyStored.length, 1);
    const stored = again.review.alreadyStored[0];
    assert.match(stored.text, /ACME/);
    assert.ok(stored.options.some((o) => /add as a separate sale/i.test(o.label)));
    await confirmImport(hh.db, hh.keyring, { importId: again.importId, householdId: hh.householdId });
    assert.equal((await hh.read()).dispositions.length, 1, "a plain repeat changes nothing");

    const separate = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    const done = await confirmImport(hh.db, hh.keyring, {
      importId: separate.importId, householdId: hh.householdId, choices: { addSeparate: [separate.review.alreadyStored[0].key] },
    });
    assert.equal(done.ok, true, done.message);
    assert.equal((await hh.read()).dispositions.length, 2, "two real identical sales are two sales");
  });

  it("a broker form that replaces a CSV sale says so", async () => {
    const hh = await scratchHousehold(ROOT, "replaced", opened);
    const csv = [
      "ID,Timestamp,Transaction Type,Asset,Quantity Transacted,Price Currency,Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes",
      "s-1,2026-03-15 10:00:00 UTC,Sell,ACME,10,USD,,\"$1,500.00\",\"$1,500.00\",$0.00,Sold 10 ACME",
    ].join("\n") + "\n";
    const first = await previewImport(hh.db, hh.keyring, history(hh, csv));
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const form1099 = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    assert.equal(form1099.review.replaced.length, 1);
    assert.match(form1099.review.replaced[0].text, /ACME/);
    assert.match(form1099.review.replaced[0].reason, /broker's own form/i);
    await confirmImport(hh.db, hh.keyring, { importId: form1099.importId, householdId: hh.householdId });
    assert.equal((await hh.read()).dispositions.length, 1, "the sale is counted once");
  });

  it("a box total beside sales already entered carries the double-count warning", async () => {
    const hh = await scratchHousehold(ROOT, "summary", opened);
    const first = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const summary = await previewImport(hh.db, hh.keyring, {
      householdId: hh.householdId, accountId: hh.accountId, source: "1099-summary",
      entry: { form: "1099-B", taxYear: 2026, payer: "Example Brokerage LLC", boxes: [{ code: "A", proceeds: "1,500.00", basis: "1,200.00", transactions: 1 }] },
    });
    assert.equal(summary.ok, true, summary.message);
    const text = summary.review.notes.map((n) => n.text).join(" ");
    assert.match(text, /counted twice|entered one by one|both/i);
  });
});

describe("T3c: the status view", () => {
  it("lists accounts, needs-basis lots and held rows in plain words", async () => {
    const hh = await scratchHousehold(ROOT, "status", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    await confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId });
    const view = await reviewLedger(hh.db, hh.keyring, { householdId: hh.householdId });
    assert.ok(view.accounts.some((a) => /spouse/i.test(a.ownerText)), "an account says whose it is");
    assert.equal(view.needsBasis.length, 1);
    assert.match(view.needsBasis[0].text, /ETH/);
    assert.ok(view.headline.length > 0);
  });
});
