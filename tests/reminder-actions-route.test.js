/**
 * #72 a: POST /reminder-action/{done,stop,resume} (servers/gateway/routes/reminder-actions.js).
 *
 * A REAL scripts/init-db.js database, the REAL router behind the REAL Funnel middleware, the REAL
 * isAllowedNetwork (a test stands in for Tailscale Serve: tests/fixtures/serve-peer.mjs) and the REAL
 * token store under a scratch CROW_HOME. Pinned: the whole refusal matrix of the design's Tests section
 * (unknown / expired / used / edited / deleted / paused / one-off stop → the same 410; a tick or a boot
 * rewriting updated_at does NOT kill a live token; wrong kind for the path; missing X-Crow-Action or a
 * form content type; GET/HEAD/OPTIONS → 405 with no CORS grant; relayed → 410 without burning the
 * token; bare loopback refused; Funnel → 403; the rate limit), Done / Stop / Undo themselves, the bell
 * row's approved EN/ES copy, the one-off Done, and the no-store headers.
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actAsServe, serveHeaders } from "./fixtures/serve-peer.mjs";

const REPO = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "reminder-actions-route-"));
process.env.CROW_DATA_DIR = dir;
mkdirSync(join(dir, "home"), { recursive: true });
process.env.CROW_HOME = join(dir, "home");
delete process.env.CROW_DB_PATH;
delete process.env.CROW_DASHBOARD_PUBLIC;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
actAsServe();

const BELL = {
  en: "Reminder paused from a notification button: ",
  es: "Recordatorio pausado desde un botón de notificación: ",
};

let db, T, server, port, limitedServer, limitedPort;
let clock = Date.now();

function request(p, { method = "POST", headers, body, localAddress, to = port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: to, path: p, method, headers, localAddress }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, body: json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const GOOD = () => ({ ...serveHeaders(), "content-type": "application/json", "x-crow-action": "1" });
const press = (verb, token, over = {}) => request(`/reminder-action/${verb}`, {
  headers: { ...GOOD(), ...(over.headers || {}) },
  body: over.body ?? JSON.stringify({ token }),
  ...over.opts,
});

async function seedSchedule({ task = "reminder:water the plants", cron = "0 9 * * *", enabled = 1 } = {}) {
  const r = await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, next_run, enabled) VALUES (?, ?, ?, ?)",
    args: [task, cron, new Date(clock + 3_600_000).toISOString(), enabled],
  });
  return Number(r.lastInsertRowid);
}
async function seedNotification(scheduleId) {
  const r = await db.execute({
    sql: "INSERT INTO notifications (type, source, title, priority, schedule_id) VALUES ('reminder', 'scheduler', 'Water the plants', 'normal', ?)",
    args: [scheduleId],
  });
  return Number(r.lastInsertRowid);
}
const sched = async (id) => (await db.execute({ sql: "SELECT id, task, cron_expression, enabled, tz, updated_at FROM schedules WHERE id = ?", args: [id] })).rows[0];
const notif = async (id) => (await db.execute({ sql: "SELECT * FROM notifications WHERE id = ?", args: [id] })).rows[0];

/** A fired reminder: a schedule, its notification row, and the action token the scheduler would mint. */
async function fired({ cron = "0 9 * * *", task, enabled = 1, ttl = 3_600_000 } = {}) {
  const scheduleId = await seedSchedule({ cron, task, enabled });
  const notificationId = await seedNotification(scheduleId);
  const row = await sched(scheduleId);
  const token = await T.mintActionToken({
    notificationId, scheduleId, digest: T.scheduleDigest(row),
    verbs: cron === "@once" ? ["done"] : ["done", "stop"], expiresAt: clock + ttl, now: clock,
  });
  assert.ok(token);
  return { scheduleId, notificationId, token };
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" },
    stdio: "pipe",
    cwd: REPO,
  });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient();
  T = await import("../servers/gateway/reminder-action-tokens.js");
  const { reminderActionsRouter } = await import("../servers/gateway/routes/reminder-actions.js");
  const { rejectFunneledMiddleware } = await import("../servers/gateway/funnel.js");
  const { default: express } = await import("express");
  const build = (rateLimit) => {
    const app = express();
    app.use(rejectFunneledMiddleware()); // the real order (index.js): Funnel first
    app.use(express.json({ limit: "1mb" }));
    app.use(reminderActionsRouter({ openDb: () => createDbClient(), now: () => clock, rateLimit }));
    app.use((req, res) => res.status(404).json({ ok: false, code: "not-found" }));
    return app;
  };
  await new Promise((r) => { server = build({ max: 10_000, windowMs: 60_000 }).listen(0, "127.0.0.1", r); });
  port = server.address().port;
  await new Promise((r) => { limitedServer = build({ max: 10, windowMs: 60_000 }).listen(0, "127.0.0.1", r); });
  limitedPort = limitedServer.address().port;
});

after(() => {
  server?.close();
  limitedServer?.close();
  try { db.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  clock = Date.now();
  await db.execute("DELETE FROM notifications");
  await db.execute("DELETE FROM schedules");
  await db.execute("DELETE FROM dashboard_settings WHERE key = 'language'");
});

/* ───────────────────────────── the verbs ───────────────────────────── */

test("Done dismisses that notification and leaves the schedule alone; answers no-store, no-referrer", async () => {
  const f = await fired();
  const r = await press("done", f.token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, verb: "done" });
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 1);
  assert.equal(Number((await sched(f.scheduleId)).enabled), 1);
  assert.equal(r.body.undo, undefined, "Done carries no undo");
});

test("Stop pauses, dismisses, writes the bell row (EN) and answers with an undo token that resumes once", async () => {
  const f = await fired({ task: "reminder:water <b>the</b> plants" });
  const r = await press("stop", f.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.verb, "stop");
  assert.match(r.body.undo, T.TOKEN_RE);
  assert.equal(Number((await sched(f.scheduleId)).enabled), 0);
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 1);
  const bell = (await db.execute({ sql: "SELECT * FROM notifications WHERE source = 'reminder-action'", args: [] })).rows;
  assert.equal(bell.length, 1);
  assert.equal(bell[0].title, BELL.en + "water <b>the</b> plants", "stored as text; the bell renders it with textContent");
  assert.equal(bell[0].action_url, `/dashboard/schedule?id=crow:${f.scheduleId}`);

  // Undo: only at /resume, once.
  assert.equal((await press("done", r.body.undo)).status, 410, "an undo token is never accepted at /done");
  assert.equal((await press("stop", r.body.undo)).status, 410);
  const u = await press("resume", r.body.undo);
  assert.equal(u.status, 200);
  assert.deepEqual(u.body, { ok: true, verb: "resume" });
  assert.equal(Number((await sched(f.scheduleId)).enabled), 1);
  assert.equal((await press("resume", r.body.undo)).status, 410, "undo is single-use");
});

test("the bell row in Spanish uses the approved copy", async () => {
  await db.execute({ sql: "INSERT INTO dashboard_settings (key, value) VALUES ('language', 'es')", args: [] });
  const f = await fired({ task: "reminder:regar" });
  assert.equal((await press("stop", f.token)).status, 200);
  const bell = (await db.execute({ sql: "SELECT title FROM notifications WHERE source = 'reminder-action'", args: [] })).rows;
  assert.equal(bell[0].title, BELL.es + "regar");
});

test("a fired one-off (enabled = 0) is marked done; its Stop is refused", async () => {
  const f = await fired({ cron: "@once", enabled: 0 });
  assert.equal((await press("stop", f.token)).status, 410, "a one-off's token carries no stop");
  const r = await press("done", f.token);
  assert.equal(r.status, 200, "and the failed stop did not use it up");
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 1);
});

/* ─────────────────────── the same 410 for every refusal ─────────────────────── */

const expired410 = (r) => {
  assert.equal(r.status, 410);
  assert.deepEqual(r.body, { ok: false, code: "expired" });
  assert.equal(r.headers["cache-control"], "no-store");
};

test("unknown, malformed, used and expired tokens all get the same 410", async () => {
  expired410(await press("done", "A".repeat(43)));
  expired410(await press("done", "nope"));
  expired410(await press("done", undefined, { body: "{}" }));
  const f = await fired();
  assert.equal((await press("done", f.token)).status, 200);
  expired410(await press("done", f.token));
  expired410(await press("stop", f.token));
  const g = await fired({ ttl: 60_000 });
  clock += 60_000;
  expired410(await press("done", g.token));
  assert.equal(Number((await notif(g.notificationId)).is_dismissed), 0);
});

test("an owner edit kills the token: changed cron, text or zone → 410", async () => {
  for (const sql of [
    "UPDATE schedules SET cron_expression = '0 10 * * *' WHERE id = ?",
    "UPDATE schedules SET task = 'reminder:something else' WHERE id = ?",
    "UPDATE schedules SET tz = 'Europe/Madrid' WHERE id = ?",
  ]) {
    const f = await fired();
    await db.execute({ sql, args: [f.scheduleId] });
    expired410(await press("stop", f.token));
    assert.equal(Number((await sched(f.scheduleId)).enabled), 1, "nothing paused");
  }
});

test("a tick and a boot do NOT kill a live token (updated_at / next_run / last_run rewritten)", async () => {
  const f = await fired();
  await db.execute({
    sql: "UPDATE schedules SET updated_at = '2030-01-01 00:00:00.000', next_run = ?, last_run = ? WHERE id = ?",
    args: [new Date(clock + 7_200_000).toISOString(), new Date(clock).toISOString(), f.scheduleId],
  });
  const r = await press("stop", f.token);
  assert.equal(r.status, 200);
  assert.equal(Number((await sched(f.scheduleId)).enabled), 0);
});

test("a deleted schedule, a deleted notification, a paused schedule, a non-reminder → 410", async () => {
  const a = await fired();
  await db.execute({ sql: "DELETE FROM schedules WHERE id = ?", args: [a.scheduleId] });
  expired410(await press("done", a.token));

  const b = await fired();
  await db.execute({ sql: "DELETE FROM notifications WHERE id = ?", args: [b.notificationId] });
  expired410(await press("done", b.token));

  const c = await fired();
  await db.execute({ sql: "UPDATE schedules SET enabled = 0 WHERE id = ?", args: [c.scheduleId] });
  expired410(await press("stop", c.token));
  assert.equal((await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications WHERE source = 'reminder-action'", args: [] })).rows[0].n, 0);

  const d = await fired({ task: "pipeline:something" });
  expired410(await press("done", d.token));
});

test("an action token is never accepted at /resume", async () => {
  const f = await fired();
  await db.execute({ sql: "UPDATE schedules SET enabled = 0 WHERE id = ?", args: [f.scheduleId] });
  expired410(await press("resume", f.token));
  assert.equal(Number((await sched(f.scheduleId)).enabled), 0);
});

test("undo works only while the reminder is still paused and unchanged", async () => {
  const f = await fired();
  const { body } = await press("stop", f.token);
  await db.execute({ sql: "UPDATE schedules SET enabled = 1 WHERE id = ?", args: [f.scheduleId] });
  expired410(await press("resume", body.undo));

  const g = await fired();
  const second = await press("stop", g.token);
  await db.execute({ sql: "UPDATE schedules SET cron_expression = '0 11 * * *' WHERE id = ?", args: [g.scheduleId] });
  expired410(await press("resume", second.body.undo));
  assert.equal(Number((await sched(g.scheduleId)).enabled), 0);
});

/* ───────────────────────────── the gates ───────────────────────────── */

test("missing X-Crow-Action or a form content type → 400, nothing changes, the token survives", async () => {
  const f = await fired();
  const noHeader = await request("/reminder-action/done", {
    headers: { ...serveHeaders(), "content-type": "application/json" }, body: JSON.stringify({ token: f.token }),
  });
  assert.equal(noHeader.status, 400);
  const wrongHeader = await press("done", f.token, { headers: { "x-crow-action": "yes" } });
  assert.equal(wrongHeader.status, 400);
  const form = await request("/reminder-action/done", {
    headers: { ...serveHeaders(), "content-type": "application/x-www-form-urlencoded", "x-crow-action": "1" }, body: `token=${f.token}`,
  });
  assert.equal(form.status, 400);
  const text = await request("/reminder-action/done", {
    headers: { ...serveHeaders(), "content-type": "text/plain", "x-crow-action": "1" }, body: JSON.stringify({ token: f.token }),
  });
  assert.equal(text.status, 400);
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 0);
  assert.equal((await press("done", f.token)).status, 200, "the token was never claimed");
});

test("GET, HEAD, PUT and OPTIONS → 405; OPTIONS grants no CORS", async () => {
  const f = await fired();
  for (const method of ["GET", "HEAD", "PUT", "DELETE"]) {
    const r = await request(`/reminder-action/done`, { method, headers: GOOD() });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.allow, "POST");
  }
  const pre = await request("/reminder-action/stop", {
    method: "OPTIONS",
    headers: { ...serveHeaders(), origin: "https://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-crow-action,content-type" },
  });
  assert.equal(pre.status, 405);
  assert.equal(pre.headers["access-control-allow-origin"], undefined);
  assert.equal(pre.headers["access-control-allow-headers"], undefined);
  assert.equal(pre.headers["access-control-allow-methods"], undefined);
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 0);
  assert.equal((await press("done", f.token)).status, 200);
});

test("an unknown verb is not this route", async () => {
  const r = await request("/reminder-action/edit", { headers: GOOD(), body: "{}" });
  assert.equal(r.status, 404);
});

test("a relayed socket (a contained bot) gets the 410 and never burns the token", async () => {
  const f = await fired();
  const r = await press("done", f.token, { opts: { localAddress: "127.0.77.1" } });
  expired410(r);
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 0);
  assert.equal((await press("done", f.token)).status, 200);
});

test("bare loopback (no Serve headers) is refused with 403; the token survives", async () => {
  const f = await fired();
  const r = await request("/reminder-action/done", {
    headers: { "content-type": "application/json", "x-crow-action": "1" }, body: JSON.stringify({ token: f.token }),
  });
  assert.equal(r.status, 403);
  assert.equal((await press("done", f.token)).status, 200);
});

test("a Funnel request is refused (403) before the route", async () => {
  const f = await fired();
  const r = await press("done", f.token, { headers: { "tailscale-funnel-request": "?1" } });
  assert.equal(r.status, 403);
  assert.equal(Number((await notif(f.notificationId)).is_dismissed), 0);
  const { PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath } = await import("../servers/gateway/funnel.js");
  assert.equal(isFunnelPublicPath("/reminder-action/done", PUBLIC_FUNNEL_PREFIXES), false);
});

test("rate limit: 10 a minute per address, unknown tokens count", async () => {
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const r = await request("/reminder-action/done", { to: limitedPort, headers: GOOD(), body: JSON.stringify({ token: "B".repeat(43) }) });
    statuses.push(r.status);
  }
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(410));
  assert.equal(statuses[10], 429);
});

test("two concurrent presses of one token act once", async () => {
  const f = await fired();
  const rs = await Promise.all(Array.from({ length: 5 }, () => press("stop", f.token)));
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
  assert.equal((await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications WHERE source = 'reminder-action'", args: [] })).rows[0].n, 1);
});
