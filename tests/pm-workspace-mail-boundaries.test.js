/**
 * PM Workspace mail — where the send ledger lives and who can reach it, plus the two owner
 * entry points that can force a send, and the concurrent schema init.
 *
 *   - a REAL contain plan, built with the operator keep-list `dataKeep: ["pm-workspace"]` (the
 *     shape one instance runs), binds nothing that covers <CROW_HOME>/pm-workspace-state, even
 *     though <data>/pm-workspace is left inside the read-write data bind;
 *   - the wall plan binds the folder read-write for the OWNER copy (ADDON_STATE_DIRS), and a
 *     broker (bot) child's profile drops it (OWNER_ONLY_STATE_DIRS);
 *   - the dashboard panel's "run digest" route is capped by MAX_FORCE_PER_DAY;
 *   - two initPmTables on one DB file through two connections both succeed.
 *
 * No real SMTP, no bwrap: argv-level plans only.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import nodemailer from "nodemailer";
import { buildContainPlan } from "../scripts/pi-bots/pi_contain.mjs";
import { buildAddonPlan } from "../scripts/addon-sandbox/plan.mjs";
import { deriveProfile } from "../scripts/addon-sandbox/profile.mjs";
import { ADDON_STATE_DIRS, OWNER_ONLY_STATE_DIRS } from "../servers/shared/addon-doors.js";
import { createDbClient } from "../servers/db.js";
import { initPmTables } from "../bundles/pm-workspace/server/init-tables.js";
import { LEDGER_STATE_DIR, MAX_FORCE_PER_DAY, defaultLedgerPath } from "../bundles/pm-workspace/server/send-ledger.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const T = realpathSync(mkdtempSync(join(tmpdir(), "pmw-bound-")));
after(() => rmSync(T, { recursive: true, force: true }));
const mk = (...p) => { const d = join(...p); mkdirSync(d, { recursive: true }); return d; };

// ─── the contain plan ───────────────────────────────────────────────────────

const ARITY = { "--ro-bind": 2, "--bind": 2, "--bind-fd": 2, "--ro-bind-fd": 2, "--ro-bind-data": 2, "--symlink": 2, "--tmpfs": 1, "--proc": 1, "--dev": 1, "--chdir": 1, "--perms": 1, "--cap-drop": 1 };
function ops(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const n = ARITY[args[i]] ?? 0;
    if (n) { out.push([args[i], ...args.slice(i + 1, i + 1 + n)]); i += n; } else out.push([args[i]]);
  }
  return out;
}
/** Every mount op whose DESTINATION is `p` or one of its ancestors (a tmpfs is not a bind). */
const covering = (args, p) => ops(args).filter((q) => q.length === 3 && q[0] !== "--symlink" && (p === q[2] || p.startsWith(q[2] + "/")));

test("contain plan with dataKeep ['pm-workspace']: no bind covers the ledger; <data>/pm-workspace stays in the data bind", () => {
  const H = mk(T, "home", "alex");
  const node = mk(H, ".nvm", "versions", "node", "v24.0.0");
  mk(node, "bin"); writeFileSync(join(node, "bin", "node"), "");
  const cliRoot = mk(node, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  mk(cliRoot, "dist"); writeFileSync(join(cliRoot, "dist", "cli.js"), "");
  const agent = mk(H, ".pi", "agent");
  for (const d of ["pkg", "agents", "prompts", "bin", "sessions"]) mk(agent, d);
  const crowHome = mk(H, ".crow");
  const data = mk(crowHome, "data");
  writeFileSync(join(data, "crow.db"), "");
  mk(data, "pm-workspace", "notes");
  const stateDir = mk(crowHome, LEDGER_STATE_DIR);
  const ledger = join(stateDir, "send-ledger.json");
  writeFileSync(ledger, "{}");
  const session = mk(T, "sess", "bot-a");
  const plan = buildContainPlan({
    home: H, uid: 1000, nodeBin: join(node, "bin", "node"), cliPath: join(cliRoot, "dist", "cli.js"),
    appRoot: mk(H, "crow"), piLabDir: mk(H, "pi-lab"), piAgentDir: agent, shadowAgentDir: mk(T, "shadow"),
    crowHome, dataDir: data, botCacheDir: mk(crowHome, "bot-cache"),
    sessionDir: session, cwd: session, workspaceDir: null,
    writePaths: [], readPaths: [], mcpServers: [], systemDirs: ["/usr", "/etc"],
    dataKeep: ["pm-workspace"],
  });
  for (const p of [ledger, stateDir, ledger + ".lock"]) {
    assert.deepEqual(covering(plan.args, p), [], `nothing a bot sees covers ${p}`);
  }
  // The reason the ledger moved: the keep-list leaves the bundle's data folder inside the bot's
  // read-write data bind (no mask over it).
  const dataFolder = join(data, "pm-workspace");
  assert.ok(covering(plan.args, dataFolder).some((q) => q[0] === "--bind" && q[2] === data), "the data dir is bound read-write");
  assert.equal(covering(plan.args, dataFolder).some((q) => q[2] === dataFolder), false, "and the kept folder is not masked");
});

test("contain plan: a bot def's write_paths entry naming the ledger folder (or the ledger) is refused, never bound", () => {
  const H = mk(T, "home2", "alex");
  const node = mk(H, ".nvm", "versions", "node", "v24.0.0");
  mk(node, "bin"); writeFileSync(join(node, "bin", "node"), "");
  const cliRoot = mk(node, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  mk(cliRoot, "dist"); writeFileSync(join(cliRoot, "dist", "cli.js"), "");
  const agent = mk(H, ".pi", "agent");
  for (const d of ["pkg", "agents", "prompts", "bin", "sessions"]) mk(agent, d);
  const crowHome = mk(H, ".crow");
  const data = mk(crowHome, "data");
  writeFileSync(join(data, "crow.db"), "");
  const stateDir = mk(crowHome, LEDGER_STATE_DIR);
  const ledger = join(stateDir, "send-ledger.json");
  writeFileSync(ledger, "{}");
  const session = mk(T, "sess2", "bot-b");
  for (const wp of [stateDir, ledger]) {
    const plan = buildContainPlan({
      home: H, uid: 1000, nodeBin: join(node, "bin", "node"), cliPath: join(cliRoot, "dist", "cli.js"),
      appRoot: mk(H, "crow"), piLabDir: mk(H, "pi-lab"), piAgentDir: agent, shadowAgentDir: mk(T, "shadow2"),
      crowHome, dataDir: data, botCacheDir: mk(crowHome, "bot-cache"),
      sessionDir: session, cwd: session, workspaceDir: null,
      writePaths: [wp], readPaths: [stateDir], mcpServers: [], systemDirs: ["/usr", "/etc"],
    });
    for (const p of [ledger, stateDir]) assert.deepEqual(covering(plan.args, p), [], `write_paths ${wp}: nothing covers ${p}`);
    assert.ok(plan.refused.some((r) => r.path === wp || r.path === stateDir), `write_paths ${wp} is listed as refused`);
  }
});

test("the ledger path is under the Crow home, outside the data dir", () => {
  const saved = { CROW_HOME: process.env.CROW_HOME };
  process.env.CROW_HOME = join(T, "ch");
  try {
    assert.equal(defaultLedgerPath(), join(T, "ch", "pm-workspace-state", "send-ledger.json"));
  } finally {
    if (saved.CROW_HOME === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = saved.CROW_HOME;
  }
});

// ─── the wall plan ──────────────────────────────────────────────────────────

test("wall plan: the owner copy gets <CROW_HOME>/pm-workspace-state read-write by fd; a broker child's profile drops it", () => {
  assert.deepEqual([...ADDON_STATE_DIRS["pm-workspace"]], [LEDGER_STATE_DIR]);
  assert.ok(OWNER_ONLY_STATE_DIRS.includes(LEDGER_STATE_DIR));
  const manifest = JSON.parse(readFileSync(join(REPO, "bundles", "pm-workspace", "manifest.json"), "utf8"));
  const profile = deriveProfile(manifest, { command: "node", args: ["server/index.js"] }, { source: "repo" });
  assert.deepEqual(profile.files.state, [LEDGER_STATE_DIR]);

  const HOME = mk(T, "wall", "home");
  const NODE_DIR = mk(HOME, ".nvm", "versions", "node", "v24.0.0", "bin");
  writeFileSync(join(NODE_DIR, "node"), "");
  const CROW = mk(HOME, ".crow");
  const INSTALL = mk(CROW, "bundles", "pm-workspace", "server");
  writeFileSync(join(INSTALL, "index.js"), "");
  const DATA = mk(CROW, "data");
  mk(DATA, "pm-workspace");
  writeFileSync(join(DATA, "crow.db"), "");
  const STATE = mk(CROW, LEDGER_STATE_DIR);
  writeFileSync(join(CROW, "mcp-addons.json"), "{}");
  const plan = buildAddonPlan({
    id: "pm-workspace", profile, entry: { command: "node", args: ["server/index.js"] },
    home: HOME, crowHome: CROW, appRoot: mk(HOME, "crow"), nodeBin: join(NODE_DIR, "node"), dataDir: DATA,
    gatewayPort: 3001, otherHomes: [], selfTargets: [], relayDir: mk(T, "wall", "relay"), pathEnv: "", uid: process.getuid(),
  });
  try {
    const op = ops(plan.args).find((q) => q[0] === "--bind-fd" && q[2] === STATE);
    assert.ok(op, "bound read-write by fd for the owner copy");
    assert.equal(plan.fds.find((f) => String(f.childFd) === op[1]).role, "state");
  } finally {
    for (const f of plan.fds) { try { closeSync(f.fd); } catch { /* closed */ } }
  }
  // A broker child: gateway-wall.mjs filters OWNER_ONLY_STATE_DIRS out of the profile it plans.
  const wallSrc = readFileSync(join(REPO, "scripts", "addon-sandbox", "gateway-wall.mjs"), "utf8");
  // Every child but the owner's own copy loses it (a broker child, a project-service child, …).
  assert.match(wallSrc, /if \(ownerState !== true && Array\.isArray\(profile\.files\?\.state\)\) \{\s*profile = \{ \.\.\.profile, files: \{ \.\.\.profile\.files, state: profile\.files\.state\.filter\(\(n\) => !OWNER_ONLY_STATE_DIRS\.includes\(n\)\) \} \};/);
  assert.match(wallSrc, /brokerDoor = null, ownerState = false \} = \{\}\) \{/, "ownerState defaults to false");
  // Only the owner path passes it, and only from its own ownerMode literal.
  const proxySrc = readFileSync(join(REPO, "servers", "gateway", "proxy.js"), "utf8");
  assert.equal((proxySrc.match(/ownerState:/g) || []).length, 1, "proxy.js passes ownerState once");
  assert.match(proxySrc, /ownerState: ownerMode === true,/);
  for (const rel of [["servers", "gateway", "services", "children.js"], ["servers", "gateway", "addon-broker"]]) {
    const p = join(REPO, ...rel);
    const files = statSync(p).isDirectory() ? readdirSync(p).filter((f) => f.endsWith(".js")).map((f) => join(p, f)) : [p];
    for (const f of files) assert.doesNotMatch(readFileSync(f, "utf8"), /ownerState/, `${f} never passes ownerState`);
  }
});

// ─── the panel route's force is capped ──────────────────────────────────────

test(`the dashboard's run-digest route (force) is capped at ${MAX_FORCE_PER_DAY} a day`, async (t) => {
  const home = mk(T, "panel", ".crow");
  mk(home, "bundles");
  symlinkSync(join(REPO, "bundles", "pm-workspace"), join(home, "bundles", "pm-workspace"));
  mk(home, "env");
  writeFileSync(join(home, "env", "pm-workspace.env"), [
    "SMTP_HOST=smtp.example.com", "SMTP_PORT=465", "SMTP_USER=digest@example.com",
    "SMTP_PASS=fixture-not-a-secret", "DIGEST_TO=owner@example.com",
  ].join("\n") + "\n");
  const data = mk(home, "data");
  await initPmTables(createDbClient(join(data, "crow.db"))); // the panel page (or the server) does this on an install
  const saved = {};
  for (const k of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH", "CROW_APP_ROOT", "NTFY_TOPIC", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "DIGEST_TO"]) saved[k] = process.env[k];
  Object.assign(process.env, { CROW_HOME: home, CROW_DATA_DIR: data, CROW_DB_PATH: join(data, "crow.db"), CROW_APP_ROOT: REPO });
  for (const k of ["NTFY_TOPIC", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "DIGEST_TO"]) delete process.env[k];
  const sent = [];
  const real = nodemailer.createTransport;
  nodemailer.createTransport = () => ({ async sendMail(m) { sent.push(m); return {}; }, close() {} });
  let srv;
  t.after(() => {
    nodemailer.createTransport = real;
    srv?.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const { default: pmRouter } = await import(`../bundles/pm-workspace/panel/routes.js?force=${Date.now()}`);
  const app = express();
  app.use(express.json());
  app.use(pmRouter((req, res, next) => next()));
  srv = app.listen(0);
  await once(srv, "listening");
  const url = `http://127.0.0.1:${srv.address().port}/api/pm/digest/run`;
  const results = [];
  for (let i = 0; i <= MAX_FORCE_PER_DAY; i++) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ force: true }) });
    const body = await r.json();
    results.push(body.result ?? body);
  }
  assert.equal(sent.length, MAX_FORCE_PER_DAY, JSON.stringify(results));
  assert.deepEqual([results.at(-1).ok, results.at(-1).code], [false, "FORCE_CAP_REACHED"]);
});

// ─── schema init race ───────────────────────────────────────────────────────

test("two initPmTables at once on one DB file (two connections) both succeed", async () => {
  const dir = mk(T, "init");
  const file = join(dir, "crow.db");
  const a = createDbClient(file);
  await a.executeMultiple(`CREATE TABLE pm_digests (id INTEGER PRIMARY KEY AUTOINCREMENT, digest_date TEXT UNIQUE, html TEXT,
    summary TEXT, sources_json TEXT, sent_at TEXT, sent_via TEXT, created_at TEXT DEFAULT (datetime('now')));`);
  const b = createDbClient(file);
  const errors = [];
  const saved = console.error;
  console.error = (...x) => errors.push(x.join(" "));
  try {
    await Promise.all([initPmTables(a), initPmTables(b)]);
  } finally { console.error = saved; }
  assert.deepEqual(errors, []);
  const cols = (await a.execute("PRAGMA table_info(pm_digests)")).rows.map((r) => r.name);
  for (const c of ["send_status", "send_attempts", "send_code", "reserved_at"]) assert.ok(cols.includes(c), c);
});
