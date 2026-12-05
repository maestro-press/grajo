/**
 * ws-attach-r1: a second Crow instance "attaches" to the Workspace a first one runs, with its own least-privilege
 * Nextcloud user. Bundle side: the configurable bot user (config + calendar ownership + known bot authors), the
 * attached mode (no comment watcher, no editor secret) — and, in workspace-bootstrap.test.js, ops/attach.sh.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UNAVAILABLE = "Live co-editing is not available on this Crow.";

const BASE_ENV = [
  "WORKSPACE_BOOTSTRAP_DONE=1",
  "WORKSPACE_PUBLIC_HOST=crow.example.ts.net",
  "WORKSPACE_BOT_APP_PASSWORD=pw-secret-123",
  "WORKSPACE_ONLYOFFICE_JWT_SECRET=jwt-secret-123",
];

let home, C;
before(async () => {
  home = mkdtempSync(join(tmpdir(), "ws-attach-"));
  process.env.CROW_HOME = home;
  C = await import("../bundles/workspace/server/config.js");
});
function writeEnv(lines) {
  mkdirSync(join(home, "bundles", "workspace"), { recursive: true });
  writeFileSync(join(home, "bundles", "workspace", ".env"), `${lines.join("\n")}\n`, { mode: 0o600 });
}
const envWith = (...extra) => [...BASE_ENV, ...extra];

// ---- 1. the configurable bot user ----------------------------------------------------------------------------

test("WORKSPACE_BOT_USER: absent → crow-bot; valid → cfg.user; invalid → not_ready that never echoes the value", () => {
  assert.equal(C.BOT_USER, "crow-bot", "the default is still exported for compatibility");
  writeEnv(envWith());
  assert.equal(C.getConfig().user, "crow-bot");

  writeEnv(envWith("WORKSPACE_BOT_USER=r4-bot"));
  assert.equal(C.getConfig().user, "r4-bot");
  writeEnv(envWith("WORKSPACE_BOT_USER=b.b_2"));
  assert.equal(C.getConfig().user, "b.b_2");

  for (const bad of ["R4-bot", "-bot", "r4 bot", "r4-bot;rm -rf", "x".repeat(40)]) {
    writeEnv(envWith(`WORKSPACE_BOT_USER=${bad}`));
    assert.throws(() => C.getConfig(), (e) => e.code === "not_ready" && !e.message.includes(bad), bad);
  }
  writeEnv(envWith("WORKSPACE_BOT_USER=a"));
  assert.throws(() => C.getConfig(), (e) => e.code === "not_ready", "too short");
});

test("the secret forms still use the configured user (plain, URL-encoded and Basic)", () => {
  writeEnv(envWith("WORKSPACE_BOT_USER=r4-bot"));
  const cfg = C.getConfig();
  const basic = Buffer.from(`r4-bot:${cfg.appPassword}`).toString("base64");
  assert.equal(C.redact(`a ${cfg.appPassword} b ${encodeURIComponent(cfg.appPassword)} c ${basic}`, cfg), "a [redacted] b [redacted] c [redacted]");
  assert.ok(!C.redact(`x ${cfg.appPassword}`, cfg).includes(cfg.appPassword), "redact() with no cfg finds the live config");
});

// ---- 2. calendar ownership -----------------------------------------------------------------------------------

const DAV_XML = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:oc="http://owncloud.org/ns">
<d:response><d:href>/remote.php/dav/calendars/r4-bot/own/</d:href><d:propstat><d:prop><d:displayname>Own</d:displayname><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><oc:owner-principal>principals/users/r4-bot</oc:owner-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/remote.php/dav/calendars/r4-bot/menu_shared_by_admin/</d:href><d:propstat><d:prop><d:displayname>Menu</d:displayname><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set><oc:owner-principal>principals/users/crow-bot</oc:owner-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

/** A minimal CalDAV home for the configured user: the collection listing, plus principal display names. */
async function davStub() {
  const server = createServer((req, res) => {
    const url = decodeURIComponent(String(req.url || "").split("?")[0]);
    if (req.method === "PROPFIND" && url === "/remote.php/dav/calendars/r4-bot/") {
      res.writeHead(207, { "Content-Type": "application/xml" }); res.end(DAV_XML); return;
    }
    if (req.method === "PROPFIND" && url.startsWith("/remote.php/dav/principals/users/")) {
      const uid = url.slice("/remote.php/dav/principals/users/".length).replace(/\/$/, "");
      res.writeHead(207, { "Content-Type": "application/xml" });
      res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${url}</d:href><d:propstat><d:prop><d:displayname>${uid} Name</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test("with WORKSPACE_BOT_USER=r4-bot a calendar owned by r4-bot is NOT shared; one owned by crow-bot IS", async () => {
  writeEnv(envWith("WORKSPACE_BOT_USER=r4-bot"));
  const cfg = C.getConfig();
  assert.equal(cfg.user, "r4-bot");
  const { isShared, calendarDefs } = await import("../bundles/workspace/server/tools/calendar.js");
  assert.equal(isShared("r4-bot", cfg.user), false);
  assert.equal(isShared("crow-bot", cfg.user), true);
  assert.equal(isShared(null, cfg.user), true, "an unknown owner counts as shared");

  // ... and the tool itself compares against the configured user, not a constant
  const dav = await davStub();
  try {
    const live = { ...cfg, ncUrl: dav.url };
    const r = await calendarDefs[0].run({}, { getConfig: () => live, clock: { now: () => Date.now(), sleep: async () => {} } });
    const by = Object.fromEntries(r.calendars.map((c) => [c.id, c]));
    assert.equal(by.own.shared, false, "owned by r4-bot → the bot's own");
    assert.equal(by.menu_shared_by_admin.shared, true, "owned by crow-bot → shared with this instance's bot");
  } finally { await dav.close(); }
});

// ---- 3. known bot authors ------------------------------------------------------------------------------------

test("isBotAuthor: every listed bot account (bare or <instanceid>_<name>), never a person who merely starts like one", async () => {
  const { isBotAuthor } = await import("../bundles/workspace/server/comments/identity.js");
  writeEnv(envWith("WORKSPACE_BOT_USER=r4-bot", "WORKSPACE_KNOWN_BOT_USERS=r4-bot,s2-bot"));
  const known = C.getConfig().knownBotUsers;
  assert.deepEqual([...known], ["crow-bot", "r4-bot", "s2-bot"]);
  assert.equal(isBotAuthor("Crow bot", "r4-bot", known), true);
  assert.equal(isBotAuthor("Crow bot", "x_r4-bot", known), true);
  assert.equal(isBotAuthor("Crow bot", "ocabc123xyz_r4-bot", known), true);
  assert.equal(isBotAuthor("Crow bot", "s2-bot", known), true);
  assert.equal(isBotAuthor("Crow bot", "r4-botany", known), false, "a person whose name starts like the bot is not one");
  assert.equal(isBotAuthor("Crow bot", "alex", known), false);
  assert.equal(isBotAuthor("Crow bot", "crow-bot", known), true, "crow-bot stays a bot");
  assert.equal(isBotAuthor("Crow bot", "ocabc123xyz_crow-bot", known), true);
  // the label rules are unchanged
  assert.equal(isBotAuthor("r4-bot (bot)", null, known), true);
  assert.equal(isBotAuthor("Crow (via alpha)", null, known), true);
  // no list (an older caller): exactly the old default
  assert.equal(isBotAuthor("Crow bot", "crow-bot"), true);
  assert.equal(isBotAuthor("Crow bot", "r4-bot"), false);
});

test("knownBotUsers: invalid entries are ignored, duplicates collapse, it is frozen and always names this instance's bot", () => {
  writeEnv(envWith());
  assert.deepEqual([...C.getConfig().knownBotUsers], ["crow-bot"]);
  writeEnv(envWith("WORKSPACE_BOT_USER=r4-bot", "WORKSPACE_KNOWN_BOT_USERS= s2-bot , Bad Name,, crow-bot ,R4-bot, s2-bot"));
  const known = C.getConfig().knownBotUsers;
  assert.deepEqual([...known], ["crow-bot", "r4-bot", "s2-bot"]);
  assert.equal(Object.isFrozen(known), true);
});

// ---- 4. attached mode ----------------------------------------------------------------------------------------

test("WORKSPACE_ATTACHED=1 → cfg.attached === true; absent → false", () => {
  writeEnv(envWith());
  assert.equal(C.getConfig().attached, false);
  writeEnv(envWith("WORKSPACE_ATTACHED=1"));
  assert.equal(C.getConfig().attached, true);
});

test("attached: the queue worker starts, the comment watcher does not, and one line says so", async () => {
  const { startBackgroundWorkers } = await import("../bundles/workspace/panel/routes.js");
  const started = [];
  const mods = {
    "server/db.js": { openWorkspaceDb: async () => ({}) },
    "server/queue/worker.js": { startQueueWorker: () => started.push("queue") },
  };
  const load = async (rel) => {
    if (rel === "server/comments/watcher.js") { started.push("watcher-load"); return { startCommentWatcher: () => started.push("watcher") }; }
    return mods[rel];
  };
  const clock = { now: () => 1_800_000_000_000, sleep: async () => {} };
  const logs = [];
  const saved = console.log;
  console.log = (m) => logs.push(String(m));
  try {
    await startBackgroundWorkers({ clock, load: async (rel) => (rel === "server/config.js" ? { getConfig: () => ({ attached: true }) } : load(rel)) });
    assert.deepEqual(started, ["queue"], "no watcher was loaded or started");
    assert.ok(logs.includes("[workspace] attached: comment watcher not started"), JSON.stringify(logs));
    // the control: a first instance (not attached) still runs it
    started.length = 0;
    await startBackgroundWorkers({ clock, load: async (rel) => (rel === "server/config.js" ? { getConfig: () => ({ attached: false }) } : load(rel)) });
    assert.deepEqual(started, ["queue", "watcher-load", "watcher"]);
  } finally { console.log = saved; }
});

test("with no editor secret the command service answers not_available instead of sending an unsigned request", async () => {
  const { ooCommand } = await import("../bundles/workspace/server/nc/onlyoffice.js");
  await assert.rejects(
    ooCommand({ ooUrl: "http://127.0.0.1:1", jwtSecret: "" }, { c: "info", key: "k" }),
    (e) => e.code === "not_available" && e.message === UNAVAILABLE,
  );
  await assert.rejects(
    ooCommand({ ooUrl: "http://127.0.0.1:1" }, { c: "drop", key: "k", users: [] }),
    (e) => e.code === "not_available" && e.message === UNAVAILABLE,
  );
});

test("the live endpoints answer not_available when the editor secret is missing (503, same fixed sentence)", async () => {
  const express = (await import("express")).default;
  const { liveRouter } = await import("../bundles/workspace/server/live/routes-live.js");
  const cfg = { ...C.getConfig(), jwtSecret: "" };
  const app = express();
  app.use(liveRouter({ Router: express.Router, json: express.json, db: {}, getConfig: () => cfg, clock: { now: () => Date.now(), sleep: async () => {} } }));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [method, path] of [["GET", "/pending?key=k&pv=0.2.0"], ["POST", "/claim"], ["POST", "/comments"]]) {
      const r = await fetch(`${base}${path}`, { method, headers: { Authorization: "Bearer a.b.c", "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      assert.equal(r.status, 503, path);
      assert.deepEqual(await r.json(), { error: "not_available", message: UNAVAILABLE }, path);
    }
  } finally { await new Promise((r) => server.close(r)); }
});