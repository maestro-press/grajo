/**
 * Regression: tapping an artifact tile on the Make page (/dashboard/make) used to
 * show "Refused: this request came from another site." on the owner's phone.
 *
 * The refusal is the 403 from `GET /dashboard/make/open/:kind/:ref`
 * (servers/gateway/dashboard/index.js) when `isSameOriginNavigation`
 * (servers/gateway/dashboard/same-origin.js) says no: it needs a top-level
 * document navigation (Sec-Fetch-Dest: document) AND a same-origin request
 * (Sec-Fetch-Site: same-origin | none, Origin absent or ours).
 *
 * The real cause was Crow's own service worker. `servers/gateway/public/sw.js`
 * answered every `/dashboard/*` request with `respondWith(fetch(e.request))` —
 * navigations included. When a worker re-fetches a navigation, Chrome writes
 * `Sec-Fetch-Dest: empty` on it (it is a worker fetch, not the browser's own
 * navigation), so a dest-must-be-`document` gate refused a real click. Only a
 * tab's FIRST load — before the worker controlled it — arrived as `document`.
 *
 * The fix, both halves:
 *   - the worker answers no dashboard navigation at all (`if (e.request.mode ===
 *     "navigate") return;` before its respondWith), so the browser performs every
 *     dashboard navigation natively and the route sees `document` again — a
 *     click, `location.href` and `Page.navigate` alike. Its cache version is
 *     bumped so browsers install it (it already skips waiting and claims tabs).
 *   - the gate stays STRICT (`dest: document`). Under a re-fetching worker a
 *     same-origin `<iframe src="/dashboard/make/open/…">` (and `<a download>`)
 *     also arrives as navigate/empty, so accepting `empty` would let injected
 *     HTML mark tiles seen or mint an SSO ticket.
 *   - tiles and every other link to the open route (and to /dashboard/sso/launch)
 *     carry `data-turbo="false"`, so the click is an ordinary navigation and no
 *     prefetch is fired at a GET with a side effect.
 *
 * Workspace (.docx) tiles carry target="_blank", so the browser makes a document
 * navigation there either way. This test records exactly what the route receives
 * in each flow and always prints it.
 *
 * The REAL dashboard router is mounted over a scratch CROW_DATA_DIR, /sw.js is
 * served exactly as the gateway serves it (public dir, no-cache), one
 * owner-made artifact row is seeded, and a private headless Chrome drives the
 * page at 390x844 with touch emulation and at 1280x800 with a hover-then-click
 * mouse. The tap/click tests first wait for Crow's worker to CONTROL the tab
 * (reloading once if the first load only registered it), so they exercise the
 * worker that broke this.
 *
 * The two tile tests assert the final page is the artifact viewer (not the
 * refusal), that exactly ONE make/open request was made per tap, that it
 * carried `Sec-Fetch-Dest: document` (the fix: the worker did not re-fetch it),
 * and that none of them was a fetch (mode cors) or a speculative load (prefetch
 * purpose).
 *
 * Two controls (A: CDP Page.navigate; B: a plain `data-turbo="false"` anchor
 * click) follow the SAME URL as an ordinary document navigation, so the report
 * can separate "the route is wrong" from "the request's shape is wrong".
 *
 * An injected same-origin `<iframe src="…/make/open/…">` is refused 403 with
 * `Sec-Fetch-Dest: iframe` and marks nothing seen (the gate is still strict).
 *
 * And one more: a prefetch-shaped request to make/open (fetch from page JS with
 * `X-Sec-Purpose: prefetch`, the shape Turbo sent) must STILL be refused 403 —
 * the fix must not have opened the speculative path.
 *
 * Last, a control for the CAUSE: with a test-only worker that re-fetches
 * navigations (the OLD sw.js behaviour, this very file with the navigate guard
 * removed), the same click arrives as `empty` and is refused 403.
 *
 * Every test prints what the route received — `t.diagnostic` always, and the
 * same lines in the assertion message (a runner may drop diagnostics).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { startHeadlessChrome, findChrome } from "./fixtures/headless-chrome.mjs";
import { actAsServe, serveHeaders } from "./fixtures/serve-peer.mjs";
actAsServe(); // this process's HTTP client stands in for tailscaled (the Serve socket owner)

const dir = mkdtempSync(join(tmpdir(), "make-open-live-"));
process.env.CROW_DATA_DIR = dir;
const HOME = join(dir, "home");
process.env.CROW_HOME = HOME;
mkdirSync(HOME, { recursive: true });
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
writeFileSync(join(dir, "instance-id"), "instance-make-open-live");
const REPO = new URL("..", import.meta.url).pathname;

const ART = "art_openlive01"; // matches the route's ARTIFACT_ID_RE
const OPEN_PATH = `/dashboard/make/open/artifact/${ART}`;
const VIEWER_PATH = `/dashboard/artifacts/view/${ART}`;

/** Crow's real worker, as the gateway serves it (public dir, Cache-Control: no-cache). */
const SW_REAL = readFileSync(join(REPO, "servers/gateway/public/sw.js"), "utf8");
/** The SAME worker with the navigate guard removed: the OLD behaviour, for the control test. */
const SW_OLD = SW_REAL.replace('    if (e.request.mode === "navigate") return;\n', "");
/** Which worker /sw.js answers with. "real" until the control test switches it. */
let swVariant = "real";
let swVariantSeq = 0;

let server, base, chrome, db, browserVersion = null, chromeBin = null;

/** What the route actually received, in the order it received it. */
const seen = [];
/** The top-level page loads of /dashboard/make itself (the control for what THIS browser
 *  sends for a navigation the route does not gate on). */
const pageLoads = [];
let seq = 0;

const RECORDED = ["sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-purpose", "x-sec-purpose", "origin", "referer", "accept"];

/**
 * Mounted on the same app BEFORE the dashboard router: every request whose path
 * starts with /dashboard/make/open/ is recorded (method, path, the headers a
 * browser's network stack writes, and — on res "finish" — the status and
 * Location). Nothing is modified; next() is always called.
 */
function recordMakeOpen(req, res, next) {
  const path = String(req.originalUrl || req.url || "");
  if (!path.startsWith("/dashboard/make/open/")) {
    if (path === "/dashboard/make" && pageLoads.length < 6) {
      const h = {};
      for (const k of RECORDED) if (req.headers[k] !== undefined) h[k] = String(req.headers[k]);
      pageLoads.push({ method: req.method, path, headers: h });
    }
    return next();
  }
  const headers = {};
  for (const k of RECORDED) if (req.headers[k] !== undefined) headers[k] = String(req.headers[k]);
  for (const k of Object.keys(req.headers)) if (/^(x-)?turbo-/.test(k)) headers[k] = String(req.headers[k]);
  if (req.headers.cookie) headers.cookie = "present"; // the session is not the point; its presence is
  const row = { n: ++seq, method: req.method, path, httpVersion: req.httpVersion, headers, status: null, location: null };
  res.on("finish", () => {
    row.status = res.statusCode;
    const loc = res.getHeader("location");
    row.location = loc == null ? null : String(loc);
    row.contentType = res.getHeader("content-type") == null ? null : String(res.getHeader("content-type"));
  });
  seen.push(row);
  next();
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { hashToken } = await import("../servers/gateway/dashboard/auth.js");
  const c = new Database(join(dir, "crow.db"));
  c.prepare("INSERT INTO project_spaces (slug, name, type, status) VALUES ('garden','Garden','general','active')").run();
  c.prepare("INSERT INTO oauth_tokens (token, token_type, client_id, expires_at, created_at) VALUES (?, 'access', 'dashboard', datetime('now','+1 day'), '2026-06-01 00:00:00')").run(hashToken("new-sess"));
  c.close();

  const { createDbClient } = await import("../servers/db.js");
  const { writeSetting } = await import("../servers/gateway/dashboard/settings/registry.js");
  const settings = createDbClient();
  await writeSetting(settings, "shell_since", "2026-01-01 00:00:00");
  settings.close();

  // The Make listing only asks the artifacts source when the bundle is installed
  // (make/sources.js installedBundle): installed.json + a manifest in CROW_HOME.
  writeFileSync(join(HOME, "installed.json"), JSON.stringify([{ id: "artifacts" }]));
  mkdirSync(join(HOME, "bundles", "artifacts"), { recursive: true });
  writeFileSync(join(HOME, "bundles", "artifacts", "manifest.json"), JSON.stringify({ id: "artifacts", version: "0.0.0" }));

  // One owner-made artifact, current version 1 — the tile the test taps.
  db = createDbClient();
  const { initArtifactsTables } = await import("../bundles/artifacts/server/init-tables.js");
  await initArtifactsTables(db);
  await db.execute({
    sql: "INSERT INTO artifacts (id,title,type,current_version,received,title_tainted,updated_at) VALUES (?,?,?,1,0,0,datetime('now','-1 minutes'))",
    args: [ART, "Garden plan", "page"],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,size,content_hash,made_by,untrusted_input)
          VALUES (?,1,'current','[]',1,?,'user',0)`, // made_by: owner-made ('user')
    args: [ART, "a".repeat(64)],
  });
  db.close();

  const { default: dashboardRouter } = await import("../servers/gateway/dashboard/index.js");
  const { default: express } = await import("express");
  const app = express();
  app.use(recordMakeOpen);
  // /sw.js exactly as servers/gateway/index.js serves it: the public dir's
  // static mount, with Cache-Control: no-cache so the browser re-checks the
  // worker on every dashboard load. The dashboard pages register it themselves
  // (layoutTailJs, servers/gateway/dashboard/shared/layout.js), so a tab that has
  // loaded once runs under the worker — which is what broke the tap. `swVariant`
  // swaps in the OLD (re-fetching) worker for the last control test; each answer
  // carries a fresh comment so the browser sees changed bytes and installs it.
  app.get("/sw.js", (req, res) => {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    if (swVariant !== "old") return res.end(SW_REAL);
    res.end(SW_OLD + `\n// control variant ${++swVariantSeq}\n`);
  });
  app.use(express.static(new URL("../servers/gateway/public", import.meta.url).pathname));
  app.use(dashboardRouter((req, res, next) => next()));
  // A stand-in for the artifacts bundle's viewer page (its own router is not
  // mounted here): where openMakeItem redirects is all this test needs.
  app.get(VIEWER_PATH, (req, res) => res.type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Artifact</title></head><body><h1 class="content-header">ARTIFACT VIEWER ${ART}</h1><p>from=${String(req.query.from || "")}</p></body></html>`));
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  base = "http://127.0.0.1:" + server.address().port;
  chrome = await startHeadlessChrome();
  chromeBin = findChrome() || "(external CROW_CDP_URL)";
  if (chrome) {
    try { browserVersion = (await (await fetch(chrome.cdp + "/json/version")).json()).Browser || null; } catch { /* only a label */ }
  }
});

after(async () => {
  server?.closeAllConnections?.();
  server?.close();
  if (chrome) await chrome.close();
  rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TWO_FRAMES = "new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(1);});});})";
const READY = "!!window.Turbo && document.readyState === 'complete' && !!document.querySelector('.content-header') && !document.documentElement.hasAttribute('aria-busy')";
const STATE = `({ href: location.href, ready: document.readyState, busy: document.documentElement.hasAttribute('aria-busy'),
  text: ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 400),
  hasMakeGrid: !!document.querySelector('.mk-grid'), hasTurbo: !!window.Turbo })`;

/** A tab at a viewport, signed in, sending the headers Tailscale Serve sets. */
async function open(path, { width = 390, height = 844, touch = false } = {}) {
  const t = await (await fetch(chrome.cdp + "/json/new?about:blank", { method: "PUT" })).json();
  const { default: WebSocket } = await import("ws");
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mine = ++id;
    const on = (raw) => { const m = JSON.parse(raw); if (m.id !== mine) return; ws.off("message", on); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result || {}); };
    ws.on("message", on); ws.send(JSON.stringify({ id: mine, method, params }));
  });
  const ev = async (expression) => {
    const o = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (o.exceptionDetails) throw new Error("page threw: " + JSON.stringify(o.exceptionDetails));
    return o.result.value;
  };
  const errors = [];
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.method === "Runtime.exceptionThrown") errors.push((m.params.exceptionDetails.exception || {}).description || m.params.exceptionDetails.text);
  });
  const until = async (expression, what, ms = 10000) => {
    const end = Date.now() + ms;
    for (;;) {
      let v = null;
      try { v = await ev(expression); } catch { /* mid-navigation */ }
      if (v) return v;
      if (Date.now() > end) {
        let where = "";
        try { where = await ev("location.href"); } catch {}
        throw new Error("timed out waiting for " + what + " at " + where + (errors.length ? "; page errors: " + errors.slice(-5).join(" | ") : ""));
      }
      await sleep(80);
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.clearBrowserCookies");
  await send("Network.setExtraHTTPHeaders", { headers: serveHeaders("operator@example.com") });
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: touch });
  if (touch) {
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
  }
  for (const ck of [{ name: "crow_session", value: "new-sess" }, { name: "crow_csrf", value: "tok" }]) await send("Network.setCookie", { ...ck, url: base, path: "/" });
  await send("Page.navigate", { url: base + path });
  await until(READY, "the page");
  await ev(TWO_FRAMES);
  const center = async (sel) => ev(`(function(){ var e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; var b=e.getBoundingClientRect(); return {x:b.left+b.width/2,y:b.top+b.height/2,w:b.width,h:b.height}; })()`);
  /** A person on a phone: one tap (gesture → mouseenter prefetch + click). */
  const tap = async (sel) => {
    const p = await center(sel);
    assert.ok(p, "no element " + sel);
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: p.x, y: p.y, radiusX: 12, radiusY: 12, force: 1, id: 1 }] });
    await sleep(60);
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return p;
  };
  /** A person on a desktop: hover (mouseenter → Turbo prefetch after 100 ms), then click. */
  const hoverThenClick = async (sel) => {
    const p = await center(sel);
    assert.ok(p, "no element " + sel);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, button: "none" });
    await sleep(320); // longer than Turbo's PREFETCH_DELAY (100 ms)
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    return p;
  };
  /** A plain mouse click with no dwell (touch had no effect, or as a control). */
  const click = async (sel) => {
    const p = await center(sel);
    assert.ok(p, "no element " + sel);
    for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: "left", clickCount: 1 });
    return p;
  };
  const state = async () => { try { return await ev(STATE); } catch { return null; } };
  /** The tab's controlling worker's script URL, or null (no worker / not yet claimed). */
  const controller = async () => {
    try {
      return await ev(`(function(){ try { return navigator.serviceWorker && navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : null; } catch (e) { return null; } })()`);
    } catch { return null; }
  };
  const waitController = async (ms) => {
    const end = Date.now() + ms;
    for (;;) {
      const url = await controller();
      if (url) return url;
      if (Date.now() > end) return null;
      await sleep(100);
    }
  };
  /**
   * Wait until Crow's own /sw.js CONTROLS this tab. The first load only registers
   * the worker; it activates (skipWaiting) and claims the open tab
   * (clients.claim), so the tap must run under it — that is the flow that used to
   * fail. One reload is allowed for a browser that installs on the next load.
   */
  const ensureWorker = async () => {
    const crowWorker = (url) => {
      if (url && !/\/sw\.js$/.test(url)) throw new Error("a worker controls the tab, but not Crow's /sw.js: " + url);
      return url;
    };
    let url = crowWorker(await waitController(5000));
    if (url) return "controlled on first load: " + url;
    await send("Page.reload");
    await until(READY, "the page after a reload (installing the worker)");
    await ev(TWO_FRAMES);
    url = crowWorker(await waitController(10000));
    if (!url) throw new Error("no service worker took control of " + (await ev("location.href")));
    return "controlled after one reload: " + url;
  };
  /**
   * Make the browser install whatever /sw.js answers with NOW (the control's old,
   * re-fetching worker) and wait until it has activated and claimed this tab.
   * `Registration.update()` re-fetches the script; each answer differs, so the
   * new worker installs, skipWaiting activates it and clients.claim re-points the
   * tab at it.
   */
  const updateWorker = async () => {
    const result = JSON.parse(await ev(`(async function(){
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) return JSON.stringify({ outcome: 'no-registration' });
      let installing = null;
      const activated = new Promise((resolve) => {
        reg.addEventListener('updatefound', () => {
          installing = reg.installing || reg.waiting;
          if (!installing) return resolve('no-installing');
          installing.addEventListener('statechange', () => { if (installing.state === 'activated') resolve('activated'); });
        });
        setTimeout(() => resolve('timeout'), 9000);
      });
      await reg.update();
      const outcome = await activated;
      return JSON.stringify({ outcome, state: installing ? installing.state : null,
        controller: navigator.serviceWorker.controller ? navigator.serviceWorker.controller.scriptURL : null });
    })()`));
    await sleep(300); // clients.claim lands just after the activate event
    return result;
  };
  /** Wait until the document moves off the Make page or shows the refusal; then let it settle. */
  const outcome = async (makeHref, ms = 8000) => {
    const end = Date.now() + ms;
    let last = await state();
    for (;;) {
      last = await state();
      if (last && (last.href !== makeHref || /Refused:/.test(last.text))) {
        await sleep(600); // a second hop (303 → viewer) or a render
        last = (await state()) || last;
        return last;
      }
      if (Date.now() > end) return last;
      await sleep(120);
    }
  };
  return { send, ev, until, state, outcome, tap, hoverThenClick, click, controller, ensureWorker, updateWorker, errors, close: async () => { ws.close(); await fetch(chrome.cdp + "/json/close/" + t.id).catch(() => {}); } };
}

const isRefusal = (s) => !!s && /^Refused: this request came from another site\.?/.test(s.text);

/** How the tap reached the page (a touch tap the emulator swallowed is retried once with a click). */
const inputNotes = [];

function report(t, label, extra) {
  t.diagnostic(`=== ${label} ===`);
  t.diagnostic(JSON.stringify(extra, null, 2));
}
/** One line per recorded request, for the assertion message (a runner may drop diagnostics). */
function dump() {
  const line = (r) => `${r.method} ${r.path}${r.status === null || r.status === undefined ? "" : " -> " + r.status}${r.location ? " Location: " + r.location : ""}\n  ${JSON.stringify(r.headers)}`;
  return `\nbrowser: ${browserVersion} (${chromeBin})\ninput: ${inputNotes.join("; ") || "(primary)"}`
    + `\n/dashboard/make page loads:\n` + (pageLoads.length ? pageLoads.map(line).join("\n") : "(none)")
    + "\nrecorded requests:\n" + (seen.length ? seen.map((r) => `#${r.n} ` + line(r)).join("\n") : "(none)");
}

/** The make/open requests recorded so far, in order. */
const makeOpenRequests = () => seen.filter((r) => String(r.path || "").startsWith("/dashboard/make/open/"));

/**
 * The seeded artifact's shell_items row, or null. That row is where "seen"
 * lives (markSeen, servers/shared/shell-items.js), so a refused request that
 * did not get past the gate leaves seen_at NULL.
 */
function seenRow() {
  const c = new Database(join(dir, "crow.db"), { readonly: true });
  try {
    return c.prepare("SELECT item_kind, item_ref, seen_version, seen_at FROM shell_items WHERE item_kind='artifact' AND item_ref=?").get(ART) || null;
  } finally { c.close(); }
}

/** Every purpose header of a recorded request, joined (Sec-Purpose / X-Sec-Purpose / Purpose). */
const purposeOf = (r) => [r.headers["sec-purpose"], r.headers["x-sec-purpose"], r.headers.purpose]
  .filter((v) => v != null && v !== "").join(" ");

/**
 * No make/open request may be a Turbo-ish fetch (`Sec-Fetch-Mode: cors`) or a
 * speculative load (a prefetch/prerender purpose): the route has a side effect,
 * so a hover prefetch and a fetch() visit must both be gone from the flow.
 * Returns the recorded make/open rows.
 */
function assertNoFetchOrPrefetch(tag) {
  const rows = makeOpenRequests();
  for (const r of rows) {
    assert.equal(/prefetch|prerender/i.test(purposeOf(r)), false,
      `${tag}: a make/open request carried a prefetch purpose (${JSON.stringify(r.headers)})${dump()}`);
    assert.notEqual(String(r.headers["sec-fetch-mode"] || "").toLowerCase(), "cors",
      `${tag}: a make/open request was a fetch(), not a navigation (${JSON.stringify(r.headers)})${dump()}`);
  }
  return rows;
}

test("phone 390x844, touch tap on the artifact tile opens the artifact — under Crow's service worker", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 390, height: 844, touch: true });
  let make = null, final = null, workerNote = null;
  try {
    // The tap must run in a tab CONTROLLED by Crow's worker: that is the flow
    // that used to send dest `empty` (the worker re-fetched the navigation).
    workerNote = await p.ensureWorker();
    await p.until("document.querySelectorAll('.mk-grid .mk-cell[data-mk-kind=\"artifact\"]').length === 1", "the artifact tile");
    assert.equal(await p.ev(`document.querySelector('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile').getAttribute('href')`), OPEN_PATH, "the tile links to the open route");
    assert.equal(await p.ev(`document.querySelector('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile').getAttribute('data-turbo')`), "false",
      "the tile opts out of Turbo Drive, so the tap is a real navigation");
    make = await p.state();
    await p.tap('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile');
    inputNotes.push("touch tap (Input.dispatchTouchEvent, touch emulation on, 390x844)");
    final = await p.outcome(make.href);
    // A touch tap the emulator swallowed gets one mouse click, so the recorded
    // requests still show what the route saw (input says which).
    if (final && final.href === make.href && !isRefusal(final) && seen.length === 0) {
      inputNotes.push("the touch tap produced no request and no navigation; retried once with a mouse click");
      await p.click('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile');
      final = await p.outcome(make.href);
    }
    assert.ok(final, "the page answered");
    assert.equal(isRefusal(final), false, `the refusal page must not be shown (got: ${final.text.slice(0, 120)} at ${final.href})${dump()}`);
    assert.match(final.href, /\/dashboard\/artifacts\/view\/art_/, "the final document is the artifact viewer" + dump());
    assert.doesNotMatch(final.href, /\/dashboard\/make\/open\//, "the make/open route is a redirect, never the document" + dump());
    assert.match(final.text, /ARTIFACT VIEWER /, "the viewer's own content is what rendered" + dump());
    // Exactly one make/open request per tap, and none of them a fetch or a prefetch.
    const rows = assertNoFetchOrPrefetch("phone touch tap");
    assert.equal(rows.length, 1, "exactly one make/open request per tap" + dump());
    assert.equal(String(rows[0].headers["sec-fetch-dest"] || "").toLowerCase(), "document",
      "the worker left the navigation to the browser: its dest is document, not empty" + dump());
    assert.equal(rows[0].status, 303, "the one request was the redirect to the viewer" + dump());
    assert.match(String(rows[0].location || ""), /\/dashboard\/artifacts\/view\/art_/, "it redirected to the viewer" + dump());
  } finally {
    report(t, "phone 390x844 touch (worker active)", {
      browser: browserVersion, chrome: chromeBin, pageLoads: pageLoads.slice(), input: inputNotes.slice(), worker: workerNote,
      viewport: "390x844 touch", made: make && make.href, requests: seen.slice(),
      final: final && { href: final.href, text: final.text, hasMakeGrid: final.hasMakeGrid, busy: final.busy },
      pageErrors: p.errors,
    });
    await p.close();
  }
});

test("desktop 1280x800, hover then click on the artifact tile opens the artifact — under Crow's service worker", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 1280, height: 800 });
  let make = null, final = null, workerNote = null;
  try {
    workerNote = await p.ensureWorker();
    await p.until("document.querySelectorAll('.mk-grid .mk-cell[data-mk-kind=\"artifact\"]').length === 1", "the artifact tile");
    assert.equal(await p.ev(`document.querySelector('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile').getAttribute('href')`), OPEN_PATH, "the tile links to the open route");
    assert.equal(await p.ev(`document.querySelector('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile').getAttribute('data-turbo')`), "false",
      "the tile opts out of Turbo Drive: no hover prefetch, no fetch visit");
    make = await p.state();
    await p.hoverThenClick('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile');
    inputNotes.push("mouse hover (mouseMoved) + 320 ms dwell + left click, 1280x800");
    final = await p.outcome(make.href);
    assert.ok(final, "the page answered");
    assert.equal(isRefusal(final), false, `the refusal page must not be shown (got: ${final.text.slice(0, 120)} at ${final.href})${dump()}`);
    assert.match(final.href, /\/dashboard\/artifacts\/view\/art_/, "the final document is the artifact viewer" + dump());
    assert.doesNotMatch(final.href, /\/dashboard\/make\/open\//, "the make/open route is a redirect, never the document" + dump());
    assert.match(final.text, /ARTIFACT VIEWER /, "the viewer's own content is what rendered" + dump());
    // The 320 ms dwell used to fire Turbo's hover prefetch: nothing may be fetched
    // now, and the one click makes exactly one make/open request.
    const rows = assertNoFetchOrPrefetch("desktop hover + click");
    assert.equal(rows.length, 1, "exactly one make/open request per click (no hover prefetch)" + dump());
    assert.equal(String(rows[0].headers["sec-fetch-dest"] || "").toLowerCase(), "document",
      "the worker left the navigation to the browser: its dest is document, not empty" + dump());
    assert.equal(rows[0].status, 303, "the one request was the redirect to the viewer" + dump());
    assert.match(String(rows[0].location || ""), /\/dashboard\/artifacts\/view\/art_/, "it redirected to the viewer" + dump());
  } finally {
    report(t, "desktop 1280x800 hover + click (worker active)", {
      browser: browserVersion, chrome: chromeBin, pageLoads: pageLoads.slice(), input: inputNotes.slice(), worker: workerNote,
      viewport: "1280x800 mouse", made: make && make.href, requests: seen.slice(),
      final: final && { href: final.href, text: final.text, hasMakeGrid: final.hasMakeGrid, busy: final.busy },
      pageErrors: p.errors,
    });
    await p.close();
  }
});

/**
 * Control A, for the report: the SAME URL reached as a browser-initiated document
 * navigation (CDP Page.navigate), not a Turbo fetch.
 */
test("control A: a browser navigation to the same open URL redirects to the viewer", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 390, height: 844, touch: true });
  let final = null;
  try {
    await p.send("Page.navigate", { url: base + OPEN_PATH });
    const end = Date.now() + 8000;
    for (;;) {
      const s = await p.state();
      if (s && s.ready === "complete" && /ARTIFACT VIEWER|Refused:/.test(s.text)) { final = s; break; }
      if (Date.now() > end) { final = s; break; }
      await sleep(120);
    }
    assert.ok(final, "the page answered");
    assert.equal(isRefusal(final), false, "a document navigation is not refused" + dump());
    assert.match(final.href, /\/dashboard\/artifacts\/view\/art_/, "it redirects to the viewer" + dump());
  } finally {
    report(t, "control A: browser navigation to " + OPEN_PATH, {
      browser: browserVersion, chrome: chromeBin, pageLoads: pageLoads.slice(),
      requests: seen.slice(),
      final: final && { href: final.href, text: final.text },
      pageErrors: p.errors,
    });
    await p.close();
  }
});

/**
 * Control B, for the report: the same URL followed as a REAL link click the Turbo
 * interceptor lets through (`data-turbo="false"`) — the shape Workspace tiles get
 * for free from target="_blank".
 */
test("control B: a plain (data-turbo=false) anchor click on the open URL redirects to the viewer", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 1280, height: 800 });
  let final = null;
  try {
    await p.until("document.querySelectorAll('.mk-grid .mk-cell').length >= 1", "the tiles");
    await p.ev(`(function(){ var a=document.createElement('a'); a.id='mk-probe'; a.href=${JSON.stringify(OPEN_PATH)};
      a.setAttribute('data-turbo','false'); a.textContent='probe';
      a.style.cssText='position:fixed;left:0;top:0;z-index:2147483647;display:block;padding:24px;background:#fff;color:#000';
      document.body.appendChild(a); return true; })()`);
    // A trusted-enough activation of that plain link (Turbo sees data-turbo="false" and stands aside).
    await p.ev("document.getElementById('mk-probe').click(); true");
    const end = Date.now() + 8000;
    for (;;) {
      const s = await p.state();
      if (s && s.ready === "complete" && /ARTIFACT VIEWER|Refused:/.test(s.text)) { final = s; break; }
      if (Date.now() > end) { final = s; break; }
      await sleep(120);
    }
    assert.ok(final, "the page answered");
    assert.equal(isRefusal(final), false, "a plain link click is a document navigation and is not refused" + dump());
    assert.match(final.href, /\/dashboard\/artifacts\/view\/art_/, "it redirects to the viewer" + dump());
  } finally {
    report(t, "control B: plain anchor click to " + OPEN_PATH, {
      browser: browserVersion, chrome: chromeBin, pageLoads: pageLoads.slice(),
      requests: seen.slice(),
      final: final && { href: final.href, text: final.text },
      pageErrors: p.errors,
    });
    await p.close();
  }
});

/**
 * The gate is still strict, and stays strict under the worker: a same-origin
 * `<iframe src="/dashboard/make/open/…">` injected into the Make page (what an
 * untrusted markdown reply could render) is a navigate/`iframe` request — the
 * worker leaves every dashboard navigation to the browser, so its dest is the
 * browser's own `iframe` — and it is refused 403, marks nothing seen, and does
 * not move the tab. Under the OLD worker this same iframe arrived as `empty`,
 * which is why `empty` can never be accepted.
 */
test("under the worker, an injected same-origin iframe to the open route is refused 403 and marks nothing seen", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 1280, height: 800 });
  let workerNote = null, iframeText = null, make = null, final = null, row = null;
  try {
    workerNote = await p.ensureWorker();
    await p.until("document.querySelectorAll('.mk-grid .mk-cell[data-mk-kind=\"artifact\"]').length === 1", "the artifact tile");
    make = await p.state();
    // Give the artifact its shell_items row (the route SKIPS an artifact with no
    // row), so "nothing was marked seen" is observable rather than vacuous. The
    // listing may already have filed the row, so insert-or-reset instead of insert.
    const c = new Database(join(dir, "crow.db"));
    c.prepare(`INSERT INTO shell_items (item_kind, item_ref, set_by) VALUES ('artifact', ?, 'origin')
               ON CONFLICT (item_kind, item_ref) DO NOTHING`).run(ART);
    c.prepare(`UPDATE shell_items SET seen_version = NULL, seen_at = NULL
                WHERE item_kind = 'artifact' AND item_ref = ?`).run(ART);
    c.close();
    assert.equal(seenRow()?.seen_at ?? null, null, "the tile starts unseen" + dump());
    await p.ev(`(function(){ var f=document.createElement('iframe'); f.id='mk-inject';
      f.src=${JSON.stringify(OPEN_PATH)}; f.style.cssText='width:300px;height:120px;border:2px solid red';
      document.body.appendChild(f); return true; })()`);
    const end = Date.now() + 8000;
    for (;;) {
      row = makeOpenRequests().find((r) => String(r.headers["sec-fetch-dest"] || "").toLowerCase() === "iframe") || makeOpenRequests()[0] || null;
      if (row && row.status !== null) break;
      if (Date.now() > end) break;
      await sleep(100);
    }
    final = await p.state();
    try {
      iframeText = await p.ev(`(function(){ try { var d=document.getElementById('mk-inject').contentDocument; return d && d.body ? d.body.innerText.replace(/\\s+/g,' ').trim().slice(0,120) : null; } catch (e) { return null; } })()`);
    } catch { iframeText = null; }
    assert.ok(row, "the iframe request reached the route" + dump());
    assert.equal(String(row.headers["sec-fetch-dest"] || "").toLowerCase(), "iframe", "recorded dest is iframe" + dump());
    assert.equal(row.status, 403, "an iframe navigation is refused 403" + dump());
    assert.ok(!row.location, "no redirect to a viewer" + dump());
    assert.equal(seenRow()?.seen_at ?? null, null, "the refused iframe marked nothing seen" + dump());
    assert.equal(final.href, make.href, "the tab itself did not navigate" + dump());
    assert.doesNotMatch(final.text, /Refused:/, "no refusal page in the tab itself" + dump());
    // A touch of input on the report: the refusal is what the frame shows too.
    if (iframeText) assert.match(iframeText, /Refused: this request came from another site\./, "the frame rendered the refusal");
  } finally {
    report(t, "injected iframe to " + OPEN_PATH + " (worker active)", {
      browser: browserVersion, chrome: chromeBin, worker: workerNote, iframeText,
      requests: seen.slice(),
      final: final && { href: final.href, text: final.text },
      pageErrors: p.errors,
    });
    await p.close();
  }
});

/**
 * The fix must not have opened the speculative path. A prefetch-shaped request to
 * the side-effecting GET — `fetch()` from page JS carrying `X-Sec-Purpose:
 * prefetch`, the exact header Turbo's hover prefetch sent — is still refused 403,
 * as are the modern (`Sec-Purpose`) and legacy (`Purpose`) spellings a script CAN
 * set. A plain same-origin `fetch()` (mode cors) stays refused too: it is not a
 * navigation.
 */
test("a prefetch-shaped request to make/open is still refused (403)", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 1280, height: 800 });
  let result = null, make = null;
  try {
    make = await p.state();
    result = await p.ev(`(async function(){
      var shapes = [
        ['turbo hover prefetch (X-Sec-Purpose)', { headers: { 'X-Sec-Purpose': 'prefetch' } }],
        ['legacy (Purpose)', { headers: { 'Purpose': 'prefetch' } }],
        ['plain fetch, no purpose', { headers: {} }],
      ];
      var out = [];
      for (var i = 0; i < shapes.length; i++) {
        var r = await fetch(${JSON.stringify(OPEN_PATH)}, shapes[i][1]);
        var text = '';
        try { text = (await r.text()).slice(0, 120); } catch (e) { text = ''; }
        out.push({ label: shapes[i][0], status: r.status, text: text });
      }
      return out;
    })()`);
    assert.ok(Array.isArray(result) && result.length === 3, "the three shapes answered" + dump());
    for (const r of result) {
      assert.equal(r.status, 403, `${r.label} must be refused 403` + dump());
      assert.match(r.text, /Refused: this request came from another site\./, `${r.label}: the same refusal text` + dump());
    }
    // The point of the test: the prefetch header really reached the route (Chrome
    // does not strip X-Sec-Purpose), and it is not what decided — the request is
    // refused either way, because a fetch is never a navigation.
    const prefetched = seen.filter((r) => /prefetch/i.test(purposeOf(r)));
    assert.ok(prefetched.length >= 1, "the X-Sec-Purpose: prefetch header reached the route" + dump());
    for (const r of prefetched) assert.equal(r.status, 403, "a prefetch never fires this GET" + dump());
    for (const r of makeOpenRequests()) assert.equal(r.status, 403, `every fetch() shape was refused (${r.path})` + dump());
    // And nothing navigated.
    const after = await p.state();
    assert.equal(after.href, make.href, "a refused fetch leaves the page where it was" + dump());
  } finally {
    report(t, "prefetch-shaped requests to " + OPEN_PATH, {
      browser: browserVersion, chrome: chromeBin, input: inputNotes.slice(),
      results: result, requests: seen.slice(),
      final: make && { href: make.href },
      pageErrors: p.errors,
    });
    await p.close();
  }
});

/**
 * Control C, for the CAUSE: serve the OLD worker — this same sw.js with the
 * navigate guard removed, so the `/dashboard/` branch answers every navigation
 * with `respondWith(fetch(e.request))` — let the browser install it, and tap the
 * same tile. The re-fetched navigation arrives as `Sec-Fetch-Dest: empty` and
 * the strict gate refuses it 403: exactly what the owner saw. Without the sw.js
 * fix this is the shape every tap had.
 *
 * Last in the file on purpose: it leaves the browser running the control worker.
 */
test("control C: a worker that re-fetches navigations makes the tap arrive as dest empty, refused 403", async (t) => {
  if (!chrome) return t.skip("no headless Chrome");
  seen.length = 0;
  pageLoads.length = 0;
  inputNotes.length = 0;
  const p = await open("/dashboard/make", { width: 1280, height: 800 });
  let workerNote = null, update = null, make = null, final = null;
  try {
    workerNote = await p.ensureWorker();
    await p.until("document.querySelectorAll('.mk-grid .mk-cell[data-mk-kind=\"artifact\"]').length === 1", "the artifact tile");
    make = await p.state();
    // Now answer /sw.js with the OLD worker and make the browser install it.
    swVariant = "old";
    update = await p.updateWorker();
    if (update?.outcome !== "activated") {
      t.diagnostic("control C skipped: the browser did not install the control worker " + JSON.stringify(update));
      return t.skip("this browser did not install the control worker (" + JSON.stringify(update) + ")");
    }
    await p.click('.mk-grid .mk-cell[data-mk-kind="artifact"] .mk-tile');
    inputNotes.push("left click on the tile, tab controlled by the OLD (re-fetching) worker");
    final = await p.outcome(make.href);
    assert.ok(final, "the page answered" + dump());
    assert.equal(isRefusal(final), true, `the old worker's re-fetched navigation is refused (got: ${final.text.slice(0, 120)} at ${final.href})${dump()}`);
    const rows = makeOpenRequests();
    assert.equal(rows.length, 1, "exactly one make/open request per click" + dump());
    assert.equal(String(rows[0].headers["sec-fetch-dest"] || "").toLowerCase(), "empty",
      "the worker re-fetched the navigation, so the browser's own dest (document) is not what the route saw" + dump());
    assert.equal(rows[0].status, 403, "a dest the worker produced is refused 403" + dump());
  } finally {
    swVariant = "real";
    report(t, "control C: OLD worker, click on " + OPEN_PATH, {
      browser: browserVersion, chrome: chromeBin, worker: workerNote, update, input: inputNotes.slice(),
      requests: seen.slice(),
      final: final && { href: final.href, text: final.text },
      pageErrors: p.errors,
    });
    await p.close();
  }
});