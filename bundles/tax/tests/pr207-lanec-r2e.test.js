#!/usr/bin/env node

/**
 * Crow Tax — lane C round-2e for PR #207.
 *
 * A return's `status` and its `household_id` are both inputs of the status seal, and both are
 * columns a contained bot can write. This round makes `readVerifiedReturn` (in `at-rest.js`)
 * the ONE way either of them is read, and `householdOfRow` module-private, so no sibling path
 * can decide "this return is filed" or "read this household's ledger" off a raw column:
 *
 *   A  the helper itself: it refuses a moved return, and the raw household helper is private
 *   B  the filing packet is not made for a moved return            (packet.js)
 *   C  a moved return is not marked filed                          (filing.js)
 *   D  a moved return is not reopened                              (filing.js)
 *   E  a moved return's capital gains side is not changed          (gains-source.js)
 *   F  a moved return is not purged off an unchecked household      (server.js)
 *   G  the filing packet tool refuses a moved return                (server.js)
 *   H  the household a request is about comes from the seal         (import-flow.js)
 *   I  the returns the investments review reports on are verified   (import-flow.js)
 *   J  the panel's packet route decides "filed" from the seal       (panel/routes.js)
 *
 * Every case seeds its return through the real save path (so the row carries a `status_mac`),
 * then changes one column with raw SQL, which is what a bot holding the database read-write
 * can do. The modules are imported as namespaces, so a helper this round introduces is checked
 * for inside the test that needs it: the file fails on behaviour, never on an import.
 *
 * Synthetic values only.
 *
 * Run: node --test tests/pr207-lanec-r2e.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic values only.
const KEY = "test-key-lanec-r2e-00000000000";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

// A scratch instance home of this file's own, set unconditionally before any module of the
// bundle is loaded: nothing here may touch the real one, and no other test file shares it.
const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-lanec-r2e-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });

import * as atRest from "../server/at-rest.js";
import * as packet from "../server/packet.js";
import * as filing from "../server/filing.js";
import * as gainsSource from "../server/gains-source.js";
import * as importFlow from "../server/import-flow.js";
import * as ledgerDb from "../server/ledger-db.js";
import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** The at-rest pass, with the bundle's own pdf/output folder left alone. */
const quiet = { log: () => {}, legacyPdfDirs: [] };

/** The message a row whose saved status (or household) does not match its record gets. */
const STATUS_DAMAGED = /does not match its record/i;

let counted = 0;

function callTool(server, name, params) {
  const tool = server._registeredTools[name];
  assert.ok(tool, `the tool ${name} is registered`);
  return tool.handler(params, {});
}

const textOf = (answer) => answer.content.map((c) => c.text).join("\n");

/** One return created through the tool's own save path, so its status is sealed. */
async function newReturn(server, { year = 2025 } = {}) {
  const made = await callTool(server, "crow_tax_new_return", {
    tax_year: year,
    filing_status: "single",
    taxpayer_name: "A Sample",
    taxpayer_ssn: "000000000",
  });
  const text = textOf(made);
  const found = text.match(/ID: (tr-\S+)/);
  assert.ok(found, `the return was created: ${text}`);
  return found[1];
}

/**
 * A scratch database with the return tables, and a tax server on it whose start-up has run the
 * at-rest pass and the ledger migration — so the row seals are enforced exactly as they are on
 * a live install — plus one return stored through the real save path.
 */
async function seededReturn(name, { year = 2025, calculate = false, filed = false } = {}) {
  const path = join(ROOT, `${name}-${++counted}.db`);
  const db = createDbClient(path);
  opened.push(db);
  await initTaxTables(db);
  const server = createTaxServer(path);
  assert.equal(await server.ledgerReady, true);
  const keyring = await atRest.getKeyring(db, { key: KEY });

  const id = await newReturn(server, { year });
  if (calculate) {
    const added = await callTool(server, "crow_tax_add_w2", {
      return_id: id,
      employer: "Sample Employer",
      wages: 60000,
      federal_withheld: 0,
      ss_wages: 60000,
      ss_tax: 0,
      medicare_wages: 60000,
      medicare_tax: 0,
    });
    assert.ok(!added.isError, textOf(added));
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, textOf(calculated));
  }
  if (filed) {
    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: id });
    assert.ok(!marked.isError, textOf(marked));
  }
  return { server, db, keyring, id, path };
}

/** The one write a contained bot makes: a column the status seal covers, changed by hand. */
async function moveHousehold(db, id, household = "nobody") {
  await db.execute({ sql: "UPDATE tax_returns SET household_id = ? WHERE id = ?", args: [household, id] });
}

async function rowOf(db, id) {
  const rows = (await db.execute({ sql: "SELECT * FROM tax_returns WHERE id = ?", args: [id] })).rows;
  return rows[0] ?? null;
}

/* ============================================== A. the one reader, and the private helper */

describe("A — one reader for a return's status and household", () => {
  it("refuses a moved return, and the raw household helper is module-private", async () => {
    assert.equal(typeof atRest.readVerifiedReturn, "function", "at-rest.js exports readVerifiedReturn");
    assert.equal(atRest.householdOfRow, undefined, "the raw household helper is not exported any more");

    const { db, keyring, id } = await seededReturn("reader");

    const before = await atRest.readVerifiedReturn(db, keyring, id);
    assert.ok(before, "a stored return is read");
    assert.equal(before.status, "draft", "the status the seal holds");
    assert.equal(before.householdId, "default", "the household the seal holds");
    assert.equal(before.row.id, id);

    const withExtra = await atRest.readVerifiedReturn(db, keyring, id, ["tax_year"]);
    assert.equal(Number(withExtra.row.tax_year), 2025, "the extra column the caller asked for is there");

    await moveHousehold(db, id);
    await assert.rejects(async () => atRest.readVerifiedReturn(db, keyring, id), STATUS_DAMAGED);

    assert.equal(await atRest.readVerifiedReturn(db, keyring, "tr-not-here"), null, "a return that is not there is null");
  });
});

/* ============================================================ B. the filing packet is not made */

describe("B — makeFilingPacket reads the household through the seal", () => {
  it("refuses a return that was moved to another household", async () => {
    const { db, keyring, id } = await seededReturn("packet");
    const dir = join(ROOT, "packet-out");
    mkdirSync(dir, { recursive: true });

    await moveHousehold(db, id);

    await assert.rejects(
      async () => packet.makeFilingPacket(db, keyring, { returnId: id, dir, key: KEY }),
      STATUS_DAMAGED,
    );
    assert.deepEqual(await atRest.listOutputs(dir, id), [], "no file of the packet was stored");
  });
});

/* ================================================================ C. not marked filed */

describe("C — markFiled refuses a moved return", () => {
  it("does not freeze a return whose household was changed by hand", async () => {
    const { db, keyring, id } = await seededReturn("mark-filed");

    await moveHousehold(db, id);

    await assert.rejects(async () => filing.markFiled(db, { returnId: id, keyring }), STATUS_DAMAGED);
    const row = await rowOf(db, id);
    assert.equal(row.status, "draft", "nothing was marked filed");
    assert.equal(String(row.household_id), "nobody", "the row is exactly as the edit left it");
    assert.equal(row.filed_at ?? null, null, "no filed moment was written");
  });
});

/* ================================================================ D. not reopened */

describe("D — undoMarkFiled refuses a moved return", () => {
  it("does not reopen a filed return whose household was changed by hand", async () => {
    const { db, keyring, id } = await seededReturn("undo-filed", { filed: true });

    await moveHousehold(db, id);

    await assert.rejects(
      async () => filing.undoMarkFiled(db, { returnId: id, confirm: true, keyring }),
      STATUS_DAMAGED,
    );
    assert.equal((await rowOf(db, id)).status, "filed", "the return is still filed");
  });
});

/* ================================================= E. the capital gains side is not changed */

describe("E — the gains-source writer reads the seal", () => {
  it("refuses a return that was moved to another household", async () => {
    // This writer is one of the paths that already read the status through its seal; the case
    // is here so the reader this round introduces is the one doing it.
    assert.equal(typeof atRest.readVerifiedReturn, "function", "at-rest.js exports readVerifiedReturn");
    assert.equal(atRest.householdOfRow, undefined, "the raw household helper is not exported any more");

    const { db, keyring, id } = await seededReturn("gains-source", { calculate: true });

    await moveHousehold(db, id);

    await assert.rejects(
      async () => gainsSource.setCapitalGainsSource(db, keyring, { returnId: id, source: "manual" }),
      STATUS_DAMAGED,
    );
    const row = await rowOf(db, id);
    assert.equal(row.result !== null && row.result !== undefined, true, "the saved result is untouched");
    assert.equal(String(row.household_id), "nobody");
  });
});

/* ==================================================================== F. not purged */

describe("F — the purge tool refuses a moved return", () => {
  it("does not delete a return whose household was changed by hand", async () => {
    const { server, db, id } = await seededReturn("purge");

    await moveHousehold(db, id);

    const purged = await callTool(server, "crow_tax_purge_return", { return_id: id, confirm: true });
    assert.equal(purged.isError, true, textOf(purged));
    assert.match(textOf(purged), STATUS_DAMAGED);
    assert.ok(await rowOf(db, id), "the return is still there");
  });
});

/* ================================================================ G. the tool's own path */

describe("G — the filing packet tool refuses a moved return", () => {
  it("answers the plain error and stores nothing", async () => {
    // The tool already checked the status before this round; what it did not do was stop the
    // packet from being made off a raw household. Both are now the one verified read.
    assert.equal(typeof atRest.readVerifiedReturn, "function", "at-rest.js exports readVerifiedReturn");

    const { server, db, id } = await seededReturn("packet-tool");

    await moveHousehold(db, id);

    const made = await callTool(server, "crow_tax_filing_packet", { return_id: id });
    assert.equal(made.isError, true, textOf(made));
    assert.match(textOf(made), STATUS_DAMAGED);
    assert.deepEqual(await atRest.listOutputs(atRest.taxOutputDir(), id), [], "no file of the packet was stored");
  });
});

/* ============================================================ H. the household of a request */

describe("H — the household a request is about comes from the seal", () => {
  it("refuses a return moved to another household, and still answers for a sound one", async () => {
    const { server, db, keyring, id } = await seededReturn("import-household");
    const other = await newReturn(server, { year: 2024 });

    const own = await importFlow.resolveHousehold(db, { returnId: id, keyring });
    assert.equal(own.ok, true, own.message);
    assert.equal(own.householdId, "default", "the household the seal holds");

    const missing = await importFlow.resolveHousehold(db, { returnId: "tr-not-here", keyring });
    assert.equal(missing.ok, false, "a return that is not there is refused");

    await moveHousehold(db, id);

    await assert.rejects(
      async () => importFlow.resolveHousehold(db, { returnId: id, keyring }),
      STATUS_DAMAGED,
    );

    const sound = await importFlow.resolveHousehold(db, { returnId: other, keyring });
    assert.equal(sound.ok, true, `another return still answers: ${sound.message}`);
    assert.equal(sound.householdId, "default");
  });
});

/* ================================================= I. the returns an investments review uses */

describe("I — the review uses a return only as its seal says it is", () => {
  it("skips a moved return and says plainly that it could not be checked", async () => {
    const { db, keyring, id } = await seededReturn("import-returns", { calculate: true });

    // The household the moved row claims now holds a ledger record, so a review that trusted
    // the raw column would call the return out of date.
    await ledgerDb.upsertRecord(db, keyring, "accounts", {
      householdId: "nobody",
      source: "r2e",
      sourceRowId: "acct-1",
      name: "Sample Exchange",
      accountType: "taxable",
      owner: "taxpayer",
    });

    await moveHousehold(db, id);

    const view = await importFlow.reviewLedger(db, keyring, { householdId: "nobody" });
    assert.equal(
      view.stale.some((entry) => /2025/.test(String(entry.text))),
      false,
      `nothing is said about a return nothing could check: ${JSON.stringify(view.stale)}`,
    );
    assert.equal(
      view.stale.some((entry) => /could not be checked/i.test(String(entry.text))),
      true,
      `the page says it could not be checked: ${JSON.stringify(view.stale)}`,
    );
  });
});

/* ================================================== J. the panel's packet route */

describe("J — the panel's packet route decides 'filed' from the verified status", () => {
  it("refuses a moved return and a filed return whose status was put back to draft", async () => {
    const panelHome = join(ROOT, "panel-home");
    const panelData = join(ROOT, "panel-data");
    for (const dir of [panelHome, panelData, join(ROOT, "panel-backups")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const saved = {
      CROW_HOME: process.env.CROW_HOME,
      CROW_DATA_DIR: process.env.CROW_DATA_DIR,
      CROW_DB_PATH: process.env.CROW_DB_PATH,
      CROW_TAX_LEDGER_BACKUP_DIR: process.env.CROW_TAX_LEDGER_BACKUP_DIR,
    };
    const crowDbPath = join(panelData, "crow.db");
    process.env.CROW_HOME = panelHome;
    process.env.CROW_DATA_DIR = panelData;
    process.env.CROW_DB_PATH = crowDbPath;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = join(ROOT, "panel-backups");
    writeFileSync(
      join(panelHome, "mcp-addons.json"),
      JSON.stringify({ tax: { env: { CROW_TAX_ENCRYPTION_KEY: KEY } } }),
      { mode: 0o600 },
    );

    const db = createDbClient(crowDbPath);
    opened.push(db);
    await initTaxTables(db);
    const server = createTaxServer(crowDbPath);
    assert.equal(await server.ledgerReady, true);

    const movedId = await newReturn(server, { year: 2025 });
    const filedId = await newReturn(server, { year: 2024 });
    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: filedId });
    assert.ok(!marked.isError, textOf(marked));

    // The two edits a bot holding `crow.db` can make: a return moved to another household,
    // and a filed return's status put back to draft (leaving the seal of the filed pair).
    await db.execute({ sql: "UPDATE tax_returns SET household_id = 'nobody' WHERE id = ?", args: [movedId] });
    await db.execute({ sql: "UPDATE tax_returns SET status = 'draft' WHERE id = ?", args: [filedId] });

    let appServer = null;
    try {
      const express = (await import("express")).default;
      const { default: taxRouter } = await import("../panel/routes.js");
      const app = express();
      app.use(express.json());
      app.use(express.urlencoded({ extended: true }));
      app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
      app.use(taxRouter((req, res, next) => next()));
      appServer = await new Promise((ready) => { const listening = app.listen(0, "127.0.0.1", () => ready(listening)); });
      const base = `http://127.0.0.1:${appServer.address().port}`;
      const post = (id) => fetch(`${base}/api/tax/returns/${id}/packet`, {
        method: "POST",
        headers: { accept: "application/json" },
      });

      const moved = await post(movedId);
      const movedBody = await moved.json();
      assert.equal(moved.status, 409, `a moved return: ${moved.status} ${JSON.stringify(movedBody)}`);
      assert.match(String(movedBody.message ?? movedBody.error ?? ""), STATUS_DAMAGED);

      const filed = await post(filedId);
      const filedBody = await filed.json();
      assert.equal(filed.status, 409, `a filed return whose status was edited: ${filed.status} ${JSON.stringify(filedBody)}`);
      assert.match(String(filedBody.message ?? filedBody.error ?? ""), STATUS_DAMAGED);

      assert.deepEqual(await atRest.listOutputs(atRest.taxOutputDir(), movedId), [], "no packet was stored for the moved return");
      assert.deepEqual(await atRest.listOutputs(atRest.taxOutputDir(), filedId), [], "no packet was stored for the filed return");
    } finally {
      if (appServer) await new Promise((done) => appServer.close(done));
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});