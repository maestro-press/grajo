/**
 * ONE writer for `project_bot_shares` — a source guard.
 *
 * A share is AUTHORITY: it decides a bot's file roots at spawn, which project MCP mounts it may
 * call, and whether its remote-proxy blocks are minted. The authority itself lives OUTSIDE crow.db
 * (the owner share ledger, `servers/shared/bot-share-ledger.js`); the row is a MIRROR kept for
 * display, audit joins and older readers.
 *
 * That makes the row write a chokepoint: it must always follow the ledger write, or the mirror and
 * the authority drift apart — a row that grants more than the ledger holds, or a ledger entry with
 * no row behind it. `servers/shared/project-bot-shares.js` and `servers/shared/project-lifecycle.js`
 * are the only writers (the store's grant/revoke, and a deleted project's revocation); this test
 * fails on any other literal writer, so a new call site cannot be added silently.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A directory the guard never descends into: dependencies and test fixtures (neither ships code). */
const SKIP_DIRS = new Set(["node_modules", ".git", "test", "tests", "__tests__"]);

/** Every `.js`/`.mjs` file under `dir` (no node_modules, no test trees). */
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

/** A literal DML statement against project_bot_shares (INSERT / REPLACE / UPDATE, any quoting). */
const WRITER = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE)\s+["'`]?project_bot_shares\b/i;

/** The files allowed to write a `project_bot_shares` row directly, each with its reason. */
const ALLOWED = Object.freeze({
  "servers/shared/project-bot-shares.js":
    "the store: grant and revoke write the owner ledger FIRST (servers/shared/bot-share-seam.js) "
    + "and then mirror the row, and revoke-all-for-bot does the same.",
  "servers/shared/project-lifecycle.js":
    "a deleted project's shares are revoked inside the delete transaction, after the ledger's "
    + "revoke-all-for-project; the rows are marked, never deleted.",
});

test("no literal project_bot_shares writer outside the store and the project lifecycle", () => {
  const files = [
    ...walk(join(ROOT, "servers")),
    ...walk(join(ROOT, "scripts")),
    ...walk(join(ROOT, "bundles")),
  ];
  const offenders = [];
  for (const file of files) {
    const rel = relative(ROOT, file).split("\\").join("/");
    const src = code(readFileSync(file, "utf8"));
    const m = WRITER.exec(src);
    if (!m) continue;
    if (Object.prototype.hasOwnProperty.call(ALLOWED, rel)) continue;
    const line = src.slice(0, m.index).split("\n").length;
    offenders.push(`${rel}:${line}: ${src.split("\n")[line - 1].trim().slice(0, 120)}`);
  }
  assert.deepEqual(
    offenders,
    [],
    "a share's authority is the owner ledger (servers/shared/bot-share-ledger.js), and the "
    + "project_bot_shares row is its mirror: a grant or revoke must write the ledger FIRST. Call "
    + "grantShare / revokeShare / revokeAllSharesForBot from servers/shared/project-bot-shares.js "
    + `(or add a reasoned entry to ALLOWED). Offenders: ${offenders.join(" | ")}`,
  );
});

test("the allow-list cannot rot: each entry still writes the table", () => {
  for (const [rel, reason] of Object.entries(ALLOWED)) {
    assert.ok(reason.length > 40, `${rel}: the entry carries a reason`);
    const src = code(readFileSync(join(ROOT, rel), "utf8"));
    assert.ok(WRITER.test(src), `${rel} is on the allow-list but no longer writes project_bot_shares: delete the entry`);
  }
});

test("the store writes the ledger BEFORE it writes the row, and the ledger is host-only", () => {
  const store = readFileSync(join(ROOT, "servers/shared/project-bot-shares.js"), "utf8");
  const grantStart = store.indexOf("export async function grantShare");
  const revokeStart = store.indexOf("export async function revokeShare");
  const insert = store.indexOf("INSERT INTO project_bot_shares", grantStart);
  const update = store.indexOf("UPDATE project_bot_shares", revokeStart);
  assert.ok(grantStart > 0 && revokeStart > grantStart, "both writers are still there");
  const grantLedger = store.indexOf("botShareGrantSealed(", grantStart);
  const revokeLedger = store.indexOf("botShareRevokeSealed(", revokeStart);
  assert.ok(grantLedger > grantStart && grantLedger < insert, "the grant records the ledger first");
  assert.ok(revokeLedger > revokeStart && revokeLedger < update, "the revoke records the ledger first");

  // The ledger module itself is host-only: nothing in the bot-reachable trees imports it, except
  // the host-side entry files the seed guard reviews (`scripts/pi-bots/bridge.mjs` is on that list,
  // like the bot-def key module it already imports).
  const HOST_SIDE_ENTRIES = new Set(["scripts/pi-bots/bridge.mjs"]);
  for (const file of [...walk(join(ROOT, "scripts", "pi-bots")), ...walk(join(ROOT, "bundles"))]) {
    const rel = relative(ROOT, file).split("\\").join("/");
    if (HOST_SIDE_ENTRIES.has(rel)) continue;
    const src = readFileSync(file, "utf8");
    if (!/bot-share-ledger\.js/.test(src)) continue;
    assert.fail(`${rel} imports the host-only owner share ledger: bot-loadable code `
      + "reaches it through servers/shared/bot-share-seam.js only");
  }
  // The seam itself holds nothing: no imports, so it can sit on a bot's load path.
  const seam = readFileSync(join(ROOT, "servers/shared/bot-share-seam.js"), "utf8");
  assert.equal(/^\s*import\s/m.test(seam), false, "servers/shared/bot-share-seam.js imports nothing");
});