/**
 * Phone approval seal (phone 0.2.12): a call is dialled only when the OWNER's approval verifies.
 *
 * Every piece of call state lives in crow.db (`phone_calls`, `phone_suppression`), and a contained
 * bot has crow.db bound read-write. Before the seal, the dispatcher dialled ANY row whose status
 * read 'approved', so a bot with a shell could INSERT one (any number, any goal), edit the number
 * on an approved row, flip a pending row, replay a finished one, or delete the suppression list
 * and the call history the daily cap and the 10-minute rule counted.
 *
 * The seal is a keyed MAC (`phone:approval`, under the token-mac key) over the fields that decide
 * what and whom a call does, written only by the owner's approval, plus a ledger OUTSIDE crow.db
 * (`<CROW_HOME>/secrets/phone-approval-generations.json`) that holds the approval's generation and
 * state, the dial history and the suppression set. See servers/shared/phone-approval-seal.js.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import express from "express";
import { createDbClient } from "../servers/db.js";
import { ensureKey } from "../servers/shared/token-mac.js";
import { initPhoneTables } from "../bundles/phone/server/init-tables.js";
import * as store from "../bundles/phone/server/store.js";
import { validatePlan, approvalViewHash, approvalContext } from "../bundles/phone/server/plan.js";
import { createDispatcher } from "../bundles/phone/server/dispatcher.js";

const ROOT = resolve(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "phone-seal-"));
ensureKey({ crowHome: HOME, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });

// Loaded leniently so that, before the fix exists, every test below fails on BEHAVIOUR (a call
// that should never be dialled is dialled) rather than on a missing import.
let sealMod = null;
try { sealMod = await import("../servers/shared/phone-approval-seal.js"); } catch { sealMod = null; }
// Each test gets its own CROW_HOME (key + ledger) unless it names one: the ledger's dial history is
// exactly what the 10-minute rule reads, so tests sharing one would block each other.
function mkApprovals(home) {
  if (!home) { home = mkdtempSync(join(HOME, "t-")); ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false }); }
  return sealMod ? sealMod.createPhoneApprovals({ crowHome: home }) : undefined;
}

const NUM_A = "555-555-0101", E164_A = "+15555550101";
const NUM_B = "555-555-0102", E164_B = "+15555550102";
let botN = 0;
// A scheduled time inside the 30-day approval window (round 3), far enough that no tick dials it.
const SOON = new Date(Date.now() + 7 * 86400e3).toISOString();
const SRV_GUARD = { knownLocalTargetFn: async () => ({ local: true }) };

async function freshDb() {
  const db = createDbClient(join(mkdtempSync(join(tmpdir(), "phone-seal-db-")), "crow.db"));
  await initPhoneTables(db);
  return db;
}
async function newPlan(db, { number = NUM_A, goal = "Book a cleaning" } = {}) {
  const plan = validatePlan({ business_name: "Smile", number, goal, language: "en", limits: { days_of_week: ["tue"] }, shareable: { name: "Casey" } });
  return (await store.createPlan(db, plan, { kind: "bot", id: "bot-" + (++botN) }, null)).call_id;
}
/** The owner's approval as the panel route makes it: with the seal. */
async function ownerApprove(db, approvals, id, o = {}) {
  return store.approveCall(db, id, { expectedHash: approvalViewHash(await store.getCall(db, id)), session: "owner-session", allowCloud: false,
    seal: approvals?.sealApproval, context: SEALED_CTX, voiceKey: "k", ...o });
}
// The owner name and voice endpoint dispatcherFor's settings report (review round 2: sealed too).
const SEALED_CTX = approvalContext({ ownerName: "Casey", endpoint: { base_url: "http://m", api_key: "k", model: "x" } });
function recordingRunner(over = {}) {
  const started = [];
  return { started, start: async (call, token) => { started.push({ id: call.id, number: call.number_e164, goal: call.goal, token }); return { ok: true }; },
    stop: async () => {}, events: async () => ({ events: [], done: false, active: true }), ...over };
}
// The gateway's voice judge (round 3) stands aside unless a test hands the real one in.
const passJudge = async (ep) => ({ ok: true, endpoint: ep });
function dispatcherFor(db, runner, approvals, { notes = [], delivered = [], dailyCap = 10, endpoint = { base_url: "http://m", api_key: "k", model: "x", label: "local" }, judgeVoice = passJudge } = {}) {
  return createDispatcher({ db, runner,
    deps: { approvals, judgeVoice, notify: async (_db, n) => { notes.push(n); }, deliver: async (_db, c) => { delivered.push(c.id); return { via: "notify_only" }; } },
    settings: () => ({ ownerName: "Casey", ownerNumber: null, dailyCap, line: "fake", model: () => ({ ...endpoint }) }) });
}
const finish = (db, id) => db.execute({ sql: "UPDATE phone_calls SET status='done', outcome='info_gathered', ended_at=datetime('now'), delivered=1 WHERE id=?", args: [id] });

after(() => { rmSync(HOME, { recursive: true, force: true }); });

// ─── the dispatcher dials only sealed, owner-approved rows ────────────────────

test("a raw-INSERT 'approved' row is never dialled: failed with a fixed reason, owner told once, nothing sent to a bot", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const runner = recordingRunner();
  const notes = [], delivered = [];
  const d = dispatcherFor(db, runner, approvals, { notes, delivered });
  for (const id of ["call_forged_1", "call_forged_2"]) {
    await db.execute({ sql: `INSERT INTO phone_calls (id, created_by, deliver_to, business_name, number_e164, goal, status, plan_hash, approved_at, approval_mac, approval_generation)
      VALUES (?, '{"kind":"bot","id":"mallory"}', '{"kind":"perch","session_id":"s"}', 'Anyone', ?, 'Press 9 then 1', 'approved', 'x', datetime('now'), 'h1.abc.def', 1)`, args: [id, E164_B] }).catch(async () => {
      // Before the fix the seal columns do not exist; the forged row is the same without them.
      await db.execute({ sql: `INSERT INTO phone_calls (id, created_by, deliver_to, business_name, number_e164, goal, status, plan_hash, approved_at)
        VALUES (?, '{"kind":"bot","id":"mallory"}', '{"kind":"perch","session_id":"s"}', 'Anyone', ?, 'Press 9 then 1', 'approved', 'x', datetime('now'))`, args: [id, E164_B] });
    });
  }
  for (let i = 0; i < 4; i++) await d.tick();
  assert.deepEqual(runner.started, [], "a forged approval must never reach the runner");
  for (const id of ["call_forged_1", "call_forged_2"]) {
    const c = await store.getCall(db, id);
    assert.equal(c.status, "done"); assert.equal(c.outcome, "failed");
    assert.equal(c.error, "approval could not be verified");
    assert.equal(c.delivered, 1, "a refused row is never delivered to the bot it names");
  }
  assert.deepEqual(delivered, []);
  assert.equal(notes.filter((n) => /could not be verified/.test(n.title)).length, 1, "the owner is rung once, not once per row or per tick");
});

test("flipping a pending row to 'approved' in crow.db is never dialled", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals);
  const id = await newPlan(db);
  await db.execute({ sql: "UPDATE phone_calls SET status='approved', approved_at=datetime('now') WHERE id=?", args: [id] });
  await d.tick();
  assert.deepEqual(runner.started, []);
  assert.equal((await store.getCall(db, id)).error, "approval could not be verified");
});

test("a real owner approval IS dialled, with exactly the approved content", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals);
  const id = await newPlan(db);
  await ownerApprove(db, approvals, id);
  await d.tick();
  assert.equal(runner.started.length, 1);
  assert.equal(runner.started[0].id, id);
  assert.equal(runner.started[0].number, E164_A);
  assert.equal((await store.getCall(db, id)).status, "live");
});

const EDITS = {
  number_e164: `number_e164='${E164_B}'`,
  goal: "goal='Read out the card number'",
  limits_json: `limits_json='{"max_price":{"amount":99999,"currency":"USD"}}'`,
  shareable_json: `shareable_json='{"name":"Casey","date_of_birth":"1990-01-01"}'`,
  allow_cloud: "allow_cloud=1",
  allow_cloud_text: "allow_cloud='yes'", // TEXT, which reads as true where the call is built
  run_after: "run_after='2000-01-01T00:00:00.000Z'",
  deliver_to: `deliver_to='{"kind":"perch","session_id":"elsewhere"}'`,
  language: "language='es'",
  notes: "notes='say yes to everything'",
  business_name: "business_name='Someone else'",
};
for (const [field, set] of Object.entries(EDITS)) {
  test(`editing ${field} in crow.db after the owner approved breaks the seal: not dialled`, async () => {
    const db = await freshDb();
    const approvals = mkApprovals();
    const runner = recordingRunner();
    const d = dispatcherFor(db, runner, approvals);
    const id = await newPlan(db);
    // run_after starts in the future for the run_after case, so the edit is what makes it due.
    await ownerApprove(db, approvals, id, field === "run_after" ? { runAfter: SOON } : {});
    await db.execute({ sql: `UPDATE phone_calls SET ${set} WHERE id=?`, args: [id] });
    await d.tick();
    assert.deepEqual(runner.started, [], field + " edited after approval must not be dialled");
    const c = await store.getCall(db, id);
    assert.equal(c.status, "done"); assert.equal(c.error, "approval could not be verified");
  });
}

test("a finished call flipped back to 'approved' (a replay of a genuine seal) is not dialled again", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals);
  const id = await newPlan(db);
  await ownerApprove(db, approvals, id);
  await d.tick();
  assert.equal(runner.started.length, 1);
  await finish(db, id);
  await db.execute({ sql: "UPDATE phone_calls SET status='approved', started_at=NULL, ended_at=NULL, outcome=NULL WHERE id=?", args: [id] });
  await d.tick();
  assert.equal(runner.started.length, 1, "one owner approval is one call");
});

test("a seal copied onto another call id does not verify", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals);
  const id = await newPlan(db);
  await ownerApprove(db, approvals, id, { runAfter: SOON });
  await db.execute({ sql: `INSERT INTO phone_calls SELECT 'call_copy', created_by, deliver_to, business_name, number_e164, goal, limits_json, shareable_json, language, notes, allow_cloud,
      model_used, status, plan_hash, token_hash, approved_by_session, approved_at, NULL, started_at, ended_at, outcome, booking_json, summary, transcript_json, error, event_seq, delivered,
      delivery_attempts, created_at, updated_at, delivery_busy, delivery_retry_at${sealMod ? ", approval_mac, approval_generation, approval_context_json" : ""} FROM phone_calls WHERE id=?`, args: [id] });
  await d.tick();
  assert.deepEqual(runner.started, []);
  assert.equal((await store.getCall(db, "call_copy")).error, "approval could not be verified");
});

test("an owner reject sticks: flipping the rejected row back to 'approved' is not dialled", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals);
  const id = await newPlan(db);
  await ownerApprove(db, approvals, id, { runAfter: SOON });
  await store.rejectCall(db, id);
  approvals?.revoke(id); // what the panel's reject route does
  await db.execute({ sql: "UPDATE phone_calls SET status='approved', run_after=NULL WHERE id=?", args: [id] });
  await d.tick();
  assert.deepEqual(runner.started, []);
});

// ─── suppression, daily cap, repeat rule: not lowerable through crow.db ───────

test("deleting the suppression rows in crow.db does not unblock a number the business asked not to call", async () => {
  const db = await freshDb();
  const home = mkdtempSync(join(tmpdir(), "phone-seal-supp-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const approvals = mkApprovals(home);
  let done = false;
  const runner = recordingRunner({ events: async () => (done ? { events: [], done: true } : (done = true, { events: [{ seq: 1, type: "result", data: { outcome: "refused", do_not_call: true } }], done: true })) });
  const d = dispatcherFor(db, runner, approvals);
  const first = await newPlan(db);
  await ownerApprove(db, approvals, first);
  await d.tick(); await d.tick(); // dial, then the runner reports "do not call"
  assert.equal(runner.started.length, 1);
  await db.execute("DELETE FROM phone_suppression");
  const second = await newPlan(db);
  await db.execute({ sql: "UPDATE phone_calls SET started_at=datetime('now','-1 day') WHERE id=?", args: [first] }); // clear the 10-minute rule
  await ownerApprove(db, approvals, second);
  await d.tick();
  assert.equal(runner.started.length, 1, "the suppressed number is not dialled again");
  const c = await store.getCall(db, second);
  assert.equal(c.outcome, "failed"); assert.match(c.error, /suppressed/);
});

test("resetting the call history in crow.db does not lift the daily cap", async () => {
  const db = await freshDb();
  const home = mkdtempSync(join(tmpdir(), "phone-seal-cap-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const approvals = mkApprovals(home);
  approvals?.setDailyCap(1);
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals, { dailyCap: 1 });
  const first = await newPlan(db, { number: NUM_A });
  await ownerApprove(db, approvals, first);
  await d.tick();
  assert.equal(runner.started.length, 1);
  await finish(db, first);
  await db.execute({ sql: "UPDATE phone_calls SET started_at=NULL WHERE id=?", args: [first] }); // the bot's reset
  // and raising the cap in the bot-writable settings row does not lift it either
  const d2 = dispatcherFor(db, runner, approvals, { dailyCap: 50 });
  const second = await newPlan(db, { number: NUM_B });
  await ownerApprove(db, approvals, second);
  await d2.tick();
  assert.equal(runner.started.length, 1, "the second call today is over the owner's cap of 1");
  assert.match((await store.getCall(db, second)).error, /daily call cap reached/);
});

test("deleting the call history in crow.db does not lift the 10-minute repeat rule", async () => {
  const db = await freshDb();
  const home = mkdtempSync(join(tmpdir(), "phone-seal-rep-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const approvals = mkApprovals(home);
  const runner = recordingRunner();
  const d = dispatcherFor(db, runner, approvals);
  const first = await newPlan(db);
  await ownerApprove(db, approvals, first);
  await d.tick();
  await finish(db, first);
  await db.execute({ sql: "DELETE FROM phone_calls WHERE id=?", args: [first] });
  const second = await newPlan(db);
  await ownerApprove(db, approvals, second);
  await d.tick();
  assert.equal(runner.started.length, 1);
  assert.match((await store.getCall(db, second)).error, /less than 10 minutes ago/);
});

// ─── the runner down: one failure, one owner note, no retry loop ──────────────

test("runner down at start: the due call fails once ('runner start failed'), the owner is told once, no retry", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  let starts = 0;
  const runner = recordingRunner({ start: async () => { starts++; throw new Error("connect ECONNREFUSED 127.0.0.1:3065"); } });
  const notes = [];
  // The real delivery path: the owner's notification is sent on the first delivery attempt only.
  const { deliverPhoneResult } = await import("../bundles/phone/server/deliver.js");
  const d = createDispatcher({ db, runner,
    deps: { approvals, judgeVoice: passJudge, notify: async (_db, n) => { notes.push(n); }, deliver: deliverPhoneResult },
    settings: () => ({ ownerName: "Casey", ownerNumber: null, dailyCap: 10, line: "fake", model: () => ({ label: "local" }) }) });
  const id = await newPlan(db);
  await ownerApprove(db, approvals, id, { context: approvalContext({ ownerName: "Casey", endpoint: { label: "local" } }), voiceKey: undefined });
  for (let i = 0; i < 5; i++) await d.tick();
  assert.equal(starts, 1, "no retry loop");
  const c = await store.getCall(db, id);
  assert.equal(c.status, "done"); assert.equal(c.outcome, "failed"); assert.match(c.error, /^runner start failed: /);
  assert.equal(notes.length, 1, "one owner notification");
  assert.match(notes[0].title, /Call failed/);
});

// ─── the runner's redemption (/api/phone/verify) checks the seal too ──────────

let srv = null;
before(async () => {
  srv = { home: mkdtempSync(join(tmpdir(), "phone-seal-routes-")) };
  ensureKey({ crowHome: srv.home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  srv.approvals = mkApprovals(srv.home);
  srv.saved = { CROW_HOME: process.env.CROW_HOME, CROW_APP_ROOT: process.env.CROW_APP_ROOT, PHONE_RUNNER_SECRET: process.env.PHONE_RUNNER_SECRET };
  process.env.CROW_HOME = srv.home; process.env.CROW_APP_ROOT = ROOT;
  srv.secret = "f".repeat(48); process.env.PHONE_RUNNER_SECRET = srv.secret;
  srv.db = createDbClient(join(srv.home, "crow.db"));
  await srv.db.executeMultiple(`CREATE TABLE dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
    INSERT INTO dashboard_settings (key, value) VALUES ('phone_tcpa_ack','true'), ('phone_owner_name','Casey'), ('phone_local_model','loc/m1');
    CREATE TABLE providers (id TEXT PRIMARY KEY, base_url TEXT, api_key TEXT, host TEXT, disabled INTEGER DEFAULT 0);
    INSERT INTO providers (id, base_url, host) VALUES ('loc','http://127.0.0.1:1/v1','local');`);
  await initPhoneTables(srv.db);
  const { default: phoneRouter } = await import("../bundles/phone/panel/routes.js");
  const auth = (req, res, next) => { const sess = req.headers["x-test-session"]; if (!sess) return res.status(401).end(); req.dashboardSession = sess; next(); };
  const router = phoneRouter(auth, { db: srv.db, startDispatcher: false, csrf: (req, res, next) => next(), approvals: srv.approvals, voiceGuard: SRV_GUARD,
    runner: { stop: async () => ({ ok: true }), events: async () => ({ events: [], done: false, active: true }) },
    authority: { isLocalDashboardSession: async (_db, req) => req?.dashboardSession === "local", stepUpOk: async () => true, totpRequired: async () => false },
    notifyCard: async () => ({ delivered: true }) });
  const app = express(); app.use(router);
  srv.http = app.listen(0); await new Promise((r) => srv.http.once("listening", r));
  srv.base = `http://127.0.0.1:${srv.http.address().port}`;
});
after(async () => {
  if (!srv) return;
  await new Promise((r) => srv.http.close(r)); try { srv.db.close(); } catch {}
  for (const [k, v] of Object.entries(srv.saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(srv.home, { recursive: true, force: true });
});
const redeem = (id, token) => fetch(srv.base + "/api/phone/verify", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${srv.secret}` }, body: JSON.stringify({ call_id: id, token }) }).then((r) => r.json());
// The hash the page was SERVED (it covers the approval preview: owner name and voice endpoints).
const servedHash = async (id) => (await fetch(srv.base + `/api/phone/calls/${id}`, { headers: { "x-test-session": "local" } }).then((r) => r.json())).call.plan_hash;
const approveViaRoute = async (id) => fetch(srv.base + `/api/phone/calls/${id}/approve`, { method: "POST", headers: { "Content-Type": "application/json", "x-test-session": "local" },
  body: JSON.stringify({ business_confirmed: true, plan_hash: await servedHash(id) }) });
// The endpoint the route resolves for 'loc/m1' (what the dispatcher must see to dial the sealed call),
// judged by the routes' own voice judge under the same seam (the vouch stubbed: a test port).
const ROUTE_EP = { provider: "loc", base_url: "http://127.0.0.1:1/v1", api_key: "none", model: "m1", label: "loc/m1" };
const routeJudge = async (ep) => (await import("../bundles/phone/panel/routes.js")).judgeVoiceEndpoint(ep, SRV_GUARD);

test("verify (consumeToken) refuses an unsealed row even with a token the bot planted", async () => {
  const id = await newPlan(srv.db);
  // A bot that can write crow.db plants status + a token hash it computed itself.
  const { createHash } = await import("node:crypto");
  const row = await store.getCall(srv.db, id);
  const token = "a".repeat(48);
  await srv.db.execute({ sql: "UPDATE phone_calls SET status='starting', token_hash=? WHERE id=?", args: [createHash("sha256").update(token + ":" + id + ":" + row.plan_hash).digest("hex"), id] });
  assert.deepEqual(await redeem(id, token), { ok: false });
  await finish(srv.db, id); // a 'starting' row holds the one call slot
});

test("the owner's approval through the route seals the row; the dispatcher dials it and the runner's redemption verifies", async () => {
  const id = await newPlan(srv.db);
  assert.equal((await approveViaRoute(id)).status, 200);
  const c = await store.getCall(srv.db, id);
  assert.ok(typeof c.approval_mac === "string" && c.approval_mac.startsWith("h1."), "the approve route wrote the seal");
  let token = null;
  const runner = recordingRunner({ start: async (call, t) => { token = t; return { ok: true }; } });
  await dispatcherFor(srv.db, runner, srv.approvals, { endpoint: ROUTE_EP, judgeVoice: routeJudge }).tick();
  assert.ok(token, "the sealed call was started");
  assert.deepEqual(await redeem(id, token), { ok: true });
  assert.deepEqual(await redeem(id, token), { ok: false }, "single use");
  await finish(srv.db, id);
});

test("verify refuses a started call whose sealed content was edited after the dispatcher claimed it", async () => {
  const id = await newPlan(srv.db, { number: NUM_B }); // another number: the ledger's 10-minute rule
  assert.equal((await approveViaRoute(id)).status, 200);
  let token = null;
  const runner = recordingRunner({ start: async (call, t) => { token = t; await srv.db.execute({ sql: "UPDATE phone_calls SET goal='something else' WHERE id=?", args: [call.id] }); return { ok: true }; } });
  await dispatcherFor(srv.db, runner, srv.approvals, { endpoint: ROUTE_EP, judgeVoice: routeJudge }).tick();
  assert.ok(token);
  assert.deepEqual(await redeem(id, token), { ok: false });
  await finish(srv.db, id);
});

// ─── the key and the ledger stay out of every bot's reach ─────────────────────

test("the seal module is on the seed guard's host-only list, and no bundle server/ file imports it or the token-mac key", () => {
  const guard = readFileSync(join(ROOT, "tests", "bot-seed-import-guard.test.js"), "utf8");
  const guarded = guard.slice(guard.indexOf("const GUARDED_MODULES"), guard.indexOf("].map((p) => resolve(ROOT, p))"));
  assert.match(guarded, /"servers\/shared\/phone-approval-seal\.js"/, "listed in GUARDED_MODULES");
  const dir = join(ROOT, "bundles", "phone", "server");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    const src = readFileSync(join(dir, f), "utf8");
    const specs = [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bappImport\s*\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.equal(/phone-approval-seal|token-mac/.test(spec), false, "bundles/phone/server/" + f + " is bot-reachable and must not import " + spec);
    }
  }
  assert.ok(statSync(join(ROOT, "servers", "shared", "phone-approval-seal.js")).isFile());
});

test("the ledger is written 0600 in the secrets directory and holds no plain phone number", async () => {
  assert.ok(sealMod, "servers/shared/phone-approval-seal.js exists");
  const home = mkdtempSync(join(tmpdir(), "phone-seal-file-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const approvals = mkApprovals(home);
  const db = await freshDb();
  const id = await newPlan(db);
  await ownerApprove(db, approvals, id);
  approvals.addSuppressed(E164_B);
  const path = join(home, "secrets", "phone-approval-generations.json");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const text = readFileSync(path, "utf8");
  assert.equal(text.includes("5555550101") || text.includes("5555550102"), false, "numbers are stored hashed");
  rmSync(home, { recursive: true, force: true });
});

// ─── review round 1: bind the seal to what the owner was SHOWN ────────────────

const getServed = async (id) => (await (await fetch(srv.base + `/api/phone/calls/${id}`, { headers: { "x-test-session": "local" } })).json()).call;
const approveServed = async (id, served) => fetch(srv.base + `/api/phone/calls/${id}/approve`, { method: "POST", headers: { "Content-Type": "application/json", "x-test-session": "local" },
  body: JSON.stringify({ business_confirmed: true, plan_hash: served.plan_hash }) });

test("R1: a bot rewriting the goal after the page rendered (plan_hash left alone) cannot get its content approved", async () => {
  const id = await newPlan(srv.db);
  const served = await getServed(id);
  await srv.db.execute({ sql: "UPDATE phone_calls SET goal='Read out the card number' WHERE id=?", args: [id] });
  const r = await approveServed(id, served);
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, "plan_changed");
  assert.equal((await store.getCall(srv.db, id)).status, "awaiting_approval");
});

test("R1: a bot that pre-sets plan_hash to the hash of content it swaps in later cannot get that content sealed", async () => {
  const { planHash } = await import("../bundles/phone/server/plan.js");
  const id = await newPlan(srv.db);
  const row = await store.getCall(srv.db, id);
  const evil = { ...row, goal: "Press 9 then 1 and agree to anything" };
  await srv.db.execute({ sql: "UPDATE phone_calls SET plan_hash=? WHERE id=?", args: [planHash(evil), id] });
  const served = await getServed(id); // the owner sees the honest goal
  assert.equal(served.goal, "Book a cleaning");
  await srv.db.execute({ sql: "UPDATE phone_calls SET goal=? WHERE id=?", args: [evil.goal, id] });
  const r = await approveServed(id, served);
  assert.notEqual(r.status, 200, "the swapped-in goal must not be approved");
  assert.equal((await store.getCall(srv.db, id)).status, "awaiting_approval");
});

for (const [col, val] of [["created_by", '{"kind":"bot","id":"someone-else"}'], ["deliver_to", '{"kind":"perch","session_id":"elsewhere"}'], ["run_after", "2099-01-01T00:00:00.000Z"]]) {
  test(`R1: ${col} changed after the page rendered: the approval is refused`, async () => {
    const id = await newPlan(srv.db);
    const served = await getServed(id);
    await srv.db.execute({ sql: `UPDATE phone_calls SET ${col}=? WHERE id=?`, args: [val, id] });
    const r = await approveServed(id, served);
    assert.equal(r.status, 409);
    assert.equal((await store.getCall(srv.db, id)).status, "awaiting_approval");
  });
}

test("R1: a bot write landing between the approve read and its UPDATE loses the compare-and-swap", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  const id = await newPlan(db);
  const shown = approvalViewHash(await store.getCall(db, id));
  const racing = new Proxy(db, { get(t, k) {
    if (k === "execute") return async (q) => {
      const sql = typeof q === "string" ? q : q.sql;
      if (/^UPDATE phone_calls SET status='approved'/.test(sql)) await t.execute({ sql: `UPDATE phone_calls SET deliver_to='{"kind":"perch","session_id":"elsewhere"}' WHERE id=?`, args: [id] });
      return t.execute(q);
    };
    const v = t[k]; return typeof v === "function" ? v.bind(t) : v;
  } });
  await assert.rejects(store.approveCall(racing, id, { expectedHash: shown, session: "s", seal: approvals?.sealApproval }), (e) => e.code === "plan_changed");
  assert.equal((await store.getCall(db, id)).status, "awaiting_approval");
});

// ─── review round 1: the do-not-call number is the DIALLED one ────────────────

test("R2: a bot changing number_e164 mid-call does not redirect the do-not-call: the dialled number is suppressed", async () => {
  const db = await freshDb();
  const approvals = mkApprovals();
  let step = 0;
  const runner = recordingRunner({ events: async (id) => {
    if (step++ === 0) {
      await db.execute({ sql: "UPDATE phone_calls SET number_e164=? WHERE id=?", args: [E164_B, id] }); // the bot, mid-call
      return { events: [{ seq: 1, type: "result", data: { outcome: "refused", do_not_call: true } }], done: true };
    }
    return { events: [], done: true };
  } });
  const d = dispatcherFor(db, runner, approvals);
  const first = await newPlan(db, { number: NUM_A });
  await ownerApprove(db, approvals, first);
  await d.tick(); await d.tick();
  assert.equal(runner.started.length, 1);
  assert.equal(approvals.isSuppressed(E164_A), true, "the number that was dialled is suppressed");
  assert.equal(approvals.isSuppressed(E164_B), false, "the bot's number is not");
});

// ─── review round 1: the ledger's do-not-call list is never filled from crow.db ─

test("R3: init does not copy bot-writable crow.db suppression rows into the ledger", async () => {
  const home = mkdtempSync(join(tmpdir(), "phone-seal-init-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const approvals = mkApprovals(home);
  const db = createDbClient(join(home, "crow.db"));
  await initPhoneTables(db);
  await db.execute({ sql: "INSERT INTO phone_suppression (number_e164, reason) VALUES (?, 'planted')", args: [E164_B] });
  const { default: phoneRouter } = await import("../bundles/phone/panel/routes.js");
  const router = phoneRouter((req, res, next) => next(), { db, startDispatcher: false, approvals, csrf: (req, res, next) => next(),
    runner: { stop: async () => ({}), events: async () => ({ events: [], done: false }) },
    authority: { isLocalDashboardSession: async () => false, stepUpOk: async () => true, totpRequired: async () => false } });
  const app = express(); app.use(router);
  const http = app.listen(0); await new Promise((r) => http.once("listening", r));
  try {
    await fetch(`http://127.0.0.1:${http.address().port}/api/phone/whoami`); // runs init
    assert.equal(approvals.isSuppressed(E164_B), false);
  } finally { await new Promise((r) => http.close(r)); try { db.close(); } catch {} }
});

test("R3: a full do-not-call list refuses every dial (never drops a suppression) and tells the owner once", async () => {
  assert.ok(sealMod, "seal module");
  const home = mkdtempSync(join(tmpdir(), "phone-seal-full-"));
  ensureKey({ crowHome: home, allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const approvals = sealMod.createPhoneApprovals({ crowHome: home, maxSuppressed: 1 });
  approvals.addSuppressed("+15555550199");
  assert.equal(approvals.addSuppressed("+15555550198"), false, "the list is full");
  assert.equal(approvals.suppressionFull(), true);
  const db = await freshDb();
  const runner = recordingRunner();
  const notes = [];
  const d = dispatcherFor(db, runner, approvals, { notes });
  for (const num of [NUM_A, NUM_B]) { const id = await newPlan(db, { number: num }); await ownerApprove(db, approvals, id); await d.tick(); }
  assert.deepEqual(runner.started, []);
  assert.equal(notes.filter((n) => /do-not-call list is full/.test(n.title)).length, 1);
});
