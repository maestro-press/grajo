// The `http_csv` source block: one CSV document from one approved host, read as trusted items.
// Every guard is http_json's own (imported), so these tests pin that the block really goes through them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-http-csv-tiles-"));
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
const { httpCsvBlock, tileUrlMatchesBase, tileUrlOf, TILE_GAP_MS } = await import("../servers/gateway/reports/blocks/sources/http-csv.js");
const { settingsHashOf } = await import("../servers/gateway/reports/source-approvals.js");
const { BLOCKS, validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { assembleDocument, itemLinks } = await import("../servers/gateway/reports/document.js");
const { markUntrusted } = await import("../servers/gateway/reports/untrusted-items.js");
const { defaultLayout } = await import("../servers/gateway/reports/email/default-layout.js");

const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const key = createKeychainKey({ crowHome: HOME });
const open = [];
let serverA;
let serverB;
let portA;
let portB;
const seen = { a: [], b: [] };
const BIG = Buffer.alloc(5 * 1024 * 1024 + 10, "a,b\n");

const CSV = [
  "Listing Page URL (Redfin),Note,Price",
  "https://www.example.com/home/1,\"Has, a comma\",100",
  "https://www.example.com/home/2,\"Two\nlines\",200",
  "https://www.example.com/home/3,\"She said \"\"hi\"\"\",300",
  "",
].join("\r\n");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

before(async () => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
  serverA = http.createServer((req, res) => {
    seen.a.push({ url: req.url, headers: req.headers });
    req.url = req.url.split("?")[0];
    if (req.url === "/cross") {
      res.writeHead(302, { Location: `http://b.example.com:${portB}/final` });
      return res.end();
    }
    if (req.url === "/big") {
      res.writeHead(200, { "Content-Type": "text/csv" });
      return res.end(BIG);
    }
    if (req.url === "/data.csv") {
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8" });
      return res.end(CSV);
    }
    res.writeHead(404);
    return res.end();
  });
  portA = await listen(serverA);
  serverB = http.createServer((req, res) => {
    seen.b.push({ url: req.url });
    res.writeHead(200, { "Content-Type": "text/csv" });
    res.end("a\n1\n");
  });
  portB = await listen(serverB);
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  for (const server of [serverA, serverB]) {
    if (!server) continue;
    server.closeAllConnections();
    server.close();
  }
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

function deps() {
  return {
    loadSeed: () => ({ seed: key.seed }),
    loadKeychainKey: () => loadKeychainKey({ crowHome: HOME }),
    now: () => T0,
    crowHome: HOME,
  };
}

async function reportWithHost(db, host = "example.com") {
  const { id: reportId } = await createReport(db, { projectId: 7, owner: "owner", botId: "bot-1", title: "R" });
  await proposeHost(db, deps(), { reportId, host });
  await approveHost(db, deps(), { reportId, host, actor: OWNER });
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

function answer(body, { contentType = "text/csv", finalUrl = "https://example.com/data.csv", status = 200 } = {}) {
  return {
    final_url: finalUrl, http_status: status, content_type: contentType, charset: "utf-8",
    buffer: Buffer.from(body, "utf8"),
  };
}

const stubLookup = (table) => (hostname, options, callback) => {
  if (typeof options === "function") { callback = options; options = {}; }
  const address = table[hostname];
  if (!address) return process.nextTick(() => callback(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" })));
  if (options && options.all) return process.nextTick(() => callback(null, [{ address, family: 4 }]));
  return process.nextTick(() => callback(null, address, 4));
};
const lookup = stubLookup({
  "a.example.com": "127.0.0.1", "b.example.com": "127.0.0.1", "private.example.com": "127.0.0.1",
});
const allowAll = () => true;


const BASE = "https://example.com/map.csv";
const T = (a) => ({ min_lat: a, max_lat: a + 1, min_long: a + 10, max_long: a + 11 });
const V = (over) => httpCsvBlock.validate({ url: BASE, tiles: [T(1)], ...over });
const clockOf = () => {
  const c = { t: 1000, sleeps: [], now: () => c.t, sleep: async (ms) => { c.sleeps.push(ms); c.t += ms; } };
  return c;
};
const rowsCsv = (n, tag) => "id,name\n" + Array.from({ length: n }, (_, k) => `${tag}${k},n${k}`).join("\n") + "\n";
async function runTiles(settings, answers, over = {}) {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const calls = [];
  const clock = clockOf();
  const out = await httpCsvBlock.run(ctxOf(settings, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
    fetch: async (url, req) => {
      calls.push({ url, t: clock.t });
      const a = answers[calls.length - 1];
      if (a instanceof Error) throw a;
      return typeof a === "function" ? a(url, req) : a;
    },
    ...over,
  }), {});
  return { out, calls, clock };
}

test("tiles validation refusals", () => {
  assert.deepEqual(V({}), []);
  assert.deepEqual(V({ tiles: [] }), ["tiles"]);
  assert.deepEqual(V({ tiles: Array.from({ length: 64 }, (_, k) => T(k)) }), []);
  assert.deepEqual(V({ tiles: Array.from({ length: 65 }, (_, k) => T(k)) }), ["tiles"]);
  assert.deepEqual(V({ tiles: "x" }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), extra: 1 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ min_lat: 1, max_lat: 2, min_long: 3 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), min_lat: NaN }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), max_long: Infinity }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), min_lat: "1" }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), min_lat: -91 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), max_lat: 91 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), max_long: 181 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), min_long: -181 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), max_lat: 1 }] }), ["tiles"]);
  assert.deepEqual(V({ tiles: [{ ...T(1), min_long: 20 }] }), ["tiles"]);
  const t = T(1);
  assert.deepEqual(V({ tiles: [{ ...t, max_lat: t.min_lat + 0.00001 }] }), ["tiles"], "a span that rounds to nothing at 4 decimals is not a box");
  assert.deepEqual(V({ dedupeColumn: "id" }), []);
  assert.deepEqual(V({ dedupeColumn: "" }), ["dedupeColumn"]);
  assert.deepEqual(V({ dedupeColumn: "x".repeat(65) }), ["dedupeColumn"]);
  assert.deepEqual(V({ dedupeColumn: "a\nb" }), ["dedupeColumn"]);
  assert.deepEqual(httpCsvBlock.validate({ url: BASE, dedupeColumn: "id" }), ["dedupeColumn"]);
  assert.deepEqual(V({ url: BASE + "?min_lat=3" }), ["url"]);
  assert.deepEqual(httpCsvBlock.validate({ url: BASE + "?min_lat=3" }), [], "no tiles: unchanged");
  assert.deepEqual(V({ bogus: 1 }), ["bogus"]);
});

test("run refuses the same bad settings with bad_settings and no request", async () => {
  const bad = [
    { url: BASE, tiles: [] }, { url: BASE, tiles: [{ ...T(1), min_lat: NaN }] },
    { url: BASE, dedupeColumn: "id" }, { url: BASE + "?max_long=1", tiles: [T(1)] },
    { url: BASE, tiles: [T(1)], dedupeColumn: "" },
  ];
  for (const settings of bad) {
    const { out, calls } = await runTiles(settings, []);
    assert.deepEqual(out, { sourceError: { message: "bad_settings" } });
    assert.equal(calls.length, 0);
  }
});

test("each tile's URL sets exactly the four parameters; the gap is enforced; items are in tile order", async () => {
  const { out, calls, clock } = await runTiles(
    { url: BASE + "?area=tx&b=2", tiles: [T(1), { min_lat: 29.5, max_lat: 30.25, min_long: -98.1, max_long: -97.5 }] },
    [answer(rowsCsv(2, "a")), answer(rowsCsv(1, "b"))],
  );
  assert.equal(calls[0].url, "https://example.com/map.csv?area=tx&b=2&min_lat=1.0000&max_lat=2.0000&min_long=11.0000&max_long=12.0000");
  assert.equal(calls[1].url, "https://example.com/map.csv?area=tx&b=2&min_lat=29.5000&max_lat=30.2500&min_long=-98.1000&max_long=-97.5000");
  assert.deepEqual(out.items.map((r) => r.id), ["a0", "a1", "b0"]);
  assert.equal(out.warnings, undefined);
  assert.deepEqual(clock.sleeps, [TILE_GAP_MS]);
  assert.equal(calls[1].t - calls[0].t, TILE_GAP_MS);
});

test("no sleep when the previous request itself took longer than the gap", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const clock = clockOf();
  let n = 0;
  await httpCsvBlock.run(ctxOf({ url: BASE, tiles: [T(1), T(2), T(3)] }, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
    fetch: async () => { n += 1; clock.t += 1500; return answer(rowsCsv(1, "a" + n)); },
  }), {});
  assert.deepEqual(clock.sleeps, []);
});

test("the guard refuses a tile URL that differs from the base anywhere but the four keys", () => {
  const base = new URL(BASE + "?area=tx");
  const raw = (s) => new URL(s);
  assert.equal(tileUrlMatchesBase(base, raw(BASE + "?area=tx&min_lat=1.0000&max_lat=2.0000&min_long=3.0000&max_long=4.0000")), true);
  assert.equal(tileUrlMatchesBase(base, raw(BASE + "?min_lat=1.0000&max_lat=2.0000&min_long=3.0000&max_long=4.0000&area=tx")), false, "base query must come first");
  assert.equal(tileUrlMatchesBase(base, raw(BASE + "?area=tx&min_lat=1.0000&max_lat=2.0000&min_long=3.0000&max_long=4.0000&z=1")), false);
  assert.equal(tileUrlMatchesBase(base, raw(BASE + "?area=tx&min_lat=1&max_lat=2.0000&min_long=3.0000&max_long=4.0000")), false);
  assert.equal(tileUrlMatchesBase(base, raw(BASE + "?area=tx&min_lat=1.0000&min_lat=1.0000&max_lat=2.0000&min_long=3.0000&max_long=4.0000")), false);
  const good = tileUrlOf(base, T(1));
  assert.equal(tileUrlMatchesBase(base, good), true);
  const mutate = (fn) => { const u = new URL(good.href); fn(u); return u; };
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.host = "evil.example.net"; })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.pathname = "/other.csv"; })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.protocol = "http:"; })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.searchParams.set("area", "ca"); })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.searchParams.set("extra", "1"); })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.searchParams.delete("area"); })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.searchParams.append("min_lat", "9"); })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.searchParams.delete("max_lat"); })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.hash = "x"; })), false);
  assert.equal(tileUrlMatchesBase(base, mutate((u) => { u.username = "u"; })), false);
});

test("dedupeColumn keeps the first row per non-empty value and every empty-valued row", async () => {
  const { out } = await runTiles(
    { url: BASE, tiles: [T(1), T(2)], dedupeColumn: "id" },
    [answer("id,name\nx,1\ny,2\n,3\n"), answer("id,name\nx,4\n,5\nz,6\n")],
  );
  assert.deepEqual(out.items.map((r) => r.name), ["1", "2", "3", "5", "6"]);
});

test("a tile with 350 rows or more adds tile_capped:<index>", async () => {
  const { out } = await runTiles(
    { url: BASE, tiles: [T(1), T(2), T(3)] },
    [answer(rowsCsv(10, "a")), answer(rowsCsv(350, "b")), answer(rowsCsv(349, "c"))],
  );
  assert.deepEqual(out.warnings, [{ code: "tile_capped:1" }]);
  assert.equal(out.items.length, 10 + 350 + 349);
});

test("one failing tile fails the whole block, with today's codes, and later tiles are not requested", async () => {
  const cases = [
    [answer("a\n1\n", { status: 500 }), "http_error"],
    [answer("a\n1\n", { contentType: "text/html" }), "bad_response"],
    [answer("a,b\n1,2,3\n"), "bad_csv"],
    [Object.assign(new Error("x"), { code: "EBLOCKED" }), "blocked_address"],
  ];
  for (const [bad, code] of cases) {
    const { out, calls } = await runTiles({ url: BASE, tiles: [T(1), T(2), T(3)] }, [answer(rowsCsv(2, "a")), bad, answer(rowsCsv(1, "c"))]);
    assert.deepEqual(out, { sourceError: { message: code } });
    assert.equal(calls.length, 2);
  }
});

test("the byte cap is shared by all tiles", async () => {
  const chunk = Buffer.from("a\n" + "x".repeat(3 * 1024 * 1024) + "\n");
  const big = () => ({ ...answer(""), buffer: chunk });
  const { out, calls } = await runTiles({ url: BASE, tiles: [T(1), T(2), T(3)] }, [big(), big(), big()]);
  assert.deepEqual(out, { sourceError: { message: "too_large" } });
  assert.equal(calls.length, 2);
});

test("a redirect off the approved host on a later tile is refused", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "a.example.com");
  seen.a.length = 0;
  seen.b.length = 0;
  let n = 0;
  const out = await httpCsvBlock.run(ctxOf({ url: `http://a.example.com:${portA}/data.csv`, tiles: [T(1), T(2)] }, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clockOf() },
    fetch: (url, req) => {
      n += 1;
      const target = n === 2 ? url.replace("/data.csv", "/cross") : url;
      return guardedRequest(target, { ...req, lookup, isAllowedAddress: allowAll });
    },
  }), {});
  assert.deepEqual(out, { sourceError: { message: "redirect_refused" } });
  assert.equal(seen.b.length, 0);
});

test("a final_url off the approved host on a later tile is refused", async () => {
  const { out } = await runTiles({ url: BASE, tiles: [T(1), T(2)] }, [
    answer(rowsCsv(1, "a")), answer(rowsCsv(1, "b"), { finalUrl: "https://elsewhere.example.net/x.csv" }),
  ]);
  assert.deepEqual(out, { sourceError: { message: "host_unapproved" } });
});

test("changing one tile coordinate changes the approval's settings hash", () => {
  const block = (tiles) => ({ type: "http_csv", settings: { url: BASE, tiles } });
  const a = settingsHashOf(block([T(1), T(2)]));
  assert.equal(a, settingsHashOf(block([T(1), T(2)])));
  assert.notEqual(a, settingsHashOf(block([T(1), { ...T(2), max_long: T(2).max_long + 0.0001 }])));
  assert.notEqual(a, settingsHashOf({ type: "http_csv", settings: { url: BASE } }));
  assert.notEqual(a, settingsHashOf({ type: "http_csv", settings: { url: BASE, tiles: [T(1), T(2)], dedupeColumn: "id" } }));
});

test("the base query reaches the wire byte for byte, and the hash is kept", async () => {
  const { calls } = await runTiles({ url: "https://example.com/map.csv?q=a%20b&f&s=!#frag", tiles: [T(1)] }, [answer(rowsCsv(1, "a"))]);
  assert.equal(calls[0].url, "https://example.com/map.csv?q=a%20b&f&s=!&min_lat=1.0000&max_lat=2.0000&min_long=11.0000&max_long=12.0000#frag");
  const { calls: c2 } = await runTiles({ url: "https://example.com/map.csv?q=a%20b&f&s=!", tiles: [T(1)] }, [answer(rowsCsv(1, "a"))]);
  assert.ok(c2[0].url.startsWith("https://example.com/map.csv?q=a%20b&f&s=!&min_lat="));
});

test("the fake clock is ignored unless deps.testSeams is true", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const clock = clockOf();
  const out = await httpCsvBlock.run(ctxOf({ url: BASE, tiles: [T(1)] }, {
    db, report: { id: reportId }, tileClock: clock, deps: { ...deps(), tileClock: clock },
    fetch: async () => { clock.t += 1; return answer(rowsCsv(1, "a")); },
  }), {});
  assert.equal(out.items.length, 1);
  assert.equal(clock.t, 1001, "the injected clock was only touched by the fetch stub");
});

test("the whole tiles fetch has a 120 s deadline, the gap sleep included, and each request gets the time left", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const clock = clockOf();
  const timeouts = [];
  const out = await httpCsvBlock.run(ctxOf({ url: BASE, tiles: Array.from({ length: 10 }, (_, k) => T(k)) }, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock },
    fetch: async (url, req) => { timeouts.push(req.timeoutMs); clock.t += 40000; return answer(rowsCsv(1, "a" + timeouts.length)); },
  }), {});
  assert.deepEqual(out, { sourceError: { message: "fetch_failed" } });
  assert.deepEqual(timeouts, [15000, 15000, 15000]);
  const clock2 = clockOf();
  const t2 = [];
  await httpCsvBlock.run(ctxOf({ url: BASE, tiles: [T(1), T(2)] }, {
    db, report: { id: reportId }, deps: { ...deps(), testSeams: true, tileClock: clock2 },
    fetch: async (url, req) => { t2.push(req.timeoutMs); clock2.t += 118500; return answer(rowsCsv(1, "a" + t2.length)); },
  }), {});
  assert.deepEqual(t2, [15000, 1500 - 0], "the second request gets only what is left");
});

test("items stop at 5000, no further tile is fetched, and items_truncated is raised", async () => {
  const big = () => answer("id\n" + Array.from({ length: 3000 }, (_, k) => String(Math.random()) + k).join("\n") + "\n");
  const { out, calls } = await runTiles({ url: BASE, tiles: [T(1), T(2), T(3)] }, [big(), big(), big()]);
  assert.equal(out.items.length, 5000);
  assert.equal(calls.length, 2);
  assert.ok(out.warnings.some((w) => w.code === "items_truncated"));
  assert.ok(out.warnings.some((w) => w.code === "tile_capped:0"));
  const exact = await runTiles({ url: BASE, tiles: [T(1)] }, [answer("id\n" + Array.from({ length: 5000 }, (_, k) => k).join("\n") + "\n")]);
  assert.equal(exact.out.items.length, 5000);
  assert.ok(!exact.out.warnings.some((w) => w.code === "items_truncated"), "exactly 5000 on the last tile is not truncation");
});
