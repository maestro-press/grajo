#!/usr/bin/env node

/**
 * Crow Tax — T3c: the non-technical path. What the Investments section shows a person is
 * plain words: no raw JSON, no internal names, no ids, no "undefined". Every choice has a
 * label a person would use, and every screen says what happens next. The markup is checked
 * as the page builds it (panel/investments.js); a real browser is not driven here.
 *
 * Every value is synthetic.
 *
 * Run: node --test tests/t3c-non-technical.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-t3c-plain-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });

import { renderInvestments } from "../panel/investments.js";
import { previewImport, confirmImport, reviewLedger, describeReview } from "../server/import-flow.js";
import { scratchHousehold, HISTORY_CSV, HISTORY_ONE_BUY, ENGINE_CSV, B_ROW, B_ENTRY, visibleText, RAW_LEAKS } from "./helpers/t3c.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

const escapeHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

describe("T3c: the Investments section speaks plainly", () => {
  it("test_non_technical_path_import", async () => {
    const hh = await scratchHousehold(ROOT, "plain", opened);
    // A history file with a Send, a Receive and a purchase with no cost, after an engine
    // file already holds the same XRP purchase, plus a repeated 1099 entry: every kind of row.
    const first = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-fills", text: ENGINE_CSV });
    await confirmImport(hh.db, hh.keyring, { importId: first.importId, householdId: hh.householdId });
    const form = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "1099-b", entry: B_ENTRY(B_ROW) });
    await confirmImport(hh.db, hh.keyring, { importId: form.importId, householdId: hh.householdId });

    const csv = HISTORY_CSV + HISTORY_ONE_BUY.split("\n").slice(1).join("\n");
    const preview = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "coinbase-history", text: csv });
    assert.equal(preview.ok, true, preview.message);
    const repeat = await previewImport(hh.db, hh.keyring, { householdId: hh.householdId, accountId: hh.accountId, source: "1099-b", entry: B_ENTRY(B_ROW) });
    const status = await reviewLedger(hh.db, hh.keyring, { householdId: hh.householdId });

    const screens = {
      preview: renderInvestments({ escapeHtml, status, importId: preview.importId, review: preview.review }),
      repeat: renderInvestments({ escapeHtml, status, importId: repeat.importId, review: repeat.review }),
      home: renderInvestments({
        escapeHtml, message: "Saved: 2 purchases.",
        status: { ...status, needsBasis: [{ id: "lot-1", key: "lot-1", text: "Bought 2 ETH on 2026-02-01 (cost not known yet)", isGift: false }] },
      }),
      empty: renderInvestments({ escapeHtml, status: { accounts: [], needsBasis: [], held: [], headline: "", counts: {} } }),
    };
    for (const [name, html] of Object.entries(screens)) {
      const words = visibleText(html);
      for (const leak of RAW_LEAKS) assert.doesNotMatch(words, leak, `${name}: ${leak} showed in the visible words`);
    }

    const words = visibleText(screens.preview);
    // The labels a person would use, in words.
    for (const label of [
      /Nothing has been saved yet/i, /Save these/i, /Cancel/i, /Add it anyway/i, /Add as a separate sale/i,
      /Move between my own accounts/i, /I spent it/i, /Cost not known yet/i, /Needs a cost/i, /Where did you send it/i,
    ]) assert.match(words, label);
    assert.match(visibleText(screens.repeat), /already (saved|stored|in Crow)/i);
    assert.match(visibleText(screens.home), /Coinbase transaction history/);
    assert.match(visibleText(screens.home), /This corrects an entry I made earlier/i, "the corrected mark is on the 1099 entry form");
    assert.match(visibleText(screens.home), /Spouse/);
    assert.match(visibleText(screens.home), /Retirement|IRA/);
    // Every form on the page posts to a route that exists, and the file picker takes the files named.
    assert.match(screens.home, /action="\/api\/tax\/investments\/preview"/);
    assert.match(screens.home, /enctype="multipart\/form-data"/);
    assert.match(screens.preview, /action="\/api\/tax\/investments\/confirm"/);
    assert.match(screens.preview, /action="\/api\/tax\/investments\/cancel"/);
    assert.match(screens.home, /action="\/api\/tax\/investments\/accounts"/);
    assert.match(screens.home, /action="\/api\/tax\/investments\/basis"/);

    // A tool's answer is the same plain text.
    const text = describeReview(preview.review);
    for (const leak of RAW_LEAKS) assert.doesNotMatch(text, leak);
    assert.match(text, /Nothing has been saved yet/i);
  });

  it("escapes everything it prints", async () => {
    const html = renderInvestments({
      escapeHtml,
      status: { accounts: [{ id: "a1", name: "<img src=x onerror=alert(1)>", typeText: "Taxable", ownerText: "Taxpayer" }], needsBasis: [], held: [], headline: "", counts: {} },
    });
    assert.doesNotMatch(html, /<img src=x/);
  });
});
