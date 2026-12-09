/**
 * 116 R2 — a contained bot cannot make the public blog serve its own text, and the proofs this repo
 * can actually run.
 *
 * The seal (`servers/shared/blog-publish-seal.js`) holds the instance key and writes the two host
 * ledgers in `<CROW_HOME>/secrets`. A contained bot has crow.db read-write but no secrets directory
 * and no key, so four separate things have to be true, and each is pinned here:
 *
 *   (a) NO BOT-REACHABLE FILE reaches the seal module — the walk starts at every stdio server the bot
 *       catalog can emit, every bundle's `server/` and `scripts/pi-bots/**`, and follows the static
 *       import graph. Bot-loadable code takes `servers/shared/blog-publish-seam.js` (which imports
 *       nothing), never the key-holding module.
 *   (b) the seam is FIRST-WINS: once the host has installed its seal, a later installer in the same
 *       process cannot replace it. (Stated limit: `clearBlogPublishSeal()` is the test seam and the
 *       real defence is (a) plus the fact that a bot's process holds no key.)
 *   (c) the contain plan (`scripts/pi-bots/pi_contain.mjs`) never binds `<CROW_HOME>/secrets` — the
 *       directory both ledgers live in — in ANY mode, and refuses a policy path that names it.
 *   (d) a ledger a bot FORGED (a well-shaped record whose MAC it could not compute) serves nothing:
 *       not a post, not a feed line, not a chart, not a figure, not media — and a forged settings
 *       record renders the code defaults.
 *
 * Everything runs on a scratch CROW_HOME and data dir; nothing here touches ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import http from "node:http";
import express from "express";

import { CORE_SERVERS, CONDITIONAL_SERVERS } from "../scripts/server-registry.js";
import { buildContainPlan, ContainRefused } from "../scripts/pi-bots/pi_contain.mjs";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "blog-publish-seal-contain-"));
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

const SECRETS = join(CROW_HOME, "secrets");
const SEALS_FILE = join(SECRETS, "blog-publish-seals.json");
const SETTINGS_SEAL_FILE = join(SECRETS, "blog-settings-seal.json");

// ─── (a) no bot-reachable chain reaches the seal module ─────────────────────

/** Every regular code file under `dir`, recursively (no symlinks followed). */
function walkCode(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walkCode(p, out);
    else if (e.isFile() && /\.(?:js|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Every file a bot can execute or import: the stdio server trees, bundle servers, the engine. */
function botReachableFiles() {
  const files = new Set();
  for (const spec of [...CORE_SERVERS, ...CONDITIONAL_SERVERS]) {
    const entry = Array.isArray(spec.args) ? spec.args[0] : null;
    if (typeof entry !== "string" || !entry) continue;
    for (const f of walkCode(resolve(ROOT, dirname(entry)))) files.add(f);
  }
  for (const b of readdirSync(join(ROOT, "bundles"), { withFileTypes: true })) {
    if (!b.isDirectory()) continue;
    for (const f of walkCode(join(ROOT, "bundles", b.name, "server"))) files.add(f);
  }
  for (const f of walkCode(join(ROOT, "scripts", "pi-bots"))) files.add(f);
  return [...files];
}

/** The static import specifiers of a source file (relative, app-rooted, literal dynamic, require). */
function importSpecifiers(src) {
  const out = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bappImport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(src)) !== null) out.push(m[1]);
  }
  return out;
}

/** The repo file a specifier names, or null (a bare package name is outside this repo). */
function resolveTarget(spec, file) {
  const clean = String(spec || "").split("?")[0];
  if (!clean) return null;
  let abs;
  if (clean.startsWith(".")) abs = resolve(dirname(file), clean);
  else if (clean.startsWith("/")) abs = clean;
  else if (/^(?:servers|bundles|scripts|src)\//.test(clean)) abs = resolve(ROOT, clean);
  else return null;
  for (const candidate of [abs, abs + ".js", abs + ".mjs", abs + ".cjs", join(abs, "index.js")]) {
    if (candidate !== ROOT && !candidate.startsWith(ROOT + sep)) continue;
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* next shape */ }
  }
  return null;
}

test("(a) no bot-reachable chain reaches blog-publish-seal.js, in any mode", () => {
  const guarded = resolve(ROOT, "servers/shared/blog-publish-seal.js");
  const starts = botReachableFiles();
  assert.ok(starts.length > 100, `the derived set is the real tree (${starts.length} files)`);

  const violations = [];
  const seen = new Set();
  const queue = starts.map((file) => ({ file, chain: [relative(ROOT, file)] }));
  while (queue.length > 0) {
    const { file, chain } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    let src;
    try { src = readFileSync(file, "utf8"); } catch { continue; }
    for (const spec of importSpecifiers(src)) {
      const target = resolveTarget(spec, file);
      if (target === guarded) violations.push([...chain, spec].join(" -> "));
      if (target && !seen.has(target)) queue.push({ file: target, chain: [...chain, relative(ROOT, target)] });
    }
  }
  assert.deepEqual(violations, [],
    "bot-reachable code reaches the seal only through servers/shared/blog-publish-seam.js: " + violations.join(" | "));

  // The seam itself is the one door: it imports NOTHING, so it cannot be a chain to the key.
  const seam = readFileSync(resolve(ROOT, "servers/shared/blog-publish-seam.js"), "utf8");
  assert.equal(/^\s*import\s/m.test(seam), false, "servers/shared/blog-publish-seam.js imports nothing");

  // The core blog server — the bot-reachable one — takes the seam, never the key module.
  const blogServer = readFileSync(resolve(ROOT, "servers/blog/server.js"), "utf8");
  assert.match(blogServer, /from "\.\.\/shared\/blog-publish-seam\.js"/);
  assert.doesNotMatch(blogServer, /blog-publish-seal\.js/);

  // And every file that DOES import the seal is a host-side route or boot file, never a bot entry.
  // Only a real import specifier counts (the filename appears in comments in other modules).
  const importers = [];
  for (const file of walkCode(join(ROOT, "servers"))) {
    if (file === guarded) continue;
    const src = readFileSync(file, "utf8");
    if (importSpecifiers(src).some((spec) => resolveTarget(spec, file) === guarded)) {
      importers.push(relative(ROOT, file).split(sep).join("/"));
    }
  }
  assert.deepEqual(importers.sort(), [
    "servers/gateway/blog/held-posts.js",
    "servers/gateway/boot/blog-publish-era.js",
    "servers/gateway/index.js",
    "servers/gateway/routes/blog-embed-api.js",
    "servers/gateway/routes/blog-public.js",
    "servers/gateway/routes/songbook.js",
  ], "the seal's importers are the gateway's own public readers, its boot and its owner pages");
  for (const rel of importers) {
    assert.equal(starts.some((f) => f === resolve(ROOT, rel)), false, `${rel} is not bot-reachable`);
  }
  // The dashboard panel and the core blog server both take the SEAM, never the key module.
  for (const rel of ["servers/gateway/dashboard/panels/blog.js", "servers/blog/server.js"]) {
    const src = readFileSync(resolve(ROOT, rel), "utf8");
    assert.ok(importSpecifiers(src).some((spec) => /blog-publish-seam\.js$/.test(spec)), `${rel} takes the seam`);
    assert.equal(importSpecifiers(src).some((spec) => /blog-publish-seal\.js$/.test(spec)), false, `${rel} never imports the seal`);
  }
});

// ─── (b) first install wins ─────────────────────────────────────────────────

test("(b) once the host installed its seal, a second installer cannot replace it", async () => {
  const { ensureKey } = await import("../servers/shared/token-mac.js");
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const seal = await import("../servers/shared/blog-publish-seal.js");
  const seam = await import("../servers/shared/blog-publish-seam.js");
  assert.equal(seam.blogPublishSealInstalled(), true, "the host module installed its seal on import");

  // A later installer — a bot-loadable file calling the seam, or anything else in this process —
  // does not take the slot.
  const installed = seam.installBlogPublishSealImpl({
    seal: () => { throw new Error("a planted seal"); },
    withdraw: () => true,
    verify: () => ({ serve: true, reason: "planted" }),
    served: (rows) => rows,
    sealSettings: () => ({ generation: 1 }),
  });
  assert.equal(installed, false, "the second installer is refused");
  assert.equal(seam.verifyPublicPostSealed({ id: 1, slug: "x" }).reason, "pre-era",
    "the HOST sealing decision is still the one in the slot, not the planted 'serve everything'");
  assert.doesNotThrow(() => seal.sealPublicPost({ id: 1, slug: "a-post" }), "the host seal still seals");
});

// ─── (c) the contain plan never binds <CROW_HOME>/secrets ───────────────────

test("(c) no contain plan binds the secrets directory — where both ledgers and the key live", () => {
  const host = join(tmp, "host");
  const mk = (...p) => { const d = join(host, ...p); mkdirSync(d, { recursive: true }); return d; };
  const home = mk("alex");
  const crowHome = mk("alex", ".crow");
  const data = mk("alex", ".crow", "data");
  writeFileSync(join(data, "crow.db"), "");
  const secrets = mk("alex", ".crow", "secrets");
  writeFileSync(join(secrets, "token-hmac.key"), "k");
  writeFileSync(join(secrets, "blog-publish-seals.json"), "{}");
  writeFileSync(join(secrets, "blog-settings-seal.json"), "{}");
  const app = mk("crow");
  const node = mk(".nvm", "versions", "node", "v24.0.0");
  mk(node, "bin");
  const piLab = mk("pi-lab");
  const agent = mk(".pi", "agent");
  for (const d of ["pkg", "agents", "prompts", "bin"]) mkdirSync(join(agent, d), { recursive: true });
  const shadow = mk("shadow");
  const session = join(host, "sess");
  mkdirSync(session, { recursive: true });
  const workspace = mk("alex", ".crow", "data", "projects", "1", "workspace");
  const cache = join(crowHome, "bot-cache");
  mkdirSync(cache, { recursive: true });

  const base = (over = {}) => ({
    home,
    uid: 1000,
    nodeBin: join(node, "bin", "node"),
    cliPath: join(node, "bin", "node"),
    appRoot: app,
    piLabDir: piLab,
    piAgentDir: agent,
    shadowAgentDir: shadow,
    crowHome,
    dataDir: data,
    botCacheDir: cache,
    sessionDir: session,
    cwd: session,
    workspaceDir: workspace,
    workspacePin: workspace,
    writePaths: [],
    readPaths: [],
    mcpServers: [],
    systemDirs: ["/usr", "/etc"],
    ...over,
  });

  /** Every bind source/destination in a plan's argv. */
  const binds = (args) => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--bind" || args[i] === "--ro-bind" || args[i] === "--symlink") {
        out.push([args[i], args[i + 1], args[i + 2]]);
        i += 2;
      }
    }
    return out;
  };
  const touchesSecrets = (args) => binds(args).filter(([, src, dst]) =>
    String(src).startsWith(secrets) || String(dst || "").startsWith(secrets) || String(src) === crowHome || String(dst || "") === crowHome);

  for (const [label, plan] of [
    ["the default data-bound tier", buildContainPlan(base())],
    ["a no-database (core doors) tier", buildContainPlan(base({ noDb: true }))],
    ["a plan listing every path it can", buildContainPlan(base({
      writePaths: [workspace, join(crowHome, "bundles", "tasks")],
      readPaths: [app, join(crowHome, "bundles")],
      dataKeep: ["identity.json", "artifacts"],
      mcpServers: [{ command: join(node, "bin", "node"), args: [join(app, "servers", "blog", "index.js")], cwd: app }],
    }))],
  ]) {
    assert.deepEqual(touchesSecrets(plan.args), [], `${label}: no bind touches the Crow home or secrets/`);
    assert.ok(!plan.args.includes(secrets), `${label}: secrets/ is not even a mount destination`);
  }

  // A policy that NAMES secrets/ does not get a bind: a write path refuses the spawn outright, and a
  // read path is recorded as refused and left unbound.
  assert.throws(() => buildContainPlan(base({ writePaths: [secrets] })), ContainRefused,
    "a write path inside the secrets dir refuses the spawn");
  for (const plan of [
    buildContainPlan(base({ readPaths: [join(secrets, "blog-publish-seals.json")] })),
    buildContainPlan(base({ readPaths: [crowHome] })),
  ]) {
    assert.deepEqual(touchesSecrets(plan.args), [], "a refused path is never bound");
    assert.ok(plan.refused.length > 0, "and it is reported as refused");
  }
  assert.throws(() => buildContainPlan(base({ writePaths: [home] })), ContainRefused,
    "the whole home (an ancestor of the Crow home) refuses the spawn");
});

// ─── (d) a forged ledger serves nothing ────────────────────────────────────

test("(d) a bot-forged publish ledger and settings record serve nothing and render the defaults", async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: ROOT });
  const { createDbClient } = await import("../servers/db.js");
  const db = createDbClient(join(DATA, "crow.db"));
  const objects = new Map();
  let server;
  let base = "";
  try {
    // The rows a contained bot can write: a published+public post, public settings, a storage object.
    const post = Number((await db.execute({
      sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility, published_at)
            VALUES ('a-bot-post', 'A bot headline', 'A bot body.', 'x', 'published', 'public', datetime('now'))
            RETURNING id`,
    })).rows[0].id);
    await db.execute({
      sql: "INSERT INTO dashboard_settings (key, value) VALUES ('blog_title', 'A bot site title')",
    });
    objects.set("blog/bot.png", { bytes: Buffer.from("bot bytes"), mime: "image/png" });
    await db.execute({
      sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, bucket, reference_type)
            VALUES ('blog/bot.png', 'bot.png', 'image/png', 'crow-files', 'blog_post')`,
    });
    await db.execute({ sql: "UPDATE blog_posts SET content = '![x](/blog/media/blog/bot.png)' WHERE id = ?", args: [post] });

    // The forged records: well-shaped, LIVE, over the right digest — with a MAC the bot cannot compute.
    mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
    const { publicViewOf, publicViewDigest } = await import("../servers/blog/public-view.js");
    const row = (await db.execute({ sql: "SELECT * FROM blog_posts WHERE id = ?", args: [post] })).rows[0];
    writeFileSync(SEALS_FILE, JSON.stringify({
      v: 1,
      next: 1,
      posts: {
        [String(post)]: {
          generation: 1,
          state: "live",
          slug: "a-bot-post",
          view_digest: publicViewDigest(publicViewOf(row)),
          charts: [],
          mac: `h1.${"0".repeat(16)}.${"a".repeat(64)}`,
          at: new Date().toISOString(),
        },
      },
    }), { mode: 0o600 });
    writeFileSync(SETTINGS_SEAL_FILE, JSON.stringify({
      v: 1,
      generation: 1,
      digest: "0".repeat(64),
      mac: `h1.${"0".repeat(16)}.${"b".repeat(64)}`,
      at: new Date().toISOString(),
    }), { mode: 0o600 });

    // A forged SETTINGS record is a mismatch, not a grant: the page renders the code defaults.
    const { default: blogPublicRouter } = await import("../servers/gateway/routes/blog-public.js");
    const { blogEmbedApiRouter } = await import("../servers/gateway/routes/blog-embed-api.js");
    const storage = {
      async isAvailable() { return true; },
      async getObject(key) {
        const o = objects.get(key);
        if (!o) throw new Error("Object not found");
        return { stream: Readable.from([o.bytes]), stat: { size: o.bytes.length, metaData: { "content-type": o.mime } } };
      },
    };
    const app = express();
    app.use(express.json());
    app.use(blogEmbedApiRouter({ storage }));
    app.use(blogPublicRouter({ storage }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;

    const page = await fetch(`${base}/blog/a-bot-post`, { redirect: "manual" });
    assert.equal(page.status, 404, "a forged publish seal serves no post");
    const index = await (await fetch(`${base}/blog`)).text();
    assert.doesNotMatch(index, /A bot headline/, "and its title never appears on the index");
    assert.match(index, /Crow Blog/, "the settings default is rendered, not the bot's title");
    assert.doesNotMatch(index, /A bot site title/);
    const feed = await (await fetch(`${base}/blog/feed.xml`)).text();
    assert.doesNotMatch(feed, /A bot headline/);

    const media = await fetch(`${base}/blog/media/blog/bot.png`);
    assert.equal(media.status, 404, "media a forged post names is not served");

    // A forged seal on a case study's post grants no chart either.
    await db.executeMultiple(`
      CREATE TABLE IF NOT EXISTS data_case_studies (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT NOT NULL, description TEXT, blog_post_id INTEGER, display_order INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
      CREATE TABLE IF NOT EXISTS data_case_study_sections (id INTEGER PRIMARY KEY AUTOINCREMENT, case_study_id INTEGER NOT NULL, section_type TEXT NOT NULL, sort_order INTEGER DEFAULT 0, title TEXT, content TEXT, sql TEXT, config TEXT, caption TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    `);
    const cs = await db.execute({ sql: "INSERT INTO data_case_studies (title, blog_post_id) VALUES ('x', ?) RETURNING id", args: [post] });
    const section = await db.execute({
      sql: "INSERT INTO data_case_study_sections (case_study_id, section_type, title, sql, config) VALUES (?, 'chart', 'x', 'SELECT 1 AS n', '{}') RETURNING id",
      args: [Number(cs.rows[0].id)],
    });
    const sectionId = Number(section.rows[0].id);
    assert.equal((await fetch(`${base}/blog/api/chart/${sectionId}.json`)).status, 404);
    assert.equal((await fetch(`${base}/blog/api/chart/${sectionId}/data.json`)).status, 404);
    assert.equal((await fetch(`${base}/blog/api/geojson/${sectionId}.json`)).status, 404);
    assert.equal((await fetch(`${base}/blog/figures/${sectionId}-0123456789abcdef.png`)).status, 404);

    // The SAME rows with the ledger REMOVED are pre-era (an install that never reached the epoch), so
    // the refusal above really is the forged entry's doing, not a page that never serves anything.
    const forgedSeals = readFileSync(SEALS_FILE, "utf8");
    rmSync(SEALS_FILE, { force: true });
    const preEra = await fetch(`${base}/blog/a-bot-post`, { redirect: "manual" });
    assert.equal(preEra.status, 200, "with no ledger at all, a pre-era install serves the row as today");
    // Put the forged ledger back: the last test reads the file's placement and mode.
    writeFileSync(SEALS_FILE, forgedSeals, { mode: 0o600 });
  } finally {
    try { server?.close(); } catch { /* gone */ }
    db.close();
  }
});

// ─── nothing here leaves a writable host path reachable ────────────────────

test("the ledgers are host files, private, and never inside the data dir a bot binds", async () => {
  assert.equal(SECRETS.startsWith(CROW_HOME), true);
  assert.equal(SECRETS.startsWith(DATA), false, "the ledgers are not in the data dir a contained bot gets read-write");
  assert.equal(SECRETS.startsWith(join(CROW_HOME, "data")), false, "nor in the default install's data dir");
  assert.equal(existsSync(join(SECRETS, "token-hmac.key")), true, "the key lives beside them");
  assert.equal(statSync(SECRETS).mode & 0o077, 0, "and the directory is private");
  assert.equal(statSync(SEALS_FILE).mode & 0o777, 0o600, "the publish ledger is 0600");
});