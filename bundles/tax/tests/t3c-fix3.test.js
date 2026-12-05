#!/usr/bin/env node

/**
 * Crow Tax — T3c re-review round 3: the plan database leaves nothing behind (no WAL keeper, no
 * tripwire, no file), an answer given under one account is listed, not duplicated, when the same
 * file is imported into another, the message after moving rows counts the moves, and two
 * confirms of one preview say which one saved it.
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-fix3.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-fix3-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { previewImport, confirmImport, choicesFromForm, describeReview } from "../server/import-flow.js";
import { scratchHousehold, HISTORY_CSV } from "./helpers/t3c.js";
import * as core from "../../../servers/db.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const history = (hh, extra = {}) => ({ householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-history", text: HISTORY_CSV, ...extra });
const confirm = (hh, preview, choices, extra = {}) => confirmImport(hh.db, hh.keyring, { importId: preview.importId, householdId: hh.householdId, choices, ...extra });
const planLeftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("crow-tax-plan-"));

describe("the plan database leaves nothing behind", () => {
  it("test_five_confirms_leave_no_keeper_tripwire_or_file", async () => {
    const hh = await scratchHousehold(ROOT, "memory", opened);
    const keepers = core._dbKeepers.size;
    const tripwires = core._walTripwires.size;
    const files = planLeftovers().length;
    for (let i = 0; i < 5; i++) {
      const csv = HISTORY_CSV.replace(/h-/g, `r${i}-`);
      const preview = await previewImport(hh.db, hh.keyring, history(hh, { text: csv }));
      assert.equal((await confirm(hh, preview, {})).ok, true);
    }
    assert.equal(core._dbKeepers.size, keepers, "no WAL keeper was left by a confirm");
    assert.equal(core._walTripwires.size, tripwires, "no tripwire was left by a confirm");
    assert.equal(planLeftovers().length, files, "no scratch file was written");
  });
});

describe("an answer stored under one account, seen from another", () => {
  it("test_cross_account_answer_is_listed_not_duplicated", async () => {
    const hh = await scratchHousehold(ROOT, "cross", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    const receive = first.review.needsClassification.find((r) => r.direction === "in");
    await confirm(hh, first, { classify: { [receive.key]: { choice: "unknown_basis" } } });

    const second = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    const answer = second.review.moved.find((m) => /2 SOL/.test(m.text));
    assert.ok(answer, "the answer given under the first account is listed under 'already saved under another account'");
    assert.match(answer.reason, /Main exchange/);
    assert.match(answer.reason, /Spouse exchange/);
    assert.ok(answer.options.some((o) => /leave it where it is/i.test(o.label)) && answer.options.some((o) => /move it here/i.test(o.label)));
    assert.ok(!second.review.needsClassification.some((r) => r.direction === "in"), "and the Receive is not asked a second time");
    assert.match(describeReview(second.review), /2 SOL/);

    // Left alone: still one lot for the one receipt, still the first account's.
    assert.equal((await confirm(hh, second, {})).ok, true);
    let sol = (await hh.read()).lots.filter((l) => l.asset === "SOL");
    assert.equal(sol.length, 1);
    assert.equal(sol[0].accountId, hh.accountId);

    // Moved: the same lot, now the spouse's account, and a cost typed for it stays.
    const third = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    const choices = choicesFromForm(Object.fromEntries(third.review.moved.map((m) => [`held:${m.key}`, "move"])));
    const done = await confirm(hh, third, choices);
    assert.equal(done.ok, true, done.message);
    sol = (await hh.read()).lots.filter((l) => l.asset === "SOL");
    assert.equal(sol.length, 1, "one receipt is still one lot");
    assert.equal(sol[0].accountId, hh.spouseAccountId);
    // Asked again from the spouse's account afterwards: now it is that account's own answer.
    const again = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    assert.equal(again.review.alreadyAnswered.length, 1);
  });

  it("a send answered as a move between accounts follows the move", async () => {
    const hh = await scratchHousehold(ROOT, "cross-send", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    const send = first.review.needsClassification.find((r) => r.direction === "out");
    await confirm(hh, first, { classify: { [send.key]: { choice: "self_transfer", otherAccountId: hh.walletId } } });
    const second = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    const answer = second.review.moved.find((m) => /Sent 0\.1 ETH/.test(m.text));
    assert.ok(answer);
    await confirm(hh, second, choicesFromForm({ [`held:${answer.key}`]: "move" }));
    const transfers = (await hh.read()).transfers;
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0].fromAccountId, hh.spouseAccountId);
    assert.equal(transfers[0].toAccountId, hh.walletId);
  });
});

describe("the message after a save counts what moved", () => {
  it("test_message_counts_moves", async () => {
    const hh = await scratchHousehold(ROOT, "moves", opened);
    const first = await previewImport(hh.db, hh.keyring, history(hh));
    await confirm(hh, first, {});
    const second = await previewImport(hh.db, hh.keyring, history(hh, { accountId: hh.spouseAccountId }));
    const done = await confirm(hh, second, choicesFromForm(Object.fromEntries(second.review.moved.map((m) => [`held:${m.key}`, "move"]))));
    assert.equal(done.ok, true);
    assert.match(done.message, /2 rows moved/);
    assert.doesNotMatch(done.message, /nothing new was added/);
  });
});

describe("two confirms of one preview", () => {
  it("test_double_confirm_says_already_saved", async () => {
    const hh = await scratchHousehold(ROOT, "race", opened);
    const preview = await previewImport(hh.db, hh.keyring, history(hh));
    const [a, b] = await Promise.all([confirm(hh, preview, {}), confirm(hh, preview, {})]);
    const results = [a, b];
    assert.equal(results.filter((r) => r.ok).length, 1, "exactly one saved it");
    const loser = results.find((r) => !r.ok);
    assert.match(loser.message, /already (been )?saved/i);
    assert.doesNotMatch(loser.message, /nothing was saved/i, "the loser does not claim nothing was saved");
    assert.equal((await hh.read()).lots.length, 2);
  });
});
