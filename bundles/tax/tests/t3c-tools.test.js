#!/usr/bin/env node

/**
 * Crow Tax — T3c: the four ledger tools (crow_tax_import, crow_tax_ledger_review,
 * crow_tax_set_basis, crow_tax_add_account): their owner and household checks, the
 * preview-then-confirm order, and the plain words they answer in.
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-tools.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = "test-key-aaaaaaaaaaaaaaaa";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-tools-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { getKeyring, aadFor, sealJson, returnStatusMac } from "../server/at-rest.js";
import { readLedger } from "../server/ledger-db.js";
import { HISTORY_CSV, HISTORY_ONE_BUY, ENGINE_CSV, B_ROW, B_ENTRY, visibleText, RAW_LEAKS } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;
async function scratch(name) {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `tax-${++counted}.db`);
  const server = createTaxServer(path);
  await server.ledgerReady;
  const db = createDbClient(path);
  opened.push(db);
  const keyring = await getKeyring(db, { key: KEY });
  return { server, db, keyring };
}

async function call(server, name, params) {
  const tool = server._registeredTools[name];
  if (!tool) throw new Error(`Tool ${name} not found`);
  return tool.handler(params, {});
}
const textOf = (answer) => answer.content.map((c) => c.text).join("\n");

async function addAccount(env, params) {
  const made = await call(env.server, "crow_tax_add_account", params);
  assert.ok(!made.isError, textOf(made));
  const ledger = await readLedger(env.db, env.keyring, { householdId: params.household_id });
  const id = ledger.accounts.find((a) => a.name === params.name && a.owner === params.owner)?.id;
  assert.ok(id, textOf(made));
  return id;
}

async function seedReturn(env, id, householdId) {
  // The status seal carries the household, so a row written straight into the store needs it
  // too: a household read off an unsealed row is refused by every reader.
  await env.db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac, status_v, household_id) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
    args: [
      id,
      2026,
      "mfj",
      await sealJson(env.keyring, { taxYear: 2026, filingStatus: "mfj" }, aadFor("tax_returns", "data", id)),
      "draft",
      returnStatusMac(env.keyring, id, "draft", householdId, 0),
      householdId,
    ],
  });
}

describe("T3c: crow_tax_add_account", () => {
  it("adds an IRA and a spouse's account, and refuses a value the ledger does not keep", async () => {
    const env = await scratch("add-account");
    const ira = await call(env.server, "crow_tax_add_account", {
      household_id: "h1", name: "Retirement", account_type: "ira", owner: "taxpayer", custodian: "Example Brokerage",
    });
    assert.ok(!ira.isError, textOf(ira));
    const spouse = await call(env.server, "crow_tax_add_account", { household_id: "h1", name: "Her exchange", account_type: "taxable", owner: "spouse" });
    assert.ok(!spouse.isError, textOf(spouse));
    const ledger = await readLedger(env.db, env.keyring, { householdId: "h1" });
    assert.deepEqual(ledger.accounts.map((a) => [a.accountType, a.owner]).sort(), [["ira", "taxpayer"], ["taxable", "spouse"]]);

    const bad = await call(env.server, "crow_tax_add_account", { household_id: "h1", name: "X", account_type: "piggy_bank", owner: "taxpayer" });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /account type/i);
    const badOwner = await call(env.server, "crow_tax_add_account", { household_id: "h1", name: "X", account_type: "taxable", owner: "neighbor" });
    assert.equal(badOwner.isError, true);
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h1" })).accounts.length, 2, "a refused account is not stored");
  });

  it("takes its household from a return, and refuses a household that disagrees with it", async () => {
    const env = await scratch("add-account-return");
    await seedReturn(env, "tr-own", "h-own");
    const ok = await call(env.server, "crow_tax_add_account", { return_id: "tr-own", name: "Joint", account_type: "taxable", owner: "joint" });
    assert.ok(!ok.isError, textOf(ok));
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h-own" })).accounts.length, 1);
    const mismatch = await call(env.server, "crow_tax_add_account", { return_id: "tr-own", household_id: "h-else", name: "Joint", account_type: "taxable", owner: "joint" });
    assert.equal(mismatch.isError, true);
    assert.match(textOf(mismatch), /different household/i);
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h-else" })).accounts.length, 0);
    const gone = await call(env.server, "crow_tax_add_account", { return_id: "tr-none", name: "Joint", account_type: "taxable", owner: "joint" });
    assert.equal(gone.isError, true);
    assert.match(textOf(gone), /not found/i);
  });

  it("needs a household or a return: it will not pick one for the caller", async () => {
    const env = await scratch("add-account-none");
    const none = await call(env.server, "crow_tax_add_account", { name: "X", account_type: "taxable", owner: "taxpayer" });
    assert.equal(none.isError, true);
    assert.match(textOf(none), /which household|return/i);
  });
});

describe("L6: crow_tax_add_account says no internal id", () => {
  it("test_add_account_text_has_no_internal_id", async () => {
    const env = await scratch("add-account-plain");
    const made = await call(env.server, "crow_tax_add_account", { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    assert.deepEqual(RAW_LEAKS.filter((re) => re.test(visibleText(textOf(made)))).map(String), []);
    assert.doesNotMatch(textOf(made), /Account number/i);
  });
  it("a preview is cancelled only for its own household", async () => {
    const env = await scratch("cancel-household");
    await addAccount(env, { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    const preview = textOf(await call(env.server, "crow_tax_import", { household_id: "h1", account_id: "Main", source: "coinbase_history", csv_text: HISTORY_CSV }));
    const importId = /Preview number: (\S+)/.exec(preview)[1];
    const refused = await call(env.server, "crow_tax_import", { household_id: "h2", action: "cancel", import_id: importId });
    assert.equal(refused.isError, true);
    const done = await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId });
    assert.ok(!done.isError, textOf(done));
  });
});

describe("T3c: crow_tax_import", () => {
  it("previews first (nothing saved), then saves only on an explicit confirm", async () => {
    const env = await scratch("import");
    const accountId = await addAccount(env, { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    const preview = await call(env.server, "crow_tax_import", {
      household_id: "h1", account_id: accountId, source: "coinbase_history", csv_text: HISTORY_CSV,
    });
    assert.ok(!preview.isError, textOf(preview));
    const text = textOf(preview);
    assert.match(text, /nothing has been saved yet/i);
    const importId = /Preview number: (\S+)/.exec(text)?.[1];
    assert.ok(importId, text);
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.length, 0, "a preview saves nothing");
    assert.deepEqual(RAW_LEAKS.filter((re) => re.test(visibleText(text))).map(String), [], "the answer is plain words");

    const done = await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId });
    assert.ok(!done.isError, textOf(done));
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.length, 2);
    const again = await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId });
    assert.equal(again.isError, true, "a preview is confirmed once");
  });

  it("cancel saves nothing", async () => {
    const env = await scratch("import-cancel");
    const accountId = await addAccount(env, { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    const preview = await call(env.server, "crow_tax_import", { household_id: "h1", account_id: accountId, source: "coinbase_history", csv_text: HISTORY_CSV });
    const importId = /Preview number: (\S+)/.exec(textOf(preview))[1];
    const cancelled = await call(env.server, "crow_tax_import", { household_id: "h1", action: "cancel", import_id: importId });
    assert.ok(!cancelled.isError, textOf(cancelled));
    const done = await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId });
    assert.equal(done.isError, true);
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.length, 0);
  });

  it("test_import_refuses_other_household_account_and_wrong_owner", async () => {
    const env = await scratch("import-refuse");
    const mine = await addAccount(env, { household_id: "h1", name: "Mine", account_type: "taxable", owner: "taxpayer" });
    const spouses = await addAccount(env, { household_id: "h1", name: "Hers", account_type: "taxable", owner: "spouse" });
    const theirs = await addAccount(env, { household_id: "h2", name: "Theirs", account_type: "taxable", owner: "taxpayer" });
    const base = { source: "coinbase_history", csv_text: HISTORY_CSV };

    const other = await call(env.server, "crow_tax_import", { ...base, household_id: "h1", account_id: theirs });
    assert.equal(other.isError, true);
    assert.match(textOf(other), /not one of this household's accounts/i);

    const wrongOwner = await call(env.server, "crow_tax_import", { ...base, household_id: "h1", account_id: spouses, owner: "taxpayer" });
    assert.equal(wrongOwner.isError, true);
    assert.match(textOf(wrongOwner), /spouse/i);

    await seedReturn(env, "tr-h2", "h2");
    const viaReturn = await call(env.server, "crow_tax_import", { ...base, return_id: "tr-h2", account_id: mine });
    assert.equal(viaReturn.isError, true, "the return's household is h2, and this account is h1's");
    const mismatch = await call(env.server, "crow_tax_import", { ...base, return_id: "tr-h2", household_id: "h1", account_id: mine });
    assert.equal(mismatch.isError, true);
    assert.match(textOf(mismatch), /different household/i);
    const missing = await call(env.server, "crow_tax_import", { ...base, return_id: "tr-nope", account_id: mine });
    assert.equal(missing.isError, true);
    assert.match(textOf(missing), /not found/i);
    const noWhere = await call(env.server, "crow_tax_import", { ...base, account_id: mine });
    assert.equal(noWhere.isError, true);

    for (const hh of ["h1", "h2"]) {
      const ledger = await readLedger(env.db, env.keyring, { householdId: hh });
      assert.equal(ledger.lots.length + ledger.dispositions.length, 0, `${hh}: a refused import saves nothing`);
    }
  });

  it("a confirm from another household cannot use someone else's preview", async () => {
    const env = await scratch("import-confirm-household");
    const mine = await addAccount(env, { household_id: "h1", name: "Mine", account_type: "taxable", owner: "taxpayer" });
    const preview = await call(env.server, "crow_tax_import", { household_id: "h1", account_id: mine, source: "coinbase_history", csv_text: HISTORY_CSV });
    const importId = /Preview number: (\S+)/.exec(textOf(preview))[1];
    const stolen = await call(env.server, "crow_tax_import", { household_id: "h2", action: "confirm", import_id: importId });
    assert.equal(stolen.isError, true);
    assert.match(textOf(stolen), /different household/i);
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.length, 0);
  });

  it("test_tool_corrected_1099_and_add_anyway_choices", async () => {
    const env = await scratch("import-1099");
    const mine = await addAccount(env, { household_id: "h1", name: "Brokerage", account_type: "taxable", owner: "taxpayer" });
    const run = async (entry, extra = {}) => {
      const preview = await call(env.server, "crow_tax_import", { household_id: "h1", account_id: mine, source: "1099_b", entry, ...extra });
      assert.ok(!preview.isError, textOf(preview));
      return { text: textOf(preview), id: /Preview number: (\S+)/.exec(textOf(preview))[1] };
    };
    const first = await run(B_ENTRY(B_ROW));
    await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: first.id });
    const fixedRow = { ...B_ROW, box1d: "2,600.00", box1e: "1,100.00" };
    const held = await run(B_ENTRY(fixedRow));
    assert.match(held.text, /corrects an earlier entry/i);
    const corrected = await run(B_ENTRY(fixedRow), { corrected: true });
    await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: corrected.id });
    const sales = (await readLedger(env.db, env.keyring, { householdId: "h1" })).dispositions;
    assert.equal(sales.length, 1);
    assert.equal(sales[0].proceeds, 2600);
  });
});

describe("T3c: answers given by the numbers on a preview", () => {
  it("classifies a Send by number and account name, types a cost, and adds a held row anyway", async () => {
    const env = await scratch("import-refs");
    const main = await addAccount(env, { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    await addAccount(env, { household_id: "h1", name: "My own wallet", account_type: "taxable", owner: "taxpayer" });
    const text = async (params) => textOf(await call(env.server, "crow_tax_import", { household_id: "h1", account_id: main, ...params }));

    // The same XRP purchase from the engine, then from a history file: held.
    const engine = await text({ source: "coinbase_fills", csv_text: ENGINE_CSV });
    await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: /Preview number: (\S+)/.exec(engine)[1] });
    const preview = await text({ source: "coinbase_history", csv_text: HISTORY_CSV + HISTORY_ONE_BUY.split("\n").slice(1).join("\n") });
    const ref = (pattern) => Number(new RegExp(`\\[(\\d+)\\] [^\\n]*${pattern}`).exec(preview)?.[1]);
    const sendRef = ref("Sent 0\\.1 ETH");
    const costRef = ref("Bought 2 ETH");
    const heldRef = ref("XRP");
    assert.ok(sendRef && costRef && heldRef, preview);
    const importId = /Preview number: (\S+)/.exec(preview)[1];

    const bad = await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId, add_anyway: [99] });
    assert.equal(bad.isError, true);
    assert.equal((await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.length, 1, "a bad number saves nothing");

    const done = await call(env.server, "crow_tax_import", {
      household_id: "h1", action: "confirm", import_id: importId,
      add_anyway: [heldRef],
      classify: [{ ref: sendRef, choice: "self_transfer", other_account: "my own wallet" }],
      basis: [{ ref: costRef, cost: 4000 }],
    });
    assert.ok(!done.isError, textOf(done));
    const ledger = await readLedger(env.db, env.keyring, { householdId: "h1" });
    assert.equal(ledger.lots.filter((l) => l.asset === "XRP").length, 2, "the held purchase was added anyway");
    assert.equal(ledger.transfers.length, 1);
    assert.equal(ledger.lots.find((l) => l.asset === "ETH").cost, 4000);
  });

  it("a gift lot cannot be given a plain cost: it says what a gift needs", async () => {
    const env = await scratch("gift");
    const main = await addAccount(env, { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    const preview = textOf(await call(env.server, "crow_tax_import", { household_id: "h1", account_id: main, source: "coinbase_history", csv_text: HISTORY_CSV }));
    const importId = /Preview number: (\S+)/.exec(preview)[1];
    const recvRef = Number(/\[(\d+)\] Received 2 SOL/.exec(preview)[1]);
    await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId, classify: [{ ref: recvRef, choice: "gift" }] });
    const gift = (await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.find((l) => l.acquisitionType === "gift");
    assert.ok(gift);
    const refused = await call(env.server, "crow_tax_set_basis", { household_id: "h1", lot_id: gift.id, cost: 100 });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /gift needs two figures/i);
  });
});

describe("T3c: crow_tax_set_basis and crow_tax_ledger_review", () => {
  async function withNeedsBasisLot(name) {
    const env = await scratch(name);
    const accountId = await addAccount(env, { household_id: "h1", name: "Main", account_type: "taxable", owner: "taxpayer" });
    const preview = await call(env.server, "crow_tax_import", { household_id: "h1", account_id: accountId, source: "coinbase_history", csv_text: HISTORY_CSV });
    const importId = /Preview number: (\S+)/.exec(textOf(preview))[1];
    await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId });
    const lot = (await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.find((l) => l.needsBasis === true);
    return { env, accountId, lot, csv: HISTORY_CSV };
  }

  it("the review lists what needs a basis in plain words, then set_basis fixes it", async () => {
    const { env, lot } = await withNeedsBasisLot("basis");
    const review = await call(env.server, "crow_tax_ledger_review", { household_id: "h1" });
    assert.ok(!review.isError, textOf(review));
    assert.match(textOf(review), /Needs a cost:/);
    assert.match(textOf(review), /ETH/);
    assert.deepEqual(RAW_LEAKS.filter((re) => re.test(visibleText(textOf(review)))).map(String), []);

    const set = await call(env.server, "crow_tax_set_basis", { household_id: "h1", lot_id: lot.id, cost: 3900 });
    assert.ok(!set.isError, textOf(set));
    const after = (await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.find((l) => l.id === lot.id);
    assert.equal(after.cost, 3900);
    assert.ok(!after.needsBasis);
    assert.doesNotMatch(textOf(await call(env.server, "crow_tax_ledger_review", { household_id: "h1" })), /Needs a cost:/);
  });

  it("test_set_basis_survives_reimport_through_the_tools", async () => {
    const { env, accountId, lot, csv } = await withNeedsBasisLot("basis-reimport");
    await call(env.server, "crow_tax_set_basis", { household_id: "h1", lot_id: lot.id, cost: 3900 });
    const preview = await call(env.server, "crow_tax_import", { household_id: "h1", account_id: accountId, source: "coinbase_history", csv_text: csv });
    assert.match(textOf(preview), /keeps the cost you typed|kept the cost you typed/i);
    const importId = /Preview number: (\S+)/.exec(textOf(preview))[1];
    await call(env.server, "crow_tax_import", { household_id: "h1", action: "confirm", import_id: importId });
    const after = (await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.find((l) => l.id === lot.id);
    assert.equal(after.cost, 3900);
  });

  it("test_set_basis_refuses_another_household_and_a_bad_figure", async () => {
    const { env, lot } = await withNeedsBasisLot("basis-refuse");
    const other = await call(env.server, "crow_tax_set_basis", { household_id: "h2", lot_id: lot.id, cost: 10 });
    assert.equal(other.isError, true);
    assert.match(textOf(other), /not one of this household's lots/i);
    const bad = await call(env.server, "crow_tax_set_basis", { household_id: "h1", lot_id: lot.id, cost: -1 });
    assert.equal(bad.isError, true);
    const noWhere = await call(env.server, "crow_tax_set_basis", { lot_id: lot.id, cost: 10 });
    assert.equal(noWhere.isError, true);
    await seedReturn(env, "tr-h2", "h2");
    const viaReturn = await call(env.server, "crow_tax_set_basis", { return_id: "tr-h2", lot_id: lot.id, cost: 10 });
    assert.equal(viaReturn.isError, true);
    const still = (await readLedger(env.db, env.keyring, { householdId: "h1" })).lots.find((l) => l.id === lot.id);
    assert.equal(still.needsBasis, true, "a refused fix changes nothing");
  });

  it("the review refuses a household it was not given and one that disagrees with the return", async () => {
    const env = await scratch("review-refuse");
    await seedReturn(env, "tr-a", "h-a");
    const mismatch = await call(env.server, "crow_tax_ledger_review", { return_id: "tr-a", household_id: "h-b" });
    assert.equal(mismatch.isError, true);
    const none = await call(env.server, "crow_tax_ledger_review", {});
    assert.equal(none.isError, true);
  });
});

describe("T3c: set_capital_gains stays 'replace this source'", () => {
  it("its description says it replaces the entries typed in on the return", () => {
    const server = createTaxServer(join(ROOT, `desc-${++counted}.db`));
    const description = server._registeredTools.crow_tax_set_capital_gains.description;
    assert.match(description, /replace/i);
    assert.match(description, /imported/i, "and points the person to the import tool for the rest");
  });
});
