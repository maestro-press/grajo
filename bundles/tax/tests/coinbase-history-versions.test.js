#!/usr/bin/env node

/**
 * Crow Tax — the Coinbase history importer across the column layouts it knows.
 *
 * The same two events (a buy and a sale) are written in each layout, and every layout has
 * to give the same figures. A header the importer does not know is refused in a plain
 * sentence and nothing is imported. All values here are synthetic.
 *
 * Run: node --test tests/coinbase-history-versions.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  importCoinbaseHistory,
  HEADER_LAYOUTS,
  FORMAT_SOURCE,
  ImportRefusedError,
} from "../engine/importers/coinbase-history.js";

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const run = (text) => importCoinbaseHistory(text, { accountId: "CB" });

const VERSIONS = [
  ["v1", "coinbase-history-v1.csv"],
  ["v2", "coinbase-history-v2.csv"],
  ["v3", "coinbase-history-v3.csv"],
  ["v4", "coinbase-history-v4.csv"],
  ["v4-no-id", "coinbase-history-v4-no-id.csv"],
];

function assertRefused(fn) {
  assert.throws(fn, (err) => {
    assert.equal(err.name, "ImportRefusedError");
    assert.ok(err instanceof ImportRefusedError);
    assert.match(err.message, /did not recogni[sz]e|nothing was imported/i);
    assert.match(err.message, /nothing was imported/i);
    assert.doesNotMatch(err.message, /undefined|\bat \S+:\d+/);
    return true;
  });
}

describe("Crow Tax: Coinbase history header versions", () => {
  it("knows the five layouts by name", () => {
    assert.deepEqual(Object.keys(HEADER_LAYOUTS).sort(), ["v1", "v2", "v3", "v4", "v4-no-id"]);
  });

  for (const [name, file] of VERSIONS) {
    it(`reads ${name} to the same figures`, () => {
      const result = run(fixture(file));
      assert.equal(result.format, name);
      assert.equal(result.records.length, 2);
      const [lot, disposition] = result.records;
      assert.equal(lot.kind, "lots");
      assert.equal(disposition.kind, "dispositions");
      assert.equal(lot.record.cost, 4000);
      assert.equal(lot.record.fees, 40);
      assert.equal(lot.record.units, 0.1);
      assert.equal(disposition.record.proceeds, 2400);
      assert.equal(disposition.record.fees, 24);
      assert.equal(disposition.record.proceedsAre, "gross");
      assert.equal(disposition.record.units, 0.04);
      if (name === "v4") {
        assert.equal(lot.record.sourceRowId, "row-0001:lot");
        assert.equal(disposition.record.sourceRowId, "row-0002:disp");
      } else {
        assert.match(lot.record.sourceRowId, /^h-/);
        assert.match(disposition.record.sourceRowId, /^h-/);
      }
    });
  }

  it("skips a preamble and counts it in the row numbers", () => {
    const plain = run(fixture("coinbase-history-v4.csv"));
    const preamble = run(fixture("coinbase-history-v4-preamble.csv"));
    assert.equal(preamble.format, "v4");
    assert.deepEqual(preamble.records, plain.records);

    // The first data row is line 5: the header is line 4. A row in euros makes no record,
    // is handed back for classification and reports its line.
    const euros = fixture("coinbase-history-v4-preamble.csv").replace("0.1,USD,", "0.1,EUR,");
    const result = run(euros);
    assert.equal(result.skipped.length, 0);
    assert.equal(result.needsClassification.length, 1);
    assert.equal(result.needsClassification[0].rowNumber, 5);
    assert.match(result.needsClassification[0].reason, /EUR/);
    assert.equal(result.records.length, 1);
  });

  it("finds the header after a longer preamble with blank lines", () => {
    const body = fixture("coinbase-history-v4.csv");
    const text = `Transactions\n\nUser,Sample Person,00000000-0000-0000-0000-000000000000\n\n\n${body}`;
    const result = run(text);
    assert.equal(result.format, "v4");
    assert.equal(result.records.length, 2);
  });

  it("refuses a header it does not know, in plain words", () => {
    assertRefused(() => run(fixture("coinbase-history-unknown-header.csv")));
    assertRefused(() => run("just,some\nvalues,here\n"));
    assertRefused(() => run(""));
    const unknown = (() => { try { run(fixture("coinbase-history-unknown-header.csv")); } catch (err) { return err.message; } return ""; })();
    assert.match(unknown, /header/i);
  });

  it("says the layout is unknown when the row has Timestamp and Transaction Type", () => {
    let message = "";
    try { run("Timestamp,Transaction Type,Coin,Weird\n1,2,3,4\n"); } catch (err) { message = err.message; }
    assert.match(message, /layout/i);
    assert.match(message, /nothing was imported/i);
  });

  it("reads a CRLF file with a byte order mark", () => {
    const text = "﻿" + fixture("coinbase-history-v4.csv").replace(/\n/g, "\r\n");
    const result = run(text);
    assert.equal(result.format, "v4");
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0].record.cost, 4000);
  });

  it("hands back a row whose amounts are not in US dollars and keeps the rest", () => {
    const euros = fixture("coinbase-history-v4.csv").replace("row-0001,2025-01-15 10:00:00 UTC,Buy,BTC,0.1,USD,", "row-0001,2025-01-15 10:00:00 UTC,Buy,BTC,0.1,EUR,");
    const result = run(euros);
    assert.equal(result.skipped.length, 0);
    assert.equal(result.needsClassification.length, 1);
    assert.match(result.needsClassification[0].reason, /EUR/);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].record.sourceRowId, "row-0002:disp");
  });

  it("states where the layouts came from and that a real header is still needed", () => {
    assert.equal(typeof FORMAT_SOURCE, "string");
    assert.ok(FORMAT_SOURCE.length > 0);
    assert.match(FORMAT_SOURCE, /public/);
    assert.match(FORMAT_SOURCE, /real header/);
  });
});
