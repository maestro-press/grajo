/**
 * #72 a: the ntfy reminder buttons' token store (servers/gateway/reminder-action-tokens.js).
 *
 * Pinned: the directory and file modes; a symlinked file is refused; only sha256 reaches the disk;
 * prune and the 200-entry cap; a used token cannot be claimed again; a wrong verb or kind is refused
 * (and does not use the token up); two concurrent claims act exactly once; a mint racing a claim
 * never resurrects the used entry; the digest; actionBase (https CROW_DASHBOARD_URL only, never a
 * crow_instances row, a satellite gets none).
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reminder-action-tokens-"));
const HOME = join(root, "home");
const SECRETS = join(HOME, "secrets");
process.env.CROW_HOME = HOME;
process.env.CROW_DATA_DIR = join(root, "data");
mkdirSync(process.env.CROW_HOME, { recursive: true });

const T = await import("../servers/gateway/reminder-action-tokens.js");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const NOW = 1_800_000_000_000;
const env = () => ({ ...process.env });
const secrets = () => SECRETS;
const storeFile = () => join(secrets(), T.TOKEN_FILE);

const mintA = (over = {}) => T.mintActionToken({
  notificationId: 7, scheduleId: 3, digest: "d1", verbs: ["done", "stop"], expiresAt: NOW + 60_000, now: NOW, env: env(), ...over,
});

beforeEach(() => {
  rmSync(secrets(), { recursive: true, force: true });
  T._resetForTest();
});

test("the secrets dir is created 0700 and the store is 0600, holding only sha256 of the token", async () => {
  const tok = await mintA();
  assert.match(tok, T.TOKEN_RE);
  assert.equal(statSync(secrets()).mode & 0o777, 0o700);
  assert.equal(statSync(storeFile()).mode & 0o777, 0o600);
  const text = readFileSync(storeFile(), "utf8");
  assert.ok(!text.includes(tok), "the raw token is never on disk");
  const stored = JSON.parse(text).entries;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].hash, sha(tok));
  assert.equal(stored[0].kind, "action");
  assert.deepEqual(stored[0].verbs, ["done", "stop"]);
});

test("a secrets dir open to other users is refused (never repaired)", async () => {
  mkdirSync(secrets(), { recursive: true, mode: 0o755 });
  chmodSync(secrets(), 0o755);
  assert.equal(await mintA(), null);
  assert.equal(statSync(secrets()).mode & 0o777, 0o755, "the mode is left as it is");
  assert.equal(existsSync(storeFile()), false);
});

test("a symlinked store file is refused for mint and claim", async () => {
  const tok = await mintA();
  const real = join(root, "elsewhere.json");
  writeFileSync(real, readFileSync(storeFile()), { mode: 0o600 });
  rmSync(storeFile());
  symlinkSync(real, storeFile());
  assert.equal(await T.claimToken({ token: tok, verb: "done", now: NOW, env: env() }), null);
  assert.equal(await mintA(), null);
});

test("a group-readable store file is refused", async () => {
  const tok = await mintA();
  chmodSync(storeFile(), 0o640);
  assert.equal(await T.claimToken({ token: tok, verb: "done", now: NOW, env: env() }), null);
});

test("a used token cannot be claimed again; an expired one never", async () => {
  const tok = await mintA();
  const e = await T.claimToken({ token: tok, verb: "stop", now: NOW, env: env() });
  assert.equal(e.schedule_id, 3);
  assert.equal(e.notification_id, 7);
  assert.equal(await T.claimToken({ token: tok, verb: "stop", now: NOW, env: env() }), null);
  assert.equal(await T.claimToken({ token: tok, verb: "done", now: NOW, env: env() }), null, "one token, one use, whichever verb");
  const late = await mintA();
  assert.equal(await T.claimToken({ token: late, verb: "done", now: NOW + 60_000, env: env() }), null);
});

test("wrong verb or kind is refused and does not use the token up", async () => {
  const oneOff = await mintA({ verbs: ["done"] });
  assert.equal(await T.claimToken({ token: oneOff, verb: "stop", now: NOW, env: env() }), null);
  assert.equal(await T.claimToken({ token: oneOff, verb: "resume", now: NOW, env: env() }), null);
  assert.ok(await T.claimToken({ token: oneOff, verb: "done", now: NOW, env: env() }), "still usable for its own verb");

  const undo = await T.mintUndoToken({ scheduleId: 3, digest: "d1", now: NOW, env: env() });
  assert.equal(await T.claimToken({ token: undo, verb: "done", now: NOW, env: env() }), null);
  assert.equal(await T.claimToken({ token: undo, verb: "stop", now: NOW, env: env() }), null);
  const u = await T.claimToken({ token: undo, verb: "resume", now: NOW, env: env() });
  assert.equal(u.kind, "undo");
  assert.equal(await T.claimToken({ token: undo, verb: "resume", now: NOW + 1, env: env() }), null);

  const later = await T.mintUndoToken({ scheduleId: 3, digest: "d1", now: NOW, env: env() });
  assert.equal(await T.claimToken({ token: later, verb: "resume", now: NOW + T.UNDO_TTL_MS, env: env() }), null, "undo lives 10 minutes");
  assert.equal(await T.mintActionToken({ notificationId: 7, scheduleId: 3, digest: "d", verbs: ["resume"], expiresAt: NOW + 1000, now: NOW, env: env() }), null,
    "an action token never carries resume");
});

test("malformed tokens are refused without reading anything", async () => {
  for (const tok of [undefined, null, 42, "", "short", "x".repeat(44), "a".repeat(42) + "=", { token: "x" }]) {
    assert.equal(await T.claimToken({ token: tok, verb: "done", now: NOW, env: env() }), null);
  }
});

test("two concurrent claims: exactly one wins", async () => {
  const tok = await mintA();
  const results = await Promise.all(Array.from({ length: 8 }, () => T.claimToken({ token: tok, verb: "done", now: NOW, env: env() })));
  assert.equal(results.filter(Boolean).length, 1);
});

test("a mint racing a claim never resurrects the used entry", async () => {
  const tok = await mintA();
  const [claimed, , ] = await Promise.all([
    T.claimToken({ token: tok, verb: "done", now: NOW, env: env() }),
    mintA({ notificationId: 8 }),
    mintA({ notificationId: 9 }),
  ]);
  assert.ok(claimed);
  assert.equal(await T.claimToken({ token: tok, verb: "done", now: NOW, env: env() }), null);
  const entries = JSON.parse(readFileSync(storeFile(), "utf8")).entries;
  assert.equal(entries.length, 3);
  assert.ok(entries.find((e) => e.hash === sha(tok)).used_at, "still marked used");
});

test("prune drops expired and long-used entries; the store is capped at 200", async () => {
  const a = await mintA({ expiresAt: NOW + 10_000 });
  await mintA({ expiresAt: NOW + 5 * 3_600_000 });
  await T.claimToken({ token: a, verb: "done", now: NOW, env: env() });
  assert.equal(await T.prune({ now: NOW + 20_000, env: env() }), 1, "expired gone");
  const b = await mintA({ expiresAt: NOW + 5 * 3_600_000 });
  await T.claimToken({ token: b, verb: "done", now: NOW, env: env() });
  assert.equal(await T.prune({ now: NOW + 3_600_001, env: env() }), 1, "used more than an hour ago gone");

  rmSync(storeFile());
  const first = await mintA({ now: NOW });
  for (let i = 1; i <= T.MAX_ENTRIES; i++) await mintA({ now: NOW + i, notificationId: 100 + i });
  const entries = JSON.parse(readFileSync(storeFile(), "utf8")).entries;
  assert.equal(entries.length, T.MAX_ENTRIES);
  assert.ok(!entries.some((e) => e.hash === sha(first)), "the oldest was dropped");
});

test("scheduleDigest covers task, cron and zone (tz null when absent)", () => {
  const base = { task: "reminder:tea", cron_expression: "0 9 * * *", tz: null };
  const d = T.scheduleDigest(base);
  assert.equal(d, sha(JSON.stringify(["reminder:tea", "0 9 * * *", null])));
  assert.equal(T.scheduleDigest({ task: "reminder:tea", cron_expression: "0 9 * * *" }), d, "a missing tz column reads as null");
  assert.notEqual(T.scheduleDigest({ ...base, task: "reminder:coffee" }), d);
  assert.notEqual(T.scheduleDigest({ ...base, cron_expression: "0 10 * * *" }), d);
  assert.notEqual(T.scheduleDigest({ ...base, tz: "Europe/Madrid" }), d);
  assert.equal(T.scheduleDigest({ ...base, updated_at: "x", next_run: "y", enabled: 0 }), d, "a tick or a boot changes none of it");
});

test("actionBase: an https CROW_DASHBOARD_URL only; http, none, or a satellite click base → none", () => {
  assert.equal(T.actionBase({ CROW_DASHBOARD_URL: "https://crow.example.ts.net:8444/" }), "https://crow.example.ts.net:8444");
  assert.equal(T.actionBase({ CROW_DASHBOARD_URL: "http://crow.example.ts.net:8444" }), "", "http refused");
  assert.equal(T.actionBase({ CROW_DASHBOARD_URL: "https://u:p@crow.example.ts.net" }), "", "credentials in the URL refused");
  assert.equal(T.actionBase({ CROW_DASHBOARD_URL: "not a url" }), "");
  assert.equal(T.actionBase({}), "");
  assert.equal(T.actionBase({ CROW_GATEWAY_URL: "https://crow.example.ts.net" }), "", "never the public gateway URL");
  assert.equal(T.actionBase({ CROW_DASHBOARD_URL: "https://sat.example.ts.net:8447", NTFY_CLICK_BASE_URL: "https://crow.example.ts.net:8444" }), "",
    "a satellite publishing for its home instance gets no buttons");
  assert.equal(T.actionBase({ CROW_DASHBOARD_URL: "https://crow.example.ts.net:8444", NTFY_CLICK_BASE_URL: "https://crow.example.ts.net:8444/" }),
    "https://crow.example.ts.net:8444", "the same origin is fine");
});

test("buildReminderActions: no CROW_DASHBOARD_URL, no buttons", async () => {
  const none = await T.buildReminderActions({
    schedule: { id: 3, task: "reminder:tea", cron_expression: "0 9 * * *", tz: null }, notificationId: 7, now: NOW,
    env: { ...env(), CROW_DASHBOARD_URL: "" },
  });
  assert.equal(none, null);
});

test("buildReminderActions: two buttons for a recurring reminder, one for a one-off, expiry from the next run", async () => {
  const e = { ...env(), CROW_DASHBOARD_URL: "https://crow.example.ts.net:8444" };
  const next = new Date(NOW + 30 * 60_000).toISOString();
  const acts = await T.buildReminderActions({
    schedule: { id: 3, task: "reminder:tea", cron_expression: "*/30 * * * *", tz: null }, notificationId: 7, nextRun: next, lang: "es", now: NOW, env: e,
  });
  assert.equal(acts.length, 2);
  assert.deepEqual(acts.map((a) => a.label), ["Hecho", "Dejar de recordar"]);
  assert.deepEqual(acts.map((a) => a.url), ["https://crow.example.ts.net:8444/reminder-action/done", "https://crow.example.ts.net:8444/reminder-action/stop"]);
  for (const a of acts) {
    assert.equal(a.action, "http");
    assert.equal(a.method, "POST");
    assert.deepEqual(a.headers, { "X-Crow-Action": "1", "Content-Type": "application/json" });
    assert.equal(a.clear, true);
  }
  const { token } = JSON.parse(acts[0].body);
  const entry = JSON.parse(readFileSync(storeFile(), "utf8")).entries.find((x) => x.hash === sha(token));
  assert.equal(entry.expires_at, NOW + 30 * 60_000, "min(now + 6 h, the new next run)");

  const once = await T.buildReminderActions({
    schedule: { id: 4, task: "reminder:call", cron_expression: "@once", tz: null }, notificationId: 8, nextRun: next, now: NOW, env: e,
  });
  assert.equal(once.length, 1);
  assert.equal(once[0].label, "Done");
  const t2 = JSON.parse(once[0].body).token;
  const e2 = JSON.parse(readFileSync(storeFile(), "utf8")).entries.find((x) => x.hash === sha(t2));
  assert.equal(e2.expires_at, NOW + T.ACTION_TTL_MS, "a one-off: now + 6 h");
  assert.deepEqual(e2.verbs, ["done"]);
});
