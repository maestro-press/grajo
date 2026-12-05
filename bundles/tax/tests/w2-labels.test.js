/**
 * Crow Tax — Plain-language W-2 details in the dashboard panel.
 *
 * Run: node --test tests/w2-labels.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

// The panel module exports plain-language labels, the owner check and the
// details block. The owner check is read off the namespace so that its absence
// shows up as a failing test rather than stopping this whole file from loading.
import * as w2LabelsModule from "../panel/w2-labels.js";

const { box12Label, renderW2Details } = w2LabelsModule;
const normalizeW2Owner = (...args) => w2LabelsModule.normalizeW2Owner(...args);

// The panel passes the dashboard's escapeHtml; this stands in for it.
function esc(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

describe("W-2 plain-language labels", () => {
  it("test_w2_labels_plain_language", () => {
    // Every supported box 12 code opens with a plain-language label.
    const labels = {
      D: "401(k) pre-tax contributions",
      E: "403(b) pre-tax contributions",
      G: "457(b) pre-tax contributions",
      AA: "Roth 401(k) after-tax contributions",
      BB: "Roth 403(b) after-tax contributions",
      EE: "Roth 457(b) after-tax contributions",
      W: "Employer contribution to your HSA",
      DD: "Cost of employer health coverage (informational)",
      TP: "Qualified tips (2026 W-2 code)",
      TT: "Qualified overtime premium (2026 W-2 code)",
      TA: "New 2026 code TA",
    };
    for (const [code, label] of Object.entries(labels)) {
      assert.ok(box12Label(code).startsWith(label), `${code} label: ${box12Label(code)}`);
    }

    // Code TA has no settled meaning yet and its label says so.
    assert.match(box12Label("TA"), /confirmed/);

    // A code with no label gets an explanation rather than a bare code.
    assert.ok(box12Label("ZZ").includes("Unrecognized code ZZ"));
    assert.ok(box12Label("ZZ").includes("ask Crow what it means"));

    // A spouse's W-2 with a box 12 code, a box 14a entry and a box 14b
    // occupation code: each is shown in plain language.
    const html = renderW2Details({
      owner: "spouse",
      code12: [{ code: "BB", amount: 5000 }],
      box14a: [{ description: "414(h)", amount: 3000 }],
      box14b: "TTOC-1",
    }, esc);
    assert.ok(html.includes("Spouse"));
    assert.ok(html.includes("Roth 403(b) after-tax contributions"));
    assert.ok(html.includes("(code BB)"));
    assert.ok(html.includes("414(h)"));
    assert.ok(html.includes("not added to Box 1"));
    assert.ok(html.includes("Tipped occupation code"));

    // With no owner tag the W-2 is the taxpayer's.
    assert.ok(renderW2Details({ code12: [] }, esc).includes("Taxpayer"));

    // Every value goes through the escape function.
    const escaped = renderW2Details({
      code12: [],
      box14a: [{ description: "<b>x</b>", amount: 1 }],
    }, esc);
    assert.equal(escaped.includes("<b>x</b>"), false);
    assert.ok(escaped.includes("&lt;b&gt;x&lt;/b&gt;"));
  });
});

describe("W-2 owner tagging", () => {
  it("test_normalize_w2_owner", () => {
    // A W-2 belongs to one person: the taxpayer or the spouse.
    const taxpayer = normalizeW2Owner("w2", "taxpayer");
    assert.equal(taxpayer.ok, true);
    assert.equal(taxpayer.owner, "taxpayer");
    const spouse = normalizeW2Owner("w2", "spouse");
    assert.equal(spouse.ok, true);
    assert.equal(spouse.owner, "spouse");

    // No tag at all, or an empty one, means the taxpayer's own W-2.
    const untagged = normalizeW2Owner("w2", undefined);
    assert.equal(untagged.ok, true);
    assert.equal(untagged.owner, "taxpayer");
    const empty = normalizeW2Owner("w2", "");
    assert.equal(empty.ok, true);
    assert.equal(empty.owner, "taxpayer");

    // "joint" is not a person: a W-2 is one person's, so it is refused with a
    // plain-language explanation rather than stored under a shared tag.
    const joint = normalizeW2Owner("w2", "joint");
    assert.equal(joint.ok, false);
    assert.match(joint.error, /one person/);
    assert.match(joint.error, /taxpayer or spouse/);

    // Any other unexpected tag is refused the same way.
    const child = normalizeW2Owner("w2", "child");
    assert.equal(child.ok, false);
    assert.match(child.error, /taxpayer or spouse/);

    // Other documents may belong to both people, so "joint" is fine there.
    for (const docType of ["1099-int", "1098-e", "1099-sa"]) {
      for (const owner of ["taxpayer", "spouse", "joint"]) {
        const result = normalizeW2Owner(docType, owner);
        assert.equal(result.ok, true, `${docType} / ${owner}`);
        assert.equal(result.owner, owner, `${docType} / ${owner}`);
      }
    }
  });

  it("test_w2_details_owner", () => {
    // The panel passes the document row's owner column into the details block,
    // so the block says whose W-2 it is from that value alone.
    assert.ok(renderW2Details({ owner: "spouse", code12: [] }, esc).includes("Spouse"));
    const taxpayerHtml = renderW2Details({ owner: "taxpayer", code12: [] }, esc);
    assert.ok(taxpayerHtml.includes("Taxpayer"));
    assert.equal(taxpayerHtml.includes("Spouse"), false);
    // An empty owner value is the taxpayer's, the same as an absent one.
    assert.ok(renderW2Details({ owner: "", code12: [] }, esc).includes("Taxpayer"));
  });
});