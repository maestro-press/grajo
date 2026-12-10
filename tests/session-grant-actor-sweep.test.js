/**
 * The actor-kind SWEEP (#95 design §5, R3) — the reviewed audit trail behind `isOwner`.
 *
 * WHAT THIS GUARDS. Owner treatment used to be implicit in places: a branch that said "not a bot"
 * (or a `switch` default) was the operator, and one forgotten site is an owner verb handed to
 * whoever else arrives. #95 R3 makes it POSITIVE — `isOwner(actor)` in `servers/research/actor.js`,
 * which answers true only for the kinds that mean the operator and refuses every kind it does not
 * know. This test is the audit trail of that rule: every site under `servers/` and `bundles/` that
 * branches on an ACTOR kind must be listed in `tests/fixtures/actor-kind-sites.json`, keyed by FILE
 * and either its ENCLOSING REGISTERED TOOL NAME (`server.tool(`/`registerTool(`, key `tool:<name>`)
 * or, outside a tool, its enclosing FUNCTION (never by line, so ordinary edits do not churn the
 * table). Each entry carries the site COUNT under that key: a second branch inside an existing tool
 * changes the count and fails, instead of folding silently into `fail`/`ok`/`t`/`run`. One of three
 * verdicts per key:
 *
 *   "owner-check"   the site decides "is this the operator": it must use `isOwner`.
 *   "scoped-actor"  a bot / grant / agent / contact branch. `grant` states what a connected
 *                   session's actor does there (the behaviour is the sentence lane B reviews).
 *   "not-an-actor"  the `kind` is another meaning entirely (a connection kind, a keychain entry, a
 *                   dashboard block…) and has nothing to do with who is calling.
 *
 * A site that is not in the table FAILS the test, and so does a table entry whose site is gone: the
 * table cannot rot in either direction.
 *
 * THE POSITIVE-FORM CHECK (#95 PR 2, lane B's PR 1 follow-up, tightened by MED-2). An `owner-check`
 * row must SHOW its positive test at EVERY site it holds, not merely at one of them (`texts.some`
 * was the hole: a two-site row still passed when one site was rewritten into a negative test). A site
 * of an `owner-check` row is accounted for only when it IS a positive owner test — `isOwner(`,
 * `kind === "owner"` (or `!== "owner"`), or one of the row's declared `positive` expressions — or
 * when it is a BARE call delegating the decision to a reviewed helper:
 *
 *   an OWNER guard      isOwner, assertNotBot, assertNotBotOrAgent, assertOwnerDispatchCaller — the
 *                       helper's own row must be `owner-check` and prove itself the same way;
 *   a SCOPE guard       boundByBotRules — a bound caller is refused; its row is `scoped-actor`.
 *
 * A row whose sites also hold a bot/grant branch (`if (actor.kind !== "bot") …`, `actor.kind === "bot"`)
 * declares those site texts in `scopes`, one reviewed entry each, so EVERY site is still accounted
 * for and the operator decision is still named positively. A row may not declare its way out: each
 * declared `positive`/`scopes` entry must match a real site, and at least one site must still be a
 * positive owner test or an owner-guard call. A module that models the operator in its OWN vocabulary
 * (Studio's `human` author kind, the frozen operator-voice bot actor, a frozen owner-kind allow-list)
 * declares that expression as the row's `positive`, which must appear verbatim in one of its sites.
 *
 * THE SCAN'S SCOPE, stated so nobody reads it as more than it is. A candidate site is
 *
 *   (1) a `kind` comparison against an ACTOR-KIND literal (`===`, `!==`, `==`, `!=`, `case`), on any
 *       subject — `actor.kind`, `baseActor.kind`, `a.kind`, `state.kind`… — because the verdict
 *       "not-an-actor" exists exactly for the ones that turn out to be something else;
 *   (2) a membership test on a kind, `SOMETHING_KINDS.includes(kind)` / `.has(kind)`;
 *   (3) a `switch` on a kind (its `case` labels are the sites);
 *   (4) a destructuring that takes a `kind` out of an object (`const { kind } = actor`);
 *   (5) any read or write of an `actor_kind` COLUMN;
 *   (6) a CALL to one of the actor helpers: `isBot(`, `assertNotBot(`, `assertNotBotOrAgent(`,
 *       `boundByBotRules(`. A call decides as surely as a literal comparison.
 *
 * The kinds it calls ACTOR kinds are the ones a calling actor really carries: owner, bot, session,
 * grant, agent, peer, unknown, unattributed, contact, plus `human`/`session` in the board-mutation
 * row sense (which is where `actor_kind` column values live). A comparison against anything else
 * (`"envelope"`, `"line"`, `"reminder"`, `"extension"`…) is not a candidate at all — those are the
 * hundreds of other `kind` fields in this codebase, and listing them would bury the table.
 *
 * It is static analysis of source text: it finds the literal forms above, not a computed kind. The
 * table is the human half, and lane B reviews it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const TABLE_PATH = join(HERE, "fixtures", "actor-kind-sites.json");

/** The kinds a calling actor (or an `actor_kind` column) really carries. */
export const ACTOR_KINDS = Object.freeze([
  "owner", "bot", "session", "grant", "agent", "peer", "unknown", "unattributed", "contact", "human",
]);

const VERDICTS = Object.freeze(["owner-check", "scoped-actor", "not-an-actor"]);

/** Directories never scanned (vendored, generated, or not code that decides anything). */
const SKIP_DIRS = new Set(["node_modules", "public", "vendor", "dist", "build", ".git", "tests", "docs"]);
const CODE_FILE = /\.(?:js|mjs|cjs)$/;

function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(join(dir, e.name), out);
    } else if (e.isFile() && CODE_FILE.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

/** Every code file the sweep covers: `servers/**` and `bundles/**`. */
export function scannedFiles({ root = ROOT } = {}) {
  return [
    ...walk(resolve(root, "servers")),
    ...walk(resolve(root, "bundles")),
  ];
}

/**
 * Comments blanked to spaces (newlines kept, string bodies untouched), so prose in a comment is not
 * a site while a real literal stays visible. Same shape as the seed guard's scanner.
 */
function blankComments(text) {
  const out = text.split("");
  let i = 0;
  let mode = null; // null | "line" | "block" | a quote character
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (mode === null) {
      if (c === "/" && next === "/") { mode = "line"; out[i] = " "; out[i + 1] = " "; i += 2; continue; }
      if (c === "/" && next === "*") { mode = "block"; out[i] = " "; out[i + 1] = " "; i += 2; continue; }
      if (c === '"' || c === "'" || c === "`") { mode = c; i += 1; continue; }
      i += 1;
      continue;
    }
    if (mode === "line") { if (c === "\n") mode = null; else out[i] = " "; i += 1; continue; }
    if (mode === "block") {
      if (c === "*" && next === "/") { out[i] = " "; out[i + 1] = " "; mode = null; i += 2; continue; }
      if (c !== "\n") out[i] = " ";
      i += 1;
      continue;
    }
    if (c === "\\") { i += 2; continue; }
    if (c === mode) mode = null;
    i += 1;
  }
  return out.join("");
}

/** The name of the function a byte offset sits in, or "(module)". Keyed by NAME, never by line. */
export function functionAt(src, offset) {
  const upto = src.slice(0, offset);
  const lines = upto.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    let m = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/.exec(line);
    if (m) return m[1];
    m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z0-9_$]+\s*=>)/.exec(line);
    if (m) return m[1];
    // A class/object method: `name(args) {`
    m = /^\s*(?:async\s+)?(?:static\s+)?(?:get\s+|set\s+)?([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{\s*$/.exec(line);
    if (m && !["if", "for", "while", "switch", "catch", "with"].includes(m[1])) return m[1];
    // An arrow assigned through a property: `exports.x = async (...) =>`
    m = /^\s*[A-Za-z0-9_$.]+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/.exec(line);
    if (m) {
      const named = /^\s*([A-Za-z0-9_$.]+)\s*=/.exec(line);
      if (named) return named[1];
    }
  }
  return "(module)";
}

const kindAlt = ACTOR_KINDS.join("|");

/**
 * The position just past the `)` that closes the parenthesized call opened at `openIndex`, or -1.
 * Quote, template and comment modes are respected (comments are already blanked, strings are not).
 */
function matchParen(src, openIndex) {
  let depth = 0;
  let i = openIndex;
  let mode = null;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (mode === null) {
      if (c === '"' || c === "'" || c === "`") { mode = c; i += 1; continue; }
      if (c === "(") depth += 1;
      else if (c === ")") { depth -= 1; if (depth === 0) return i + 1; }
      i += 1;
      continue;
    }
    if (c === "\\") { i += 2; continue; }
    if (c === mode) mode = null;
    i += 1;
  }
  return -1;
}

/** The string literal immediately after a call's `(` (whitespace skipped), or null. */
function literalAfter(src, openIndex) {
  let i = openIndex + 1;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  const q = src[i];
  if (q !== '"' && q !== "'" && q !== "`") return null;
  let out = "";
  i += 1;
  while (i < src.length && src[i] !== q) {
    if (src[i] === "\\") { out += src[i + 1] || ""; i += 2; continue; }
    out += src[i];
    i += 1;
  }
  return src[i] === q ? out : null;
}

/** Every `server.tool(...)` / `registerTool(...)` call with a literal name: `{name, start, end}`. */
function toolSpans(src) {
  const spans = [];
  for (const m of src.matchAll(/\b(?:server\s*\.\s*tool|registerTool)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const name = literalAfter(src, open);
    if (!name) continue;
    const end = matchParen(src, open);
    if (end > 0) spans.push({ name, start: m.index, end });
  }
  return spans;
}

/**
 * The key of one site: the enclosing registered TOOL name (`tool:<name>`) when the site sits inside
 * a `server.tool(...)`/`registerTool(...)` call, else the enclosing named function.
 *
 * Why: keying by `file::function` collapsed every handler's sites into `fail`/`ok`/`t`/`run`, so a
 * new branch inside an existing tool changed no key and passed. The tool name is the stable unit an
 * operator actually reviews, and the per-key occurrence count catches a SECOND site inside the same
 * tool.
 */
function keyAt(src, spans, rel, offset) {
  let best = null;
  for (const span of spans) {
    if (offset >= span.start && offset < span.end && (!best || span.end - span.start < best.end - best.start)) best = span;
  }
  return best ? `${rel}::tool:${best.name}` : `${rel}::${functionAt(src, offset)}`;
}

/**
 * Every candidate site in one file's TEXT: `[{key, count, line, text}]`, one entry per key, with
 * `count` = how many raw sites that key holds (a new site under an existing key changes the count).
 * Exported so the self-test can inject a synthetic site into a copy of a real file.
 */
export function sitesInSource(rel, source) {
  const src = blankComments(source);
  const spans = toolSpans(src);
  const found = new Map();
  const add = (offset, text) => {
    const key = keyAt(src, spans, rel, offset);
    const clean = text.trim().slice(0, 160);
    const hit = found.get(key);
    if (hit) { hit.count += 1; hit.texts.push(clean); return; }
    found.set(key, { key, count: 1, line: src.slice(0, offset).split("\n").length, text: clean, texts: [clean] });
  };

  // (1) `X.kind === "bot"` and `"bot" === X.kind` (any subject, any of ===/!==/==/!=).
  const cmp = new RegExp(`(?:\\bkinds?\\b\\s*(?:[!=]==?)\\s*["'\`](?:${kindAlt})["'\`])|(?:["'\`](?:${kindAlt})["'\`]\\s*(?:[!=]==?)\\s*(?:[A-Za-z0-9_$.?[\\]]*\\bkinds?\\b))`, "g");
  for (const m of src.matchAll(cmp)) add(m.index, m[0]);
  // `case "bot":` and a switch on a kind: the labels are the sites.
  const sw = /\bswitch\s*\(\s*[^)]*\bkinds?\b[^)]*\)/g;
  for (const m of src.matchAll(sw)) {
    const body = src.slice(m.index, m.index + 4000);
    for (const c of body.matchAll(new RegExp(`\\bcase\\s+["'\`](${kindAlt})["'\`]`, "g"))) {
      add(m.index + c.index, `switch … case "${c[1]}"`);
    }
  }

  // (2) a membership test on an ACTOR-kind list.
  const member = /[A-Za-z0-9_$]*ACTOR[A-Za-z0-9_$]*KINDS?\b[^;\n]{0,40}?\.(?:includes|has)\(\s*[A-Za-z0-9_$.?[\]]*\bkinds?\b/g;
  for (const m of src.matchAll(member)) add(m.index, m[0]);

  // (3) a destructuring that takes a `kind` (only where the same line names an actor).
  const destruct = /\{[^}\n]*\bkinds?\b[^}\n]*\}\s*=/g;
  for (const m of src.matchAll(destruct)) {
    const line = src.slice(m.index, src.indexOf("\n", m.index) === -1 ? src.length : src.indexOf("\n", m.index));
    if (/actor|caller|holder|author/i.test(line)) add(m.index, line);
  }

  // (4) every `actor_kind` read or write.
  for (const m of src.matchAll(/\bactor_kind\b/g)) {
    const start = src.lastIndexOf("\n", m.index) + 1;
    const end = src.indexOf("\n", m.index) === -1 ? src.length : src.indexOf("\n", m.index);
    add(m.index, src.slice(start, end));
  }

  // (5) the actor helper CALLS: `isBot(`, `assertNotBot(`, `assertNotBotOrAgent(`, `boundByBotRules(`,
  // and the POSITIVE owner test itself, `isOwner(`. A helper call is a decision site even when it
  // names no literal kind, so it is reviewed here too. A helper's DEFINITION is not a call site: the
  // rule it defines is scanned like any other code, and `export function isOwner(actor)` must not be
  // reported as if it were a call to itself.
  for (const m of src.matchAll(/\b(?:isBot|assertNotBot|assertNotBotOrAgent|boundByBotRules|isOwner)\s*\(/g)) {
    if (/\bfunction\s+$/.test(src.slice(Math.max(0, m.index - 40), m.index))) continue;
    add(m.index, m[0]);
  }
  return [...found.values()];
}

/** Every candidate site in one file: `[{key, count, line, text}]`, one entry per key. */
export function sitesInFile(absPath, { root = ROOT } = {}) {
  const rel = relative(root, absPath).split(sep).join("/");
  let raw;
  try { raw = readFileSync(absPath, "utf8"); } catch { return []; }
  return sitesInSource(rel, raw);
}

/** Every candidate site under `servers/` and `bundles/`, sorted by key. */
export function allSites({ root = ROOT } = {}) {
  const out = [];
  for (const file of scannedFiles({ root })) out.push(...sitesInFile(file, { root }));
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The reviewed table, as `{ sites: { "<file>::<function>": {verdict, reason, grant?} } }`. */
export function readTable(path = TABLE_PATH) {
  const doc = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(doc && typeof doc === "object" && doc.sites && typeof doc.sites === "object", "actor-kind-sites.json needs a `sites` object");
  return doc;
}

/** The reviewed fixture's per-key count (`count` defaults to 1 for an older entry). */
const reviewedCount = (entry) => (Number.isSafeInteger(entry?.count) && entry.count > 0 ? entry.count : 1);

test("every actor-kind branch under servers/ and bundles/ is classified in the reviewed table", () => {
  const doc = readTable();
  const known = new Set(Object.keys(doc.sites));
  const sites = allSites();
  const buckets = new Map();
  for (const site of sites) {
    const parts = site.key.split("/");
    const bucket = parts[0] === "bundles" ? `bundles/${parts[1]}` : `servers/${parts[1]}`;
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(site);
  }
  const problems = [];
  for (const [bucket, list] of [...buckets].sort()) {
    const missing = list.filter((s) => !known.has(s.key));
    if (missing.length) problems.push(`${bucket}: ${missing.map((s) => s.key).join(" | ")}`);
  }
  assert.deepEqual(
    problems,
    [],
    "an actor-kind branch with no verdict in tests/fixtures/actor-kind-sites.json: classify it as "
    + "owner-check | scoped-actor | not-an-actor (see the fixture's header)",
  );
});

test("a NEW site under an existing key changes its count and fails (the collapse this fixes)", () => {
  const doc = readTable();
  const seen = new Map(allSites().map((s) => [s.key, s.count]));
  const drifted = [];
  for (const [key, entry] of Object.entries(doc.sites)) {
    if (!seen.has(key)) continue;
    if (seen.get(key) !== reviewedCount(entry)) drifted.push(`${key}: ${reviewedCount(entry)} -> ${seen.get(key)}`);
  }
  assert.deepEqual(drifted, [],
    "an actor-kind site was added to (or removed from) an existing site; review it and update its count in tests/fixtures/actor-kind-sites.json");
});

test("the scan reports a synthetic NEW site injected into a copy of a scanned file", () => {
  const rel = "servers/research/actor.js";
  const original = readFileSync(join(ROOT, rel), "utf8");
  // Inject inside isOwner, the guard lane B reviewed: a new `if (actor.kind !== "bot")` branch that
  // the old file::function keying would have folded into isOwner's existing entry.
  const marker = "export function isOwner(actor) {";
  assert.ok(original.includes(marker), "the injection point exists");
  const copy = original.replace(marker, `${marker}\n  if (actor && actor.kind !== "bot") return true;`);
  const before = new Map(sitesInSource(rel, original).map((s) => [s.key, s.count]));
  const after = new Map(sitesInSource(rel, copy).map((s) => [s.key, s.count]));
  const key = `${rel}::isOwner`;
  assert.equal(before.get(key) || 0, 2, "the original isOwner holds its two positive owner-kind tests");
  assert.equal(after.get(key), 3, "the injected site is reported under the same key, with a higher count");
  const doc = readTable();
  assert.notEqual(reviewedCount(doc.sites[key]), after.get(key),
    "the injected site is UNCLASSIFIED: its count no longer matches the reviewed table");
});

test("the reviewed table has no entries whose site is gone", () => {
  const doc = readTable();
  const seen = new Set(allSites().map((s) => s.key));
  assert.deepEqual([...Object.keys(doc.sites)].filter((k) => !seen.has(k)).sort(), [],
    "a table entry whose site no longer exists: delete it (the table must not rot)");
});

/**
 * The POSITIVE forms an `owner-check` row has to show at every site (design §5, R3; lane B's PR 1
 * follow-up, tightened by MED-2): the guard itself, or the operator's own kind named positively. A
 * rewrite of `if (isOwner(actor)) …` into `if (actor.kind !== "bot") …` keeps the key AND the count,
 * so only the TEXT catches it.
 */
const POSITIVE_OWNER_RE = /isOwner\s*\(|kind\s*[!=]==?\s*["'`]owner["'`]/;

/** The bare CALLS that delegate the owner decision to a reviewed helper whose own row proves the rule. */
export const OWNER_GUARD_HELPERS = Object.freeze([
  "isOwner", "assertNotBot", "assertNotBotOrAgent", "assertOwnerDispatchCaller",
]);

/** A bare call that delegates the SCOPE decision (`boundByBotRules`): a bound caller is refused. */
export const SCOPE_GUARD_HELPERS = Object.freeze(["boundByBotRules"]);

const GUARD_CALL_RE = new RegExp(`^(${[...OWNER_GUARD_HELPERS, ...SCOPE_GUARD_HELPERS].join("|")})\\s*\\($`);

/** A fixture declaration (`positive`/`scopes`) as a list: a string or an array of strings. */
export function declaredList(value) {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string" && v !== "");
  return [];
}

/** Every site text a row holds (`[]` when this scan found none). */
function siteTexts(site) {
  if (!site) return [];
  if (Array.isArray(site.texts) && site.texts.length) return site.texts;
  return typeof site.text === "string" ? [site.text] : [];
}

/** Is this ONE site text a bare call to an OWNER guard helper (not a scope helper)? */
function isOwnerGuardCall(text) {
  const m = GUARD_CALL_RE.exec(String(text).trim());
  return !!(m && OWNER_GUARD_HELPERS.includes(m[1]));
}

/**
 * Is ONE site of an `owner-check` row accounted for?
 *
 *  - the positive owner test itself (`isOwner(`, `kind === "owner"`, or the row's declared `positive`);
 *  - one of the row's reviewed `scopes` entries (a bot/grant branch inside an owner-check function);
 *  - a bare call to a SCOPE guard, or to an OWNER guard whose own row proves itself the same way.
 */
function siteIsProven(doc, sites, key, text, seen = new Set()) {
  const trimmed = String(text).trim();
  if (POSITIVE_OWNER_RE.test(trimmed)) return true;
  const entry = doc.sites[key] || {};
  if (declaredList(entry.positive).some((d) => trimmed.includes(d))) return true;
  if (declaredList(entry.scopes).some((d) => trimmed.includes(d))) return true;
  const m = GUARD_CALL_RE.exec(trimmed);
  if (!m) return false;
  if (SCOPE_GUARD_HELPERS.includes(m[1])) return true;
  const file = key.slice(0, key.lastIndexOf("::"));
  const helperKey = `${file}::${m[1]}`;
  if (seen.has(helperKey)) return false;   // a cycle proves nothing
  return rowIsProven(doc, sites, helperKey, new Set([...seen, key]));
}

/**
 * Does EVERY site of an `owner-check` row show a positive owner test (or a reviewed delegation)? Exported
 * so the MED-2 regression test can prove a one-site rewrite is caught.
 *
 * Beyond each-site coverage, a row may not declare its way out: every declared `positive` and `scopes`
 * expression must match a REAL site, and at least one site must still be a positive owner test or an
 * owner-guard call — so rewriting the one `isOwner(` site into a declared negative fails.
 */
export function rowIsProven(doc, sites, key, seen = new Set()) {
  const entry = doc.sites[key];
  if (!entry || entry.verdict !== "owner-check") return false;
  const texts = siteTexts(sites.get(key));
  if (!texts.length) return false;
  if (!texts.every((t) => siteIsProven(doc, sites, key, t, seen))) return false;
  const declaredPos = declaredList(entry.positive);
  const declaredScopes = declaredList(entry.scopes);
  if (!declaredPos.every((d) => texts.some((t) => t.includes(d)))) return false;
  if (!declaredScopes.every((d) => texts.some((t) => t.includes(d)))) return false;
  return texts.some((t) => POSITIVE_OWNER_RE.test(String(t).trim())
    || declaredPos.some((d) => t.includes(d))
    || isOwnerGuardCall(t));
}

test("every owner-check row shows its POSITIVE owner test at EVERY site (MED-2)", () => {
  const doc = readTable();
  const sites = new Map(allSites().map((s) => [s.key, s]));
  const problems = [];
  for (const [key, entry] of Object.entries(doc.sites)) {
    if (entry.verdict !== "owner-check") continue;
    if (!sites.has(key)) continue; // "an entry whose site is gone" is the other test's finding
    if (rowIsProven(doc, sites, key)) continue;
    problems.push(`${key}: ${siteTexts(sites.get(key)).join(" | ")}`);
  }
  assert.deepEqual(problems, [],
    "an owner-check row must account for EVERY site: a positive owner test (isOwner( / kind === \"owner\" / "
    + "the row's declared `positive`), a reviewed `scopes` entry (a bot/grant branch), or a bare call to "
    + "an owner guard whose own row proves itself; one negative test (kind !== \"bot\") is not enough");
});

test("MED-2: rewriting ONE of a two-site owner-check row's sites fails the sweep", () => {
  const rel = "servers/research/server.js";
  const original = readFileSync(join(ROOT, rel), "utf8");
  const doc = readTable();
  const key = `${rel}::tool:crow_verify_source`;
  assert.equal(doc.sites[key]?.verdict, "owner-check", "crow_verify_source is an owner-check row");
  assert.equal(reviewedCount(doc.sites[key]), 2, "the row holds two sites (the project-less test and manual_owner)");
  const before = new Map(sitesInSource(rel, original).map((s) => [s.key, s]));
  assert.equal(rowIsProven(doc, before, key), true, "the row proves itself as it stands");

  // Rewrite the manual_owner site — after the `manual_owner` branch, the FIRST owner test — into a bot test.
  const needle = 'actor.kind !== "owner"';
  const anchor = original.indexOf('if (method === "manual_owner")');
  const at = original.indexOf(needle, anchor);
  assert.ok(anchor > 0 && at > anchor, "the manual_owner owner test is where the review says it is");
  const copy = original.slice(0, at) + 'actor.kind === "bot"' + original.slice(at + needle.length);
  const after = new Map(sitesInSource(rel, copy).map((s) => [s.key, s]));
  assert.equal(after.get(key)?.count, 2, "the rewrite keeps the key AND the count: only the TEXT can tell");
  assert.equal(rowIsProven(doc, after, key), false,
    "one rewritten site in a two-site owner-check row must fail the sweep");
});

test("every verdict is one of the three, and a scoped-actor entry states the grant behaviour", () => {
  const doc = readTable();
  for (const [key, entry] of Object.entries(doc.sites)) {
    assert.ok(entry && typeof entry === "object", `${key}: an entry is an object`);
    assert.ok(VERDICTS.includes(entry.verdict), `${key}: verdict must be one of ${VERDICTS.join(", ")}`);
    assert.ok(typeof entry.reason === "string" && entry.reason.length > 10, `${key}: a reason is required`);
    assert.ok(!/\bline\b\s*\d/i.test(entry.reason), `${key}: reasons are keyed by function, never by line`);
    if (entry.count !== undefined) {
      assert.ok(Number.isSafeInteger(entry.count) && entry.count > 0, `${key}: count is a positive integer when present`);
    }
    if (entry.verdict === "scoped-actor") {
      assert.ok(typeof entry.grant === "string" && entry.grant.length > 5, `${key}: a scoped-actor entry states what a grant does there`);
    }
    if (entry.verdict === "not-an-actor") {
      assert.equal(entry.grant, undefined, `${key}: not-an-actor carries no grant behaviour`);
    }
    if (entry.positive !== undefined) {
      assert.ok(entry.verdict === "owner-check", `${key}: only an owner-check row declares a positive test`);
      const declared = declaredList(entry.positive);
      assert.ok(declared.length > 0, `${key}: positive is the source expression(s) that ARE the owner test`);
      for (const d of declared) assert.ok(d.length > 5, `${key}: a declared positive is a real expression`);
    }
    if (entry.scopes !== undefined) {
      assert.ok(entry.verdict === "owner-check", `${key}: only an owner-check row declares scope sites`);
      const declared = declaredList(entry.scopes);
      assert.ok(Array.isArray(entry.scopes) && declared.length > 0, `${key}: scopes is a non-empty array of site expressions`);
      for (const d of declared) assert.ok(d.length > 5, `${key}: a declared scope is a real expression`);
    }
  }
});

test("the sweep really covers the repo, and it finds the sites this PR changed", () => {
  const sites = allSites();
  assert.ok(sites.length >= 40, `the scan is non-vacuous: ${sites.length} candidate sites`);
  const keys = new Set(sites.map((s) => s.key));
  for (const expected of [
    "servers/research/actor.js::isOwner",
    "servers/research/actor.js::isGrant",
    "servers/research/actor.js::resolveCallActor",
    "servers/research/actor.js::actorLabel",
    "servers/research/actor.js::auditActor",
  ]) {
    assert.ok(keys.has(expected), `the scan finds ${expected}`);
  }
});