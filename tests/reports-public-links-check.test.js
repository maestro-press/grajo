/**
 * Reports Task 6d: "Check" — the owner's one way to find out whether the saved public report address
 * reaches ONLY the public-link listener.
 *
 * What this suite pins (rev 4.1 B2/B4, plus lane B's fix round):
 *   1. `ok` only when ALL THREE fixed GETs (`<origin>/r/<43 A>`, `<origin>/`, `<origin>/dashboard`) are
 *      the listener's sandboxed 404 (status 404, a CSP EQUAL to the listener's, and `X-Robots-Tag:
 *      noindex`);
 *   2. `not_listener` for a 200, a redirect, a 404 without the sandbox, a 404 without noindex, and a 404
 *      whose CSP only CONTAINS `sandbox` — Crow's own artifact origin answers one of those, so it must not
 *      pass as the listener (F2) — and the probe stops at the first bad answer;
 *   3. `timeout`, `tls_error` and `refused` from the thrown failure's code;
 *   4. `forbidden_target` for a metadata IP literal and for a NAME with ANY link-local or metadata answer —
 *      beside a loopback one, in either order, and as an IPv6 answer — judged by the real `pinnedTargetOf`
 *      (the resolver seam is the real one), with NOTHING dialled in any case (F1);
 *   5. the six-a-minute budget, at the function and at the settings route;
 *   6. the settings route takes NO URL: a `url`/`target` posted beside the form is ignored and only the
 *      stored (or form) origin is probed;
 *   7. the CLI's `check` verb prints the ONE approved EN sentence for the outcome and exits 0 only on
 *      `ok`.
 *
 * The transport and resolver are the module's own test seam (`setPublicLinkCheckDeps`), so no test needs a
 * certificate or a listening socket; the forbidden-target cases deliberately use the REAL resolver so the
 * link-local judgement is the product's, not the stub's.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fromLaptop } from "./helpers/off-box.js";

const REPO_ROOT = join(import.meta.dirname, "..");
const ORIGIN = "https://reports.example.com";
const SECTION = "/dashboard/settings?section=remote-exposure";

/** A response the listener really sends: its own CSP and noindex on its 404 page. */
const LISTENER_404 = Object.freeze({
  status: 404,
  headers: {
    "content-security-policy": "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    "x-robots-tag": "noindex",
    "cache-control": "no-store, private",
    "referrer-policy": "no-referrer",
  },
});

/** A judged non-host target: a public address, pinned (the shape `pinnedTargetOf` returns). */
const PINNED = Object.freeze({
  own: false, self: false, port: 443, resolved: true, unresolved: false,
  pinned: { address: "203.0.113.9", family: 4, addresses: [{ address: "203.0.113.9", family: 4 }] },
  forbidden: false, dial: { address: "203.0.113.9", family: 4 }, dialAnswers: [],
});

const check = () => import("../servers/gateway/reports/public-link-check.js");

/** A stub `request` that records every URL it was asked for and answers `reply` (or throws it). */
function recorder(reply = LISTENER_404) {
  const urls = [];
  const request = async (url) => {
    urls.push(url);
    if (reply instanceof Error || (reply && reply.throws)) throw reply;
    return reply;
  };
  return { urls, request };
}

const errWith = (code, name = "Error") => Object.assign(new Error(code), { code, name });

beforeEach(async () => {
  const mod = await check();
  mod.resetPublicLinkCheckDeps();
  mod.resetCheckRateLimits();
});

// ─── 1. ok: all three fixed paths ────────────────────────────────────────

test("ok only when all three fixed GETs are the listener's sandboxed 404", async () => {
  const mod = await check();
  const rec = recorder(LISTENER_404);
  mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });
  assert.equal(await mod.checkPublicLinkOrigin(ORIGIN), "ok");
  assert.deepEqual(rec.urls, [
    `${ORIGIN}/r/${"A".repeat(43)}`,
    `${ORIGIN}/`,
    `${ORIGIN}/dashboard`,
  ], "the three fixed paths, in order, and nothing else");
});

// ─── 2. not_listener ────────────────────────────────────────────────────

test("not_listener on a 200, a redirect, a 404 without the sandbox, or a 404 without noindex", async () => {
  const mod = await check();
  const cases = [
    ["a 200", { status: 200, headers: LISTENER_404.headers }],
    ["a redirect", { status: 302, headers: { location: "/dashboard/login", ...LISTENER_404.headers } }],
    ["a 404 without sandbox", { status: 404, headers: { "x-robots-tag": "noindex" } }],
    ["a 404 without noindex", { status: 404, headers: { "content-security-policy": LISTENER_404.headers["content-security-policy"] } }],
    ["a login page", { status: 200, headers: { "content-type": "text/html" } }],
    // F2: a CSP that merely CONTAINS `sandbox` is not the listener's.
    ["a foreign sandbox CSP", { status: 404, headers: { "content-security-policy": "sandbox allow-popups; default-src 'none'", "x-robots-tag": "noindex" } }],
    ["a longer listener-like CSP", { status: 404, headers: {
      "content-security-policy": `${LISTENER_404.headers["content-security-policy"]}; frame-ancestors 'none'`,
      "x-robots-tag": "noindex",
    } }],
  ];
  for (const [label, reply] of cases) {
    const rec = recorder(reply);
    mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });
    assert.equal(await mod.checkPublicLinkOrigin(ORIGIN), "not_listener", label);
    assert.equal(rec.urls.length, 1, `${label}: the probe stops at the first bad answer`);
  }
});

test("F2: Crow's own artifact origin 404 is not the listener; the listener's exact headers are", async () => {
  const mod = await check();
  const { cspFor, baseHeaders } = await import("../servers/gateway/artifact-origin/policy.js");
  const artifactOrigin = Object.freeze({ status: 404, headers: baseHeaders(cspFor(null)) });
  // The origin's headers really do carry a sandbox and noindex — the old substring test accepted them.
  assert.match(String(artifactOrigin.headers["content-security-policy"]), /sandbox/);
  assert.match(String(artifactOrigin.headers["x-robots-tag"]), /noindex/);
  assert.equal(mod.isListenerNotFound(artifactOrigin), false, "the artifact origin's 404 is not the listener");
  const rec = recorder(artifactOrigin);
  mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });
  assert.equal(await mod.checkPublicLinkOrigin(ORIGIN), "not_listener");

  assert.equal(mod.isListenerNotFound(LISTENER_404), true, "the listener's own headers pass");
  // Whitespace around the header value is tolerated; anything else is a different front.
  assert.equal(mod.isListenerNotFound({
    status: 404,
    headers: { ...LISTENER_404.headers, "content-security-policy": `  ${LISTENER_404.headers["content-security-policy"]} ` },
  }), true, "the value is compared after trimming");
  assert.equal(mod.isListenerNotFound({ status: 200, headers: LISTENER_404.headers }), false, "never a 200");
});

test("the shared CSP constant is literally the listener's own", async () => {
  const { PUBLIC_LISTENER_CSP, PUBLIC_LISTENER_FORM_CSP } = await import("../servers/shared/artifact-public-csp.js");
  const listener = await import("../scripts/artifact-public/server.mjs");
  assert.equal(PUBLIC_LISTENER_CSP, listener.BASE_CSP, "the 404 CSP is the listener's BASE_CSP");
  assert.equal(PUBLIC_LISTENER_FORM_CSP, listener.FORM_CSP, "and the form CSP is its FORM_CSP");
});

test("forbiddenAnswer judges one address the way every forward does", async () => {
  const mod = await check();
  for (const address of ["169.254.169.254", "169.254.0.1", "fe80::1", "fd00:ec2::254", "100.100.100.200", "[::ffff:169.254.169.254]"]) {
    assert.equal(mod.forbiddenAnswer(address), true, `${address} is forbidden`);
  }
  for (const address of ["127.0.0.1", "::1", "203.0.113.9", "192.168.1.10", "2001:db8::1"]) {
    assert.equal(mod.forbiddenAnswer(address), false, `${address} is dialable`);
  }
});

test("a bad second path is not_listener even when the first is the sandboxed 404", async () => {
  const mod = await check();
  const urls = [];
  mod.setPublicLinkCheckDeps({
    pinned: async () => PINNED,
    request: async (url) => {
      urls.push(url);
      // /r/<token> is fine; / answers the dashboard (a 200).
      return url.endsWith("/r/" + "A".repeat(43)) ? LISTENER_404 : { status: 200, headers: {} };
    },
  });
  assert.equal(await mod.checkPublicLinkOrigin(ORIGIN), "not_listener");
  assert.equal(urls.length, 2, "the third path is not tried once the second failed");
});

// ─── 3. the three failure classes ───────────────────────────────────────

test("timeout, tls_error and refused come from the thrown failure's code", async () => {
  const mod = await check();
  for (const [label, err, expected] of [
    ["timeout code", errWith("TIMEOUT"), "timeout"],
    ["timeout name", errWith("wat", "TimeoutError"), "timeout"],
    ["tls cert", errWith("ERR_TLS_CERT_ALTNAME_INVALID"), "tls_error"],
    ["self-signed", errWith("DEPTH_ZERO_SELF_SIGNED_CERT"), "tls_error"],
    ["refused", errWith("ECONNREFUSED"), "refused"],
    ["reset", errWith("ECONNRESET"), "refused"],
  ]) {
    mod.setPublicLinkCheckDeps({ request: async () => { throw err; }, pinned: async () => PINNED });
    assert.equal(await mod.checkPublicLinkOrigin(ORIGIN), expected, label);
    assert.equal(mod.classifyCheckError(err), expected, `${label}: the classifier agrees`);
  }
});

// ─── 4. forbidden targets: the REAL pinnedTargetOf ──────────────────────

test("forbidden_target for a metadata IP literal, with nothing dialled", async () => {
  const mod = await check();
  const rec = recorder(LISTENER_404);
  mod.setPublicLinkCheckDeps({ request: rec.request });
  assert.equal(await mod.checkPublicLinkOrigin("https://169.254.169.254"), "forbidden_target");
  assert.deepEqual(rec.urls, [], "no probe was made");
});

test("forbidden_target when the NAME resolves to a link-local address, with nothing dialled", async () => {
  const mod = await check();
  const rec = recorder(LISTENER_404);
  const lookupFn = (_host, _opts, cb) => cb(null, [{ address: "169.254.169.254", family: 4 }]);
  mod.setPublicLinkCheckDeps({ request: rec.request, lookupFn });
  assert.equal(await mod.checkPublicLinkOrigin("https://reports.example"), "forbidden_target");
  assert.deepEqual(rec.urls, [], "the resolver's answer was judged before any request");
});

// ─── 4b. F1: ONE forbidden answer refuses the WHOLE check, own-host included ───

test("F1: a name answering with a loopback AND a metadata address is forbidden_target, nothing dialled", async () => {
  const mod = await check();
  for (const answers of [
    ["loopback first", [{ address: "127.0.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }]],
    ["metadata first", [{ address: "169.254.169.254", family: 4 }, { address: "127.0.0.1", family: 4 }]],
    ["IPv6 metadata mixed in", [{ address: "::1", family: 6 }, { address: "fd00:ec2::254", family: 6 }]],
    ["IPv6 link-local mixed in", [{ address: "127.0.0.1", family: 4 }, { address: "fe80::1", family: 6 }]],
    ["IPv4 embedded in IPv6", [{ address: "127.0.0.1", family: 4 }, { address: "::ffff:a9fe:a9fe", family: 6 }]],
  ]) {
    const [label, list] = answers;
    const rec = recorder(LISTENER_404);
    const lookupFn = (_host, _opts, cb) => cb(null, list);
    mod.setPublicLinkCheckDeps({ request: rec.request, lookupFn });
    assert.equal(await mod.checkPublicLinkOrigin("https://reports.example"), "forbidden_target", label);
    assert.deepEqual(rec.urls, [], `${label}: the dial seam was never called`);
  }
});

test("F1: the request seam is handed ONLY the judged addresses", async () => {
  const mod = await check();
  const seen = [];
  const lookupFn = (_host, _opts, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }, { address: "203.0.113.9", family: 4 }]);
  mod.setPublicLinkCheckDeps({
    lookupFn,
    request: async (_url, opts) => { seen.push(opts); return LISTENER_404; },
  });
  assert.equal(await mod.checkPublicLinkOrigin("https://reports.example"), "ok");
  assert.equal(seen.length, 3, "one request per fixed path");
  for (const opts of seen) {
    assert.equal(typeof opts.allowAddressFn, "function", "the seam is given the allow-list, never `() => true`");
    assert.equal(opts.allowAddressFn("reports.example", "127.0.0.1"), true, "a judged answer is allowed");
    assert.equal(opts.allowAddressFn("reports.example", "203.0.113.9"), true, "the other judged answer too");
    assert.equal(opts.allowAddressFn("reports.example", "198.51.100.7"), false,
      "an address nobody judged is not allowed to be dialled");
  }
});

test("the DEFAULT transport dials an own-host address (allowed for the fixed paths) and answers refused when nothing listens", async () => {
  const mod = await check();
  const net = await import("node:net");
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  // A real `pinnedTargetOf` (an own-host IP literal is allowed, never forbidden) and a real
  // `safeRequest` (agent: false, no proxy, no redirect), with nothing listening on that port.
  assert.equal(await mod.checkPublicLinkOrigin(`https://127.0.0.1:${port}`), "refused");
});

// ─── 5. the budget ─────────────────────────────────────────────────────

test("six checks a minute: the seventh answers too_many (function and settings route)", async () => {
  const mod = await check();
  for (let i = 0; i < 6; i += 1) assert.equal(mod.takeCheckSlot("session-a"), true, `check ${i + 1}`);
  assert.equal(mod.takeCheckSlot("session-a"), false, "the seventh is over the budget");
  assert.equal(mod.takeCheckSlot("session-b"), true, "another session has its own six");
  assert.equal(mod.isCheckCode("too_many"), true);
});

// ─── 6. the settings route ─────────────────────────────────────────────

/** A scratch instance with one owner `dashboard` session. */
async function ownerWorld() {
  const dir = mkdtempSync(join(tmpdir(), "reports-public-links-check-"));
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
  return { _redirect: null, redirectAfterPost(url) { this._redirect = url; }, status() { return this; }, type() { return this; }, send() {} };
}

test("the settings route probes the STORED origin and ignores any url in the request", async () => {
  const mod = await check();
  const w = await ownerWorld();
  try {
    const { writeReportsPublicOrigin } = await import("../servers/shared/reports-link-files.js");
    writeReportsPublicOrigin({ crowHome: w.home }, ORIGIN);
    const section = (await import("../servers/gateway/dashboard/settings/sections/remote-exposure.js")).default;
    const rec = recorder(LISTENER_404);
    mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });

    const req = fromLaptop({
      dashboardSession: w.token,
      body: {
        action: "check_public_report_links",
        url: "https://evil.example",
        target: "https://evil.example",
        // no `origin`: the stored value is the one to probe
      },
    });
    const res = mkRes();
    assert.equal(await section.handleAction({ req, res, db: w.db, action: "check_public_report_links" }), true);
    assert.equal(res._redirect, `${SECTION}&check=ok`);
    assert.equal(rec.urls.length, 3, "one check, three probes");
    for (const url of rec.urls) assert.ok(url.startsWith(`${ORIGIN}/`), `probed only the stored origin: ${url}`);
    assert.equal(rec.urls.some((u) => u.includes("evil.example")), false, "no URL from the request");
  } finally {
    w.db.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("the settings route answers too_many after six checks in a minute", async () => {
  const mod = await check();
  const w = await ownerWorld();
  try {
    const section = (await import("../servers/gateway/dashboard/settings/sections/remote-exposure.js")).default;
    mod.setPublicLinkCheckDeps({ request: recorder(LISTENER_404).request, pinned: async () => PINNED });
    const codes = [];
    for (let i = 0; i < 7; i += 1) {
      const req = fromLaptop({
        dashboardSession: w.token,
        body: { action: "check_public_report_links", origin: ORIGIN },
      });
      const res = mkRes();
      await section.handleAction({ req, res, db: w.db, action: "check_public_report_links" });
      codes.push(new URLSearchParams(String(res._redirect).split("?")[1]).get("check"));
    }
    assert.deepEqual(codes, ["ok", "ok", "ok", "ok", "ok", "ok", "too_many"]);
  } finally {
    w.db.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("no address at all answers the input refusal, never a sentence about the network", async () => {
  const mod = await check();
  const w = await ownerWorld();
  try {
    const section = (await import("../servers/gateway/dashboard/settings/sections/remote-exposure.js")).default;
    const rec = recorder(LISTENER_404);
    mod.setPublicLinkCheckDeps({ request: rec.request, pinned: async () => PINNED });
    const req = fromLaptop({ dashboardSession: w.token, body: { action: "check_public_report_links" } });
    const res = mkRes();
    await section.handleAction({ req, res, db: w.db, action: "check_public_report_links" });
    assert.equal(res._redirect, `${SECTION}&check=invalid_address`);
    assert.deepEqual(rec.urls, [], "nothing was probed");

    // And the page shows the approved "bad address" line for that code, never a network sentence.
    const page = await section.render({
      req: fromLaptop({ dashboardSession: w.token, query: { check: "invalid_address" }, csrfToken: "t" }),
      res: mkRes(),
      db: w.db,
      lang: "en",
    });
    assert.ok(page.includes("Enter an https address with nothing after the name, like https://reports.example.com."));
  } finally {
    w.db.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

// ─── 7. the CLI's check verb ───────────────────────────────────────────

test("CLI check prints the approved EN sentence and exits 0 only on ok", async () => {
  const mod = await check();
  const dir = mkdtempSync(join(tmpdir(), "reports-public-links-cli-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  process.env.CROW_HOME = home;
  try {
    const { writeReportsPublicOrigin } = await import("../servers/shared/reports-link-files.js");
    const { main } = await import("../scripts/cli/reports-public-origin.mjs");
    const run = async (argv) => {
      let out = "";
      let err = "";
      const code = await main({ argv, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
      return { code, out, err };
    };

    // ok
    writeReportsPublicOrigin({ crowHome: home }, ORIGIN);
    mod.setPublicLinkCheckDeps({ request: recorder(LISTENER_404).request, pinned: async () => PINNED });
    mod.resetCheckRateLimits();
    const ok = await run(["check"]);
    assert.equal(ok.code, 0);
    assert.equal(ok.out, "✓ Works: this address shows only the public link page.\n");
    assert.equal(ok.err, "");

    // not_listener
    mod.setPublicLinkCheckDeps({ request: async () => ({ status: 200, headers: {} }), pinned: async () => PINNED });
    mod.resetCheckRateLimits();
    const bad = await run(["check"]);
    assert.equal(bad.code, 1);
    assert.equal(bad.out, "");
    assert.equal(bad.err, "✕ This address reaches something other than the public link page, maybe your dashboard. Point it only at the link page: see the guide.\n");

    // forbidden
    mod.resetPublicLinkCheckDeps();
    mod.resetCheckRateLimits();
    writeReportsPublicOrigin({ crowHome: home }, "https://169.254.169.254");
    const forbidden = await run(["check"]);
    assert.equal(forbidden.code, 1);
    assert.equal(forbidden.err, "✕ Crow won't check this address: it leads to a link-local or cloud-metadata address, which is never a public page.\n");

    // no stored address: the bad-address line, and nothing is probed
    const { clearReportsPublicOrigin } = await import("../servers/shared/reports-link-files.js");
    clearReportsPublicOrigin({ crowHome: home });
    mod.resetCheckRateLimits();
    const none = await run(["check"]);
    assert.equal(none.code, 1);
    assert.equal(none.err, "Enter an https address with nothing after the name, like https://reports.example.com.\n");

    // `check` takes no address argument
    const withArg = await run(["check", "https://evil.example"]);
    assert.equal(withArg.code, 1);
    assert.match(withArg.err, /^Usage:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 8. the approved sentences themselves ──────────────────────────────

test("every Check code has exactly the strings Doc's EN and ES sentence", async () => {
  const { CHECK_SENTENCE_KEYS, PUBLIC_REPORT_LINKS_STRINGS } = await import("../servers/shared/reports-public-links-strings.js");
  assert.deepEqual(Object.keys(CHECK_SENTENCE_KEYS).sort(), [
    "forbidden_target", "not_listener", "ok", "refused", "timeout", "tls_error", "too_many",
  ]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(CHECK_SENTENCE_KEYS).map(([code, key]) => [code, PUBLIC_REPORT_LINKS_STRINGS.en[key]])),
    {
      ok: "✓ Works: this address shows only the public link page.",
      not_listener: "✕ This address reaches something other than the public link page, maybe your dashboard. Point it only at the link page: see the guide.",
      timeout: "✕ No answer within 5 seconds. Check the address, and that the service in front is running.",
      tls_error: "✕ The secure connection failed (a certificate or HTTPS problem).",
      refused: "✕ The connection was refused. Check that the service in front is running.",
      forbidden_target: "✕ Crow won't check this address: it leads to a link-local or cloud-metadata address, which is never a public page.",
      too_many: "Too many checks. Try again in a minute.",
    },
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(CHECK_SENTENCE_KEYS).map(([code, key]) => [code, PUBLIC_REPORT_LINKS_STRINGS.es[key]])),
    {
      ok: "✓ Funciona: esta dirección muestra solo la página de enlaces públicos.",
      not_listener: "✕ Esta dirección llega a algo distinto de la página de enlaces públicos, quizá tu panel. Haz que apunte solo a la página de enlaces: consulta la guía.",
      timeout: "✕ Sin respuesta en 5 segundos. Revisa la dirección y que el servicio de delante esté funcionando.",
      tls_error: "✕ Falló la conexión segura (un problema de certificado o de HTTPS).",
      refused: "✕ Se rechazó la conexión. Revisa que el servicio de delante esté funcionando.",
      forbidden_target: "✕ Crow no comprobará esta dirección: lleva a una dirección local de enlace o de metadatos de la nube, que nunca es una página pública.",
      too_many: "Demasiadas comprobaciones. Inténtalo de nuevo en un minuto.",
    },
  );
});