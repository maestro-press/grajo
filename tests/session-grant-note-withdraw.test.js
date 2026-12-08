/**
 * #95 PR 1 (lane B LOW) — a connected session's grant may withdraw a research note it WROTE itself
 * (its recorded author is `grant:<id>`), and nothing else.
 *
 * The note's `created_by` is the attribution (`actorLabel`: owner / bot:<id> / grant:<id>), exactly
 * as a bot's is. This file drives the REAL project server with a grant base actor on a scratch
 * database: own note succeeds, the owner's and another bot's notes are refused, and the owner still
 * withdraws any note.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "session-grant-note-"));
const HOME = join(ROOT, "crow");
const DATA = join(ROOT, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(ROOT, "home");
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";

const DB_FILE = join(DATA, "crow.db");
let db = null;
let M = {};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  M.db = await import("../servers/db.js");
  M.research = await import("../servers/research/server.js");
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

async function open(baseActor) {
  const server = M.research.createProjectServer(DB_FILE, { actor: baseActor, fetchPage: async () => ({ ok: false, fetch_status: "failed", fetch_error: "offline" }) });
  const [clientTransport, serverTransport] = M.InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new M.Client({ name: "grant-note", version: "0" });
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

const note = async (id) => (await db.execute({ sql: "SELECT withdrawn_at, withdrawn_by FROM research_notes WHERE id = ?", args: [id] })).rows[0];
async function insertNote(projectId, createdBy, content = "a note") {
  const r = await db.execute({
    sql: "INSERT INTO research_notes (project_id, content, note_type, created_by) VALUES (?, ?, 'note', ?)",
    args: [projectId, content, createdBy],
  });
  return Number(r.lastInsertRowid);
}

test("LOW: a grant withdraws its OWN note, never the owner's or another bot's", async () => {
  const project = await M.spaces.createProjectSpace(db, { name: "grant note" });
  const P = (await db.execute({ sql: "SELECT id FROM project_spaces WHERE id = ?", args: [project.id] })).rows[0];
  const grantId = "sg_" + "E".repeat(22);
  const grant = await open(M.actor.grantActor({ id: grantId, projectId: Number(P.id), label: "note writer" }));
  const owner = await open(M.actor.OWNER);
  try {
    const mine = await insertNote(Number(P.id), `grant:${grantId}`, "written by the session");
    const ok = await grant.call("crow_withdraw_note", { id: mine, reason: "my note was wrong" });
    assert.equal(ok.r.isError, undefined, ok.text);
    const row = await note(mine);
    assert.ok(row.withdrawn_at, "the grant's own note was withdrawn");
    assert.equal(row.withdrawn_by, `grant:${grantId}`, "attributed to its grant id");

    for (const [by, label] of [["owner", "the owner's"], ["bot:someone", "another bot's"]]) {
      const id = await insertNote(Number(P.id), by, `${label} note`);
      const refused = await grant.call("crow_withdraw_note", { id, reason: "not mine" });
      assert.equal(refused.r.isError, true, `${label} note is refused`);
      assert.equal((await note(id)).withdrawn_at, null, `${label} note is untouched`);
    }

    // The owner still withdraws any note, including a bot's.
    const botNote = await insertNote(Number(P.id), "bot:someone", "bot note");
    const ownerCall = await owner.call("crow_withdraw_note", { id: botNote, reason: "owner cleanup" });
    assert.equal(ownerCall.r.isError, undefined, ownerCall.text);
    assert.equal((await note(botNote)).withdrawn_by, "owner");
  } finally {
    await grant.close();
    await owner.close();
  }
});