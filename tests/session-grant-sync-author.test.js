/**
 * #95 PR 1 (peer sync tag) — a grant's memory writes still sync, and the LOCAL author is `grant:<id>`.
 *
 * Like a bot (`bot:<id>` in the bot sync door), the grant id is attribution for the outbox row / host
 * ledger only: the emitted ROW — what a peer receives — carries no author and never the grant id.
 * The memory server is the same one the `/session/memory` door runs, with a real DB and a capturing
 * sync manager (the shape `tests/project-share-memory-tools.test.js` uses).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "session-grant-sync-author-"));
const HOME = join(ROOT, "crow");
const DATA = join(ROOT, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(ROOT, "home");
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
delete process.env.CROW_EMBED_PROVIDER;
delete process.env.CROW_RERANK_PROVIDER;

const DB_FILE = join(DATA, "crow.db");
let db = null;
let M = {};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  M.db = await import("../servers/db.js");
  M.memory = await import("../servers/memory/server.js");
  M.spaces = await import("../servers/shared/project-spaces.js");
  M.actor = await import("../servers/research/actor.js");
  M.Client = (await import("@modelcontextprotocol/sdk/client/index.js")).Client;
  M.InMemoryTransport = (await import("@modelcontextprotocol/sdk/inMemory.js")).InMemoryTransport;
  db = M.db.createDbClient(DB_FILE);
});

after(() => {
  try { db?.close(); } catch { /* ignore */ }
  rmSync(ROOT, { recursive: true, force: true });
});

async function open(baseActor, syncManager) {
  const server = M.memory.createMemoryServer(DB_FILE, { actor: baseActor, syncManager });
  const [clientTransport, serverTransport] = M.InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new M.Client({ name: "grant-sync-author", version: "0" });
  await client.connect(clientTransport);
  return {
    client,
    async call(name, args) {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      return { r, text };
    },
    async close() { await client.close(); },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test("a grant's memory insert and update emit with author grant:<id> and no grant id on the wire row", async () => {
  const project = await M.spaces.createProjectSpace(db, { name: "grant sync author" });
  const P = (await db.execute({ sql: "SELECT id, uuid, slug FROM project_spaces WHERE id = ?", args: [project.id] })).rows[0];
  const grantId = "sg_" + "D".repeat(22);
  const calls = [];
  const manager = {
    feedsDisabled: false,
    async emitChange(table, op, row, opts) { calls.push({ table, op, row, opts }); return 1; },
  };
  const s = await open(M.actor.grantActor({ id: grantId, projectId: Number(P.id), label: "sync" }), manager);
  try {
    const content = `a grant's memory ${Date.now()}`;
    const stored = await s.call("crow_store_memory", { content, project_id: Number(P.id) });
    assert.ok(!stored.r.isError, stored.text);
    const id = Number(/id: (\d+)/.exec(stored.text)[1]);
    await settle();
    assert.equal(calls.length, 1, "one emit for the one insert");
    assert.equal(calls[0].table, "memories");
    assert.equal(calls[0].op, "insert");
    assert.equal(calls[0].opts.author, `grant:${grantId}`, "the LOCAL author is the grant id");
    assert.deepEqual(Object.keys(calls[0].row).includes("author"), false, "the wire row has no author field");
    assert.equal(JSON.stringify(calls[0].row).includes(grantId), false, "and nothing on it names the grant");
    assert.equal(calls[0].row.content, content);

    const updated = await s.call("crow_update_memory", { id, content: content + " (edited)", project_id: Number(P.id) });
    assert.ok(!updated.r.isError, updated.text);
    await settle();
    assert.equal(calls.length, 2, "one emit for the one update");
    assert.equal(calls[1].table, "memories");
    assert.equal(calls[1].op, "update");
    assert.equal(calls[1].opts.author, `grant:${grantId}`);
    assert.equal(JSON.stringify(calls[1].row).includes(grantId), false, "the update's wire row names no grant");
  } finally {
    await s.close();
  }
});