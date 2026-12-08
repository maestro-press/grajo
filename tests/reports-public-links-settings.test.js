/**
 * Reports Task 6d: the owner's "Public report links" settings block, and the one-time "address from
 * before" prompt.
 *
 * What this suite pins (the brief's list, plus lane B's fix round):
 *   1. Save refuses a non-https address, a path, a query and credentials — the approved "bad address"
 *      line each time, and NOTHING is written;
 *   2. Save and Turn off go through the SAME owner-file writer the CLI uses: a save is the file the CLI
 *      `show` reads, a CLI `set` is the address the page shows, a Turn off removes it, and the CLI's own
 *      output and exit codes are unchanged;
 *   3. the routes are the owner's alone: a relayed socket, a `Tailscale-Funnel-Request`, a missing CSRF
 *      token and a non-owner session are each refused — EVERY owner action (Save, Check, Use, Ignore,
 *      Turn off) is refused for both socket shapes — with nothing written;
 *   4. the "address from before" prompt appears ONLY while the BOOT SNAPSHOT
 *      (`secrets/reports-public-origin-legacy.json`) holds an address and no owner file does, shows that
 *      value ESCAPED, and never re-reads the bot-writable row: a row written after the snapshot is not an
 *      offer (F3). Use writes the owner file (after validating it), Ignore records the answer in the
 *      snapshot, and neither deletes the row;
 *   5. the EN and ES strings render exactly as the approved strings Doc has them;
 *   6. (run 2, rev 4.1) Use IT RUNS CHECK FIRST: `ok` writes the owner file, anything else writes
 *      nothing, shows the approved "not used" line followed by that Check result's sentence, and
 *      spends one of the same six-a-minute slots the Check button uses;
 *   7. Ignore is the DEFAULT choice — it comes first in the markup and Use carries no primary styling
 *      and no autofocus, so the page never makes the robot-writable value the easy tap;
 *   8. the CLI `set` that REPLACES a stored address prints the old one and refuses without `--yes`
 *      (one line, exit 1, nothing written); with `--yes` it replaces, and a first `set` needs no flag.
 *
 * Scratch only: its own CROW_HOME temp dir, one placeholder origin (https://reports.example.com), and a
 * legacy value that is a script tag so the escaping is visible.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, chmodSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";

import { SESSION_COOKIE } from "../servers/gateway/cookie-names.js";
import { fromLaptop, markFromLaptop } from "./helpers/off-box.js";

const REPO_ROOT = join(import.meta.dirname, "..");

const ORIGIN = "https://reports.example.com";
const SECTION = "/dashboard/settings?section=remote-exposure";
const ORIGIN_FILE = "reports-public-origin.json";
const LEGACY_FILE = "reports-public-origin-legacy.json";
const IGNORED_FILE = "reports-public-origin-legacy-ignored.json";
const LEGACY_KEY = "reports.public_origin";
/** A response the listener really sends: its own CSP and noindex on its 404 page (the Check's `ok`). */
const LISTENER_404 = Object.freeze({
  status: 404,
  headers: {
    "content-security-policy": "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    "x-robots-tag": "noindex",
  },
});
/** A judged non-host target, the shape `pinnedTargetOf` returns (the Check's own deps seam). */
const PINNED = Object.freeze({
  own: false, self: false, port: 443, resolved: true, unresolved: false,
  pinned: { address: "203.0.113.9", family: 4, addresses: [{ address: "203.0.113.9", family: 4 }] },
  forbidden: false, dial: { address: "203.0.113.9", family: 4 }, dialAnswers: [],
});
/** A legacy row value no validation accepts, so the escaping is visible and Use must refuse it. */
const LEGACY_VALUE = 'https://reports.example.com/"><script>alert(1)</script>';

const OWNER_TOK = "owner-session";
const SSO_TOK = "sso-session";
const sha = (t) => createHash("sha256").update(t).digest("hex");
const ownerCookie = `${SESSION_COOKIE}=${OWNER_TOK}`;
const ssoCookie = `${SESSION_COOKIE}=${SSO_TOK}`;

/** The approved EN lines, byte for byte (the strings Doc). */
const EN = Object.freeze({
  title: "Public report links",
  intro: "People who don't use Crow open their reports through a link at this address. Until you save an address here, Crow sends no public links.",
  fieldLabel: "Address",
  fieldHelp: "The https address of your public link page, for example https://reports.example.com. Only that page may answer here, never your dashboard.",
  save: "Save",
  check: "Check",
  turnOff: "Turn off",
  statusOn: "✓ Public links: on, at {address}",
  statusOff: "○ Public links: off. Save an address to turn them on.",
  badAddress: "Enter an https address with nothing after the name, like https://reports.example.com.",
  turnOffConfirm: "Turn off public links? New report emails won't include a public link until you save an address again.",
  saved: "Saved. Press Check to make sure it works.",
  legacyPrompt: "An address from before was found: {address}. Use it only if it is your own address: anyone who controls it would receive your report links. It was kept where a bot could have changed it.",
  useFailedCheck: "✕ Not used: this address didn't pass the check.",
  useIt: "Use it",
  ignore: "Ignore",
  checkNotListener: "✕ This address reaches something other than the public link page, maybe your dashboard. Point it only at the link page: see the guide.",
  checkTooMany: "Too many checks. Try again in a minute.",
});
/** The approved ES lines, byte for byte (the strings Doc). */
const ES = Object.freeze({
  title: "Enlaces públicos de informes",
  intro: "Las personas que no usan Crow abren sus informes con un enlace en esta dirección. Hasta que guardes una dirección aquí, Crow no envía enlaces públicos.",
  fieldLabel: "Dirección",
  fieldHelp: "La dirección https de tu página de enlaces públicos, por ejemplo https://reports.example.com. Aquí solo puede responder esa página, nunca tu panel.",
  save: "Guardar",
  check: "Comprobar",
  turnOff: "Desactivar",
  statusOn: "✓ Enlaces públicos: activados, en {address}",
  statusOff: "○ Enlaces públicos: desactivados. Guarda una dirección para activarlos.",
  badAddress: "Escribe una dirección https sin nada después del nombre, como https://reports.example.com.",
  turnOffConfirm: "¿Desactivar los enlaces públicos? Los nuevos correos de informes no llevarán enlace público hasta que guardes una dirección otra vez.",
  saved: "Guardado. Pulsa Comprobar para asegurarte de que funciona.",
  legacyPrompt: "Se encontró una dirección de antes: {address}. Úsala solo si es tu propia dirección: quien la controle recibiría los enlaces de tus informes. Estaba guardada donde un bot podía cambiarla.",
  useFailedCheck: "✕ No se usó: esta dirección no pasó la comprobación.",
  useIt: "Usarla",
  ignore: "Ignorar",
});

/** A scratch instance: its own crow.db and its own Crow home (so its own secrets dir). */
function freshEnv() {
  const dir = mkdtempSync(join(tmpdir(), "reports-public-links-settings-"));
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

/** The settings panel mounted as the dashboard mounts it (real CSRF middleware, a session on the request). */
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
function call(port, path, { method = "GET", cookie, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? new URLSearchParams(body).toString() : null;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(headers || {}),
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

/** A bare response object for the section's own (non-HTTP) refusals. */
function mkRes() {
  return {
    _status: null, _text: null, _redirect: null,
    status(c) { this._status = c; return this; },
    type() { return this; },
    send(t) { this._text = t; return this; },
    redirectAfterPost(url) { this._redirect = url; },
  };
}

const originPath = (home) => join(home, "secrets", ORIGIN_FILE);
const legacyPath = (home) => join(home, "secrets", LEGACY_FILE);
const ignoredPath = (home) => join(home, "secrets", IGNORED_FILE);
const readLegacy = (home) => (existsSync(legacyPath(home)) ? JSON.parse(readFileSync(legacyPath(home), "utf8")) : null);

/**
 * Take the install's BOOT SNAPSHOT of the old row (what the first boot after the update does), replacing
 * any snapshot left by an earlier case. `value: null` is the "no row at first boot" snapshot.
 */
async function snapshotLegacy(home, value) {
  const { writeReportsPublicOriginLegacy } = await import("../servers/shared/reports-link-files.js");
  rmSync(legacyPath(home), { force: true });
  writeReportsPublicOriginLegacy({ crowHome: home }, { value, seenAt: new Date().toISOString() });
}

async function setLegacyRow(db, value) {
  await db.execute({
    sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [LEGACY_KEY, value],
  });
}

beforeEach(async () => {
  const check = await import("../servers/gateway/reports/public-link-check.js");
  check.resetCheckRateLimits();
});

// ─── 1. Save refuses every address that is not an exact https origin ──────

test("Save refuses a non-https address, a path, a query and credentials: the bad-address line, nothing written", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      for (const bad of [
        "http://reports.example.com",
        `${ORIGIN}/r`,
        `${ORIGIN}/`,
        `${ORIGIN}?q=1`,
        "https://u:p@reports.example.com",
        "reports.example.com",
        "",
      ]) {
        const refused = await call(app.port, SECTION, {
          method: "POST",
          cookie: ownerCookie,
          body: { action: "save_public_report_links", origin: bad, _csrf: app.csrf(OWNER_TOK) },
        });
        assert.equal(refused.status, 303, bad);
        assert.equal(refused.location, `${SECTION}&error=bad-address`, `refused: ${JSON.stringify(bad)}`);
        assert.equal(existsSync(originPath(home)), false, `nothing was written for ${JSON.stringify(bad)}`);
      }
      const page = await call(app.port, `${SECTION}&error=bad-address`, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.badAddress), "the approved refusal line renders");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 2. Save / Turn off use the same writer the CLI uses ─────────────────

test("Save and Turn off write the owner file the CLI reads, and a CLI set is the address the page shows", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const { main } = await import("../scripts/cli/reports-public-origin.mjs");
      const run = async (argv) => {
        let out = "";
        let err = "";
        const code = await main({ argv, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
        return { code, out, err };
      };

      // Save writes the file, 0600, holding the exact origin.
      const saved = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_public_report_links", origin: ORIGIN, _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(saved.status, 303);
      assert.equal(saved.location, `${SECTION}&success=saved`);
      const path = originPath(home);
      assert.equal(existsSync(path), true, "the owner file exists");
      assert.equal(statSync(path).mode & 0o777, 0o600, "the file is 0600");
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { origin: ORIGIN });

      // The page shows the on status and the saved line.
      const page = await call(app.port, `${SECTION}&success=saved`, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.saved), "the approved saved line");
      assert.ok(page.text.includes(EN.statusOn.replace("{address}", ORIGIN)), "the on status line");

      // The CLI reads the same writer's file, with its unchanged output.
      const shown = await run(["show"]);
      assert.equal(shown.code, 0);
      assert.equal(shown.out, `${ORIGIN}\n`);

      // A CLI set REPLACING the address the page shows takes --yes (the old value is printed).
      const cliSet = await run(["set", "https://links.example.com", "--yes"]);
      assert.equal(cliSet.code, 0);
      assert.equal(cliSet.out, "origin: https://links.example.com\n");
      const afterCli = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.ok(afterCli.text.includes(EN.statusOn.replace("{address}", "https://links.example.com")),
        "the page reads the CLI's file");

      // Turn off clears it, through the shared clear.
      const off = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "turn_off_public_report_links", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(off.status, 303);
      assert.equal(off.location, SECTION);
      assert.equal(existsSync(originPath(home)), false, "the file is gone");
      const offPage = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.ok(offPage.text.includes(EN.statusOff), "the off status line");
      assert.equal((await run(["show"])).out, "not set\n", "the CLI's own words, unchanged");

      // The CLI's own refusal wording for a bad value is unchanged too.
      const badCli = await run(["set", "http://reports.example.com"]);
      assert.notEqual(badCli.code, 0);
      assert.match(badCli.err, /^not an exact https origin/);
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 3. the routes are the owner's alone ─────────────────────────────────

test("a missing CSRF token is refused by the dashboard's middleware, and nothing is written", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const refused = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "save_public_report_links", origin: ORIGIN },
      });
      assert.equal(refused.status, 403, refused.text);
      assert.equal(existsSync(originPath(home)), false, "nothing was written");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-owner session gets the 404 and no write; the block is not rendered for it either", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      const refused = await call(app.port, SECTION, {
        method: "POST",
        cookie: ssoCookie,
        body: { action: "save_public_report_links", origin: ORIGIN, _csrf: app.csrf(SSO_TOK) },
      });
      assert.equal(refused.status, 404, refused.text);
      assert.equal(refused.text, "Not found");
      assert.equal(existsSync(originPath(home)), false, "nothing was written");

      const page = await call(app.port, SECTION, { cookie: ssoCookie });
      assert.equal(page.status, 200);
      assert.equal(page.text.includes(EN.title), false, "no block for a non-owner");
      const ownerPage = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.ok(ownerPage.text.includes(EN.title), "the owner's block is the control");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relayed socket and a Funnel request are refused for EVERY owner action, and nothing is written", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    try {
      await seedSessions(db);
      const section = (await import("../servers/gateway/dashboard/settings/sections/remote-exposure.js")).default;

      // A snapshot AND a friendly Check, so each action would really do its work if it were allowed to.
      await snapshotLegacy(home, ORIGIN);
      const mod = await import("../servers/gateway/reports/public-link-check.js");
      mod.setPublicLinkCheckDeps({ request: async () => LISTENER_404, pinned: async () => PINNED });
      const actions = [
        ["Save", "save_public_report_links", { origin: ORIGIN }],
        ["Check", "check_public_report_links", { origin: ORIGIN }],
        ["Use", "use_legacy_public_report_origin", {}],
        ["Ignore", "ignore_legacy_public_report_origin", {}],
        ["Turn off", "turn_off_public_report_links", {}],
      ];

      for (const [label, req] of [
        ["relayed socket", fromLaptop({ dashboardSession: OWNER_TOK }, "127.0.77.1")],
        ["funnel request", fromLaptop({ dashboardSession: OWNER_TOK, headers: { "tailscale-funnel-request": "?1" } })],
      ]) {
        for (const [actionName, action, body] of actions) {
          const actionReq = { ...req, body: { action, ...body } };
          const actionRes = mkRes();
          assert.equal(await section.handleAction({ req: actionReq, res: actionRes, db, action }), true,
            `${label}/${actionName}: the section handles it`);
          assert.equal(actionRes._status, 404, `${label}: the ${actionName} is a 404`);
          assert.equal(actionRes._text, "Not found");
          assert.equal(actionRes._redirect, null, `${label}: the ${actionName} goes nowhere`);
        }

        assert.equal(existsSync(originPath(home)), false, `${label}: no origin was written (Save/Turn off/Use)`);
        const marker = readLegacy(home);
        assert.equal(marker.resolution, null, `${label}: Ignore recorded nothing`);
        assert.equal(marker.value, ORIGIN, `${label}: the snapshot is untouched`);

        // The page shows no block, and no legacy prompt, to this caller.
        const html = await section.render({ req, res: mkRes(), db, lang: "en" });
        assert.equal(html.includes(EN.title), false, `${label}: no block`);
        assert.equal(html.includes(EN.useIt), false, `${label}: no prompt either`);
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 4. the "address from before" prompt ────────────────────────────────

test("the prompt shows only while the BOOT SNAPSHOT holds an address and no owner file does, ESCAPED", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);

      // No snapshot (this install has not booted this version yet), and the old row is NOT read live.
      await setLegacyRow(db, LEGACY_VALUE);
      let page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "a row alone is not an offer: the prompt comes from the snapshot");

      // A snapshot whose value is null (no row at first boot): never a prompt, whatever the row says now.
      await snapshotLegacy(home, null);
      page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "value null is never prompted");

      // Snapshot + no file: the prompt, with the value escaped and never as raw markup.
      await snapshotLegacy(home, LEGACY_VALUE);
      page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.useIt) && page.text.includes(EN.ignore), "the prompt's two buttons");
      assert.equal(page.text.includes("<script>alert(1)</script>"), false, "the value is escaped, never live markup");
      assert.ok(page.text.includes("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"), "the escaped value renders");
      const escapedPrompt = EN.legacyPrompt.replace("{address}", LEGACY_VALUE)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      assert.ok(page.text.includes(escapedPrompt), "the approved prompt sentence, with the escaped address");

      // Use on an invalid value refuses with the bad-address line and writes nothing.
      const refused = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "use_legacy_public_report_origin", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(refused.status, 303);
      assert.equal(refused.location, `${SECTION}&error=bad-address`);
      assert.equal(existsSync(originPath(home)), false, "Use wrote nothing");
      assert.equal(page.text.includes(EN.statusOff), true, "the status line is off");
      assert.equal(readLegacy(home).resolution, null, "a refused Use decides nothing");

      // With a valid snapshot value, Use writes the owner file and the prompt goes.
      await snapshotLegacy(home, ORIGIN);
      page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.useIt), "a valid snapshot still shows the prompt, never auto-used");
      assert.equal(existsSync(originPath(home)), false, "the snapshot alone is never used");
      // Use runs Check first now, so the probe is stubbed to the listener's sandboxed 404 (the real
      // Check function, its real outcome codes).
      const mod = await import("../servers/gateway/reports/public-link-check.js");
      mod.setPublicLinkCheckDeps({ request: async () => LISTENER_404, pinned: async () => PINNED });
      const used = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "use_legacy_public_report_origin", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(used.status, 303);
      assert.equal(used.location, `${SECTION}&success=saved`);
      assert.deepEqual(JSON.parse(readFileSync(originPath(home), "utf8")), { origin: ORIGIN }, "Use wrote the file");
      assert.equal(readLegacy(home).resolution, "used", "and recorded the answer in the snapshot");
      page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "the prompt is gone once the file exists");
      assert.ok(page.text.includes(EN.statusOn.replace("{address}", ORIGIN)));

      // A file that exists but is unusable is still "a file": no second offer of the old address.
      chmodSync(originPath(home), 0o644);
      page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "an unusable file does not re-open the prompt");
      assert.ok(page.text.includes(EN.statusOff), "an unusable file reads as off, fail closed");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F3: a row written AFTER the boot snapshot is never offered, and the snapshot's value is the one shown", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      // First boot with no row: the snapshot says "nothing here".
      await snapshotLegacy(home, null);
      // A bot creates the row later, with an address of its own choosing.
      await setLegacyRow(db, "https://bot-chosen.example");
      const page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "no late offer from a late row");
      assert.equal(page.text.includes("bot-chosen.example"), false, "and its value is nowhere on the page");

      // And the snapshot, not the row, is what the prompt shows once it holds one.
      await snapshotLegacy(home, ORIGIN);
      await setLegacyRow(db, "https://bot-chosen.example");
      const offered = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.ok(offered.text.includes(EN.useIt), "the snapshot's address is offered");
      assert.ok(offered.text.includes(EN.legacyPrompt.replace("{address}", ORIGIN).replace(/"/g, "&quot;")),
        "the prompt carries the snapshot's value");
      assert.equal(offered.text.includes("bot-chosen.example"), false, "never the row's");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Ignore records the answer in the boot snapshot and never touches crow.db", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      await setLegacyRow(db, ORIGIN);
      await snapshotLegacy(home, ORIGIN);
      const before = (await db.execute({ sql: "SELECT COUNT(*) AS n FROM dashboard_settings", args: [] })).rows[0].n;

      const ignored = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "ignore_legacy_public_report_origin", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(ignored.status, 303);
      const marker = readLegacy(home);
      assert.equal(marker.resolution, "ignored", "the answer is in the snapshot");
      assert.equal(typeof marker.resolvedAt, "string", "with when it was answered");
      assert.equal(marker.value, ORIGIN, "the offered value is unchanged");
      assert.equal(existsSync(ignoredPath(home)), false, "the run-1 marker is not written any more");
      assert.equal(existsSync(originPath(home)), false, "Ignore writes no origin");

      const page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "the prompt stopped");
      assert.ok(page.text.includes(EN.statusOff), "links stay off");

      // The row is untouched: same count, same value.
      assert.equal((await db.execute({ sql: "SELECT COUNT(*) AS n FROM dashboard_settings", args: [] })).rows[0].n, before);
      const row = (await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [LEGACY_KEY] })).rows[0];
      assert.equal(row.value, ORIGIN, "the crow.db row is left where it is");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run-1 Ignore marker still counts as answered (migration)", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      await snapshotLegacy(home, ORIGIN);
      const { mkdirSync: mk, writeFileSync } = await import("node:fs");
      mk(join(home, "secrets"), { recursive: true, mode: 0o700 });
      writeFileSync(ignoredPath(home), `${JSON.stringify({ ignored: true })}\n`, { mode: 0o600 });
      const page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt), false, "the run-1 answer still stops the prompt");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 5. the approved EN and ES strings ──────────────────────────────────

test("EN and ES render the approved strings exactly, and the page carries the Turn off confirm", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const en = await settingsApp(db, { lang: "en" });
    const es = await settingsApp(db, { lang: "es" });
    try {
      await seedSessions(db);
      for (const [label, app, S] of [["en", en, EN], ["es", es, ES]]) {
        const page = await call(app.port, SECTION, { cookie: ownerCookie });
        assert.equal(page.status, 200);
        for (const key of ["title", "intro", "fieldLabel", "fieldHelp", "save", "check", "turnOff", "statusOff"]) {
          assert.ok(page.text.includes(S[key]), `${label}: ${key} renders`);
        }
        const confirm = S.turnOffConfirm.replace(/"/g, "&quot;");
        assert.ok(page.text.includes(confirm), `${label}: the Turn off confirm string is the approved one`);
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

// ─── 6. Use runs Check first (rev 4.1, lane B's approval condition) ──────

test("Use runs Check: anything but ok writes nothing and shows the not-used line with that result; ok writes", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      await setLegacyRow(db, ORIGIN);
      await snapshotLegacy(home, ORIGIN);
      const mod = await import("../servers/gateway/reports/public-link-check.js");
      // A front that answers something else: the Check's own `not_listener` answer.
      mod.setPublicLinkCheckDeps({ request: async () => ({ status: 200, headers: {} }), pinned: async () => PINNED });

      const used = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "use_legacy_public_report_origin", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(used.status, 303);
      assert.equal(used.location, `${SECTION}&use_check=not_listener`, "the Check result is what the page is told");
      assert.equal(existsSync(originPath(home)), false, "a Check that is not ok writes NOTHING");
      const row = (await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [LEGACY_KEY] })).rows[0];
      assert.equal(row.value, ORIGIN, "and the crow.db row is untouched");

      const page = await call(app.port, `${SECTION}&use_check=not_listener`, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.useFailedCheck), "the approved not-used line renders");
      assert.ok(page.text.includes(EN.checkNotListener), "followed by that Check result's own sentence");
      assert.ok(page.text.indexOf(EN.useFailedCheck) < page.text.indexOf(EN.checkNotListener), "in that order");
      assert.ok(page.text.includes(EN.useIt), "the prompt is still there: nothing was answered");

      // The same button, a front that IS the listener: `ok`, and only then the file is written.
      mod.setPublicLinkCheckDeps({ request: async () => LISTENER_404, pinned: async () => PINNED });
      const ok = await call(app.port, SECTION, {
        method: "POST",
        cookie: ownerCookie,
        body: { action: "use_legacy_public_report_origin", _csrf: app.csrf(OWNER_TOK) },
      });
      assert.equal(ok.status, 303);
      assert.equal(ok.location, `${SECTION}&success=saved`);
      assert.deepEqual(JSON.parse(readFileSync(originPath(home), "utf8")), { origin: ORIGIN }, "ok writes the owner file");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Use counts toward the Check budget: the seventh Use in a minute answers too_many and writes nothing", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      await setLegacyRow(db, ORIGIN);
      await snapshotLegacy(home, ORIGIN);
      const mod = await import("../servers/gateway/reports/public-link-check.js");
      mod.setPublicLinkCheckDeps({ request: async () => ({ status: 200, headers: {} }), pinned: async () => PINNED });
      const codes = [];
      for (let i = 0; i < 7; i += 1) {
        const res = await call(app.port, SECTION, {
          method: "POST",
          cookie: ownerCookie,
          body: { action: "use_legacy_public_report_origin", _csrf: app.csrf(OWNER_TOK) },
        });
        codes.push(new URLSearchParams(String(res.location).split("?")[1]).get("use_check"));
      }
      assert.deepEqual(codes, [
        "not_listener", "not_listener", "not_listener", "not_listener", "not_listener", "not_listener", "too_many",
      ]);
      assert.equal(existsSync(originPath(home)), false, "nothing was ever written");
      const page = await call(app.port, `${SECTION}&use_check=too_many`, { cookie: ownerCookie });
      assert.ok(page.text.includes(EN.useFailedCheck));
      assert.ok(page.text.includes("Too many checks. Try again in a minute."), "the approved too-many sentence");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Ignore is the default choice: it comes first and Use carries no primary styling and no autofocus", async () => {
  const { dir, home } = freshEnv();
  try {
    const { createDbClient } = await import("../servers/db.js");
    const db = createDbClient();
    const app = await settingsApp(db);
    try {
      await seedSessions(db);
      await setLegacyRow(db, ORIGIN);
      await snapshotLegacy(home, ORIGIN);
      const page = await call(app.port, SECTION, { cookie: ownerCookie });
      assert.equal(page.text.includes(EN.useIt) && page.text.includes(EN.ignore), true, "both buttons are there");

      const ignoreAt = page.text.indexOf('value="ignore_legacy_public_report_origin"');
      const useAt = page.text.indexOf('value="use_legacy_public_report_origin"');
      assert.ok(ignoreAt > -1 && useAt > -1, "both actions render");
      assert.ok(ignoreAt < useAt, "Ignore comes FIRST: nothing makes Use the easy tap");

      const useButton = /<button[^>]*value="use_legacy_public_report_origin"[^>]*>/.exec(page.text);
      assert.ok(useButton, "the Use button tag is readable");
      assert.equal(/btn-primary/.test(useButton[0]), false, "Use is never the primary-styled button");
      assert.equal(/btn-secondary/.test(useButton[0]), false, "nor the ordinary filled one");
      assert.equal(/autofocus/i.test(useButton[0]), false, "and nothing is focused on it");

      const ignoreButton = /<button[^>]*value="ignore_legacy_public_report_origin"[^>]*>/.exec(page.text);
      assert.ok(ignoreButton, "the Ignore button tag is readable");
      assert.equal(/btn-secondary/.test(ignoreButton[0]), true, "Ignore keeps the section's ordinary button style");
      assert.equal(/autofocus/i.test(ignoreButton[0]), false, "nothing is pre-selected: Ignore is not focused either");
    } finally {
      await app.close();
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 7. the CLI replaces only with --yes, and prints the old address ──────

test("CLI set refuses to REPLACE without --yes (one line naming the old address) and replaces with it", async () => {
  const { dir, home } = freshEnv();
  try {
    const files = await import("../servers/shared/reports-link-files.js");
    const { main } = await import("../scripts/cli/reports-public-origin.mjs");
    const run = async (argv) => {
      let out = "";
      let err = "";
      const code = await main({ argv, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
      return { code, out, err };
    };

    files.writeReportsPublicOrigin({ crowHome: home }, ORIGIN);
    const replaced = await run(["set", "https://links.example.com"]);
    assert.notEqual(replaced.code, 0, "a replacing set without --yes is refused");
    assert.equal(replaced.out, "", "nothing is printed on stdout");
    assert.equal(replaced.err.trim().split("\n").length, 1, "exactly one line");
    assert.ok(replaced.err.includes(ORIGIN), "the line names the address the links point at now");
    assert.match(replaced.err, /--yes/);
    assert.deepEqual(JSON.parse(readFileSync(originPath(home), "utf8")), { origin: ORIGIN }, "nothing was written");

    const withYes = await run(["set", "https://links.example.com", "--yes"]);
    assert.equal(withYes.code, 0, withYes.err);
    assert.equal(withYes.out, "origin: https://links.example.com\n", "unchanged output with --yes");
    assert.deepEqual(JSON.parse(readFileSync(originPath(home), "utf8")), { origin: "https://links.example.com" });

    // Setting where nothing is stored needs no flag; clear is unchanged.
    assert.equal((await run(["clear"])).code, 0);
    const fresh = await run(["set", ORIGIN]);
    assert.equal(fresh.code, 0, "a first set needs no --yes");
    assert.equal(fresh.out, `origin: ${ORIGIN}\n`);
    assert.equal((await run(["show"])).out, `${ORIGIN}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});