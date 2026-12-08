// #95 PR 0 (containment lane A, fix round 3): the blocker F1 (share roots bypassed the project
// workspace pin on database-bound spawns), the blocker F2 (the world dir / cwd could be a symlink
// into ANOTHER project) and F3 (`<CROW_HOME>/instances.json` is never a bind source).
//
// Scratch dirs only; no existing test file is touched.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-wspin-shares-")));
after(() => rmSync(T, { recursive: true, force: true }));
const mk = (...p) => { const d = join(...p); mkdirSync(d, { recursive: true }); return d; };
const REPO = join(dirname(new URL(import.meta.url).pathname), "..");

const { buildContainPlan, ContainRefused, containOwnWorldRoot, instanceSecretPaths } =
  await import("../scripts/pi-bots/pi_contain.mjs");
const { pinProjectWorkspace, readWorkspacePins, workspacePinsPath } =
  await import("../servers/shared/project-workspace-pins.js");
const { shareWorkspaceRoots } = await import("../scripts/pi-bots/bot-world.mjs");
const { botsProjectsRoot, botsDbPath } = await import("../scripts/pi-bots/instance-paths.mjs");

// ---- a fake host layout (the shape tests/pi-contain-plan.test.js builds) ----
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
chmodSync(crowHome, 0o700);
mk(crowHome, "secrets"); chmodSync(join(crowHome, "secrets"), 0o700);
const planData = mk(crowHome, "data");
writeFileSync(join(planData, "crow.db"), "");
const session = mk(T, "sess");
const cache = mk(crowHome, "bot-cache");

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
const refusalOf = (over) => { try { buildContainPlan(base(over)); return null; } catch (e) { return e; } };
/** A refusal that travels with no path in it (the plan's own style). */
const refusedShape = (e) => e instanceof ContainRefused && !e.message.includes(planData) && !e.message.includes(crowHome) &&
  !e.message.includes(H + "/");

// ===========================================================================
// F1 — a share's workspace must be the one PINNED for its project
// ===========================================================================

const projectsRoot = join(planData, "projects");
const newShareWs = (name) => {
  const d = mk(projectsRoot, name, "workspace");
  mk(d, "docs");
  writeFileSync(join(d, "docs", "a.md"), "a\n");
  writeFileSync(join(d, "top.txt"), "t\n");
  return d;
};
const WS_A = newShareWs("alpha-11");
const WS_B = newShareWs("beta-12");
const WS_C = newShareWs("gamma-13"); // a project that is never pinned
const sharesOf = (dir, projectId, level = "read_write") =>
  [{ project_id: projectId, level, workspace_dir: dir, suspended: false }];
const share = (dir, projectId, level, opts = {}) => {
  const said = [];
  const r = shareWorkspaceRoots(sharesOf(dir, projectId, level), {
    crowHome, projectsRoot, botId: "share-bot", log: (m) => said.push(String(m)), ...opts,
  });
  return { r, said };
};
const PINS = () => readWorkspacePins({ crowHome });
const sorted = (xs) => [...(xs || [])].sort();
const entriesOf = (d) => sorted([join(d, "docs"), join(d, "top.txt")]);

// The two pins the fixture needs: 11 -> WS_A, 12 -> WS_B. `pinProjectWorkspace` is the same writer
// project creation and the boot backfill use, and it keeps the store OUTSIDE crow.db.
assert.equal(pinProjectWorkspace(11, WS_A, { crowHome, dataDir: planData }).ok, true);
assert.equal(pinProjectWorkspace(12, WS_B, { crowHome, dataDir: planData }).ok, true);

test("F1 (a): a share whose project's workspace equals its pin is kept (read and write)", () => {
  assert.equal(PINS().reason, null, "the pin store is readable");
  const { r, said } = share(WS_A, 11, "read_write", { workspacePins: PINS() });
  assert.deepEqual(sorted(r.read), entriesOf(WS_A), "the share's top-level entries are readable");
  assert.deepEqual(sorted(r.write), entriesOf(WS_A), "read_write makes them writable");
  assert.deepEqual(said, [], "a pinned, matching share says nothing");

  const readOnly = share(WS_A, 11, "read", { workspacePins: PINS() });
  assert.deepEqual(sorted(readOnly.r.read), entriesOf(WS_A));
  assert.deepEqual(readOnly.r.write, [], "a `read` share is never a write root");
});

test("F1 (b): a share row repointed at ANOTHER project's workspace is dropped, naming bot and project only", () => {
  // Project 12's pin is WS_B; the row now names project 11's folder (both real, both under projects/).
  const { r, said } = share(WS_A, 12, "read_write", { workspacePins: PINS() });
  assert.deepEqual(r, { read: [], write: [] }, "nothing is granted, read or write");
  assert.equal(said.length, 1, "exactly one line: " + JSON.stringify(said));
  assert.match(said[0], /not its pinned folder/);
  assert.ok(said[0].includes("share-bot"), "it names the bot id: " + said[0]);
  assert.ok(said[0].includes("project 12"), "it names the project id: " + said[0]);
  for (const p of [WS_A, WS_B, planData, crowHome]) {
    assert.equal(said[0].includes(p), false, "it names no path (" + p + "): " + said[0]);
  }
});

test("F1 (c): a share whose project has NO pin is dropped (fail closed)", () => {
  const { r, said } = share(WS_C, 13, "read_write", { workspacePins: PINS() });
  assert.deepEqual(r, { read: [], write: [] });
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.match(said[0], /no pinned workspace/);
  assert.ok(said[0].includes("project 13"), said[0]);
  assert.equal(said[0].includes(WS_C), false, "no path in the line: " + said[0]);
  // A share row with no project id at all cannot be judged either.
  const bare = share(WS_A, null, "read", { workspacePins: PINS() });
  assert.deepEqual(bare.r, { read: [], write: [] });
});

test("F1 (d): a MISSING or faulty pin store drops every share, with one value-free line", () => {
  // No pins file at all (a fresh home): the normal "missing" state is still fail-closed here.
  const bareHome = mk(T, "bare-home");
  chmodSync(bareHome, 0o700);
  const missing = readWorkspacePins({ crowHome: bareHome });
  assert.notEqual(missing.reason, null, "a fresh home has no store: " + missing.reason);
  assert.deepEqual(missing.pins, {});
  const dropped = share(WS_A, 11, "read_write", { workspacePins: missing });
  assert.deepEqual(dropped.r, { read: [], write: [] }, "no store, no share root");
  assert.equal(dropped.said.length, 1, JSON.stringify(dropped.said));
  assert.match(dropped.said[0], /pins could not be read/);
  assert.equal(dropped.said[0].includes(crowHome), false, "no path in the line: " + dropped.said[0]);

  // A store that is there but unsafe (group-readable) is a fault, not "no pins": same answer.
  const badHome = mk(T, "bad-home");
  chmodSync(badHome, 0o700);
  mk(badHome, "secrets"); chmodSync(join(badHome, "secrets"), 0o700);
  writeFileSync(workspacePinsPath(badHome), JSON.stringify({ version: 1, pins: {} }) + "\n");
  chmodSync(workspacePinsPath(badHome), 0o644);
  const faulty = readWorkspacePins({ crowHome: badHome });
  assert.notEqual(faulty.reason, null, "an unsafe store is a fault");
  const faultyDrop = share(WS_A, 11, "read_write", { workspacePins: faulty });
  assert.deepEqual(faultyDrop.r, { read: [], write: [] });
  assert.equal(faultyDrop.said.length, 1, JSON.stringify(faultyDrop.said));

  // And a good store still keeps the same share, so the drop is the store's fault and nothing else.
  assert.deepEqual(sorted(share(WS_A, 11, "read_write", { workspacePins: PINS() }).r.write), entriesOf(WS_A));
});

test("F1 (e): the job-runner path uses the same function, and both production callers state the pin store", () => {
  // job_runner.mjs calls exactly this shape: the instance's projects area (`botsProjectsRoot()`,
  // which is `<data>/projects` — this test's fixture is a scratch data dir, so it states the same
  // path by hand), its own `job.bot_id` as botId, its own log, and the pin store it just read.
  const said = [];
  const call = (dir, projectId) => shareWorkspaceRoots(sharesOf(dir, projectId), {
    crowHome, projectsRoot: join(planData, "projects"), log: (m) => said.push(String(m)), botId: "job-bot",
    workspacePins: readWorkspacePins({ crowHome }),
  });
  assert.equal(botsProjectsRoot(), join(dirname(botsDbPath()), "projects"),
    "botsProjectsRoot is <data>/projects, the root the job turn passes");
  const kept = call(WS_A, 11);
  assert.deepEqual(sorted(kept.write), entriesOf(WS_A), "the job turn keeps a pinned share");
  assert.deepEqual(call(WS_A, 12), { read: [], write: [] }, "and drops a repointed one");
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.ok(said[0].includes("job-bot") && said[0].includes("project 12"), said[0]);

  // Source contract: a production caller that forgets the store would silently bypass the pin, so
  // both of them must pass it (and their own bot id for the refusal line).
  for (const [f, marker] of [
    ["scripts/pi-bots/bot-world.mjs", "shareWorkspaceRoots(projectShares"],
    ["scripts/pi-bots/job_runner.mjs", "shareWorkspaceRoots(jobShares"],
  ]) {
    const src = readFileSync(join(REPO, f), "utf8");
    const at = src.indexOf(marker);
    assert.ok(at > 0, f + " calls shareWorkspaceRoots for its own share list");
    const call_ = src.slice(at, at + 500);
    assert.ok(call_.includes("workspacePins: readWorkspacePins({ crowHome })"), f + " states the pin store: " + call_);
    assert.ok(/botId[:,]/.test(call_), f + " states the bot id for the refusal line: " + call_);
  }
});

// ===========================================================================
// F2 — the world dir (`<ws>/bots/<id>`) and cwd never reach another project
// ===========================================================================

const WS_ONE = newShareWs("one-21");
const WS_TWO = newShareWs("two-22");
assert.equal(pinProjectWorkspace(21, WS_ONE, { crowHome, dataDir: planData }).ok, true);
assert.equal(pinProjectWorkspace(22, WS_TWO, { crowHome, dataDir: planData }).ok, true);

test("F2: a world dir under the pinned workspace builds (and is bound)", () => {
  const world = mk(WS_ONE, "bots", "bot-ok", "sessions");
  const plan = buildContainPlan(base({
    workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: world, cwd: world, botId: "bot-ok",
  }));
  assert.deepEqual(plan.refused, []);
  assert.ok(hasBind(plan.args, "--bind", world), "the world dir is bound read-write");
  // cwd = the workspace itself (what the identity guard's dry plan passes) is fine too.
  assert.doesNotThrow(() => buildContainPlan(base({
    workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: WS_ONE, cwd: WS_ONE, botId: "bot-ok",
  })));
});

test("F2: `<ws>/bots/<id>` that is a SYMLINK into another project's workspace is refused", () => {
  const world = join(WS_ONE, "bots", "bot-planted");
  mk(WS_ONE, "bots");
  symlinkSync(WS_TWO, world);
  const e = refusalOf({ workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: world, cwd: world, botId: "bot-planted" });
  assert.ok(refusedShape(e), "refused, and the message names no path: " + (e && e.message));
  assert.match(e.message, /world dir is outside its project's workspace/);
  // The same link as `cwd` only (the world dir elsewhere under the workspace) is refused as well.
  const inner = mk(WS_ONE, "bots", "bot-inner");
  const e2 = refusalOf({ workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: inner, cwd: world, botId: "bot-inner" });
  assert.ok(refusedShape(e2), "cwd refused: " + (e2 && e2.message));
  assert.match(e2.message, /cwd is outside its project's workspace/);
});

test("F2: a cwd that lands in ANOTHER project's workspace is refused", () => {
  const world = mk(WS_ONE, "bots", "bot-cwd");
  const e = refusalOf({ workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: world, cwd: WS_TWO, botId: "bot-cwd" });
  assert.ok(refusedShape(e), "refused, no path in the message: " + (e && e.message));
  assert.match(e.message, /outside its project's workspace/);
});

test("F2: a world dir under the per-bot home is allowed (with or without a project workspace)", () => {
  // The root worldRootFor falls back to: <crowHome>/pi-bots/<botId>.
  const own = mk(crowHome, "pi-bots", "bot-home", "sessions");
  assert.equal(containOwnWorldRoot({ crowHome, botId: "bot-home" }), join(crowHome, "pi-bots", "bot-home"));
  assert.doesNotThrow(() => buildContainPlan(base({ sessionDir: own, cwd: own, botId: "bot-home" })),
    "no project workspace: the rule does not judge this spawn");
  const withWs = buildContainPlan(base({
    workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: own, cwd: own, botId: "bot-home",
  }));
  assert.deepEqual(withWs.refused, [], "a carried-over world in the bot's own home is inside the rule");
  assert.ok(hasBind(withWs.args, "--bind", own));
});

test("F2: a legacy session dir outside project-land is untouched by the new rule", () => {
  // A def's own `session_dir` (a temp dir, an old install) is not project-land: the rule that
  // refuses another project's folder must not refuse it.
  const legacy = mk(T, "legacy-world", "sessions");
  const plan = buildContainPlan(base({
    workspaceDir: WS_ONE, workspacePin: WS_ONE, sessionDir: legacy, cwd: legacy, botId: "bot-legacy",
  }));
  assert.deepEqual(plan.refused, []);
  assert.ok(hasBind(plan.args, "--bind", legacy));
});

// ===========================================================================
// F3 — <CROW_HOME>/instances.json is never a bind source
// ===========================================================================

test("F3: instances.json is in instanceSecretPaths and a read_path naming it is refused", () => {
  writeFileSync(join(crowHome, "instances.json"), JSON.stringify({ instances: {} }) + "\n");
  const list = instanceSecretPaths(crowHome);
  assert.ok(list.includes(join(crowHome, "instances.json")), "instances.json is listed: " + JSON.stringify(list));
  const plan = buildContainPlan(base({ readPaths: [join(crowHome, "instances.json")] }));
  assert.equal(pairs(plan.args).some((q) => q[1] === join(crowHome, "instances.json") || q[2] === join(crowHome, "instances.json")),
    false, "it is not bound, read or write");
  const hit = plan.refused.find((r) => r.path === join(crowHome, "instances.json"));
  assert.ok(hit, "the refusal is recorded: " + JSON.stringify(plan.refused));
  assert.match(hit.reason, /a protected path/);
  // And a write_path naming it is refused too.
  const w = buildContainPlan(base({ writePaths: [join(crowHome, "instances.json")] }));
  assert.equal(pairs(w.args).some((q) => q[1] === join(crowHome, "instances.json")), false);
  assert.ok(w.refused.some((r) => r.path === join(crowHome, "instances.json")));
});
test("#95 PR 0 review: an omitted or null pin store grants nothing (fail closed)", () => {
  for (const extra of [{}, { workspacePins: null }, { workspacePins: undefined }]) {
    const said = [];
    const r = shareWorkspaceRoots(sharesOf(WS_A, 11, "read_write"), {
      crowHome, projectsRoot, botId: "share-bot", log: (m) => said.push(String(m)), ...extra,
    });
    assert.deepEqual(r, { read: [], write: [] }, "no store stated, no share root");
    assert.ok(said.some((m) => /no project workspace pins were given/.test(m)), said.join("|"));
    assert.ok(!said.some((m) => m.includes(WS_A)), "the line names no path");
  }
});
