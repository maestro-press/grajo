/**
 * The OAuth refresh grant (`CrowOAuthProvider.exchangeRefreshToken`) — lane A regression.
 *
 * THE BUG (reproduced 2026-12-04 on a scratch copy of a real database): the refresh INSERT
 * bound `resource || row.resource` straight into `oauth_tokens.resource`, but the SDK's token
 * handler passes `resource` as a `URL` INSTANCE (`resource ? new URL(resource) : undefined` in
 * handlers/token.js). The gateway's database layer is better-sqlite3, which binds only
 * numbers, strings, bigints, buffers and null — so EVERY client's refresh threw
 * `TypeError: SQLite3 can only bind numbers, strings, bigints, buffers, and null` at the
 * INSERT, and the SDK reported it as HTTP 500 `server_error`. Clients retried that ~9 times
 * per server per start and exhausted the shared auth rate limiter for every local client.
 *
 * THE SECOND HALF: every refusal in that function (`Invalid refresh token`, `Refresh token
 * expired`, `Session expired — please re-authenticate`) was a plain `Error`, which the SDK
 * also turns into a retryable 500. A refresh token that is unknown, expired or past the
 * 30-day session is a 400 `invalid_grant`.
 *
 * WHAT THIS PINS:
 *   - a refresh with `resource` as a `URL` object succeeds and stores the URL's TEXT (never
 *     an object) in the new access row;
 *   - the same with `resource` as a plain string;
 *   - a refresh with no `resource` keeps the refresh row's own resource;
 *   - the new access token verifies and carries that resource;
 *   - all four refusals are `InvalidGrantError` (`errorCode === "invalid_grant"`), with the
 *     expired ones still deleting the refresh row;
 *   - the SDK's REAL token route (the same `mcpAuthRouter` mount the gateway uses): HTTP 200
 *     for a valid refresh, HTTP 400 `invalid_grant` for an unknown one — i.e. the shape a
 *     client actually sees, not just the provider method.
 *
 * Everything runs against a scratch database in a scratch CROW_HOME (the suite provides one;
 * each case here also gets its own), never a real instance.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import Database from "better-sqlite3";

import { createOAuthProvider } from "../servers/gateway/auth.js";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { forgetTokenMacKey } from "../servers/shared/token-mac.js";
import { forgetTokenStoreEvidence } from "../servers/gateway/token-store.js";

const CLIENT = "6f1a2b3c-4d5e-4f60-8172-93a4b5c6d7e8";
const OTHER_CLIENT = "0a1b2c3d-4e5f-4061-8273-94a5b6c7d8e9";
const REDIRECT = "http://localhost:1234/cb";

const SAVED = {};
for (const k of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"]) SAVED[k] = process.env[k];
after(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

const SCHEMA = `
  CREATE TABLE oauth_clients (
    client_id TEXT PRIMARY KEY, metadata TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')));
  CREATE TABLE oauth_tokens (
    token TEXT PRIMARY KEY,
    token_type TEXT NOT NULL CHECK(token_type IN ('access', 'refresh')),
    client_id TEXT NOT NULL,
    scopes TEXT DEFAULT '',
    resource TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')));
  CREATE INDEX idx_tokens_client ON oauth_tokens(client_id);
  CREATE INDEX idx_tokens_type ON oauth_tokens(token_type);
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, actor TEXT,
    ip_address TEXT, details TEXT, created_at TEXT DEFAULT (datetime('now')));
  CREATE TABLE dashboard_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')));
`;

const scratchRoots = [];
after(() => {
  for (const root of scratchRoots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

/**
 * A fresh scratch instance: its own CROW_HOME (so the token-mac key/state files land there),
 * its own database, and a provider over it. The token-mac caches are per key path, but the
 * process-wide test seams are dropped anyway so a sibling case can never inherit them.
 */
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "crow-oauth-refresh-"));
  scratchRoots.push(root);
  const home = join(root, "home");
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = dataDir;
  process.env.CROW_DB_PATH = join(dataDir, "crow.db");
  forgetTokenMacKey();
  forgetTokenStoreEvidence();

  const raw = new Database(process.env.CROW_DB_PATH);
  try { raw.exec(SCHEMA); } finally { raw.close(); }

  const provider = createOAuthProvider(process.env.CROW_DB_PATH);
  return {
    provider,
    close: () => { try { provider.db.close(); } catch { /* closed */ } },
  };
}

/** Issue a real access+refresh grant through the provider's authorization-code exchange. */
async function issue(provider, params = {}, clientId = CLIENT) {
  const client = { client_id: clientId, redirect_uris: [REDIRECT] };
  const code = `code-${Math.random().toString(16).slice(2)}`;
  provider.codes.set(code, {
    client,
    params: { redirectUri: REDIRECT, scopes: ["mcp:tools"], ...params },
    expiresAt: Date.now() + 60_000,
  });
  return provider.exchangeAuthorizationCode(client, code, undefined);
}

const rowsOf = async (db, type) => (await db.execute({
  sql: `SELECT rowid, token, client_id, scopes, resource, expires_at, created_at
          FROM oauth_tokens WHERE token_type = ? ORDER BY rowid`,
  args: [type],
})).rows;

/** The newest access row — the one a refresh just wrote. */
async function newestAccess(db) {
  const rows = await rowsOf(db, "access");
  return rows[rows.length - 1];
}

const refreshRow = async (db) => (await rowsOf(db, "refresh"))[0];

/** Assert a refusal really is OAuth `invalid_grant` (the thing clients read, not a 500). */
function isInvalidGrant(message) {
  return (err) => {
    assert.ok(err instanceof InvalidGrantError,
      `expected an InvalidGrantError, got ${err?.name}: ${err?.message}`);
    assert.equal(err.errorCode, "invalid_grant");
    assert.equal(err.message, message);
    return true;
  };
}

// ─── the resource binding (the 500) ───────────────────────────────────────

test("a refresh whose `resource` is a URL instance stores the URL's text, never the object", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });

    // Exactly what the SDK's token handler passes: `new URL(resource)`.
    const refreshed = await provider.exchangeRefreshToken(
      { client_id: CLIENT }, issued.refresh_token, undefined, new URL("https://refreshed.example/mcp"),
    );
    assert.ok(refreshed.access_token, "the refresh returned an access token");
    assert.equal(refreshed.refresh_token, issued.refresh_token, "the refresh token is still reused");

    const row = await newestAccess(provider.db);
    assert.equal(typeof row.resource, "string", "the column holds text, not a URL object");
    assert.equal(row.resource, "https://refreshed.example/mcp", "and it is the URL's own string");
  } finally {
    s.close();
  }
});

test("a refresh whose `resource` is a plain string succeeds and is stored as given", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    const refreshed = await provider.exchangeRefreshToken(
      { client_id: CLIENT }, issued.refresh_token, undefined, "https://as-string.example/mcp",
    );
    assert.ok(refreshed.access_token);
    assert.equal((await newestAccess(provider.db)).resource, "https://as-string.example/mcp");
  } finally {
    s.close();
  }
});

test("a refresh with no `resource` keeps the refresh row's original resource", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    assert.equal((await refreshRow(provider.db)).resource, "https://original.example/mcp");

    const refreshed = await provider.exchangeRefreshToken({ client_id: CLIENT }, issued.refresh_token);
    assert.ok(refreshed.access_token);
    assert.equal((await newestAccess(provider.db)).resource, "https://original.example/mcp",
      "the row's resource carried over");
  } finally {
    s.close();
  }
});

test("the refreshed access token verifies and carries the resource", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    const refreshed = await provider.exchangeRefreshToken(
      { client_id: CLIENT }, issued.refresh_token, undefined, new URL("https://refreshed.example/mcp?x=1"),
    );
    const info = await provider.verifyAccessToken(refreshed.access_token);
    assert.equal(info.clientId, CLIENT);
    assert.deepEqual(info.scopes, ["mcp:tools"]);
    assert.equal(info.resource, "https://refreshed.example/mcp?x=1");
  } finally {
    s.close();
  }
});

// ─── the refusals (the retryable 500s) ────────────────────────────────────

test("an unknown refresh token is InvalidGrantError(invalid_grant), not a plain Error", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    await issue(provider, { resource: new URL("https://original.example/mcp") });
    await assert.rejects(
      () => provider.exchangeRefreshToken(
        { client_id: CLIENT }, "no-such-refresh-token", undefined, new URL("https://original.example/mcp"),
      ),
      isInvalidGrant("Invalid refresh token"),
    );
  } finally {
    s.close();
  }
});

test("an expired refresh token is InvalidGrantError and its row is deleted", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    await provider.db.execute({
      sql: "UPDATE oauth_tokens SET expires_at = datetime('now', '-1 hour') WHERE token_type = 'refresh'",
      args: [],
    });

    await assert.rejects(
      () => provider.exchangeRefreshToken({ client_id: CLIENT }, issued.refresh_token),
      isInvalidGrant("Refresh token expired"),
    );
    assert.deepEqual(await rowsOf(provider.db, "refresh"), [], "the dead refresh row was deleted");
  } finally {
    s.close();
  }
});

test("a refresh token older than 30 days is InvalidGrantError and its row is deleted", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    // Still unexpired (+30 days), but the grant was issued 40 days ago: the absolute
    // session limit, not the row's expiry, is what refuses this one.
    await provider.db.execute({
      sql: "UPDATE oauth_tokens SET created_at = datetime('now', '-40 days') WHERE token_type = 'refresh'",
      args: [],
    });

    await assert.rejects(
      () => provider.exchangeRefreshToken({ client_id: CLIENT }, issued.refresh_token),
      isInvalidGrant("Session expired — please re-authenticate"),
    );
    assert.deepEqual(await rowsOf(provider.db, "refresh"), [], "the session's refresh row was deleted");
  } finally {
    s.close();
  }
});

test("a refresh token presented with another client's id is InvalidGrantError and is not revoked", async () => {
  const s = scratch();
  try {
    const { provider } = s;
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    await assert.rejects(
      () => provider.exchangeRefreshToken({ client_id: OTHER_CLIENT }, issued.refresh_token),
      isInvalidGrant("Invalid refresh token"),
    );
    assert.equal((await rowsOf(provider.db, "refresh")).length, 1,
      "a mismatch is refused without destroying the rightful client's row");
    // …and the rightful client's own refresh still works afterwards.
    const refreshed = await provider.exchangeRefreshToken({ client_id: CLIENT }, issued.refresh_token);
    assert.ok(refreshed.access_token);
  } finally {
    s.close();
  }
});

// ─── the real route the clients call ──────────────────────────────────────

/** The gateway's own mount (`servers/gateway/index.js`: `mcpAuthRouter({ provider, issuerUrl })`). */
async function tokenRoute(provider) {
  const app = express();
  app.use(mcpAuthRouter({
    provider,
    issuerUrl: new URL("http://localhost:3001"),
    scopesSupported: ["mcp:tools"],
  }));
  const server = await new Promise((done, fail) => {
    const srv = app.listen(0, "127.0.0.1", () => done(srv));
    srv.on("error", fail);
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

test("the SDK token route answers 200 for a valid refresh and 400 invalid_grant for an unknown one", async () => {
  const s = scratch();
  let route;
  try {
    const { provider } = s;
    await provider.clientsStore.registerClient({
      client_id: CLIENT,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    });
    const issued = await issue(provider, { resource: new URL("https://original.example/mcp") });
    route = await tokenRoute(provider);

    const post = async (fields) => {
      const res = await fetch(`${route.base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields),
      });
      return { status: res.status, body: await res.json() };
    };

    // A valid refresh, with `resource` sent the way a client sends it: the handler turns it
    // into a URL object before calling the provider — the exact shape that used to 500.
    const ok = await post({
      grant_type: "refresh_token",
      client_id: CLIENT,
      refresh_token: issued.refresh_token,
      resource: "https://refreshed.example/mcp",
    });
    assert.equal(ok.status, 200, `expected 200, got ${ok.status}: ${JSON.stringify(ok.body)}`);
    assert.ok(ok.body.access_token, "the response carries a new access token");
    assert.equal(ok.body.refresh_token, issued.refresh_token, "rotation is unchanged: the token is reused");
    assert.equal((await newestAccess(provider.db)).resource, "https://refreshed.example/mcp",
      "and the route's refresh stored the resource as text");

    // An unknown refresh token: 400 invalid_grant, the answer clients must not retry.
    const bad = await post({
      grant_type: "refresh_token",
      client_id: CLIENT,
      refresh_token: "no-such-refresh-token",
      resource: "https://refreshed.example/mcp",
    });
    assert.equal(bad.status, 400, `expected 400, got ${bad.status}: ${JSON.stringify(bad.body)}`);
    assert.equal(bad.body.error, "invalid_grant");
    assert.equal(bad.body.error_description, "Invalid refresh token");
  } finally {
    if (route) await route.close();
    s.close();
  }
});