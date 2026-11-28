/**
 * D3b Task 7: the Bot Builder's add-on broker owner switch (`addon_broker`) and per-add-on
 * account grants (`addon_grants`). Scratch crow.db and Crow home; saves go through the real
 * handlers and writeBotDef (MAC'd).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "btb-addon-broker-"));
const HOME = join(dir, "home");
mkdirSync(HOME, { recursive: true });
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = HOME;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
delete process.env.CROW_DB_PATH;
// The broker UI shows only with the instance flag on; the flag-off tests at the end clear it.
process.env.CROW_BOT_ADDON_BROKER = "1";
const REPO = new URL("..", import.meta.url).pathname;

let db, createDbClient, handleBotBuilderPost, renderAbilities, renderAddonBroker, _setSourcesForTest, rowRev, writeBotDef, voiceRev, voiceBotDefinition, handleWizardCreate;
const ADDONS = {
  "home-assistant": { command: "node", args: ["x.js"] },
  arxiv: { command: "node", args: ["y.js"] },
  "remote-thing": { transport: "http", url: "http://example.invalid/mcp" },
};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  writeFileSync(join(HOME, "mcp-addons.json"), JSON.stringify(ADDONS));
  ({ createDbClient } = await import("../servers/db.js"));
  db = createDbClient();
  ({ handleBotBuilderPost } = await import("../servers/gateway/dashboard/panels/bot-builder/api-handlers.js"));
  ({ renderAbilities } = await import("../servers/gateway/dashboard/panels/bot-builder/tab-abilities.js"));
  ({ renderAddonBroker } = await import("../servers/gateway/dashboard/panels/bot-builder/tab-advanced.js"));
  ({ _setSourcesForTest } = await import("../servers/gateway/dashboard/panels/bot-builder/sources.js"));
  ({ rowRev } = await import("../servers/gateway/dashboard/panels/bot-builder/def-adapter.js"));
  ({ writeBotDef } = await import("../servers/shared/bot-def-store.js"));
  ({ voiceRev } = await import("../servers/gateway/dashboard/panels/bot-builder/voice-bot-editor.js"));
  ({ voiceBotDefinition } = await import("../servers/shared/voice-bot.js"));
  ({ handleWizardCreate } = await import("../servers/gateway/dashboard/panels/bot-builder/wizard.js"));
});
after(() => { try { db && db.close && db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const SRC = (server, name) => ({ server, name, account: "", ok: true, catalog: [{ name: "t1", access: "read" }, { name: "t2", access: "write" }] });
const SOURCES = { error: null, sources: [SRC("home-assistant", "Home Assistant"), SRC("arxiv", "arXiv"), SRC("remote-thing", "Remote")] };

const seed = (id, def, name = "Alpha") => writeBotDef(db, {
  bot_id: id, definition: def, display_name: name, enabled: 1, project_id: null, ownerFullReplace: true, mode: "insert",
});
const rowOf = async (id) => (await db.execute({ sql: "SELECT bot_id, display_name, enabled, definition, project_id FROM pi_bot_defs WHERE bot_id=?", args: [id] })).rows[0];
const defOf = async (id) => JSON.parse((await rowOf(id)).definition);
async function post(body) {
  const res = { redirected: null, headersSent: false, redirectAfterPost(u) { this.redirected = u; this.headersSent = true; } };
  await handleBotBuilderPost({ body, headers: {} }, res, { db });
  return res.redirected;
}
const base = async (id, action) => ({ action, bot_id: id, def_rev: rowRev(await rowOf(id)) });
const ctxFor = async (id, extra = {}) => {
  const row = await rowOf(id);
  return { req: { headers: {}, csrfToken: "tok" }, db, bot: row, def: JSON.parse(row.definition), botId: id, lang: "en", crowHome: HOME,
    q: {}, hidden: () => "", ...extra };
};

test("grant saved: a checked box for a selected add-on is stored; unselecting drops it", async () => {
  _setSourcesForTest(SOURCES);
  await seed("g1", { tools: { crow_mcp: ["home-assistant/t1"] } });
  const url = await post({ ...(await base("g1", "save_abilities")), addon_grant_ids: "home-assistant", "addon_grant_home-assistant": "on" });
  assert.ok(!new URL(url, "http://x").searchParams.get("error"), url);
  assert.deepEqual((await defOf("g1")).addon_grants, ["home-assistant"]);
  assert.deepEqual((await defOf("g1")).tools.crow_mcp, ["home-assistant/t1"]);
  // unselect home-assistant (mode off) -> the grant goes
  const catalog = JSON.stringify({ "home-assistant": [["t1", "read"], ["t2", "write"]] });
  await post({ ...(await base("g1", "save_abilities")), src_catalog: catalog, "src__home-assistant": "off", "src__home-assistant__was": "custom" });
  const d = await defOf("g1");
  assert.deepEqual(d.addon_grants, []);
});

test("grant: unchecking removes it, grants are sorted and unique, other keys preserved", async () => {
  _setSourcesForTest(SOURCES);
  await seed("g2", { addon_broker: true, system_prompt: "keep", tools: { crow_mcp: ["home-assistant/t1", "arxiv/t1"] }, addon_grants: ["home-assistant", "arxiv", "gone"] });
  await post({ ...(await base("g2", "save_abilities")), addon_grant_ids: "home-assistant,arxiv", "addon_grant_arxiv": "on" });
  const d = await defOf("g2");
  assert.deepEqual(d.addon_grants, ["arxiv"], "home-assistant unchecked, 'gone' is not selected");
  assert.equal(d.addon_broker, true);
  assert.equal(d.system_prompt, "keep");
});

test("an abilities save with no grant controls leaves a def byte-identical", async () => {
  await seed("g3", { tools: { crow_mcp: ["arxiv/t1"] } });
  const before = (await rowOf("g3")).definition;
  await post({ ...(await base("g3", "save_abilities")) });
  assert.equal((await rowOf("g3")).definition, before);
});

test("unchecked by default: credentialed add-on has an unchecked box; uncredentialed and non-local have none", async () => {
  _setSourcesForTest(SOURCES);
  await seed("u1", { tools: { crow_mcp: ["home-assistant/t1", "arxiv/t1", "remote-thing/t1"] } }, "Alpha");
  let html = await renderAbilities(await ctxFor("u1"));
  const m = html.match(/<input type="checkbox" name="addon_grant_home-assistant"([^>]*)>/);
  assert.ok(m, "the credentialed local add-on has a grant box");
  assert.ok(!/checked/.test(m[1]), "unchecked by default");
  assert.ok(!html.includes('name="addon_grant_arxiv"'), "arxiv carries no credentials");
  assert.ok(!html.includes('name="addon_grant_remote-thing"'), "an http add-on is not local");
  assert.ok(html.includes("Let Alpha use your Home Assistant account"));
  assert.ok(html.includes('name="addon_grant_ids" value="home-assistant"'));
  await seed("u2", { tools: { crow_mcp: ["arxiv/t1"] } });
  assert.ok(!(await renderAbilities(await ctxFor("u2"))).includes("addon_grant_"), "not selected: no box");
  await seed("u3", { addon_grants: ["home-assistant"], tools: { crow_mcp: ["home-assistant/t1"] } });
  html = await renderAbilities(await ctxFor("u3"));
  assert.match(html, /name="addon_grant_home-assistant" checked/);
});

test("confirm required: turning on without the confirm changes nothing and lists the add-ons; with it, stored", async () => {
  _setSourcesForTest(SOURCES);
  await seed("c1", { tools: { crow_mcp: ["home-assistant/t1", "arxiv/t1", "crow-memory/crow_store_memory"] } });
  const before = (await rowOf("c1")).definition;
  const url = await post({ ...(await base("c1", "save_advanced")), adv_section: "addon_broker", addon_broker: "on" });
  const sp = new URL(url, "http://x").searchParams;
  assert.equal(sp.get("confirm_addon_broker"), "1");
  assert.equal(sp.get("tab"), "advanced");
  assert.equal((await rowOf("c1")).definition, before, "nothing written");
  const html = await renderAddonBroker(await ctxFor("c1", { q: { confirm_addon_broker: "1" } }));
  assert.ok(html.includes("These add-ons will run without the database. Some tools may stop working."));
  assert.ok(html.includes("<li>Home Assistant</li>") && html.includes("<li>arXiv</li>"));
  assert.ok(!html.includes("Crow memory"), "only local add-ons");
  assert.ok(html.includes('name="addon_broker_confirm" value="yes"'));
  assert.ok(html.includes("Run this bot's add-ons outside its sandbox"));
  assert.ok(html.includes("Add-ons run on this computer without the database, and only with the accounts you allow on the Abilities tab."));
  const plain = await renderAddonBroker(await ctxFor("c1"));
  assert.ok(!plain.includes("These add-ons will run"), "the list shows only when confirming");
  await post({ ...(await base("c1", "save_advanced")), adv_section: "addon_broker", addon_broker: "on", addon_broker_confirm: "yes" });
  assert.equal((await defOf("c1")).addon_broker, true);
  // off needs no confirm
  await post({ ...(await base("c1", "save_advanced")), adv_section: "addon_broker" });
  assert.equal((await defOf("c1")).addon_broker, undefined);
});

test("preserved: a voice-bot editor save keeps addon_broker and addon_grants; the wizard creates neither", async () => {
  const def = voiceBotDefinition({ preset: "fast_local", fastKey: "crow-voice/qwen3.5-4b" });
  def.addon_broker = true;
  def.addon_grants = ["x"];
  await db.execute({ sql: "DELETE FROM providers", args: [] });
  await db.execute({ sql: "INSERT INTO providers (id, base_url, host, models, disabled) VALUES (?,?,?,?,0)",
    args: ["crow-voice", "http://127.0.0.1:9/v1", "local", JSON.stringify([{ id: "qwen3.5-4b", name: "Q" }])] });
  await writeBotDef(db, { bot_id: "crow.voice", definition: def, display_name: "Crow", enabled: 1, project_id: null, ownerFullReplace: true, mode: "insert" });
  const url = await post({ action: "voice_bot_save", bot_id: "crow.voice", rev: voiceRev(await rowOf("crow.voice")),
    display_name: "Crow", system_prompt: "p", fast_voice_model: "crow-voice/qwen3.5-4b", escalation: "default",
    tts_profile_id: "", stt_profile_id: "", memory_tools: "on", enabled: "on" });
  assert.equal(new URL(url, "http://x").searchParams.get("saved"), "1", url);
  const d = await defOf("crow.voice");
  assert.equal(d.addon_broker, true);
  assert.deepEqual(d.addon_grants, ["x"]);

  await db.execute({ sql: "INSERT INTO providers (id, base_url, host, models, disabled) VALUES (?,?,?,?,0)",
    args: ["prov", "http://127.0.0.1:9/v1", "local", JSON.stringify([{ id: "m1" }])] });
  const res = { redirected: null, redirectAfterPost(u) { this.redirected = u; }, send() { return this; } };
  await handleWizardCreate({ body: { action: "wizard_create", nav: "create", tpl: "blank", display_name: "Fresh", bot_id: "fresh-wiz", model: "prov/m1", gw_type: "none" } }, res, { db, lang: "en" });
  const w = await defOf("fresh-wiz");
  assert.ok(!("addon_broker" in w) && !("addon_grants" in w));
});

test("escaped: an add-on name is HTML-escaped in the grant label and the confirm list", async () => {
  const evil = "<img src=x onerror=1>";
  _setSourcesForTest({ error: null, sources: [SRC("home-assistant", evil)] });
  await seed("e1", { tools: { crow_mcp: ["home-assistant/t1"] } });
  const html = await renderAbilities(await ctxFor("e1"));
  assert.ok(!html.includes("<img src=x"), "raw tag never appears");
  assert.ok(html.includes("&lt;img src=x onerror=1&gt;"));
  const adv = await renderAddonBroker(await ctxFor("e1", { q: { confirm_addon_broker: "1" } }));
  assert.ok(!adv.includes("<img src=x"));
  assert.ok(adv.includes("&lt;img"));
  _setSourcesForTest(null);
});

test("a failed probe keeps its grant: an ok:false source is not listed as rendered", async () => {
  _setSourcesForTest({ error: null, sources: [{ server: "home-assistant", name: "Home Assistant", account: "", ok: false, error: "timeout", catalog: [] }] });
  await seed("f1", { addon_broker: true, addon_grants: ["home-assistant"], tools: { crow_mcp: ["home-assistant/t1"] } });
  const html = await renderAbilities(await ctxFor("f1"));
  assert.ok(!html.includes("addon_grant_"), "no box, no listed id");
  await post({ ...(await base("f1", "save_abilities")) , ...Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].filter((m) => m[1] === "addon_grant_ids").map((m) => [m[1], m[2]])) });
  assert.deepEqual((await defOf("f1")).addon_grants, ["home-assistant"]);
  _setSourcesForTest(null);
});

test("parity: the UI's selected/local rules are the door's", async () => {
  const door = await import("../servers/gateway/addon-broker/door.js");
  const ui = await import("../servers/gateway/dashboard/panels/bot-builder/addon-broker-ui.js");
  const defs = [{ tools: { crow_mcp: ["arxiv", "home-assistant/t1", "arxiv-x/t", 5, "Bad/t"] } }, {}, { tools: { crow_mcp: "x" } }];
  for (const def of defs) for (const id of ["arxiv", "home-assistant", "arxiv-x", "nope", "Bad"]) {
    assert.equal(ui.selectedAddonIds(def).includes(id), door.defSelectsAddon(def, id) && /^[a-z0-9-]{1,64}$/.test(id), `${id}`);
  }
  for (const e of [null, {}, { command: "node" }, { command: "node", transport: "http" }, { command: "node", transport: "satellite" }, { command: "node", transport: "STDIO" }]) {
    assert.equal(ui.isLocalStdioEntry(e), !!(e && e.command) && door.localStdio(e));
  }
});

test("confirm with no selected local add-ons renders no empty list", async () => {
  _setSourcesForTest(SOURCES);
  await seed("z1", { tools: { crow_mcp: ["crow-memory/crow_store_memory"] } });
  const html = await renderAddonBroker(await ctxFor("z1", { q: { confirm_addon_broker: "1" } }));
  assert.ok(html.includes("These add-ons will run without the database."));
  assert.ok(!html.includes("<ul"));
  _setSourcesForTest(null);
});

// ---- D3b final review M4: flag off renders no broker UI and the saves leave its keys untouched ----

async function withFlagOff(fn) {
  const saved = process.env.CROW_BOT_ADDON_BROKER;
  delete process.env.CROW_BOT_ADDON_BROKER;
  try { return await fn(); } finally { if (saved === undefined) delete process.env.CROW_BOT_ADDON_BROKER; else process.env.CROW_BOT_ADDON_BROKER = saved; }
}

test("M4: flag off renders neither the Advanced broker section nor the grant rows; flag on renders both", async () => {
  _setSourcesForTest(SOURCES);
  await seed("m4a", { addon_broker: true, addon_grants: ["home-assistant"], tools: { crow_mcp: ["home-assistant/t1"] } });
  const on = { adv: await renderAddonBroker(await ctxFor("m4a")), ab: await renderAbilities(await ctxFor("m4a")) };
  assert.ok(on.adv.includes('name="addon_broker"'), "control: flag on shows the switch");
  assert.ok(on.ab.includes('name="addon_grant_home-assistant"'), "control: flag on shows the grant");
  await withFlagOff(async () => {
    assert.equal(await renderAddonBroker(await ctxFor("m4a")), "");
    assert.equal(await renderAddonBroker(await ctxFor("m4a", { q: { confirm_addon_broker: "1" } })), "");
    const ab = await renderAbilities(await ctxFor("m4a"));
    assert.ok(!ab.includes("addon_grant_"), "no grant box and no listed ids");
  });
  _setSourcesForTest(null);
});

test("M4: flag off, the saves ignore the broker fields and keep the stored keys untouched", async () => {
  _setSourcesForTest(SOURCES);
  await seed("m4b", { addon_broker: true, addon_grants: ["home-assistant"], tools: { crow_mcp: ["home-assistant/t1", "arxiv/t1"] } });
  await withFlagOff(async () => {
    const before = (await rowOf("m4b")).definition;
    // An Abilities save posting the grant fields (unchecked) and an Advanced save turning the switch off.
    await post({ ...(await base("m4b", "save_abilities")), addon_grant_ids: "home-assistant" });
    assert.equal((await rowOf("m4b")).definition, before, "grants untouched");
    await post({ ...(await base("m4b", "save_advanced")), adv_section: "addon_broker" });
    assert.equal((await rowOf("m4b")).definition, before, "the switch untouched");
  });
  await seed("m4c", { tools: { crow_mcp: ["home-assistant/t1"] } });
  await withFlagOff(async () => {
    const before = (await rowOf("m4c")).definition;
    await post({ ...(await base("m4c", "save_advanced")), adv_section: "addon_broker", addon_broker: "on", addon_broker_confirm: "yes" });
    await post({ ...(await base("m4c", "save_abilities")), addon_grant_ids: "home-assistant", "addon_grant_home-assistant": "on" });
    assert.equal((await rowOf("m4c")).definition, before, "nothing turned on either");
  });
  _setSourcesForTest(null);
});
