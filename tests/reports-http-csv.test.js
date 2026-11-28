// The `http_csv` source block: one CSV document from one approved host, read as trusted items.
// Every guard is http_json's own (imported), so these tests pin that the block really goes through them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-http-csv-"));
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

test("http_csv is registered as a source block with http_json's flags", async () => {
  const { httpJsonBlock } = await import("../servers/gateway/reports/blocks/sources/http-json.js");
  assert.equal(httpCsvBlock.type, "http_csv");
  assert.equal(httpCsvBlock.kind, httpJsonBlock.kind);
  assert.equal(httpCsvBlock.sourceBearing, httpJsonBlock.sourceBearing);
  const good = { blocks: [{ id: "s", type: "http_csv", settings: { url: "https://example.com/a.csv" } }] };
  assert.deepEqual(validateRecipe(good), []);
  const bad = { blocks: [{ id: "s", type: "http_csv", settings: { url: "https://example.com/a.csv", credential: { host: "example.com" } } }] };
  assert.notDeepEqual(validateRecipe(bad), [], "the recipe store refuses a credential on http_csv");
});

test("an approved host gives items from CSV, quoted commas, newlines and doubled quotes included", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  let request;
  const out = await httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId },
    fetch: async (url, req) => { request = req; return answer(CSV); },
  }), {});
  assert.equal(out.items.length, 3);
  assert.deepEqual(out.items[0], {
    "Listing Page URL (Redfin)": "https://www.example.com/home/1", Note: "Has, a comma", Price: "100",
  });
  assert.equal(out.items[1].Note, "Two\nlines");
  assert.equal(out.items[2].Note, "She said \"hi\"");
  assert.equal(request.accept, "text/csv, text/plain;q=0.9, */*;q=0.5");
});

test("an unapproved host is refused before any request", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "other.example.com");
  const calls = [];
  const out = await httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async (url) => { calls.push(url); return answer(CSV); },
  }), {});
  assert.deepEqual(out, { sourceError: { message: "host_unapproved" } });
  assert.deepEqual(calls, []);
});

test("a redirect to an unapproved host is refused and never requested", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "a.example.com");
  seen.a.length = 0;
  seen.b.length = 0;
  const out = await httpCsvBlock.run(ctxOf({ url: `http://a.example.com:${portA}/cross` }, {
    db, report: { id: reportId },
    fetch: (url, req) => guardedRequest(url, { ...req, lookup, isAllowedAddress: allowAll }),
  }), {});
  assert.deepEqual(out, { sourceError: { message: "redirect_refused" } });
  assert.equal(seen.a.length, 1);
  assert.equal(seen.b.length, 0);
});

test("a final_url on another host gives no items", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const out = await httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId },
    fetch: async () => answer(CSV, { finalUrl: "https://elsewhere.example.net/data.csv" }),
  }), {});
  assert.deepEqual(out, { sourceError: { message: "host_unapproved" } });
});

test("a private address is refused", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "private.example.com");
  const out = await httpCsvBlock.run(ctxOf({ url: "http://private.example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: (url, req) => guardedRequest(url, { ...req, lookup }),
  }), {});
  assert.deepEqual(out, { sourceError: { message: "blocked_address" } });
});

test("a body over the byte cap is refused", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "a.example.com");
  const out = await httpCsvBlock.run(ctxOf({ url: `http://a.example.com:${portA}/big` }, {
    db, report: { id: reportId },
    fetch: (url, req) => guardedRequest(url, { ...req, lookup, isAllowedAddress: allowAll }),
  }), {});
  assert.deepEqual(out, { sourceError: { message: "too_large" } });
});

test("a real request over the guard reads the CSV", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "a.example.com");
  const out = await httpCsvBlock.run(ctxOf({ url: `http://a.example.com:${portA}/data.csv` }, {
    db, report: { id: reportId },
    fetch: (url, req) => guardedRequest(url, { ...req, lookup, isAllowedAddress: allowAll }),
  }), {});
  assert.equal(out.items.length, 3);
});

test("a row wider than the header, and a header-less document, are bad_csv", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const run = (body) => httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async () => answer(body),
  }), {});
  assert.deepEqual(await run("a,b\n1,2,3\n"), { sourceError: { message: "bad_csv" } });
  assert.deepEqual(await run(",,\n1,2,3\n"), { sourceError: { message: "bad_csv" } });
});

test("a clearly JSON or HTML content type is bad_response; csv, text and no type are read", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const run = (contentType) => httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async () => answer("a,b\n1,2\n", { contentType }),
  }), {});
  for (const type of ["application/json", "text/html; charset=utf-8", "application/ld+json", "application/xhtml+xml"]) {
    assert.deepEqual(await run(type), { sourceError: { message: "bad_response" } }, type);
  }
  for (const type of ["text/csv", "text/plain", "application/octet-stream", "application/vnd.ms-excel", ""]) {
    const out = await run(type);
    assert.deepEqual(out.items, [{ a: "1", b: "2" }], type);
  }
});

test("an error status and an empty body are refused", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const run = (a) => httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async () => a,
  }), {});
  assert.deepEqual(await run(answer(CSV, { status: 500 })), { sourceError: { message: "http_error" } });
  assert.deepEqual(await run(answer("")), { sourceError: { message: "bad_response" } });
});

test("validate refuses a credential and any unknown setting, and a bad url, method or agent", () => {
  assert.deepEqual(httpCsvBlock.validate({ url: "https://example.com/a.csv" }), []);
  assert.deepEqual(httpCsvBlock.validate({ url: "https://example.com/a.csv", method: "GET", userAgent: "x/1" }), []);
  assert.deepEqual(
    httpCsvBlock.validate({ url: "https://example.com/a.csv", credential: { host: "example.com" } }),
    ["credential"],
  );
  assert.deepEqual(httpCsvBlock.validate({ url: "https://example.com/a.csv", itemsPath: "x" }), ["itemsPath"]);
  assert.deepEqual(httpCsvBlock.validate({ url: "nope" }), ["url"]);
  assert.deepEqual(httpCsvBlock.validate({ url: "https://example.com/a.csv", method: "POST" }), ["method"]);
  assert.deepEqual(httpCsvBlock.validate({ url: "https://example.com/a.csv", userAgent: "a\r\nb" }), ["userAgent"]);
  assert.deepEqual(httpCsvBlock.validate(null), ["settings"]);
});

test("a stored credential setting is refused at run, and no request is made", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  let calls = 0;
  const out = await httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv", credential: { host: "example.com" } }, {
    db, report: { id: reportId }, fetch: async () => { calls += 1; return answer(CSV); },
  }), {});
  assert.deepEqual(out, { sourceError: { message: "bad_settings" } });
  assert.equal(calls, 0);
});

test("the items are trusted: their URLs are in itemLinks whatever the column is called", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const { items } = await httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async () => answer(CSV),
  }), {});
  const links = itemLinks(items);
  assert.ok(links.includes("https://www.example.com/home/1"));
  assert.ok(links.includes("https://www.example.com/home/3"));
  markUntrusted(items);
  assert.deepEqual(itemLinks(items), []);
});

test("full chain: a custom step's email keeps the links the http_csv items carry, and drops others", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const { items } = await httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async () => answer(CSV),
  }), {});
  const A = "https://www.example.com/home/1";
  const B = "https://www.example.com/home/not-in-the-csv";
  const html = `<p><a href="${A}">match</a> <a href="${B}">other</a></p>`;
  const { allowedLinks } = assembleDocument({ report: { id: "r" }, run: {}, sections: [], items });
  const out = defaultLayout({
    report: { title: "T" }, run: { status: "ok" }, document: { markdown: "x" },
    link: "https://crow.example.com/r/x", deliveryMode: "email_full", allowedLinks, override: { html, text: "" },
  });
  const hrefs = [...out.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(hrefs.includes(A), "the CSV's URL survives");
  assert.equal(hrefs.includes(B), false, "a URL the CSV does not carry does not");
});

test("the userAgent setting is the User-Agent header actually sent", async () => {
  const db = await freshDb();
  const reportId = await reportWithHost(db, "a.example.com");
  seen.a.length = 0;
  const out = await httpCsvBlock.run(ctxOf({ url: `http://a.example.com:${portA}/data.csv`, userAgent: "probe-agent/7" }, {
    db, report: { id: reportId },
    fetch: (url, req) => guardedRequest(url, { ...req, lookup, isAllowedAddress: allowAll }),
  }), {});
  assert.equal(out.items.length, 3);
  assert.equal(seen.a.at(-1).headers["user-agent"], "probe-agent/7");
});

test("CSV size budget: column cap, truncation at MAX_ITEMS, amplification input refused quickly (http_csv and workspace_file)", async () => {
  const { workspaceFileBlock } = await import("../servers/gateway/reports/blocks/sources/workspace-file.js");
  const { writeFileSync } = await import("node:fs");
  const db = await freshDb();
  const reportId = await reportWithHost(db);
  const viaHttp = (body) => httpCsvBlock.run(ctxOf({ url: "https://example.com/data.csv" }, {
    db, report: { id: reportId }, fetch: async () => answer(body),
  }), {});
  const wsDir = join(root, "ws");
  mkdirSync(wsDir, { recursive: true });
  const viaFile = async (body) => {
    writeFileSync(join(wsDir, "t.csv"), body);
    return workspaceFileBlock.run({ block: { settings: { path: "t.csv" } }, workspaceDir: wsDir }, {});
  };
  const cols = (n) => Array.from({ length: n }, (_, k) => "c" + k).join(",");
  const BAD = { sourceError: { message: "bad_csv" } };
  const amplification = cols(20000) + "\n" + Array.from({ length: 5000 }, () => "x").join("\n") + "\n";
  for (const run of [viaHttp, viaFile]) {
    const started = Date.now();
    assert.deepEqual(await run(amplification), BAD);
    assert.ok(Date.now() - started < 5000, "refused quickly");
    assert.deepEqual(await run(cols(257) + "\n1\n"), BAD);
    const ok = await run(cols(256) + "\n1,2\n3,4\n5,6\n");
    assert.equal(ok.items.length, 3);
    assert.equal(Object.keys(ok.items[0]).length, 256);
    const wide = await run(cols(256) + "\n" + Array.from({ length: 5000 }, () => Array(256).fill("v").join(",")).join("\n") + "\n");
    assert.equal(wide.items.length, 5000);
    const narrow = await run(cols(10) + "\n" + Array.from({ length: 6000 }, () => "1,2,3,4,5,6,7,8,9,10").join("\n") + "\n");
    assert.equal(narrow.items.length, 5000);
  }
});

test("csv: one very long line of commas is refused while the row grows", async () => {
  const { parseCsv } = await import("../servers/gateway/reports/blocks/sources/csv.js");
  const started = Date.now();
  assert.throws(() => parseCsv("a" + ",".repeat(2_000_000) + "\n"), (err) => err.code === "bad_csv");
  assert.ok(Date.now() - started < 2000);
});
