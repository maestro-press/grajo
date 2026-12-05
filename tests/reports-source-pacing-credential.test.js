// G5 review fixes: pacing runs before the credential claim, static refusals cost no wait, host keys are
// normalised, a redirect records the final host, tile pacing that cannot fit is refused at save, and
// two blocks of a real runRecipe share the pacing state. Fake clock only; synthetic example.com.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-pacing-cred-"));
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
const { httpCsvBlock, TILE_GAP_MS } = await import("../servers/gateway/reports/blocks/sources/http-csv.js");
const { httpJsonBlock, paceHost, PACING_TOTAL_WAIT_MS } = await import("../servers/gateway/reports/blocks/sources/http-json.js");
const { BLOCKS, validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");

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


const JSON_BODY = (url) => ({
  final_url: url, http_status: 200, content_type: "application/json", charset: "utf-8", buffer: Buffer.from('[{"a":1}]', "utf8"),
});
const clockOf = () => {
  const c = { t: 5000, sleeps: [], now: () => c.t, sleep: async (ms) => { c.sleeps.push(ms); c.t += ms; } };
  return c;
};
const BLOCKS_UNDER_TEST = [
  ["http_json", httpJsonBlock, "https://example.com/v1/export/data.json", JSON_BODY],
  ["http_csv", httpCsvBlock, URL_OK, (url) => answer(CSV, { finalUrl: url })],
];
/** A run whose wait budget is spent and whose last request to example.com started now: any gap is refused. */
const exhausted = (clock) => ({ lastStart: new Map([["example.com", clock.now()]]), waited: PACING_TOTAL_WAIT_MS });
function blockCtx(block, settings, over) {
  return { ...ctxOf(settings, over), block: { id: "src", type: block.type, settings } };
}

for (const [name, block, url, body] of BLOCKS_UNDER_TEST) {
  test(`${name}: a block refused for pacing_limit never takes the extra-step claim`, async () => {
    const db = await freshDb();
    const reportId = await reportWithCredential(db);
    const clock = clockOf();
    let claims = 0;
    const calls = [];
    const ctx = blockCtx(block, { url, credential: CRED, minIntervalMs: 1000 }, {
      db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock }, pacing: exhausted(clock),
      extraStepClaim: async () => { claims += 1; return true; },
      fetch: async (u) => { calls.push(u); return body(u); },
    });
    const out = await block.run(ctx, {});
    assert.equal(out.sourceError.message, "pacing_limit");
    assert.equal(claims, 0, "the claim is not spent on a block that pacing refused");
    assert.deepEqual(calls, []);
    assert.deepEqual(clock.sleeps, []);
  });

  test(`${name}: a statically refused credential (host mismatch) costs no wait`, async () => {
    const db = await freshDb();
    const reportId = await reportWithCredential(db);
    const clock = clockOf();
    const ctx = blockCtx(block, { url, credential: { host: "other.example.com" }, minIntervalMs: 1000 }, {
      db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
      pacing: { lastStart: new Map([["example.com", clock.now()]]), waited: 0 },
      fetch: async () => { throw new Error("no request"); },
    });
    const out = await block.run(ctx, {});
    assert.equal(out.sourceError.message, "credential_not_allowed");
    assert.deepEqual(clock.sleeps, [], "no sleep for a block that was going to be refused");
    assert.equal(ctx.pacing.waited, 0);
  });

  test(`${name}: a credentialed block is paced once, then sends`, async () => {
    const db = await freshDb();
    const reportId = await reportWithCredential(db);
    const clock = clockOf();
    let claims = 0;
    const ctx = blockCtx(block, { url, credential: CRED, minIntervalMs: 1000 }, {
      db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
      pacing: { lastStart: new Map([["example.com", clock.now()]]), waited: 0 },
      extraStepClaim: async () => { claims += 1; return true; },
      fetch: async (u) => body(u),
    });
    const out = await block.run(ctx, {});
    assert.ok(Array.isArray(out.items), JSON.stringify(out));
    assert.deepEqual(clock.sleeps, [1000]);
    assert.equal(claims, 1);
  });
}

test("http_csv validate and run refuse tile pacing that cannot fit the run's wait budget", async () => {
  const tiles = (count) => Array.from({ length: count }, (_, k) => ({ min_lat: k, max_lat: k + 1, min_long: k + 10, max_long: k + 11 }));
  const V = (count, minIntervalMs) => httpCsvBlock.validate({ url: "https://example.com/m.csv", tiles: tiles(count), minIntervalMs });
  // 64 tiles x (2000 - 1000) = 64000 > 60000
  assert.deepEqual(V(64, 2000), ["minIntervalMs"]);
  assert.deepEqual(V(64, 1900), [], "64 x 900 = 57600 fits");
  assert.deepEqual(V(64, 1000), [], "a gap no larger than the tile gap adds nothing");
  assert.deepEqual(V(64, 250), []);
  assert.equal(PACING_TOTAL_WAIT_MS, 60000);
  assert.equal(TILE_GAP_MS, 1000);
  assert.deepEqual(V(10, 10000), ["minIntervalMs"], "10 x 9000 = 90000");
  assert.deepEqual(V(6, 10000), [], "6 x 9000 = 54000");
  // a stored recipe that skipped validate is refused at run, before any request
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const out = await httpCsvBlock.run(ctxOf({ url: "https://example.com/m.csv", tiles: tiles(64), minIntervalMs: 2000 }, {
    db, report: { id: reportId }, fetch: async () => { throw new Error("no request"); },
  }), {});
  assert.equal(out.sourceError.message, "bad_settings");
});

test("the host key drops a trailing dot, so example.com. and example.com are one host", async () => {
  const clock = clockOf();
  const ctx = { deps: { testSeams: true, tileClock: clock } };
  assert.equal(await paceHost(ctx, "example.com.", 1000), true);
  assert.equal(await paceHost(ctx, "EXAMPLE.com", 1000), true);
  assert.deepEqual(clock.sleeps, [1000]);
});

test("a redirect to another approved host records that host's start too", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  await proposeHost(db, deps(), { reportId, host: "other.example.org" });
  await approveHost(db, deps(), { reportId, host: "other.example.org", actor: OWNER });
  const clock = clockOf();
  const make = (settings, fetch, pacing) => ({
    ...blockCtx(httpJsonBlock, settings, {
      db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock }, fetch, pacing,
    }),
  });
  const first = make({ url: "https://example.com/a" }, async () => JSON_BODY("https://other.example.org/landed"));
  assert.ok(Array.isArray((await httpJsonBlock.run(first, {})).items));
  assert.ok(first.pacing.lastStart.has("other.example.org"), "the final host is recorded");
  const second = make({ url: "https://other.example.org/b", minIntervalMs: 2000 }, async (u) => JSON_BODY(u), first.pacing);
  assert.ok(Array.isArray((await httpJsonBlock.run(second, {})).items));
  assert.deepEqual(clock.sleeps, [2000], "the redirect target was spaced from the first block");
  // the same for http_csv
  const third = { ...blockCtx(httpCsvBlock, { url: "https://example.com/a.csv" }, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
    fetch: async () => answer(CSV, { finalUrl: "https://other.example.org/x.csv" }), pacing: second.pacing,
  }) };
  await httpCsvBlock.run(third, {});
  assert.equal(third.pacing.lastStart.get("other.example.org"), clock.t);
});

test("through runRecipe, two blocks to one host share the run's pacing and a later run starts fresh", async () => {
  const db = await freshDb();
  const reportId = await reportWithCredential(db);
  const recipe = { blocks: [
    { id: "a", type: "http_json", settings: { url: "https://example.com/a", minIntervalMs: 1500 } },
    { id: "b", type: "http_json", settings: { url: "https://example.com/b", minIntervalMs: 1500 } },
  ] };
  const report = { id: reportId, project_id: 7 };
  const go = async () => {
    const clock = clockOf();
    const starts = [];
    const out = await runRecipe(db, {
      testSeams: true, tileClock: clock,
      testFetch: async (u) => { starts.push(clock.now()); return JSON_BODY(u); },
    }, { report, recipe, run: { trigger: "manual" } });
    return { out, starts, clock };
  };
  const one = await go();
  assert.deepEqual(one.out.sourceErrors, []);
  assert.deepEqual(one.starts.length, 2);
  assert.equal(one.starts[1] - one.starts[0], 1500);
  assert.deepEqual(one.clock.sleeps, [1500]);
  const two = await go();
  assert.equal(two.starts[1] - two.starts[0], 1500, "a new run has its own state and spaces its own blocks");
  assert.deepEqual(two.clock.sleeps, [1500]);
});
