// #95 PR 0 (containment lane A): the project workspace pin on EVERY contain bind — database-bound
// or noDb — and `<CROW_HOME>/sessions` + `<CROW_HOME>/bin` never bound. Plus the dry-run rollout
// report CLI. Scratch dirs only; no existing test is touched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "../node_modules/better-sqlite3/lib/index.js";

const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-wspin-all-")));
after(() => rmSync(T, { recursive: true, force: true }));
const mk = (...p) => { const d = join(...p); mkdirSync(d, { recursive: true }); return d; };

const {
  buildContainPlan, ContainRefused, instanceSecretPaths, judgeWorkspaceBind, WORKSPACE_REPIN_COMMAND,
} = await import("../scripts/pi-bots/pi_contain.mjs");
const {
  pinProjectWorkspace, workspacePinsPath,
} = await import("../servers/shared/project-workspace-pins.js");

// ---- a fake host layout (the same shape tests/pi-contain-plan.test.js builds) ----
const H = join(T, "home", "alice");
const node = mk(H, ".nvm", "versions", "node", "v24.0.0");
mk(node, "bin"); writeFileSync(join(node, "bin", "node"), "");
const cliRoot = mk(node, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
mk(cliRoot, "dist"); writeFileSync(join(cliRoot, "dist", "cli.js"), "");
const appDir = mk(H, "crow");
const piLab = mk(H, "pi-lab");
const agent = mk(H, ".pi", "agent");
for (const d of ["pkg", "agents", "prompts", "bin", "sessions"]) mk(agent, d);
const shadow = mk(T, "shadow");
const crowHome = mk(H, ".crow");
const planData = mk(crowHome, "data");
writeFileSync(join(planData, "crow.db"), "");
mk(crowHome, "secrets");
const session = mk(T, "sess");
const cache = mk(crowHome, "bot-cache");
const mine = mk(planData, "projects", "mine", "workspace");
const theirs = mk(planData, "projects", "theirs", "workspace");

const base = (over = {}) => ({
  home: H, uid: 1000, nodeBin: join(node, "bin", "node"), cliPath: join(cliRoot, "dist", "cli.js"),
  appRoot: appDir, piLabDir: piLab, piAgentDir: agent, shadowAgentDir: shadow, crowHome, dataDir: planData,
  botCacheDir: cache,
  sessionDir: session, cwd: session, workspaceDir: null, writePaths: [], readPaths: [], mcpServers: [],
  exists: undefined, systemDirs: ["/usr", "/etc"], dbPaths: [join(planData, "crow.db")], ...over,
});

const pairs = (args) => {
  const o = [];
  for (let i = 0; i < args.length; i++) {
    if (["--ro-bind", "--bind", "--symlink"].includes(args[i])) { o.push([args[i], args[i + 1], args[i + 2]]); i += 2; }
    else if (["--tmpfs", "--dev", "--proc", "--chdir"].includes(args[i])) { o.push([args[i], args[i + 1]]); i += 1; }
  }
  return o;
};
const hasBind = (args, flag, p) => pairs(args).some((q) => q[0] === flag && q[1] === p && (q[2] === undefined || q[2] === p));
/** A refusal that travels with no path in it (the plan's own style). */
const refusedShape = (e) => e instanceof ContainRefused && !e.message.includes(planData) && !e.message.includes(crowHome);
const namesRepin = (e, sub) => e instanceof ContainRefused && e.message.includes(`${WORKSPACE_REPIN_COMMAND} ${sub}`);
const refusalOf = (over) => { try { buildContainPlan(base(over)); return null; } catch (e) { return e; } };

// ---- (a) database-bound: the project's OWN pinned workspace binds ----
test("database-bound plan: the project's pinned workspace binds (no noDb)", () => {
  const plan = buildContainPlan(base({ workspaceDir: mine, cwd: mine, workspacePin: mine }));
  assert.deepEqual(plan.refused, []);
  assert.ok(hasBind(plan.args, "--bind", mine), "the pinned workspace is bound read-write");
});

// ---- (b) a row repointed at another project's folder is refused ----
test("database-bound plan: a workspace_dir repointed at ANOTHER project's folder is refused (differs from pin)", () => {
  const e = refusalOf({ workspaceDir: theirs, cwd: theirs, workspacePin: mine });
  assert.ok(refusedShape(e), "refused, and the message names no path: " + (e && e.message));
  assert.match(e.message, /differs from the project's pinned workspace/);
  assert.ok(namesRepin(e, "<project_id> --replace --yes"), "the re-pin command ends the message: " + e.message);
});

// ---- (c) <CROW_HOME>, <data>/projects itself, a project folder, an ancestor ----
test("database-bound plan: <CROW_HOME>, <data>/projects, a project folder and an ancestor are all refused", () => {
  const cases = {
    "<CROW_HOME>": crowHome,
    "<data>/projects": join(planData, "projects"),
    "a project folder": join(planData, "projects", "mine"),
    "the data dir": planData,
    "an ancestor of the data dir": crowHome,
    "the whole home": H,
  };
  for (const [name, ws] of Object.entries(cases)) {
    const e = refusalOf({ workspaceDir: ws, cwd: ws, workspacePin: ws });
    assert.ok(refusedShape(e), name + " is refused: " + (e && e.message));
    assert.match(e.message, /not inside the projects folder|project folder, or an ancestor/, name);
    assert.ok(e.message.includes(WORKSPACE_REPIN_COMMAND), name + " names the re-pin command");
  }
});

// ---- (d) a project with no pin is refused, stated as null/empty or not stated at all ----
test("database-bound plan: a project with no pin is refused (fail closed)", () => {
  for (const over of [{ workspacePin: null }, { workspacePin: "" }, {}]) {
    const e = refusalOf({ workspaceDir: mine, cwd: mine, ...over });
    assert.ok(refusedShape(e), "refused: " + JSON.stringify(over) + " -> " + (e && e.message));
    assert.match(e.message, /has no pin/);
    assert.ok(namesRepin(e, "<project_id> --yes"), e.message);
  }
});

// ---- a workspace folder that is simply not there is not a bind: not this rule's refusal ----
test("database-bound plan: an ABSENT workspace folder is not bound, and the pin rule does not fire on it", () => {
  const gone = join(planData, "projects", "gone", "workspace");
  const plan = buildContainPlan(base({ workspaceDir: gone, cwd: session }));
  assert.ok(!pairs(plan.args).some((q) => q[1] === gone), "not bound");
});

// ---- (e) the noDb path is unchanged ----
test("noDb: unchanged — a matching pin binds, a missing pin and a non-project folder still refuse as before", () => {
  const ok = buildContainPlan(base({ noDb: true, workspaceDir: mine, workspacePin: mine, cwd: mine }));
  assert.ok(hasBind(ok.args, "--bind", mine));
  let e = refusalOf({ noDb: true, workspaceDir: mine, cwd: mine });
  assert.ok(e instanceof ContainRefused && /no pin/.test(e.message) && /noDb/.test(e.message), e && e.message);
  assert.ok(namesRepin(e, "<project_id> --yes"));
  const backups = mk(planData, "backups");
  e = refusalOf({ noDb: true, workspaceDir: backups, workspacePin: backups, cwd: backups });
  assert.ok(e instanceof ContainRefused && /not a project folder/.test(e.message) && /noDb/.test(e.message), e && e.message);
});

// ---- judgeWorkspaceBind: the one judge the plan and the report CLI share ----
test("judgeWorkspaceBind: ok / differs / no pin / not under projects / above a project, with value-free messages", () => {
  const call = (o) => judgeWorkspaceBind({ dataDir: planData, crowHome, ...o });
  assert.deepEqual(call({ workspaceDir: mine, workspacePin: mine }), { ok: true, path: mine, reason: "none", message: null });
  assert.equal(call({ workspaceDir: theirs, workspacePin: mine }).reason, "differs-from-pin");
  assert.equal(call({ workspaceDir: mine, workspacePin: null }).reason, "no-pin");
  assert.equal(call({ workspaceDir: crowHome, workspacePin: crowHome }).reason, "not-under-projects");
  assert.equal(call({ workspaceDir: planData, workspacePin: planData }).reason, "not-under-projects");
  assert.equal(call({ workspaceDir: join(planData, "projects", "mine"), workspacePin: mine }).reason, "above-a-project");
  assert.equal(call({ workspaceDir: join(planData, "projects", "nope", "workspace") }).reason, "missing");
  assert.equal(call({ workspaceDir: null }).reason, "none", "no workspace to judge");
});

// ---- sessions/ and bin/ are never bound ----
test("instanceSecretPaths: sessions/ and bin/ (and the older entries) are in the never-bound list", () => {
  const list = instanceSecretPaths(crowHome);
  for (const n of ["sessions", "bin", "secrets", "env"]) assert.ok(list.includes(join(crowHome, n)), n + " is listed");
  assert.deepEqual(instanceSecretPaths(null), [], "no home, no list");
  // The plan's own `never` set is built from the same list: neither is ever a bind source.
  mk(crowHome, "sessions");
  mk(crowHome, "bin");
  const plan = buildContainPlan(base({ writePaths: [join(crowHome, "sessions")], readPaths: [join(crowHome, "bin")] }));
  for (const p of [join(crowHome, "sessions"), join(crowHome, "bin")]) {
    assert.ok(!pairs(plan.args).some((q) => q[1] === p || q[2] === p), p + " is not bound (read or write)");
    const hit = plan.refused.find((r) => r.path === p);
    assert.ok(hit, p + " is refused");
    assert.match(hit.reason, /a protected path/, p + ": " + JSON.stringify(hit));
  }
});

// ---- the bridge states the pin for EVERY spawn that has a workspace ----
test("bridge: workspacePinInput states the pin for a database-bound spawn too, and null when there is none", async () => {
  const { workspacePinInput } = await import("../scripts/pi-bots/bridge.mjs");
  const home = mk(T, "bridge", "home");
  chmodSync(home, 0o700);
  mk(home, "secrets"); chmodSync(join(home, "secrets"), 0o700);
  const data = mk(T, "bridge", "data");
  const ws = mk(data, "projects", "p-1", "workspace");
  assert.equal(pinProjectWorkspace(1, ws, { crowHome: home, dataDir: data }).ok, true);
  const spawn = (extra = {}) => ({ projectWorkspaceDir: ws, projectId: 1, ...extra });
  assert.deepEqual(workspacePinInput(spawn(), home), { workspacePin: ws }, "database-bound (no noDb) states the pin");
  assert.deepEqual(workspacePinInput(spawn({ noDb: true }), home), { workspacePin: ws }, "noDb states it too");
  assert.deepEqual(workspacePinInput(spawn({ projectId: 2 }), home), { workspacePin: null }, "an unpinned project states null");
  assert.deepEqual(workspacePinInput(spawn({ projectId: null }), home), { workspacePin: null });
  assert.deepEqual(workspacePinInput(spawn({ projectWorkspaceDir: null }), home), {}, "no workspace, no key");
  const src = readFileSync(new URL("../scripts/pi-bots/bridge.mjs", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("function containInputs("));
  assert.ok(body.slice(0, body.indexOf("\n}\n")).includes("...workspacePinInput(opts, crowHome)"), "containInputs spreads the helper");
});

// ---- the rollout report CLI, on a scratch instance ----
const rHome = mk(T, "report", "home");
chmodSync(rHome, 0o700);
mk(rHome, "secrets"); chmodSync(join(rHome, "secrets"), 0o700);
mk(rHome, "sessions");
const rData = mk(T, "report", "data");
{
  const env = { ...process.env, CROW_HOME: rHome, CROW_DATA_DIR: rData };
  delete env.CROW_DB_PATH;
  execFileSync(process.execPath, ["scripts/init-db.js"], { env, stdio: "pipe" });
}
const goodWs = mk(rData, "projects", "good-1", "workspace");
const movedWs = mk(rData, "projects", "moved-2", "workspace");
const otherWs = mk(rData, "projects", "other-3", "workspace");
const archivedWs = mk(rData, "projects", "archived-4", "workspace");
{
  const db = new Database(join(rData, "crow.db"));
  try {
    db.pragma("journal_mode = DELETE"); // a read-only open then needs no -shm beside it
    const insProject = db.prepare("INSERT INTO project_spaces (id, slug, name, workspace_dir) VALUES (?, ?, ?, ?)");
    insProject.run(1, "good", "Good", goodWs);
    insProject.run(2, "moved", "Moved", movedWs);
    insProject.run(3, "other", "Other", otherWs);
    insProject.run(4, "archived", "Archived", archivedWs);
    db.prepare("UPDATE project_spaces SET archived_at = datetime('now') WHERE id = 4").run();
    const insBot = db.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?, ?, '{}', ?, ?)");
    insBot.run("archived-bot", "Archived Bot", 1, 4); // an archived project binds no workspace
    insBot.run("disabled-bot", "Disabled Bot", 0, 1); // not enabled: not listed
    insBot.run("good-bot", "Good Bot", 1, 1);
    insBot.run("moved-bot", "Moved Bot", 1, 2);
    insBot.run("noproj-bot", "No Project Bot", 1, null);
    insBot.run("other-bot", "Other Bot", 1, 3);
  } finally { db.close(); }
}
// Pins: 1 = its own folder; 2 = its own folder, and then its ROW is repointed at 3's folder;
// 3 has no pin at all. (One real path is never pinned for two projects, so the repoint is what
// makes bot 2 differ.)
assert.deepEqual(pinProjectWorkspace(1, goodWs, { crowHome: rHome, dataDir: rData }).ok, true);
assert.deepEqual(pinProjectWorkspace(2, movedWs, { crowHome: rHome, dataDir: rData }).ok, true);
{
  const db = new Database(join(rData, "crow.db"));
  try { db.prepare("UPDATE project_spaces SET workspace_dir = ? WHERE id = 2").run(otherWs); } finally { db.close(); }
}

const snapshot = () => ({
  db: readFileSync(join(rData, "crow.db")).toString("base64"),
  pins: existsSync(workspacePinsPath(rHome)) ? readFileSync(workspacePinsPath(rHome), "utf8") : null,
  secrets: readdirSync(join(rHome, "secrets")).sort().join(","),
  data: readdirSync(rData).sort().join(","),
});

test("report CLI: lists ok and refused bots per the new rule, writes nothing, exits 0", async () => {
  const { main, buildReport } = await import("../scripts/cli/contain-workspace-pin-report.mjs");
  const before = snapshot();
  let out = "", err = "";
  const code = main({
    argv: [], env: { CROW_HOME: rHome, CROW_DATA_DIR: rData },
    stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  assert.equal(code, 0, "exit 0 always");
  assert.equal(err, "");
  const line = (bot) => out.split("\n").find((l) => l.startsWith(bot + "\t"));
  assert.match(line("good-bot"), /\tgood\tok$/, String(line("good-bot")));
  assert.match(line("moved-bot"), /\tmoved\trefused: differs from pin$/, String(line("moved-bot")));
  assert.match(line("other-bot"), /\tother\trefused: no pin$/, String(line("other-bot")));
  assert.match(line("archived-bot"), /\tarchived\tskipped \(no project workspace\)$/, String(line("archived-bot")));
  assert.match(line("noproj-bot"), /\t-\tskipped \(no project workspace\)$/, String(line("noproj-bot")));
  assert.ok(!out.includes("disabled-bot"), "a disabled bot is not listed");
  assert.match(out, /5 enabled bot\(s\): 1 ok, 2 skipped, 2 refused/);
  assert.ok(out.includes(WORKSPACE_REPIN_COMMAND), "the report names the re-pin command");
  assert.deepEqual(snapshot(), before, "nothing was written: crow.db, the pins file and both dirs are unchanged");

  // The rows are also available to a caller (and to tests) without printing.
  const rows = buildReport({ dbFile: join(rData, "crow.db"), crowHome: rHome, dataDir: rData });
  assert.deepEqual(rows.map((r) => r.bot_id), ["archived-bot", "good-bot", "moved-bot", "noproj-bot", "other-bot"]);
  assert.equal(rows.find((r) => r.bot_id === "good-bot").workspace_dir, goodWs);
  assert.deepEqual(snapshot(), before, "buildReport wrote nothing either");
});

test("report CLI: --json is machine output of the same verdicts, still read-only", async () => {
  const { main } = await import("../scripts/cli/contain-workspace-pin-report.mjs");
  const before = snapshot();
  let out = "";
  const code = main({
    argv: ["--json"], env: { CROW_HOME: rHome, CROW_DATA_DIR: rData },
    stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(out);
  const by = Object.fromEntries(parsed.bots.map((b) => [b.bot_id, b]));
  assert.equal(by["good-bot"].status, "ok");
  assert.equal(by["moved-bot"].status, "refused");
  assert.equal(by["moved-bot"].reason, "differs from pin");
  assert.equal(by["other-bot"].reason, "no pin");
  assert.ok(by["moved-bot"].message.includes(WORKSPACE_REPIN_COMMAND), "the refusal message travels with it");
  assert.deepEqual(snapshot(), before, "nothing was written");
});

test("report CLI: a missing crow.db is a message and exit 0 (never a crash, never a write)", async () => {
  const { main } = await import("../scripts/cli/contain-workspace-pin-report.mjs");
  let err = "", out = "";
  const code = main({
    argv: [], env: { CROW_HOME: mk(T, "report", "empty-home"), CROW_DATA_DIR: mk(T, "report", "empty-data") },
    stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } },
  });
  assert.equal(code, 0);
  assert.equal(out, "");
  assert.match(err, /crow\.db not found/);
});