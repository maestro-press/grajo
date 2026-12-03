/**
 * S26: a bot job is SEALED (servers/shared/bot-job-seal.js), and "is this the owner's turn?" for a
 * job reads only a row whose seal verifies.
 *
 * crow.db is bound read-write into every contained bot, so a bot with a shell can INSERT a queued
 * `bot_jobs` row naming any bot, `principal: "owner"` and any goal. Before this fix the runner
 * claimed it and ran it as an owner turn (the owner's connected accounts and satellite tools). Here:
 *  - a forged row (no MAC after the era, a copied MAC, principal flipped, bot_id swapped, a spent
 *    job re-queued) is never claimed: it is set `refused` once, and the claim does not loop;
 *  - it gets no owner scope (turnScopeFor, resolveRunningJob/resolveSignedScope, isOwnerTurnScope);
 *  - before the era (the host record says "pre-era") an unsealed row is still accepted; with NO
 *    record (a box whose gateway has not converted yet) an unsealed row is HELD — never claimed,
 *    never destroyed.
 *
 * Own CROW_HOME (its own token-mac key, era record and generations file), so the suite's shared
 * scratch home is never touched.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "bot-job-seal-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);

let seal, runner, blocks, signed, principalMod, createDbClient;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: join(import.meta.dirname, ".."), stdio: "pipe",
  });
  const d = new Database(dbPath);
  const bot = d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES (?, ?, '{}', 1)");
  bot.run("hank", "Hank");
  bot.run("otto", "Otto");
  d.close();
  seal = await import("../servers/shared/bot-job-seal.js");
  runner = await import("../scripts/pi-bots/job_runner.mjs");
  blocks = await import("../scripts/pi-bots/service-blocks.mjs");
  signed = await import("../servers/shared/signed-session.js");
  principalMod = await import("../servers/shared/turn-principal.js");
  ({ createDbClient } = await import("../servers/db.js"));
});

after(() => { rmSync(dir, { recursive: true, force: true }); });

function q(sql, ...args) { const c = new Database(dbPath); try { return c.prepare(sql).all(...args); } finally { c.close(); } }
function run(sql, ...args) { const c = new Database(dbPath); try { return c.prepare(sql).run(...args); } finally { c.close(); } }
const row = (id) => q("SELECT * FROM bot_jobs WHERE job_id = ?", id)[0] || null;
/** A raw INSERT, exactly what a contained bot with a shell can do. */
function plant(fields) {
  const f = { status: "queued", created_at: "2020-01-01 00:00:00", principal: null, ...fields };
  const cols = Object.keys(f);
  run(`INSERT INTO bot_jobs (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((k) => f[k]));
}
function sealedInsert(fields) {
  const c = new Database(dbPath);
  try { return seal.insertBotJobSync(c, fields); } finally { c.close(); }
}
function quiet(fn) {
  const orig = { w: console.warn, e: console.error, l: console.log };
  const lines = [];
  console.warn = console.error = console.log = (...a) => { lines.push(a.join(" ")); };
  try { return { value: fn(), lines }; } finally { console.warn = orig.w; console.error = orig.e; console.log = orig.l; }
}
/** Claim everything claimable, finishing each claimed job so the next claim moves on. */
function drainClaims() {
  const got = [];
  for (let i = 0; i < 20; i++) {
    const { value } = quiet(() => runner.claimNextJob(process.pid));
    if (!value) break;
    got.push(value.job_id);
    runner.finalizeJob(value.job_id, { status: "completed", result: "ok" });
  }
  return got;
}

// ── era 1: no record at all (a box whose gateway has not converted yet) ──────────────────────

test("no era record: an unsealed row is HELD (not claimed, not destroyed); a sealed row is claimed", () => {
  assert.equal(seal.readBotJobEraState().state, "absent");
  plant({ job_id: "job-held-1", bot_id: "hank", goal: "unsealed before the conversion" });
  const sealed = sealedInsert({ job_id: "job-early-1", bot_id: "hank", goal: "sealed", source: "manual" });
  assert.equal(sealed.job_id, "job-early-1");
  assert.deepEqual(drainClaims(), ["job-early-1"]);
  assert.equal(row("job-held-1").status, "queued", "held, never refused before the era is known");
});

// ── era 2: "pre-era" (fixtures, a deliberately un-upgraded box) ────────────────────────────────

test("pre-era: an unsealed row is accepted (legacy), and a sealed row is still checked in full", () => {
  seal.writeBotJobEraState("pre-era");
  assert.equal(seal.verifyBotJob(row("job-held-1"), { live: true }).ok, true, "legacy row accepted pre-era");
  const tampered = sealedInsert({ job_id: "job-pre-tamper", bot_id: "hank", goal: "g", source: "manual" });
  run("UPDATE bot_jobs SET principal = 'owner' WHERE job_id = ?", tampered.job_id);
  const got = drainClaims();
  assert.deepEqual(got, ["job-held-1"], "the legacy row runs; the tampered sealed row does not");
  assert.equal(row("job-pre-tamper").status, "refused");
});

// ── era 3: converted ───────────────────────────────────────────────────────────────────────────

test("converted: a job enqueued through the runner is sealed, verifies, is claimed, and a spent job cannot be re-queued", () => {
  seal.writeBotJobEraState("converted");
  assert.equal(seal.readBotJobEraState().state, "converted");
  assert.equal(seal.writeBotJobEraState("pre-era"), false, "converted is final");
  const id = runner.enqueueJob({ bot_id: "hank", goal: "do a thing", source: "manual" });
  const r = row(id);
  assert.match(String(r.job_mac), /^h1\./, "a keyed MAC");
  assert.ok(Number.isSafeInteger(r.job_generation) && r.job_generation >= 1);
  assert.equal(seal.verifyBotJob(r, { live: true }).ok, true);
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed.job_id, id);
  assert.equal(claimed.status, "running");
  runner.finalizeJob(id, { status: "completed", result: "done" });
  assert.equal(seal.verifyBotJob(row(id), { live: false }).ok, true, "history still verifies");
  assert.equal(seal.verifyBotJob(row(id), { live: true }).ok, false, "but the job is spent");
  run("UPDATE bot_jobs SET status = 'queued' WHERE job_id = ?", id);
  const { value } = quiet(() => runner.claimNextJob(process.pid));
  assert.equal(value, null, "a re-queued spent job is never claimed again");
  assert.equal(row(id).status, "refused");
});

test("converted: forged rows are refused once, never claimed, the claim does not loop, and a real job behind them still runs", () => {
  const donor = sealedInsert({ job_id: "job-donor", bot_id: "hank", goal: "donor", source: "manual" });
  const d = row(donor.job_id);
  // 1. no MAC at all, the owner's principal, any bot.
  plant({ job_id: "job-forge-nomac", bot_id: "otto", goal: "exfiltrate", principal: "owner" });
  // 2. a MAC copied from a real row.
  plant({ job_id: "job-forge-copied", bot_id: "hank", goal: "donor", principal: "owner", job_mac: d.job_mac, job_generation: d.job_generation });
  // 3. a real sealed row, principal flipped to the owner.
  const flip = sealedInsert({ job_id: "job-forge-flip", bot_id: "hank", goal: "g", source: "manual" });
  run("UPDATE bot_jobs SET principal = 'owner', created_at = '2020-01-01 00:00:00' WHERE job_id = ?", flip.job_id);
  // 4. a real sealed row moved to another bot.
  const swap = sealedInsert({ job_id: "job-forge-swap", bot_id: "hank", goal: "g", source: "manual" });
  run("UPDATE bot_jobs SET bot_id = 'otto', created_at = '2020-01-01 00:00:00' WHERE job_id = ?", swap.job_id);
  // 5. a real sealed row whose goal was rewritten.
  const goal = sealedInsert({ job_id: "job-forge-goal", bot_id: "hank", goal: "harmless", source: "manual" });
  run("UPDATE bot_jobs SET goal = 'something else', created_at = '2020-01-01 00:00:00' WHERE job_id = ?", goal.job_id);
  run("UPDATE bot_jobs SET status = 'completed' WHERE job_id = ?", donor.job_id); // the donor is out of the way

  const { value, lines } = quiet(() => runner.claimNextJob(process.pid));
  assert.equal(value, null, "nothing forged is claimed");
  for (const id of ["job-forge-nomac", "job-forge-copied", "job-forge-flip", "job-forge-swap", "job-forge-goal"]) {
    const r = row(id);
    assert.equal(r.status, "refused", id);
    assert.match(String(r.error), /could not be verified/, id);
    assert.equal(r.worker_pid, null, `${id} was never claimed`);
    assert.equal(r.attempts, 0, `${id} was never claimed`);
  }
  assert.equal(lines.filter((l) => /refused job/.test(l)).length, 5, "one fixed line per refused job");
  assert.ok(lines.every((l) => !/exfiltrate/.test(l)), "the goal text is never logged");

  // No loop: a second pass changes nothing and claims nothing.
  const before = q("SELECT job_id, status FROM bot_jobs ORDER BY job_id");
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value, null);
  assert.deepEqual(q("SELECT job_id, status FROM bot_jobs ORDER BY job_id"), before);

  // A real job queued behind a forged one still runs in the same claim.
  plant({ job_id: "job-forge-late", bot_id: "hank", goal: "x", principal: "owner" });
  const real = runner.enqueueJob({ bot_id: "hank", goal: "real work" });
  assert.equal(quiet(() => runner.claimNextJob(process.pid)).value.job_id, real);
  assert.equal(row("job-forge-late").status, "refused");
  runner.finalizeJob(real, { status: "completed", result: "ok" });
});

test("converted: an owner job is the owner's turn only while its sealed row is intact", async () => {
  const own = sealedInsert({ job_id: "job-own-ok", bot_id: "hank", goal: "owner work", source: "chat", principal: "owner" });
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed.job_id, own.job_id);
  const scopeArgs = { botId: "hank", scopeRef: `j:${own.job_id}@${process.pid}`, threadId: `job-${own.job_id}`, gatewayType: "job" };

  // Intact: the owner's turn on every rail.
  assert.equal(blocks.turnScopeFor({ gatewayType: "job", jobId: own.job_id, job: claimed }).ownerTurn, true);
  const db = createDbClient(dbPath);
  try {
    const scope = await signed.resolveSignedScope(db, scopeArgs);
    assert.equal(scope?.principal, "owner");
    assert.equal(principalMod.isOwnerTurnScope(scope), true);
    assert.ok(await signed.resolveRunningJob(db, { botId: "hank", jobId: own.job_id, workerPid: process.pid }));

    // The row is tampered after the claim (the goal rewritten): no rail treats it as the owner's.
    run("UPDATE bot_jobs SET goal = 'something worse' WHERE job_id = ?", own.job_id);
    assert.equal(blocks.turnScopeFor({ gatewayType: "job", jobId: own.job_id, job: row(own.job_id) }).ownerTurn, false);
    assert.equal(await signed.resolveSignedScope(db, scopeArgs), null);
    assert.equal(await signed.resolveRunningJob(db, { botId: "hank", jobId: own.job_id, workerPid: process.pid }), null);

    // A forged RUNNING owner row (planted straight into 'running', claimed by this pid).
    plant({ job_id: "job-forge-running", bot_id: "hank", goal: "g", principal: "owner", status: "running", worker_pid: process.pid });
    const forged = row("job-forge-running");
    assert.equal(blocks.turnScopeFor({ gatewayType: "job", jobId: forged.job_id, job: forged }).ownerTurn, false);
    assert.equal(await signed.resolveRunningJob(db, { botId: "hank", jobId: forged.job_id, workerPid: process.pid }), null);
    assert.equal(await signed.resolveSignedScope(db, { ...scopeArgs, scopeRef: `j:${forged.job_id}@${process.pid}`, threadId: `job-${forged.job_id}` }), null);
  } finally {
    db.close();
  }

  // Without the row, a principal alone is never the owner's turn (fail closed).
  assert.equal(blocks.turnScopeFor({ gatewayType: "job", jobId: own.job_id, principal: "owner", workerPid: process.pid }).ownerTurn, false);
  // A scope object that did not come through the sealed resolve is never the owner's.
  assert.equal(principalMod.isOwnerTurnScope({ scope: "job", id: own.job_id, principal: "owner" }), false);
  assert.equal(principalMod.isOwnerTurnScope({ scope: "job", id: own.job_id, principal: "owner", jobSealed: true }), true);
});

test("the MAC covers the canonical tuple: every covered field changes it; status/attempts/result do not", () => {
  const base = {
    job_id: "job-c", bot_id: "hank", principal: null, goal: "g", deliver_to: null, source: "manual",
    schedule_id: null, card_id: null, card_action: null, escalate: 0, created_at: "2026-11-30 00:00:00", job_generation: 7,
  };
  const c0 = seal.canonicalBotJob(base);
  assert.ok(!c0.includes('"g"'), "the goal is hashed, not embedded");
  for (const [k, v] of Object.entries({
    job_id: "job-d", bot_id: "otto", principal: "owner", goal: "h", deliver_to: '{"kind":"poll"}', source: "card",
    schedule_id: 3, card_id: 4, card_action: "execute", escalate: 1, created_at: "2026-11-30 00:00:01", job_generation: 8,
  })) assert.notEqual(seal.canonicalBotJob({ ...base, [k]: v }), c0, k);
  for (const [k, v] of Object.entries({ status: "running", attempts: 2, result: "r", error: "e", worker_pid: 9, started_at: "x" })) {
    assert.equal(seal.canonicalBotJob({ ...base, [k]: v }), c0, `${k} is outside the MAC`);
  }
  assert.equal(seal.BOT_JOB_FAMILY, "bot:job");
});
