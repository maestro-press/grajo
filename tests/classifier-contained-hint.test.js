/**
 * Bot Builder's safety-check hint for the case the install diagnosis found: the
 * `bot_safety_classifier` setting is a RAW endpoint, so the classifier selection
 * has no provider id, and on an instance whose bots run contained that endpoint
 * is reachable only when one of THIS instance's own door-eligible rows is served
 * at the same base URL. Otherwise every contained bot's Auto asks about every
 * command in Perch and refuses commands in channels — silently, until now.
 *
 * The state is decided by the SAME pure mapping the contained spawn uses
 * (containedClassifierDoorId in scripts/pi-bots/pi_contain_agent.mjs), so the
 * hint cannot drift from what the bridge really does.
 *
 * The contained signal is the bridge's own first condition
 * (`piSandboxMode(process.env) !== "off"`, bridge.mjs's containedSpawn).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "cls-hint-"));
const home = join(root, "home");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = join(root, "data");
delete process.env.CROW_DB_PATH;

let db, conn, getClassifierStatus, classifierStatusHtml, resetLocalModelVouchCache, invalidateRoleContext, OWN;
// The classifier's row is an own-host stub, so this instance's home vouches its
// port the way a native runtime does (a reservation in models/state.json).
const PORT = 18299;
const STORED_ENDPOINT = (url) => JSON.stringify({ url, model: "qwen3.5-4b" });

before(async () => {
  mkdirSync(join(home, "models"), { recursive: true });
  writeFileSync(join(home, "models", "state.json"),
    JSON.stringify({ reservations: { cls: { port: PORT, owner: { crowHome: home, pid: process.pid } } } }));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: process.env.CROW_DATA_DIR }, stdio: "pipe", cwd: new URL("..", import.meta.url).pathname,
  });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient();
  const Database = (await import("better-sqlite3")).default;
  conn = new Database(join(process.env.CROW_DATA_DIR, "crow.db"));
  ({ getClassifierStatus, classifierStatusHtml } = await import("../servers/gateway/dashboard/panels/bot-builder/classifier-status.js"));
  ({ resetLocalModelVouchCache } = await import("../servers/gateway/models/local-model-servers.js"));
  ({ invalidateRoleContext } = await import("../servers/shared/model-roles-store.js"));
  const { getOrCreateLocalInstanceId } = await import("../servers/gateway/instance-registry.js");
  OWN = getOrCreateLocalInstanceId();
  resetLocalModelVouchCache();
});
after(() => { try { conn.close(); } catch {} try { db && db.close && db.close(); } catch {} rmSync(root, { recursive: true, force: true }); });

const setSetting = (value) => conn.prepare(
  "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES ('bot_safety_classifier', ?)").run(value);
const clearSetting = () => conn.prepare("DELETE FROM dashboard_settings WHERE key='bot_safety_classifier'").run();
const insertRow = (id, baseUrl, { instanceId = OWN, disabled = 0, bundleId = "voice-bundle", models = [{ id: "qwen3.5-4b" }] } = {}) => conn.prepare(
  "INSERT OR REPLACE INTO providers (id, base_url, host, bundle_id, provider_type, models, disabled, instance_id) VALUES (?,?,'local',?,'openai-compat',?,?,?)")
  .run(id, baseUrl, bundleId, JSON.stringify(models), disabled, instanceId);

/** Run `fn` with CROW_PI_SANDBOX set the way an install's env would set it. */
const withSandboxEnv = async (value, fn) => {
  const prev = process.env.CROW_PI_SANDBOX;
  if (value === undefined) delete process.env.CROW_PI_SANDBOX;
  else process.env.CROW_PI_SANDBOX = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.CROW_PI_SANDBOX;
    else process.env.CROW_PI_SANDBOX = prev;
  }
};

test("contained + an endpoint no own row serves there: the new state, {ref} filled", async () => {
  conn.prepare("DELETE FROM providers").run();
  insertRow("crow-voice", `http://127.0.0.1:${PORT}/v1`);
  invalidateRoleContext();
  try {
    // Reachable through the map: the own row's door is built, so the state is ready.
    setSetting(STORED_ENDPOINT(`http://127.0.0.1:${PORT}/v1`));
    await withSandboxEnv(undefined, async () => {
      const ok = await getClassifierStatus(db, { probe: false });
      assert.equal(ok.state, "ready", JSON.stringify(ok));
      assert.equal(ok.source, "setting-endpoint");
    });
    // Same instance, an endpoint nothing here is served at.
    const stored = STORED_ENDPOINT("http://127.0.0.1:18297/v1");
    setSetting(stored);
    await withSandboxEnv(undefined, async () => {
      const st = await getClassifierStatus(db, { probe: false });
      assert.equal(st.state, "contained-unreachable", JSON.stringify(st));
      assert.equal(st.ref, stored, "{ref} is the setting's stored value");
      const html = await classifierStatusHtml(db, "en", { probe: false });
      assert.match(html, /data-state="contained-unreachable"/);
      assert.match(html, /The safety check is set to \{&quot;url&quot;:&quot;http:\/\/127\.0\.0\.1:18297\/v1&quot;,/, html);
      assert.match(html, /Add the model on the Models page, or pick another model for the safety check\./);
      assert.match(html, /href="\/dashboard\/model-catalog"/, "rendered like the misconfigured state");
      const es = await classifierStatusHtml(db, "es", { probe: false });
      assert.match(es, /ningún modelo de la página Modelos se sirve allí/);
    });
  } finally { clearSetting(); conn.prepare("DELETE FROM providers").run(); invalidateRoleContext(); }
});

test("uncontained: behaviour is unchanged, and an already-door endpoint is reachable", async () => {
  conn.prepare("DELETE FROM providers").run();
  insertRow("crow-voice", `http://127.0.0.1:${PORT}/v1`);
  invalidateRoleContext();
  try {
    setSetting(STORED_ENDPOINT("http://127.0.0.1:18297/v1"));
    await withSandboxEnv("off", async () => {
      const st = await getClassifierStatus(db, { probe: false });
      assert.equal(st.state, "ready", "an uncontained instance keeps today's state");
      const html = await classifierStatusHtml(db, "en", { probe: false });
      assert.doesNotMatch(html, /contained-unreachable/);
    });
    // A contained instance whose endpoint IS a provider door: the same mapping the
    // spawn uses finds its row, so there is nothing to warn about.
    setSetting(STORED_ENDPOINT("http://100.64.20.9:3001/llm/p/crow-voice/v1"));
    await withSandboxEnv(undefined, async () => {
      assert.equal((await getClassifierStatus(db, { probe: false })).state, "ready");
    });
  } finally { clearSetting(); conn.prepare("DELETE FROM providers").run(); invalidateRoleContext(); }
});

test("a row another instance wrote, a disabled row and a model-less row do not make the endpoint reachable", async () => {
  conn.prepare("DELETE FROM providers").run();
  invalidateRoleContext();
  const url = `http://127.0.0.1:${PORT}/v1`;
  try {
    setSetting(STORED_ENDPOINT(url));
    const rows = [
      { label: "peer row", row: { instanceId: "b".repeat(32) } },
      { label: "disabled row", row: { disabled: 1 } },
      { label: "row without the model", row: { models: [{ id: "other-model" }] } },
      { label: "row with no door", row: { bundleId: null } },
    ];
    for (const { label, row } of rows) {
      conn.prepare("DELETE FROM providers").run();
      insertRow("crow-voice", url, row);
      invalidateRoleContext();
      await withSandboxEnv(undefined, async () => {
        const st = await getClassifierStatus(db, { probe: false });
        assert.equal(st.state, "contained-unreachable", label + ": " + JSON.stringify(st));
      });
    }
  } finally { clearSetting(); conn.prepare("DELETE FROM providers").run(); invalidateRoleContext(); }
});

// ─── the FOREIGN-row wording ──────────────────────────────────────────────────
//
// "no model on the Models page is served there" is wrong when the address IS
// served by a row that matches in every way (enabled, openai-compat, serves the
// model, same normalized base URL) except that it is NOT this instance's own row
// (another instance's instance_id). Those cases get their own approved wording;
// every other case keeps the existing hint, character for character. The state,
// the mapping and the spawn behaviour do not change.

const FOREIGN_INSTANCE = "b".repeat(32);
const FOREIGN_KEY = "botbuilder.classifierContainedForeignRow";
const OLD_HINT_EN_TAIL = "no model on the Models page is served there";
const OLD_HINT_ES_TAIL = "ningún modelo de la página Modelos se sirve allí";
const OLD_HINT_EN = "The safety check is set to {ref}, but bots that run contained can't reach that address: " + OLD_HINT_EN_TAIL + ". Until it is, Auto asks about every command in Perch and refuses commands in channels. Add the model on the Models page, or pick another model for the safety check.";
const FOREIGN_EN = "The safety check is set to {ref}. A model another Crow instance added serves that address, and bots that run contained can only use this instance's own models. Until one of this instance's models serves it, Auto asks about every command in Perch and refuses commands in channels. Add the model on the Models page, or pick another model for the safety check.";
const FOREIGN_ES = "La verificación de seguridad apunta a {ref}. Esa dirección la sirve un modelo que añadió otra instancia de Crow, y los bots que se ejecutan aislados solo pueden usar los modelos propios de esta instancia. Hasta que uno de los modelos de esta instancia la sirva, Automático pregunta por cada comando en Perch y rechaza los comandos en los canales. Añade el modelo en la página Modelos o elige otro modelo para la verificación de seguridad.";

/** The same escaping the hint text goes through (escapeHtml). */
const escHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** The full hint text as it must appear inside the rendered HTML. */
const rendered = (text, ref) => escHtml(text.replace("{ref}", ref));

const clearProviders = () => { conn.prepare("DELETE FROM providers").run(); invalidateRoleContext(); };

/** Write the rows + the setting, then read the hint (both languages) and the state. */
async function hintFor({ rows = [], url, sandbox }) {
  clearProviders();
  for (const [id, opts] of rows) insertRow(id, opts.baseUrl || url, opts);
  setSetting(STORED_ENDPOINT(url));
  invalidateRoleContext();
  return withSandboxEnv(sandbox, async () => ({
    en: await classifierStatusHtml(db, "en", { probe: false }),
    es: await classifierStatusHtml(db, "es", { probe: false }),
    st: await getClassifierStatus(db, { probe: false }),
  }));
}

test("the foreign-row variant is the approved wording, and the existing hint is untouched", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  assert.deepEqual(translations[FOREIGN_KEY], { en: FOREIGN_EN, es: FOREIGN_ES });
  assert.equal(translations["botbuilder.classifierContainedUnreachable"].en, OLD_HINT_EN,
    "the existing hint keeps its wording exactly");
});

test("contained + the only matching row is another instance's: the foreign-row hint, {ref} filled", async () => {
  const url = `http://127.0.0.1:${PORT}/v1`;
  const stored = STORED_ENDPOINT(url);
  try {
    const out = await hintFor({ url, rows: [["peer-voice", { instanceId: FOREIGN_INSTANCE }]] });
    assert.equal(out.st.state, "contained-unreachable", JSON.stringify(out.st));
    assert.equal(out.st.ref, stored, "{ref} is still the setting's stored value");
    assert.match(out.en, /data-state="contained-unreachable"/, "the state itself does not change");
    assert.ok(out.en.includes(rendered(FOREIGN_EN, stored)), out.en);
    assert.ok(out.es.includes(rendered(FOREIGN_ES, stored)), out.es);
    assert.ok(!out.en.includes(OLD_HINT_EN_TAIL), "the wrong wording is not shown as well");
    assert.ok(!out.es.includes(OLD_HINT_ES_TAIL));
    assert.match(out.en, /href="\/dashboard\/model-catalog"/, "rendered like the misconfigured state, as before");
  } finally { clearSetting(); clearProviders(); }
});

test("contained + no row at that address at all: the existing hint, unchanged", async () => {
  const url = `http://127.0.0.1:${PORT}/v1`;
  const stored = STORED_ENDPOINT(url);
  try {
    // No row anywhere, and the same with a foreign row standing at ANOTHER address
    // (a near miss must not read as "served there" either).
    const cases = [{ rows: [] }, { rows: [["peer-elsewhere", { instanceId: FOREIGN_INSTANCE, baseUrl: "http://127.0.0.1:18298/v1" }]] }];
    for (const c of cases) {
      const out = await hintFor({ url, rows: c.rows });
      assert.equal(out.st.state, "contained-unreachable", JSON.stringify(out.st));
      assert.ok(out.en.includes(rendered(OLD_HINT_EN, stored)), out.en);
      assert.ok(!out.en.includes("A model another Crow instance added serves that address"), "never the variant");
      assert.ok(out.es.includes(OLD_HINT_ES_TAIL), out.es);
    }
  } finally { clearSetting(); clearProviders(); }
});

test("contained + an own matching row: ready, even with a foreign row beside it", async () => {
  const url = `http://127.0.0.1:${PORT}/v1`;
  try {
    const out = await hintFor({ url, rows: [
      ["crow-voice", {}],
      ["peer-voice", { instanceId: FOREIGN_INSTANCE }],
    ] });
    assert.equal(out.st.state, "ready", JSON.stringify(out.st));
    assert.doesNotMatch(out.en, /contained-unreachable/);
    assert.ok(!out.en.includes("A model another Crow instance added serves that address"));
  } finally { clearSetting(); clearProviders(); }
});

test("contained + a foreign row that does not stand at that address: the existing hint, not the variant", async () => {
  const url = `http://127.0.0.1:${PORT}/v1`;
  try {
    const rows = [
      { label: "another port", row: { instanceId: FOREIGN_INSTANCE, baseUrl: "http://127.0.0.1:18298/v1" } },
      { label: "not serving the model", row: { instanceId: FOREIGN_INSTANCE, models: [{ id: "other-model" }] } },
      { label: "disabled", row: { instanceId: FOREIGN_INSTANCE, disabled: 1 } },
    ];
    for (const { label, row } of rows) {
      const out = await hintFor({ url, rows: [["peer-voice", row]] });
      assert.equal(out.st.state, "contained-unreachable", label + ": " + JSON.stringify(out.st));
      assert.ok(out.en.includes(OLD_HINT_EN_TAIL), label + ": the existing hint stays");
      assert.ok(!out.en.includes("A model another Crow instance added serves that address"), label + ": not the variant");
    }
  } finally { clearSetting(); clearProviders(); }
});

test("uncontained + a foreign matching row: unchanged (no hint at all)", async () => {
  const url = `http://127.0.0.1:${PORT}/v1`;
  try {
    const out = await hintFor({ url, sandbox: "off", rows: [["peer-voice", { instanceId: FOREIGN_INSTANCE }]] });
    assert.equal(out.st.state, "ready", "an uncontained instance keeps today's state");
    assert.doesNotMatch(out.en, /contained-unreachable/);
    assert.ok(!out.en.includes("A model another Crow instance added serves that address"));
  } finally { clearSetting(); clearProviders(); }
});