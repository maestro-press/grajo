/**
 * #72 a: the ntfy reminder buttons, publish side (scheduler.js deliverReminder → shared/notifications.js
 * deliverNotification → push/ntfy.js).
 *
 * A REAL init-db database, the REAL scheduler tick and run-now, and a fake ntfy server. Pinned:
 *   - a fired reminder with an https CROW_DASHBOARD_URL is published as ntfy JSON to the server root,
 *     with an integer priority and an array of tags, and its actions carry the token minted for the
 *     notification row that was written (deliver:false first, then the mint, then the fan-out);
 *   - the token expires at the schedule's NEW next run (min with 6 h); a one-off gets Done only;
 *   - no actions (and today's header publish) with no base, an http base, a satellite click base, a
 *     crow_instances row only, or for any non-reminder notification; createNotification never
 *     forwards an `ntfy_actions` it is handed;
 *   - a failed JSON publish is sent again the header way WITHOUT actions;
 *   - a switched-off reminder type writes nothing, mints nothing and sends nothing;
 *   - a cron boundary INSIDE the settle window is a fire and a missed run: two publishes.
 *
 * Every test that ticks (or runs a seeded schedule by hand) pins the scheduler's clock
 * (`_setNowForTest`) to `T`, so a real clock can never seat a `*`/30 or `0 9 * * *` boundary inside the
 * window it seeds — which settleDue counts as a second occurrence and turns into a "Missed reminder"
 * publish next to the reminder (a ~1.7%-per-run CI flake). The last test pins that race on purpose.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "ntfy-actions-publish-"));
process.env.CROW_DATA_DIR = dir;
const HOME = join(dir, "home");
const SECRETS = join(HOME, "secrets");
mkdirSync(HOME, { recursive: true });
process.env.CROW_HOME = HOME;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");

const BASE = "https://crow.example.ts.net:8444";
/**
 * The pinned scheduler clock: five minutes past a half-hour boundary, on a synthetic date. Both the
 * tick and the reminder-token mint read it (`_setNowForTest` → `_now()`), so no grid used in this
 * file has an occurrence between `T - 30 s` (the seeded next_run) and `T`, in ANY zone: real UTC
 * offsets are multiples of fifteen minutes, so `*`/30 boundaries land on :00/:15/:30/:45 UTC and the
 * daily 09:00 one lands on the same minute grid, never in (T - 30 s, T].
 */
const T = Date.parse("2026-01-15T10:05:00.000Z");
const pinClock = (ms = T) => setNow(() => ms);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const iso = (ms) => new Date(ms).toISOString();
const storeFile = () => join(SECRETS, "reminder-action-tokens.json");
const storeEntries = () => (existsSync(storeFile()) ? JSON.parse(readFileSync(storeFile(), "utf8")).entries : []);

let db, ntfy, tickForTest, runNow, createNotification, setNow;
let failJson = false;

function fakeNtfy() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (failJson && req.url === "/") { res.writeHead(500); res.end("{}"); return; }
      res.writeHead(200);
      res.end("{}");
    });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ seen, port: srv.address().port, close: () => srv.close() })));
}

const ENV_NAMES = ["NTFY_TOPIC", "NTFY_HOST", "NTFY_PORT", "NTFY_AUTH_TOKEN", "NTFY_CLICK_BASE_URL", "CROW_DASHBOARD_URL", "CROW_GATEWAY_URL"];
function setEnv(vars) {
  for (const n of ENV_NAMES) delete process.env[n];
  Object.assign(process.env, { NTFY_TOPIC: "crow-test", NTFY_HOST: "127.0.0.1", NTFY_PORT: String(ntfy.port) }, vars);
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
}

async function seedSchedule({ task = "reminder:water the plants", cron = "0 9 * * *", nextRun = iso(T - 30_000) } = {}) {
  const r = await db.execute({ sql: "INSERT INTO schedules (task, cron_expression, next_run, enabled) VALUES (?, ?, ?, 1)", args: [task, cron, nextRun] });
  return Number(r.lastInsertRowid);
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient();
  const s = await import("../servers/gateway/scheduler.js");
  tickForTest = s._tickForTest;
  runNow = s.runNow;
  setNow = s._setNowForTest;
  globalThis.__resetScheduler = s._resetForTest;
  ({ createNotification } = await import("../servers/shared/notifications.js"));
  ntfy = await fakeNtfy();
});

after(() => {
  ntfy?.close();
  try { db.close(); } catch { /* closed */ }
  for (const n of ENV_NAMES) delete process.env[n];
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  globalThis.__resetScheduler();
  setNow(null);
  failJson = false;
  ntfy.seen.length = 0;
  rmSync(SECRETS, { recursive: true, force: true });
  await db.execute("DELETE FROM notifications");
  await db.execute("DELETE FROM schedule_runs");
  await db.execute("DELETE FROM schedules");
  await db.execute("DELETE FROM crow_instances");
  await db.execute("DELETE FROM dashboard_settings WHERE key IN ('notification_prefs', 'instance_timezone')");
});

test("a fired recurring reminder is published as ntfy JSON with Done + Stop carrying the token minted for its row", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE + "/" });
  pinClock();
  const id = await seedSchedule({ cron: "*/30 * * * *" });
  await tickForTest(db);
  assert.equal(ntfy.seen.length, 1);
  const m = ntfy.seen[0];
  assert.equal(m.method, "POST");
  assert.equal(m.url, "/", "JSON publish goes to the server root");
  assert.match(m.headers["content-type"], /application\/json/);
  const msg = JSON.parse(m.body);
  assert.equal(msg.topic, "crow-test");
  assert.equal(msg.title, "water the plants");
  assert.equal(msg.message, "water the plants");
  assert.equal(msg.priority, 3);
  assert.equal(typeof msg.priority, "number", "integer priority");
  assert.deepEqual(msg.tags, ["alarm_clock"], "an array of tags");
  assert.equal(msg.click, `${BASE}/dashboard/schedule?id=crow:${id}`);
  assert.equal(msg.actions.length, 2);
  assert.deepEqual(msg.actions.map((a) => a.label), ["Done", "Stop reminding"]);
  assert.deepEqual(msg.actions.map((a) => a.url), [`${BASE}/reminder-action/done`, `${BASE}/reminder-action/stop`]);
  const { token } = JSON.parse(msg.actions[0].body);
  assert.equal(JSON.parse(msg.actions[1].body).token, token, "one token for both buttons");

  const row = (await db.execute({ sql: "SELECT id FROM notifications WHERE schedule_id = ?", args: [id] })).rows[0];
  const entry = storeEntries().find((e) => e.hash === sha(token));
  assert.ok(entry, "the published token is in the store");
  assert.equal(entry.notification_id, Number(row.id), "minted with the id of the row createNotification wrote");
  assert.deepEqual(entry.verbs, ["done", "stop"]);

  assert.equal(entry.created_at, T, "minted on the scheduler's pinned clock, not the wall clock");
  const next = (await db.execute({ sql: "SELECT next_run FROM schedules WHERE id = ?", args: [id] })).rows[0].next_run;
  assert.equal(entry.expires_at, Math.min(entry.created_at + 6 * 3_600_000, Date.parse(next)), "expiry = min(now + 6 h, the NEW next run)");
  assert.ok(entry.expires_at > entry.created_at);
  assert.ok(entry.expires_at <= entry.created_at + 30 * 60_000, "a half-hourly reminder's token dies by its next firing");
});

test("a one-off gets Done only, expiring 6 h out", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE });
  pinClock();
  await seedSchedule({ cron: "@once", task: "reminder:call the dentist" });
  await tickForTest(db);
  const msg = JSON.parse(ntfy.seen[0].body);
  assert.deepEqual(msg.actions.map((a) => a.label), ["Done"]);
  const entry = storeEntries()[0];
  assert.deepEqual(entry.verbs, ["done"]);
  assert.equal(entry.expires_at, entry.created_at + 6 * 3_600_000);
});

test("run-now: the token expires by the row's real next run", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE });
  pinClock();
  const next = T + 20 * 60_000;
  const id = await seedSchedule({ nextRun: iso(next) });
  const row = (await db.execute({ sql: "SELECT * FROM schedules WHERE id = ?", args: [id] })).rows[0];
  const r = await runNow(db, row);
  assert.equal(r.ok, true);
  const entry = storeEntries()[0];
  assert.equal(entry.expires_at, next);
});

/** The header publish of today, with no actions anywhere. */
function assertHeaderPublish(m) {
  assert.equal(m.url, "/crow-test", "the topic URL, as before");
  assert.ok(m.headers["x-title"]);
  assert.equal(m.headers["x-priority"], "3");
  assert.ok(!/actions/.test(m.body));
  assert.equal(m.headers["x-actions"], undefined);
}

test("no base, an http base, a satellite click base → today's header publish, nothing minted", async () => {
  pinClock();
  for (const vars of [
    {},
    { CROW_DASHBOARD_URL: "http://crow.example.ts.net:8444" },
    { CROW_GATEWAY_URL: "https://crow.example.ts.net" },
    { CROW_DASHBOARD_URL: "https://sat.example.ts.net:8447", NTFY_CLICK_BASE_URL: BASE },
  ]) {
    ntfy.seen.length = 0;
    setEnv(vars);
    await seedSchedule();
    await tickForTest(db);
    assert.equal(ntfy.seen.length, 1, JSON.stringify(vars));
    assertHeaderPublish(ntfy.seen[0]);
  }
  assert.equal(storeEntries().length, 0);
});

test("a crow_instances row is never the buttons' host (it is bot-writable)", async () => {
  setEnv({});
  pinClock();
  const { getOrCreateLocalInstanceId } = await import("../servers/gateway/instance-registry.js");
  await db.execute({
    sql: "INSERT INTO crow_instances (id, name, crow_id, gateway_url) VALUES (?, 'here', 'crow:test', ?)",
    args: [getOrCreateLocalInstanceId(), "https://row.example.ts.net:8444"],
  });
  const id = await seedSchedule();
  await tickForTest(db);
  const m = ntfy.seen[0];
  assertHeaderPublish(m);
  assert.equal(m.headers["x-click"], `https://row.example.ts.net:8444/dashboard/schedule?id=crow:${id}`, "the click link may use it; the buttons never do");
  assert.equal(storeEntries().length, 0);
});

test("a non-reminder notification keeps the header publish; createNotification never forwards ntfy_actions", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE });
  await createNotification(db, {
    title: "Something happened", type: "system", source: "test",
    ntfy_actions: [{ action: "http", label: "x", url: "https://evil.example/" }],
  });
  assert.equal(ntfy.seen.length, 1);
  assert.equal(ntfy.seen[0].url, "/crow-test");
  assert.ok(!ntfy.seen[0].body.includes("evil.example"));
  assert.equal(storeEntries().length, 0);
});

test("a failed JSON publish is sent again the header way, without actions", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE });
  pinClock();
  failJson = true;
  const id = await seedSchedule();
  await tickForTest(db);
  assert.equal(ntfy.seen.length, 2);
  assert.equal(ntfy.seen[0].url, "/");
  assertHeaderPublish(ntfy.seen[1]);
  assert.equal(ntfy.seen[1].headers["x-click"], `${BASE}/dashboard/schedule?id=crow:${id}`);
  assert.equal(ntfy.seen[1].body, "water the plants");
});

test("a switched-off reminder type writes nothing, mints nothing, sends nothing", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE });
  pinClock();
  await db.execute({ sql: "INSERT INTO dashboard_settings (key, value) VALUES ('notification_prefs', ?)", args: [JSON.stringify({ types_enabled: ["system"] })] });
  await seedSchedule();
  await tickForTest(db);
  assert.equal((await db.execute("SELECT COUNT(*) AS n FROM notifications")).rows[0].n, 0);
  assert.equal(ntfy.seen.length, 0);
  assert.equal(storeEntries().length, 0);
});

/**
 * The race the pinned clock above keeps out of every other test, on purpose: a half-hour boundary
 * lands between next_run and now, so settleDue counts ONE more cron occurrence than there are runs to
 * do (total = 2) while still firing the latest one. It is in grace, so the row fires — and the extra
 * occurrence is recorded as a missed window, which notifyOnce then delivers as its own notice. Two
 * publishes, in the order settlePass produces them: the fire's reminder (inside the row loop, with its
 * buttons) and then the one-row missed notice (from the sweep, the header way, no actions). The zone
 * is pinned to UTC so the 10:30 boundary is a real `*`/30 occurrence whatever the host's zone is.
 */
test("a boundary inside the settle window is a fire AND a missed run: two publishes", async () => {
  setEnv({ CROW_DASHBOARD_URL: BASE });
  const boundary = Date.parse("2026-01-15T10:30:00.000Z");
  await db.execute({ sql: "INSERT INTO dashboard_settings (key, value) VALUES ('instance_timezone', ?)", args: ["UTC"] });
  pinClock(boundary + 10_000);
  const id = await seedSchedule({ cron: "*/30 * * * *", nextRun: iso(boundary - 20_000) });
  await tickForTest(db);
  assert.equal(ntfy.seen.length, 2, "the reminder and the missed-run notice");
  // 1. the reminder itself: ntfy JSON to the server root, with both buttons, on time (not late).
  const reminder = ntfy.seen[0];
  assert.equal(reminder.url, "/");
  const msg = JSON.parse(reminder.body);
  assert.equal(msg.title, "water the plants", "fired on time, so no ' (late)' suffix");
  assert.deepEqual(msg.actions.map((a) => a.label), ["Done", "Stop reminding"]);
  // 2. the boundary counted as a miss: the header publish, with no actions anywhere.
  const notice = ntfy.seen[1];
  assert.equal(notice.url, "/crow-test", "the topic URL, as for every notice");
  assert.equal(notice.headers["x-title"], "Missed reminder: water the plants");
  assert.match(notice.body, /while Crow wasn't running\.$/);
  assert.equal(notice.headers["x-actions"], undefined);
  assert.ok(!/actions/.test(notice.body));
  // Both run records: the missed window at the stored next_run, then the fire at the boundary.
  const runs = (await db.execute({ sql: "SELECT status, missed_count FROM schedule_runs WHERE schedule_id = ? ORDER BY scheduled_for", args: [id] })).rows;
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((r) => [r.status, Number(r.missed_count)]), [["missed", 1], ["ok", 0]]);
});
