/**
 * Review nits on the merged public report links work (the parts a new test can pin without touching a
 * pre-existing suite).
 *
 *   1. The Check's forbidden-answer judgement treats a cloud-metadata address EMBEDDED in a NAT64 or a
 *      6to4 IPv6 address exactly as it treats `169.254.169.254`: `forbiddenAnswer` refuses both, and
 *      `checkPublicLinkOrigin` answers `forbidden_target` for both without dialling anything.
 *   2. A Name OFF this box whose answers include a forbidden one and a public one keeps the public one:
 *      `pinnedTargetOf` drops the forbidden answer, so the Check runs on the vetted set and the dropped
 *      address is never dialled (the case the module's comments describe).
 *   3. "Use it" on the "address from before" prompt is a ONE-TIME answer: once the boot snapshot records
 *      `used` or `ignored`, a replayed Use redirects back with no Check spent, no owner file written and
 *      the recorded answer unchanged. The same POST still works while no answer is recorded, so the
 *      guard is not a blanket refusal.
 *
 * Scratch only: its own CROW_HOME temp dir, one placeholder origin (`https://reports.example.com`) and
 * the Check's own dependency seam (`setPublicLinkCheckDeps`), so no test needs a certificate or a
 * listening socket.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fromLaptop } from "./helpers/off-box.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const SECTION = "/dashboard/settings?section=remote-exposure";
const ORIGIN = "https://reports.example.com";
const ORIGIN_FILE = "reports-public-origin.json";
const LEGACY_FILE = "reports-public-origin-legacy.json";

/** A response the listener really sends: its own CSP and noindex on its 404 page (the Check's `ok`). */
const LISTENER_404 = Object.freeze({
  status: 404,
  headers: {
    "content-security-policy": "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    "x-robots-tag": "noindex",
  },
});

/** A judged non-host target: a public address, pinned (the shape `pinnedTargetOf` returns). */
const PINNED = Object.freeze({
  own: false, self: false, port: 443, resolved: true, unresolved: false,
  pinned: { address: "203.0.113.9", family: 4, addresses: [{ address: "203.0.113.9", family: 4 }] },
  forbidden: false, dial: { address: "203.0.113.9", family: 4 }, dialAnswers: [],
});

const check = () => import("../servers/gateway/reports/public-link-check.js");

/** A stub `request` that records every URL and every option bundle it was asked for. */
function recorder(reply = LISTENER_404) {
  const urls = [];
  const opts = [];
  const request = async (url, options) => {
    urls.push(url);
    opts.push(options);
    return reply;
  };
  return { urls, opts, request };
}

const originPath = (home) => join(home, "secrets", ORIGIN_FILE);
const legacyPath = (home) => join(home, "secrets", LEGACY_FILE);

beforeEach(async () => {
  const mod = await check();
  mod.resetPublicLinkCheckDeps();
  mod.resetCheckRateLimits();
});

// ─── 1. embedded metadata addresses are refused exactly like the IPv4 one ───────────────

test("a metadata address embedded in NAT64 or 6to4 is refused exactly like 169.254.169.254", async () => {
  const mod = await check();
  // The probe's own forbidden-answer judgement (the one `checkPublicLinkOrigin` applies to every judged
  // address) must decide on the EMBEDDED IPv4, whatever IPv6 form carries it.
  for (const address of ["169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1"]) {
    assert.equal(mod.forbiddenAnswer(address), true, `${address} is forbidden`);
  }
  // And the whole Check agrees for each of them as an IP literal: `forbidden_target`, nothing dialled.
  const rec = recorder(LISTENER_404);
  mod.setPublicLinkCheckDeps({ request: rec.request });
  for (const literal of ["https://169.254.169.254", "https://[64:ff9b::a9fe:a9fe]", "https://[2002:a9fe:a9fe::1]"]) {
    assert.equal(await mod.checkPublicLinkOrigin(literal), "forbidden_target", `${literal} is forbidden_target`);
  }
  assert.deepEqual(rec.urls, [], "no probe was made for any of them");
});

// ─── 2. a forbidden answer beside a public one, on a name OFF this box, is dropped ──────

test("a name off this box keeps its public answer: the forbidden one is dropped, never dialled", async () => {
  const mod = await check();
  const rec = recorder(LISTENER_404);
  // The real `pinnedTargetOf` and the real resolver seam; only the transport is stubbed.
  const lookupFn = (_host, _opts, cb) => cb(null, [
    { address: "169.254.169.254", family: 4 },
    { address: "203.0.113.9", family: 4 },
  ]);
  mod.setPublicLinkCheckDeps({ request: rec.request, lookupFn });
  assert.equal(await mod.checkPublicLinkOrigin(ORIGIN), "ok", "the Check runs on the vetted answer");
  assert.equal(rec.urls.length, 3, "one probe per fixed path");
  for (const options of rec.opts) {
    assert.equal(options.allowAddressFn("reports.example.com", "203.0.113.9"), true, "the public answer is dialable");
    assert.equal(options.allowAddressFn("reports.example.com", "169.254.169.254"), false,
      "the dropped metadata answer is never dialable");
  }
});

// ─── 3. Use is a one-time answer ───────────────────────────────────────────────────────

/** A scratch instance with one owner `dashboard` session, and its own Crow home. */
async function ownerWorld() {
  const dir = mkdtempSync(join(tmpdir(), "public-links-review-nits-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: join(dir, "crow.db"), CROW_HOME: home },
    stdio: "pipe", cwd: REPO_ROOT,
  });
  process.env.CROW_DATA_DIR = dir;
  process.env.CROW_DB_PATH = join(dir, "crow.db");
  process.env.CROW_HOME = home;
  const { createDbClient } = await import("../servers/db.js");
  const db = createDbClient();
  const token = "owner-session";
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  await db.execute({
    sql: `INSERT OR REPLACE INTO oauth_tokens (token, token_type, client_id, scopes, expires_at)
          VALUES (?, 'access', 'dashboard', 'dashboard', ?)`,
    args: [createHash("sha256").update(token).digest("hex"), expires],
  });
  return { dir, home, db, token };
}

function mkRes() {
  return {
    _redirect: null,
    redirectAfterPost(url) { this._redirect = url; },
    status() { return this; },
    type() { return this; },
    send() {},
  };
}

/** Snapshot the old row's value, then take the Check's `ok` path for a world that still has an offer. */
async function offerLegacy(home) {
  const files = await import("../servers/shared/reports-link-files.js");
  files.writeReportsPublicOriginLegacy({ crowHome: home }, { value: ORIGIN, seenAt: new Date().toISOString() });
  return files;
}

test("Use after the owner already answered changes nothing", async () => {
  const mod = await check();
  const w = await ownerWorld();
  try {
    const files = await offerLegacy(w.home);
    await files.resolveReportOriginLegacy({ crowHome: w.home }, "ignored");
    const before = readFileSync(legacyPath(w.home), "utf8");

    const rec = recorder(LISTENER_404);
    mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });
    const section = (await import("../servers/gateway/dashboard/settings/sections/remote-exposure.js")).default;
    const req = fromLaptop({ dashboardSession: w.token, body: { action: "use_legacy_public_report_origin" } });
    const res = mkRes();
    assert.equal(await section.handleAction({ req, res, db: w.db, action: "use_legacy_public_report_origin" }), true);

    assert.equal(res._redirect, SECTION, "back to the page: no Check result and no success line");
    assert.deepEqual(rec.urls, [], "no probe: a Check slot was not spent");
    assert.equal(existsSync(originPath(w.home)), false, "the owner file was not written");
    assert.equal(readFileSync(legacyPath(w.home), "utf8"), before, "the recorded answer is unchanged");
    assert.equal(files.readReportsPublicOriginLegacy({ crowHome: w.home }).resolution, "ignored");

    // The prompt is gone from the page too (the offer is spent, not merely refused on POST).
    const page = await section.render({
      req: fromLaptop({ dashboardSession: w.token, csrfToken: "t" }),
      res: mkRes(),
      db: w.db,
      lang: "en",
    });
    assert.equal(/use_legacy_public_report_origin/.test(page), false, "no Use button is rendered");
  } finally {
    w.db.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("while no answer is recorded, the same Use still uses the snapshot's address", async () => {
  const mod = await check();
  const w = await ownerWorld();
  try {
    await offerLegacy(w.home);
    const rec = recorder(LISTENER_404);
    mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });
    const section = (await import("../servers/gateway/dashboard/settings/sections/remote-exposure.js")).default;
    const req = fromLaptop({ dashboardSession: w.token, body: { action: "use_legacy_public_report_origin" } });
    const res = mkRes();
    assert.equal(await section.handleAction({ req, res, db: w.db, action: "use_legacy_public_report_origin" }), true);

    assert.equal(res._redirect, `${SECTION}&success=saved`, "the first Use still goes through the Check");
    assert.equal(rec.urls.length, 3, "one Check, three probes");
    assert.deepEqual(JSON.parse(readFileSync(originPath(w.home), "utf8")), { origin: ORIGIN }, "the owner file was written");
  } finally {
    w.db.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});