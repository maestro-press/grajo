/**
 * app-root fallback for INSTALLED bundle copies — tests/bundle-app-root-fallback.test.js
 *
 * A bundle's `server/app-root.js` must find the Crow app repo even when it runs
 * OUTSIDE the gateway: pi's own MCP config (or any raw stdio spawn) hands a
 * bundle copy under `<CROW_HOME>/bundles/<id>/` no CROW_APP_ROOT, and the
 * in-repo relative guess lands on the Crow HOME (`~/.crow`), which has no
 * `servers/db.js` — so `appImport("servers/gateway/…")` failed with
 * ERR_MODULE_NOT_FOUND. The resolver therefore needs a `~/crow` step between
 * the relative guess and the last-resort fallback.
 *
 * Two nets:
 *  (a) STATIC — every `bundles/<id>/server/app-root.js` that exists mentions the
 *      `join(homedir(), "crow")` fallback. Deliberately NOT a byte-identity
 *      check: several copies carry the same logic with different comments
 *      (kiosk, workspace, coinbase), and byte identity would fail them for
 *      the wrong reason. The behavioural test below is the real guard; this
 *      one is the cheap net that names the offender in a diff.
 *  (b) BEHAVIOURAL — for EACH `bundles/<id>/server/app-root.js`, copy it into a
 *      temp tree shaped like an installed copy
 *      (`<tmp>/home/.crow/bundles/<id>/server/app-root.js`), make
 *      `<tmp>/home/crow/servers/db.js` exist, and import it in a CHILD process
 *      (`process.execPath`, `--input-type=module`) with `HOME=<tmp>/home` and
 *      CROW_APP_ROOT unset: `APP_ROOT` must be `<tmp>/home/crow` (never the
 *      `~/.crow` guess). Then, with CROW_APP_ROOT pointing at another valid
 *      app root, that root must win.
 *
 * EXEMPTION (NO_HOME_FALLBACK): a bundle that deliberately has no `~/crow`
 * step is skipped by (a) and (b) and gets the OPPOSITE behaviour check instead —
 * an installed copy with no CROW_APP_ROOT must NOT land on `<tmp>/home/crow`,
 * and a valid CROW_APP_ROOT must still win. meta-glasses is the one such
 * bundle: tests/glasses-installed-copy.test.js (#439, on main) pins that it
 * resolves ONLY CROW_APP_ROOT or the repo the file sits in. The list is frozen
 * and may only name bundles that exist here (a stale entry fails).
 *
 * Only node:test / assert / fs / os / path / child_process; temp trees are
 * removed. Nothing here touches a real `~/.crow`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLES_DIR = join(REPO_ROOT, "bundles");

/** Every `bundles/<id>/server/app-root.js` that exists in this repo. */
function listBundleAppRoots() {
  const out = [];
  for (const entry of readdirSync(BUNDLES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(BUNDLES_DIR, entry.name, "server", "app-root.js");
    if (existsSync(file)) out.push({ id: entry.name, file });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const APP_ROOTS = listBundleAppRoots();

/**
 * Bundles that are EXEMPT from the `~/crow` fallback, BY DESIGN, with the reason.
 * Frozen: adding an id here is a reviewed exception, not a convenience.
 */
const NO_HOME_FALLBACK = Object.freeze({
  "meta-glasses":
    "by design (#439, tests/glasses-installed-copy.test.js): the glasses bundle resolves only " +
    "CROW_APP_ROOT or the repo it sits in, never a ~/crow guess",
});

const EXEMPT_IDS = Object.freeze([...Object.keys(NO_HOME_FALLBACK)].sort());
const EXEMPT_APP_ROOTS = APP_ROOTS.filter(({ id }) => Object.hasOwn(NO_HOME_FALLBACK, id));
const FALLBACK_APP_ROOTS = APP_ROOTS.filter(({ id }) => !Object.hasOwn(NO_HOME_FALLBACK, id));

// The fallback step itself, tolerant of the copies' differing comments and
// variable names (`conventional`, `homeCrow`, …) but not of a missing step.
const HOMEDIR_CROW_JOIN = /join\(\s*homedir\(\)\s*,\s*["']crow["']\s*\)/;
const HOMEDIR_IMPORT = /import\s*\{[^}]*\bhomedir\b[^}]*\}\s*from\s*["']node:os["']/;

/**
 * Import `file` in a fresh node child with `HOME` set to `home` and
 * CROW_APP_ROOT removed (optionally set to `appRootEnv`). Returns the child's
 * exit status, its streams, and the parsed `{ APP_ROOT }` when it printed one.
 */
function readAppRoot(file, { home, appRootEnv } = {}) {
  const code =
    `const mod = await import(${JSON.stringify(pathToFileURL(file).href)});\n` +
    `process.stdout.write(JSON.stringify({ APP_ROOT: mod.APP_ROOT }));\n`;
  const childEnv = { ...process.env, HOME: home };
  delete childEnv.CROW_APP_ROOT; // the gateway's export must not leak into the "outside the gateway" case
  if (appRootEnv !== undefined) childEnv.CROW_APP_ROOT = appRootEnv;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: dirname(file),
    env: childEnv,
    encoding: "utf8",
    timeout: 20_000,
  });
  let value = null;
  try {
    value = r.stdout ? JSON.parse(r.stdout.trim()) : null;
  } catch {
    value = null;
  }
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", value };
}

test("there is at least one bundles/*/server/app-root.js to check", () => {
  assert.ok(APP_ROOTS.length > 0, `no bundles/*/server/app-root.js found under ${BUNDLES_DIR}`);
  assert.ok(FALLBACK_APP_ROOTS.length > 0, "every bundle is exempt from the ~/crow fallback: the exemption list is too broad");
  assert.ok(
    FALLBACK_APP_ROOTS.length + EXEMPT_APP_ROOTS.length === APP_ROOTS.length,
    "every scanned app root is either checked for the fallback or exempt",
  );
});

test("every bundles/*/server/app-root.js carries the ~/crow fallback step (not byte-identity: comments differ)", () => {
  const offenders = [];
  for (const { id, file } of FALLBACK_APP_ROOTS) {
    const src = readFileSync(file, "utf8");
    if (!HOMEDIR_IMPORT.test(src) || !HOMEDIR_CROW_JOIN.test(src)) {
      offenders.push(`bundles/${id}/server/app-root.js`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `these app-root resolvers have no \`join(homedir(), "crow")\` fallback (an installed copy started ` +
      `outside the gateway then cannot find servers/db.js): ${offenders.join(", ")}` +
      (EXEMPT_IDS.length ? ` [exempt by design: ${EXEMPT_IDS.join(", ")}]` : ""),
  );
});

for (const { id, file } of FALLBACK_APP_ROOTS) {
  test(`bundles/${id}: an installed copy outside the gateway falls back to ~/crow, and CROW_APP_ROOT wins`, () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), `app-root-${id.replace(/[^a-zA-Z0-9._-]/g, "_")}-`)));
    try {
      // <tmp>/home/.crow/bundles/<id>/server/app-root.js — an installed copy.
      const home = join(tmp, "home");
      const installedDir = join(home, ".crow", "bundles", id, "server");
      mkdirSync(installedDir, { recursive: true });
      const installed = join(installedDir, "app-root.js");
      copyFileSync(file, installed);

      // <tmp>/home/crow — the app repo (its servers/db.js is what the resolver sniffs).
      // Note <tmp>/home/.crow itself has NO servers/db.js, exactly like a real install.
      const conventionalRoot = join(home, "crow");
      mkdirSync(join(conventionalRoot, "servers"), { recursive: true });
      writeFileSync(join(conventionalRoot, "servers", "db.js"), "export const createDbClient = () => null;\n");
      assert.equal(existsSync(join(home, ".crow", "servers", "db.js")), false, "the relative guess must not already look like an app root");

      // Case 1: no CROW_APP_ROOT (pi's own MCP config / a raw stdio spawn).
      const noEnv = readAppRoot(installed, { home });
      assert.equal(noEnv.status, 0, `import of the installed copy failed:\n${noEnv.stderr}`);
      assert.ok(noEnv.value, `the child printed no APP_ROOT (stdout: ${noEnv.stdout})`);
      assert.equal(noEnv.value.APP_ROOT, conventionalRoot, "an installed copy with no CROW_APP_ROOT resolves to ~/crow");

      // Case 2: CROW_APP_ROOT, when it names a valid app root, is preferred.
      const explicitRoot = join(tmp, "elsewhere", "crow-app");
      mkdirSync(join(explicitRoot, "servers"), { recursive: true });
      writeFileSync(join(explicitRoot, "servers", "db.js"), "export const createDbClient = () => null;\n");
      const withEnv = readAppRoot(installed, { home, appRootEnv: explicitRoot });
      assert.equal(withEnv.status, 0, `import of the installed copy failed with CROW_APP_ROOT set:\n${withEnv.stderr}`);
      assert.ok(withEnv.value, `the child printed no APP_ROOT (stdout: ${withEnv.stdout})`);
      assert.equal(withEnv.value.APP_ROOT, explicitRoot, "a valid CROW_APP_ROOT wins over the fallbacks");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

// The OPPOSITE contract for an exempt bundle: it must NEVER guess the conventional
// `~/crow` tree — an installed copy outside the gateway resolves to the repo it sits in
// (here `<tmp>/home/.crow`), and a valid CROW_APP_ROOT still wins.
for (const { id, file } of EXEMPT_APP_ROOTS) {
  test(`bundles/${id}: EXEMPT — an installed copy outside the gateway never falls back to ~/crow, and CROW_APP_ROOT wins (${NO_HOME_FALLBACK[id]})`, () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), `app-root-${id.replace(/[^a-zA-Z0-9._-]/g, "_")}-`)));
    try {
      const home = join(tmp, "home");
      const installedDir = join(home, ".crow", "bundles", id, "server");
      mkdirSync(installedDir, { recursive: true });
      const installed = join(installedDir, "app-root.js");
      copyFileSync(file, installed);

      // <tmp>/home/crow — a VALID conventional tree that this bundle must NOT pick.
      // <tmp>/home/.crow itself has NO servers/db.js, exactly like a real install.
      const conventionalRoot = join(home, "crow");
      mkdirSync(join(conventionalRoot, "servers"), { recursive: true });
      writeFileSync(join(conventionalRoot, "servers", "db.js"), "export const createDbClient = () => null;\n");
      assert.equal(existsSync(join(home, ".crow", "servers", "db.js")), false, "the relative guess must not already look like an app root");

      // Case 1: no CROW_APP_ROOT — the exempt resolver must not guess ~/crow.
      const noEnv = readAppRoot(installed, { home });
      assert.equal(noEnv.status, 0, `import of the installed copy failed:\n${noEnv.stderr}`);
      assert.ok(noEnv.value, `the child printed no APP_ROOT (stdout: ${noEnv.stdout})`);
      const gotRoot = noEnv.value.APP_ROOT;
      assert.notEqual(gotRoot, conventionalRoot, `${id} is exempt: an installed copy with no CROW_APP_ROOT must not resolve to ~/crow`);
      assert.equal(
        resolve(gotRoot) === resolve(conventionalRoot) || resolve(gotRoot).startsWith(resolve(conventionalRoot) + sep),
        false,
        `${id} is exempt: nothing under the conventional ~/crow tree may be resolved (got ${gotRoot})`,
      );

      // Case 2: CROW_APP_ROOT, when it names a valid app root, is still preferred.
      const explicitRoot = join(tmp, "elsewhere", "crow-app");
      mkdirSync(join(explicitRoot, "servers"), { recursive: true });
      writeFileSync(join(explicitRoot, "servers", "db.js"), "export const createDbClient = () => null;\n");
      const withEnv = readAppRoot(installed, { home, appRootEnv: explicitRoot });
      assert.equal(withEnv.status, 0, `import of the installed copy failed with CROW_APP_ROOT set:\n${withEnv.stderr}`);
      assert.ok(withEnv.value, `the child printed no APP_ROOT (stdout: ${withEnv.stdout})`);
      assert.equal(withEnv.value.APP_ROOT, explicitRoot, "a valid CROW_APP_ROOT wins even for an exempt bundle");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("the NO_HOME_FALLBACK exemption list names only bundles that exist here (no stale entry)", () => {
  const known = new Set(APP_ROOTS.map(({ id }) => id));
  const stale = [];
  for (const id of EXEMPT_IDS) {
    const bundleDir = join(BUNDLES_DIR, id);
    const appRoot = join(bundleDir, "server", "app-root.js");
    if (!existsSync(bundleDir)) stale.push(`bundles/${id} (no such bundle directory)`);
    else if (!existsSync(appRoot)) stale.push(`bundles/${id} (no server/app-root.js)`);
    else if (!known.has(id)) stale.push(`bundles/${id} (not in the scanned list)`);
    assert.equal(typeof NO_HOME_FALLBACK[id], "string", `NO_HOME_FALLBACK["${id}"] must carry a reason`);
    assert.ok(NO_HOME_FALLBACK[id].trim().length > 0, `NO_HOME_FALLBACK["${id}"] must carry a reason`);
  }
  assert.deepEqual(stale, [], `NO_HOME_FALLBACK has stale entries: ${stale.join(", ")}`);
  assert.ok(Object.isFrozen(NO_HOME_FALLBACK), "the exemption list is frozen");
});