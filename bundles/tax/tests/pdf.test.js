#!/usr/bin/env node

/**
 * Quick PDF generation test — fills forms from the 2025 sample fixture.
 * Run: node tests/pdf.test.js
 *
 * The writers never fall back to a plain file: this script hands them a sink that writes
 * into a scratch folder under the OS temporary directory, and cleans it up afterwards.
 * Nothing is ever written into pdf/output (the tax server deletes plain forms found there).
 */

import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { processReturn } from "../engine/index.js";
import { fillForms } from "../pdf/fill-forms.js";
import { generateSummary } from "../pdf/generate-summary.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/2025-sample.json"), "utf-8")
);

const { result, forms } = processReturn(fixture);

if (!result) {
  console.error("Calculation failed");
  process.exit(1);
}

// The sink the writers are given: the bytes arrive here and are written nowhere else.
const scratch = mkdtempSync(join(tmpdir(), "crow-tax-pdf-"));
const write = (name, bytes) => {
  const path = join(scratch, `${name}.pdf`);
  writeFileSync(path, bytes);
  return path;
};

console.log("Generating PDFs...");

const filledPaths = await fillForms(result, fixture, scratch, { write });
console.log(`\nFilled forms: ${filledPaths.length}`);
for (const p of filledPaths) {
  console.log(`  - ${p}`);
}

const summaryPath = await generateSummary(result, fixture, scratch, { write });
console.log(`\nSummary: ${summaryPath}`);

// Verify files exist
const allPaths = [...filledPaths, summaryPath];
let allOk = true;
for (const p of allPaths) {
  if (!existsSync(p)) {
    console.error(`MISSING: ${p}`);
    allOk = false;
  }
}

rmSync(scratch, { recursive: true, force: true });

if (allOk) {
  console.log(`\nAll ${allPaths.length} PDFs generated successfully.`);
} else {
  console.error("\nSome PDFs failed to generate.");
  process.exit(1);
}