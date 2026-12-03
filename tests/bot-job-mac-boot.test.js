/**
 * S26: the pre-listen boot converter for the `bot:job` family (servers/gateway/boot/bot-job-mac.js).
 *
 * On its first run it:
 *  - seals finished rows (completed / failed / refused / cancelled / anything not queued or running)
 *    as HISTORY: their MAC verifies, but they can never be claimed again;
 *  - re-seals queued and running rows whose principal is NOT the owner's, for their own bot, as live;
 *  - CANCELS every queued or running row whose principal is the owner's — a bot could have planted
 *    it before this release — and lists them in ONE owner bell (bot name, job id, created time; never
 *    the goal), EN or ES by the dashboard language;
 *  - then records the era (host record + the `token_hmac_era:bot:job` mirror).
 * It is idempotent, and its reads, writes and era record happen under ONE immediate write
 * transaction, so no claim can run between them.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "bot-job-boot-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);

let seal, boot, runner, createDbClient, readState;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: join(import.meta.dirname, ".."), stdio: "pipe",
  });
  const d = new Database(dbPath);
  d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES ('hank', 'Hank the Helper', '{}', 1), ('otto', 'Otto', '{}', 1)").run();
  const job = d.prepare("INSERT INTO bot_jobs (job_id, bot_id, goal, status, principal, created_at, worker_pid) VALUES (?, ?, ?, ?, ?, ?, ?)");
  job.run("job-hist-done", "hank", "old work", "completed", null, "2026-11-01 10:00:00", null);
  job.run("job-hist-owner", "hank", "old owner work", "completed", "owner", "2026-11-01 10:05:00", null);
  job.run("job-hist-fail", "otto", "old fail", "failed", null, "2026-11-01 10:10:00", null);
  job.run("job-q-cron", "hank", "cron work", "queued", null, "2026-11-02 08:00:00", null);
  job.run("job-r-cron", "otto", "cron running", "running", null, "2026-11-02 08:01:00", process.pid);
  job.run("job-q-owner", "hank", "SECRET PLANTED GOAL", "queued", "owner", "2026-11-02 09:00:00", null);
  job.run("job-r-owner", "otto", "another planted goal", "running", "owner", "2026-11-02 09:30:00", process.pid);
  d.close();
  seal = await import("../servers/shared/bot-job-seal.js");
  boot = await import("../servers/gateway/boot/bot-job-mac.js");
  runner = await import("../scripts/pi-bots/job_runner.mjs");
  ({ createDbClient } = await import("../servers/db.js"));
  ({ readState } = await import("../servers/shared/token-mac.js"));
});

after(() => { rmSync(dir, { recursive: true, force: true }); });

function q(sql, ...args) { const c = new Database(dbPath); try { return c.prepare(sql).all(...args); } finally { c.close(); } }
const row = (id) => q("SELECT * FROM bot_jobs WHERE job_id = ?", id)[0] || null;

test("first boot: history sealed, non-owner live rows re-sealed, owner rows cancelled + one bell, then the era", async () => {
  assert.equal(seal.readBotJobEraState().state, "absent");
  const bells = [];
  const db = createDbClient(dbPath);
  let probe = null;
  let out;
  try {
    out = await boot.runBotJobMacBoot({
      db,
      notify: async (_db, n) => { bells.push(n); },
      // Wrap the real transaction: while the converter's work is inside it, another connection can
      // take no write lock (so no claim), and the era is already recorded when the work returns.
      runTransaction: (work) => db.runTransaction((run) => {
        const r = work(run);
        const other = new Database(dbPath, { timeout: 0 });
        try {
          let busy = false;
          try { other.prepare("BEGIN IMMEDIATE").run(); other.prepare("ROLLBACK").run(); } catch (e) { busy = /busy|locked/i.test(String(e.code || e.message)); }
          probe = { busy, era: seal.readBotJobEraState().state };
        } finally { other.close(); }
        return r;
      }),
    });
  } finally { db.close(); }

  assert.equal(out.state, "converted");
  assert.deepEqual(probe, { busy: true, era: "converted" }, "no claim can take the lock between the reads and the era write");
  assert.equal(seal.readBotJobEraState().state, "converted");
  assert.ok(readState().families?.["bot:job"]?.converted_at, "the token-mac family marker");
  assert.ok(q("SELECT value FROM dashboard_settings_overrides WHERE key = 'token_hmac_era:bot:job' UNION ALL SELECT value FROM dashboard_settings WHERE key = 'token_hmac_era:bot:job'")[0]?.value, "the DB mirror");

  for (const id of ["job-hist-done", "job-hist-owner", "job-hist-fail"]) {
    const r = row(id);
    assert.equal(seal.verifyBotJob(r, { live: false }).ok, true, `${id} sealed as history`);
    assert.equal(seal.verifyBotJob(r, { live: true }).ok, false, `${id} can never be claimed`);
  }
  for (const id of ["job-q-cron", "job-r-cron"]) {
    assert.equal(seal.verifyBotJob(row(id), { live: true }).ok, true, `${id} re-sealed live`);
    assert.equal(row(id).bot_id, id === "job-q-cron" ? "hank" : "otto", "for its own bot");
  }
  for (const id of ["job-q-owner", "job-r-owner"]) {
    const r = row(id);
    assert.equal(r.status, "cancelled", id);
    assert.match(String(r.error), /cancelled/);
    assert.equal(seal.verifyBotJob(r, { live: true }).ok, false, `${id} can never run`);
  }

  assert.equal(bells.length, 1, "ONE owner bell");
  const bell = bells[0];
  const text = `${bell.title}\n${bell.body}`;
  assert.match(text, /Hank the Helper/);
  assert.match(text, /job-q-owner/);
  assert.match(text, /job-r-owner/);
  assert.match(text, /2026-11-02 09:00:00/);
  assert.match(bell.body, /board/i, "says the owner can re-queue from the board");
  assert.ok(!/PLANTED|planted goal/i.test(JSON.stringify(bell)), "never the goal text");

  // The re-sealed cron job runs; the cancelled owner job does not.
  const claimed = runner.claimNextJob(process.pid);
  assert.equal(claimed.job_id, "job-q-cron");
  runner.finalizeJob("job-q-cron", { status: "completed", result: "ok" });
  assert.equal(runner.claimNextJob(process.pid), null);
});

test("re-run is idempotent: nothing re-sealed, nothing cancelled, no second bell", async () => {
  const before = q("SELECT job_id, status, job_mac, job_generation, error FROM bot_jobs ORDER BY job_id");
  const bells = [];
  const db = createDbClient(dbPath);
  let out;
  try { out = await boot.runBotJobMacBoot({ db, notify: async (_db, n) => { bells.push(n); } }); } finally { db.close(); }
  assert.equal(out.state, "converted");
  assert.deepEqual(q("SELECT job_id, status, job_mac, job_generation, error FROM bot_jobs ORDER BY job_id"), before);
  assert.equal(bells.length, 0);
});

test("after the era: an unsealed owner row planted later is refused at claim, and the boot does not bless it", async () => {
  const d = new Database(dbPath);
  d.prepare("INSERT INTO bot_jobs (job_id, bot_id, goal, status, principal) VALUES ('job-late-plant', 'hank', 'x', 'queued', 'owner')").run();
  d.close();
  const db = createDbClient(dbPath);
  try { await boot.runBotJobMacBoot({ db, notify: async () => {} }); } finally { db.close(); }
  assert.equal(row("job-late-plant").job_mac, null, "a converted boot never seals a new row");
  const orig = console.warn; console.warn = () => {};
  try { assert.equal(runner.claimNextJob(process.pid), null); } finally { console.warn = orig; }
  assert.equal(row("job-late-plant").status, "refused");
});

test("the Spanish bell", async () => {
  const d2 = mkdtempSync(join(tmpdir(), "bot-job-boot-es-"));
  try {
    // A second, separate home and database: the converter keys its files off CROW_HOME, so it is
    // run in a child with its own env.
    const home2 = join(d2, "home");
    mkdirSync(home2, { recursive: true });
    markBotDefPreEra(home2);
    const db2 = join(d2, "crow.db");
    const env = { ...process.env, CROW_HOME: home2, CROW_DATA_DIR: d2, CROW_DB_PATH: db2 };
    execFileSync(process.execPath, ["scripts/init-db.js"], { env, cwd: join(import.meta.dirname, ".."), stdio: "pipe" });
    const d = new Database(db2);
    d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES ('hank', 'Hank', '{}', 1)").run();
    d.prepare("INSERT INTO dashboard_settings (key, value) VALUES ('language', 'es')").run();
    d.prepare("INSERT INTO bot_jobs (job_id, bot_id, goal, status, principal) VALUES ('job-es-1', 'hank', 'g', 'queued', 'owner')").run();
    d.close();
    const script = `
      const { createDbClient } = await import(${JSON.stringify(new URL("../servers/db.js", import.meta.url).href)});
      const { runBotJobMacBoot } = await import(${JSON.stringify(new URL("../servers/gateway/boot/bot-job-mac.js", import.meta.url).href)});
      const db = createDbClient(${JSON.stringify(db2)});
      const bells = [];
      await runBotJobMacBoot({ db, notify: async (_db, n) => { bells.push(n); } });
      db.close();
      console.log("BELLS:" + JSON.stringify(bells));
    `;
    const outText = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
    const bells = JSON.parse(outText.split("\n").find((l) => l.startsWith("BELLS:")).slice("BELLS:".length));
    assert.equal(bells.length, 1);
    assert.match(bells[0].title, /tareas|tarea/i);
    assert.match(bells[0].body, /tablero/i);
    assert.match(bells[0].body, /job-es-1/);
  } finally {
    rmSync(d2, { recursive: true, force: true });
  }
});
