/**
 * Guard for the `bundle-tests` job in .github/workflows/test.yml: its matrix must
 * list exactly the bundles that carry their own Node tests (a test/ or tests/
 * folder with *.test.js files) and a package-lock.json. A bundle that gains tests
 * without being listed would never gate a merge, which is how the tax add-on's
 * suite went unrun in CI until 2026-11-29.
 *
 * The workflow is read as text (the repo has no YAML dependency).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const yaml = readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8");

// A bundle with Node tests that is not in the matrix yet, and why. An entry here
// must be removed in the change that adds the bundle to the matrix.
const PENDING = {};

function bundlesWithNodeTests() {
  const dir = join(ROOT, "bundles");
  return readdirSync(dir)
    .filter((id) => statSync(join(dir, id)).isDirectory())
    .filter((id) => existsSync(join(dir, id, "package-lock.json")))
    .filter((id) => ["test", "tests"].some((t) => {
      const p = join(dir, id, t);
      return existsSync(p) && readdirSync(p).some((f) => f.endsWith(".test.js"));
    }))
    .sort();
}

function jobBlock(key) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => l === `  ${key}:`);
  assert.ok(start >= 0, `job ${key} exists`);
  let end = lines.findIndex((l, i) => i > start && /^  [a-z][a-z0-9-]*:\s*$/.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join("\n");
}

test("bundle-tests matrix lists every bundle with its own Node tests and lockfile", () => {
  const m = jobBlock("bundle-tests").match(/^\s+bundle: \[([^\]]*)\]\s*$/m);
  assert.ok(m, "matrix.bundle is a one-line list");
  const listed = m[1].split(",").map((s) => s.trim()).filter(Boolean);
  assert.deepEqual([...listed].sort(), listed, "the list is sorted");
  const expected = bundlesWithNodeTests().filter((id) => !(id in PENDING));
  assert.deepEqual(listed, expected);
  for (const id of Object.keys(PENDING)) {
    assert.ok(bundlesWithNodeTests().includes(id), `pending ${id} still has Node tests and a lockfile`);
    assert.ok(!listed.includes(id), `${id} is in the matrix, so remove it from PENDING`);
  }
});

test("bundle-tests installs the bundle's own locked deps and runs its tests", () => {
  const job = jobBlock("bundle-tests");
  assert.match(job, /npm ci --prefix bundles\/\$\{\{ matrix\.bundle \}\}/);
  assert.match(job, /node --test "\$dir"\/\*\.test\.js/);
  assert.match(job, /fail-fast: false/);
  assert.doesNotMatch(job, /^    name:/m, "unnamed, like every job in test.yml");
  assert.doesNotMatch(job, /continue-on-error/, "a red bundle suite shows red");
});

// The recover-db liveness gate test (tests/recover-crow-db.test.js) skips its
// open-handle case when the machine has neither lsof nor fuser, and the CI
// images ship neither — so the suite job installs lsof and fails the step if it
// is still missing, instead of letting that test skip unnoticed in CI.
test("the suite job installs lsof and verifies it, so the recover-db liveness gate test runs", () => {
  const job = jobBlock("suite");
  assert.match(job, /\bnpm test\b/, "the suite job runs the full suite");
  const install = job.split("\n").filter((l) => /apt-get install/.test(l) && /\blsof\b/.test(l));
  assert.ok(install.length > 0, "no apt-get install line in the suite job installs lsof");
  const line = install[0];
  // The retry pattern: try the install first, only re-run apt-get update on failure.
  assert.ok(line.indexOf("apt-get install") < line.indexOf("apt-get update"), "apt-get update must come after the first install attempt, not before it");
  const check = job.split("\n").filter((l) => /command -v lsof\b/.test(l));
  assert.equal(check.length, 1, "expected exactly one `command -v lsof` check in the suite job");
  assert.match(check[0], /exit 1/, "the lsof check must fail the step when lsof is not installed");
  assert.ok(job.indexOf(check[0]) > job.indexOf(line), "the `command -v lsof` check runs after the install");
});

// --- concurrency groups: a main push is never displaced by a later one ------
// A new run in a group cancels runs still WAITING or BLOCKED in that group, even
// when `cancel-in-progress: false`. Keying the group on the ref therefore means
// three quick pushes to main drop the middle push's verification run, so a main
// commit can end up with no check-runs at all. Non-pull-request runs are keyed on
// the commit instead: each one gets its own group and a later push can neither
// cancel nor displace an earlier one. Pull-request runs stay keyed on the ref, so
// a superseded PR push cancels the previous one.
//
// The workflows are read as text (the repo has no YAML dependency).

const CONCURRENCY_WORKFLOWS = [
  { path: ".github/workflows/test.yml", prefix: "test-", keyedOnWorkflow: true },
  { path: ".github/workflows/python-bundles.yml", prefix: "python-bundles-", keyedOnWorkflow: false },
];

/** The top-level `concurrency:` block of a workflow, as its own text. */
function concurrencyBlock(text, path) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^concurrency:\s*$/.test(l));
  assert.ok(start >= 0, `${path}: no top-level concurrency: block`);
  const block = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { block.push(""); continue; }
    if (!/^[ \t]/.test(line)) break; // back to a top-level key
    block.push(line);
  }
  assert.ok(block.length > 0, `${path}: concurrency: block is empty`);
  return block.join("\n");
}

function concurrencyValue(block, key, path) {
  const m = new RegExp(`^\\s+${key}:\\s*(.+?)\\s*$`, "m").exec(block);
  assert.ok(m, `${path}: concurrency.${key} is missing`);
  return m[1];
}

test("every CI workflow keys its concurrency group on the commit for non-PR runs", () => {
  for (const wf of CONCURRENCY_WORKFLOWS) {
    const text = readFileSync(join(ROOT, wf.path), "utf8");
    const block = concurrencyBlock(text, wf.path);
    const group = concurrencyValue(block, "group", wf.path);

    assert.ok(group.startsWith(wf.prefix), `${wf.path}: concurrency group '${group}' should start with '${wf.prefix}'`);
    if (wf.keyedOnWorkflow) {
      assert.ok(group.includes("github.workflow"), `${wf.path}: concurrency group '${group}' should name the workflow, so runs of another workflow never share it`);
    }
    assert.ok(
      group.includes("github.event_name == 'pull_request' && github.ref || github.sha"),
      `${wf.path}: concurrency group '${group}' must be keyed on the ref for a pull request and on the commit for a push`,
    );
    assert.doesNotMatch(
      group,
      /\$\{\{\s*github\.ref\s*\}\}$/,
      `${wf.path}: concurrency group '${group}' ends with a bare github.ref, so every push to main shares one group and a later push displaces an earlier one`,
    );

    assert.equal(
      concurrencyValue(block, "cancel-in-progress", wf.path),
      "${{ github.event_name == 'pull_request' }}",
      `${wf.path}: cancel-in-progress must cancel only superseded pull-request runs`,
    );
  }
});
