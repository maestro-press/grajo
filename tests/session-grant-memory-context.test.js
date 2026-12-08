/**
 * #95 PR 1 (lane B MED 4 / S1) — a connected session's grant NEVER touches the reserved `bot.`
 * context namespace.
 *
 * A bot's context sections live under `bot.<hex(utf8(bot_id))>.`. A grant may not create one (the
 * frozen `planContextCreateKey` already refuses a `bot.` key for a non-bot caller), and this file
 * pins that UPDATE and DELETE are refused too — while the OWNER keeps editing and deleting one, as
 * today. Everything else in a grant's own project still works, so the refusal is the namespace, not
 * the write.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const ROOT = mkdtempSync(join(tmpdir(), "session-grant-context-"));
const HOME = join(ROOT, "crow");
const DATA = join(ROOT, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
process.env.HOME = join(ROOT, "home");
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";

let db = null;
let createMemoryServer = null;
let Client = null;
let InMemoryTransport = null;
let createProjectSpace = null;
let actor = null;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(join(DATA, "crow.db"));
  ({ createMemoryServer } = await import("../servers/memory/server.js"));
  ({ Client } = await import("@modelcontextprotocol/sdk/client/index.js"));
  ({ InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js"));
  ({ createProjectSpace } = await import("../servers/shared/project-spaces.js"));
  actor = await import("../servers/research/actor.js");
});

after(() => {
  try { db?.close(); } catch { /* ignore */ }
  rmSync(ROOT, { recursive: true, force: true });
});

async function open(baseActor) {
  const server = createMemoryServer(join(DATA, "crow.db"), { actor: baseActor });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "grant-context", version: "0" });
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

const row = async (key, projectId) => (await db.execute({
  sql: "SELECT content, enabled FROM crow_context WHERE section_key = ? AND device_id IS NULL AND project_id = ?",
  args: [key, projectId],
})).rows[0];

const seedBotSection = async (key, projectId, content = "bot's own section") => {
  await db.execute({
    sql: `INSERT INTO crow_context (section_key, section_title, content, sort_order, enabled, device_id, project_id)
          VALUES (?, ?, ?, 0, 1, NULL, ?)`,
    args: [key, key, content, projectId],
  });
};

const BOT_KEY = "bot.61.notes"; // bot id "a"
const GRANT_KEY = "grant.own.notes";

test("MED 4: a grant cannot update, delete or create a bot. section; the OWNER still can", async () => {
  const project = await createProjectSpace(db, { name: "grant namespace" });
  const P = (await db.execute({ sql: "SELECT id, uuid, slug FROM project_spaces WHERE id = ?", args: [project.id] })).rows[0];
  const grantId = "sg_" + "C".repeat(22);
  const grant = await open(actor.grantActor({ id: grantId, projectId: Number(P.id), label: "namespace" }));
  const owner = await open(actor.OWNER);
  try {
    await seedBotSection(BOT_KEY, Number(P.id));

    const upd = await grant.call("crow_update_context_section", {
      section_key: BOT_KEY, content: "a connected session must not write this", project_id: Number(P.id),
    });
    assert.match(upd.text, /belongs to a bot/, upd.text);
    assert.equal((await row(BOT_KEY, Number(P.id))).content, "bot's own section", "the grant's update changed nothing");

    const del = await grant.call("crow_delete_context_section", { section_key: BOT_KEY, project_id: Number(P.id) });
    assert.match(del.text, /belongs to a bot/, del.text);
    assert.ok(await row(BOT_KEY, Number(P.id)), "the grant's delete removed nothing");

    const add = await grant.call("crow_add_context_section", {
      section_key: BOT_KEY + ".new", section_title: "new", content: "x", project_id: Number(P.id),
    });
    assert.match(add.text, /belong to bots|belongs to a bot/, add.text);
    assert.equal(await row(BOT_KEY + ".new", Number(P.id)), undefined, "the grant created no bot. section");

    // A normal section in its own project is still writable: the refusal is the namespace only.
    const ok = await grant.call("crow_add_context_section", {
      section_key: GRANT_KEY, section_title: "grant note", content: "fine", project_id: Number(P.id),
    });
    assert.doesNotMatch(ok.text, /belongs to a bot|belong to bots/, ok.text);
    assert.equal((await row(GRANT_KEY, Number(P.id))).content, "fine");

    // The owner may edit and delete a bot. section, exactly as before.
    const ownerUpd = await owner.call("crow_update_context_section", {
      section_key: BOT_KEY, content: "the owner fixed it", project_id: Number(P.id),
    });
    assert.doesNotMatch(ownerUpd.text, /belongs to a bot/, ownerUpd.text);
    assert.equal((await row(BOT_KEY, Number(P.id))).content, "the owner fixed it");
    const ownerDel = await owner.call("crow_delete_context_section", { section_key: BOT_KEY, project_id: Number(P.id) });
    assert.equal(await row(BOT_KEY, Number(P.id)), undefined, "the owner may delete it");
    void ownerDel;
  } finally {
    await grant.close();
    await owner.close();
  }
});