/**
 * ONE writer for `sync_outbox` rows — a source guard (F1), modelled on
 * tests/bot-def-single-writer.test.js and tests/bot-job-single-writer.test.js.
 *
 * A `sync_outbox` row is what the drain delivers to every paired peer as this instance's signed
 * change, and crow.db is bound read-write into every contained bot. So a row must be SEALED: a keyed
 * MAC over (entry_uuid, table, op, sha256(row_json), lamport, origin, created_at, author, generation)
 * under `K_sync`, with its lifecycle owned by the host ledger. A literal INSERT anywhere else writes
 * an UNSEALED row, which the drain holds for owner review and never sends — so the change silently
 * never leaves, or a later writer "fixes" that by skipping the check.
 *
 * Therefore the INSERT lives in ONE place: `servers/shared/sync-outbox-seal.js`
 * (`insertSealed`), reached from bot-loadable code through the import-free seam
 * `servers/shared/sync-outbox-seam.js`. The sealed columns (`entry_uuid`, `author`, `outbox_mac`,
 * `outbox_generation`) may only be written there too; the drain's own bookkeeping (`delivered_json`,
 * `claimed_at`) and its DELETEs are outside the seal and stay free.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", "test", "tests", "__tests__"]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) out.push(path);
  }
  return out;
}

/** Comments blanked (strings kept): a prose mention of a statement is not a writer. */
function code(src) {
  let out = "";
  let i = 0;
  let mode = null;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (mode === null) {
      if (c === "/" && next === "/") { mode = "line"; out += "  "; i += 2; continue; }
      if (c === "/" && next === "*") { mode = "block"; out += "  "; i += 2; continue; }
      if (c === '"' || c === "'" || c === "`") mode = c;
      out += c;
      i += 1;
      continue;
    }
    if (mode === "line") { if (c === "\n") { mode = null; out += c; } else out += " "; i += 1; continue; }
    if (mode === "block") {
      if (c === "*" && next === "/") { mode = null; out += "  "; i += 2; continue; }
      out += c === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }
    out += c;
    if (c === "\\") { out += next ?? ""; i += 2; continue; }
    if (c === mode) mode = null;
    i += 1;
  }
  return out;
}

/** A literal INSERT / REPLACE into sync_outbox (any quoting). */
const INSERTER = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+["'`]?sync_outbox\b/i;
/** `UPDATE sync_outbox SET <assignments>` — up to WHERE / RETURNING / the end of a quoted JS string. */
const UPDATER = /\bUPDATE\s+["'`]?sync_outbox["'`]?\s+SET\s+([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|["`])/gi;
/** The columns inside the MAC (servers/shared/sync-outbox-seal.js), plus the MAC itself. */
const COVERED = ["entry_uuid", "author", "outbox_mac", "outbox_generation"];

const INSERT_ALLOWED = Object.freeze({
  "servers/shared/sync-outbox-seal.js":
    "the one writer: it mints the lamport, records the ledger entry, computes the MAC and INSERTs the "
    + "sealed row in one batch.",
});

const COVERED_UPDATE_ALLOWED = Object.freeze({
  "servers/shared/sync-outbox-seal.js": "the one writer (and its own ledger bookkeeping).",
});

function files() {
  return [...walk(join(ROOT, "servers")), ...walk(join(ROOT, "scripts")), ...walk(join(ROOT, "bundles"))];
}

test("no literal sync_outbox INSERT outside the seal module", () => {
  const offenders = [];
  for (const file of files()) {
    const rel = relative(ROOT, file).split("\\").join("/");
    if (Object.prototype.hasOwnProperty.call(INSERT_ALLOWED, rel)) continue;
    const src = code(readFileSync(file, "utf8"));
    const m = INSERTER.exec(src);
    if (!m) continue;
    const line = src.slice(0, m.index).split("\n").length;
    offenders.push(`${rel}:${line}: ${src.split("\n")[line - 1].trim().slice(0, 120)}`);
  }
  assert.deepEqual(offenders, [],
    "a sync_outbox row is sealed (servers/shared/sync-outbox-seal.js): write it with insertSealed "
    + "(bot-loadable code: through servers/shared/sync-outbox-seam.js). Offenders: " + offenders.join(" | "));
});

test("no UPDATE of a sealed sync_outbox column outside the seal module", () => {
  const offenders = [];
  for (const file of files()) {
    const rel = relative(ROOT, file).split("\\").join("/");
    if (Object.prototype.hasOwnProperty.call(COVERED_UPDATE_ALLOWED, rel)) continue;
    const src = code(readFileSync(file, "utf8"));
    UPDATER.lastIndex = 0;
    let m;
    while ((m = UPDATER.exec(src)) !== null) {
      const cols = [...m[1].matchAll(/([A-Za-z_]+)\s*=/g)].map((x) => x[1].toLowerCase());
      const hit = cols.filter((c) => COVERED.includes(c));
      if (!hit.length) continue;
      const line = src.slice(0, m.index).split("\n").length;
      offenders.push(`${rel}:${line}: sets ${hit.join(", ")}`);
    }
  }
  assert.deepEqual(offenders, [],
    "these columns are inside the outbox MAC; changing one leaves a row that never verifies. "
    + "Offenders: " + offenders.join(" | "));
});

test("the allow-lists cannot rot, the seam holds no repo import, and nothing bot-loadable imports the seal", () => {
  for (const rel of Object.keys(INSERT_ALLOWED)) {
    assert.ok(reasonOf(INSERT_ALLOWED, rel).length > 40, `${rel}: the entry carries a reason`);
    assert.ok(INSERTER.test(code(readFileSync(join(ROOT, rel), "utf8"))), `${rel} still inserts`);
  }
  for (const rel of Object.keys(COVERED_UPDATE_ALLOWED)) {
    assert.ok(reasonOf(COVERED_UPDATE_ALLOWED, rel).length > 20, `${rel}: the entry carries a reason`);
  }
  const seam = readFileSync(join(ROOT, "servers/shared/sync-outbox-seam.js"), "utf8");
  const specifiers = [...seam.matchAll(/^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
  // The seam's ONE repo import is the Crow-home resolver (servers/shared/crow-home.js), which is
  // itself node-builtins-only and holds no key: the rule this keeps is "no key loader on a bot's
  // load path", and the hardcoded `~/.crow` is what `tests/crow-home-guard.test.js` forbids here.
  assert.deepEqual(specifiers.filter((s) => !s.startsWith("node:") && s !== "./crow-home.js"), [],
    "servers/shared/sync-outbox-seam.js imports no repo module but the Crow-home resolver (it sits on a bot's load path)");
  const resolverSpecifiers = [...readFileSync(join(ROOT, "servers/shared/crow-home.js"), "utf8")
    .matchAll(/^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.deepEqual(resolverSpecifiers.filter((s) => !s.startsWith("node:")), [],
    "and that resolver imports node builtins only");
  assert.equal(/token-mac/.test(seam), false, "and never names the master key's module");

  for (const file of [...walk(join(ROOT, "scripts", "pi-bots")), ...walk(join(ROOT, "bundles"))]) {
    const src = code(readFileSync(file, "utf8"));
    if (/(?:\bfrom\s*|\bimport\s*\(?\s*)["'`][^"'`]*sync-outbox-seal\.js["'`]/.test(src)) {
      assert.fail(`${relative(ROOT, file)} imports the host-only outbox seal: bot-loadable code uses `
        + "servers/shared/sync-outbox-seam.js");
    }
    if (/\bmacOutboxTuple\(|\bplanOutboxEntry\(/.test(src)) {
      assert.fail(`${relative(ROOT, file)} mints an outbox MAC outside the seal module`);
    }
  }
});

function reasonOf(list, rel) {
  return list[rel] || "";
}

test("the seal is the only module that mints an outbox MAC, and its ledger path is host-side", () => {
  const seal = readFileSync(join(ROOT, "servers/shared/sync-outbox-seal.js"), "utf8");
  assert.ok(/macOutboxTuple\(/.test(seal), "the seal mints the MAC");
  assert.ok(/INSERT INTO sync_outbox/.test(seal), "and writes the row");
  assert.ok(/sync-outbox-generations\.json/.test(seal), "its ledger is the host-side file");
  // A row's MAC is never minted by a module that could be loaded from bot code.
  for (const rel of ["servers/shared/sync-outbox-seam.js"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    assert.equal(/createHmac|macOutboxTuple/.test(src), false, `${rel} holds no MAC`);
  }
});