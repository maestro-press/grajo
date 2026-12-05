/**
 * Campaigns: approving a post (and so letting it publish to Reddit under the owner's
 * credential) is the OWNER's act, never an MCP caller's. Like the board's owner verbs
 * (approve_plan / decide_result), it lives only on the dashboard.
 *
 *   (a) the MCP tool list carries no approve verb;
 *   (b) crow_campaign_create / crow_campaign_update refuse require_approval:false (a refusal,
 *       not a silent drop, so the model never tells the owner posts will publish unattended),
 *       crow_campaign_update_post cannot set "approved", and an MCP edit of an approved post
 *       sends it back for approval;
 *   (c) a campaign that still carries require_approval = 0 from before the fix never lets an
 *       MCP-scheduled post skip approval, and crow_campaign_publish_post publishes only a post
 *       the owner approved;
 *   (d) the owner routes approve (API: session + CSRF; panel page: the owner's session), and
 *       refuse a request with no session, a bad CSRF token, or one from this machine itself
 *       (a bot with a shell or the egress relay's loopback socket);
 *   (e) there is no owner-side auto-publish either: the campaign page never says "Auto-publish".
 *
 * Scratch HOME / CROW_HOME / data dir, set before anything is imported; snoowrap (the bundle's
 * own dependency, not installed at the repo root) is an inert stub. No network.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const dir = mkdtempSync(join(tmpdir(), "campaigns-owner-approval-"));
const DATA = join(dir, "data");
const HOME = join(dir, "home");
const CROW_HOME = join(dir, "crow");
for (const d of [DATA, HOME, CROW_HOME]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.CROW_DISABLE_NOSTR = "1";
process.env.CROW_DISABLE_HEALTH_MONITOR = "1";
process.env.CROW_CAMPAIGNS_ENCRYPTION_KEY = "test-only-campaigns-key-0123456789abcdef";
delete process.env.CROW_SKIP_CONFIRM_GATES;
delete process.env.CROW_CSRF_STRICT; // strict (the default)

const REPO = join(import.meta.dirname, "..");
const DB_FILE = join(DATA, "crow.db");

let db, client, server, http, base, panel, markFromLaptop, fromLaptop;
const SESSION = "campaigns-owner-session-value";
let TOKEN = "";

before(async () => {
  // snoowrap lives in the bundle's own node_modules; nothing here talks to Reddit.
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, next) {
      try { return next(specifier, context); } catch (err) {
        if (specifier !== "snoowrap" || err?.code !== "ERR_MODULE_NOT_FOUND") throw err;
        return { url: "crow-test-stub:snoowrap", shortCircuit: true };
      }
    },
    load(url, context, next) {
      if (url !== "crow-test-stub:snoowrap") return next(url, context);
      return { format: "module", source: "export default class Snoowrap { constructor() { throw new Error('no reddit in tests'); } }", shortCircuit: true };
    },
  });

  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  const { initCampaignsTables } = await import("../bundles/campaigns/server/init-tables.js");
  await initCampaignsTables(db);

  // The owner's session row, as dashboard/auth.js writes one (a local password login).
  await db.execute({
    sql: "INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at) VALUES (?, 'access', 'dashboard', 'dashboard', datetime('now', '+1 day'))",
    args: [createHash("sha256").update(SESSION).digest("hex")],
  });
  ({ csrfTokenForSession: TOKEN } = await import("../servers/gateway/dashboard/shared/csrf.js"));
  TOKEN = TOKEN(SESSION);
  ({ markFromLaptop, fromLaptop } = await import("./helpers/off-box.js"));

  const { createCampaignsServer } = await import("../bundles/campaigns/server/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  server = createCampaignsServer(DB_FILE);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "campaigns-owner-approval-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);

  // The panel API router behind an auth stub that reads the session cookie (the real
  // dashboardAuth verifies it; the owner check below reads the row). A request is from the
  // owner's laptop unless it says it is on this machine.
  const { default: campaignsRouter } = await import("../bundles/campaigns/panel/routes.js");
  const auth = (req, _res, next) => {
    const m = /crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (req.headers["x-test-on-box"] !== "1") markFromLaptop(req); next(); });
  app.use(campaignsRouter(auth));
  http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  base = `http://127.0.0.1:${http.address().port}`;

  ({ default: panel } = await import("../bundles/campaigns/panel/campaigns.js"));
});

after(async () => {
  try { await client?.close(); } catch {}
  try { http?.close(); } catch {}
  try { db?.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

const call = (name, args) => client.callTool({ name, arguments: args });
const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");

async function newCampaign({ requireApproval = 1, withCredential = false } = {}) {
  let credId = null;
  if (withCredential) {
    credId = Number((await db.execute({
      sql: "INSERT INTO campaigns_credentials (platform, username, client_id_enc, client_secret_enc, password_enc) VALUES ('reddit', 'alex', 'x', 'x', 'x')",
    })).lastInsertRowid);
  }
  return Number((await db.execute({
    sql: "INSERT INTO campaigns_campaigns (name, status, require_approval, credential_id) VALUES ('Test campaign', 'active', ?, ?)",
    args: [requireApproval, credId],
  })).lastInsertRowid);
}
async function newPost(campaignId, status = "draft") {
  return Number((await db.execute({
    sql: "INSERT INTO campaigns_posts (campaign_id, subreddit_name, title, body, status) VALUES (?, 'test', 'A title', 'A body', ?)",
    args: [campaignId, status],
  })).lastInsertRowid);
}
async function statusOf(postId) {
  return (await db.execute({ sql: "SELECT status FROM campaigns_posts WHERE id = ?", args: [postId] })).rows[0]?.status;
}

// ---------------------------------------------------------------------------
// (a)
// ---------------------------------------------------------------------------
test("(a) the MCP tool list carries no approve verb", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("crow_campaign_schedule_post"), "sanity: the server's tools are listed");
  assert.deepEqual(names.filter((n) => /approv/i.test(n)), []);
  for (const t of tools) {
    const props = Object.keys(t.inputSchema?.properties || {});
    if (t.name === "crow_campaign_update_post") {
      assert.ok(!(t.inputSchema.properties.status?.enum || []).includes("approved"), "update_post cannot set approved");
    }
    assert.ok(!props.includes("approve"), `${t.name} has no approve argument`);
  }
});

// ---------------------------------------------------------------------------
// (b)
// ---------------------------------------------------------------------------
test("(b) create with require_approval:false is refused and writes nothing", async () => {
  const before = Number((await db.execute("SELECT COUNT(*) AS n FROM campaigns_campaigns")).rows[0].n);
  const r = await call("crow_campaign_create", { name: "Unattended", require_approval: false });
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), /owner/i);
  const after = Number((await db.execute("SELECT COUNT(*) AS n FROM campaigns_campaigns")).rows[0].n);
  assert.equal(after, before);
});

test("(b) update with require_approval:false is refused and the column stays 1", async () => {
  const id = await newCampaign();
  const r = await call("crow_campaign_update", { campaign_id: id, name: "Renamed", require_approval: false });
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), /owner/i);
  const row = (await db.execute({ sql: "SELECT name, require_approval FROM campaigns_campaigns WHERE id = ?", args: [id] })).rows[0];
  assert.equal(Number(row.require_approval), 1);
  assert.equal(row.name, "Test campaign", "nothing else in the refused call was written");
});

test("(b) update_post cannot set approved, and an edit of an approved post sends it back for approval", async () => {
  const id = await newCampaign();
  const p1 = await newPost(id, "pending_approval");
  const r = await call("crow_campaign_update_post", { post_id: p1, status: "approved" });
  assert.equal(r.isError, true, text(r));
  assert.equal(await statusOf(p1), "pending_approval");

  const p2 = await newPost(id, "approved");
  const r2 = await call("crow_campaign_update_post", { post_id: p2, body: "Different words than the owner approved" });
  assert.notEqual(r2.isError, true, text(r2));
  assert.equal(await statusOf(p2), "pending_approval");
});

// ---------------------------------------------------------------------------
// (c)
// ---------------------------------------------------------------------------
test("(c) a pre-fix require_approval=0 campaign still schedules posts as pending_approval", async () => {
  const id = await newCampaign({ requireApproval: 0 });
  for (const start of ["draft", "approved"]) {
    const p = await newPost(id, start);
    const r = await call("crow_campaign_schedule_post", { post_id: p, scheduled_at: "2030-01-01T12:00:00Z" });
    assert.notEqual(r.isError, true, text(r));
    assert.equal(await statusOf(p), "pending_approval", `a ${start} post scheduled through MCP waits for the owner`);
  }
});

test("(c) publish_post publishes only an owner-approved post (no confirm token for anything else)", async () => {
  const id = await newCampaign({ requireApproval: 0, withCredential: true });
  for (const start of ["draft", "pending_approval", "scheduled", "failed"]) {
    const p = await newPost(id, start);
    const r = await call("crow_campaign_publish_post", { post_id: p });
    assert.equal(r.isError, true, `${start}: ${text(r)}`);
    assert.doesNotMatch(text(r), /confirm_token/);
    assert.match(text(r), /approv/i);
    assert.equal(await statusOf(p), start);
  }
});

// ---------------------------------------------------------------------------
// (d) the API route
// ---------------------------------------------------------------------------
function api(method, path, body, { session = true, token = TOKEN, onBox = false } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (session) headers.Cookie = `crow_session=${SESSION}`;
  if (token !== null) headers["X-Crow-Csrf"] = token; // null: no CSRF header at all
  if (onBox) headers["x-test-on-box"] = "1";
  return fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

test("(d) POST /api/campaigns/:id/approve: the owner with a CSRF token approves", async () => {
  const id = await newCampaign();
  const p = await newPost(id, "pending_approval");
  const r = await api("POST", `/api/campaigns/${id}/approve`, { post_ids: [p] });
  assert.equal(r.status, 200, await r.text());
  assert.equal(await statusOf(p), "approved");
});

test("(d) POST /api/campaigns/:id/approve is refused without a session, with a bad token, or from this machine", async () => {
  const id = await newCampaign();
  const p = await newPost(id, "pending_approval");
  const cases = [
    [{ session: false }, 404],
    [{ token: null }, 403],
    [{ token: "wrong-token-0123456789abcdef0123" }, 403],
    [{ onBox: true }, 404],
  ];
  for (const [opts, want] of cases) {
    const r = await api("POST", `/api/campaigns/${id}/approve`, { post_ids: [p] }, opts);
    assert.equal(r.status, want, `${JSON.stringify(opts)} -> ${r.status}`);
    assert.equal(await statusOf(p), "pending_approval");
  }
});

test("(d) PUT /api/posts/:id and retry, which can also make a post approved, are owner + CSRF too", async () => {
  const id = await newCampaign();
  const p = await newPost(id, "pending_approval");
  for (const opts of [{ token: null }, { onBox: true }, { session: false }]) {
    const r = await api("PUT", `/api/posts/${p}`, { status: "approved" }, opts);
    assert.ok(r.status === 403 || r.status === 404, `${JSON.stringify(opts)} -> ${r.status}`);
    assert.equal(await statusOf(p), "pending_approval");
  }
  const f = await newPost(id, "failed");
  for (const opts of [{ token: null }, { onBox: true }]) {
    const r = await api("POST", `/api/posts/${f}/retry`, undefined, opts);
    assert.ok(r.status === 403 || r.status === 404, `${JSON.stringify(opts)} -> ${r.status}`);
    assert.equal(await statusOf(f), "failed");
  }
  const ok = await api("POST", `/api/posts/${f}/retry`);
  assert.equal(ok.status, 200);
  assert.equal(await statusOf(f), "approved");
});

// ---------------------------------------------------------------------------
// (d) the panel page's own Approve button (CSRF on /dashboard/* is the dashboard's own middleware)
// ---------------------------------------------------------------------------
async function panelPost(query, reqExtra) {
  let redirected = null;
  const req = { method: "POST", query, body: {}, headers: {}, ...reqExtra };
  const res = { redirectAfterPost(url) { redirected = url; }, redirect(url) { redirected = url; } };
  await panel.handler(req, res, { db, layout: ({ content }) => content, appRoot: REPO, lang: "en" });
  return redirected;
}

test("(d) the panel's Approve action approves only for the owner's own session", async () => {
  const id = await newCampaign();
  const p = await newPost(id, "pending_approval");
  // No session, and the owner's session used from this machine: refused.
  await panelPost({ action: "approve", post_id: String(p) }, fromLaptop({}));
  assert.equal(await statusOf(p), "pending_approval");
  await panelPost({ action: "approve", post_id: String(p) }, { dashboardSession: SESSION, socket: { remoteAddress: "127.0.0.1" } });
  assert.equal(await statusOf(p), "pending_approval");
  // The owner, from another machine: approved.
  await panelPost({ action: "approve", post_id: String(p) }, fromLaptop({ dashboardSession: SESSION }));
  assert.equal(await statusOf(p), "approved");
});

// ---------------------------------------------------------------------------
// (e)
// ---------------------------------------------------------------------------
test("(e) no owner-side auto-publish: a pre-fix require_approval=0 campaign page still says approval is required", async () => {
  const id = await newCampaign({ requireApproval: 0 });
  const html = await panel.handler(
    { method: "GET", query: { campaign_id: String(id) }, headers: {} },
    {},
    { db, layout: ({ content }) => content, appRoot: REPO, lang: "en" },
  );
  assert.doesNotMatch(String(html), /Auto-publish/);
  assert.match(String(html), /Approval required/);
});

// ---------------------------------------------------------------------------
// An MCP content edit of any post past draft/pending_approval needs a new approval: a failed
// post was owner-approved, so a rewrite must never reach the owner's Retry unseen.
// ---------------------------------------------------------------------------
test("(b) an MCP content edit of a failed, scheduled or approved post sends it back for approval", async () => {
  const id = await newCampaign();
  const edits = [
    { title: "A new title" }, { body: "New words" }, { post_type: "link" },
    { flair_id: "f1" }, { flair_text: "New flair" }, { scheduled_at: "2030-02-02T10:00:00Z" },
  ];
  for (const start of ["failed", "scheduled", "approved"]) {
    for (const edit of edits) {
      const p = await newPost(id, start);
      const r = await call("crow_campaign_update_post", { post_id: p, ...edit });
      assert.notEqual(r.isError, true, text(r));
      assert.equal(await statusOf(p), "pending_approval", `${start} + ${JSON.stringify(edit)}`);
    }
  }
  for (const start of ["draft", "pending_approval"]) {
    const p = await newPost(id, start);
    await call("crow_campaign_update_post", { post_id: p, body: "Edited" });
    assert.equal(await statusOf(p), start, `${start} keeps its status`);
  }
  for (const start of ["published", "publishing"]) {
    const p = await newPost(id, start);
    const r = await call("crow_campaign_update_post", { post_id: p, body: "Edited" });
    assert.equal(r.isError, true, `${start} edits are refused`);
    assert.equal(await statusOf(p), start);
  }
});

test("(d) the owner's Retry refuses a failed post an MCP caller edited after approval", async () => {
  const id = await newCampaign();
  const p = await newPost(id, "failed");
  await call("crow_campaign_update_post", { post_id: p, body: "Rewritten by a bot" });
  const r = await api("POST", `/api/posts/${p}/retry`);
  assert.equal(r.status, 400, "only an unedited failed post is retried");
  assert.equal(await statusOf(p), "pending_approval");
  await panelPost({ action: "retry", post_id: String(p) }, fromLaptop({ dashboardSession: SESSION }));
  assert.equal(await statusOf(p), "pending_approval");
});
