/**
 * #95 PR 2 — EVERY UNREVIEWED ADD-ON WARNS (fix round 3: the default is inverted).
 *
 * A granted server normally gets the GRANT actor, and Crow's own servers honour it. An installed
 * add-on usually does not: its server acts with the OWNER'S OWN ACCOUNT for that service and never
 * looks at who is calling. So a tick lends a connected session that account, across every project.
 *
 * THE OWNER'S DECISION (#95 PR 2, fix round 3): the WARN is the default and only a reviewed
 * `GRANT_AWARE_ADDONS` id is silent. Every other ticked id earns exactly one line:
 *
 *   - on `GRANT_INSTANCE_WIDE_ADDONS` (add-ons that read Crow's own database / act for the whole
 *     instance): `instanceWideWarning(name)`, unchanged from fix round 2;
 *   - anything else — an account integration, a third-party add-on, an id nobody has reviewed:
 *     `accountWarning(name)`, naming the add-on in BOTH places.
 *
 * `name` is the add-on manifest's `name` (the installed copy first, then this checkout's), falling
 * back to the id when no manifest can be read. Both texts are pinned byte-exact here, and the choice
 * is made ONLY from the code-held lists — never from anything a caller passes.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { ensureKey, forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const grants = await import("../servers/shared/session-grants.js");
const cli = await import("../scripts/cli/session-grant.mjs");

const HOME = mkdtempSync(join(tmpdir(), "crow-grant-account-warnings-"));
const ENV = { CROW_HOME: HOME };
const PROJECT = { id: 12, uuid: "11112222-3333-4444-5555-666677778888", slug: "coinbase-lab" };
const STAMP = "2026-03-04T05:06:07.000Z";

/** A fixture install: the manifest is what the warning prints, so its name is the assertion. */
function installFixtureBundle(id, name) {
  const dir = join(HOME, "bundles", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, name }));
}

before(() => {
  mkdirSync(join(HOME, "secrets"), { recursive: true, mode: 0o700 });
  ensureKey({ crowHome: HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  // The account add-on this test ticks, installed under a name only this fixture manifest carries,
  // so the display name provably comes from the add-on's manifest and not from its id.
  installFixtureBundle("coinbase", "Coinbase Trader");
  installFixtureBundle("github", "GitHub");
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

// ---- the two texts, byte-exact --------------------------------------------

test("the account line is pinned byte-exact, and names the add-on TWICE", () => {
  const line = grants.accountWarning("Coinbase Trader");
  assert.equal(line,
    "Warning: Coinbase Trader acts with your own Coinbase Trader account, not just this project. "
    + "Tick it only if you trust this session with that account.");
  assert.equal(line.split("Coinbase Trader").length - 1, 2, "the display name appears in both places");
});

test("the instance-wide line is unchanged from fix round 2, byte-exact", () => {
  assert.equal(grants.instanceWideWarning("Knowledge Base"),
    "Warning: Knowledge Base can read and change data in ALL your projects, not just this one. "
    + "Tick it only if you trust this session with everything.");
});

test("both warnings are exported functions over the code-held lists, not caller input", () => {
  assert.equal(typeof grants.accountWarning, "function");
  assert.equal(typeof grants.instanceWideWarning, "function");
  assert.equal(Object.isFrozen(grants.GRANT_AWARE_ADDONS), true);
  assert.equal(Object.isFrozen(grants.GRANT_INSTANCE_WIDE_ADDONS), true);
  // The lists are disjoint, so exactly one line is possible per id.
  for (const id of grants.GRANT_INSTANCE_WIDE_ADDONS) assert.equal(grants.isGrantAwareAddon(id), false, id);
  for (const id of grants.GRANT_AWARE_ADDONS) assert.equal(grants.isGrantInstanceWideAddon(id), false, id);
  // Extra caller-shaped input changes nothing: the id is all that is read.
  assert.deepEqual(
    grants.sessionGrantWarnings(["coinbase"], { crowHome: HOME, warning: "caller text", instanceWide: false }),
    [grants.accountWarning("Coinbase Trader")],
    "no caller-supplied text can replace the line",
  );
});

// ---- the choice, one ticked id at a time ----------------------------------

test("fix round 3: an ACCOUNT add-on (a fixture installed as coinbase) gets the account line", () => {
  assert.equal(grants.isGrantInstanceWideAddon("coinbase"), false, "coinbase is not a Crow-database reader");
  assert.equal(grants.isGrantAwareAddon("coinbase"), false);
  assert.equal(grants.addonDisplayName("coinbase", { crowHome: HOME }), "Coinbase Trader");
  assert.deepEqual(grants.sessionGrantWarnings(["coinbase"], { crowHome: HOME }),
    [grants.accountWarning("Coinbase Trader")]);
  // The same for every other account integration, and the fixture's own second install.
  assert.deepEqual(grants.sessionGrantWarnings(["github"], { crowHome: HOME }),
    [grants.accountWarning("GitHub")]);
});

test("fix round 3: a Crow-database reader gets the INSTANCE-WIDE line, never the account one", () => {
  for (const id of ["knowledge-base", "media", "reader"]) {
    const [line] = grants.sessionGrantWarnings([id], { crowHome: HOME });
    const name = grants.addonDisplayName(id, { crowHome: HOME });
    assert.equal(line, grants.instanceWideWarning(name), `${id} gets the instance-wide wording`);
    assert.notEqual(line, grants.accountWarning(name), `${id} never gets the account wording`);
  }
});

test("fix round 3: a GRANT-AWARE id produces no warning at all", () => {
  for (const id of grants.GRANT_AWARE_ADDONS) {
    assert.deepEqual(grants.sessionGrantWarnings([id], { crowHome: HOME }), [], `${id} is silent`);
    assert.deepEqual(grants.sessionGrantWarnings([id, id], { crowHome: HOME }), [], `${id} stays silent when repeated`);
  }
});

test("fix round 3: an UNKNOWN id gets the account line, falling back to the id as its name", () => {
  const id = "some-unreviewed-addon";
  assert.equal(grants.addonDisplayName(id, { crowHome: HOME }), id, "no manifest, so the id is the name");
  const [line] = grants.sessionGrantWarnings([id], { crowHome: HOME });
  assert.equal(line, grants.accountWarning(id));
  assert.equal(line, "Warning: some-unreviewed-addon acts with your own some-unreviewed-addon account, "
    + "not just this project. Tick it only if you trust this session with that account.");
});

test("fix round 3: exactly ONE warning per ticked id, in the caller's order, no duplicates", () => {
  const lines = grants.sessionGrantWarnings(
    ["coinbase", "knowledge-base", "studio", "coinbase", "some-unreviewed-addon", "media", "knowledge-base"],
    { crowHome: HOME },
  );
  assert.deepEqual(lines, [
    grants.accountWarning("Coinbase Trader"),
    grants.instanceWideWarning("Knowledge Base"),
    grants.accountWarning("some-unreviewed-addon"),
    grants.instanceWideWarning("Media Hub"),
  ], "one line for each DISTINCT non-grant-aware id, first occurrence order, and none for studio");
  assert.equal(new Set(lines).size, lines.length, "no duplicate line");
});

test("fix round 3: a recorded and a ticked id together still warn once each", () => {
  const lines = grants.sessionGrantWarnings(["coinbase", "coinbase", "knowledge-base"], { crowHome: HOME });
  assert.deepEqual(lines, [grants.accountWarning("Coinbase Trader"), grants.instanceWideWarning("Knowledge Base")]);
});

// ---- the issue and the CLI -------------------------------------------------

test("fix round 3: issuing returns every line, and still records the ticked servers", async () => {
  grants.forgetSessionGrantIssueRate();
  const db = fakeDb();
  const project = await grants.activeProjectBySlug(db, PROJECT.slug);
  assert.equal(project.ok, true);
  const issued = await grants.issueSessionGrant({
    db, project: project.project, doors: ["memory", "projects", "router"], holder: "local",
    label: "coinbase session", createdVia: "cli", at: Date.now(),
    servers: [
      { id: "coinbase", installed_at: STAMP },
      { id: "knowledge-base", installed_at: STAMP },
      { id: "studio", installed_at: STAMP },
    ],
    crowHome: HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  assert.deepEqual(issued.warnings, [
    grants.accountWarning("Coinbase Trader"),
    grants.instanceWideWarning("Knowledge Base"),
  ], "the account add-on warns, the db reader warns in stronger words, the grant-aware add-on is silent");
  assert.deepEqual(issued.grant.servers.map((s) => s.id), ["coinbase", "knowledge-base", "studio"],
    "a warned add-on is granted exactly like any other server");
  const stored = grants.listSessionGrants({ crowHome: HOME }).grants.find((g) => g.id === issued.grant.id);
  assert.deepEqual(stored.servers.map((s) => s.id), ["coinbase", "knowledge-base", "studio"], "stored as recorded");
  assert.equal(grants.findSessionGrantByToken(issued.token, { crowHome: HOME }).ok, true, "and the token admits");
});

test("fix round 3: an id ticked but not installed still earns its account warning", async () => {
  grants.forgetSessionGrantIssueRate();
  const db = fakeDb();
  const project = await grants.activeProjectBySlug(db, PROJECT.slug);
  const issued = await grants.issueSessionGrant({
    db, project: project.project, doors: ["memory"], holder: "local",
    label: "ticked only", createdVia: "cli", at: Date.now(),
    servers: [],
    tickedServerIds: ["github"],
    crowHome: HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  assert.deepEqual(issued.warnings, [grants.accountWarning("GitHub")],
    "the tick — not the install state — decides whether the operator is warned");
  assert.deepEqual(issued.grant.servers, [], "and nothing unusable was recorded");
});

test("fix round 3: `issue --servers` prints the account line before the token, one per add-on", async () => {
  writeFileSync(join(HOME, "installed.json"), JSON.stringify({
    coinbase: { installedAt: STAMP },
    "knowledge-base": { installedAt: STAMP },
    studio: { installedAt: STAMP },
  }));
  grants.forgetSessionGrantIssueRate();
  const warned = await runCli(["issue", PROJECT.slug, "--label=accounts", "--servers=coinbase,knowledge-base,studio"]);
  assert.equal(warned.code, 0, warned.err);
  const account = grants.accountWarning("Coinbase Trader");
  const instanceWide = grants.instanceWideWarning("Knowledge Base");
  const lines = warned.out.split("\n");
  assert.ok(lines.includes(account), `the account warning is printed verbatim, got:\n${warned.out}`);
  assert.ok(lines.includes(instanceWide), `the instance-wide warning is printed verbatim, got:\n${warned.out}`);
  assert.equal(lines.filter((l) => l.startsWith("Warning:")).length, 2,
    "one warning per ticked add-on, and none for the grant-aware studio tick");
  assert.ok(warned.out.indexOf(account) < warned.out.indexOf("Session grant issued"),
    "the warning comes BEFORE the token is printed");
  const issued = grants.listSessionGrants({ crowHome: HOME }).grants.find((g) => g.label === "accounts");
  assert.deepEqual(issued.servers.map((s) => s.id).sort(), ["coinbase", "knowledge-base", "studio"],
    "and the ticked ids are really recorded");
});