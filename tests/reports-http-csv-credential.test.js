// G2: the `http_csv` source takes a `credential: {host}` setting, through the SAME code as `http_json`
// (imported from http-json.js, not copied). Fixtures are synthetic: example.com, a made-up secret.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-http-csv-cred-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;

const { createDbClient } = await import("../servers/db.js");
const { createKeychainKey, loadKeychainKey } = await import("../servers/gateway/keychain/key.js");
const { REPORTS_BUNDLE, saveServiceSecret } = await import("../servers/gateway/keychain/store.js");
const {
  approveCredential, approveHost, injectHashOf, proposeCredential, proposeHost,
} = await import("../servers/gateway/reports/steps.js");
const { createReport } = await import("../servers/gateway/reports/store.js");
const { httpCsvBlock } = await import("../servers/gateway/reports/blocks/sources/http-csv.js");
const { BLOCKS, validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");

const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const SECRET = "s3cr3t+value/with=list&more";
const SECRET_FORMS = Object.freeze([
  SECRET,
  encodeURIComponent(SECRET),
  Buffer.from(SECRET, "utf8").toString("base64"),
]);
const HEADER_RULE = Object.freeze({
  header: "Authorization", format: "Bearer {}", pathPrefixes: ["/v1/export"], methods: ["GET"],
});
const QUERY_RULE = Object.freeze({ query: "api_key", pathPrefixes: ["/v1/export"], methods: ["GET"] });
const URL_OK = "https://example.com/v1/export/data.csv";
const CRED = Object.freeze({ host: "example.com" });
const CSV = "id,name\r\n1,alpha\r\n2,beta\r\n";
const key = createKeychainKey({ crowHome: HOME });
const open = [];

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
});
after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}
const deps = () => ({
  loadSeed: () => ({ seed: key.seed }),
  loadKeychainKey: () => loadKeychainKey({ crowHome: HOME }),
  now: () => T0,
  crowHome: HOME,
});

async function reportWithCredential(db, { host = "example.com", inject = HEADER_RULE, secret = SECRET } = {}) {
  const { id: reportId } = await createReport(db, { projectId: 7, owner: "owner", botId: "bot-1", title: "R" });
  await proposeHost(db, deps(), { reportId, host });
  await approveHost(db, deps(), { reportId, host, actor: OWNER });
  const connectionUuid = "11111111-1111-4111-8111-111111111111";
  await saveServiceSecret(db, key, {
    connectionUuid, bundleId: REPORTS_BUNDLE, envKey: "REPORT_CREDENTIAL", label: "report credential", secret,
  });
  await proposeCredential(db, deps(), { reportId, host, connectionUuid, inject });
  const { rows } = await db.execute({
    sql: "SELECT connection_uuid, inject_json FROM report_credentials WHERE report_id = ? AND host = ?",
    args: [reportId, host],
  });
  await approveCredential(db, deps(), {
    reportId, host, connectionUuid: rows[0].connection_uuid,
    injectHash: injectHashOf(JSON.parse(rows[0].inject_json)), actor: OWNER,
  });
  return reportId;
}

function ctxOf(settings, over = {}) {
  return {
    db: null, deps: deps(), report: null, run: { trigger: "manual" }, live: null,
    block: { id: "src", type: "http_csv", settings }, blockId: "src",
    getState: async () => null, setState: () => { throw new Error("no state"); },
    fetch: null, mail: null, workspaceDir: null, log: () => {}, ...over,
  };
}

function answer(body, { contentType = "text/csv", finalUrl = URL_OK, status = 200 } = {}) {
  return {
    final_url: finalUrl, http_status: status, content_type: contentType, charset: "utf-8",
    buffer: Buffer.from(body, "utf8"),
  };
}

function assertNoSecret(value, where) {
  for (const form of SECRET_FORMS) {
    assert.equal(String(value).includes(form), false, `${where} carries no secret form`);
  }
}

const run = (settings, over) => httpCsvBlock.run(ctxOf(settings, over), {});

test("validate takes credential {host} with http_json's error codes, and refuses it with tiles", () => {
  const base = { url: URL_OK };
  const V = (extra) => httpCsvBlock.validate({ ...base, ...extra });
  assert.deepEqual(V({ credential: CRED }), []);
  assert.deepEqual(V({ credential: "example.com" }), ["credential"]);
  assert.deepEqual(V({ credential: null }), ["credential"]);
  assert.deepEqual(V({ credential: {} }), ["credential.host"]);
  assert.deepEqual(V({ credential: { host: "Example.com" } }), ["credential.host"]);
  assert.deepEqual(V({ credential: { host: "example.com", token: "x" } }), ["credential.token"]);
  const tile = { min_lat: 1, max_lat: 2, min_long: 1, max_long: 2 };
  assert.deepEqual(V({ credential: CRED, tiles: [tile] }), ["credential.tiles"]);
  // the recipe store accepts a credentialed http_csv block
  assert.deepEqual(validateRecipe({ blocks: [{ id: "s", type: "http_csv", settings: { ...base, credential: CRED } }] }), []);
});

test("a credentialed request sends the header on the first hop only to its approved host, and reads items", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const calls = [];
  const out = await run({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId },
    fetch: async (url, request) => { calls.push({ url, request }); return answer(CSV); },
  });
  assert.deepEqual(out.items, [{ id: "1", name: "alpha" }, { id: "2", name: "beta" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL_OK);
  assert.equal(calls[0].request.headers.Authorization, `Bearer ${SECRET}`);
  assertNoSecret(JSON.stringify(out), "the items");
});

test("a query credential rides the first request URL only", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db, { inject: QUERY_RULE });
  const calls = [];
  const out = await run({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId },
    fetch: async (url, request) => { calls.push({ url, request }); return answer(CSV); },
  });
  assert.equal(out.items.length, 2);
  assert.equal(new URL(calls[0].url).searchParams.get("api_key"), SECRET);
  assert.equal(calls[0].request.headers, undefined);
  assertNoSecret(JSON.stringify(out), "the items");
});

test("a credential is refused (credential_not_allowed) for the wrong host, port, scheme, path or method, with no request", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const getless = await reportWithCredential(db, { inject: { ...HEADER_RULE, methods: ["POST"] } });
  const calls = [];
  const fetch = async (url) => { calls.push(url); return answer(CSV); };
  const cases = [
    [{ url: URL_OK, credential: { host: "other.example.com" } }, reportId, "credential host differs from the URL host"],
    [{ url: "https://example.com:8443/v1/export/data.csv", credential: CRED }, reportId, "another port"],
    [{ url: "http://example.com/v1/export/data.csv", credential: CRED }, reportId, "http scheme"],
    [{ url: "https://example.com/v1/exportx/data.csv", credential: CRED }, reportId, "a path outside the prefix"],
    [{ url: "https://example.com/v1/export/%2e%2e/x.csv", credential: CRED }, reportId, "an encoded path"],
    [{ url: URL_OK, credential: CRED }, getless, "a rule that does not cover GET"],
  ];
  for (const [settings, rid, where] of cases) {
    const out = await run(settings, { db, report: { id: rid }, fetch });
    assert.deepEqual(out, { sourceError: { message: "credential_not_allowed" } }, where);
  }
  assert.deepEqual(calls, [], "nothing was sent");
  // no stored credential at all
  const bare = await createReport(db, { projectId: 7, owner: "owner", botId: "bot-1", title: "B" });
  await proposeHost(db, deps(), { reportId: bare.id, host: "example.com" });
  await approveHost(db, deps(), { reportId: bare.id, host: "example.com", actor: OWNER });
  const none = await run({ url: URL_OK, credential: CRED }, { db, report: { id: bare.id }, fetch });
  assert.deepEqual(none, { sourceError: { message: "credential_not_allowed" } });
  assert.deepEqual(calls, []);
});

test("tiles with a credential is refused at run as bad_settings, with no request", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const calls = [];
  const tile = { min_lat: 1, max_lat: 2, min_long: 1, max_long: 2 };
  const out = await run({ url: URL_OK, credential: CRED, tiles: [tile] }, {
    db, report: { id: reportId }, fetch: async (url) => { calls.push(url); return answer(CSV); },
  });
  assert.deepEqual(out, { sourceError: { message: "bad_settings" } });
  assert.deepEqual(calls, []);
});

test("a body that echoes the credential is credential_echoed, in every spelling and inside a quoted cell", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const settings = { url: URL_OK, credential: CRED };
  const bodies = {
    raw: `id,note\r\n1,${SECRET}\r\n`,
    percent: `id,note\r\n1,${encodeURIComponent(SECRET)}\r\n`,
    base64: `id,note\r\n1,${Buffer.from(SECRET).toString("base64")}\r\n`,
    header: `id,note\r\n1,Bearer ${SECRET}\r\n`,
    quoted: `id,note\r\n1,"he said ""${SECRET}"""\r\n`,
    inHeaderRow: `id,${SECRET}\r\n1,x\r\n`,
  };
  for (const [where, body] of Object.entries(bodies)) {
    const out = await run(settings, { db, report: { id: reportId }, fetch: async () => answer(body) });
    assert.deepEqual(out, { sourceError: { message: "credential_echoed" } }, where);
  }
  const fine = await run(settings, { db, report: { id: reportId }, fetch: async () => answer(CSV) });
  assert.equal(fine.items.length, 2);
});

test("a source error never carries the credential: not the answer, not the thrown text, not the log", async () => {
  const db = await freshDb();
  const headerId = await reportWithCredential(db);
  const queryId = await reportWithCredential(db, { inject: QUERY_RULE });
  const settings = { url: URL_OK, credential: CRED };
  const logged = [];
  const log = (...args) => logged.push(JSON.stringify(args));

  const echoed = await run(settings, { db, report: { id: headerId }, log, fetch: async () => answer(`a\r\n${SECRET}\r\n`) });
  assert.deepEqual(echoed, { sourceError: { message: "credential_echoed" } });
  assertNoSecret(JSON.stringify(echoed), "a credential_echoed answer");

  let quoted = "";
  const thrown = await run(settings, {
    db, report: { id: queryId }, log,
    fetch: async (url) => {
      quoted = `request to ${url} failed`;
      throw Object.assign(new Error(quoted), { code: "ECONNREFUSED" });
    },
  });
  assert.deepEqual(thrown, { sourceError: { message: "fetch_failed" } });
  assert.equal(quoted.includes(encodeURIComponent(SECRET)), true, "the thrown text really held the URL");
  assertNoSecret(JSON.stringify(thrown), "a fetch_failed answer");

  const failed = await run(settings, {
    db, report: { id: headerId }, log, fetch: async () => answer(`a\r\n${SECRET}\r\n`, { status: 500 }),
  });
  assert.deepEqual(failed, { sourceError: { message: "http_error" } });
  assertNoSecret(JSON.stringify(failed), "an http_error answer");

  // an error whose own message quotes the secret, thrown with an unknown code
  const odd = await run(settings, {
    db, report: { id: headerId }, log, fetch: async () => { throw new Error(`boom ${SECRET}`); },
  });
  assertNoSecret(JSON.stringify(odd), "an unknown error");

  assertNoSecret(logged.join("\n"), "ctx.log");
});

test("through the run engine, sourceErrors, warnings, items and the log carry no secret form", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const recipe = { blocks: [{ id: "csv", type: "http_csv", settings: { url: URL_OK, credential: CRED } }] };
  const logged = [];
  const base = {
    testSeams: true, log: (...args) => logged.push(JSON.stringify(args)),
  };
  const report = { id: reportId, project_id: 7 };
  const cases = {
    echoBody: async () => answer(`a\r\n${SECRET}\r\n`),
    errorBodyWithSecret: async () => answer(`a\r\n${SECRET}\r\n`, { status: 502 }),
    throwQuotingSecret: async () => { throw Object.assign(new Error(`bad ${SECRET}`), { code: "ECONNRESET" }); },
  };
  for (const [where, testFetch] of Object.entries(cases)) {
    const out = await runRecipe(db, { ...base, testFetch }, { report, recipe, run: { trigger: "manual" } });
    assert.equal(out.sourceErrors.length, 1, where);
    assert.deepEqual(out.items, [], where);
    assertNoSecret(JSON.stringify(out), `the ${where} run result`);
    // what the executor persists as block_log and error_text is built from these fields
    assertNoSecret(JSON.stringify({ e: out.sourceErrors, w: out.warnings }), `${where} block_log source`);
  }
  assertNoSecret(logged.join("\n"), "the run log");
  // and a good run reads the rows
  const ok = await runRecipe(db, { ...base, testFetch: async () => answer(CSV) }, { report, recipe, run: { trigger: "manual" } });
  assert.equal(ok.items.length, 2);
  assert.deepEqual(ok.sourceErrors, []);
});

test("a credentialed redirect stays on its origin and inside its path prefixes", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const calls = [];
  await run({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId }, fetch: async (url, request) => { calls.push({ url, request }); return answer(CSV); },
  });
  const hop = (href) => calls[0].request.onHop(new URL(href));
  assert.equal(hop("https://example.com/v1/export/2.csv"), true);
  assert.equal(hop("https://example.com/v2/export.csv"), false, "same origin, outside the prefixes");
  assert.equal(hop("https://other.example.net/v1/export/x.csv"), false, "another origin");
  assert.equal(hop("http://example.com/v1/export/x.csv"), false, "another scheme");
  const refused = await run({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId },
    fetch: async () => { throw Object.assign(new Error("redirect refused"), { code: "EREDIRECT_REFUSED" }); },
  });
  assert.deepEqual(refused, { sourceError: { message: "redirect_refused" } });

  // an uncredentialed request keeps the plain host rule only
  const plain = await run({ url: "https://example.com/plain.csv" }, {
    db, report: { id: reportId }, fetch: async (url, request) => { calls.push({ url, request }); return answer(CSV); },
  });
  assert.equal(plain.items.length, 2);
  assert.equal(calls[1].request.headers, undefined);
});

test("a final_url on another host is host_unapproved after a credentialed fetch", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const out = await run({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId },
    fetch: async () => answer(CSV, { finalUrl: "https://elsewhere.example.net/x.csv" }),
  });
  assert.deepEqual(out, { sourceError: { message: "host_unapproved" } });
});

test("the owner's User-Agent rides with the credential, and a user-agent credential conflicts with it", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const calls = [];
  const fetch = async (url, request) => { calls.push({ url, request }); return answer(CSV); };
  const both = await run({ url: URL_OK, credential: CRED, userAgent: "Reader/1.0" }, { db, report: { id: reportId }, fetch });
  assert.equal(both.items.length, 2);
  assert.equal(calls[0].request.headers.Authorization, `Bearer ${SECRET}`);
  assert.equal(calls[0].request.headers["User-Agent"], "Reader/1.0");

  const agentRule = { header: "user-agent", format: "Reader {}", pathPrefixes: ["/v1/export"], methods: ["GET"] };
  const agentId = await reportWithCredential(db, { inject: agentRule });
  calls.length = 0;
  let claims = 0;
  const conflict = await run({ url: URL_OK, credential: CRED, userAgent: "Reader/1.0" }, {
    db, report: { id: agentId }, fetch, extraStepClaim: async () => { claims += 1; return true; },
  });
  assert.equal(conflict.sourceError.message, "user_agent_conflict");
  assert.deepEqual(calls, []);
  assert.equal(claims, 0, "a refused request spends nothing");
});

test("the day's extra-step claim is taken once, only when the credential is allowed", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  let claims = 0;
  const extraStepClaim = async () => { claims += 1; return true; };
  const fetch = async () => answer(CSV);
  await run({ url: "https://example.com/v1/other.csv", credential: CRED }, { db, report: { id: reportId }, fetch, extraStepClaim });
  assert.equal(claims, 0, "a refused credential spends nothing");
  await run({ url: URL_OK }, { db, report: { id: reportId }, fetch, extraStepClaim });
  assert.equal(claims, 0, "an uncredentialed request spends nothing");
  await run({ url: URL_OK, credential: CRED }, { db, report: { id: reportId }, fetch, extraStepClaim });
  assert.equal(claims, 1);
  const capped = await run({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId }, fetch,
    extraStepClaim: async () => { throw Object.assign(new Error("cap"), { code: "cap_reached" }); },
  }).catch((err) => err);
  assert.equal(capped.code, "cap_reached", "the executor records the cap against this block");
});

test("the credential setting is inside sourcesHash: setting it, or changing its host, moves the seal", () => {
  const recipeOf = (settings) => ({ blocks: [{ id: "s", type: "http_csv", settings }] });
  const none = sourcesHash(recipeOf({ url: URL_OK }), BLOCKS);
  const withCred = sourcesHash(recipeOf({ url: URL_OK, credential: CRED }), BLOCKS);
  const otherHost = sourcesHash(recipeOf({ url: URL_OK, credential: { host: "api.example.com" } }), BLOCKS);
  assert.notEqual(none, withCred);
  assert.notEqual(withCred, otherHost);
  assert.equal(withCred, sourcesHash(recipeOf({ credential: CRED, url: URL_OK }), BLOCKS), "key order is irrelevant");
});

test("with credential and tiles together (validate bypassed) no request is made", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const calls = [];
  const tile = { min_lat: 1, max_lat: 2, min_long: 1, max_long: 2 };
  for (const tiles of [[tile], [tile, { ...tile, min_lat: 3, max_lat: 4 }]]) {
    const out = await run({ url: URL_OK, credential: CRED, tiles }, {
      db, report: { id: reportId }, fetch: async (url) => { calls.push(url); return answer(CSV); },
      extraStepClaim: async () => { calls.push("claim"); return true; },
    });
    assert.deepEqual(out, { sourceError: { message: "bad_settings" } });
  }
  assert.deepEqual(calls, [], "no request and no claim");
});

test("the store refuses an http_csv block with both credential and tiles", () => {
  const tile = { min_lat: 1, max_lat: 2, min_long: 1, max_long: 2 };
  const errors = validateRecipe({
    blocks: [{ id: "s", type: "http_csv", settings: { url: URL_OK, credential: CRED, tiles: [tile] } }],
  });
  assert.notDeepEqual(errors, []);
  assert.match(JSON.stringify(errors), /credential\.tiles/);
});

test("prepareCredential refuses an unapproved host itself and returns no secret", async () => {
  const { prepareCredential } = await import("../servers/gateway/reports/blocks/sources/http-json.js");
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  let claims = 0;
  const ctx = ctxOf({ url: URL_OK, credential: CRED }, {
    db, report: { id: reportId }, extraStepClaim: async () => { claims += 1; return true; },
  });
  const secrets = [];
  const refused = await prepareCredential(ctx, ctx.block.settings, new URL(URL_OK), "", secrets, () => false);
  assert.deepEqual(refused, { code: "host_unapproved" });
  assert.deepEqual(secrets, []);
  assert.equal(claims, 0, "nothing spent");
  assertNoSecret(JSON.stringify(refused), "the refusal");
  // a missing rule is refused too, never treated as approved
  const missing = await prepareCredential(ctx, ctx.block.settings, new URL(URL_OK), "", [], undefined);
  assert.deepEqual(missing, { code: "host_unapproved" });
  // approved: resolves
  const ok = await prepareCredential(ctx, ctx.block.settings, new URL(URL_OK), "", secrets, () => true);
  assert.equal(ok.headers.Authorization, `Bearer ${SECRET}`);
});
