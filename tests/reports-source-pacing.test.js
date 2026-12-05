// Per-host request pacing (`minIntervalMs`) on http_json and http_csv, and HTTP 429 -> `rate_limited`.
// Fake clock only: no test sleeps for real.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-source-pacing-"));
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
const { approveHost, proposeHost } = await import("../servers/gateway/reports/steps.js");
const { createReport } = await import("../servers/gateway/reports/store.js");
const { guardedRequest } = await import("../servers/shared/fetch-page.js");
const { httpCsvBlock } = await import("../servers/gateway/reports/blocks/sources/http-csv.js");
const { httpJsonBlock } = await import("../servers/gateway/reports/blocks/sources/http-json.js");
const { settingsHashOf } = await import("../servers/gateway/reports/source-approvals.js");
const { BLOCKS, validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { assembleDocument, itemLinks } = await import("../servers/gateway/reports/document.js");
const { markUntrusted } = await import("../servers/gateway/reports/untrusted-items.js");
const { defaultLayout } = await import("../servers/gateway/reports/email/default-layout.js");

const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const key = createKeychainKey({ crowHome: HOME });
let n = 0;
const open = [];
let inited = false;
async function freshDb() {
  if (!inited) {
    mkdirSync(join(root, "master"), { recursive: true });
    execFileSync(process.execPath, ["scripts/init-db.js"], {
      env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
    });
    inited = true;
  }
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}
after(() => {
  for (const db of open) { try { db.close(); } catch {} }
  rmSync(root, { recursive: true, force: true });
});
function deps() {
  return {
    loadSeed: () => ({ seed: key.seed }),
    loadKeychainKey: () => loadKeychainKey({ crowHome: HOME }),
    now: () => T0,
    crowHome: HOME,
  };
}
async function reportWithHosts(db, hosts) {
  const { id: reportId } = await createReport(db, { projectId: 7, owner: "owner", botId: "bot-1", title: "R" });
  for (const host of hosts) {
    await proposeHost(db, deps(), { reportId, host });
    await approveHost(db, deps(), { reportId, host, actor: OWNER });
  }
  return reportId;
}
const clockOf = () => {
  const c = { t: 1000, sleeps: [], now: () => c.t, sleep: async (ms) => { c.sleeps.push(ms); c.t += ms; } };
  return c;
};
function ctxOf(type, settings, over = {}) {
  return {
    db: null, deps: deps(), report: null, run: { trigger: "manual" }, live: null,
    block: { id: "src", type, settings }, blockId: "src",
    getState: async () => null, setState: () => { throw new Error("no state"); },
    fetch: null, mail: null, workspaceDir: null, log: () => {}, ...over,
  };
}
const json = (status = 200) => ({
  final_url: "https://example.com/a", http_status: status, content_type: "application/json", charset: "utf-8",
  buffer: Buffer.from('[{"a":1}]', "utf8"),
});
const csv = (status = 200, url = "https://example.com/a.csv") => ({
  final_url: url, http_status: status, content_type: "text/csv", charset: "utf-8", buffer: Buffer.from("a,b\n1,2\n", "utf8"),
});
const finalFor = (url, status = 200) => ({ ...json(status), final_url: url });

/** Two or more blocks of one run: they share one ctx.pacing, as runRecipe gives them. */
async function runBlocks(specs, { hosts = ["example.com", "other.example.org"] } = {}) {
  const db = await freshDb();
  const reportId = await reportWithHosts(db, hosts);
  const clock = clockOf();
  const calls = [];
  const shared = { pacing: undefined };
  const results = [];
  for (const spec of specs) {
    const block = spec.block === httpCsvBlock ? httpCsvBlock : httpJsonBlock;
    const ctx = ctxOf(block.type, spec.settings, {
      db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
      pacing: shared.pacing,
      fetch: async (url) => {
        calls.push({ url, t: clock.t });
        const a = spec.answer ?? (block === httpCsvBlock ? csv(200, url) : finalFor(url));
        return typeof a === "function" ? a(url) : a;
      },
    });
    const out = await block.run(ctx, {});
    shared.pacing = ctx.pacing;
    results.push(out);
  }
  return { results, calls, clock };
}

const J = (extra) => ({ block: httpJsonBlock, settings: { url: "https://example.com/a", ...extra } });
const C = (extra) => ({ block: httpCsvBlock, settings: { url: "https://example.com/a.csv", ...extra } });

test("minIntervalMs validates: integer 250..10000, on both blocks", () => {
  for (const block of [httpJsonBlock, httpCsvBlock]) {
    const v = (m) => block.validate({ url: "https://example.com/a", ...(m === undefined ? {} : { minIntervalMs: m }) });
    assert.deepEqual(v(), []);
    assert.deepEqual(v(250), []);
    assert.deepEqual(v(10000), []);
    assert.deepEqual(v(249), ["minIntervalMs"]);
    assert.deepEqual(v(10001), ["minIntervalMs"]);
    assert.deepEqual(v(500.5), ["minIntervalMs"]);
    assert.deepEqual(v("500"), ["minIntervalMs"]);
    assert.deepEqual(v(NaN), ["minIntervalMs"]);
    assert.deepEqual(v(null), ["minIntervalMs"]);
  }
});

test("an out-of-range minIntervalMs in a stored recipe is bad_settings at run, before any request", async () => {
  const { results, calls } = await runBlocks([J({ minIntervalMs: 5 })]);
  assert.match(results[0].sourceError.message, /bad_settings/);
  assert.equal(calls.length, 0);
});

test("same host: the second block starts at least minIntervalMs after the first (fake clock)", async () => {
  const { results, calls, clock } = await runBlocks([J({ minIntervalMs: 2000 }), J({ minIntervalMs: 2000 })]);
  assert.ok(results.every((r) => Array.isArray(r.items)));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].t - calls[0].t, 2000);
  assert.deepEqual(clock.sleeps, [2000]);
});

test("a gap already elapsed adds no sleep; the remainder only is slept", async () => {
  const db = await freshDb();
  const reportId = await reportWithHosts(db, ["example.com"]);
  const clock = clockOf();
  const mk = (over) => ctxOf("http_json", { url: "https://example.com/a", minIntervalMs: 1000 }, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock }, ...over,
  });
  const c1 = mk({ fetch: async (u) => finalFor(u) });
  await httpJsonBlock.run(c1, {});
  clock.t += 400;
  const c2 = mk({ pacing: c1.pacing, fetch: async (u) => finalFor(u) });
  await httpJsonBlock.run(c2, {});
  assert.deepEqual(clock.sleeps, [600]);
  clock.t += 5000;
  const c3 = mk({ pacing: c1.pacing, fetch: async (u) => finalFor(u) });
  await httpJsonBlock.run(c3, {});
  assert.deepEqual(clock.sleeps, [600], "a gap already elapsed sleeps nothing");
});

test("http_json then http_csv on one host are spaced too, and a setting-less block earlier still counts", async () => {
  const { calls, clock } = await runBlocks([J({}), C({ minIntervalMs: 1500 })]);
  assert.equal(calls[1].t - calls[0].t, 1500);
  assert.deepEqual(clock.sleeps, [1500]);
});

test("a block with no minIntervalMs never sleeps", async () => {
  const { calls, clock } = await runBlocks([J({}), J({}), J({})]);
  assert.equal(calls.length, 3);
  assert.deepEqual(clock.sleeps, []);
});

test("other hosts are undelayed", async () => {
  const { calls, clock } = await runBlocks([
    J({ minIntervalMs: 5000 }),
    { block: httpJsonBlock, settings: { url: "https://other.example.org/b", minIntervalMs: 5000 } },
  ]);
  assert.equal(calls.length, 2);
  assert.deepEqual(clock.sleeps, []);
  assert.equal(calls[1].t, calls[0].t);
});

test("pacing is per run: a fresh run (no shared pacing) never waits on an earlier run", async () => {
  const a = await runBlocks([J({ minIntervalMs: 5000 })]);
  const b = await runBlocks([J({ minIntervalMs: 5000 })]);
  assert.deepEqual(a.clock.sleeps, []);
  assert.deepEqual(b.clock.sleeps, []);
});

test("the total wait in one run is capped: a block that would exceed it fails pacing_limit and sends nothing", async () => {
  const specs = Array.from({ length: 12 }, () => J({ minIntervalMs: 10000 }));
  const { results, calls, clock } = await runBlocks(specs);
  const failed = results.findIndex((r) => r.sourceError);
  assert.ok(failed > 0, "some later block must fail");
  assert.match(results[failed].sourceError.message, /pacing_limit/);
  assert.equal(calls.length, failed, "the refused block sent no request");
  assert.ok(clock.sleeps.reduce((s, x) => s + x, 0) <= 60000);
  assert.ok(clock.sleeps.every((s) => s <= 10000));
});

test("http_csv tiles keep their own gap and honour a larger minIntervalMs", async () => {
  const tiles = [1, 2, 3].map((a) => ({ min_lat: a, max_lat: a + 1, min_long: a + 10, max_long: a + 11 }));
  const { results, calls } = await runBlocks([C({ tiles, minIntervalMs: 2500 })]);
  assert.ok(Array.isArray(results[0].items), JSON.stringify(results[0]));
  assert.equal(calls.length, 3);
  assert.equal(calls[1].t - calls[0].t, 2500);
  assert.equal(calls[2].t - calls[1].t, 2500);
});

test("HTTP 429 fails the block as rate_limited, with no retry (json and csv)", async () => {
  for (const spec of [J({}), C({})]) {
    const { results, calls } = await runBlocks([{ ...spec, answer: (u) => ({ ...finalFor(u, 429), http_status: 429 }) }]);
    assert.match(results[0].sourceError.message, /^rate_limited$/);
    assert.equal(calls.length, 1, "no retry");
  }
});

test("a 429 with Retry-After or a body still says only rate_limited (nothing echoed)", async () => {
  const { results } = await runBlocks([{
    ...J({}),
    answer: (u) => ({ ...finalFor(u, 429), buffer: Buffer.from("secret-ish body"), headers: { "retry-after": "30" } }),
  }]);
  assert.equal(results[0].sourceError.message, "rate_limited");
});

test("other non-2xx statuses are still http_error", async () => {
  const { results } = await runBlocks([{ ...J({}), answer: (u) => finalFor(u, 503) }]);
  assert.match(results[0].sourceError.message, /http_error/);
});

test("minIntervalMs is inside sourcesHash (settings hash moves)", async () => {
  const a = settingsHashOf({ type: "http_json", settings: { url: "https://example.com/a", minIntervalMs: 500 } });
  const b = settingsHashOf({ type: "http_json", settings: { url: "https://example.com/a", minIntervalMs: 600 } });
  assert.notEqual(a, b);
});
