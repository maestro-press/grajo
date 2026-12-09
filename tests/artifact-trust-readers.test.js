/**
 * Lane B hole 1: the READER INVENTORY for artifact trust.
 *
 * A version's own columns (`artifact_versions.untrusted_input`, `trust_cleared_at`) and a title's
 * (`artifacts.title_tainted`) are bot-writable: crow.db is bound read-write into every contained bot.
 * The rule is that the DB may TAINT and only the host record (`servers/shared/artifact-trust-record.js`,
 * reached through `servers/shared/artifact-trust.js`'s `isTainted` / `isTitleTainted`) may make
 * something CLEAN. So every mention of those columns under `servers/` or `bundles/` must be one of:
 *
 *   - the predicate itself (the one place the columns are allowed to be read),
 *   - a WRITER (the store, the schema, the boot converter, a round/comment taint field that is not a
 *     version or a title at all),
 *   - or a reader that goes THROUGH the predicate (its file names one of the two functions).
 *
 * A new reader (or a new `SELECT … untrusted_input` with no predicate next to it) fails this test. The
 * allow-list is by FILE with a reason, the single-writer / actor-sweep pattern; adding a file is a
 * security decision, not a formality. Each entry also PINS THE FILE'S HIT COUNT (rev 3), so a new raw
 * read added to a file that is already allow-listed fails too — a file being on the list must never
 * turn into a licence to read the columns freely.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const COLUMNS = /\b(untrusted_input|trust_cleared_at|title_tainted)\b/;

/**
 * Every file allowed to mention the columns, and why. `predicate: true` means the file must also name
 * one of the shared predicates (it decides through them); `ledger: true` means it must name the
 * session taint ledger's own read (`sessionTaintedOnHost`), because it decides a ROUND's or a SESSION's
 * trust and the DB rows alone are bot-writable; `count` is the number of lines in the file that
 * mention a column — a new one fails the test. A writer/schema entry does not read them to answer
 * "is this clean".
 */
const ALLOWED = Object.freeze({
  "servers/shared/artifact-trust.js": {
    predicate: true,
    count: 7,
    reason: "THE predicate (isTainted / isTitleTainted): the one place the two column names may be read, and only to taint",
  },
  "servers/shared/artifact-trust-record.js": {
    count: 4,
    reason: "the host record module: its header names the columns it replaces; it never reads crow.db at all",
  },
  "servers/shared/history/api.js": {
    predicate: true,
    count: 2,
    reason: "History's artifact versions: lists and the restore refusal decide through the shared predicate",
  },
  "servers/gateway/make/previews.js": {
    predicate: true,
    count: 1,
    reason: "Make's preview eligibility decides through the shared predicate (never the columns alone)",
  },
  "servers/gateway/boot/artifact-trust-era.js": {
    count: 7,
    reason: "the one-time era WRITER: reads the columns once to record what they currently call clean, then never again",
  },
  "bundles/artifacts/server/store.js": {
    predicate: true,
    count: 13,
    reason: "the store: WRITES the columns and records the host proof, and its newestApprovedVersion uses the columns only as a SQL pre-filter before the predicate decides",
  },
  "bundles/artifacts/server/rounds.js": {
    predicate: true,
    count: 7,
    reason: "a round's base-version and title trust through the predicate; its remaining hits are artifact_rounds (a round's own taint, not a version or a title)",
  },
  "bundles/artifacts/server/mcp.js": {
    predicate: true,
    count: 4,
    reason: "the MCP tools mark titles and versions through the predicate; its remaining hit is artifact_rounds and a title_tainted SQL pre-filter",
  },
  "bundles/artifacts/server/comments.js": {
    predicate: true,
    count: 1,
    reason: "the anchor taint map decides each version through the shared predicate",
  },
  "bundles/artifacts/server/trust.js": {
    ledger: true,
    count: 2,
    reason: "the SESSION taint record: its remaining hits are artifact_rounds.untrusted_input (a round's flag) and the session ledger read that decides it",
  },
  "bundles/artifacts/server/sweep.js": {
    ledger: true,
    count: 3,
    reason: "the sweep WRITES artifact_rounds.untrusted_input when a session stops, and its ended-round read counts the host ledger too (a round's flag, not a version's)",
  },
  "bundles/artifacts/panel/routes.js": {
    predicate: true,
    ledger: true,
    count: 4,
    reason: "the panel computes each version's trust SERVER-SIDE through the predicate and hands the client the answer; its other hits are artifact_rounds, judged with the host ledger too",
  },
  "bundles/artifacts/server/init-tables.js": {
    count: 6,
    reason: "the SCHEMA: the column defaults (fail closed) and the additive migrations",
  },
});

const SKIP_DIRS = new Set(["node_modules", "tests", "test", "fixtures"]);

function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(path, out);
    } else if (st.isFile() && /\.(m?js)$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

/** `{relPath: [lineNumber, …]}` for every file under servers/ and bundles/ that mentions a column. */
function columnMentions() {
  const hits = {};
  for (const dir of ["servers", "bundles"]) {
    for (const path of walk(join(ROOT, dir))) {
      const rel = path.slice(ROOT.length + 1);
      const lines = readFileSync(path, "utf8").split("\n");
      const found = [];
      for (let i = 0; i < lines.length; i += 1) if (COLUMNS.test(lines[i])) found.push(i + 1);
      if (found.length) hits[rel] = found;
    }
  }
  return hits;
}

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("every reader of a version/title trust column is allow-listed with a reason", () => {
  const hits = columnMentions();
  const unexpected = Object.keys(hits).filter((rel) => !Object.hasOwn(ALLOWED, rel)).sort();
  assert.deepEqual(
    unexpected.map((rel) => `${rel}:${hits[rel].join(",")}`), [],
    "a new mention of untrusted_input / trust_cleared_at / title_tainted must decide through "
    + "servers/shared/artifact-trust.js's isTainted/isTitleTainted (or be a writer/schema, never a reader). "
    + "Route it through the predicate, or add the file to this test's ALLOWED map with the reason it is "
    + "a writer and not a reader.",
  );
});

test("the allow-list has no stale entries, and every reason says why", () => {
  const hits = columnMentions();
  for (const [rel, entry] of Object.entries(ALLOWED)) {
    assert.ok(hits[rel], `${rel} is allow-listed but mentions none of the columns any more: delete the entry`);
    assert.equal(typeof entry.reason, "string");
    assert.ok(entry.reason.length > 40, `${rel}: the reason is a sentence a reviewer can check`);
  }
});

test("every allow-listed file pins its hit COUNT: a NEW raw read in an already-listed file fails", () => {
  const hits = columnMentions();
  for (const [rel, entry] of Object.entries(ALLOWED)) {
    assert.equal(
      hits[rel].length, entry.count,
      `${rel} mentions the trust columns on ${hits[rel].length} line(s) (${hits[rel].join(", ")}); this test pins ${entry.count}. `
      + "Route the new read through servers/shared/artifact-trust.js (isTainted/isTitleTainted/sessionTaintedOnHost), "
      + "or raise the count here with the reason it is a writer and not a reader.",
    );
  }
});

test("a file allowed as a PREDICATE reader really decides through the shared predicates", () => {
  for (const [rel, entry] of Object.entries(ALLOWED)) {
    if (!entry.predicate) continue;
    const src = read(rel);
    assert.match(
      src, /\b(isTainted|isTitleTainted)\b/,
      `${rel} is allow-listed as a predicate reader but names neither isTainted nor isTitleTainted`,
    );
  }
});

test("a file that decides a ROUND's or a SESSION's trust reads the host ledger too, never the rows alone", () => {
  for (const [rel, entry] of Object.entries(ALLOWED)) {
    if (!entry.ledger) continue;
    assert.match(
      read(rel), /\b(sessionTaintedOnHost|isSessionTaintedOnHost|recordSessionTaint)\b/,
      `${rel} decides a session's trust from bot-writable rows alone; it must OR in the host taint ledger `
      + "(servers/shared/artifact-trust.js sessionTaintedOnHost / artifact-trust-seam.js isSessionTaintedOnHost)",
    );
  }
});

test("the owner's Approve carries the version identity the page SHOWED, from the panel and the viewer", () => {
  // Rev 3: the approve binds what the owner saw. The route must forward it, and both clients must
  // post it — a client that forgets one half is refused (the store requires both when either is sent).
  assert.match(read("bundles/artifacts/panel/routes.js"), /filesSha256: typeof req\.body\?\.filesSha256 === "string"/, "the approve route forwards filesSha256");
  assert.match(read("bundles/artifacts/panel/routes.js"), /contentHash: typeof req\.body\?\.contentHash === "string"/, "the approve route forwards contentHash");
  assert.match(read("bundles/artifacts/panel/routes.js"), /files_sha256: filesDigestOf\(v\.files_json\)/, "the versions list hands the client the manifest digest");
  for (const rel of ["bundles/artifacts/panel/static/panel-client.js", "bundles/artifacts/panel/static/viewer-client.js"]) {
    assert.match(read(rel), /filesSha256:/, `${rel} posts the manifest digest with its approve`);
    assert.match(read(rel), /contentHash:/, `${rel} posts the content hash with its approve`);
  }
});

test("the predicates are the shared rule the bundle re-exports, and a row with no identity is tainted here", async () => {
  const shared = await import("../servers/shared/artifact-trust.js");
  const store = await import("../bundles/artifacts/server/store.js");
  assert.equal(store.isTainted, shared.isTainted);
  assert.equal(store.isTitleTainted, shared.isTitleTainted);
  // This test file runs in the suite's scratch home, which is marked "pre-era" (the DB columns still
  // decide); a row with no artifact id / version / manifest can never be proven clean, so it reads
  // tainted in a home the record decides, and here the columns alone are consulted.
  assert.equal(shared.isTainted({ untrusted_input: 1 }), true);
  assert.equal(shared.isTitleTainted({ title_tainted: 1 }), true);
  assert.equal(shared.isTitleTainted(null), true);
});