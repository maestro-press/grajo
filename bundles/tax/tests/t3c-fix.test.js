#!/usr/bin/env node

/**
 * Crow Tax — T3c review fixes: a typed cost survives a classified row's re-import (H1), a
 * confirm is one all-or-nothing write and a retried "separate sale" cannot double-add (M1),
 * an ambiguous account name is refused (M3), a trade is added whole and says so (L1), typed
 * costs only go to lots that need one (L2), a preview is cancelled only by its own household
 * (L3), the headline counts only what is new (L4), a preview made stale by another save is
 * refused (L5), and a household holds a few previews at a time (L7).
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-fix.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-fix-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { previewImport, confirmImport, cancelImport, stagedReview } from "../server/import-flow.js";
import { setLotBasis, upsertKeepingBasis, upsertRecord } from "../server/ledger-db.js";
import { scratchHousehold, countsOf, HISTORY_CSV, HISTORY_ONE_BUY, ENGINE_CSV, B_ROW, B_ENTRY } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const history = (hh, text = HISTORY_CSV, extra = {}) => ({ householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-history", text, ...extra });
const form = (hh, entry, extra = {}) => ({ householdId: hh.householdId, accountId: hh.accountId, source: "1099-b", entry, ...extra });
const confirm = (hh, preview, choices) => confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId, choices });

describe("H1: a typed cost survives a re-import of a classified row", () => {
  it("test_classified_receive_cost_survives_reimport", async () => {
    const hh = await scratchHousehold(ROOT, "h1", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    const receive = first.review.needsClassification.find((r) => r.direction === "in");
    assert.equal((await confirm(hh, first, { classify: { [receive.key]: { choice: "unknown_basis" } } })).ok, true);
    const lot = (await hh.read()).lots.find((l) => l.asset === "SOL");
    assert.equal(lot.needsBasis, true);
    assert.equal((await setLotBasis(hh.db, hh.keyring, { householdId: hh.householdId, lotId: lot.id, cost: 180 })).ok, true);

    // The same file again: the row already answered is not asked again, and the cost stays.
    const again = await previewImport(hh.db, hh.keyring, history(hh));
    assert.ok(!again.review.needsClassification.some((r) => r.direction === "in"), "an answered row is not asked again");
    assert.equal((await confirm(hh, again, {})).ok, true);
    const after = (await hh.read()).lots.find((l) => l.id === lot.id);
    assert.equal(after.cost, 180);
    assert.ok(!after.needsBasis);
  });

  it("writing the classified row again (a reclassify) keeps the typed cost", async () => {
    const hh = await scratchHousehold(ROOT, "h1-direct", opened);
    const record = { source: "coinbase-history", sourceRowId: "h-4:class", accountId: hh.accountId, assetClass: "digital_asset", asset: "SOL", units: 2, acquiredAt: "2026-03-16", fees: 0, needsBasis: true, covered: false, acquisitionType: "transfer_in" };
    const made = await upsertKeepingBasis(hh.db, hh.keyring, "lots", { householdId: hh.householdId, ...record });
    await setLotBasis(hh.db, hh.keyring, { householdId: hh.householdId, lotId: made.id, cost: 180 });
    await upsertKeepingBasis(hh.db, hh.keyring, "lots", { householdId: hh.householdId, ...record, acquisitionType: "gift" });
    const lots = (await hh.read()).lots;
    assert.equal(lots.length, 1);
    assert.equal(lots[0].cost, 180);
    assert.ok(!lots[0].needsBasis);
  });
});

describe("M1: a confirm is one all-or-nothing write", () => {
  it("test_confirm_failure_leaves_nothing_written", async () => {
    const hh = await scratchHousehold(ROOT, "m1", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const send = preview.review.needsClassification.find((r) => r.direction === "out");
    const before = await countsOf(hh);
    const choices = { classify: { [send.key]: { choice: "self_transfer", otherAccountId: hh.walletId } }, basis: { [preview.review.needsBasis[0].key]: 4100 } };
    for (const phase of ["stored", "held", "classified", "basis"]) {
      const failed = await confirmImport(hh.db, hh.keyring, {
        importId: preview.importId, householdId: hh.householdId, choices,
        onPhase: (name) => { if (name === phase) throw new Error(`injected ${phase}`); },
      });
      assert.equal(failed.ok, false, phase);
      assert.match(failed.message, /nothing was saved/i);
      assert.doesNotMatch(failed.message, /injected/, "the injected error text is not shown");
      assert.deepEqual(await countsOf(hh), before, `a failure after the ${phase} step left something written`);
    }
    // The preview is still waiting, and a retry saves it.
    const done = await confirm(hh, preview, choices);
    assert.equal(done.ok, true, done.message);
    assert.equal((await hh.read()).transfers.length, 1);
  });

  it("test_retried_add_separate_does_not_double_add", async () => {
    const hh = await scratchHousehold(ROOT, "m1-separate", opened);
    const first = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    await confirm(hh, first, {});
    const again = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    const choices = { addSeparate: [again.review.alreadyStored[0].key] };
    const failed = await confirmImport(hh.db, hh.keyring, {
      importId: again.importId, householdId: hh.householdId, choices,
      onPhase: (name) => { if (name === "held") throw new Error("injected"); },
    });
    assert.equal(failed.ok, false);
    assert.equal((await hh.read()).dispositions.length, 1);
    assert.equal((await confirm(hh, again, choices)).ok, true);
    assert.equal((await hh.read()).dispositions.length, 2, "one sale added, not two");
  });

  it("the separate row's id comes from the preview, so a repeat of the same save adds nothing", async () => {
    const hh = await scratchHousehold(ROOT, "m1-id", opened);
    const first = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    await confirm(hh, first, {});
    const again = await previewImport(hh.db, hh.keyring, form(hh, B_ENTRY(B_ROW)));
    await confirm(hh, again, { addSeparate: [again.review.alreadyStored[0].key] });
    const ids = (await hh.read()).dispositions.map((d) => d.sourceRowId);
    assert.ok(ids.some((id) => id.includes(`#separate-${again.importId.slice(0, 8)}`)), ids.join());
  });
});

describe("M3: an account named twice is refused, in words", () => {
  it("test_ambiguous_account_name_refused", async () => {
    const hh = await scratchHousehold(ROOT, "m3", opened);
    const mk = (owner, row) => upsertRecord(hh.db, hh.keyring, "accounts", { householdId: hh.householdId, source: "manual-entry", sourceRowId: row, name: "Shared exchange", accountType: "taxable", owner });
    const mine = await mk("taxpayer", "s1");
    await mk("spouse", "s2");
    const refused = await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: "shared exchange" });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /more than one account is called/i);
    assert.match(refused.message, /whose|owner|number/i);
    // Saying whose it is settles it; so does the account's own number.
    assert.equal((await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: "Shared exchange", owner: "spouse" })).ok, true);
    assert.equal((await previewImport(hh.db, hh.keyring, { ...history(hh), accountId: mine.id })).ok, true);

    // The other side of a move is refused the same way.
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const send = preview.review.needsClassification.find((r) => r.direction === "out");
    const before = await countsOf(hh);
    const move = await confirm(hh, preview, { classify: { [send.key]: { choice: "self_transfer", otherAccountId: "Shared exchange" } } });
    assert.equal(move.ok, false);
    assert.match(move.message, /more than one account is called/i);
    assert.deepEqual(await countsOf(hh), before);
  });
});

describe("L1: adding one part of a trade adds the whole trade, and says so", () => {
  it("a held trade of two parts shows both and names the rule", async () => {
    const hh = await scratchHousehold(ROOT, "l1", opened);
    const engine = [
      "timestamp_utc,product,base_currency,quote_currency,side,trade_type,base_size,price,fee,gross_quote,net_quote,trade_id,order_id,client_order_id,mode",
      "2026-04-01T09:00:00Z,XRP-USDC,XRP,USDC,BUY,FILL,50,2.50,0.25,125.00000000,-125.25000000,t-003,ord-003,cl-003,live",
    ].join("\n") + "\n";
    const first = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-fills", text: engine });
    await confirm(hh, first, {});
    const csv = [
      "ID,Timestamp,Transaction Type,Asset,Quantity Transacted,Price Currency,Price at Transaction,Subtotal,Total (inclusive of fees and/or spread),Fees and/or Spread,Notes",
      'z-1,2026-04-01 09:00:00 UTC,Advanced Trade Buy,XRP,50,USD,,"$125.00","$125.25",$0.25,"Bought 50 XRP for 125 USDC on XRP-USDC at 2.5 USDC/XRP"',
    ].join("\n") + "\n";
    const second = await previewImport(hh.db, hh.keyring, history(hh, csv));
    assert.equal(second.ok, true, second.message);
    assert.ok(second.review.duplicates.length >= 2, `both parts of the trade are shown: ${second.review.duplicates.length}`);
    assert.ok(second.review.duplicates.every((d) => /whole trade/i.test(d.text)), "each part says adding it adds the whole trade");
  });
});

describe("L2: a typed cost only goes to a purchase that needs one", () => {
  it("test_typed_cost_for_a_lot_that_has_one_is_refused", async () => {
    const hh = await scratchHousehold(ROOT, "l2", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const costed = preview.review.willWrite.find((w) => w.kind === "lots" && /BTC/.test(w.text));
    const before = await countsOf(hh);
    const refused = await confirm(hh, preview, { basis: { [costed.key]: 1 } });
    assert.equal(refused.ok, false);
    assert.match(refused.message, /does not need a cost/i);
    assert.deepEqual(await countsOf(hh), before);
  });
});

describe("L3: a preview is cancelled only by its own household", () => {
  it("test_cancel_with_another_households_preview_refused", async () => {
    const hh = await scratchHousehold(ROOT, "l3", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const refused = await cancelImport(preview.importId, hh.otherHousehold);
    assert.equal(refused.ok, false);
    assert.match(refused.message, /different household/i);
    assert.ok(stagedReview(preview.importId, hh.householdId), "the preview is still waiting");
    assert.equal((await cancelImport(preview.importId, hh.householdId)).ok, true);
    assert.equal(stagedReview(preview.importId, hh.householdId), null);
  });
});

describe("L4: the headline counts only what is new", () => {
  it("a repeat of saved rows says there is nothing new", async () => {
    const hh = await scratchHousehold(ROOT, "l4", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    await confirm(hh, first, {});
    const again = await previewImport(hh.db, hh.keyring, history(hh));
    assert.match(again.review.headline, /nothing new to save/i);
    assert.equal(again.review.counts.purchases, 0);
  });
});

describe("L5: a preview made stale by another save is refused", () => {
  it("test_stale_preview_refused", async () => {
    const hh = await scratchHousehold(ROOT, "l5", opened);
    const stale = await previewImport(hh.db, hh.keyring, history(hh));
    const other = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-fills", text: ENGINE_CSV });
    assert.equal((await confirm(hh, other, {})).ok, true);
    const before = await countsOf(hh);
    const refused = await confirm(hh, stale, {});
    assert.equal(refused.ok, false);
    assert.match(refused.message, /changed since this preview/i);
    assert.match(refused.message, /nothing was saved/i);
    assert.deepEqual(await countsOf(hh), before);
    // Looking at the file again works.
    const fresh = await previewImport(hh.db, hh.keyring, history(hh));
    assert.equal((await confirm(hh, fresh, {})).ok, true);
  });
});

describe("L7: a household holds a few previews at a time", () => {
  it("test_per_household_preview_cap", async () => {
    const hh = await scratchHousehold(ROOT, "l7", opened);
    const bystander = await previewImport(hh.db, hh.keyring, { householdId: hh.otherHousehold, accountId: hh.strangerAccountId, source: "coinbase-history", text: HISTORY_CSV });
    assert.equal(bystander.ok, true, bystander.message);
    const made = [];
    for (let i = 0; i < 7; i++) made.push(await previewImport(hh.db, hh.keyring, history(hh)));
    assert.equal(stagedReview(made[0].importId, hh.householdId), null, "the oldest preview of a busy household is dropped");
    assert.ok(stagedReview(made[6].importId, hh.householdId));
    assert.ok(stagedReview(bystander.importId, hh.otherHousehold), "another household's preview is not pushed out");
  });
});
