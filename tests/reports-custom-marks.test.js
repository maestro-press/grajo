// Task 2 of the layered map: the `custom` block's `output.marks` paints a layer onto the run's items.
//
// A custom step is bot-approved code, so its marks are untrusted input: they may only write the map's own
// two marker fields (`_map_shape`, `_map_label`) onto a CLONE of an item the flow already carried. They
// never add an item, never alter another field, never make an allow-list trust a URL it would not trust
// without them, and never reach a table or a card as a column.
//
// Two halves: the transformation itself (`applyMarks`, the block's own exported helper) and the blocks
// that read it need no database; the wiring through a real custom step (a stubbed runner behind a real
// approved step) does, so those few tests build their database on first use.
//
// The registry is imported FIRST on purpose: a block module reached directly sits in a cycle
// (`blocks/index.js` → `custom.js` → `document.js` → `artifact-bridge.js` → `store.js` → `blocks/index.js`),
// and its `BLOCKS` record then reads `customBlock` while that binding is still uninitialised. Entering
// through the registry evaluates `custom.js` to completion first, which is how production loads it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-custom-marks-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const HOME = process.env.CROW_HOME;

let dbHandle = null;
let stepFixture = null;

await import("../servers/gateway/reports/blocks/index.js");
const { applyMarks, customBlock, DEFAULT_MARKS_KEY_FIELD, MAX_MARKS } =
  await import("../servers/gateway/reports/blocks/custom.js");
const { tableBlock } = await import("../servers/gateway/reports/blocks/present/table.js");
const { cardsBlock } = await import("../servers/gateway/reports/blocks/present/cards.js");
const { assembleDocument, itemLinks, isMapMarkerField } =
  await import("../servers/gateway/reports/document.js");
const { isUntrustedItem, markUntrusted } = await import("../servers/gateway/reports/untrusted-items.js");

after(() => {
  try { dbHandle?.close(); } catch { /* closed */ }
  rmSync(root, { recursive: true, force: true });
});

const URL_A = "https://example.com/a";
const URL_B = "https://example.com/b";
const items = () => ([
  { URL: URL_A, title: "A", price: 1 },
  { URL: URL_B, title: "B" },
]);
const notesOf = (answer) => answer.notes.map((note) => note.message);

/* ------------------------------------------------------------------- the block setting */

test("validate takes marksKeyField as a non-empty item field name within its cap", () => {
  assert.deepEqual(customBlock.validate({ step: "fetch" }), []);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: "URL" }), []);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: "attributes.id" }), []);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: "a".repeat(200) }), []);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: "a".repeat(201) }), ["marksKeyField"]);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: "" }), ["marksKeyField"]);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: "   " }), ["marksKeyField"]);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: 7 }), ["marksKeyField"]);
  assert.deepEqual(customBlock.validate({ step: "fetch", marksKeyField: null }), ["marksKeyField"]);
});

/* ------------------------------------------------------------------- painting the layer */

test("a mark paints its item's clone and nothing else in the flow changes", () => {
  const flow = items();
  const out = applyMarks(flow, [{ key: URL_A, shape: "new", label: "A1" }], DEFAULT_MARKS_KEY_FIELD);

  assert.equal(out.items.length, 2, "marks add no item");
  assert.deepEqual(out.items[0], {
    URL: URL_A, title: "A", price: 1, _map_shape: "new", _map_label: "A1",
  });
  assert.equal(out.items[1], flow[1], "an item no mark names is handed on as it is");
  assert.equal(Object.hasOwn(flow[0], "_map_shape"), false, "the flow's own item is never edited in place");
  assert.equal(Object.hasOwn(flow[0], "_map_label"), false);
  assert.deepEqual(notesOf(out), [], "a clean layer says nothing");
});

test("every shape is accepted, and a label is a layer letter and a pin number", () => {
  const flow = [
    { URL: "https://example.com/new" },
    { URL: "https://example.com/cut" },
    { URL: "https://example.com/removed" },
    { URL: "https://example.com/other" },
  ];
  const out = applyMarks(flow, [
    { key: "https://example.com/new", shape: "new", label: "A1" },
    { key: "https://example.com/cut", shape: "cut", label: "AB12" },
    { key: "https://example.com/removed", shape: "removed", label: "ABC1234" },
    { key: "https://example.com/other", shape: "other", label: "Z9" },
  ], DEFAULT_MARKS_KEY_FIELD);
  assert.deepEqual(
    out.items.map((item) => [item._map_shape, item._map_label]),
    [["new", "A1"], ["cut", "AB12"], ["removed", "ABC1234"], ["other", "Z9"]],
  );
  assert.deepEqual(notesOf(out), []);
});

test("the key is matched against `URL` by default, and against marksKeyField when the recipe names one", () => {
  const byUrl = applyMarks([{ URL: URL_B, title: "B" }], [{ key: URL_B, shape: "new", label: "A1" }], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(byUrl.items[0]._map_label, "A1", "the default key field is URL");

  const lowerCase = applyMarks([{ url: URL_B }], [{ key: URL_B, shape: "new", label: "A1" }], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(Object.hasOwn(lowerCase.items[0], "_map_label"), false, "the match is exact, never case-folded");
  assert.deepEqual(notesOf(lowerCase), ["marks_unmatched:1"]);

  const byId = applyMarks(
    [{ id: "k1", URL: URL_A }, { id: "k2", URL: URL_B }],
    [{ key: "k2", shape: "cut", label: "B2" }],
    "id",
  );
  assert.equal(Object.hasOwn(byId.items[0], "_map_label"), false);
  assert.equal(byId.items[1]._map_label, "B2");

  const byPath = applyMarks(
    [{ attributes: { id: "k1" } }, { attributes: { id: "k2" } }],
    [{ key: "k2", shape: "new", label: "A7" }],
    "attributes.id",
  );
  assert.equal(byPath.items[1]._map_label, "A7", "a dotted path is the same reader every block uses");

  const numeric = applyMarks([{ id: 5 }], [{ key: "5", shape: "new", label: "A1" }], "id");
  assert.equal(Object.hasOwn(numeric.items[0], "_map_label"), false, "a value is never coerced to a key");
  assert.deepEqual(notesOf(numeric), ["marks_unmatched:1"]);
});

test("a later mark for the same key wins", () => {
  const out = applyMarks([{ URL: URL_A }], [
    { key: URL_A, shape: "new", label: "A1" },
    { key: URL_A, shape: "cut", label: "B2" },
  ], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(out.items[0]._map_shape, "cut");
  assert.equal(out.items[0]._map_label, "B2");
  assert.deepEqual(notesOf(out), []);
});

/* --------------------------------------------------------------- what a mark may not do */

test("a bad mark is dropped and counted, never applied", () => {
  const flow = [{ URL: URL_A, title: "A" }];
  const out = applyMarks(flow, [
    { key: URL_A, shape: "new", label: "A1" },
    null,
    "not a mark",
    { key: "https://example.com/x", shape: "Nope", label: "A1" },
    { key: "https://example.com/x", shape: "new", label: "A12345" },
    { key: "https://example.com/x", shape: "new", label: "ABCD1" },
    { key: "https://example.com/x", shape: "new", label: "a1" },
    { key: "https://example.com/x", shape: "new", label: 12 },
    { key: "k".repeat(2049), shape: "new", label: "A1" },
    { key: 7, shape: "new", label: "A1" },
    { key: undefined, shape: "new", label: "A1" },
  ], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]._map_label, "A1", "the one good mark is applied");
  assert.deepEqual(notesOf(out), ["marks_refused:10"]);
});

test("a key of exactly the cap is accepted, one byte over is refused", () => {
  const atCap = "k".repeat(2048);
  const kept = applyMarks([{ URL: atCap }], [{ key: atCap, shape: "new", label: "A1" }], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(kept.items[0]._map_label, "A1");
  assert.deepEqual(notesOf(kept), []);

  const over = applyMarks([{ URL: atCap }], [{ key: atCap + "k", shape: "new", label: "A1" }], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(Object.hasOwn(over.items[0], "_map_label"), false);
  assert.deepEqual(notesOf(over), ["marks_refused:1"]);
});

test("only the first 300 marks are read", () => {
  const base = "https://example.com/i";
  const flow = Array.from({ length: 301 }, (_, k) => ({ URL: base + k }));
  const marks = flow.map((item) => ({ key: item.URL, shape: "new", label: "A1" }));
  const out = applyMarks(flow, marks, DEFAULT_MARKS_KEY_FIELD);

  assert.equal(MAX_MARKS, 300);
  assert.equal(out.items.length, 301, "the cap drops marks, never items");
  assert.equal(out.items[299]._map_label, "A1", "the 300th mark is read");
  assert.equal(Object.hasOwn(out.items[300], "_map_label"), false, "the 301st is not");
  assert.deepEqual(notesOf(out), ["marks_capped"]);
});

test("a mark that matches nothing is counted and changes nothing", () => {
  const flow = items();
  const out = applyMarks(flow, [
    { key: URL_B, shape: "cut", label: "B2" },
    { key: "https://example.com/absent", shape: "new", label: "C3" },
    { key: "https://example.com/absent-2", shape: "new", label: "D4" },
  ], DEFAULT_MARKS_KEY_FIELD);
  assert.deepEqual(out.items.map((item) => item._map_label), [undefined, "B2"]);
  assert.deepEqual(notesOf(out), ["marks_unmatched:2"]);
});

test("marks on a flow with no items add nothing and are all unmatched", () => {
  const out = applyMarks([], [{ key: URL_A, shape: "new", label: "A1" }], DEFAULT_MARKS_KEY_FIELD);
  assert.deepEqual(out.items, []);
  assert.deepEqual(notesOf(out), ["marks_unmatched:1"]);
});

/* ------------------------------------------------------- a layer replaces, it does not stack */

test("incoming marker fields are removed before the layer is painted", () => {
  const stale = { URL: URL_A, title: "A", _map_shape: "cut", _map_label: "Z9" };
  const fresh = { URL: URL_B, title: "B" };
  const out = applyMarks([stale, fresh], [{ key: URL_B, shape: "removed", label: "B3" }], DEFAULT_MARKS_KEY_FIELD);

  assert.equal(Object.hasOwn(out.items[0], "_map_shape"), false, "the old layer does not survive");
  assert.equal(Object.hasOwn(out.items[0], "_map_label"), false);
  assert.deepEqual(out.items[1], { URL: URL_B, title: "B", _map_shape: "removed", _map_label: "B3" });
  assert.equal(stale._map_shape, "cut", "the carried item is never edited in place");
  assert.equal(stale._map_label, "Z9");

  // An empty layer is still a layer: it clears what an earlier one painted.
  const cleared = applyMarks([stale], [], DEFAULT_MARKS_KEY_FIELD);
  assert.equal(Object.hasOwn(cleared.items[0], "_map_shape"), false);
  assert.equal(Object.hasOwn(cleared.items[0], "_map_label"), false);
  assert.deepEqual(notesOf(cleared), []);
});

/* ---------------------------------------------------------------- allow-lists are unchanged */

test("the assembly's allowed links are the same before and after a layer", () => {
  const trusted = { URL: "https://example.com/trusted", title: "T" };
  const fromStep = { URL: "https://evil.example/from-step", title: "S" };
  // A step's own item, exactly what an earlier custom block hands on: data only, never evidence.
  markUntrusted([fromStep]);

  const before = assembleDocument({ items: [trusted, fromStep], sections: [] });
  assert.ok(before.allowedLinks.includes("https://example.com/trusted"), "the flow's own URL is allowed");
  assert.ok(
    !before.allowedLinks.some((link) => link.includes("evil.example")),
    "a step's own URL is never allowed",
  );

  const out = applyMarks([trusted, fromStep], [
    { key: trusted.URL, shape: "new", label: "A1" },
    { key: fromStep.URL, shape: "cut", label: "B2" },
  ], DEFAULT_MARKS_KEY_FIELD);
  const after = assembleDocument({ items: out.items, sections: [] });

  assert.deepEqual(after.allowedLinks, before.allowedLinks, "the full allowed-links list is unchanged");
  assert.deepEqual(itemLinks(out.items), itemLinks([trusted, fromStep]), "and so is what items contribute");
  assert.equal(isUntrustedItem(out.items[1]), true, "a clone of an untrusted item is untrusted too");
  assert.equal(out.items[1]._map_label, "B2", "and it still carries the mark it was given");
});

/* ------------------------------------------------------------------- the presentation */

test("a table never shows the map's marker fields, even when a recipe names them", () => {
  const flow = [{ title: "kept", _map_shape: "new", _map_label: "A1" }];
  const out = tableBlock.run(
    { block: { settings: { columns: ["title", "_map_shape", "_map_label"] } }, blockId: "t1" },
    { items: flow, sections: [] },
  );
  const markdown = out.sections[0].markdown;
  assert.match(markdown, /\| title \|/, "the recipe's own column is shown");
  assert.ok(!markdown.includes("_map_shape"), "the marker name is not a column");
  assert.ok(!markdown.includes("_map_label"));
  assert.ok(!markdown.includes("A1"), "and the marker's value is not a cell");
  assert.ok(!/\| new \|/.test(markdown));

  const onlyMarkers = tableBlock.run(
    { block: { settings: { columns: ["_map_shape"] } }, blockId: "t1" },
    { items: flow, sections: [] },
  );
  assert.deepEqual(onlyMarkers.sections, [], "a table with no column left to show adds no section");
});

test("cards never show the map's marker fields either", () => {
  const flow = [{ title: "kept", _map_shape: "new", _map_label: "A1" }];
  const out = cardsBlock.run(
    { block: { settings: { fields: ["title", "_map_label"] } }, blockId: "c1" },
    { items: flow, sections: [] },
  );
  const markdown = out.sections[0].markdown;
  assert.match(markdown, /\*\*title\*\*: kept/);
  assert.ok(!markdown.includes("_map_label"));
  assert.ok(!markdown.includes("A1"));

  const onlyMarkers = cardsBlock.run(
    { block: { settings: { fields: ["_map_shape"] } }, blockId: "c1" },
    { items: flow, sections: [] },
  );
  assert.deepEqual(onlyMarkers.sections, [], "cards with no field left to show add no section");
});

test("the reserved prefix is only a field name's beginning", () => {
  assert.equal(isMapMarkerField("_map_shape"), true);
  assert.equal(isMapMarkerField("_map_label"), true);
  assert.equal(isMapMarkerField("_map_anything"), true);
  assert.equal(isMapMarkerField("URL"), false);
  assert.equal(isMapMarkerField("attributes._map_label"), false, "the item's own nested key is not reserved");
  assert.equal(isMapMarkerField(7), false);
});

/* ----------------------------------------------------- through the block, behind a real step */

const SEED = Buffer.alloc(32, 29);
const T0 = 1_700_000_000_000;
const DAY = "2026-01-02";
const FILES = Object.freeze({ "run.py": "print('{}')\n" });

/** The step's own answer for the next call (the stubbed runner reads it). */
let stepOutput = {};

function deps(fixture) {
  return {
    loadSeed: () => ({ seed: SEED }),
    now: () => T0,
    crowHome: HOME,
    day: DAY,
    ensureEnv: async () => ({
      ok: true, dir: fixture.envDir, hash: "c".repeat(64), cacheDir: join(HOME, "cache"), built: false,
    }),
    runStep: async () => ({ ok: true, output: stepOutput }),
  };
}

/** One report with one approved step, built on first use: only the tests below need a database. */
async function ensureStep() {
  if (stepFixture) return stepFixture;
  const { createDbClient } = await import("../servers/db.js");
  const { createReport } = await import("../servers/gateway/reports/store.js");
  const { approveStep, proposeStep } = await import("../servers/gateway/reports/steps.js");
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
  dbHandle = createDbClient(join(root, "master", "crow.db"));
  const { id } = await createReport(dbHandle, {
    projectId: 7, owner: "owner", botId: "bot-1", title: "Weekly listings",
  });
  const seam = deps({ envDir: "" });
  const step = await proposeStep(dbHandle, seam, {
    reportId: id, stepKey: "fetch", language: "python", entry: "run.py", files: FILES,
    requirements: "jinja2==3.1.4\n", proposedBy: "owner",
  });
  await approveStep(dbHandle, seam, {
    reportId: id, stepKey: "fetch", rev: step.rev, bundleHash: step.bundleHash,
    actor: Object.freeze({ kind: "owner" }),
  });
  const envDir = join(HOME, "reports", id, "env", "python");
  mkdirSync(envDir, { recursive: true });
  stepFixture = { db: dbHandle, reportId: id, envDir };
  return stepFixture;
}

/** Run the custom block once with the given flow items, block settings and step answer. */
async function runBlock({ flowItems = [], sections = [], settings = { step: "fetch" }, answer = {} } = {}) {
  const fixture = await ensureStep();
  stepOutput = answer;
  const ctx = {
    db: fixture.db,
    deps: deps(fixture),
    report: { id: fixture.reportId },
    // The schedule is the trigger that spends no extra-step budget: the marks contract is trigger-free.
    run: { trigger: "schedule" },
    block: { id: "c1", type: "custom", settings },
    blockId: "c1",
    getState: async () => null,
    writeStepState: () => {},
  };
  return customBlock.run(ctx, { items: flowItems, sections });
}

test("the block hands the flow's items on with the layer its marks name", async () => {
  const flow = [{ URL: URL_A, title: "A" }, { URL: URL_B, title: "B" }];
  const out = await runBlock({
    flowItems: flow,
    answer: { marks: [{ key: URL_B, shape: "new", label: "A1" }] },
  });
  assert.equal(out.items.length, 2);
  assert.equal(Object.hasOwn(out.items[0], "_map_label"), false);
  assert.equal(out.items[1]._map_label, "A1");
  assert.equal(out.items[1]._map_shape, "new");
  assert.equal(out.warnings, undefined);
});

test("the block matches the key field its settings name", async () => {
  const out = await runBlock({
    flowItems: [{ id: "k1", URL: URL_A }, { id: "k2", URL: URL_B }],
    settings: { step: "fetch", marksKeyField: "id" },
    answer: { marks: [{ key: "k2", shape: "cut", label: "B2" }] },
  });
  assert.equal(out.items[1]._map_label, "B2");
  assert.equal(Object.hasOwn(out.items[0], "_map_label"), false);
});

test("output.items replaces the flow's items, so the marks are ignored and the block says so", async () => {
  const out = await runBlock({
    flowItems: items(),
    answer: {
      items: [{ title: "the step's own" }],
      marks: [{ key: URL_A, shape: "new", label: "A1" }],
    },
  });
  assert.equal(out.items.length, 1);
  assert.deepEqual(out.items[0], { title: "the step's own" });
  assert.equal(isUntrustedItem(out.items[0]), true, "a step's own items stay untrusted");
  assert.deepEqual(out.warnings, [{ message: "marks_ignored_items_replaced" }]);
});

test("a marks list that is not a list is bad output", async () => {
  await assert.rejects(
    () => runBlock({ flowItems: items(), answer: { marks: "A1" } }),
    (err) => err.code === "bad_output",
  );
});

test("the block's advisory notes keep their order and none is lost", async () => {
  const out = await runBlock({
    flowItems: items(),
    answer: {
      marks: [{ key: URL_A, shape: "nope", label: "A1" }],
      email: { to: "someone" },
      state: () => {},
    },
  });
  assert.deepEqual(out.warnings, [
    { message: "marks_refused:1" },
    { message: "custom_email_invalid" },
    { message: "custom_state_invalid" },
  ]);
});

/* -------------------------------- a failed step says WHY: `detail` on the entry the block records */

// Backlog 114: a failed step used to be recorded as the bare code word `exit_nonzero`, so the run's block
// log said nothing about why. `custom-step.js` keeps the redacted tail of the step's stderr and hands it
// back as `detail`; this block carries it onto the failure entry (`sourceError.detail`) the executor turns
// into the run's block-log entry, and nowhere else (never a section, never the document, never a mail
// body). The stub below is a failing runner: the block's own success harness above cannot express one.
const STEP_SECRET = "rpt_step_stderr_placeholder_7Hn3VpLk9";

/** The block, run once against a runner that fails and says `stderr`. */
async function runFailingBlock(stderr) {
  const fixture = await ensureStep();
  const ctx = {
    db: fixture.db,
    deps: {
      ...deps(fixture),
      getSecrets: () => [STEP_SECRET],
      runStep: async () => ({ ok: false, code: "exit_nonzero", error: "exit_nonzero", stderr }),
    },
    report: { id: fixture.reportId },
    run: { trigger: "schedule" },
    block: { id: "c1", type: "custom", settings: { step: "fetch" } },
    blockId: "c1",
    getState: async () => null,
    writeStepState: () => {},
  };
  return customBlock.run(ctx, { items: [], sections: [] });
}

test("a failed step's entry carries its redacted stderr tail as detail, and adds nothing to the flow", async () => {
  const out = await runFailingBlock(
    `Traceback (most recent call last):\n  File "/bundle/run.py", line 2\nKeyError: '${STEP_SECRET}'\n`,
  );
  assert.equal(out.items, undefined, "a failed step adds no items to the flow");
  assert.equal(out.sections, undefined, "and no document section");
  assert.equal(out.email, undefined, "and no mail body");
  assert.equal(out.sourceError.message, "exit_nonzero", "the entry still names the failure code");
  const detail = out.sourceError.detail;
  assert.equal(typeof detail, "string");
  assert.match(detail, /^Traceback \(most recent call last\): File "\/bundle\/run\.py", line 2 KeyError/,
    "the traceback is one flattened line: " + detail);
  assert.equal(detail.includes(STEP_SECRET), false, "the credential never reaches the run's log");
  assert.match(detail, /\[redacted\]/, "it is in the log as the redaction marker");
  assert.equal(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(detail), false, "no control character survives");
  assert.equal(detail, detail.replace(/\s+/g, " "), "no run of whitespace survives");
});

test("the block carries the TAIL of the stderr, at most 600 characters", async () => {
  const out = await runFailingBlock("y".repeat(5000) + "\n\n  the last words\n");
  const detail = out.sourceError.detail;
  assert.equal(detail.length, 600, "the cap is 600 characters: " + detail.length);
  assert.ok(detail.endsWith("the last words"), "and it is the tail, where the reason is: " + detail.slice(-40));
  assert.equal(detail.startsWith("y"), true);
});

test("a failing step that says nothing answers exactly as it always did", async () => {
  const quiet = await runFailingBlock("");
  assert.deepEqual(quiet, { sourceError: { message: "exit_nonzero" } }, "no stderr, no detail key");
  const blank = await runFailingBlock("\n\t \n");
  assert.deepEqual(blank, { sourceError: { message: "exit_nonzero" } }, "whitespace alone is no detail");
});

test("a success carries no detail at all", async () => {
  const out = await runBlock({ flowItems: [], answer: { items: [] } });
  assert.equal("sourceError" in out, false, "a success has no failure entry");
  assert.equal(JSON.stringify(out).includes("detail"), false, "and nothing of the sort anywhere in its answer");
});