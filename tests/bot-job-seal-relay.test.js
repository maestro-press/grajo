/**
 * S26: the loopback signing relay (servers/gateway/routes/actor-sign.js) refuses to sign for a job
 * whose sealed row does not verify. Same harness as tests/actor-sign-route.test.js (the real router,
 * the real caller resolver over this process's own /proc), in its OWN CROW_HOME on a converted
 * `bot:job` era.
 */
import { markBotDefPreEra } from "./helpers/bot-def-pre-era.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "bot-job-relay-"));
const home = join(dir, "home");
mkdirSync(home, { recursive: true });
const dbPath = join(dir, "crow.db");
process.env.CROW_HOME = home;
process.env.CROW_DATA_DIR = dir;
process.env.CROW_DB_PATH = dbPath;
markBotDefPreEra(home);

const CGROUP = readFileSync(`/proc/${process.pid}/cgroup`, "utf8").split("\n").find((l) => l.startsWith("0::")).slice(3);
const ME = {
  unit: "pibot-bridge@alpha.service", pid: process.pid, state: "active", transient: "no",
  fragment: "/etc/systemd/system/pibot-bridge@.service", cgroup: CGROUP, envFiles: ["/etc/crow/pibot-alpha.env"],
};
let srv, base, seal;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath }, cwd: join(import.meta.dirname, ".."), stdio: "pipe",
  });
  const d = new Database(dbPath);
  d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES ('hank', 'Hank', ?, 1)")
    .run(JSON.stringify({ gateways: [{ type: "gmail", address: "bots+hank@example.com" }] }));
  d.close();
  seal = await import("../servers/shared/bot-job-seal.js");
  // The converter seeds the generations file before it records the era (a converted era never starts one).
  seal.seedBotJobGenerations([]);
  seal.writeBotJobEraState("converted");
  const c = new Database(dbPath);
  try {
    // A real owner job, claimed by this process (the file records the claim — round 2).
    seal.insertBotJobSync(c, { job_id: "job-real-own", bot_id: "hank", goal: "g", source: "chat", principal: "owner" });
    const realRow = c.prepare("SELECT * FROM bot_jobs WHERE job_id = 'job-real-own'").get();
    assert.equal(seal.claimBotJob(realRow, { pid: process.pid }).ok, true);
    c.prepare("UPDATE bot_jobs SET status = 'running', worker_pid = ? WHERE job_id = 'job-real-own'").run(process.pid);
    // A real owner job set 'running' for this pid by hand: the file never recorded a claim.
    seal.insertBotJobSync(c, { job_id: "job-unclaimed", bot_id: "hank", goal: "g", source: "chat", principal: "owner" });
    c.prepare("UPDATE bot_jobs SET status = 'running', worker_pid = ? WHERE job_id = 'job-unclaimed'").run(process.pid);
    // A real owner job claimed in the file by ANOTHER pid, its row naming this one.
    seal.insertBotJobSync(c, { job_id: "job-otherpid", bot_id: "hank", goal: "g", source: "chat", principal: "owner" });
    const otherRow = c.prepare("SELECT * FROM bot_jobs WHERE job_id = 'job-otherpid'").get();
    assert.equal(seal.claimBotJob(otherRow, { pid: 999999999 }).ok, true);
    c.prepare("UPDATE bot_jobs SET status = 'running', worker_pid = ? WHERE job_id = 'job-otherpid'").run(process.pid);
    // A real owner job whose principal-bearing row was then tampered with (goal rewritten).
    seal.insertBotJobSync(c, { job_id: "job-tampered", bot_id: "hank", goal: "g", source: "chat", principal: "owner" });
    c.prepare("UPDATE bot_jobs SET status = 'running', worker_pid = ?, goal = 'other' WHERE job_id = 'job-tampered'").run(process.pid);
    // A planted running owner row (no MAC).
    c.prepare("INSERT INTO bot_jobs (job_id, bot_id, goal, status, worker_pid, principal) VALUES ('job-planted', 'hank', 'g', 'running', ?, 'owner')").run(process.pid);
    // A real NON-owner job, principal flipped to the owner afterwards.
    seal.insertBotJobSync(c, { job_id: "job-flipped", bot_id: "hank", goal: "g", source: "schedule" });
    c.prepare("UPDATE bot_jobs SET status = 'running', worker_pid = ?, principal = 'owner' WHERE job_id = 'job-flipped'").run(process.pid);
  } finally { c.close(); }

  const { createDbClient } = await import("../servers/db.js");
  const { actorSignRouter } = await import("../servers/gateway/routes/actor-sign.js");
  const { createBotHostCallerResolver } = await import("../servers/gateway/bot-host-caller.js");
  const { initGatewayActorKey, _resetActorKeyForTest } = await import("../scripts/pi-bots/actor-sig.mjs");
  _resetActorKeyForTest();
  initGatewayActorKey();
  const app = express();
  app.use(express.json());
  app.use(actorSignRouter({
    createDbClient: () => createDbClient(dbPath),
    deps: {
      resolver: createBotHostCallerResolver({
        manager: "system", listUnits: async () => [ME], cacheMs: 0, refreshMinMs: 0,
        readEnvFile: (p) => {
          if (p !== "/etc/crow/pibot-alpha.env") throw new Error("ENOENT");
          return { isFile: true, uid: 0, mode: 0o100644, text: `CROW_HOME=${home}\nCROW_DB_PATH=${dbPath}\n` };
        },
      }),
      localDbPath: dbPath,
    },
  }));
  srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${srv.address().port}`;
});

after(async () => {
  srv?.closeAllConnections?.();
  await new Promise((r) => srv.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

async function ask(jobId, kinds) {
  const r = await fetch(base + "/internal/actor-sign", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ botId: "hank", threadId: `job-${jobId}`, gatewayType: "job", jobId, kinds }),
  });
  return { status: r.status, text: await r.text() };
}

test("a real, intact owner job is signed (the scope kind included)", async () => {
  const r = await ask("job-real-own", ["bot", "service"]);
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /"service"/);
});

for (const jobId of ["job-tampered", "job-planted", "job-flipped", "job-unclaimed", "job-otherpid"]) {
  test(`the relay refuses every kind for ${jobId}`, async () => {
    for (const kinds of [["service"], ["bot"]]) {
      const r = await ask(jobId, kinds);
      assert.equal(r.status, 403, `${jobId} ${kinds}: ${r.text}`);
      assert.doesNotMatch(r.text, /sigs/);
    }
  });
}
