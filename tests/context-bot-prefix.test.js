/**
 * T13 (F1 §3.5): THE RESERVED `bot.` CONTEXT PREFIX, on both sides of the line.
 *
 * A peer applies a `crow_context` insert as an UPSERT that overwrites by `section_key`
 * (`_applyCrowContext`). Without a reserved namespace a bot could delete an owner section locally
 * and then "insert" its own content under the owner's key, overwriting the owner's instructions on
 * every peer. So:
 *
 *   - a BOT's context write tools prefix a NEW key with `bot.<hex(utf8(bot_id))>.` (the door's),
 *     and refuse a key that carries the reserved namespace but not the caller's own prefix;
 *   - OWNER surfaces (the owner's own context tools, the dashboard context views, the one-shot
 *     grackle import) refuse to CREATE a `bot.`-prefixed key, while still being able to EDIT and
 *     DELETE one (a section belongs to its bot; the owner may fix or remove it);
 *   - INBOUND SYNC is unchanged: a `bot.` key applies exactly like any other key. The prefix
 *     restricts what THIS instance's door accepts from its own bots; it is not an inbound trust
 *     boundary (a peer can already send any key, signed by the shared identity).
 *
 * The hex encoding is what makes the prefix unambiguous: bot ids may contain `.`, so a literal
 * `bot.a.` would also match bot `a.b`'s keys. `botContextPrefix("a")` is `bot.61.` and
 * `botContextPrefix("a.b")` is `bot.612e62.`; the two cross-checks below pin that neither is a
 * prefix of the other's keys.
 *
 * Scratch CROW_HOME + data dir + real crow.db; nothing here touches ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "ctx-bot-prefix-"));
const HOME = join(root, "home");
const DATA = join(root, "data");
mkdirSync(HOME, { recursive: true });
mkdirSync(DATA, { recursive: true });
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_TASKS_DB_PATH", "CROW_DISABLE_INSTANCE_SYNC"]) {
  SAVED[key] = process.env[key];
}
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = DATA;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
delete process.env.CROW_EMBED_PROVIDER;
delete process.env.CROW_RERANK_PROVIDER;

const REPO = join(import.meta.dirname, "..");
const DB_FILE = join(DATA, "crow.db");

let db = null;
let openMemory = null;
let OWNER = null;
let botContextPrefix = null;
let isBotContextKey = null;
let isBotOwnContextKey = null;
let planContextCreateKey = null;
let sharedContext = null;
let deviceContext = null;
let IMPORT_SPECS = null;
let makeFleet = null;
let signedEntry = null;
let parts = [];

/** A memory server wired to an in-process client, as the gateway and the stdio server wire it. */
async function open(options = {}) {
  const server = (await import("../servers/memory/server.js")).createMemoryServer(DB_FILE, options);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport)]);
  const client = new Client({ name: "ctx-bot-prefix", version: "0" });
  await client.connect(clientTransport);
  parts.push({ client, server });
  return {
    async call(name, args) {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      return { text, isError: !!r.isError };
    },
  };
}

const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const sections = async (key) => rows("SELECT * FROM crow_context WHERE section_key = ?", [key]);
const sectionCount = async () => Number((await rows("SELECT COUNT(*) AS n FROM crow_context"))[0].n);

let projectSeq = 0;
async function mkProject(name) {
  projectSeq += 1;
  const uuid = projectSeq.toString(16).padStart(32, "0");
  const r = await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,?,'active') RETURNING id",
    args: [uuid, name, name],
  });
  return Number(r.rows[0].id);
}

async function mkBot(botId, home) {
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, project_id, enabled) VALUES (?,?,?,?,1)",
    args: [botId, botId, "{}", home],
  });
  return botId;
}

/** A fake `res` that records the redirect a settings section asked for. */
function fakeRes() {
  const out = { redirects: [] };
  out.redirectAfterPost = (url) => { out.redirects.push(url); };
  out.redirect = (url) => { out.redirects.push(url); };
  return out;
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  ({ OWNER } = await import("../servers/research/actor.js"));
  ({ botContextPrefix, isBotContextKey, isBotOwnContextKey, planContextCreateKey } = await import(
    "../servers/shared/sync-door-policy.js"
  ));
  sharedContext = (await import("../servers/gateway/dashboard/settings/sections/shared-context.js")).default;
  deviceContext = (await import("../servers/gateway/dashboard/settings/sections/device-context.js")).default;
  ({ IMPORT_SPECS } = await import("../scripts/ops/grackle-d3-import.mjs"));
  ({ makeFleet } = await import("./fixtures/sync-fleet.mjs"));
  const { sign } = await import("../servers/sharing/identity.js");
  signedEntry = (identity, instanceId, entry) => {
    const e = { ...entry, instance_id: instanceId };
    return { ...e, signature: sign(JSON.stringify(e), identity.ed25519Priv) };
  };
  openMemory = (options) => open(options);
}, { timeout: 180_000 });

after(async () => {
  for (const part of parts) {
    try { await part.client.close(); } catch { /* closed */ }
    try { await part.server.close(); } catch { /* closed */ }
  }
  try { db && db.close && db.close(); } catch { /* closed */ }
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmScratch(root);
});

/* ------------------------------------------------------------- the prefix itself */

test("the prefix is the bot id's hex, so one bot's keys can never be another's", () => {
  assert.equal(botContextPrefix("a"), "bot.61.");
  assert.equal(botContextPrefix("a.b"), "bot.612e62.");
  assert.equal(botContextPrefix("a"), botContextPrefix("a"), "stable");
  // ids with the characters the bot-id shape allows round-trip and stay unambiguous
  for (const id of ["bot@home", "bot:1", "bot-1", "a_b.c@d:e-f"]) {
    const prefix = botContextPrefix(id);
    assert.match(prefix, /^bot\.[0-9a-f]+\.$/);
    assert.equal(isBotOwnContextKey(`${prefix}x`, id), true, id);
    assert.equal(isBotContextKey(`${prefix}x`), true, id);
  }
  assert.equal(isBotOwnContextKey("bot.61.x", "a"), true);
  assert.equal(isBotOwnContextKey("bot.612e62.x", "a"), false, "bot a is not bot a.b");
  assert.equal(isBotOwnContextKey("bot.61.x", "a.b"), false, "bot a.b is not bot a");
  assert.equal(isBotOwnContextKey("bot.61.", "a"), false, "the bare prefix is nobody's section name");
});

test("planContextCreateKey: a bot is prefixed, a cross-prefix key is refused, the owner never creates one", () => {
  assert.deepEqual(planContextCreateKey("notes", "a"), { ok: true, key: "bot.61.notes" });
  assert.deepEqual(planContextCreateKey("bot.61.notes", "a"), { ok: true, key: "bot.61.notes" }, "its own prefix is kept");

  const cross = planContextCreateKey("bot.612e62.notes", "a");
  assert.equal(cross.ok, false);
  assert.equal(cross.reason, "other-bot-prefix");
  assert.match(cross.message, /another bot/);

  const owner = planContextCreateKey("bot.61.notes", null);
  assert.equal(owner.ok, false);
  assert.equal(owner.reason, "reserved-bot-prefix");
  assert.match(owner.message, /bot/i);
  assert.deepEqual(planContextCreateKey("notes", null), { ok: true, key: "notes" });
});

/* --------------------------------------------------------- the memory server: a bot */

test("a bot's new context section is stored under its own reserved prefix", async () => {
  const home = await mkProject("home-mem-bot");
  const bot = await mkBot("mem-bot", home);
  const prefix = botContextPrefix(bot);
  const s = await openMemory({ actor: { kind: "bot", id: bot } });
  const r = await s.call("crow_add_context_section", { section_key: "working_notes", section_title: "Notes", content: "body" });
  assert.ok(!r.isError, r.text);
  const stored = await sections(`${prefix}working_notes`);
  assert.equal(stored.length, 1, "stored under the prefixed key");
  assert.equal((await sections("working_notes")).length, 0, "never under the bare key");
  assert.match(r.text, /working_notes/);
});

test("a bot that already names its own prefixed key keeps it, and may update or delete it", async () => {
  const home = await mkProject("home-mem-bot-2");
  const bot = await mkBot("mem-bot-2", home);
  const prefix = botContextPrefix(bot);
  const s = await openMemory({ actor: { kind: "bot", id: bot } });
  const added = await s.call("crow_add_context_section", { section_key: `${prefix}explicit`, section_title: "E", content: "one" });
  assert.ok(!added.isError, added.text);
  assert.equal((await sections(`${prefix}explicit`)).length, 1);
  assert.equal((await sections(`${prefix}${prefix}explicit`)).length, 0, "not double-prefixed");

  const updated = await s.call("crow_update_context_section", { section_key: `${prefix}explicit`, content: "two" });
  assert.ok(!updated.isError, updated.text);
  assert.equal((await sections(`${prefix}explicit`))[0].content, "two");

  const deleted = await s.call("crow_delete_context_section", { section_key: `${prefix}explicit` });
  assert.ok(!deleted.isError, deleted.text);
  assert.equal((await sections(`${prefix}explicit`)).length, 0);
});

test("a bot is refused on ANOTHER bot's prefixed key, and on the bare prefix", async () => {
  const home = await mkProject("home-cross");
  const a = await mkBot("a", home);
  const ab = await mkBot("a.b", home);
  const s = await openMemory({ actor: { kind: "bot", id: a } });
  const before = await sectionCount();

  for (const key of ["bot.612e62.notes", "bot.61.", "bot.nothex.notes"]) {
    const added = await s.call("crow_add_context_section", { section_key: key, section_title: "X", content: "x" });
    assert.equal(added.isError, false, `${key}: answered, not thrown`);
    assert.match(added.text, /bot/i, key);
    assert.equal((await sections(key)).length, 0, `${key}: nothing created`);
  }
  // an existing section of the other bot: neither an update nor a delete touches it
  await db.execute({
    sql: "INSERT INTO crow_context (section_key, section_title, content, project_id) VALUES ('bot.612e62.notes', 'Theirs', 'theirs', ?)",
    args: [home],
  });
  const updated = await s.call("crow_update_context_section", { section_key: "bot.612e62.notes", content: "mine now" });
  assert.match(updated.text, /bot/i);
  assert.equal((await sections("bot.612e62.notes"))[0].content, "theirs");
  const deleted = await s.call("crow_delete_context_section", { section_key: "bot.612e62.notes" });
  assert.match(deleted.text, /bot/i);
  assert.equal((await sections("bot.612e62.notes")).length, 1, "still there");
  assert.equal(await sectionCount(), before + 1, "only the seeded row exists");
  // the OTHER bot may edit its own section
  const other = await openMemory({ actor: { kind: "bot", id: ab } });
  const own = await other.call("crow_update_context_section", { section_key: "bot.612e62.notes", content: "ours" });
  assert.ok(!own.isError, own.text);
  assert.equal((await sections("bot.612e62.notes"))[0].content, "ours");
});

/* ------------------------------------------------ the owner tools: create refused, edit/delete allowed */

test("the owner tool refuses to CREATE a bot key, and may still edit and delete one", async () => {
  await mkProject("home-owner");
  const owner = await openMemory({ actor: OWNER });
  const before = await sectionCount();
  const refused = await owner.call("crow_add_context_section", { section_key: "bot.61.notes", section_title: "X", content: "x" });
  assert.match(refused.text, /bot/i);
  assert.equal(await sectionCount(), before, "nothing was created");

  // An existing bot section: the owner may fix it and remove it. It is GLOBAL here (a peer can send
  // one), which is what the owner's own unscoped tools target.
  await db.execute({
    sql: "INSERT INTO crow_context (section_key, section_title, content) VALUES ('bot.61.notes', 'Bot notes', 'wrong')",
  });
  const updated = await owner.call("crow_update_context_section", { section_key: "bot.61.notes", content: "corrected" });
  assert.ok(!updated.isError, updated.text);
  assert.equal((await sections("bot.61.notes"))[0].content, "corrected");
  const deleted = await owner.call("crow_delete_context_section", { section_key: "bot.61.notes" });
  assert.ok(!deleted.isError, deleted.text);
  assert.equal((await sections("bot.61.notes")).length, 0);
});

test("an ordinary owner section still works exactly as before", async () => {
  await mkProject("home-owner-2");
  const owner = await openMemory({ actor: OWNER });
  const added = await owner.call("crow_add_context_section", { section_key: "house_rules", section_title: "House", content: "be kind" });
  assert.ok(!added.isError, added.text);
  assert.equal((await sections("house_rules")).length, 1);
});

/* ---------------------------------------------------------------- the dashboard views */

test("the dashboard context views refuse to create a reserved key (and create nothing)", async () => {
  for (const section of [sharedContext, deviceContext]) {
    const before = await sectionCount();
    const res = fakeRes();
    const handled = await section.handleAction({
      req: { body: { action: "add-context-section", section_key: "bot.61.notes", section_title: "X", content: "x" } },
      res, db, action: "add-context-section", lang: "en",
    });
    assert.equal(handled, true, `${section.id}: the reserved create is answered`);
    assert.equal(res.redirects.length, 1, section.id);
    assert.match(res.redirects[0], /context_refused=reserved/, section.id);
    assert.equal(await sectionCount(), before, `${section.id}: no row was created`);

    // A create naming an ordinary key is not this view's business: it falls through, and nothing is
    // created here either (the views are read-only).
    const pass = await section.handleAction({
      req: { body: { action: "add-context-section", section_key: "ordinary", section_title: "O", content: "o" } },
      res: fakeRes(), db, action: "add-context-section", lang: "en",
    });
    assert.equal(pass, false, section.id);
    assert.equal(await sectionCount(), before, section.id);
  }
});

test("the dashboard renders the refusal notice in both languages", async () => {
  for (const section of [sharedContext, deviceContext]) {
    const en = await section.render({ db, lang: "en", req: { query: { context_refused: "reserved" } } });
    assert.match(en, /bot/i, section.id);
    const es = await section.render({ db, lang: "es", req: { query: { context_refused: "reserved" } } });
    assert.match(es, /bot/i, section.id);
    assert.notEqual(en, es, `${section.id}: the notice is translated`);
    const quiet = await section.render({ db, lang: "en", req: { query: {} } });
    assert.equal(quiet.includes("reserved"), false, `${section.id}: no notice without the flag`);
  }
});

/* ------------------------------------------------------------------------- the import */

test("the one-shot grackle import refuses to create a reserved key", () => {
  const spec = IMPORT_SPECS.find((s) => s.table === "crow_context");
  assert.ok(spec && typeof spec.where === "function", "crow_context carries a source-row filter");
  assert.equal(spec.where({ section_key: "bot.61.notes" }), false, "a bot key is filtered (it goes to the extract)");
  assert.equal(spec.where({ section_key: "house_rules" }), true, "an owner key still imports");
});

/* --------------------------------------------------------------------- inbound sync */

test("an inbound bot. key applies unchanged", async () => {
  const fleet = await makeFleet();
  try {
    const { a, b, identity } = fleet;
    await b.db.execute({
      sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,?,'active')",
      args: ["a".repeat(32), "home", "home"],
    });
    const row = { section_key: "bot.61.notes", section_title: "Bot notes", content: "from A", sort_order: 100, enabled: 1, device_id: null };
    await b.mgr._applyEntry(a.id, signedEntry(identity, a.id, { table: "crow_context", op: "insert", row, lamport_ts: 50 }));
    const landed = await b.db.execute({ sql: "SELECT section_key, content FROM crow_context WHERE section_key = ?", args: ["bot.61.notes"] });
    assert.equal(landed.rows.length, 1, "applied as-is");
    assert.equal(landed.rows[0].section_key, "bot.61.notes", "no re-prefixing, no stripping");
    assert.equal(landed.rows[0].content, "from A");
  } finally {
    await fleet.cleanup();
  }
});