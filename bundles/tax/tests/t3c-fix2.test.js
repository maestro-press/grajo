#!/usr/bin/env node

/**
 * Crow Tax — T3c re-review fixes: a confirm is planned first (every read, seal and check) and
 * then written ONCE through the ledger's write transaction, so a failure leaves nothing written
 * and an unrelated write that arrives meanwhile is neither joined nor lost (N1); a file
 * imported into a second account lists every row it skips or would move (N2); and a stale
 * preview is dropped after it is refused (L5).
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-fix2.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-fix2-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { previewImport, confirmImport, stagedReview } from "../server/import-flow.js";
import * as ledgerDb from "../server/ledger-db.js";
import { scratchHousehold, countsOf, HISTORY_CSV, ENGINE_CSV, visibleText, RAW_LEAKS } from "./helpers/t3c.js";

const { upsertRecord } = ledgerDb;
const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const history = (hh, extra = {}) => ({ householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-history", text: HISTORY_CSV, ...extra });
const confirm = (hh, preview, choices, extra = {}) => confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId, choices, ...extra });

describe("N1: one planned write", () => {
  it("withWriteTransaction (a transaction held across awaits) is gone", () => {
    assert.equal(ledgerDb.withWriteTransaction, undefined);
  });

  it("test_write_fault_leaves_nothing_and_a_concurrent_write_survives", async () => {
    const hh = await scratchHousehold(ROOT, "n1", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const send = preview.review.needsClassification.find((r) => r.direction === "out");
    const choices = { classify: { [send.key]: { choice: "self_transfer", otherAccountId: hh.walletId } } };
    const before = await countsOf(hh);
    const foreignBefore = (await hh.read(hh.otherHousehold)).accounts.length;

    // The confirm fails in the middle of its write, while another household's write arrives.
    const foreign = (async () => {
      await new Promise((r) => setTimeout(r, 0));
      return upsertRecord(hh.db, hh.keyring, "accounts", { householdId: hh.otherHousehold, source: "manual-entry", sourceRowId: "late", name: "Late arrival", accountType: "taxable", owner: "taxpayer" });
    })();
    const failed = await confirm(hh, preview, choices, { onStatement: (n) => { if (n === 2) throw new Error("injected write fault"); } });
    await foreign;
    assert.equal(failed.ok, false);
    assert.match(failed.message, /nothing was saved/i);
    assert.deepEqual(await countsOf(hh), before, "the failed confirm left nothing written");
    assert.equal((await hh.read(hh.otherHousehold)).accounts.length, foreignBefore + 1, "the other household's write survived");

    // A retry saves once, and only once.
    assert.equal((await confirm(hh, preview, choices)).ok, true);
    const after = await countsOf(hh);
    assert.equal(after.transfers, 1);
    assert.equal(after.lots, 2);
    assert.equal((await confirm(hh, preview, choices)).ok, false, "a saved preview cannot be saved twice");
    assert.deepEqual(await countsOf(hh), after);
  });

  it("the four planning faults still leave nothing written", async () => {
    const hh = await scratchHousehold(ROOT, "n1-phases", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const before = await countsOf(hh);
    for (const phase of ["stored", "held", "classified", "basis"]) {
      const failed = await confirm(hh, preview, {}, { onPhase: (name) => { if (name === phase) throw new Error("injected"); } });
      assert.equal(failed.ok, false, phase);
      assert.deepEqual(await countsOf(hh), before, phase);
    }
    assert.equal((await confirm(hh, preview, {})).ok, true);
  });

  it("a write that arrives between the plan and the write is not lost and makes the preview stale", async () => {
    const hh = await scratchHousehold(ROOT, "n1-stale", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    // Another save lands in this household after the plan was made, before the write.
    const result = await confirm(hh, preview, {}, {
      onPhase: async (name) => {
        if (name === "basis") {
          await upsertRecord(hh.db, hh.keyring, "accounts", { householdId: hh.householdId, source: "manual-entry", sourceRowId: "mid", name: "Mid-flight", accountType: "taxable", owner: "taxpayer" });
        }
      },
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /changed since this preview/i);
    assert.equal((await hh.read()).lots.length, 0, "nothing was written over the newer state");
    assert.ok((await hh.read()).accounts.some((a) => a.name === "Mid-flight"), "and the newer write is still there");
  });
});

describe("L5: a stale preview is dropped after it is refused", () => {
  it("test_stale_preview_is_dropped", async () => {
    const hh = await scratchHousehold(ROOT, "l5-drop", opened);
    const stale = await previewImport(hh.db, hh.keyring, history(hh));
    const other = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-fills", text: ENGINE_CSV });
    await confirm(hh, other, {});
    assert.equal((await confirm(hh, stale, {})).ok, false);
    assert.equal(stagedReview(stale.importId, hh.householdId), null, "the refused preview is gone, not left with a Save button that always refuses");
  });
});

describe("N2: the same file into a second account lists every row it skips or moves", () => {
  it("test_second_account_lists_moved_and_skipped_rows", async () => {
    const hh = await scratchHousehold(ROOT, "n2", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    const receive = first.review.needsClassification.find((r) => r.direction === "in");
    await confirm(hh, first, { classify: { [receive.key]: { choice: "unknown_basis" } } });
    const lotsBefore = (await hh.read()).lots.map((l) => [l.id, l.accountId]);

    // Same file, same account: the answered Receive is listed, not silently dropped.
    const same = await previewImport(hh.db, hh.keyring, history(hh));
    assert.equal(same.review.alreadyAnswered.length, 1);
    assert.match(same.review.alreadyAnswered[0].text, /2 SOL/);

    // Same file, the spouse's account: nothing moves unless the person says so.
    const second = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    assert.equal(second.ok, true, second.message);
    assert.equal(second.review.moved.length, 3, "every saved row the file would move is listed (two purchases and the answer to the Receive)");
    assert.ok(second.review.moved.every((m) => /Main exchange/.test(m.reason) && /Spouse exchange/.test(m.reason)));
    assert.ok(second.review.moved.every((m) => m.options.some((o) => /leave it where it is/i.test(o.label)) && m.options.some((o) => /move it here/i.test(o.label))));
    assert.equal(second.review.willWrite.length, 0, "and none of them is in what will be saved");
    assert.ok(!second.review.needsClassification.some((r) => r.direction === "in"), "the Receive is not asked a second time: its answer is listed to move or leave");

    // Saved without a choice: nothing moved.
    assert.equal((await confirm(hh, second, {})).ok, true);
    assert.deepEqual((await hh.read()).lots.map((l) => [l.id, l.accountId]), lotsBefore, "no lot changed account");

    // Saved with "move it here": exactly the ones chosen move.
    const third = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    const buy = third.review.moved.find((m) => /BTC/.test(m.text));
    assert.equal((await confirm(hh, third, { moves: [buy.key] })).ok, true);
    const lots = (await hh.read()).lots;
    assert.equal(lots.find((l) => l.asset === "BTC").accountId, hh.spouseAccountId);
    assert.equal(lots.find((l) => l.asset === "ETH").accountId, hh.accountId);
  });

  it("the moved and answered lists are plain words", async () => {
    const hh = await scratchHousehold(ROOT, "n2-plain", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    await confirm(hh, first, {});
    const second = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    const { renderInvestments } = await import("../panel/investments.js");
    const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const html = renderInvestments({ escapeHtml: esc, householdId: hh.householdId, status: { accounts: [], needsBasis: [], headline: "" }, importId: second.importId, review: second.review });
    const words = visibleText(html);
    assert.match(words, /Leave it where it is/);
    assert.deepEqual(RAW_LEAKS.filter((re) => re.test(words)).map(String), []);
    assert.match(html, /name="household_id" value="/, "the page carries the household on its forms");
  });
});

describe("N1: the same plan-then-write on the libsql client", () => {
  it("test_libsql_confirm_and_fault", async () => {
    const { createClient } = await import("@libsql/client");
    const { initTaxTables } = await import("../server/init-tables.js");
    const { getKeyring } = await import("../server/at-rest.js");
    const dir = join(ROOT, "libsql");
    mkdirSync(dir, { recursive: true });
    const db = createClient({ url: `file:${join(dir, "x.db")}` });
    opened.push(db);
    await initTaxTables(db);
    await ledgerDb.ensureLedgerSchema(db);
    const keyring = await getKeyring(db, { key: "test-key-aaaaaaaaaaaaaaaa" });
    const account = await upsertRecord(db, keyring, "accounts", { householdId: "hl", source: "manual-entry", sourceRowId: "a", name: "Main", accountType: "taxable", owner: "taxpayer" });
    const preview = await previewImport(db, keyring, { householdId: "hl", accountId: account.id, source: "coinbase-history", text: HISTORY_CSV });
    assert.equal(preview.ok, true, preview.message);
    const failed = await confirmImport(db, keyring, { importId: preview.importId, householdId: "hl", onStatement: (n) => { if (n === 2) throw new Error("injected"); } });
    assert.equal(failed.ok, false);
    assert.equal((await ledgerDb.readLedger(db, keyring, { householdId: "hl" })).lots.length, 0);
    const done = await confirmImport(db, keyring, { importId: preview.importId, householdId: "hl" });
    assert.equal(done.ok, true, done.message);
    assert.equal((await ledgerDb.readLedger(db, keyring, { householdId: "hl" })).lots.length, 2);
  });
});
