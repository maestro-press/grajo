#!/usr/bin/env node

/**
 * Crow Tax — the protection record (secrets/tax-era.json) itself.
 *
 * It lives outside the tax database because the database is one every contained bot can
 * write. Only the owner's own key holder reaches this file, so it is where the state that
 * decides "may plain text still be sealed" and "is this row seal enforced" belongs.
 *
 * Run: node --test tests/tax-era.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TaxEraError,
  advanceEntry,
  createEntryIfAbsent,
  eraFilePath,
  readEntry,
} from "../server/tax-era.js";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-era-"));
after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });

const ENV = { CROW_HOME: join(ROOT, "home") };
const ID = "a".repeat(64);
const OTHER = "b".repeat(64);

const first = () => ({
  window: "open",
  v2Done: false,
  rowSeal: false,
  ledgerDone: false,
  scrubOwed: 1,
  scrubDone: 0,
});

describe("Crow Tax — the protection record", () => {
  it("lives under the instance's secrets folder, owner-only", () => {
    const path = eraFilePath(ENV);
    assert.equal(path, join(ROOT, "home", "secrets", "tax-era.json"));
    assert.equal(eraFilePath(ENV, join(ROOT, "elsewhere.json")), join(ROOT, "elsewhere.json"));

    createEntryIfAbsent(path, ID, first());
    const dirMode = statSync(join(ROOT, "home", "secrets")).mode & 0o777;
    assert.equal(dirMode, 0o700, "the folder is the owner's alone");
    assert.equal(statSync(path).mode & 0o777, 0o600, "the file is the owner's alone");

    const doc = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(doc.v, 1);
    assert.equal(doc.installs[ID].window, "open");
    assert.equal(doc.installs[ID].v2Done, false);
    assert.ok(typeof doc.installs[ID].createdAt === "string" && doc.installs[ID].createdAt.length > 0);
  });

  it("is created once per database, and an existing entry is handed back", () => {
    const path = eraFilePath(ENV, join(ROOT, "once.json"));
    assert.equal(readEntry(path, ID), null, "no file is no entry");

    const made = createEntryIfAbsent(path, ID, first());
    assert.equal(made.scrubOwed, 1);
    const again = createEntryIfAbsent(path, ID, { window: "spent", v2Done: true, scrubOwed: 9 });
    assert.equal(again.window, "open", "the first entry stands");
    assert.equal(again.scrubOwed, 1);
    assert.equal(readEntry(path, OTHER), null, "another database has its own entry");
  });

  it("only moves forward", () => {
    const path = eraFilePath(ENV, join(ROOT, "forward.json"));
    createEntryIfAbsent(path, ID, first());

    const spent = advanceEntry(path, ID, { window: "spent", v2Done: true, rowSeal: true, ledgerDone: true, scrubOwed: 3, scrubDone: 2 });
    assert.equal(spent.window, "spent");
    assert.equal(spent.v2Done, true);
    assert.equal(spent.scrubOwed, 3);
    assert.equal(spent.scrubDone, 2);

    const backward = advanceEntry(path, ID, { window: "open", v2Done: false, rowSeal: false, ledgerDone: false, scrubOwed: 1, scrubDone: 0 });
    assert.deepEqual(backward, spent, "a backward patch changes nothing");
    assert.deepEqual(readEntry(path, ID), spent, "and nothing is written for it");

    const further = advanceEntry(path, ID, { scrubOwed: 5, scrubDone: 4 });
    assert.equal(further.scrubOwed, 5);
    assert.equal(further.scrubDone, 4);
    assert.equal(further.window, "spent", "the rest is untouched");
  });

  it("refuses to guess at a damaged file", () => {
    const path = eraFilePath(ENV, join(ROOT, "corrupt.json"));
    writeFileSync(path, "{ not the record", { mode: 0o600 });
    assert.throws(() => readEntry(path, ID), (err) => err instanceof TaxEraError && /could not read/i.test(err.message));
    assert.throws(() => createEntryIfAbsent(path, ID, first()), TaxEraError);
    assert.throws(() => advanceEntry(path, ID, { v2Done: true }), TaxEraError);

    const wrongShape = eraFilePath(ENV, join(ROOT, "shape.json"));
    writeFileSync(wrongShape, JSON.stringify({ v: 1, installs: { [ID]: { window: "maybe", v2Done: false } } }), { mode: 0o600 });
    assert.throws(() => readEntry(wrongShape, ID), TaxEraError);

    const badVersion = eraFilePath(ENV, join(ROOT, "version.json"));
    writeFileSync(badVersion, JSON.stringify({ v: 2, installs: {} }), { mode: 0o600 });
    assert.throws(() => readEntry(badVersion, ID), TaxEraError);
  });

  it("refuses to advance an entry that is not there", () => {
    const path = eraFilePath(ENV, join(ROOT, "absent.json"));
    assert.throws(() => advanceEntry(path, ID, { v2Done: true }), (err) => err instanceof TaxEraError && /missing/i.test(err.message));
    mkdirSync(join(ROOT, "unused"), { recursive: true });
  });

  it("two writes at once both land", async () => {
    const path = eraFilePath(ENV, join(ROOT, "concurrent.json"));
    createEntryIfAbsent(path, ID, first());

    await Promise.all([
      Promise.resolve().then(() => advanceEntry(path, ID, { scrubOwed: 4 })),
      Promise.resolve().then(() => advanceEntry(path, ID, { rowSeal: true })),
      Promise.resolve().then(() => advanceEntry(path, ID, { ledgerDone: true })),
    ]);

    const entry = readEntry(path, ID);
    assert.equal(entry.scrubOwed, 4);
    assert.equal(entry.rowSeal, true);
    assert.equal(entry.ledgerDone, true);
    assert.equal(entry.window, "open", "nothing that was not asked for changed");
  });
});