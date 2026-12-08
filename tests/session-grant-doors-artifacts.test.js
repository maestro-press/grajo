/**
 * #95 PR 1 — THE ARTIFACTS GRANT DOOR: `/session/artifacts/mcp` (design §5 "Per door", §10 item 1).
 *
 * The artifacts bundle's OWN MCP server, mounted for a connected session's grant exactly as the
 * gateway mounts it for the owner (`createArtifactsMcpServer`), but handed the grant actor its
 * admission chain verified. The project link is `shell_items` (lane B's 12-02 ruling): an artifact
 * belongs to a grant when its `shell_items` row names the grant's project, and that is checked at
 * request time — so this file pins the five things the ruling names:
 *
 *   create   files the artifact into the grant's project IN the create's transaction and rolls the
 *            create back unless the row it re-reads is that project (a pre-planted row is fatal);
 *   read     NULL-filed, other-project and deleted-after-create rows are invisible (not found);
 *   list     is filtered by the SAME rule as get;
 *   refile   a grant never writes `shell_items` for another project and never refiles anything;
 *   Make     a grant's save is listed under its project, never under Unassigned.
 *
 * Plus: the owner's own behaviour is unchanged (created_by_bot is untouched, the owner still sees
 * everything), a grant of another project sees nothing, the tools that would have to author as the
 * owner (a reply, a round) are refused, and only a grant opens the door.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "session-grant-artifacts-"));
const CROW_HOME = join(root, "crow");
const DATA = join(root, "data");
mkdirSync(CROW_HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(root, "home");
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
const DB_FILE = join(DATA, "crow.db");
const TEST_TIMEOUT = 60_000;

const state = { servers: [], clients: [], dbs: [], managers: [] };
let M = {};
let db = null;
let blobs = null;
let A = null;
let B = null;
let base = null;
const UNAUTHORIZED = { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } };

after(async () => {
  for (const c of state.clients) { try { await c.client?.close(); } catch { /* ignore */ } }
  for (const manager of state.managers) { try { await manager.closeAll(); } catch { /* ignore */ } }
  for (const server of state.servers) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try { server.closeAllConnections?.(); } catch { /* never listened */ }
      try { server.close(done); } catch { done(); }
      setTimeout(done, 2000).unref?.();
    });
  }
  for (const client of state.dbs) { try { client.close(); } catch { /* ignore */ } }
  try { db?.close(); } catch { /* ignore */ }
  await new Promise((resolve) => setTimeout(resolve, 0));
  rmScratch(root);
});

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO, timeout: 120_000 });
  M.db = await import("../servers/db.js");
  M.spaces = await import("../servers/shared/project-spaces.js");
  M.grants = await import("../servers/shared/session-grants.js");
  M.auth = await import("../servers/gateway/session-grant-auth.js");
  M.doors = await import("../servers/gateway/session-grant-doors.js");
  M.sessions = await import("../servers/gateway/session-manager.js");
  M.peer = await import("../servers/shared/peer-class.js");
  M.tokens = await import("../servers/gateway/local-token.js");
  M.tokenMac = await import("../servers/shared/token-mac.js");
  M.actor = await import("../servers/research/actor.js");
  M.make = await import("../servers/gateway/make/sources.js");
  M.shell = await import("../servers/shared/shell-items.js");
  M.artMcp = await import("../bundles/artifacts/server/mcp.js");
  M.artStore = await import("../bundles/artifacts/server/store.js");
  M.artTables = await import("../bundles/artifacts/server/init-tables.js");
  M.artBlobs = await import("../bundles/artifacts/server/blob-store.js");
  M.renderer = await import("../servers/blog/renderer.js");
  M.express = (await import("express")).default;
  M.Client = (await import("@modelcontextprotocol/sdk/client/index.js")).Client;
  M.Transport = (await import("@modelcontextprotocol/sdk/client/streamableHttp.js")).StreamableHTTPClientTransport;
  M.McpServer = (await import("@modelcontextprotocol/sdk/server/mcp.js")).McpServer;
  M.z = (await import("zod")).z;

  mkdirSync(join(CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
  M.tokenMac.ensureKey({ crowHome: CROW_HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });

  db = M.db.createDbClient(DB_FILE);
  state.dbs.push(db);
  await M.artTables.initArtifactsTables(db);
  blobs = M.artBlobs.createLocalBlobStore(join(DATA, "blobs"));

  const a = await M.spaces.createProjectSpace(db, { name: "Artifacts Grant Alpha" });
  const b = await M.spaces.createProjectSpace(db, { name: "Other Bravo" });
  const rows = (await db.execute({ sql: "SELECT id, uuid, slug FROM project_spaces WHERE id IN (?,?)", args: [a.id, b.id] })).rows;
  A = rows.find((r) => Number(r.id) === Number(a.id));
  B = rows.find((r) => Number(r.id) === Number(b.id));

  // Make's listing only counts an INSTALLED bundle.
  mkdirSync(join(CROW_HOME, "bundles", "artifacts"), { recursive: true });
  writeFileSync(join(CROW_HOME, "bundles", "artifacts", "manifest.json"), "{}");
  writeFileSync(join(CROW_HOME, "installed.json"), JSON.stringify([{ id: "artifacts" }]));

  base = await startGateway();
});

const createDb = () => {
  const client = M.db.createDbClient(DB_FILE);
  state.dbs.push(client);
  return client;
};

async function startGateway() {
  const app = M.express();
  app.use(M.express.json());
  app.use(M.peer.resolveClientMiddleware());
  app.use(M.auth.sessionGrantAuthMiddleware({
    createDb,
    store: (token) => M.grants.findSessionGrantByToken(token, { crowHome: CROW_HOME }),
    projectCheck: (d, project) => M.grants.verifyGrantProject(d, project),
  }));
  const sessionManager = new M.sessions.SessionManager();
  state.managers.push(sessionManager);
  M.doors.mountSessionGrantArtifactsDoor({
    app, sessionManager,
    createArtifactsMcpServer: M.artMcp.createArtifactsMcpServer,
    db, blobs, McpServer: M.McpServer, z: M.z,
    renderDeps: { markdownBlocks: M.renderer.markdownBlocks },
    UNATTRIBUTED: M.artMcp.UNATTRIBUTED,
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  state.servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

async function issue({ project = A, doors = ["artifacts"], label = "connected session" } = {}) {
  M.grants.forgetSessionGrantIssueRate();
  const issued = await M.grants.issueSessionGrant({
    db,
    project: { id: Number(project.id), uuid: project.uuid, slug: project.slug },
    doors, audience: "loopback", holder: "local", label,
    createdVia: "cli", at: Date.now(), crowHome: CROW_HOME,
  });
  assert.equal(issued.ok, true, issued.reason);
  M.grants.forgetSessionGrantCache();
  return issued;
}

async function connect(token) {
  const transport = new M.Transport(new URL(base + "/session/artifacts/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new M.Client({ name: "grant-artifacts-test", version: "0" });
  state.clients.push({ client, transport });
  await client.connect(transport);
  return client;
}

const call = async (c, name, args = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  return { err: r.isError ? text : null, text, data: r.isError ? null : JSON.parse(text) };
};

const items = (id) => db.execute({ sql: "SELECT project_id, set_by FROM shell_items WHERE item_kind='artifact' AND item_ref=?", args: [id] });
const counts = async () => ({
  artifacts: Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM artifacts", args: [] })).rows[0].n),
  versions: Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM artifact_versions", args: [] })).rows[0].n),
  blobs: (await blobs.keys()).length,
});

/** A project of its own per case, so one case's artifacts can never shape another's listing. */
let projectSeq = 0;
async function newProject(label) {
  projectSeq += 1;
  const created = await M.spaces.createProjectSpace(db, { name: `${label} ${projectSeq}` });
  return (await db.execute({ sql: "SELECT id, uuid, slug FROM project_spaces WHERE id=?", args: [created.id] })).rows[0];
}

test("a grant creates an artifact FILED IN ITS PROJECT, and reads and lists it", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Create");
  const g = await issue({ project: P });
  const c = await connect(g.token);
  try {
    const made = await call(c, "artifact_create", { title: "Session mockup", type: "page", source: { html: "<button>Go</button>" } });
    assert.equal(made.err, null, made.err || "");
    const id = made.data.id;
    assert.match(id, /^art_[A-Za-z0-9_-]{12}$/, "random, unguessable ids (design §5)");
    const item = (await items(id)).rows[0];
    assert.equal(Number(item.project_id), Number(P.id), "filed into the grant's own project");
    assert.equal(item.set_by, "origin");

    // S2: a grant's write is tainted, so the tool WITHHOLDS the title it stored (the row still holds
    // it; the owner's Approve is what makes it readable again).
    const got = (await call(c, "artifact_get", { artifact_id: id })).data;
    assert.match(got.title, /withheld/, "a tainted title is withheld from the grant");
    assert.equal((await db.execute({ sql: "SELECT title FROM artifacts WHERE id=?", args: [id] })).rows[0].title, "Session mockup");
    assert.deepEqual((await call(c, "artifact_list", {})).data.map((a) => a.id), [id]);
    const version = (await db.execute({ sql: "SELECT state, untrusted_input, made_by, made_by_bot FROM artifact_versions WHERE artifact_id=? AND n=1", args: [id] })).rows[0];
    assert.equal(version.state, "current");
    assert.equal(Number(version.untrusted_input), 1, "every grant write is untrusted until the owner approves it (S2)");
    assert.equal(version.made_by_bot, null, "never attributed to a bot");

    // An UPDATE by the same grant lands, and it is still the same project's artifact.
    const updated = await call(c, "artifact_update", { artifact_id: id, source: { html: "<button>Go now</button>" }, base_version: 1 });
    assert.equal(updated.err, null, updated.err || "");
    assert.equal(updated.data.version, 2);
    const after = (await db.execute({ sql: "SELECT project_id FROM shell_items WHERE item_kind='artifact' AND item_ref=?", args: [id] })).rows[0];
    assert.equal(Number(after.project_id), Number(P.id), "an update never refiles");
  } finally { await c.close(); }
});

test("S2 (MED 5): a grant's writes are tainted; an update to ANOTHER caller's artifact is proposed; the owner's Approve clears taint", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Trust");
  const g = await issue({ project: P, label: "trust case" });
  const c = await connect(g.token);
  try {
    // (b) grant create → title_tainted and untrusted_input=1.
    const made = await call(c, "artifact_create", { title: "Session output", type: "document", source: { markdown: "# tainted" } });
    assert.equal(made.err, null, made.err || "");
    const id = made.data.id;
    const v1 = (await db.execute({ sql: "SELECT state, untrusted_input, trust_cleared_at FROM artifact_versions WHERE artifact_id=? AND n=1", args: [id] })).rows[0];
    assert.equal(v1.state, "current");
    assert.equal(Number(v1.untrusted_input), 1, "every grant write is untrusted");
    const art1 = (await db.execute({ sql: "SELECT title_tainted FROM artifacts WHERE id=?", args: [id] })).rows[0];
    assert.equal(Number(art1.title_tainted), 1, "the title is tainted too");

    const auditRows = (await db.execute({ sql: "SELECT action, actor_kind, actor_id FROM artifact_audit WHERE artifact_id=? ORDER BY id", args: [id] })).rows;
    assert.deepEqual(auditRows.map((r) => [r.action, r.actor_kind, r.actor_id]), [["create", "grant", g.grant.id]], "the create row attributes the grant id");
    const sameQuery = (await db.execute({ sql: "SELECT 1 AS n FROM artifact_audit WHERE artifact_id=? AND action='create' AND actor_kind='grant' AND actor_id=? LIMIT 1", args: [id, g.grant.id] })).rows[0];
    assert.ok(sameQuery, "the same query the bundle runs finds it");

    // grant update of its OWN artifact → current, still tainted.
    const own = await call(c, "artifact_update", { artifact_id: id, source: { markdown: "# own revision" }, base_version: 1 });
    assert.equal(own.err, null, own.err || "");
    const ownRow = (await db.execute({ sql: "SELECT state, proposed_reason, untrusted_input FROM artifact_versions WHERE artifact_id=? AND n=2", args: [id] })).rows[0];
    assert.equal(own.data.state, "current", `own-row: ${JSON.stringify(ownRow)}`);
    const v2 = ownRow;
    assert.equal(Number(v2.untrusted_input), 1, "a grant's own update stays tainted");

    // (c) grant update of an OWNER's artifact in the same project → proposed, never current.
    const foreign = await M.artStore.createArtifact(db, blobs, { title: "Owner output", type: "document", source: { markdown: "# owner" }, actor: { kind: "owner" } }, { markdownBlocks: M.renderer.markdownBlocks });
    await M.shell.ensureItem(db, "artifact", foreign.id, { projectId: Number(P.id), setBy: "origin" });
    const proposed = await call(c, "artifact_update", { artifact_id: foreign.id, source: { markdown: "# edited by a session" } });
    assert.equal(proposed.err, null, proposed.err || "");
    assert.equal(proposed.data.state, "proposed", "an update to another caller's artifact is a proposal");
    const foreignRow = (await db.execute({ sql: "SELECT current_version, title_tainted FROM artifacts WHERE id=?", args: [foreign.id] })).rows[0];
    assert.equal(Number(foreignRow.current_version), 1, "the owner's current version did not move");
    const pv = (await db.execute({ sql: "SELECT state, untrusted_input, proposed_reason FROM artifact_versions WHERE artifact_id=? AND n=2", args: [foreign.id] })).rows[0];
    assert.equal(pv.state, "proposed");
    assert.equal(Number(pv.untrusted_input), 1);
    assert.ok(pv.proposed_reason, "the existing proposedReason path is what filed it");

    // The owner's EXISTING Approve clears the taint (no new mechanism).
    const approved = await M.artStore.approveVersion(db, { artifactId: id, n: 1, actor: { kind: "owner" } });
    assert.deepEqual(approved, { approved: true });
    const cleared = (await db.execute({ sql: "SELECT untrusted_input, trust_cleared_at FROM artifact_versions WHERE artifact_id=? AND n=1", args: [id] })).rows[0];
    assert.ok(cleared.trust_cleared_at, "the approval recorded the clear");
    assert.equal(Number((await db.execute({ sql: "SELECT title_tainted FROM artifacts WHERE id=?", args: [id] })).rows[0].title_tainted), 0, "approving v1 clears the title taint");
  } finally { await c.close(); }
});

test("a pre-planted `shell_items` row for the new id makes the create roll back", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Rollback");
  const g = await issue({ project: P, label: "rollback case" });
  const grantActor = M.actor.grantActor({ id: g.grant.id, projectId: Number(P.id), label: "rollback case" });
  // A bot that could write crow.db pre-plants a row for the id the create is about to use, pointing at
  // ANOTHER project. The wrapper plants it INSIDE the create's own transaction, before the artifact
  // insert, which is exactly the state the re-read has to refuse (and the rollback undoes the plant).
  const before = await counts();
  const preplanting = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "runTransaction") {
        return (work) => target.runTransaction((run) => work((statement) => {
          if (/^INSERT INTO artifacts \(id,title/.test(String(statement.sql))) {
            run({ sql: "INSERT INTO shell_items (item_kind,item_ref,project_id,set_by) VALUES ('artifact', ?, ?, 'origin')", args: [statement.args[0], Number(B.id)] });
          }
          return run(statement);
        }));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(
    M.artStore.createArtifact(preplanting, blobs, { title: "Blocked", type: "page", source: { html: "<p>x</p>" }, actor: grantActor }, { markdownBlocks: M.renderer.markdownBlocks }),
    (e) => e.code === "project_filed_elsewhere",
    "the create refuses a row filed in another project",
  );
  const after = await counts();
  assert.equal(after.artifacts, before.artifacts, "no artifact row survived");
  assert.equal(after.versions, before.versions, "no version row survived");
  assert.equal(after.blobs, before.blobs, "the blobs written for a rolled-back create are collected");
});

test("NULL-filed, other-project and deleted-after-create rows are invisible; list matches get", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Visibility");
  const OB = await newProject("Visibility other");
  const g = await issue({ project: P, label: "visibility" });
  const c = await connect(g.token);
  try {
    const mine = (await call(c, "artifact_create", { title: "Filed in alpha", type: "document", source: { markdown: "# a" } })).data.id;
    const other = (await call(c, "artifact_create", { title: "Pushed to bravo", type: "document", source: { markdown: "# b" } })).data.id;
    const gone = (await call(c, "artifact_create", { title: "Unfiled later", type: "document", source: { markdown: "# c" } })).data.id;
    assert.deepEqual((await call(c, "artifact_list", {})).data.map((a) => a.id).sort(), [mine, other, gone].sort());

    // Another project: an OWNER refiles one of them (a bot could do the same; a grant never can).
    await M.shell.setItemProject(db, "artifact", other, Number(OB.id));
    // NULL-filed.
    await db.execute({ sql: "UPDATE shell_items SET project_id = NULL WHERE item_kind='artifact' AND item_ref=?", args: [gone] });
    // Deleted-after-create: the filing row is gone (and, separately, a soft-deleted artifact).
    const dead = (await call(c, "artifact_create", { title: "Deleted after create", type: "document", source: { markdown: "# d" } })).data.id;
    await db.execute({ sql: "DELETE FROM shell_items WHERE item_kind='artifact' AND item_ref=?", args: [dead] });
    const softDeleted = (await call(c, "artifact_create", { title: "Soft deleted", type: "document", source: { markdown: "# e" } })).data.id;
    await db.execute({ sql: "UPDATE artifacts SET deleted_at = datetime('now') WHERE id=?", args: [softDeleted] });
    // A RECEIVED artifact (from a peer/contact) is the owner's even when filed in the grant's
    // project: the grant's access rule is conservative, exactly like a bot's.
    const received = (await call(c, "artifact_create", { title: "Received", type: "document", source: { markdown: "# f" } })).data.id;
    await db.execute({ sql: "UPDATE artifacts SET received = 1 WHERE id=?", args: [received] });

    for (const id of [other, gone, dead, softDeleted, received]) {
      const got = await call(c, "artifact_get", { artifact_id: id });
      assert.ok(got.err, `${id} is not this grant's`);
      assert.match(got.err, /not_found/);
    }
    const listed = (await call(c, "artifact_list", {})).data.map((a) => a.id);
    const unexpected = [];
    for (const x of listed) {
      const r = (await items(x)).rows[0];
      const art = (await db.execute({ sql: "SELECT deleted_at FROM artifacts WHERE id=?", args: [x] })).rows[0];
      unexpected.push(`${x} project=${r ? r.project_id : "none"} deleted=${art ? art.deleted_at : "missing"}`);
    }
    assert.deepEqual(listed, [mine], `list is filtered by the SAME rule as get: ${unexpected.join("; ")}`);
    // The owner still sees every one of them: the owner's behaviour is unchanged.
    for (const id of [mine, other, gone, dead]) assert.ok(await M.artStore.getArtifact(db, id), `${id} still exists for the owner`);
    // And the OTHER project's grant sees its own one, never this project's.
    const otherGrant = await issue({ project: OB, label: "bravo session" });
    const oc = await connect(otherGrant.token);
    try {
      assert.deepEqual((await call(oc, "artifact_list", {})).data.map((a) => a.id).sort(), [other].sort());
      assert.ok((await call(oc, "artifact_get", { artifact_id: mine })).err, "another project's grant sees nothing of alpha");
    } finally { await oc.close(); }
  } finally { await c.close(); }
});

test("a grant cannot refile anything, not even into its own project", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Refile");
  const OB = await newProject("Refile other");
  const g = await issue({ project: P, label: "refile" });
  const c = await connect(g.token);
  try {
    // A `project_id` in the call is not an argument the tool has: it can never choose a project.
    const made = await call(c, "artifact_create", { title: "Stay here", type: "document", source: { markdown: "# s" }, project_id: Number(OB.id) });
    assert.equal(made.err, null, made.err || "");
    const id = made.data.id;
    assert.equal(Number((await items(id)).rows[0].project_id), Number(P.id), "the grant's project, never the one in the call");
    await call(c, "artifact_update", { artifact_id: id, source: { markdown: "# s2" } });
    const item = (await items(id)).rows[0];
    assert.equal(Number(item.project_id), Number(P.id), "still filed where it started");
    assert.equal(item.set_by, "origin", "the filing is never re-written");
    // An artifact an owner filed in another project is out of reach in BOTH directions.
    const foreign = await M.artStore.createArtifact(db, blobs, { title: "Owner artifact in bravo", type: "document", source: { markdown: "# x" }, actor: { kind: "owner" } }, { markdownBlocks: M.renderer.markdownBlocks });
    await M.shell.ensureItem(db, "artifact", foreign.id, { projectId: Number(OB.id), setBy: "origin" });
    const blocked = await call(c, "artifact_update", { artifact_id: foreign.id, source: { markdown: "# y" } });
    assert.ok(blocked.err);
    assert.match(blocked.err, /not_found/);
    assert.equal(Number((await items(foreign.id)).rows[0].project_id), Number(OB.id), "untouched");
  } finally { await c.close(); }
});

test("a grant's save is listed under its project in Make, never under Unassigned", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Make");
  const g = await issue({ project: P, label: "make listing" });
  const c = await connect(g.token);
  let id;
  try {
    id = (await call(c, "artifact_create", { title: "Make me visible", type: "document", source: { markdown: "# m" } })).data.id;
  } finally { await c.close(); }
  const all = await M.make.listMakeItems(db, { all: true }, { crowHome: CROW_HOME });
  const tile = all.items.find((i) => i.kind === "artifact" && i.ref === id);
  assert.ok(tile, "the artifact is listed");
  assert.equal(Number(tile.projectId), Number(P.id), "under the grant's project");
  const scoped = await M.make.listMakeItems(db, { projectId: Number(P.id) }, { crowHome: CROW_HOME });
  assert.ok(scoped.items.some((i) => i.ref === id), "the project view lists it");
  const unassigned = await M.make.listMakeItems(db, { unassigned: true }, { crowHome: CROW_HOME });
  assert.ok(!unassigned.items.some((i) => i.ref === id), "never Unassigned");
});

test("the tools that would have to author as the owner are refused for a grant", { timeout: TEST_TIMEOUT }, async () => {
  const P = await newProject("Refused");
  const g = await issue({ project: P, label: "refused tools" });
  const c = await connect(g.token);
  try {
    const id = (await call(c, "artifact_create", { title: "Threads", type: "document", source: { markdown: "# t" } })).data.id;
    const thread = await commentsAddThread(id);
    for (const [name, args] of [
      ["artifact_reply", { artifact_id: id, thread_id: thread, text: "hello" }],
      ["artifact_resolve", { artifact_id: id, thread_id: thread }],
      ["artifact_round_done", { artifact_id: id, round_id: 1, summary: "done" }],
      ["artifact_attach", { artifact_id: id }],
      ["artifact_upload_begin", { field: "markdown", bytes: 10 }],
    ]) {
      const r = await call(c, name, args);
      assert.ok(r.err, `${name} is refused`);
      assert.match(r.err, /a connected session|works from a Perch chat/, `${name}: ${r.err}`);
    }
  } finally { await c.close(); }
});

test("only a grant opens the artifacts door; the full local token and a forged grant do not", { timeout: TEST_TIMEOUT }, async () => {
  const fullLocal = await M.tokens.generateLocalToken(db);
  for (const bearer of [fullLocal, "csg_" + "a".repeat(43), ""]) {
    const res = await fetch(base + "/session/artifacts/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
    });
    assert.equal(res.status, 401, `refused: ${bearer ? bearer.slice(0, 6) : "no bearer"}`);
    assert.deepEqual(await res.json(), UNAUTHORIZED);
  }
  // A grant WITHOUT the artifacts door is refused at admission.
  const noArtifacts = await issue({ doors: ["memory"], label: "no artifacts door" });
  const res = await fetch(base + "/session/artifacts/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${noArtifacts.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
  });
  assert.equal(res.status, 401);
});

/** A thread on an artifact, authored by the owner (the door's own comment writing is refused). */
async function commentsAddThread(artifactId) {
  const comments = await import("../bundles/artifacts/server/comments.js");
  const t = await comments.addThread(db, { artifactId, versionN: 1, anchor: { kind: "whole" }, text: "please tweak", author: { kind: "owner" } });
  return t.threadId;
}