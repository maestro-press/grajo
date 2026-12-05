// A custom step's stored state: read on every run, written only by a successful SCHEDULED run, under
// the reserved `step_state:<blockId>` key (servers/gateway/reports/step-state.js). Fixtures follow
// tests/reports-run-recipe.test.js; the step runner is a stub, so no sandbox is needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-step-state-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;

const { createDbClient } = await import("../servers/db.js");
const { createReport, getReport, getState, saveRecipe, setState, updateReportColumns } =
  await import("../servers/gateway/reports/store.js");
const { approveStep, proposeStep } = await import("../servers/gateway/reports/steps.js");
const { approveGoLive, ownerAuthorSealerFor, updateSettings } =
  await import("../servers/gateway/reports/approvals.js");
const { executeRun, startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { makeStateAccess, runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const { MAX_STEP_STATE_BYTES, stepStateKey } = await import("../servers/gateway/reports/step-state.js");
const { isReservedStateKey } = await import("../servers/gateway/reports/artifact-bridge.js");
const { main: cli } = await import("../scripts/cli/report-step-state.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 31);
const PROJECT = 7;
const SENDER = "ma-0011223344556677";
const T0 = 1_700_000_000_000;
const DAY = "2026-01-02";
const STEP_FILES = Object.freeze({ "run.py": "print('{}')\n" });

const ONE = Object.freeze({ blocks: [{ id: "fetch", type: "custom", settings: { step: "fetch" } }] });
const TWO = Object.freeze({
  blocks: [
    { id: "fetch", type: "custom", settings: { step: "fetch", params: { city: "a" } } },
    { id: "fetch2", type: "custom", settings: { step: "fetch", params: { city: "b" } } },
  ],
});
const FAILING = Object.freeze({
  blocks: [ONE.blocks[0], { id: "feed", type: "rss", settings: { url: "https://example.com/feed.xml" } }],
});

const open = [];
after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});
before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
});

let n = 0;
let dbFile = "";
async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  dbFile = join(dir, "crow.db");
  copyFileSync(MASTER, dbFile);
  const db = createDbClient(dbFile);
  open.push(db);
  return db;
}

function stepDeps() {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, crowHome: HOME, day: DAY };
}

/** Executor deps: a stub runner that records the stdin it was handed and answers `answer(args)`. */
function blockDeps(seen, answer) {
  return {
    ...stepDeps(),
    getSecrets: () => [],
    ensureEnv: async () => ({
      ok: true, dir: join(HOME, "env"), hash: "c".repeat(64), cacheDir: join(HOME, "cache"), built: false,
    }),
    runStep: async (args) => {
      seen.push({ state: args.state, params: args.params });
      const res = await answer(args);
      // A run with no items ends `empty`; every answer carries one so the runs below end `ok`.
      return res.ok === true && res.output.items === undefined
        ? { ...res, output: { items: [{ id: "a" }], ...res.output } }
        : res;
    },
    deliver: async () => {},
  };
}

function approvalsDeps(report) {
  return {
    ...stepDeps(),
    senderReady: async () => true,
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev }
      : null),
  };
}

async function liveReport(recipe = ONE) {
  const db = await freshDb();
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const { rows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  const { id } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly" });
  const saved = await saveRecipe(db, {
    reportId: id, recipe, authorKind: "owner",
    authorSeal: ownerAuthorSealerFor({ loadSeed: () => ({ seed: SEED }) }),
  });
  await updateReportColumns(db, id, {
    schedule_id: Number(rows[0].id), sender_account_id: SENDER, delivery_mode: "email_link",
    comment_tier_default: "c", comment_visibility: "own", ai_commentary: 0,
  });
  const report = { id, rev: saved.rev };
  await updateSettings(db, approvalsDeps(report), {
    reportId: id, settings: { sender_account_id: SENDER }, actor: OWNER,
  });
  const step = await proposeStep(db, stepDeps(), {
    reportId: id, stepKey: "fetch", language: "python", entry: "run.py", files: STEP_FILES,
    requirements: "", proposedBy: "owner",
  });
  await approveStep(db, stepDeps(), {
    reportId: id, stepKey: "fetch", rev: step.rev, bundleHash: step.bundleHash, actor: OWNER,
  });
  const deps = approvalsDeps(report);
  await approveGoLive(db, deps, { reportId: id, previewRunId: "prv-1", actor: OWNER });
  return { db, report, deps };
}

// One scheduled run per slot: a second run for the same slot is the same run.
let slot = 0;
async function runAs(db, reportId, trigger, deps) {
  const over = trigger === "schedule"
    ? { trigger, requestedBy: "schedule", scheduledFor: T0 + 1000 * (++slot) }
    : { trigger, requestedBy: "owner" };
  const { runId } = await startRun(db, { now: () => T0 }, { reportId: reportId, ...over });
  return runWithExpected(db, deps, runId);
}

const KEY = stepStateKey("fetch");

test("the first scheduled run is seeded from a stored value and the step sees it on stdin", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { seen: ["a"] });
  const seen = [];
  const out = await runAs(db, report.id, "schedule", { ...blockDeps(seen, async () => ({ ok: true, output: {} })), approvals: deps });
  assert.equal(out.status, "ok");
  assert.deepEqual(seen.map((s) => s.state), [{ seen: ["a"] }]);
});

test("a never-written step gets null", async () => {
  const { db, report, deps } = await liveReport();
  const seen = [];
  await runAs(db, report.id, "schedule", { ...blockDeps(seen, async () => ({ ok: true, output: {} })), approvals: deps });
  assert.deepEqual(seen.map((s) => s.state), [null]);
});

test("output.state is stored after a successful scheduled run, and the next run sees it", async () => {
  const { db, report, deps } = await liveReport();
  const seen = [];
  const d = { ...blockDeps(seen, async (a) => ({ ok: true, output: { state: { count: (a.state?.count ?? 0) + 1 } } })), approvals: deps };
  assert.equal((await runAs(db, report.id, "schedule", d)).status, "ok");
  assert.deepEqual(await getState(db, report.id, KEY), { count: 1 });
  await runAs(db, report.id, "schedule", d);
  assert.deepEqual(seen.map((s) => s.state), [null, { count: 1 }]);
  assert.deepEqual(await getState(db, report.id, KEY), { count: 2 });
});

test("a manual run reads the state but does not write it", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const seen = [];
  const d = { ...blockDeps(seen, async () => ({ ok: true, output: { state: { v: 2 } } })), approvals: deps };
  assert.equal((await runAs(db, report.id, "manual", d)).status, "ok");
  assert.deepEqual(seen.map((s) => s.state), [{ v: 1 }]);
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
});

test("a preview run reads the state but buffers no write", async () => {
  const { db, report } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const seen = [];
  const out = await runRecipe(db, blockDeps(seen, async () => ({ ok: true, output: { state: { v: 2 } } })), {
    report: await getReport(db, report.id), recipe: ONE, run: { trigger: "preview" },
  });
  assert.deepEqual(seen.map((s) => s.state), [{ v: 1 }]);
  assert.deepEqual(out.stateWrites, []);
  const manual = await runRecipe(db, blockDeps([], async () => ({ ok: true, output: { state: { v: 2 } } })), {
    report: await getReport(db, report.id), recipe: ONE, run: { trigger: "manual" },
  });
  assert.deepEqual(manual.stateWrites, [], "a manual run buffers nothing either");
});

test("a failed step does not write", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const out = await runAs(db, report.id, "schedule", {
    ...blockDeps([], async () => ({ ok: false, code: "exit_nonzero" })), approvals: deps,
  });
  assert.equal(out.status, "failed");
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
});

test("a run that fails after the step does not write", async () => {
  const { db, report, deps } = await liveReport(FAILING);
  await setState(db, report.id, KEY, { v: 1 });
  const out = await runAs(db, report.id, "schedule", {
    ...blockDeps([], async () => ({ ok: true, output: { state: { v: 2 } } })), approvals: deps,
  });
  assert.equal(out.status, "failed");
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
});

test("an oversized or non-JSON state is refused with a warning and the stored value is unchanged", async () => {
  const { db, report } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const run = (state) => runRecipe(db, blockDeps([], async () => ({ ok: true, output: { state } })), {
    report: { id: report.id }, recipe: ONE, run: { trigger: "schedule" },
  });
  const big = await run({ blob: "x".repeat(MAX_STEP_STATE_BYTES) });
  assert.deepEqual(big.stateWrites, []);
  assert.deepEqual(big.warnings, [{ source: "fetch", message: "custom_state_invalid" }]);
  const bad = await run({ nope: undefined });
  assert.deepEqual(bad.stateWrites, []);
  assert.deepEqual(bad.warnings, [{ source: "fetch", message: "custom_state_invalid" }]);
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
});

test("absent state leaves the stored value unchanged; null clears it", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const answer = { output: {} };
  const d = { ...blockDeps([], async () => ({ ok: true, ...answer })), approvals: deps };
  await runAs(db, report.id, "schedule", d);
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
  answer.output = { state: null };
  await runAs(db, report.id, "schedule", d);
  assert.equal(await getState(db, report.id, KEY), null);
});

test("step_state keys are reserved: no block or bot write can forge one", async () => {
  assert.equal(isReservedStateKey(KEY), true);
  const stateWrites = [];
  const { setState: blockSet } = makeStateAccess({ stateWrites, buffered: new Map() });
  assert.throws(() => blockSet(KEY, { x: 1 }), (err) => err.code === "reserved_state_key");
  assert.equal(stateWrites.length, 0);
  // A buffered list that carries the key without the executor's marker is dropped by the engine.
  const { db, report, deps } = await liveReport();
  const out = await runAs(db, report.id, "schedule", {
    ...blockDeps([], async () => ({ ok: true, output: {} })),
    approvals: deps,
    runBlocks: async () => ({
      items: [{ id: "a" }], stateWrites: [{ key: KEY, value: { forged: true } }, { key: "seen:b", value: 1 }],
    }),
  });
  assert.equal(out.status, "ok");
  assert.equal(await getState(db, report.id, KEY), null);
  assert.equal(await getState(db, report.id, "seen:b"), 1);
});

test("two custom blocks keep separate state", async () => {
  const { db, report, deps } = await liveReport(TWO);
  const seen = [];
  const d = {
    ...blockDeps(seen, async (a) => ({ ok: true, output: { state: { city: a.params.city, n: (a.state?.n ?? 0) + 1 } } })),
    approvals: deps,
  };
  await runAs(db, report.id, "schedule", d);
  await runAs(db, report.id, "schedule", d);
  assert.deepEqual(await getState(db, report.id, stepStateKey("fetch")), { city: "a", n: 2 });
  assert.deepEqual(await getState(db, report.id, stepStateKey("fetch2")), { city: "b", n: 2 });
});

test("a delivery that throws leaves the step state unchanged; a good delivery stores it", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const base = blockDeps([], async () => ({ ok: true, output: { state: { v: 2 } } }));
  await runAs(db, report.id, "schedule", { ...base, approvals: deps, deliver: async () => { throw new Error("smtp down"); } });
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
  const out = await runAs(db, report.id, "schedule", { ...base, approvals: deps });
  assert.equal(out.status, "ok");
  assert.deepEqual(await getState(db, report.id, KEY), { v: 2 });
});

test("a report deleted mid-run does not collect step state", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const d = blockDeps([], async () => ({ ok: true, output: { state: { v: 2 } } }));
  const out = await runAs(db, report.id, "schedule", {
    ...d, approvals: deps,
    deliver: async () => { throw new Error("must not deliver"); },
    writeVersion: async () => {
      await db.execute({ sql: "DELETE FROM reports WHERE id = ?", args: [report.id] });
      return { artifactVersion: 1 };
    },
  });
  assert.equal(out.status, "failed");
  const { rows } = await db.execute({ sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?", args: [report.id, KEY] });
  assert.equal(rows.length === 0 || rows[0].value_json === JSON.stringify({ v: 1 }), true);
  assert.notEqual(rows[0]?.value_json, JSON.stringify({ v: 2 }));
});

test("a preview through executeRun shows custom_state_invalid and writes nothing", async () => {
  const { db, report, deps } = await liveReport();
  await setState(db, report.id, KEY, { v: 1 });
  const { runId } = await startRun(db, { now: () => T0 }, { reportId: report.id, trigger: "preview", requestedBy: "owner" });
  const out = await runWithExpected(db, {
    ...blockDeps([], async () => ({ ok: true, output: { state: { blob: "x".repeat(MAX_STEP_STATE_BYTES) } } })), approvals: deps,
  }, runId);
  assert.notEqual(out.status, null);
  const { rows } = await db.execute({ sql: "SELECT block_log_json FROM report_runs WHERE id = ?", args: [runId] });
  assert.match(String(rows[0].block_log_json), /custom_state_invalid/);
  assert.deepEqual(await getState(db, report.id, KEY), { v: 1 });
});

test("a preview runRecipe shows the invalid-state note for a bad value", async () => {
  const { db, report } = await liveReport();
  const out = await runRecipe(db, blockDeps([], async () => ({ ok: true, output: { state: { nope: undefined } } })), {
    report: await getReport(db, report.id), recipe: ONE, run: { trigger: "preview" },
  });
  assert.deepEqual(out.warnings, [{ source: "fetch", message: "custom_state_invalid" }]);
  assert.deepEqual(out.stateWrites, []);
});

test("positive control: an entry carrying the Symbol is admitted through runBlocks", async () => {
  const { db, report, deps } = await liveReport();
  const out = await runAs(db, report.id, "schedule", {
    ...blockDeps([], async () => ({ ok: true, output: {} })),
    approvals: deps,
    runBlocks: async () => {
      const stateWrites = [];
      makeStateAccess({ stateWrites, buffered: new Map() }).writeStepState("fetch", { ok: 1 });
      return { items: [{ id: "a" }], stateWrites };
    },
  });
  assert.equal(out.status, "ok");
  assert.deepEqual(await getState(db, report.id, KEY), { ok: 1 });
});

/* ------------------------------------------------------------------------------- the CLI */

async function runCli(db, ...argv) {
  let o = "";
  let e = "";
  const code = await cli({
    argv, env: { CROW_DB_PATH: dbFile, CROW_HOME: HOME, CROW_DATA_DIR: join(root, "master") },
    stdout: { write: (s) => { o += s; } }, stderr: { write: (s) => { e += s; } },
  });
  return { code, o, e };
}

test("the CLI shows, seeds and clears a custom block's state", async () => {
  const { db, report } = await liveReport();
  let r = await runCli(db, report.id, "fetch", "--show");
  assert.deepEqual([r.code, r.o], [0, "no state stored\n"]);
  const file = join(root, "seed.json");
  writeFileSync(file, JSON.stringify({ listings: ["a", "b"] }));
  r = await runCli(db, report.id, "fetch", "--seed", file);
  assert.equal(r.code, 0, r.e);
  assert.deepEqual(await getState(db, report.id, KEY), { listings: ["a", "b"] });
  r = await runCli(db, report.id, "fetch", "--show");
  assert.deepEqual(JSON.parse(r.o), { listings: ["a", "b"] });
  r = await runCli(db, report.id, "fetch", "--clear");
  assert.equal(r.code, 0, r.e);
  assert.equal(await getState(db, report.id, KEY), null);
  const { rows } = await db.execute({ sql: "SELECT 1 FROM report_state WHERE report_id = ? AND key = ?", args: [report.id, KEY] });
  assert.equal(rows.length, 0, "the row itself is gone");
});

test("the CLI refuses an unknown report, a non-custom or unknown block, and a bad seed", async () => {
  const recipe = { blocks: [...ONE.blocks, { id: "note", type: "text", settings: { content: "hi" } }] };
  const { db, report } = await liveReport(recipe);
  let r = await runCli(db, "rpt-0000000000000000", "fetch", "--show");
  assert.equal(r.code, 1);
  assert.match(r.e, /no report/);
  r = await runCli(db, report.id, "note", "--show");
  assert.equal(r.code, 1);
  assert.match(r.e, /not a custom block/);
  r = await runCli(db, report.id, "ghost", "--clear");
  assert.equal(r.code, 1);
  const bad = join(root, "bad.json");
  writeFileSync(bad, "{not json");
  assert.equal((await runCli(db, report.id, "fetch", "--seed", bad)).code, 1);
  writeFileSync(bad, JSON.stringify({ blob: "x".repeat(MAX_STEP_STATE_BYTES) }));
  assert.equal((await runCli(db, report.id, "fetch", "--seed", bad)).code, 1);
  writeFileSync(bad, "[1]");
  assert.equal((await runCli(db, report.id, "fetch", "--seed", bad)).code, 1);
  assert.equal(await getState(db, report.id, KEY), null, "nothing was stored by a refused seed");
});
