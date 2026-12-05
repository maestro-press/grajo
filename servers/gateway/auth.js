/**
 * Crow Gateway — OAuth 2.1 Provider
 *
 * Implements OAuth 2.1 with Dynamic Client Registration for Claude Connectors.
 * Stores clients and tokens in the database for persistence across restarts.
 * Based on the MCP SDK's DemoInMemoryOAuthProvider pattern but production-ready.
 */

import { randomUUID, createHash } from "node:crypto";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { createDbClient, auditLog } from "../db.js";
import { createPendingAuthorization } from "./oauth-consent.js";
import {
  deleteTokenRow, findTokenRow, mintStoreToken, OAUTH_ACCESS_FAMILY, OAUTH_REFRESH_FAMILY,
} from "./token-store.js";

/**
 * client_id of the dashboard's own session rows. Dashboard sessions are stored
 * in oauth_tokens as token_type 'access' (servers/gateway/dashboard/auth.js),
 * so the two credential kinds share a table and must be told apart by this id
 * on BOTH sides (S4, 2026-10-02):
 *  - verifyAccessToken (MCP bearer, /introspect) refuses rows with this id,
 *    so a dashboard session cookie value is not an MCP bearer token;
 *  - verifySession only accepts rows with this id, and registerClient refuses
 *    to store an OAuth client under it, so no OAuth-issued token can ever
 *    carry it and pass as a dashboard session.
 */
export const DASHBOARD_CLIENT_ID = "dashboard";

/**
 * Epoch ms for an oauth_tokens timestamp. SQLite's datetime('now') shape is UTC
 * "YYYY-MM-DD HH:MM:SS" with no zone, and `new Date()` reads that shape as
 * LOCAL time, which on a US-Central host put every MCP token's expiry 5-6 h
 * late. ISO strings (with a zone) pass through unchanged.
 */
export function dbTimeMs(v) {
  const s = String(v ?? "");
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? s.replace(" ", "T") + "Z" : s);
}

export class CrowOAuthClientsStore {
  constructor(db) {
    this.db = db;
  }

  async getClient(clientId) {
    const { rows } = await this.db.execute({
      sql: "SELECT * FROM oauth_clients WHERE client_id = ?",
      args: [clientId],
    });
    if (rows.length === 0) return undefined;
    try {
      return JSON.parse(rows[0].metadata);
    } catch {
      console.error("[auth] Corrupt client metadata JSON for registered client; treating as unregistered");
      return undefined;
    }
  }

  async registerClient(clientMetadata) {
    if (clientMetadata && clientMetadata.client_id === DASHBOARD_CLIENT_ID) {
      throw new Error("client_id is reserved");
    }
    await this.db.execute({
      sql: "INSERT OR REPLACE INTO oauth_clients (client_id, metadata, created_at) VALUES (?, ?, datetime('now'))",
      args: [clientMetadata.client_id, JSON.stringify(clientMetadata)],
    });
    return clientMetadata;
  }
}

export class CrowOAuthProvider {
  constructor(db) {
    this.db = db;
    this.clientsStore = new CrowOAuthClientsStore(db);
    this.codes = new Map(); // Ephemeral — auth codes are short-lived
  }

  async authorize(client, params, res) {
    // Redirect URI first, unchanged: an unregistered one is refused before
    // anything is recorded anywhere.
    if (!client.redirect_uris || !client.redirect_uris.includes(params.redirectUri)) {
      res.status(400).json({ error: "invalid_request", error_description: "Unregistered redirect_uri" });
      return;
    }

    // The security audit's finding: this used to mint the code right here, for
    // any registered client, with no dashboard login and no consent — client
    // registration is open, so that handed a full operator MCP token to whoever
    // could reach the gateway. Now the request is only PENDING: the browser goes
    // to the consent page (oauth-consent.js) and a code exists only after the
    // owner clicks Allow (issueAuthorizationCode below).
    const id = createPendingAuthorization(client, params);
    res.redirect("/dashboard/oauth/consent?req=" + id);
  }

  /**
   * Mint the authorization code for a request the owner allowed. Called only by
   * the consent POST (oauth-consent.js), never by any HTTP route of its own.
   * Returns the full redirect URL the browser should be sent to.
   */
  issueAuthorizationCode(client, params) {
    const code = randomUUID();
    const searchParams = new URLSearchParams({ code });

    if (params.state !== undefined) {
      searchParams.set("state", params.state);
    }

    this.codes.set(code, { client, params, expiresAt: Date.now() + 600000 }); // 10 min

    const targetUrl = new URL(params.redirectUri);
    targetUrl.search = searchParams.toString();
    return targetUrl.toString();
  }

  async challengeForAuthorizationCode(client, authorizationCode) {
    const codeData = this.codes.get(authorizationCode);
    if (!codeData) throw new Error("Invalid authorization code");
    return codeData.params.codeChallenge;
  }

  async exchangeAuthorizationCode(client, authorizationCode, codeVerifier) {
    const codeData = this.codes.get(authorizationCode);
    if (!codeData) throw new Error("Invalid authorization code");
    if (codeData.expiresAt < Date.now()) {
      this.codes.delete(authorizationCode);
      throw new Error("Authorization code expired");
    }
    if (codeData.client.client_id !== client.client_id) {
      throw new Error("Authorization code was not issued to this client");
    }

    // PKCE validation — only if the SDK hasn't already validated (codeVerifier is
    // undefined when the SDK performs local PKCE validation before calling us)
    if (codeVerifier && codeData.params.codeChallenge) {
      if (codeData.params.codeChallengeMethod === "S256") {
        const hash = createHash("sha256").update(codeVerifier).digest("base64url");
        if (hash !== codeData.params.codeChallenge) {
          throw new Error("Invalid code verifier");
        }
      } else if (codeVerifier !== codeData.params.codeChallenge) {
        throw new Error("Invalid code verifier");
      }
    }

    this.codes.delete(authorizationCode);

    const accessToken = randomUUID();
    const refreshToken = randomUUID();
    const expiresIn = 86400; // 24 hours

    // Store the keyed verifiers in DB. `mintStoreToken` is `macToken` for the family,
    // after the one-time key ensure; `oauth:access` and `oauth:refresh` are separate
    // domains, so neither stored value can stand in for the other (design §2.3).
    await this.db.execute({
      sql: `INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at, resource)
            VALUES (?, 'access', ?, ?, datetime('now', '+' || ? || ' seconds'), ?)`,
      args: [
        await mintStoreToken(this.db, OAUTH_ACCESS_FAMILY, accessToken),
        client.client_id,
        (codeData.params.scopes || []).join(" "),
        expiresIn,
        codeData.params.resource?.toString() || null,
      ],
    });

    await this.db.execute({
      sql: `INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at, resource)
            VALUES (?, 'refresh', ?, ?, datetime('now', '+30 days'), ?)`,
      args: [
        await mintStoreToken(this.db, OAUTH_REFRESH_FAMILY, refreshToken),
        client.client_id,
        (codeData.params.scopes || []).join(" "),
        codeData.params.resource?.toString() || null,
      ],
    });

    await auditLog(this.db, 'oauth_token_issued', { actor: client.client_id });

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope: (codeData.params.scopes || []).join(" "),
    };
  }

  async exchangeRefreshToken(client, refreshToken, scopes, resource) {
    // The refresh family is its own MAC domain, and the client id still has to match.
    // A legacy row is found (and then refused + alarmed) only inside the refresh family.
    const row = await findTokenRow(this.db, OAUTH_REFRESH_FAMILY, refreshToken, {
      extraWhere: " AND client_id = ?",
      extraArgs: [client.client_id],
    });

    // Every refusal below is an OAuth `invalid_grant` (400), never a plain Error: the SDK's
    // token handler turns an unknown error into a 500 `server_error`, which clients retry, and
    // a retry storm against a dead refresh token exhausted the shared auth rate limiter.
    if (!row) throw new InvalidGrantError("Invalid refresh token");
    if (!(dbTimeMs(row.expires_at) > Date.now())) {
      await deleteTokenRow(this.db, OAUTH_REFRESH_FAMILY, refreshToken);
      throw new InvalidGrantError("Refresh token expired");
    }

    // Absolute session expiration — reject if token was created more than 30 days ago
    if (row.created_at) {
      const createdAt = new Date(dbTimeMs(row.created_at));
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      if (Date.now() - createdAt.getTime() > thirtyDaysMs) {
        await deleteTokenRow(this.db, OAUTH_REFRESH_FAMILY, refreshToken);
        throw new InvalidGrantError("Session expired — please re-authenticate");
      }
    }

    // Issue new access token
    const newAccessToken = randomUUID();
    const expiresIn = 86400;

    // `resource` arrives as a URL INSTANCE from the SDK's token handler (`new URL(resource)` in
    // handlers/token.js), and better-sqlite3 only binds numbers, strings, bigints, buffers and
    // null — binding the object threw a TypeError that came out as a 500 on every client's
    // refresh. Convert it to text exactly as exchangeAuthorizationCode does; a string passes
    // through unchanged. This column is never given an object.
    const resourceText = resource ? resource.toString() : null;

    await this.db.execute({
      sql: `INSERT INTO oauth_tokens (token, token_type, client_id, scopes, expires_at, resource)
            VALUES (?, 'access', ?, ?, datetime('now', '+' || ? || ' seconds'), ?)`,
      args: [
        await mintStoreToken(this.db, OAUTH_ACCESS_FAMILY, newAccessToken),
        client.client_id,
        row.scopes,
        expiresIn,
        resourceText || row.resource || null,
      ],
    });

    await auditLog(this.db, 'oauth_token_refreshed', { actor: client.client_id });

    return {
      access_token: newAccessToken,
      token_type: "bearer",
      expires_in: expiresIn,
      refresh_token: refreshToken, // Reuse same refresh token
      scope: row.scopes,
    };
  }

  async verifyAccessToken(token) {
    // `oauth:access` excludes the dashboard-session client on BOTH sides (S4): a session
    // cookie's keyed value was minted under `dashboard:session` and cannot verify here.
    const row = await findTokenRow(this.db, OAUTH_ACCESS_FAMILY, token);

    if (!row) throw new InvalidTokenError("Invalid token");
    if (!(dbTimeMs(row.expires_at) > Date.now())) {
      await deleteTokenRow(this.db, OAUTH_ACCESS_FAMILY, token);
      throw new InvalidTokenError("Token expired");
    }

    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes ? row.scopes.split(" ") : [],
      expiresAt: Math.floor(dbTimeMs(row.expires_at) / 1000),
      resource: row.resource,
    };
  }
}

/**
 * Initialize OAuth tables in the database.
 */
export async function initOAuthTables(dbPath) {
  const db = createDbClient(dbPath);

  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      metadata TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token TEXT PRIMARY KEY,
      token_type TEXT NOT NULL CHECK(token_type IN ('access', 'refresh')),
      client_id TEXT NOT NULL,
      scopes TEXT DEFAULT '',
      resource TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_tokens_client ON oauth_tokens(client_id);
    CREATE INDEX IF NOT EXISTS idx_tokens_type ON oauth_tokens(token_type);
  `);

  // Clean up expired tokens on startup
  await db.execute("DELETE FROM oauth_tokens WHERE julianday(expires_at) < julianday('now')");

  db.close();
}

/**
 * Create an OAuth provider backed by the given database.
 */
export function createOAuthProvider(dbPath) {
  const db = createDbClient(dbPath);
  return new CrowOAuthProvider(db);
}
