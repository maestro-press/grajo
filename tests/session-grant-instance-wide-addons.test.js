/**
 * #95 PR 2 — ADD-ONS THAT REACH THE WHOLE INSTANCE: GRANTED, WITH A WARNING (fix round 2).
 *
 * The per-grant router hands a granted server the GRANT actor. Crow's own servers read it; an installed
 * add-on largely does NOT: its server opens this instance's `crow.db` (or `tasks.db`), or the owner's
 * own account for that service, at the WHOLE-INSTANCE level, and never looks at who is calling. A
 * ticked instance-wide add-on lends the session the owner's whole add-on, across every project.
 *
 * THE OWNER'S DECISION (#95 PR 2, fix round 2): that tick is ALLOWED — the add-on is granted like any
 * other server — and it WARNS, once per ticked listed add-on, in `instanceWideWarning`'s exact words,
 * naming the add-on by its manifest name. So:
 *
 *   - `issueSessionGrant` records a listed id like any other server and returns `warnings`;
 *   - `grantServersUsable` (and so the per-grant router) applies the install stamp and nothing else;
 *   - `scripts/cli/session-grant.mjs issue` prints those lines BEFORE the token, and the rejected
 *     `SERVERS_NOTE` line is gone entirely.
 *
 * FIX ROUND 3 inverted the DEFAULT: only a `GRANT_AWARE_ADDONS` id is silent, and every other ticked
 * id warns (an instance-wide one in `instanceWideWarning`'s words, anything else in `accountWarning`'s
 * — `tests/session-grant-account-warnings.test.js` pins the second line). So the ordinary `trello`
 * ticks below now carry an account warning too; the instance-wide lines are unchanged to the byte.
 *
 * And a REVIEW GATE: this test fails when a bundle whose `server/` imports the database client is on
 * neither `GRANT_INSTANCE_WIDE_ADDONS` nor the reviewed `GRANT_AWARE_ADDONS` list — a new add-on cannot
 * slip in unreviewed, and the warning can never be skipped for it (lane B: "so a new add-on cannot slip
 * in unreviewed").
 *
 * THE SCAN'S LIMIT, stated so nobody reads it as more than it is: it looks for the database client in a
 * bundle's own `server/` TREE — the module specifier `servers/db.js`, `createDbClient`, `@libsql/client`,
 * `CROW_DB_PATH`, `CROW_TASKS_DB_PATH` — with comments blanked and `app-root.js` (which only LOCATES the
 * repo root) skipped. A server that opens the database through some other crate or a computed path is
 * not found by it.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const BUNDLES = join(ROOT, "bundles");

const { ensureKey, forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const grants = await import("../servers/shared/session-grants.js");
const routerDoor = await import("../servers/gateway/session-grant-router.js");
const cli = await import("../scripts/cli/session-grant.mjs");

const HOME = mkdtempSync(join(tmpdir(), "crow-grant-instance-wide-"));
const ENV = { CROW_HOME: HOME };
const SECRETS = join(HOME, "secrets");
const PROJECT = { id: 9, uuid: "99999999-8888-7777-6666-555555555555", slug: "capstone" };

before(() => {
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  ensureKey({ crowHome: HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
});

after(() => {
  forgetTokenMacKey();
  grants.forgetSessionGrantCache();
  rmSync(HOME, { recursive: true, force: true });
});

/** A db-shaped stub: the project triple, and any INSERT (the audit rows) as a no-op. */
function fakeDb() {
  return {
    async execute(query) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const params = (query && typeof query === "object" ? query.args : []) || [];
      if (/FROM\s+project_spaces/i.test(text)) {
        const row = text.includes("slug = ?")
          ? (String(params[0]) === PROJECT.slug ? PROJECT : null)
          : (Number(params[0]) === PROJECT.id ? PROJECT : null);
        return { rows: row ? [{ id: row.id, uuid: row.uuid, slug: row.slug }] : [] };
      }
      return { rows: [], rowsAffected: 1 };
    },
    close() {},
  };
}

/** A capture for the CLI's streams. */
function sink() {
  let text = "";
  return { write: (s) => { text += s; return true; }, get text() { return text; } };
}

async function runCli(argv) {
  const stdout = sink();
  const stderr = sink();
  const code = await cli.main({ argv, stdout, stderr, env: ENV, createDb: fakeDb, procRoot: "/proc", dbPath: null });
  return { code, out: stdout.text, err: stderr.text };
}

// ---- the review gate's scan -------------------------------------------------

/** Comments blanked to spaces (newlines kept, string bodies untouched), so prose is not a finding. */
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

/** Every `.js` file under one bundle's `server/` tree (its `app-root.js` excluded). */
function serverFiles(bundleId) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.isFile() && e.name.endsWith(".js") && e.name !== "app-root.js") out.push(join(dir, e.name));
    }
  };
  walk(join(BUNDLES, bundleId, "server"));
  return out;
}

/** The markers of "this server opens Crow's database". */
const DB_CLIENT_MARKERS = Object.freeze([
  /["'`]servers\/db\.js["'`]/,
  /\bcreateDbClient\b/,
  /["'`]@libsql\/client["'`]/,
  /\bCROW_DB_PATH\b/,
  /\bCROW_TASKS_DB_PATH\b/,
]);

/** Does this bundle's `server/` tree import / open the database client? */
export function importsDatabaseClient(bundleId) {
  for (const file of serverFiles(bundleId)) {
    let raw;
    try { raw = readFileSync(file, "utf8"); } catch { continue; }
    const text = blankComments(raw);
    if (DB_CLIENT_MARKERS.some((re) => re.test(text))) return true;
  }
  return false;
}

/** Every bundle id in the repo that has a manifest. */
function allBundleIds() {
  return readdirSync(BUNDLES, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(BUNDLES, e.name, "manifest.json")))
    .map((e) => e.name)
    .sort();
}

// ---- the tests -------------------------------------------------------------

test("MED-1c: the list and its reasons are frozen, real add-ons, and disjoint from the grant-aware list", () => {
  const ids = grants.GRANT_INSTANCE_WIDE_ADDONS;
  assert.equal(Object.isFrozen(ids), true, "the list is code-held, not a setting");
  assert.equal(Object.isFrozen(grants.GRANT_AWARE_ADDONS), true, "and so is the grant-aware list");
  assert.ok(ids.length >= 20, `a real inventory (${ids.length} ids)`);
  assert.equal(new Set(ids).size, ids.length, "no duplicate ids");

  const bundles = new Set(allBundleIds());
  const aware = new Set(grants.GRANT_AWARE_ADDONS);
  for (const id of ids) {
    assert.equal(bundles.has(id), true, `${id} names a real bundle directory`);
    const why = grants.instanceWideAddonReason(id);
    assert.equal(typeof why, "string", `${id} states why in one line`);
    assert.ok(why.length > 10, `${id}'s reason is a sentence`);
    assert.equal(aware.has(id), false, `${id} is not also on the grant-aware list`);
    assert.equal(grants.isGrantInstanceWideAddon(id), true);
  }
  for (const id of grants.GRANT_AWARE_ADDONS) assert.equal(bundles.has(id), true, `${id} names a real bundle directory`);
  assert.equal(grants.isGrantInstanceWideAddon("trello"), false, "an ordinary outside add-on is not on the list");
  assert.equal(grants.isGrantAwareAddon("trello"), false, "nor is it grant-aware, so its tick warns");
});

test("MED-1c: a bundle whose server imports the database client must be reviewed on ONE of the two lists", () => {
  const instanceWide = new Set(grants.GRANT_INSTANCE_WIDE_ADDONS);
  const aware = new Set(grants.GRANT_AWARE_ADDONS);
  const dbBundles = allBundleIds().filter((id) => importsDatabaseClient(id));
  assert.ok(dbBundles.length >= 15, `the scan is non-vacuous (${dbBundles.length} bundles open the database)`);
  // The add-ons lane B named are all found by the scan (bar google-workspace, which has no database).
  for (const named of ["knowledge-base", "data-dashboard", "media", "maker-lab", "campaigns", "iptv"]) {
    assert.ok(dbBundles.includes(named), `the scan finds ${named}`);
  }
  const unreviewed = dbBundles.filter((id) => !instanceWide.has(id) && !aware.has(id));
  assert.deepEqual(unreviewed, [],
    "a bundle whose server imports the database client is on neither GRANT_INSTANCE_WIDE_ADDONS nor "
    + "GRANT_AWARE_ADDONS: review whether it reads the caller's actor (and scope a grant) or reaches "
    + "the whole instance (and warn the operator), then add it to the right list in "
    + "servers/shared/session-grants.js");
  // And the grant-aware reviews are ones the scan actually covers (artifacts gets its db injected).
  for (const id of ["studio", "workspace"]) assert.ok(dbBundles.includes(id), `${id} is in the scan`);
});

test("fix round 2: a listed add-on is a USABLE grant server — `grantServersUsable` never drops it", () => {
  const stamp = "2026-01-02T03:04:05.000Z";
  const stamps = { "knowledge-base": stamp, trello: stamp, media: stamp, "google-workspace": stamp };
  assert.deepEqual(grants.grantServersUsable({ servers: [{ id: "trello", installed_at: stamp }] }, stamps),
    [{ id: "trello", installed_at: stamp }], "an ordinary server is unaffected");
  // THE DECISION: the list no longer removes anything. Every recorded id whose stamp matches stays.
  assert.deepEqual(grants.grantServersUsable({
    servers: [
      { id: "knowledge-base", installed_at: stamp },
      { id: "media", installed_at: stamp },
      { id: "trello", installed_at: stamp },
    ],
  }, stamps), [
    { id: "knowledge-base", installed_at: stamp },
    { id: "media", installed_at: stamp },
    { id: "trello", installed_at: stamp },
  ], "a listed id is kept, exactly like an ordinary server");
  assert.deepEqual(grants.grantServersUsable({ servers: [{ id: "google-workspace", installed_at: stamp }] },
    stamps), [{ id: "google-workspace", installed_at: stamp }],
  "and a listed id with no database at all is kept the same way");
  // The install-stamp rule is untouched: a re-installed id still loses its old grant.
  assert.deepEqual(grants.grantServersUsable({ servers: [{ id: "knowledge-base", installed_at: "older" }] }, stamps),
    [], "an install-stamp mismatch still refuses that server only");
});

test("fix round 2: the per-grant router SERVES a listed add-on a grant names", () => {
  const stamp = "2026-01-02T03:04:05.000Z";
  const stamped = { "knowledge-base": stamp, trello: stamp };
  const ids = routerDoor.usableGrantServerIds(
    [{ id: "trello", installed_at: stamp }, { id: "knowledge-base", installed_at: stamp }],
    () => stamped,
  );
  assert.deepEqual([...ids].sort(), ["knowledge-base", "trello"],
    "the router's own usable-server rule keeps the listed id (no special case left)");
  const hub = new Map([
    ["knowledge-base", {
      status: "connected",
      isAddon: true,
      tools: [{ name: "kb_search", description: "search the base", inputSchema: { type: "object", properties: {} } }],
      client: { callTool: async () => ({ content: [{ type: "text", text: "ok" }] }) },
    }],
    ["calendar", {
      status: "connected",
      isAddon: true,
      tools: [{ name: "calendar_list_events", description: "events", inputSchema: { type: "object", properties: {} } }],
      client: { callTool: async () => ({ content: [] }) },
    }],
  ]);
  assert.deepEqual(routerDoor.grantedEntries(hub, ids).map(([id]) => id), ["knowledge-base"],
    "the entry filter keeps it, and still refuses the server the grant does not name");
});

test("fix round 2: issuing with a listed add-on SUCCEEDS and returns the warning with its display name", async () => {
  grants.forgetSessionGrantIssueRate();
  const db = fakeDb();
  const project = await grants.activeProjectBySlug(db, PROJECT.slug);
  assert.equal(project.ok, true);
  const stamp = "2026-01-02T03:04:05.000Z";
  const issued = await grants.issueSessionGrant({
    db, project: project.project, doors: ["memory", "projects", "router"], holder: "local",
    label: "capstone session", createdVia: "cli", at: Date.now(),
    servers: [
      { id: "trello", installed_at: stamp },
      { id: "knowledge-base", installed_at: stamp },
      { id: "media", installed_at: stamp },
    ],
    crowHome: HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  assert.deepEqual(issued.grant.servers, [
    { id: "trello", installed_at: stamp },
    { id: "knowledge-base", installed_at: stamp },
    { id: "media", installed_at: stamp },
  ], "the listed ids are RECORDED like any other server");
  assert.deepEqual(issued.warnings, [
    grants.accountWarning("Trello"),
    grants.instanceWideWarning("Knowledge Base"),
    grants.instanceWideWarning("Media Hub"),
  ], "one line per ticked add-on that is not grant-aware, in the caller's order, with the manifest's display name");
  // It is a REAL grant: stored, and the token admits.
  const stored = grants.listSessionGrants({ crowHome: HOME }).grants.find((g) => g.id === issued.grant.id);
  assert.ok(stored, "the grant is in the store");
  assert.deepEqual(stored.servers.map((s) => s.id), ["trello", "knowledge-base", "media"]);
  assert.equal(grants.findSessionGrantByToken(issued.token, { crowHome: HOME }).ok, true, "the token admits");
  // A ticked add-on that is not grant-aware warns even when it is ordinary (fix round 3: the default).
  grants.forgetSessionGrantIssueRate();
  const plain = await grants.issueSessionGrant({
    db, project: project.project, doors: ["memory", "projects", "router"], holder: "local",
    label: "capstone session ok", createdVia: "cli", at: Date.now(),
    servers: [{ id: "trello", installed_at: stamp }],
    crowHome: HOME,
  });
  assert.equal(plain.ok, true, plain.reason);
  assert.deepEqual(plain.warnings, [grants.accountWarning("Trello")],
    "an ordinary account add-on is a tick that warns, never a silent one");
});

test("fix round 2: the warning's exact words are pinned, and the name comes from the manifest", () => {
  // THE TEXT, verbatim (the dashboard's issue dialog in PR 3 reuses this same function).
  assert.equal(grants.instanceWideWarning("Knowledge Base"),
    "Warning: Knowledge Base can read and change data in ALL your projects, not just this one. "
    + "Tick it only if you trust this session with everything.");
  assert.equal(grants.GRANT_INSTANCE_WIDE_ADDONS.includes("knowledge-base"), true);
  // The display name is the manifest's `name`...
  assert.equal(grants.addonDisplayName("knowledge-base", { crowHome: HOME }), "Knowledge Base");
  // ...the INSTALLED copy's manifest wins when it differs...
  const other = mkdtempSync(join(tmpdir(), "crow-installed-name-"));
  try {
    mkdirSync(join(other, "bundles", "knowledge-base"), { recursive: true });
    writeFileSync(join(other, "bundles", "knowledge-base", "manifest.json"),
      JSON.stringify({ name: "Knowledge Base (installed)" }));
    assert.equal(grants.addonDisplayName("knowledge-base", { crowHome: other }), "Knowledge Base (installed)");
    assert.deepEqual(grants.sessionGrantWarnings(["knowledge-base"], { crowHome: other }),
      [grants.instanceWideWarning("Knowledge Base (installed)")]);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
  // ...and an id whose manifest cannot be read falls back to the id.
  assert.equal(grants.addonDisplayName("no-such-addon-anywhere", { crowHome: HOME }), "no-such-addon-anywhere");
  // The LISTS decide which line, and a repeated id is one line.
  assert.deepEqual(grants.sessionGrantWarnings(["trello", "no-such-addon-anywhere"], { crowHome: HOME }), [
    grants.accountWarning("Trello"),
    grants.accountWarning("no-such-addon-anywhere"),
  ], "both are account add-ons as far as the code-held lists are concerned");
  assert.deepEqual(grants.sessionGrantWarnings(["media", "media"], { crowHome: HOME }),
    [grants.instanceWideWarning("Media Hub")], "one line per add-on");
  assert.deepEqual(grants.sessionGrantWarnings(["studio", "artifacts", "workspace"], { crowHome: HOME }), [],
    "a reviewed grant-aware add-on is the only silent tick");
});

test("fix round 2/3: `issue --servers` prints ONE warning per ticked add-on, before the token", async () => {
  // `--servers` records only INSTALLED ids, so the scratch hub installs the ones this test ticks.
  writeFileSync(join(HOME, "installed.json"), JSON.stringify({
    "knowledge-base": { installedAt: "2026-01-02T03:04:05.000Z" },
    media: { installedAt: "2026-01-02T03:04:05.000Z" },
    trello: { installedAt: "2026-01-02T03:04:05.000Z" },
  }));
  grants.forgetSessionGrantIssueRate();
  const warned = await runCli(["issue", PROJECT.slug, "--label=warned", "--servers=knowledge-base,media,trello"]);
  assert.equal(warned.code, 0, warned.err);
  const kb = grants.instanceWideWarning("Knowledge Base");
  const mh = grants.instanceWideWarning("Media Hub");
  const tl = grants.accountWarning("Trello");
  const lines = warned.out.split("\n");
  assert.ok(lines.includes(kb), `the Knowledge Base warning is printed verbatim, got:\n${warned.out}`);
  assert.ok(lines.includes(mh), `the Media Hub warning is printed verbatim, got:\n${warned.out}`);
  assert.ok(lines.includes(tl), `the Trello account warning is printed verbatim, got:\n${warned.out}`);
  assert.equal(lines.filter((l) => l.startsWith("Warning:")).length, 3,
    "exactly one warning line per ticked add-on");
  assert.ok(warned.out.indexOf(kb) < warned.out.indexOf("Session grant issued"),
    "the warning comes BEFORE the token is printed");
  const issued = grants.listSessionGrants({ crowHome: HOME }).grants.find((g) => g.label === "warned");
  assert.deepEqual(issued.servers.map((s) => s.id).sort(), ["knowledge-base", "media", "trello"],
    "and the ticked ids are really recorded");

  // Only a reviewed GRANT-AWARE add-on ticked: no warning at all (fix round 3's one silent case).
  grants.forgetSessionGrantIssueRate();
  const quiet = await runCli(["issue", PROJECT.slug, "--label=quiet", "--servers=studio"]);
  assert.equal(quiet.code, 0, quiet.err);
  assert.equal(quiet.out.includes("Warning:"), false, "a grant-aware add-on never warns");

  // No `--servers` at all: still no warning.
  grants.forgetSessionGrantIssueRate();
  const plain = await runCli(["issue", PROJECT.slug, "--label=no servers"]);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(plain.out.includes("Warning:"), false);

  // A listed add-on ticked but NOT installed (so not recorded) is still warned about: the operator
  // ticked something that reaches everything, and the list — not the install state — decides.
  grants.forgetSessionGrantIssueRate();
  const uninstalled = await runCli(["issue", PROJECT.slug, "--label=uninstalled", "--servers=campaigns"]);
  assert.equal(uninstalled.code, 0, uninstalled.err);
  assert.ok(uninstalled.out.split("\n").includes(grants.instanceWideWarning("Campaigns")),
    `a ticked listed add-on warns even when it is not installed, got:\n${uninstalled.out}`);
  assert.deepEqual(grants.listSessionGrants({ crowHome: HOME }).grants.find((g) => g.label === "uninstalled").servers,
    [], "and nothing unusable was recorded for it");
});

test("fix round 2: SERVERS_NOTE is GONE from the code that prints the warning", () => {
  // The rejected line must not survive anywhere it could be printed from.
  for (const rel of ["scripts/cli/session-grant.mjs", "servers/shared/session-grants.js"]) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    assert.equal(text.includes("SERVERS_NOTE"), false, `${rel} still mentions SERVERS_NOTE`);
    assert.equal(/acts with your own account for that service/.test(text), false,
      `${rel} still carries the rejected note's wording`);
  }
  assert.equal(cli.SERVERS_NOTE, undefined, "the CLI no longer exports the note");
  // And the fixed refusal vocabulary no longer claims it.
  assert.equal(grants.GRANT_REFUSALS.includes("server-instance-wide"), false);
});