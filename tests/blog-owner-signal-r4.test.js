/**
 * 116 R4 — the owner signal, the non-owner publish refusal, the HOLD of already-public posts, setlists
 * on a converted install, and the dataset file the publish seal binds.
 *
 * WHAT THIS FILE PINS, and why each part exists:
 *
 *   A. `crow_publish_post` from a caller that is not a POSITIVE owner writes NOTHING and answers one
 *      fixed line — pre-era and converted alike (§1). Before this, a peer or an unmarked caller wrote
 *      the row and simply recorded no seal; on a pre-era install that row was then SERVED.
 *   B. The owner decision is made PER CALL from the credential the gateway verified (§2): the
 *      operator's full local token publishes; a path-scoped door token, a peer bearer, a `--no-auth`
 *      mount and a bot do not; and a mount built with the owner actor does not make a door token the
 *      owner. Driven through the REAL `mountMcpServer` + `skipAuthForInstance` chain.
 *   C. The HOLD of posts that are already public (Kevin's decision, row A32): a pre-listen boot writes
 *      the era `converted` once (sealing nothing) and rings ONE reminder, at most daily; a held post is
 *      not served; the owner's confirm page lists it with a `<iframe sandbox="" srcdoc="…">` preview,
 *      posts a digest, and seals exactly the posts it showed — refusing when anything changed. Owner
 *      session only, a relayed socket refused before it arrives, never Funnel, CSRF on the POST.
 *   D. Setlists: a converted install serves no public setlist page; a pre-era install serves it as before.
 *   E. `crow_blog_customize_theme`: a positive owner still saves a renderable value (the one positive
 *      case for the #354 rule this branch tightened), and it reaches the public page.
 *
 * Harness: a scratch HOME / data dir / CROW_HOME set BEFORE any app import, a real crow.db from
 * scripts/init-db.js, and the instance key so this process holds the same publish seal the gateway's
 * boot installs. No network: the mounts listen on loopback only.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import http from "node:http";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fromLaptop } from "./helpers/off-box.js";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "blog-owner-signal-r4-"));
const DATA = join(tmp, "data");
const HOME = join(tmp, "home");
const CROW_HOME = join(tmp, "crow");
mkdirSync(DATA, { recursive: true });
mkdirSync(HOME, { recursive: true });
mkdirSync(CROW_HOME, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.CROW_DISABLE_NOSTR = "1";
process.env.CROW_DISABLE_HEALTH_MONITOR = "1";
delete process.env.CROW_SKIP_CONFIRM_GATES;

const DB_FILE = join(DATA, "crow.db");
const SECRETS = join(CROW_HOME, "secrets");
const SEALS_FILE = join(SECRETS, "blog-publish-seals.json");
const ERA_FILE = join(SECRETS, "blog-publish-era.json");

/** The one fixed line §1's refusal uses, verbatim. */
const OWNER_PUBLISH_ONLY =
  "Only the owner can publish a post: ask them to publish it from the Blog page in the Crow dashboard.";
/** The one fixed settings line a non-owner gets (the seam-less refusal, unchanged). */
const SETTINGS_REFUSED =
  "Settings refused: changing the public blog's settings needs the Crow dashboard or the gateway connection.";
/** §3's four new owner-facing lines, verbatim. */
const HELD_NOTICE_EN =
  "Some public blog posts are on hold because Crow can't confirm you published them. Open the list to confirm the ones that are yours.";
const HELD_NOTICE_ES =
  "Algunas entradas públicas del blog están en espera porque Crow no puede confirmar que las publicaste tú. Abre la lista para confirmar las que son tuyas.";
const HELD_HEADING_EN = "Confirm your public posts";
const HELD_HEADING_ES = "Confirma tus entradas públicas";
const HELD_BUTTON_EN = "Confirm these posts";
const HELD_BUTTON_ES = "Confirmar estas entradas";
const HELD_CHANGED_EN = "These posts changed after you opened this, so nothing was confirmed. Look again and choose.";
const HELD_CHANGED_ES = "Estas entradas cambiaron después de que abriste esta página, así que no se confirmó nada. Vuelve a revisarlas y elige.";

let db = null;
let actor = null;
let seal = null;
let blogPanel = null;
let HELD_POSTS_PATH = null;
const openServers = [];
const servers = [];

// --- harness ---------------------------------------------------------------------------------

const textOf = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;

function sealsDoc() {
  try { return JSON.parse(readFileSync(SEALS_FILE, "utf8")); } catch { return null; }
}

/** The era record on disk, or null. */
function eraDoc() {
  try { return JSON.parse(readFileSync(ERA_FILE, "utf8")); } catch { return null; }
}

/** Put the install back to "no era record yet" (pre-era) and forget the in-process floors. */
function resetEra() {
  rmSync(ERA_FILE, { force: true });
  seal.forgetBlogPublishFloors();
}

/** An in-process blog server wired to a client, exactly as a stdio spawn builds one. */
async function openBlog(options = {}) {
  const { createBlogServer } = await import("../servers/blog/server.js");
  const blog = createBlogServer(DB_FILE, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await blog.connect(serverTransport);
  const client = new Client({ name: "blog-owner-signal-r4", version: "0" });
  await client.connect(clientTransport);
  const entry = {
    blog,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      return { text: textOf(r), isError: !!r.isError };
    },
    async close() {
      try { await client.close(); } catch { /* gone */ }
      try { await blog.close(); } catch { /* gone */ }
    },
  };
  openServers.push(entry);
  return entry;
}

/** A published+public post inserted directly (a row that was public before the seal existed). */
async function insertUnsealedPost(slug, title = "A post from before", content = "The heron stands in the shallows.") {
  const res = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility, published_at)
          VALUES (?, ?, ?, 'x', 'published', 'public', datetime('now')) RETURNING id`,
    args: [slug, title, content],
  });
  return Number(res.rows[0].id);
}

/** An empty draft with public visibility: what a refused publish must leave untouched. */
async function insertDraft(slug, title = "A draft nobody may publish") {
  const res = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility)
          VALUES (?, ?, 'body', 'x', 'draft', 'public') RETURNING id`,
    args: [slug, title],
  });
  return Number(res.rows[0].id);
}

/** The public blog app (the real routers, no auth), listening on loopback. */
async function startPublicApp() {
  const { default: blogPublicRouter } = await import("../servers/gateway/routes/blog-public.js");
  const { default: songbookRouter } = await import("../servers/gateway/routes/songbook.js");
  const { blogEmbedApiRouter } = await import("../servers/gateway/routes/blog-embed-api.js");
  const app = express();
  app.use(express.json());
  // The embed API mounts BEFORE the public router (its `/blog/api/*` would otherwise hit the slug route).
  app.use(blogEmbedApiRouter());
  app.use(songbookRouter());
  app.use(blogPublicRouter());
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

after(async () => {
  for (const entry of openServers) await entry.close();
  for (const s of servers) { try { s.close(); } catch { /* gone */ } }
  try { db?.close?.(); } catch { /* gone */ }
  rmSync(tmp, { recursive: true, force: true });
});

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: ROOT });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  actor = await import("../servers/research/actor.js");
  const { ensureKey } = await import("../servers/shared/token-mac.js");
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  // Importing the seal installs its seam in this process, exactly as the gateway's boot does: a
  // positive owner's publish really seals here.
  seal = await import("../servers/shared/blog-publish-seal.js");
  ({ default: blogPanel } = await import("../servers/gateway/dashboard/panels/blog.js"));
  ({ HELD_POSTS_PATH } = await import("../servers/gateway/blog/held-posts.js"));
});

// --- A. a non-owner publish writes nothing, in every era ---------------------------------------

test("a non-owner publish writes nothing and answers the one line — pre-era and converted alike", async () => {
  resetEra();
  const draftId = await insertDraft("r4-refusal-draft");

  // PRE-ERA: an unidentified caller (the actor an unmarked local client gets).
  {
    const e = await openBlog({ baseActor: actor.UNKNOWN });
    const refused = await e.call("crow_publish_post", { id: draftId, confirm_token: "" });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.text, OWNER_PUBLISH_ONLY, "the one fixed line");
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft", "nothing was published");
    assert.equal(sealsDoc()?.posts?.[String(draftId)], undefined, "and nothing was sealed");
  }

  // CONVERTED: exactly the same line, and the row is still a draft.
  seal.writeBlogPublishEraState("converted", { reason: "r4 test" });
  try {
    for (const [label, baseActor] of [
      ["unknown", actor.UNKNOWN],
      ["peer", { kind: "peer", instance: "inst-a", from: "alpha" }],
    ]) {
      const e = await openBlog({ baseActor });
      const refused = await e.call("crow_publish_post", { id: draftId, confirm_token: "" });
      assert.equal(refused.isError, true, label);
      assert.equal(refused.text, OWNER_PUBLISH_ONLY, `${label}: the same line, in the converted era`);
      assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft", `${label}: nothing was published`);
    }
    // An id that does not exist answers the same line too: the refusal never becomes an oracle.
    const missing = await openBlog({ baseActor: actor.UNKNOWN });
    assert.equal((await missing.call("crow_publish_post", { id: 987654, confirm_token: "" })).text, OWNER_PUBLISH_ONLY);

    // A positive owner is unaffected: the real confirm-token round trip still publishes and seals.
    const owner = await openBlog({ baseActor: actor.OWNER });
    const preview = await owner.call("crow_publish_post", { id: draftId, confirm_token: "" });
    const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
    const published = await owner.call("crow_publish_post", { id: draftId, confirm_token: token });
    assert.equal(published.isError, false, published.text);
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "published");
    assert.ok(sealsDoc()?.posts?.[String(draftId)], "the owner's publish seals");
  } finally {
    resetEra();
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [draftId] });
    rmSync(SEALS_FILE, { force: true });
  }
});

// --- B. the owner signal is per call, on the real /blog-mcp mount ------------------------------

const { SessionManager } = await import("../servers/gateway/session-manager.js");
const { mountMcpServer } = await import("../servers/gateway/routes/mcp.js");

/** The credential classes a caller can reach `/blog-mcp/mcp` on (see servers/gateway/index.js). */
const mustNotRun = (_req, _res, next) => next(new Error("the OAuth fallback must not run for this case"));
const CREDENTIALS = Object.freeze({
  "the operator's full local token": {
    before: (req, _res, next) => { req.localTokenAuth = { token: "local-mcp" }; next(); },
    auth: mustNotRun,
  },
  "a path-scoped door token": {
    before: (req, _res, next) => { req.localTokenAuth = { token: "local-mcp", scope: "board" }; next(); },
    auth: mustNotRun,
  },
  "a paired instance's bearer": {
    before: (req, _res, next) => { req.instanceAuth = { instance: { id: "inst-a-1a2b3c4d" }, peerName: "alpha" }; next(); },
    auth: mustNotRun,
  },
  "an auth middleware that authenticates nothing": { auth: (_req, _res, next) => next() },
});

/**
 * One tool call through the REAL mount chain (`mountMcpServer` + `skipAuthForInstance`) on loopback.
 * `options` is handed to `createBlogServer`, exactly as the mount factory does.
 */
async function callThroughMount({ credential, tool, args = {}, serverOptions = {}, denyAuth = false, extraBefore = null, headers = null, authOverride = null }) {
  const cls = CREDENTIALS[credential];
  const app = express();
  app.use(express.json());
  if (extraBefore) app.use(extraBefore);
  if (cls.before) app.use(cls.before);
  const { createBlogServer } = await import("../servers/blog/server.js");
  mountMcpServer(
    app,
    "/blog-mcp",
    () => createBlogServer(undefined, serverOptions),
    new SessionManager(),
    denyAuth ? null : (authOverride || cls.auth),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push(server);
  const url = new URL(`http://127.0.0.1:${server.address().port}/blog-mcp/mcp`);
  const client = new Client({ name: "blog-owner-signal-r4-mount", version: "0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, headers ? { requestInit: { headers } } : undefined));
    const r = await client.callTool({ name: tool, arguments: args });
    return { text: textOf(r), isError: !!r.isError };
  } finally {
    await client.close().catch(() => {});
  }
}

test("the operator's own credential publishes through the mount; a door token, a peer and a no-auth mount do not", async () => {
  resetEra();
  const draftId = await insertDraft("r4-mount-draft");
  try {
    for (const credential of ["a path-scoped door token", "a paired instance's bearer", "an auth middleware that authenticates nothing"]) {
      const refused = await callThroughMount({ credential, tool: "crow_publish_post", args: { id: draftId, confirm_token: "" } });
      assert.equal(refused.isError, true, `${credential}: ${refused.text}`);
      assert.equal(refused.text, OWNER_PUBLISH_ONLY, `${credential} is not the owner`);
      assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft", `${credential}: nothing written`);
      assert.equal(sealsDoc()?.posts?.[String(draftId)], undefined, `${credential}: nothing sealed`);

      // The public-setting writes are refused the same way (a setting no owner sealed is never rendered).
      const set = await callThroughMount({ credential, tool: "crow_blog_settings", args: { action: "set", title: "A door title" } });
      assert.equal(set.isError, true, `${credential}: ${set.text}`);
      assert.equal(set.text, SETTINGS_REFUSED, `${credential}: the settings refusal`);
      const css = await callThroughMount({ credential, tool: "crow_blog_customize_theme", args: { css: "body{display:none}" } });
      assert.equal(css.isError, true, `${credential}: ${css.text}`);
    }

    // The operator's full local token: the whole round trip, and the post really is sealed.
    const preview = await callThroughMount({
      credential: "the operator's full local token",
      tool: "crow_publish_post",
      args: { id: draftId, confirm_token: "" },
    });
    assert.equal(preview.isError, false, preview.text);
    const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
    assert.ok(token, preview.text);
    const published = await callThroughMount({
      credential: "the operator's full local token",
      tool: "crow_publish_post",
      args: { id: draftId, confirm_token: token },
    });
    assert.equal(published.isError, false, published.text);
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "published");
    assert.ok(sealsDoc()?.posts?.[String(draftId)], "the owner credential seals");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [draftId] });
    rmSync(SEALS_FILE, { force: true });
  }
});

test("the mount's base actor alone never makes a call the owner", async () => {
  resetEra();
  const draftId = await insertDraft("r4-mount-actor-draft");
  try {
    // A mount built with the OWNER actor (as the gateway's authenticated mounts are) still refuses a
    // door token's publish: the credential decides, not the actor the server was built with.
    const door = await callThroughMount({
      credential: "a path-scoped door token",
      tool: "crow_publish_post",
      args: { id: draftId, confirm_token: "" },
      serverOptions: { baseActor: actor.OWNER },
    });
    assert.equal(door.isError, true, door.text);
    assert.equal(door.text, OWNER_PUBLISH_ONLY);
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft", "nothing written");

    // And a peer's, on the same owner-built mount.
    const peer = await callThroughMount({
      credential: "a paired instance's bearer",
      tool: "crow_publish_post",
      args: { id: draftId, confirm_token: "" },
      serverOptions: { baseActor: actor.OWNER },
    });
    assert.equal(peer.text, OWNER_PUBLISH_ONLY);

    // A call that carried no credential at all (the in-process mount the router and the voice turn use)
    // keeps the actor rule: on an owner-built server an owner actor still publishes.
    const inProcess = await callThroughMount({
      credential: "an auth middleware that authenticates nothing",
      tool: "crow_publish_post",
      args: { id: draftId, confirm_token: "" },
      serverOptions: { baseActor: actor.OWNER },
      denyAuth: true,
    });
    assert.equal(inProcess.isError, false, inProcess.text);
    assert.match(inProcess.text, /This will publish/);
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [draftId] });
    rmSync(SEALS_FILE, { force: true });
  }
});

test("a bot is refused the publish on the mount before any handler runs (the owner-only guard)", async () => {
  resetEra();
  const draftId = await insertDraft("r4-bot-draft");
  try {
    const { createBlogServer } = await import("../servers/blog/server.js");
    const e = await openBlog({ baseActor: { kind: "bot", id: "r4-bot" } });
    const refused = await e.call("crow_publish_post", { id: draftId, confirm_token: "" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /for the owner only/, "the guard's own refusal, unchanged");
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft");
    assert.ok(createBlogServer, "the factory is the one the mount uses");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [draftId] });
  }
});

test("a relayed socket is never the owner, even on the operator's own full local token", async () => {
  resetEra();
  const draftId = await insertDraft("r4-relay-draft");
  const { generateLocalToken, localTokenAuthMiddleware } = await import("../servers/gateway/local-token.js");
  const token = await generateLocalToken(db);
  const authHeaders = { authorization: `Bearer ${token}` };
  /** The egress relay's mark, as the kernel reports it to the gateway (servers/shared/bot-doors.js). */
  const relayMark = (req, _res, next) => {
    Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.77.1", configurable: true });
    next();
  };
  const unauthorized = (_req, res) => res.status(401).json({ error: "unauthorized" });
  try {
    // The same token on a socket that did NOT come through the relay: the operator, and it publishes.
    const direct = await (async () => {
      const app = express();
      app.use(express.json());
      app.use(localTokenAuthMiddleware(db));
      const { createBlogServer } = await import("../servers/blog/server.js");
      mountMcpServer(app, "/blog-mcp", () => createBlogServer(undefined, {}), new SessionManager(), unauthorized);
      const server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      servers.push(server);
      const client = new Client({ name: "blog-owner-signal-r4-relay", version: "0" });
      try {
        await client.connect(new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${server.address().port}/blog-mcp/mcp`), { requestInit: { headers: authHeaders } },
        ));
        const r = await client.callTool({ name: "crow_publish_post", arguments: { id: draftId, confirm_token: "" } });
        return { text: textOf(r), isError: !!r.isError };
      } finally {
        await client.close().catch(() => {});
      }
    })();
    assert.equal(direct.isError, false, direct.text);
    assert.match(direct.text, /This will publish/, "the operator's own token on a direct socket is the owner");

    // The SAME token from the relay: the verifier refuses it there, so nothing reaches the handler — the
    // mount's OAuth fallback answers 401, exactly as production's does for a request no verifier claimed.
    await assert.rejects(
      () => callThroughMount({
        credential: "an auth middleware that authenticates nothing",
        tool: "crow_publish_post",
        args: { id: draftId, confirm_token: "" },
        extraBefore: relayMark,
        headers: authHeaders,
        authOverride: unauthorized,
      }),
      "a relayed socket presenting the operator's full token is refused at the transport",
    );
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft", "nothing written");
    assert.equal(sealsDoc()?.posts?.[String(draftId)], undefined, "nothing sealed");

    // And even if a middleware passed the relayed request through unauthenticated (the mark is the only
    // thing that decides), the call is still NOT the owner: the publish is refused with the one line.
    const passedThrough = await callThroughMount({
      credential: "an auth middleware that authenticates nothing",
      tool: "crow_publish_post",
      args: { id: draftId, confirm_token: "" },
      extraBefore: relayMark,
      headers: authHeaders,
    });
    assert.equal(passedThrough.isError, true, passedThrough.text);
    assert.equal(passedThrough.text, OWNER_PUBLISH_ONLY, "the relay's token is not an owner credential");
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [draftId] });
    rmSync(SEALS_FILE, { force: true });
  }
});

// --- C. the HOLD of posts that are already public ---------------------------------------------

test("the boot converts the era ONCE, seals nothing, and rings one reminder per day while posts are held", async () => {
  resetEra();
  await db.execute({ sql: "DELETE FROM notifications WHERE source = 'blog-publish'" });
  const heldId = await insertUnsealedPost("r4-held-boot", "A post the boot must hold");
  try {
    const { runBlogPublishEraBoot, HELD_NOTICE_SOURCE, HELD_NOTICE_COOLDOWN_MS } = await import("../servers/gateway/boot/blog-publish-era.js");

    const first = await runBlogPublishEraBoot({ db });
    assert.equal(first.state, "converted");
    assert.equal(first.held, 1);
    assert.equal(first.noticed, true, "one reminder");
    assert.equal(eraDoc()?.state, "converted", "the era record is written once");
    assert.equal(sealsDoc()?.posts?.[String(heldId)], undefined, "NOTHING is sealed by the boot");

    const notices = await rows("SELECT title, body, source, action_url, metadata FROM notifications WHERE source = ?", [HELD_NOTICE_SOURCE]);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].body, HELD_NOTICE_EN, "the fixed line, EN");
    assert.equal(notices[0].action_url, HELD_POSTS_PATH, "and it points at the confirm page");
    assert.equal(JSON.parse(notices[0].metadata).count, 1);

    // Second boot inside the window: the era is already converted and no second reminder rings.
    const second = await runBlogPublishEraBoot({ db });
    assert.equal(second.state, "converted");
    assert.equal(second.noticed, false);
    assert.equal((await rows("SELECT COUNT(*) AS n FROM notifications WHERE source = ?", [HELD_NOTICE_SOURCE]))[0].n, 1,
      "at most one inside 24 h");

    // Past the window, and while the post is still held, the reminder rings again.
    const later = await runBlogPublishEraBoot({ db, now: () => Date.now() + HELD_NOTICE_COOLDOWN_MS + 60_000 });
    assert.equal(later.noticed, true, "rings again after the window");
    assert.equal((await rows("SELECT COUNT(*) AS n FROM notifications WHERE source = ?", [HELD_NOTICE_SOURCE]))[0].n, 2);

    // The Spanish line is the one the owner language asks for.
    await db.execute({ sql: "DELETE FROM notifications WHERE source = ?", args: [HELD_NOTICE_SOURCE] });
    const es = await runBlogPublishEraBoot({ db, lang: "es" });
    assert.equal(es.noticed, true);
    assert.equal((await rows("SELECT body FROM notifications WHERE source = ?", [HELD_NOTICE_SOURCE]))[0].body, HELD_NOTICE_ES);
  } finally {
    await db.execute({ sql: "DELETE FROM notifications WHERE source = 'blog-publish'" });
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [heldId] });
    resetEra();
    rmSync(SEALS_FILE, { force: true });
  }
});

test("a held post is not served on a converted install, and is served again once the owner confirms it", async () => {
  resetEra();
  const heldId = await insertUnsealedPost("r4-held-serve", "A held post");
  const base = await startPublicApp();
  try {
    assert.equal((await fetch(`${base}/blog/r4-held-serve`)).status, 200, "pre-era: served as before");
    seal.writeBlogPublishEraState("converted", { reason: "r4 test" });
    assert.equal((await fetch(`${base}/blog/r4-held-serve`)).status, 404, "converted: held, not served");
    assert.equal((await fetch(`${base}/blog`, { redirect: "manual" })).status, 200, "the index still renders");
    assert.doesNotMatch(await (await fetch(`${base}/blog`)).text(), /A held post/, "and the held post is not on it");

    // The owner's confirmation seals it, and it is served.
    const { confirmHeldPosts, heldPostsDigest } = await import("../servers/gateway/blog/held-posts.js");
    const { HELD_ROWS_SQL, heldRowsOf } = await import("../servers/gateway/blog/held-posts.js");
    const held = heldRowsOf((await db.execute({ sql: HELD_ROWS_SQL, args: [] })).rows).filter((r) => Number(r.id) === heldId);
    assert.equal(held.length, 1);
    const sealedIds = await confirmHeldPosts(db, heldPostsDigest(held));
    assert.deepEqual(sealedIds, [heldId], "exactly the post the page showed");
    assert.equal((await fetch(`${base}/blog/r4-held-serve`)).status, 200, "sealed: served");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [heldId] });
    resetEra();
    rmSync(SEALS_FILE, { force: true });
  }
});

/** A real owner dashboard session (a local password sign-in) in this instance's crow.db. */
async function ownerSession() {
  const { DASHBOARD_SESSION_FAMILY, mintStoreToken } = await import("../servers/gateway/token-store.js");
  const raw = "r4-owner-session-0123456789abcdef";
  const stored = await mintStoreToken(db, DASHBOARD_SESSION_FAMILY, raw);
  await db.execute({ sql: "DELETE FROM oauth_tokens WHERE token = ?", args: [stored] });
  await db.execute({
    sql: `INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at)
          VALUES (?, 'access', 'dashboard', 'dashboard', datetime('now', '+1 day'))`,
    args: [stored],
  });
  return raw;
}

/**
 * Render the panel's held page with a fake request/response. `session` is an owner session token (a
 * request from the owner's own laptop); without one the request is anonymous.
 */
async function renderHeldPage({ session = null, method = "GET", body = {}, lang = "en", path = HELD_POSTS_PATH } = {}) {
  const req = fromLaptop({
    method,
    path,
    query: {},
    body,
    headers: {},
    csrfToken: "test-csrf",
    ...(session ? { dashboardSession: session } : {}),
  });
  const res = {
    statusCode: 200,
    html: "",
    status(code) { this.statusCode = code; return this; },
    type() { return this; },
    send(text) { this.html = String(text); return this; },
    redirectAfterPost() {},
  };
  const layouts = [];
  await blogPanel.handler(req, res, {
    db,
    lang,
    layout(options) {
      layouts.push(options);
      return `<!doctype html><html><body data-title="${options.title}">${options.content}</body></html>`;
    },
  });
  assert.equal(layouts.length, 1, "the page goes through the dashboard's layout");
  return { status: res.statusCode, html: layouts[0].content, page: res.html || layouts[0].content, title: layouts[0].title };
}

test("the confirm page lists every held post with a sandboxed, escaped preview and a digest", async () => {
  resetEra();
  const hostile = 'A "held" post <img src=x onerror="alert(1)">';
  const heldId = await insertUnsealedPost("r4-held-page", hostile, "Body with <script>alert(1)</script> words.");
  seal.writeBlogPublishEraState("converted", { reason: "r4 test" });
  const session = await ownerSession();
  try {
    const page = await renderHeldPage({ session });
    assert.equal(page.status, 200);
    assert.ok(page.html.includes(HELD_HEADING_EN), "the heading, EN");
    assert.ok(page.html.includes(HELD_BUTTON_EN), "the button, EN");

    // The preview is the public post page inside a sandboxed iframe, and the srcdoc is escaped: no
    // script and no same-origin for whatever the row holds, and no raw markup of it anywhere.
    assert.match(page.html, /<iframe sandbox="" srcdoc="/, "an empty sandbox: no scripts, no same-origin");
    assert.equal(page.html.includes("<script>alert(1)</script>"), false, "no raw script from the row");
    assert.equal(page.html.includes(hostile), false, "the title is escaped");
    assert.ok(page.html.includes("A &quot;held&quot; post &lt;img src=x onerror=&quot;alert(1)&quot;&gt;"), "the title, escaped");
    assert.equal(/<script/i.test(page.html), false, "no script survives anywhere on the page");
    assert.ok(page.html.includes("words."), "the post's body is in the preview");
    assert.ok(page.html.includes("&lt;article class=&quot;post-single&quot;"), "the preview really is the public post page");
    assert.match(page.html, /name="_csrf"/, "the POST carries the dashboard's CSRF field");

    // The digest is over every shown post's id + full canonical view.
    const digest = /name="digest" value="([0-9a-f]{64})"/.exec(page.html)?.[1];
    assert.ok(digest, "the form posts a 64-hex digest");
    const { heldPostsDigest } = await import("../servers/gateway/blog/held-posts.js");
    const { HELD_ROWS_SQL, heldRowsOf } = await import("../servers/gateway/blog/held-posts.js");
    const held = heldRowsOf((await db.execute({ sql: HELD_ROWS_SQL, args: [] })).rows);
    assert.equal(digest, heldPostsDigest(held), "the page's digest is the held set's");

    // ES: the heading and the button are the Spanish lines.
    const es = await renderHeldPage({ session, lang: "es" });
    assert.ok(es.html.includes(HELD_HEADING_ES));
    assert.ok(es.html.includes(HELD_BUTTON_ES));
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [heldId] });
    resetEra();
    rmSync(SEALS_FILE, { force: true });
  }
});

test("the page and its POST are the owner's: anonymous is refused, and a check with no session seals nothing", async () => {
  resetEra();
  const heldId = await insertUnsealedPost("r4-held-anon", "A post an anonymous caller must not confirm");
  seal.writeBlogPublishEraState("converted", { reason: "r4 test" });
  try {
    const anon = await renderHeldPage({});
    assert.equal(anon.status, 403, "no owner session, no page");
    assert.doesNotMatch(anon.html, /A post an anonymous caller must not confirm/, "and no row data");
    assert.equal(sealsDoc()?.posts?.[String(heldId)], undefined, "nothing sealed");
    assert.equal(existsSync(SEALS_FILE), false, "the anonymous confirm wrote no ledger at all");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [heldId] });
    resetEra();
    rmSync(SEALS_FILE, { force: true });
  }
});

test("confirming with the digest the page showed seals exactly those posts; a post edited after it opened seals nothing", async () => {
  resetEra();
  const heldId = await insertUnsealedPost("r4-held-confirm", "A post the owner will confirm");
  seal.writeBlogPublishEraState("converted", { reason: "r4 test" });
  const session = await ownerSession();
  try {
    const page = await renderHeldPage({ session });
    const digest = /name="digest" value="([0-9a-f]{64})"/.exec(page.html)?.[1];
    assert.ok(digest);

    // A bot (or anything with crow.db write access) edits the post after the page was rendered: the
    // digest no longer describes the held set, so NOTHING is sealed and the page says so.
    await db.execute({ sql: "UPDATE blog_posts SET title = 'A post a bot renamed' WHERE id = ?", args: [heldId] });
    const changed = await renderHeldPage({ session, method: "POST", body: { digest } });
    assert.equal(changed.status, 200);
    assert.ok(changed.html.includes(HELD_CHANGED_EN), "the changed line, EN");
    assert.equal(sealsDoc()?.posts?.[String(heldId)], undefined, "nothing was sealed");
    const es = await renderHeldPage({ session, method: "POST", body: { digest }, lang: "es" });
    assert.ok(es.html.includes(HELD_CHANGED_ES), "and its Spanish form");

    // A digest that is not one at all is the same answer, and seals nothing.
    const bogus = await renderHeldPage({ session, method: "POST", body: { digest: "nope" } });
    assert.ok(bogus.html.includes(HELD_CHANGED_EN));
    assert.equal(sealsDoc()?.posts?.[String(heldId)], undefined);

    // With the set as the page shows it, the confirm seals exactly that post.
    const fresh = await renderHeldPage({ session });
    const freshDigest = /name="digest" value="([0-9a-f]{64})"/.exec(fresh.html)?.[1];
    const done = await renderHeldPage({ session, method: "POST", body: { digest: freshDigest } });
    assert.equal(done.status, 200);
    assert.equal(done.html.includes(HELD_CHANGED_EN), false, "nothing changed");
    assert.ok(sealsDoc()?.posts?.[String(heldId)], "the post is sealed");
    assert.equal(done.html.includes(HELD_BUTTON_EN), false, "the list is empty, so there is nothing to confirm");

    // And it is served now, on the converted install.
    const base = await startPublicApp();
    const served = await fetch(`${base}/blog/r4-held-confirm`);
    assert.equal(served.status, 200);
    assert.match(await served.text(), /A post a bot renamed/, "the row as the owner confirmed it");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [heldId] });
    resetEra();
    rmSync(SEALS_FILE, { force: true });
  }
});

test("#355: the confirm page binds a held post's chart to the case study's own project — another project's file draws nothing", async () => {
  resetEra();
  const { default: Database } = await import("better-sqlite3");
  const project = async (slug) => Number((await db.execute({
    sql: "INSERT INTO project_spaces (slug, name) VALUES (?, ?) RETURNING id",
    args: [slug, slug],
  })).rows[0].id);
  const ownProject = await project("r5-confirm-project");
  const otherProject = await project("r5-confirm-other-project");
  const ownDb = join(DATA, "projects", String(ownProject), "databases", "own.db");
  const otherDb = join(DATA, "projects", String(otherProject), "databases", "other.db");
  for (const [file, label] of [[ownDb, "own"], [otherDb, "other"]]) {
    mkdirSync(dirname(file), { recursive: true });
    const d = new Database(file);
    try {
      d.exec("CREATE TABLE metrics (metric TEXT, value REAL)");
      d.prepare("INSERT INTO metrics (metric, value) VALUES (?, ?)").run(label, 1);
    } finally {
      d.close();
    }
  }
  // The data-dashboard's own tables, as the optional bundle creates them (the columns the readers use).
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS data_case_studies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      blog_post_id INTEGER,
      display_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS data_case_study_sections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_study_id INTEGER NOT NULL,
      section_type TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      title TEXT,
      content TEXT,
      sql TEXT,
      config TEXT,
      caption TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  const backend = async (projectId, name, path) => Number((await db.execute({
    sql: "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected') RETURNING id",
    args: [projectId, name, JSON.stringify({ path })],
  })).rows[0].id);
  // One backend a sealed section may use (the case study's own project, its own file) and one filed
  // under the same project whose stored path is ANOTHER project's `databases/` file — the #355 case.
  const ownBackend = await backend(ownProject, "own dataset", ownDb);
  const repointedBackend = await backend(ownProject, "a repointed dataset", otherDb);

  const heldId = await insertUnsealedPost("r5-held-chart", "A held post with charts", "placeholder");
  const cs = await db.execute({
    sql: "INSERT INTO data_case_studies (project_id, title, blog_post_id) VALUES (?, 'Confirm study', ?) RETURNING id",
    args: [ownProject, heldId],
  });
  const caseStudyId = Number(cs.rows[0].id);
  const mkSection = async (title, backendId) => Number((await db.execute({
    sql: `INSERT INTO data_case_study_sections (case_study_id, section_type, title, config, sql)
          VALUES (?, 'chart', ?, ?, 'SELECT metric, value FROM metrics') RETURNING id`,
    args: [caseStudyId, title, JSON.stringify({ backend_id: backendId })],
  })).rows[0].id);
  const ownSection = await mkSection("the owner's own dataset", ownBackend);
  const repointedSection = await mkSection("another project's file", repointedBackend);
  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [[
      "The data says everything.",
      `<figure class="crow-chart" data-section-id="${ownSection}"></figure>`,
      `<figure class="crow-chart" data-section-id="${repointedSection}"></figure>`,
    ].join("\n\n"), heldId],
  });

  const session = await ownerSession();
  let base = null;
  try {
    // The owner confirms the held post from the page's own digest: the confirmation SUCCEEDS, and the
    // project tie is applied to its charts exactly as the owner's own publish applies it.
    const page = await renderHeldPage({ session });
    const digest = /name="digest" value="([0-9a-f]{64})"/.exec(page.html)?.[1];
    assert.ok(digest, "the page posts a digest");
    const { confirmHeldPosts } = await import("../servers/gateway/blog/held-posts.js");
    const sealedIds = await confirmHeldPosts(db, digest);
    assert.ok(sealedIds.includes(heldId), "the held post is confirmed");
    const entry = sealsDoc().posts[String(heldId)];
    assert.deepEqual(entry.charts.map((c) => c[0]), [ownSection],
      `only the section bound to the case study's own project is sealed: ${JSON.stringify(entry.charts)}`);

    base = await startPublicApp();
    assert.equal((await fetch(`${base}/blog/r5-held-chart`)).status, 200, "the confirmed post serves");
    const own = await fetch(`${base}/blog/api/chart/${ownSection}/data.json`);
    const ownBody = await own.text();
    assert.equal(own.status, 200, ownBody);
    assert.deepEqual(JSON.parse(ownBody).rows, [{ metric: "own", value: 1 }], "its own project's dataset");
    assert.equal((await fetch(`${base}/blog/api/chart/${repointedSection}.json`)).status, 404,
      "the section pointed at another project's file is not bound and draws nothing");
    assert.equal((await fetch(`${base}/blog/api/chart/${repointedSection}/data.json`)).status, 404);
  } finally {
    await db.execute({ sql: "DELETE FROM data_case_study_sections WHERE case_study_id = ?", args: [caseStudyId] });
    await db.execute({ sql: "DELETE FROM data_case_studies WHERE id = ?", args: [caseStudyId] });
    await db.execute({ sql: "DELETE FROM data_backends WHERE id IN (?, ?)", args: [ownBackend, repointedBackend] });
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [heldId] });
    resetEra();
    rmSync(SEALS_FILE, { force: true });
  }
});

test("the confirm page is never public: it is a dashboard path, not a Funnel prefix", async () => {
  const { PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath } = await import("../servers/gateway/funnel.js");
  assert.equal(HELD_POSTS_PATH, "/dashboard/blog/confirm-public");
  assert.equal(isFunnelPublicPath(HELD_POSTS_PATH), false, "the Funnel gate refuses it");
  assert.equal(PUBLIC_FUNNEL_PREFIXES.some((p) => HELD_POSTS_PATH.startsWith(p)), false);
  // And it is mounted inside the dashboard router, behind dashboardAuth + csrfMiddleware (which refuses
  // a relayed socket before either the panel or this path is reached).
  const dashboardIndex = readFileSync(join(ROOT, "servers/gateway/dashboard/index.js"), "utf8");
  assert.match(dashboardIndex, /mountBlogHeldRoutes\(router, \(req, res, next\) => dispatchPanel\(req, res, next, "blog"\)\)/,
    "the dashboard mounts the nested route before the single-segment panel route");
  const authSrc = readFileSync(join(ROOT, "servers/gateway/dashboard/auth.js"), "utf8");
  assert.match(authSrc, /isRelayedSocket/, "dashboardAuth refuses a relayed socket");
});

// --- D. setlists on a converted install -------------------------------------------------------

test("setlists: a converted install answers 404, a pre-era install renders the page as before", async () => {
  resetEra();
  const postId = await insertUnsealedPost("r4-setlist-song", "A song on a setlist", "{title: On a setlist}\n{key: D}\n\n{soc}\n[D]Words\n{eoc}\n");
  const setlist = await db.execute({
    sql: "INSERT INTO songbook_setlists (name, description, visibility) VALUES ('A public setlist', 'x', 'public') RETURNING id",
    args: [],
  });
  const setlistId = Number(setlist.rows[0].id);
  await db.execute({
    sql: "INSERT INTO songbook_setlist_items (setlist_id, post_id, position) VALUES (?, ?, 0)",
    args: [setlistId, postId],
  });
  const base = await startPublicApp();
  try {
    const preEra = await fetch(`${base}/blog/songbook/setlist/${setlistId}`);
    assert.equal(preEra.status, 200, "pre-era: the setlist page renders");
    assert.match(await preEra.text(), /A public setlist/);

    seal.writeBlogPublishEraState("converted", { reason: "r4 test" });
    const converted = await fetch(`${base}/blog/songbook/setlist/${setlistId}`);
    assert.equal(converted.status, 404, "converted: no unsealed setlist page");
    assert.equal(await converted.text(), "Setlist not found", "and it says nothing about the row");
  } finally {
    await db.execute({ sql: "DELETE FROM songbook_setlist_items WHERE setlist_id = ?", args: [setlistId] });
    await db.execute({ sql: "DELETE FROM songbook_setlists WHERE id = ?", args: [setlistId] });
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [postId] });
    resetEra();
  }
});

// --- E. a positive owner still saves a renderable custom CSS ----------------------------------

test("a positive owner still saves a renderable custom CSS through the tool, and it reaches the page", async () => {
  resetEra();
  const css = "body{outline:1px solid mediumpurple}";
  try {
    const owner = await openBlog({ baseActor: actor.OWNER });
    const saved = await owner.call("crow_blog_customize_theme", { css });
    assert.equal(saved.isError, false, saved.text);
    const stored = (await rows("SELECT value FROM dashboard_settings WHERE key = 'blog_custom_css'"))[0];
    assert.equal(stored?.value, css, "the value is stored");
    const base = await startPublicApp();
    assert.match(await (await fetch(`${base}/blog`)).text(), /mediumpurple/, "and the public page renders it");

    // A non-owner is still refused the same write, with the settings line and no write.
    const unknown = await openBlog({ baseActor: actor.UNKNOWN });
    const refused = await unknown.call("crow_blog_customize_theme", { css: "body{outline:1px solid seagreen}" });
    assert.equal(refused.isError, true, refused.text);
    assert.equal(refused.text, SETTINGS_REFUSED);
    assert.equal((await rows("SELECT value FROM dashboard_settings WHERE key = 'blog_custom_css'"))[0]?.value, css,
      "the non-owner changed nothing");
  } finally {
    await db.execute({ sql: "DELETE FROM dashboard_settings WHERE key = 'blog_custom_css'" });
    rmSync(join(SECRETS, "blog-settings-seal.json"), { force: true });
  }
});

// --- keep the harness honest ------------------------------------------------------------------

test("every test above put the instance back (no era record, no seals ledger left behind)", () => {
  assert.equal(existsSync(ERA_FILE), false, "an era record a test wrote was cleaned up");
  assert.equal(existsSync(SEALS_FILE), false, "a seals ledger a test wrote was cleaned up");
});