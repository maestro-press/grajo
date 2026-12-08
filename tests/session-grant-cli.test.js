/**
 * #95 PR 1 — `scripts/cli/session-grant.mjs`: issue, list, revoke and reset-floor.
 *
 * The CLI is driven through its exported `main()` on a scratch Crow home (the same seam the other
 * owner CLIs take), so nothing here starts a gateway or touches a real instance. `issue` prints the
 * token ONCE; `list` never prints one; `reset-floor` refuses while a gateway for THIS home is
 * running and needs `--confirm`.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { ensureKey, forgetTokenMacKey } = await import("../servers/shared/token-mac.js");
const grants = await import("../servers/shared/session-grants.js");
const cli = await import("../scripts/cli/session-grant.mjs");

const HOME = mkdtempSync(join(tmpdir(), "crow-grant-cli-"));
const ENV = { CROW_HOME: HOME };
const PROJECT = { id: 7, uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", slug: "capstone" };

function fakeCreateDb() {
  return {
    async execute(query) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const params = (query && typeof query === "object" ? query.args : []) || [];
      if (/FROM\s+project_spaces/i.test(text)) {
        const row = text.includes("slug = ?")
          ? (params[0] === PROJECT.slug ? PROJECT : null)
          : (Number(params[0]) === PROJECT.id ? PROJECT : null);
        return { rows: row ? [{ id: row.id, uuid: row.uuid, slug: row.slug }] : [] };
      }
      return { rows: [], rowsAffected: 1 };
    },
    close() {},
  };
}

/** A capture for stdout/stderr. */
function sink() {
  let text = "";
  return { write: (s) => { text += s; return true; }, get text() { return text; } };
}

async function run(argv, { procRoot = "/proc", env = ENV, dbPath = null } = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await cli.main({ argv, stdout, stderr, env, createDb: fakeCreateDb, procRoot, dbPath });
  return { code, out: stdout.text, err: stderr.text };
}

before(() => {
  mkdirSync(join(HOME, "secrets"), { recursive: true, mode: 0o700 });
  ensureKey({ crowHome: HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
});

after(() => {
  forgetTokenMacKey();
  grants.forgetSessionGrantCache();
  rmSync(HOME, { recursive: true, force: true });
});

/** The one token a `csg_` issue line carries. */
const TOKENS = /csg_[A-Za-z0-9_-]{43}/g;

test("cli: issue prints the token ONCE, writes the 0600 token file and reports the grant", async () => {
  grants.forgetSessionGrantIssueRate();
  const r = await run(["issue", PROJECT.slug, "--label=capstone session", "--doors=memory,projects", "--days=7"]);
  assert.equal(r.code, 0, r.err);
  const tokens = r.out.match(TOKENS) || [];
  assert.equal(tokens.length, 1, "the token is printed exactly once");
  const listing = grants.listSessionGrants({ crowHome: HOME });
  assert.equal(listing.ok, true, listing.reason);
  assert.equal(listing.grants.length, 1);
  const grant = listing.grants[0];
  assert.equal(grant.project.slug, PROJECT.slug);
  assert.equal(grant.project.uuid, PROJECT.uuid);
  assert.deepEqual(grant.doors, ["memory", "projects"]);
  assert.equal(grant.holder, "local");
  assert.equal(grant.created_via, "cli");
  assert.equal(grant.label, "capstone session");
  const days = (Date.parse(grant.expires_at) - Date.now()) / (24 * 60 * 60 * 1000);
  assert.ok(days > 6.5 && days < 7.1, `--days=7 is honoured (${days})`);

  const tokenPath = grants.sessionGrantTokenPath(grant.id, { crowHome: HOME });
  assert.equal(existsSync(tokenPath), true);
  assert.equal(readFileSync(tokenPath, "utf8").trim(), tokens[0]);
  assert.match(r.out, new RegExp(grant.id));
});

test("cli: list shows the grants and NEVER prints a token", async () => {
  const r = await run(["list"]);
  assert.equal(r.code, 0, r.err);
  assert.equal((r.out.match(TOKENS) || []).length, 0, "a listing never carries a token");
  assert.match(r.out, /session grant\(s\)/);
  const json = await run(["list", "--json"]);
  assert.equal(json.code, 0, json.err);
  assert.equal((json.out.match(TOKENS) || []).length, 0);
  const parsed = JSON.parse(json.out);
  assert.ok(Array.isArray(parsed.grants) && parsed.grants.length === 1);
});

test("cli: an unknown project is refused and writes nothing", async () => {
  const before = grants.readSessionGrants({ crowHome: HOME });
  const r = await run(["issue", "no-such-project"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /not an active project/);
  assert.equal(grants.readSessionGrants({ crowHome: HOME }).store.grants.length, before.store.grants.length);
});

test("cli: revoke stops the grant on the next lookup and keeps its tombstone", async () => {
  grants.forgetSessionGrantIssueRate();
  const issued = await run(["issue", PROJECT.slug, "--label=to revoke"]);
  assert.equal(issued.code, 0, issued.err);
  const grant = grants.listSessionGrants({ crowHome: HOME }).grants.find((g) => g.label === "to revoke");
  assert.ok(grant, "the grant was issued");
  const revoked = await run(["revoke", grant.id]);
  assert.equal(revoked.code, 0, revoked.err);
  grants.forgetSessionGrantCache();
  const read = grants.readSessionGrants({ crowHome: HOME });
  assert.equal(read.ok, true, read.reason);
  assert.deepEqual(read.store.tombstones.map((t) => t.id), [grant.id]);
  const unknown = await run(["revoke", "sg_" + "Z".repeat(22)]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /record-missing|no such grant/);
});

test("cli: reset-floor shows both generations, does nothing without --confirm, and refuses while a gateway runs", async () => {
  const loc = { crowHome: HOME };
  // The store's floor is raised by every write; roll it back to simulate a lost write.
  const store = grants.readSessionGrants(loc);
  assert.equal(store.ok, true, store.reason);
  writeFileSync(grants.sessionGrantsFloorPath(loc), JSON.stringify({ v: 1, generation: 0 }), { mode: 0o600 });
  grants.forgetSessionGrantCache();

  const preview = await run(["reset-floor"]);
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /store generation/);
  assert.match(preview.out, /floor generation/);
  assert.match(preview.out, /nothing was changed/);
  assert.equal(grants.readSessionGrantFloor(loc).generation, 0, "no write without --confirm");

  // A running gateway for THIS home refuses the reset outright.
  const procRoot = mkdtempSync(join(tmpdir(), "crow-grant-proc-"));
  try {
    mkdirSync(join(procRoot, "4242"), { recursive: true });
    writeFileSync(join(procRoot, "4242", "cmdline"), ["node", "servers/gateway/index.js"].join("\0"));
    writeFileSync(join(procRoot, "4242", "environ"), `CROW_HOME=${HOME}\0`);
    const refused = await run(["reset-floor", "--confirm"], { procRoot });
    assert.equal(refused.code, 1);
    assert.match(refused.err, /gateway is running/);
    assert.equal(grants.readSessionGrantFloor(loc).generation, 0, "a refused reset changes nothing");

    // A gateway for ANOTHER home does not block it.
    writeFileSync(join(procRoot, "4242", "environ"), `CROW_HOME=${join(HOME, "other")}\0`);
    const done = await run(["reset-floor", "--confirm"], { procRoot });
    assert.equal(done.code, 0, done.err);
    assert.equal(grants.readSessionGrantFloor(loc).generation, store.store.generation);
    grants.forgetSessionGrantCache();
    assert.equal(grants.readSessionGrants(loc).ok, true);
  } finally {
    rmSync(procRoot, { recursive: true, force: true });
  }
});

test("cli: a gateway with NO CROW_HOME owns resolveCrowHome() for its own HOME, so reset-floor is refused", async () => {
  // The default install runs its gateway with no CROW_HOME: its home is `$HOME/.crow`.
  const homeRoot = mkdtempSync(join(tmpdir(), "crow-grant-default-home-"));
  const procRoot = mkdtempSync(join(tmpdir(), "crow-grant-proc-default-"));
  const home = join(homeRoot, ".crow");
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(join(procRoot, "5151"), { recursive: true });
    writeFileSync(join(procRoot, "5151", "cmdline"), ["node", "servers/gateway/index.js"].join("\0"));
    // No CROW_HOME at all: only HOME, which is how the default install runs.
    writeFileSync(join(procRoot, "5151", "environ"), `PATH=/usr/bin\0HOME=${homeRoot}\0`);
    assert.equal(cli.gatewayLooksRunning(home, { procRoot }), true, "the default-install gateway is seen");
    const refused = await run(["reset-floor", "--confirm"], { procRoot, env: { CROW_HOME: home } });
    assert.equal(refused.code, 1);
    assert.match(refused.err, /gateway is running/);

    // The same gateway does not block a DIFFERENT home.
    const other = join(homeRoot, "other-home", ".crow");
    mkdirSync(other, { recursive: true, mode: 0o700 });
    assert.equal(cli.gatewayLooksRunning(other, { procRoot }), false);
  } finally {
    rmSync(procRoot, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  }
});

test("cli: a crow.db that is not this CROW_HOME's is refused before anything is written", async () => {
  const otherRoot = mkdtempSync(join(tmpdir(), "crow-grant-foreign-db-"));
  // Named `other.db`: `CROW_DB_PATH` is allowed to name the instance data dir's OWN `crow.db`, so a
  // foreign path that is not that file is the mismatch this check refuses.
  const foreignDb = join(otherRoot, "other.db");
  writeFileSync(foreignDb, "not a database");
  try {
    for (const argv of [["issue", PROJECT.slug], ["revoke", "sg_" + "Q".repeat(22)], ["reset-floor", "--confirm"]]) {
      const r = await run(argv, { env: { ...ENV, CROW_DB_PATH: foreignDb } });
      assert.equal(r.code, 1, argv[0]);
      assert.match(r.err, /not under CROW_HOME/, argv[0]);
    }
  } finally {
    rmSync(otherRoot, { recursive: true, force: true });
  }
});

test("cli: a broken store makes list say so and changes nothing", async () => {
  const loc = { crowHome: HOME };
  const path = grants.sessionGrantsPath(loc);
  const good = readFileSync(path, "utf8");
  const doc = JSON.parse(good);
  doc.grants[0].doors = ["memory", "board"]; // a MAC'd field: the record no longer verifies
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  grants.forgetSessionGrantCache();
  try {
    const r = await run(["list"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /UNUSABLE \(record-mac\)/);
  } finally {
    writeFileSync(path, good, { mode: 0o600 });
    grants.forgetSessionGrantCache();
  }
});