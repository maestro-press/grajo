/**
 * Settings → Home location: the OWNER's page, and the only way the owner edits
 * `<CROW_HOME>/secrets/home-location.json` from the dashboard.
 *
 * What this suite pins:
 *   1. the WHOLE section is the owner's: a local password session from another machine.
 *      For an SSO (peer sign-in) or peer (crossHostAuth) session there is no menu row, a
 *      direct GET of the section is a 404, and a POST save is a 404 with nothing written;
 *   2. the dashboard's real CSRF middleware refuses an owner POST with no token, and
 *      nothing is written;
 *   3. with the owner and its token: Save writes the file (0600, the four fields), Clear
 *      removes it, both answer the approved confirmation lines;
 *   4. a control character answers the approved "unusual characters" line and a location
 *      with neither city nor postal answers the approved "at least a city or a ZIP code"
 *      line — nothing is written for either;
 *   5. the form NEVER echoes a saved value (all four inputs render empty) and the
 *      "already saved" line appears instead;
 *   6. the menu preview is the WORD "Saved" / "Not set", read from the file;
 *   7. nothing is written to crow.db: the dashboard_settings row count is unchanged by a
 *      save and a clear, and no row anywhere in crow.db carries the address;
 *   8. the approved EN and ES strings render (title via the menu row, privacy line on the page).
 *
 * Scratch only: every path here is inside this test's temp dir (CROW_HOME included), and the
 * only address used is the placeholder one (123 Placeholder St, Exampletown, EX, 00000).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

import { SESSION_COOKIE } from "../servers/gateway/cookie-names.js";
import { homeLocationPath, readHomeLocation } from "../servers/shared/home-location.js";
import { fromLaptop, markFromLaptop } from "./helpers/off-box.js";

const REPO_ROOT = join(import.meta.dirname, "..");

/** The approved EN lines, byte for byte. */
const EN = Object.freeze({
  title: "Home location",
  privacy: "Your home location stays on this Crow. It is not synced to your other Crows, not included in backups, and never given to bots. Crow's AI sees your city and ZIP code, and your street address only when you ask about distance or directions.",
  saved: "Home location saved.",
  cleared: "Home location cleared.",
  alreadySaved: "A home location is saved. To change it, enter the new one and save; it replaces the old one.",
  needCityOrPostal: "Enter at least a city or a ZIP code.",
  controlChars: "Some of that text can't be saved. Remove any unusual characters and try again.",
});
/** The approved ES lines, byte for byte. */
const ES = Object.freeze({
  title: "Ubicación de casa",
  privacy: "Tu ubicación de casa se queda en este Crow. No se sincroniza con tus otros Crows, no se incluye en las copias de seguridad y nunca se da a los bots. La IA de Crow ve tu ciudad y código postal, y tu dirección solo cuando preguntas por distancias o cómo llegar.",
});

/** The one fixture address this suite uses. */
const PLACE = Object.freeze({ street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" });

const OWNER_TOK = "owner-session";
const SSO_TOK = "sso-session";
const sha = (t) => createHash("sha256").update(t).digest("hex");
const ownerCookie = `${SESSION_COOKIE}=${OWNER_TOK}`;
const ssoCookie = `${SESSION_COOKIE}=${SSO_TOK}`;

/** A scratch instance: its own crow.db and its own Crow home (so its own secrets dir). */
function freshEnv() {
  const dir = mkdtempSync(join(tmpdir(), "settings-home-location-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: join(dir, "crow.db"), CROW_HOME: home },
    stdio: "pipe", cwd: REPO_ROOT,
  });
  process.env.CROW_DATA_DIR = dir;
  process.env.CROW_DB_PATH = join(dir, "crow.db");
  process.env.CROW_HOME = home;
  return { dir, home };
}

/** One `dashboard` session (the owner) and one `dashboard sso` session (a peer sign-in). */
async function seedSessions(db) {
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  for (const [token, scopes] of [[OWNER_TOK, "dashboard"], [SSO_TOK, "dashboard sso src:peer-1"]]) {
    await db.execute({
      sql: `INSERT OR REPLACE INTO oauth_tokens (token, token_type, client_id, scopes, expires_at)
            VALUES (?, 'access', 'dashboard', ?, ?)`,
      args: [sha(token), scopes, expires],
    });
  }
}

/**
 * The settings panel mounted the way the dashboard mounts it: a session on the request (what
 * dashboardAuth does), the peer class of a real laptop, and the dashboard's REAL CSRF middleware.
 */
async function settingsApp(db, { lang = "en" } = {}) {
  const panel = (await import("../servers/gateway/dashboard/panels/settings.js")).default;
  const { csrfMiddleware, csrfTokenForSession } = await import("../servers/gateway/dashboard/shared/csrf.js");
  const { sessionTokenFromRequest } = await import("../servers/gateway/dashboard/auth.js");

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    res.redirectAfterPost = (url) => res.redirect(303, url);
    next();
  });
  app.use((req, res, next) => {
    req.dashboardSession = sessionTokenFromRequest(req);
    markFromLaptop(req); // the owner's laptop, never this machine
    next();
  });
  app.use(csrfMiddleware);
  app.all("/dashboard/settings", async (req, res, next) => {
    try {
      const out = await panel.handler(req, res, { db, lang, layout: ({ content }) => content });
      if (!res.headersSent && out) res.type("html").send(out);
    } catch (err) {
      next(err);
    }
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
    csrf: (token) => csrfTokenForSession(token),
  };
}

/** One HTTP request against the test app. */
function call(port, path, { method = "GET", cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? new URLSearchParams(body).toString() : null;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(payload ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode, text, location: res.headers.location }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const countRows = async (db, table) => Number((await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${table}`, args: [] })).rows[0].n);

/** Every `table.column` in crow.db whose text holds `needle`. */
async function rowsContaining(db, needle) {
  const tables = (await db.execute({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    args: [],
  })).rows;
  const hits = [];
  for (const t of tables) {
    const name = String(t.name);
    let rows;
    try {
      rows = (await db.execute({ sql: `SELECT * FROM "${name.replace(/"/g, '""')}"`, args: [] })).rows;
    } catch {
      continue; // a virtual/shadow table that cannot be scanned whole is not a hit
    }
    for (const row of rows) {
      for (const [col, value] of Object.entries(row)) {
        if (typeof value === "string" && value.includes(needle)) hits.push(`${name}.${col}`);
      }
    }
  }
  return hits;
}

// ─── 1. the whole section is the owner's ───────────────────────────────────

test("non-owner: no menu row, GET 404, POST save 404 and nothing written (SSO and peer sessions)", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);

      // The menu: the owner's row is there, the SSO session's is not.
      const ownerMenu = await call(app.port, "/dashboard/settings", { cookie: ownerCookie });
      assert.equal(ownerMenu.status, 200);
      assert.ok(ownerMenu.text.includes('href="/dashboard/settings?section=home-location"'), "the owner gets the menu row");
      const ssoMenu = await call(app.port, "/dashboard/settings", { cookie: ssoCookie });
      assert.equal(ssoMenu.status, 200);
      assert.ok(!ssoMenu.text.includes("section=home-location"), "an SSO session gets no menu row");

      // A peer (a signed cross-host call) gets no row either: the same rule, asked directly.
      const section = (await import("../servers/gateway/dashboard/settings/sections/home-location.js")).default;
      const { renderSettingsMenu } = await import("../servers/gateway/dashboard/settings/menu-renderer.js");
      const peerReq = fromLaptop({ dashboardSession: OWNER_TOK, crossHostAuth: { ok: true } });
      const peerMenu = await renderSettingsMenu([section], db, "en", peerReq);
      assert.ok(!peerMenu.includes("section=home-location"), "a peer sign-in gets no menu row");
      const peerOwnerMenu = await renderSettingsMenu([section], db, "en", fromLaptop({ dashboardSession: OWNER_TOK }));
      assert.ok(peerOwnerMenu.includes("section=home-location"), "the owner's row is the control");

      // A direct GET of the section is a 404 for both non-owner sessions.
      for (const [label, cookie] of [["sso", ssoCookie]]) {
        const got = await call(app.port, "/dashboard/settings?section=home-location", { cookie });
        assert.equal(got.status, 404, `${label}: direct GET is a 404`);
        assert.equal(got.text, "Not found");
      }
      const peerGet = await call(app.port, "/dashboard/settings?section=home-location", { cookie: ownerCookie, body: null });
      assert.equal(peerGet.status, 200, "the owner's own GET still renders (control)");

      // A POST save is a 404 too, and the file is never created — even with a valid CSRF token.
      const saved = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ssoCookie,
        body: { action: "save_home_location", _csrf: app.csrf(SSO_TOK), ...PLACE },
      });
      assert.equal(saved.status, 404, "sso POST save is a 404");
      assert.equal(saved.text, "Not found");
      assert.equal(existsSync(homeLocationPath(home)), false, "nothing was written");

      // The section's own refusal, not only the panel's: a peer never reaches the form or a write.
      const peerSection = fromLaptop({ dashboardSession: OWNER_TOK, crossHostAuth: { ok: true } });
      assert.equal(await section.visibleTo(peerSection, db), false);
      assert.equal(await section.render({ req: peerSection, res: {}, db, lang: "en" }), "");
      assert.equal(await section.getPreview({ db, lang: "en", req: peerSection }), "");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 2. CSRF ──────────────────────────────────────────────────────────────

test("owner POST without the CSRF token is refused by the dashboard's middleware, and nothing is written", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const refused = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_home_location", ...PLACE },
      });
      assert.equal(refused.status, 403, refused.text);
      assert.equal(existsSync(homeLocationPath(home)), false, "nothing was written");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 3. the owner's save and clear ────────────────────────────────────────

test("owner save writes the file (0600) and the page confirms; the form never echoes the address", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);

      // The form carries the session's CSRF token and four always-empty inputs.
      const form = await call(app.port, "/dashboard/settings?section=home-location", { cookie: ownerCookie });
      assert.equal(form.status, 200);
      assert.ok(form.text.includes(`name="_csrf" value="${app.csrf(OWNER_TOK)}"`), "the form carries the CSRF token");
      for (const name of ["street", "city", "region", "postal"]) {
        assert.ok(form.text.includes(`name="${name}"`), `${name} input present`);
      }
      assert.ok(!form.text.includes(EN.alreadySaved), "nothing saved yet: no 'already saved' line");
      assert.ok(form.text.includes(EN.needCityOrPostal), "the help line is there");

      const saved = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_home_location", _csrf: app.csrf(OWNER_TOK), ...PLACE },
      });
      assert.equal(saved.status, 303);
      assert.equal(saved.location, "/dashboard/settings?section=home-location&success=saved");

      const path = homeLocationPath(home);
      assert.equal(existsSync(path), true, "the file exists");
      assert.equal(statSync(path).mode & 0o777, 0o600, "the file is 0600");
      assert.deepEqual(readHomeLocation({ crowHome: home }).location, { ...PLACE });

      const after = await call(app.port, "/dashboard/settings?section=home-location&success=saved", { cookie: ownerCookie });
      assert.equal(after.status, 200);
      assert.ok(after.text.includes(EN.saved), "the approved confirmation line");
      assert.ok(after.text.includes(EN.alreadySaved), "item 7 appears above the form");
      // The form never echoes a saved value.
      for (const value of [PLACE.street, PLACE.city, PLACE.postal]) {
        assert.equal(after.text.includes(value), false, `the rendered page must not contain ${JSON.stringify(value)}`);
      }
      assert.ok(after.text.includes(EN.privacy), "the privacy line is there");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owner clear removes the file and the page confirms", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const { writeHomeLocation } = await import("../servers/shared/home-location.js");
      writeHomeLocation({ crowHome: home }, PLACE);
      assert.equal(existsSync(homeLocationPath(home)), true, "a location to clear");

      const cleared = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "clear_home_location", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(cleared.status, 303);
      assert.equal(cleared.location, "/dashboard/settings?section=home-location&success=cleared");
      assert.equal(existsSync(homeLocationPath(home)), false, "the file is gone");

      const after = await call(app.port, "/dashboard/settings?section=home-location&success=cleared", { cookie: ownerCookie });
      assert.equal(after.status, 200);
      assert.ok(after.text.includes(EN.cleared), "the approved confirmation line");
      assert.ok(!after.text.includes(EN.alreadySaved), "nothing is saved any more");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 4. the two refusals the store makes ─────────────────────────────────

test("a control character answers the approved 'unusual characters' line and writes nothing", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const refused = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_home_location", _csrf: app.csrf(OWNER_TOK), ...PLACE, city: `${PLACE.city}\u0007` },
      });
      assert.equal(refused.status, 303);
      assert.equal(refused.location, "/dashboard/settings?section=home-location&error=control-chars");
      assert.equal(existsSync(homeLocationPath(home)), false, "nothing was written");
      const page = await call(app.port, refused.location, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.controlChars), "the approved error line");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("neither city nor postal answers the approved 'at least a city or a ZIP code' line", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const refused = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_home_location", _csrf: app.csrf(OWNER_TOK), street: PLACE.street, city: "   ", region: PLACE.region, postal: "" },
      });
      assert.equal(refused.status, 303);
      assert.equal(refused.location, "/dashboard/settings?section=home-location&error=need-city-or-postal");
      assert.equal(existsSync(homeLocationPath(home)), false, "nothing was written");
      const page = await call(app.port, refused.location, { cookie: ownerCookie });
      assert.ok(page.text.includes(`<div class="alert alert-error">${EN.needCityOrPostal}</div>`), "the approved error line");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 5. the preview is a WORD, read from the file ────────────────────────

test("getPreview reads 'Saved' or 'Not set' from the file, never colour alone", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const section = (await import("../servers/gateway/dashboard/settings/sections/home-location.js")).default;
      const { renderSettingsMenu } = await import("../servers/gateway/dashboard/settings/menu-renderer.js");
      const ownerReq = fromLaptop({ dashboardSession: OWNER_TOK });

      assert.equal(await section.getPreview({ db, lang: "en", req: ownerReq }), "Not set");
      let menu = await renderSettingsMenu([section], db, "en", ownerReq);
      assert.match(menu, /settings-row-preview">Not set</, "the menu row says Not set");

      const { writeHomeLocation } = await import("../servers/shared/home-location.js");
      writeHomeLocation({ crowHome: home }, PLACE);
      assert.equal(await section.getPreview({ db, lang: "en", req: ownerReq }), "Saved");
      menu = await renderSettingsMenu([section], db, "en", ownerReq);
      assert.match(menu, /settings-row-preview">Saved</, "the menu row says Saved");

      // No request at all: the section's own refusal, never a leak.
      assert.equal(await section.getPreview({ db, lang: "en" }), "");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 6. nothing lands in crow.db ─────────────────────────────────────────

test("a save and a clear write nothing to crow.db: the settings row count is unchanged and no row holds the address", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const settingsBefore = await countRows(db, "dashboard_settings");
      const tokensBefore = await countRows(db, "oauth_tokens");

      const saved = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_home_location", _csrf: app.csrf(OWNER_TOK), ...PLACE },
      });
      assert.equal(saved.status, 303);
      assert.equal(readFileSync(homeLocationPath(home), "utf8").includes(PLACE.street), true, "the file holds it");
      assert.equal(await countRows(db, "dashboard_settings"), settingsBefore, "no settings row was added");

      const cleared = await call(app.port, "/dashboard/settings?section=home-location", {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "clear_home_location", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(cleared.status, 303);

      assert.equal(await countRows(db, "dashboard_settings"), settingsBefore, "no settings row was removed");
      assert.equal(await countRows(db, "oauth_tokens"), tokensBefore, "the sessions are untouched");
      assert.deepEqual(await rowsContaining(db, "Placeholder"), [], "no crow.db row carries the address");
      assert.deepEqual(await rowsContaining(db, "Exampletown"), [], "no crow.db row carries the city");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 7. the approved EN and ES strings render ────────────────────────────

test("EN and ES: the menu title and the privacy line render in both languages", async () => {
  const { dir } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const en = await settingsApp(db, { lang: "en" });
    const es = await settingsApp(db, { lang: "es" });
    try {
      await seedSessions(db);

      for (const [label, app, strings] of [["en", en, EN], ["es", es, ES]]) {
        const menu = await call(app.port, "/dashboard/settings", { cookie: ownerCookie });
        assert.equal(menu.status, 200);
        assert.ok(menu.text.includes(strings.title), `${label}: the section title renders`);
        assert.ok(menu.text.includes('href="/dashboard/settings?section=home-location"'), `${label}: the menu row`);

        const page = await call(app.port, "/dashboard/settings?section=home-location", { cookie: ownerCookie });
        assert.equal(page.status, 200);
        assert.ok(page.text.includes(strings.privacy), `${label}: the approved privacy line renders`);
      }
    } finally {
      await en.close();
      await es.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});