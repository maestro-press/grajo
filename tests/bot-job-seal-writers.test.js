/**
 * S26: every LEGITIMATE bot_jobs writer seals its row through the one module
 * (servers/shared/bot-job-seal.js, or its import-free seam servers/shared/bot-job-seam.js from
 * bot-loadable code), and each such row verifies and is claimed on a CONVERTED box — where an
 * unsealed row is refused.
 *
 * Writers: job_runner.enqueueJob, bot_scheduler.tickBotSchedules, crow_delegate (tool-executor),
 * the board's enqueueCardJob (bot-board-api), the Schedule page's "Run now" (schedule-actions),
 * the phone add-on's gateway delivery and the PM workspace dispatch rail (both through the seam).
 *
 * Own CROW_HOME, converted era.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "bot-job-writers-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);

let seal, seam, runner, createDbClient, db;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: join(import.meta.dirname, ".."), stdio: "pipe",
  });
  const d = new Database(dbPath);
  d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES ('hank', 'Hank', '{}', 1)").run();
  d.close();
  seal = await import("../servers/shared/bot-job-seal.js");
  seam = await import("../servers/shared/bot-job-seam.js");
  // The converter seeds the generations file before it records the era (a converted era never starts one).
  seal.seedBotJobGenerations([]);
  seal.writeBotJobEraState("converted");
  runner = await import("../scripts/pi-bots/job_runner.mjs");
  ({ createDbClient } = await import("../servers/db.js"));
  db = createDbClient(dbPath);
});

after(() => { try { db?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

function q(sql, ...args) { const c = new Database(dbPath); try { return c.prepare(sql).all(...args); } finally { c.close(); } }
const row = (id) => q("SELECT * FROM bot_jobs WHERE job_id = ?", id)[0] || null;

/** The row verifies, and the runner claims exactly it (then it is finished out of the way). */
function assertSealedAndClaimed(id, label) {
  assert.ok(id, `${label}: a job id`);
  const r = row(id);
  assert.ok(r, `${label}: the row exists`);
  assert.match(String(r.job_mac), /^h1\./, `${label}: sealed`);
  assert.equal(seal.verifyBotJob(r, { live: true }).ok, true, `${label}: verifies`);
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed?.job_id, id, `${label}: claimed`);
  runner.finalizeJob(id, { status: "completed", result: "ok" });
  return r;
}

test("job_runner.enqueueJob", () => {
  assertSealedAndClaimed(runner.enqueueJob({ bot_id: "hank", goal: "manual", source: "manual", deliver_to: { kind: "poll" } }), "enqueueJob");
});

test("bot_scheduler.tickBotSchedules", async () => {
  const d = new Database(dbPath);
  const ins = d.prepare("INSERT INTO schedules (task, cron_expression, next_run, enabled, description) VALUES (?, '* * * * *', ?, 1, ?)")
    .run("pipeline:botcron:hank", "2020-01-01T00:00:00.000Z", JSON.stringify({ goal: "cron goal" }));
  const sched = d.prepare("SELECT * FROM schedules WHERE id = ?").get(ins.lastInsertRowid);
  d.close();
  // S26 round 5: the cron runs only a SEALED schedule (servers/shared/bot-schedule-seal.js).
  const schedSeal = await import("../servers/shared/bot-schedule-seal.js");
  schedSeal.sealBotSchedule(sched, { creator: "owner" });
  // It fires on its sealed cron after its host-side last fire (S26 round 5 review, I2).
  schedSeal.setBotScheduleLastFire(sched.id, new Date(Date.now() - 5 * 60_000).toISOString());
  const { tickBotSchedules } = await import("../scripts/pi-bots/bot_scheduler.mjs");
  assert.equal(tickBotSchedules().fired, 1);
  const id = q("SELECT job_id FROM bot_jobs WHERE source = 'schedule' AND status = 'queued'")[0]?.job_id;
  const r = assertSealedAndClaimed(id, "tickBotSchedules");
  assert.equal(r.principal, null, "a cron job is never the owner's");
});

test("crow_delegate (tool-executor), with the owner's principal", async () => {
  const { createToolExecutor } = await import("../servers/gateway/ai/tool-executor.js");
  const ex = createToolExecutor({ botDef: { bot_id: "hank" }, principal: "owner" });
  try {
    const { result, isError } = await ex.executeTool("crow_delegate", { goal: "delegated work" });
    assert.equal(isError, false, result);
    const r = assertSealedAndClaimed(JSON.parse(result).jobId, "crow_delegate");
    assert.equal(r.principal, "owner");
  } finally { await ex.close(); }
});

test("the board's enqueueCardJob (bot-board-api)", async () => {
  const { enqueueCardJob } = await import("../servers/gateway/routes/bot-board-api.js");
  const id = await enqueueCardJob(db, { botId: "hank", cardId: 12, action: "execute", goal: "card goal", principal: "owner" });
  const r = assertSealedAndClaimed(id, "enqueueCardJob");
  assert.equal(r.card_id, 12);
  assert.equal(r.principal, "owner");
});

test("the Schedule page's Run now (schedule-actions), and its coalesce", async () => {
  const { runScheduleNow } = await import("../servers/gateway/schedule-actions.js");
  const ins = await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, next_run, enabled, description) VALUES ('pipeline:botcron:hank', '0 9 * * *', ?, 1, ?)",
    args: ["2099-01-01T09:00:00.000Z", JSON.stringify({ goal: "run now goal" })],
  });
  const sid = Number(ins.lastInsertRowid);
  // S26 round 5: an owner-made (sealed) routine; Run now refuses an unsealed one.
  (await import("../servers/shared/bot-schedule-seal.js")).sealBotSchedule(q("SELECT * FROM schedules WHERE id = ?", sid)[0], { creator: "owner" });
  const first = await runScheduleNow(db, sid);
  assert.equal(first.ok, true);
  const again = await runScheduleNow(db, sid);
  assert.equal(again.already, true, "coalesced while the first is queued");
  assert.equal(q("SELECT COUNT(*) AS n FROM bot_jobs WHERE schedule_id = ?", sid)[0].n, 1);
  const r = assertSealedAndClaimed(first.jobId, "runScheduleNow");
  assert.equal(r.principal, "owner");
});

test("the phone add-on's gateway delivery (through the seam)", async () => {
  const { deliverPhoneResult } = await import("../bundles/phone/server/deliver.js");
  const { initPhoneTables } = await import("../bundles/phone/server/init-tables.js");
  await initPhoneTables(db);
  const call = {
    id: "call_9", business_name: "Shop", outcome: "info_gathered", booking: null, summary: "open 9-5",
    created_by: { kind: "bot", id: "hank" }, deliver_to: { kind: "gateway", gateway_type: "discord", gateway_thread_id: "discord:1" },
  };
  const out = await deliverPhoneResult(db, call, { notify: async () => {}, attempt: 1 });
  assert.equal(out.via, "bot_job");
  assertSealedAndClaimed(out.jobId, "phone");
});

test("the PM workspace dispatch rail (through the seam); with no seal installed it refuses instead of writing a row nobody can run", async () => {
  const { dispatch } = await import("../bundles/pm-workspace/server/dispatch.js");
  const out = await dispatch(db, { bot_id: "hank", duty: "draft", goal: "pm goal" });
  assertSealedAndClaimed(out.job_id, "pm-workspace");

  seam.clearBotJobSeal();
  try {
    const { DISPATCH_PAUSED } = await import("../bundles/pm-workspace/server/dispatch.js");
    await assert.rejects(dispatch(db, { bot_id: "hank", duty: "draft", goal: "no seal here" }), (err) => err.message === DISPATCH_PAUSED);
    assert.equal(q("SELECT COUNT(*) AS n FROM bot_jobs WHERE goal LIKE '%no seal here%'")[0].n, 0, "nothing written");
  } finally {
    seal.installBotJobSeal();
  }
});
