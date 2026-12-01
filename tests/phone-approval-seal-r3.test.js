/**
 * Phone approval seal, review round 3.
 *
 *  (d) the voice base_url is judged against the gateway's own rules (CLAUDE.md "A request never
 *      makes the gateway fetch itself") at approve AND at dial: a forbidden address is refused,
 *      this host only at a vouched model port and the exact model path with no key, a name that
 *      does not resolve is refused, and the judged address is pinned into the seal and handed to
 *      the runner, so a DNS change between approve and dial refuses the call.
 *  minors: bounded tz / currency / owner name; a busy lock never loses a refusal; the edit route
 *      validates before it revokes; an approval max age; the ledger lock's stale judgement and
 *      token-checked release.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import express from "express";
import { createDbClient } from "../servers/db.js";
import { ensureKey } from "../servers/shared/token-mac.js";
import { createPhoneApprovals } from "../servers/shared/phone-approval-seal.js";
import { initPhoneTables } from "../bundles/phone/server/init-tables.js";
import * as store from "../bundles/phone/server/store.js";
import { validatePlan } from "../bundles/phone/server/plan.js";
import { createDispatcher, SETTINGS_CHANGED, VOICE_REFUSED } from "../bundles/phone/server/dispatcher.js";

const ROOT = resolve(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "phone-seal-r3-"));
after(() => rmSync(HOME, { recursive: true, force: true }));

function freshHome() {
  const home = mkdtempSync(join(HOME, "h-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  return home;
}
let botN = 0;
async function newPlan(db, number) {
  const plan = validatePlan({ business_name: "Smile", number, goal: "Book a cleaning", language: "en", limits: {}, shareable: { name: "Casey" } });
  return (await store.createPlan(db, plan, { kind: "bot", id: "r3-bot-" + (++botN) }, null)).call_id;
}

// A resolver the test controls: models.example.com answers whatever `dns.answer` says.
const dns = { answer: "203.0.113.5" };
const fam = (a) => (a.includes(":") ? 6 : 4);
const lookupFn = (host, _opts, cb) => {
  // `dns.answer` is one address or a list (A and AAAA answers together).
  if (host === "models.example.com") return cb(null, [].concat(dns.answer).map((a) => ({ address: a, family: fam(a) })));
  if (host === "localhost") return cb(null, [{ address: "127.0.0.1", family: 4 }]);
  return cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));
};
const GATEWAY_PORT = 3999;
const OWN = new Set(["127.0.0.1", "::1", "0.0.0.0"]);
// The vouch seam: every own-host port counts as a known model server, so only the phone rules
// (gateway port, exact path, no key) decide.
const vouchAll = async (_u, dials) => ({ local: true, address: Array.isArray(dials) && dials[0] ? dials[0] : null });

async function harness({ settings = [], providers = [] } = {}) {
  const home = freshHome();
  const saved = { CROW_HOME: process.env.CROW_HOME, CROW_APP_ROOT: process.env.CROW_APP_ROOT, PORT: process.env.PORT };
  process.env.CROW_HOME = home; process.env.CROW_APP_ROOT = ROOT; process.env.PORT = String(GATEWAY_PORT);
  const db = createDbClient(join(home, "crow.db"));
  await db.executeMultiple(`CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE providers (id TEXT PRIMARY KEY, base_url TEXT, api_key TEXT, host TEXT, disabled INTEGER DEFAULT 0);`);
  for (const [k, v] of [["phone_tcpa_ack", "true"], ["phone_owner_name", "Casey"], ...settings]) await db.execute({ sql: "INSERT INTO dashboard_settings (key, value) VALUES (?, ?)", args: [k, v] });
  for (const p of providers) await db.execute({ sql: "INSERT INTO providers (id, base_url, api_key, host) VALUES (?, ?, ?, ?)", args: [p.id, p.base_url, p.api_key ?? null, p.host ?? "cloud"] });
  await initPhoneTables(db);
  const approvals = createPhoneApprovals({ crowHome: home });
  const voiceGuard = { lookupFn, ownAddrs: OWN, knownLocalTargetFn: vouchAll };
  const routes = await import("../bundles/phone/panel/routes.js");
  const router = routes.default((req, res, next) => { req.dashboardSession = "local"; next(); }, { db, startDispatcher: false, approvals, csrf: (q, r, n) => n(), voiceGuard,
    runner: { stop: async () => ({}), events: async () => ({ events: [], done: false }) },
    authority: { isLocalDashboardSession: async () => true, stepUpOk: async () => true, totpRequired: async () => false } });
  const app = express(); app.use(router);
  const http = app.listen(0); await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${http.address().port}`;
  const started = [];
  const runner = { start: async (call, token, model, ownerName) => { started.push({ id: call.id, model, ownerName }); return { ok: true }; },
    stop: async () => {}, events: async () => ({ events: [], done: false, active: true }) };
  // The dispatcher as the gateway builds it: settings resolved from the DB, the voice judged by the routes' judge.
  const dispatcher = async () => {
    const st = await routes.resolveCallSettings(db);
    return createDispatcher({ db, runner,
      deps: { approvals, notify: async () => {}, deliver: async () => ({ via: "notify_only" }), judgeVoice: (ep) => routes.judgeVoiceEndpoint(ep, voiceGuard) },
      settings: () => ({ ownerName: st.ownerName, ownerNumber: null, dailyCap: 10, line: "fake", model: (call) => (call.allow_cloud && st.cloud ? st.cloud : st.local) }) });
  };
  return { db, approvals, base, started, dispatcher, close: async () => { await new Promise((r) => http.close(r)); try { db.close(); } catch {}
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
}
const getJson = (base, p) => fetch(base + p).then((r) => r.json());
const postJson = (base, p, b) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
async function approve(h, id, extra = {}) {
  const { call } = await getJson(h.base, `/api/phone/calls/${id}`);
  const r = await postJson(h.base, `/api/phone/calls/${id}/approve`, { business_confirmed: true, plan_hash: call.plan_hash, ...extra });
  return { status: r.status, body: await r.json(), call };
}

// ─── (d) the voice target ─────────────────────────────────────────────────────

test("(d) a cloud-metadata base_url is refused at approve (shown as refused, never sealed)", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "meta/m1"]], providers: [{ id: "meta", base_url: "http://169.254.169.254/v1", api_key: "sk-x" }] });
  try {
    const id = await newPlan(h.db, "555-555-0111");
    const r = await approve(h, id, { allow_cloud: true });
    assert.equal(r.call.approval_preview?.cloud?.refused, true, "the page says the address is refused");
    assert.equal(r.status, 409); assert.equal(r.body.error, "voice_target_refused");
    assert.equal((await store.getCall(h.db, id)).status, "awaiting_approval");
  } finally { await h.close(); }
});

test("(d) the gateway's own port (its /llm/v1 door) is refused even though it is vouched", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "gw/m1"]], providers: [{ id: "gw", base_url: `http://127.0.0.1:${GATEWAY_PORT}/llm/v1`, api_key: "sk-x" }] });
  try {
    const id = await newPlan(h.db, "555-555-0112");
    const r = await approve(h, id, { allow_cloud: true });
    assert.equal(r.status, 409); assert.equal(r.body.error, "voice_target_refused");
  } finally { await h.close(); }
});

test("(d) an own-host /llm/v1 path on any other port is refused (only the exact /v1/chat/completions model path)", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "sib/m1"]], providers: [{ id: "sib", base_url: "http://127.0.0.1:3008/llm/v1", api_key: "sk-x" }] });
  try {
    const r = await approve(h, await newPlan(h.db, "555-555-0113"), { allow_cloud: true });
    assert.equal(r.status, 409); assert.equal(r.body.error, "voice_target_refused");
  } finally { await h.close(); }
});

test("(d) a name that does not resolve is refused", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "nx/m1"]], providers: [{ id: "nx", base_url: "http://no-such-host.example.net/v1", api_key: "sk-x" }] });
  try {
    const r = await approve(h, await newPlan(h.db, "555-555-0114"), { allow_cloud: true });
    assert.equal(r.status, 409); assert.equal(r.body.error, "voice_target_refused");
  } finally { await h.close(); }
});

test("(d) a vouched own-host model port is allowed, sealed at its literal, and the runner gets NO key", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "loc/m1"]], providers: [{ id: "loc", base_url: "http://localhost:18111/v1", api_key: "sk-local" }] });
  try {
    const id = await newPlan(h.db, "555-555-0115");
    const r = await approve(h, id, { allow_cloud: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = await store.getCall(h.db, id);
    assert.equal(c.approval_context.voice.address, "127.0.0.1");
    assert.equal(c.approval_context.voice.credential, false);
    await (await h.dispatcher()).tick();
    assert.equal(h.started.length, 1);
    const m = h.started[0].model;
    assert.equal(m.dial_address, "127.0.0.1");
    assert.equal(m.base_url, "http://localhost:18111/v1");
    assert.ok(!m.api_key, "no credential rides a request that lands on this host");
  } finally { await h.close(); }
});

test("(d) round 4: a remote name is sealed by its canonical endpoint (not an IP); the runner gets the literal judged at dial, and the key", async () => {
  dns.answer = "203.0.113.5";
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://Models.Example.com/v1/", api_key: "sk-cloud" }] });
  try {
    const id = await newPlan(h.db, "555-555-0116");
    const a = await approve(h, id, { allow_cloud: true });
    assert.equal(a.status, 200);
    assert.equal(a.call.approval_preview.cloud.class, "remote", "the page shows the host as a remote one");
    assert.equal(a.call.approval_preview.cloud.address, null, "the page shows no IP for a remote host");
    const v = (await store.getCall(h.db, id)).approval_context.voice;
    assert.equal(v.class, "remote"); assert.equal(v.address, null);
    assert.equal(v.endpoint, "https://models.example.com:443/v1", "canonical: lower-case host, explicit port, one trailing slash removed");
    await (await h.dispatcher()).tick();
    assert.equal(h.started.length, 1);
    assert.equal(h.started[0].model.dial_address, "203.0.113.5");
    assert.equal(h.started[0].model.api_key, "sk-cloud");
  } finally { await h.close(); }
});

test("(d) round 4: a rotating DNS answer between approve and dial still dials, at an address judged at dial", async () => {
  dns.answer = "203.0.113.5";
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const id = await newPlan(h.db, "555-555-0117");
    assert.equal((await approve(h, id, { allow_cloud: true })).status, 200);
    dns.answer = ["203.0.113.9", "2001:db8::9"];
    await (await h.dispatcher()).tick();
    assert.equal(h.started.length, 1);
    assert.ok(["203.0.113.9", "2001:db8::9"].includes(h.started[0].model.dial_address));
  } finally { dns.answer = "203.0.113.5"; await h.close(); }
});

for (const [what, answer] of [
  ["a link-local A answer among good ones", ["203.0.113.9", "169.254.169.254"]],
  ["an own-host answer among good ones", ["203.0.113.9", "127.0.0.1"]],
  ["a NAT64 AAAA answer embedding the metadata address", ["203.0.113.9", "64:ff9b::a9fe:a9fe"]],
  ["a NAT64 AAAA answer embedding loopback", ["64:ff9b::7f00:1"]],
  ["an IPv4-mapped loopback AAAA answer", ["::ffff:127.0.0.1"]],
]) {
  test(`(d) round 4: a dial-time answer with ${what} refuses the call`, async () => {
    dns.answer = "203.0.113.5";
    const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
    try {
      const id = await newPlan(h.db, "555-555-0124");
      assert.equal((await approve(h, id, { allow_cloud: true })).status, 200);
      dns.answer = answer;
      await (await h.dispatcher()).tick();
      assert.deepEqual(h.started, []);
      const c = await store.getCall(h.db, id);
      assert.equal(c.status, "done"); assert.equal(c.error, VOICE_REFUSED, "refused by the judge, not as a settings change");
    } finally { dns.answer = "203.0.113.5"; await h.close(); }
  });
}

test("(d) round 4: the same answers refuse at approve too (a NAT64 metadata AAAA)", async () => {
  dns.answer = ["203.0.113.9", "64:ff9b::a9fe:a9fe"];
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const r = await approve(h, await newPlan(h.db, "555-555-0125"), { allow_cloud: true });
    assert.equal(r.status, 409); assert.equal(r.body.error, "voice_target_refused");
  } finally { dns.answer = "203.0.113.5"; await h.close(); }
});

test("(d) round 4: a base_url with a query, or not absolute http(s), is refused", async () => {
  const { canonicalVoiceEndpoint } = await import("../bundles/phone/panel/routes.js");
  assert.equal(canonicalVoiceEndpoint("http://LOCALHOST:8080/v1/"), "http://localhost:8080/v1");
  assert.equal(canonicalVoiceEndpoint("http://bücher.example/v1"), "http://xn--bcher-kva.example:80/v1");
  for (const bad of ["https://models.example.com/v1?x=1", "https://models.example.com/v1#f", "ftp://models.example.com/v1", "models.example.com/v1", "https://u:p@models.example.com/v1", ""]) {
    assert.equal(canonicalVoiceEndpoint(bad), null, bad);
  }
});

test("(d) round 4: a class change between approve and dial (remote → own host) refuses", async () => {
  dns.answer = "203.0.113.5";
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "http://models.example.com:18111/v1", api_key: "sk-cloud" }] });
  try {
    const id = await newPlan(h.db, "555-555-0126");
    assert.equal((await approve(h, id, { allow_cloud: true })).status, 200);
    dns.answer = "127.0.0.1"; // now this host (and vouched): a different class
    await (await h.dispatcher()).tick();
    assert.deepEqual(h.started, []);
    assert.equal((await store.getCall(h.db, id)).error, SETTINGS_CHANGED, "own-host now: the sealed class differs");
  } finally { dns.answer = "203.0.113.5"; await h.close(); }
});

test("minor round 4: an unparseable run_after is refused at approve", async () => {
  const db = createDbClient(join(mkdtempSync(join(HOME, "db-")), "crow.db"));
  await initPhoneTables(db);
  const id = await newPlan(db, "555-555-0127");
  const { approvalViewHash } = await import("../bundles/phone/server/plan.js");
  await assert.rejects(store.approveCall(db, id, { expectedHash: approvalViewHash(await store.getCall(db, id)), runAfter: "not a time", session: "s" }),
    (e) => e.code === "invalid_run_after");
});

test("(d) a base_url moved to the metadata address after approval is refused at dial", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const id = await newPlan(h.db, "555-555-0118");
    assert.equal((await approve(h, id, { allow_cloud: true })).status, 200);
    await h.db.execute("UPDATE providers SET base_url='http://169.254.169.254/v1' WHERE id='rem'");
    await (await h.dispatcher()).tick();
    assert.deepEqual(h.started, []);
    assert.equal((await store.getCall(h.db, id)).status, "done");
  } finally { await h.close(); }
});

// ─── minors ───────────────────────────────────────────────────────────────────

test("minor: time_window.tz and max_price.currency are bounded", () => {
  assert.throws(() => validatePlan({ business_name: "S", number: "555-555-0101", goal: "g", limits: { time_window: { start: "09:00", end: "10:00", tz: "x".repeat(65) } } }), (e) => e.code === "invalid_plan");
  assert.throws(() => validatePlan({ business_name: "S", number: "555-555-0101", goal: "g", limits: { max_price: { amount: 5, currency: "USDOLLARS" } } }), (e) => e.code === "invalid_plan");
  assert.doesNotThrow(() => validatePlan({ business_name: "S", number: "555-555-0101", goal: "g", limits: { time_window: { start: "09:00", end: "10:00", tz: "America/Chicago" }, max_price: { amount: 5, currency: "USD" } } }));
});

test("minor: an owner name over 64 characters is refused by settings and at approve", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const s = await postJson(h.base, "/api/phone/settings", { ownerName: "x".repeat(65) });
    assert.equal(s.status, 400);
    await h.db.execute({ sql: "UPDATE dashboard_settings SET value=? WHERE key='phone_owner_name'", args: ["y".repeat(65)] }); // a bot's write
    const r = await approve(h, await newPlan(h.db, "555-555-0119"), { allow_cloud: true });
    assert.equal(r.status, 409); assert.equal(r.body.error, "owner_name_too_long");
  } finally { await h.close(); }
});

test("minor: the edit route validates first, so a bad edit leaves the approval valid", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const id = await newPlan(h.db, "555-555-0120");
    assert.equal((await approve(h, id, { allow_cloud: true, run_after: "2099-01-01T00:00:00Z" })).status, 400, "run_after too far is refused");
    assert.equal((await approve(h, id, { allow_cloud: true })).status, 200);
    const bad = await postJson(h.base, `/api/phone/calls/${id}/edit`, { edits: { language: "fr" } });
    assert.equal(bad.status, 400);
    assert.equal(h.approvals.verify(await store.getCall(h.db, id)).ok, true, "the approval survived the refused edit");
  } finally { await h.close(); }
});

test("minor: run_after more than 30 days out is refused at approve", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const far = new Date(Date.now() + 31 * 86400e3).toISOString();
    const r = await approve(h, await newPlan(h.db, "555-555-0121"), { allow_cloud: true, run_after: far });
    assert.equal(r.status, 400); assert.equal(r.body.error, "run_after_too_far");
  } finally { await h.close(); }
});

test("minor: an approval older than the max age no longer verifies and is pruned", async () => {
  const home = freshHome();
  let t = Date.now();
  const approvals = createPhoneApprovals({ crowHome: home, now: () => t });
  const db = createDbClient(join(mkdtempSync(join(HOME, "db-")), "crow.db"));
  await initPhoneTables(db);
  const id = await newPlan(db, "555-555-0122");
  const { approvalViewHash } = await import("../bundles/phone/server/plan.js");
  await store.approveCall(db, id, { expectedHash: approvalViewHash(await store.getCall(db, id)), seal: approvals.sealApproval, session: "s" });
  assert.equal(approvals.verify(await store.getCall(db, id)).ok, true);
  t += 32 * 86400e3;
  assert.equal(approvals.verify(await store.getCall(db, id)).ok, false);
  approvals.setDailyCap(5); // any write prunes
  const { readFileSync } = await import("node:fs");
  assert.equal(JSON.parse(readFileSync(approvals.ledgerPath(), "utf8")).calls[id], undefined);
});

test("minor: a busy lock while refusing changed settings defers the call; the refusal lands on the next tick", async () => {
  const h = await harness({ settings: [["phone_cloud_model", "rem/m2"]], providers: [{ id: "rem", base_url: "https://models.example.com/v1", api_key: "sk-cloud" }] });
  try {
    const id = await newPlan(h.db, "555-555-0123");
    assert.equal((await approve(h, id, { allow_cloud: true })).status, 200);
    await h.db.execute("UPDATE dashboard_settings SET value='Mallory' WHERE key='phone_owner_name'");
    const lock = h.approvals.ledgerPath() + ".lock";
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "someone-else" }), { mode: 0o600 });
    await (await h.dispatcher()).tick();
    assert.equal((await store.getCall(h.db, id)).status, "approved", "handed back, not failed with the approval still live");
    rmSync(lock);
    await (await h.dispatcher()).tick();
    const c = await store.getCall(h.db, id);
    assert.equal(c.error, SETTINGS_CHANGED);
    assert.equal(h.approvals.verify(c).ok, false, "the approval is spent");
  } finally { await h.close(); }
});

test("minor: a lock whose holder is dead is taken over at once; a live holder's lock is not", () => {
  const approvals = createPhoneApprovals({ crowHome: freshHome() });
  approvals.setDailyCap(5);
  const lock = approvals.ledgerPath() + ".lock";
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now(), token: "dead" }), { mode: 0o600 });
  assert.equal(approvals.setDailyCap(6), 6, "a dead pid's fresh lock is stale");
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "live" }), { mode: 0o600 });
  assert.throws(() => approvals.setDailyCap(7), (e) => e.code === "PHONE_LEDGER_BUSY");
  assert.ok(existsSync(lock), "a live holder's lock is never removed");
  rmSync(lock);
  assert.deepEqual(readdirSync(dirname(lock)).filter((f) => f.includes(".lock")), [], "no temp lock files left behind");
});
