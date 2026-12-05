/**
 * ATTACH installs — a bundle whose containers ANOTHER Crow instance on this machine runs.
 *
 * The live case (ws-attach-p2): a second Crow home (`CROW_HOME=~/.crow-r4`) uses the Workspace
 * the first one runs in Docker. `bundles/workspace/ops/attach.sh` creates a least-privilege
 * Nextcloud user through the FIRST instance's containers and writes the ATTACHING instance's
 * `<CROW_HOME>/bundles/workspace/.env` (its marker, its own bot credential, the first instance's
 * host/port). What is left is the installer: `POST /bundles/api/install { attach: true }` must
 * copy the bundle's files and register its tools, and must NOT do the four things a normal
 * install does:
 *
 *   1. `docker compose up` (a second Nextcloud on the same project name and published ports);
 *   2. the bundle's `postInstall` hook (it configures the FIRST instance's app);
 *   3. mint the manifest's `generate` secrets into a .env that already exists;
 *   4. leave a record that the boot passes later treat as "this instance's own compose".
 *
 * This file covers all four, the three refusals (unsupported / not ready / own compose), and the
 * later boot + uninstall behaviour that reads `installed.json`'s `attached: true`.
 *
 * Seams, no docker and no network: the module's compose runner and `docker` CLI runner are the
 * injected fakes (the same ones tests/bundles-webui-lifecycle.test.js and
 * tests/bundle-npm-required.test.js use), so "no compose ran" is a recorded-calls assertion
 * rather than a mock. CROW_HOME / CROW_DATA_DIR are scratch dirs set BEFORE the import.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

process.env.CROW_HOME = mkdtempSync(join(tmpdir(), "crow-attach-install-"));
process.env.CROW_DATA_DIR = join(process.env.CROW_HOME, "data");
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
process.env.CROW_AUTO_UPDATE = "0";
process.env.CROW_DISABLE_HEALTH_MONITOR = "1";
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.CROW_DISABLE_NOSTR = "1";

const CROW_HOME = process.env.CROW_HOME;
const BUNDLES_DIR = join(CROW_HOME, "bundles");

const B = await import("../servers/gateway/routes/bundles.js");
const {
  default: bundlesRouter,
  validateInstall, runInstallJob, repairInstalledBundleAssets, saveBundleEnv, recreateBundleGuarded,
  _createJobForTest, _getJobForTest, _finishJobForTest,
  _setAppBundlesForTest, _setRestartHookForTest, _setHookRunnerForTest,
  _setComposeRunnerForTest, _setDockerRunnerForTest, _setOwnerCheckForTest,
} = B;
const { runBootCatchUps } = await import("../servers/gateway/bundle-boot-catchups.js");
const { runFirstAdminCatchUp } = await import("../servers/gateway/bundle-first-admin-catchup.js");
const { runApiTokenCatchUp } = await import("../servers/gateway/bundle-api-token.js");

/** The marker the fixture manifest declares — the same shape the workspace bundle ships. */
const MARKER = "WORKSPACE_ATTACHED";

/**
 * The OWNER-APPROVED attach refusal sentences, verbatim: a reword is a failure. Every technical detail
 * (the bundle id, the compose project, the .env path) belongs in `extra` or the log, never in `error`.
 */
const SAID = Object.freeze({
  attached_bundle: "This add-on runs on another Crow on this machine. Start and stop it from that Crow's Extensions page.",
  attach_unsupported: "This add-on can't be attached to another Crow's service.",
  attach_not_ready: "This Crow isn't set up to attach to this add-on yet. Ask Claude to run the attach setup for this Crow on the Crow host, then install again.",
  attach_own_compose: "This Crow already runs this add-on itself, so there's nothing to attach to. Manage it from this Crow's Extensions page.",
  attached_env_key: "This setting belongs to the Crow that runs this add-on.",
});

/**
 * Let a fixture id install as an attach. The code holds the allow-list (`workspace` only); this seam can only ADD
 * ids inside this process, so the "an id that is not on the list" test names one nothing ever adds.
 */
const allowedAttachIds = new Set();
function allowAttach(id) {
  allowedAttachIds.add(id);
  B._setAttachAllowedForTest([...allowedAttachIds]);
}

/** An installed.json record for `id` — attached unless `attached` says otherwise. */
function recordInstalled(id, { attached = true } = {}) {
  writeFileSync(join(CROW_HOME, "installed.json"), JSON.stringify([
    { id, type: "bundle", version: "1.0.0", ...(attached ? { attached: true } : {}), installedAt: "2026-01-01T00:00:00.000Z" },
  ], null, 2));
}

/** Run `fn` with installed.json replaced by one record, then put the previous file back. */
async function withInstalled(id, fn, opts) {
  const path = join(CROW_HOME, "installed.json");
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  recordInstalled(id, opts);
  try { return await fn(); } finally {
    if (before === null) rmSync(path, { force: true }); else writeFileSync(path, before);
  }
}

/** A valid attach .env, exactly as ops/attach.sh writes one (marker + first instance's setup). */
const ATTACH_ENV = [
  "# written by ops/attach.sh — never rewritten by an install",
  "WORKSPACE_ATTACHED=1",
  "WORKSPACE_BOOTSTRAP_DONE=1",
  "WORKSPACE_BOT_USER=r4-bot",
  "WORKSPACE_BOT_APP_PASSWORD=" + "A".repeat(72),
  "WORKSPACE_NC_INTERNAL_URL=http://127.0.0.1:3070",
  "KEEP_ME=1",
  "",
].join("\n");

function freshRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function put(root, rel, content) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

function destDirFor(id) {
  return join(BUNDLES_DIR, id);
}

const installedRecords = () => {
  const p = join(CROW_HOME, "installed.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : [];
};
const addonsDoc = () => {
  const p = join(CROW_HOME, "mcp-addons.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
};

/**
 * The OWNER-APPROVED job-log sentences for an attach install/uninstall, verbatim: a reword is a
 * failure. The owner reads these in the Extensions progress view.
 */
const LOG_SAID = Object.freeze({
  copied: "Copied the add-on files. Its settings file was left as the attach setup wrote it.",
  admin: "This add-on's admin account belongs to the Crow that runs it, so there's nothing to set up here.",
  untouched: "The other Crow's containers and data were left untouched.",
  // REMOVED by the owner's reword: the copied line above covers it, so nothing may say it again.
  removedAttachEnvLine: "Attached: the bundle's .env is left exactly as the attach script wrote it (no secrets generated, nothing written)",
});

/**
 * A throwaway "repo" bundles root with one attachable bundle: a compose file, a `postInstall`
 * script, a generated + a typed secret, a stdio server whose `envKeys` is EMPTY (like the
 * workspace bundle's) and a panel. Returns the root.
 *
 * `firstAdmin` adds a `mode: "crow"` admin declaration of that via — the only shape whose attach
 * install writes the "nothing to set up here" log line.
 */
function fixtureRepo({ id, attachable = true, firstAdmin = null } = {}) {
  const root = freshRoot("crow-attach-repo-");
  put(root, `${id}/manifest.json`, JSON.stringify({
    id,
    name: "Fixture Workspace",
    type: "bundle",
    category: "productivity",
    version: "1.0.0",
    description: "d",
    docker: {
      composefile: "docker-compose.yml",
      ...(attachable ? { attach: { envMarker: MARKER } } : {}),
    },
    postInstall: { script: "ops/bootstrap.sh", timeout_s: 30 },
    ...(firstAdmin ? { firstAdmin: { mode: "crow", via: firstAdmin } } : {}),
    server: { command: "node", args: ["server/index.js"], envKeys: [], configureEnv: "envKeys-only" },
    panel: `panel/${id}.js`,
    env_vars: [
      { name: "ATTACH_URL", default: "http://127.0.0.1:3070", required: false, propagate: false },
      { name: "ATTACH_DB_PASSWORD", required: true, secret: true, generate: "secret" },
      { name: "ATTACH_ADMIN_PASSWORD", required: true, secret: true, install_required: true },
    ],
  }, null, 2));
  put(root, `${id}/docker-compose.yml`, "name: fx-attach-project\nservices:\n  web:\n    image: fixture:1\n");
  put(root, `${id}/server/index.js`, "// fixture server\n");
  put(root, `${id}/panel/${id}.js`, "// fixture panel\n");
  put(root, `${id}/ops/bootstrap.sh`, "#!/bin/sh\necho fixture-hook-ran\n");
  // A source tree that ships its own .env (a dev checkout): an attach must never copy it over
  // the one the attach script wrote.
  put(root, `${id}/.env`, "SHIPPED_BY_SOURCE=1\n");
  return root;
}

/** Write this instance's attach .env (mode 600, as attach.sh does). */
function writeAttachEnv(id, text = ATTACH_ENV) {
  mkdirSync(destDirFor(id), { recursive: true });
  writeFileSync(join(destDirFor(id), ".env"), text, { mode: 0o600 });
}

/** The compose + docker CLI seams: every call is recorded, nothing is executed. */
function seams({ dockerPs = "", throwCompose = false } = {}) {
  const composeCalls = [];
  const dockerCalls = [];
  _setComposeRunnerForTest(async (args, opts) => {
    composeCalls.push({ args: args.join(" "), opts });
    if (throwCompose) throw new Error("compose must not be reached by an attach install");
    return { stdout: "", stderr: "" };
  });
  _setDockerRunnerForTest(async (cmd, args) => {
    dockerCalls.push([cmd, ...args].join(" "));
    if (cmd === "docker" && args[0] === "ps") return { stdout: dockerPs, stderr: "" };
    if (cmd === "docker" && args[0] === "compose") return { stdout: "", stderr: "" };
    return { stdout: "", stderr: "" };
  });
  return { composeCalls, dockerCalls };
}

function resetSeams() {
  _setComposeRunnerForTest(null);
  _setDockerRunnerForTest(null);
  _setHookRunnerForTest(null);
  _setRestartHookForTest(null);
  _setOwnerCheckForTest(null);
}

after(() => {
  resetSeams();
  try { rmSync(CROW_HOME, { recursive: true, force: true }); } catch {}
});

// ---------------------------------------------------------------------------
// validateInstall: the three refusals
// ---------------------------------------------------------------------------

test("attach on a bundle whose manifest does not declare docker.attach → 400 attach_unsupported", async () => {
  const id = "fx-no-attach";
  _setAppBundlesForTest(fixtureRepo({ id, attachable: false }));
  allowAttach(id);
  writeAttachEnv(id);
  const v = await validateInstall(id, { attach: true });
  assert.equal(v.ok, false);
  assert.equal(v.status, 400);
  assert.equal(v.code, "attach_unsupported");
  assert.equal(v.error, SAID.attach_unsupported, "the owner-approved sentence, verbatim");
  assert.ok(!v.error.includes(id), "no bundle id in the sentence");
  assert.ok(!v.error.includes("docker.attach"), "no manifest detail in the sentence");
  assert.equal(v.extra.code, "attach_unsupported");
  assert.ok(String(v.extra.detail || "").includes("docker.attach"), `the detail moved to extra: ${JSON.stringify(v.extra)}`);
});

test("attach is refused for a bundle id that is NOT on the code-held allow-list, even with docker.attach", async () => {
  assert.deepEqual([...B.ATTACH_ALLOWED_BUNDLES], ["workspace"], "exactly the reviewed ids");
  assert.equal(Object.isFrozen(B.ATTACH_ALLOWED_BUNDLES), true);
  const id = "fx-attach-not-allowed"; // deliberately never passed to allowAttach()
  _setAppBundlesForTest(fixtureRepo({ id, attachable: true }));
  writeAttachEnv(id);
  const v = await validateInstall(id, { attach: true });
  assert.equal(v.status, 400, JSON.stringify(v));
  assert.equal(v.code, "attach_unsupported");
  assert.equal(v.error, SAID.attach_unsupported);
  assert.ok(!v.error.includes(id));
});

test("attach with no .env, a symlinked .env, or a .env without the markers → 412 attach_not_ready", async () => {
  const id = "fx-attach-notready";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);

  // 1. no .env at all
  let v = await validateInstall(id, { attach: true });
  assert.equal(v.status, 412, JSON.stringify(v));
  assert.equal(v.code, "attach_not_ready");
  assert.equal(v.error, SAID.attach_not_ready, "the owner-approved sentence, verbatim");
  assert.ok(!v.error.includes(id), "no bundle id in the sentence");
  assert.ok(!String(v.error).includes(join(CROW_HOME, "bundles")), "no path in the sentence");
  assert.match(String(v.extra.detail), /\.env/, `envState.why moved to extra.detail: ${JSON.stringify(v.extra)}`);

  // 2. a SYMLINK at the .env path: never followed, even when its target is a perfect .env
  const elsewhere = freshRoot("crow-attach-target-");
  const target = join(elsewhere, ".env");
  writeFileSync(target, ATTACH_ENV, { mode: 0o600 });
  mkdirSync(destDirFor(id), { recursive: true });
  symlinkSync(target, join(destDirFor(id), ".env"));
  assert.equal(lstatSync(join(destDirFor(id), ".env")).isSymbolicLink(), true, "precondition: a link");
  v = await validateInstall(id, { attach: true });
  assert.equal(v.status, 412, JSON.stringify(v));
  assert.equal(v.code, "attach_not_ready");
  assert.equal(v.error, SAID.attach_not_ready, "still the one sentence: the reason is not in it");
  assert.match(String(v.extra.detail), /not a regular file/);

  // 3. a regular .env without the marker
  rmSync(join(destDirFor(id), ".env"), { force: true }); // the link is replaced by a real file
  writeFileSync(join(destDirFor(id), ".env"), "WORKSPACE_BOOTSTRAP_DONE=1\n", { mode: 0o600 });
  v = await validateInstall(id, { attach: true });
  assert.equal(v.status, 412);
  assert.equal(v.error, SAID.attach_not_ready);
  assert.match(String(v.extra.detail), new RegExp(`${MARKER}=1`), "the detail names the missing marker");

  // 4. the marker but the first instance's setup not finished
  writeFileSync(join(destDirFor(id), ".env"), `${MARKER}=1\nWORKSPACE_BOOTSTRAP_DONE=0\n`, { mode: 0o600 });
  v = await validateInstall(id, { attach: true });
  assert.equal(v.status, 412);
  assert.match(String(v.extra.detail), /WORKSPACE_BOOTSTRAP_DONE=1/);

  // 5. the marker set to something other than 1 is not a marker
  writeFileSync(join(destDirFor(id), ".env"), `${MARKER}=yes\nWORKSPACE_BOOTSTRAP_DONE=1\n`, { mode: 0o600 });
  v = await validateInstall(id, { attach: true });
  assert.equal(v.status, 412);
});

test("attach when THIS instance already runs that compose project → 409 attach_own_compose", async () => {
  const id = "fx-attach-own";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);
  writeAttachEnv(id);
  // The `docker ps` answer a container started from THIS instance's own bundle folder gives.
  const { composeCalls } = seams({ dockerPs: `${destDirFor(id)}\n` });
  try {
    const v = await validateInstall(id, { attach: true });
    assert.equal(v.status, 409, JSON.stringify(v));
    assert.equal(v.code, "attach_own_compose");
    assert.equal(v.error, SAID.attach_own_compose, "the owner-approved sentence, verbatim");
    assert.ok(!v.error.includes(id));
    assert.ok(!v.error.includes("fx-attach-project"), "the compose project is not in the sentence");
    assert.equal(v.extra.project, "fx-attach-project", "the project compose itself resolves from the repo's compose file");
    assert.deepEqual(composeCalls, [], "the check asks docker, never `docker compose`");
  } finally {
    resetSeams();
  }
});

test("attach is accepted with the attach script's .env — no Docker, no container env, no consent", async () => {
  const id = "fx-attach-ok";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);
  writeAttachEnv(id);
  const { dockerCalls } = seams({ dockerPs: `${join(CROW_HOME, "..", "other-crow")}/bundles/${id}\n` });
  try {
    // `requireEnv: true` (which the single-install route always passes) would demand the
    // admin password and both secrets; every declared container-failure gate stays out of the
    // way because no container is started here.
    const v = await validateInstall(id, { attach: true, requireEnv: true, envVars: { ATTACH_URL: "http://127.0.0.1:3999" } });
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal(v.attach, true);
    assert.equal(v.attachMarker, MARKER);
    assert.equal(v.consentVerified, false);
    assert.ok(dockerCalls.some((c) => c.startsWith("docker ps")), "the ownership query did run");
  } finally {
    resetSeams();
  }
});

// ---------------------------------------------------------------------------
// the refusals an INSTALLED attached record answers (item M3/M4 + the approved sentences)
// ---------------------------------------------------------------------------

test("start and stop on an attached record answer the approved sentence; the detail only goes to the log", async () => {
  const id = "fx-attach-said";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);
  writeAttachEnv(id);
  // The installed manifest + compose a Start would otherwise reach.
  writeFileSync(join(destDirFor(id), "manifest.json"), JSON.stringify({ id, type: "bundle", version: "1.0.0" }, null, 2));
  writeFileSync(join(destDirFor(id), "docker-compose.yml"), "name: fx-attach-project\nservices:\n  web:\n    image: fixture:1\n");
  const { composeCalls } = seams();
  const warns = [];
  const saved = console.warn;
  console.warn = (m) => warns.push(String(m));
  try {
    await withInstalled(id, async () => {
      await withRouter(async (base) => {
        for (const action of ["start", "stop"]) {
          const res = await fetch(`${base}/bundles/api/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ bundle_id: id }),
          });
          const body = await res.json();
          assert.equal(res.status, 409, `${action}: ${JSON.stringify(body)}`);
          assert.equal(body.code, "attached_bundle", action);
          assert.equal(body.error, SAID.attached_bundle, `${action}: the owner-approved sentence, verbatim`);
          assert.ok(!body.error.includes(id), `${action}: no bundle id in the sentence`);
          assert.ok(!body.error.includes("fx-attach-project"), `${action}: no compose project in it either`);
        }
      });
    });
  } finally {
    console.warn = saved;
    resetSeams();
  }
  assert.deepEqual(composeCalls, [], "neither call reached compose");
  assert.ok(warns.some((w) => w.includes(id)), `the technical detail is in the log: ${warns.join(" | ")}`);
});

test("a RECREATE of an attached record is refused: the same code, sentence and conflict status", async () => {
  const id = "fx-attach-recreate";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);
  writeAttachEnv(id);
  writeFileSync(join(destDirFor(id), "manifest.json"), JSON.stringify({ id, type: "bundle", version: "1.0.0" }, null, 2));
  const { composeCalls } = seams();
  try {
    await withInstalled(id, async () => {
      const out = await recreateBundleGuarded(id);
      assert.equal(out.ok, false, JSON.stringify(out));
      assert.equal(out.code, "attached_bundle");
      assert.equal(out.reason, SAID.attached_bundle, "the owner-approved sentence, verbatim");
      assert.equal(out.status, 409, "the conflict status the other recreate refusals use");
    });
  } finally {
    resetSeams();
  }
  assert.deepEqual(composeCalls, [], "never `docker compose up --force-recreate` for another instance's project");
});

test("POST /bundles/api/env refuses a secret/generated key and an attach-managed key on an attached record; the .env is byte-identical", async () => {
  const id = "fx-attach-env";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);
  writeAttachEnv(id);
  // The installed manifest, shaped like the workspace bundle's: one secret+generated key (the editor
  // secret) and one key the attach script writes itself.
  writeFileSync(join(destDirFor(id), "manifest.json"), JSON.stringify({
    id, type: "bundle", version: "1.0.0",
    env_vars: [
      { name: "WORKSPACE_ONLYOFFICE_JWT_SECRET", secret: true, generate: "secret" },
      { name: "WORKSPACE_BOT_USER" },
    ],
  }, null, 2));
  const envPath = join(destDirFor(id), ".env");
  const before = readFileSync(envPath);
  const { composeCalls } = seams();
  _setOwnerCheckForTest(() => true);
  try {
    await withInstalled(id, async () => {
      for (const key of ["WORKSPACE_ONLYOFFICE_JWT_SECRET", "WORKSPACE_BOT_USER"]) {
        await withRouter(async (base) => {
          const res = await fetch(`${base}/bundles/api/env`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ bundle_id: id, env_vars: { [key]: "typed-in-a-form" } }),
          });
          const body = await res.json();
          assert.equal(res.status, 403, `${key}: ${JSON.stringify(body)}`);
          assert.equal(body.code, "attached_env_key", key);
          assert.equal(body.error, SAID.attached_env_key, key);
          assert.equal(body.key, key, "the refusal names the key, never a value");
          assert.ok(!String(body.error).includes("typed-in-a-form"), "never the submitted value");
        });
      }
      // ... and the function behind the route answers the same way (the route is not the gate).
      const direct = await saveBundleEnv(id, { WORKSPACE_ONLYOFFICE_JWT_SECRET: "typed-in-a-form" }, { owner: true });
      assert.equal(direct.status, 403, JSON.stringify(direct.body));
      assert.equal(direct.body.code, "attached_env_key");
    });
  } finally {
    resetSeams();
  }
  assert.deepEqual(readFileSync(envPath), before, "the attach script's .env is untouched, byte for byte");
  assert.deepEqual(composeCalls, [], "no compose, no restart");
});

// ---------------------------------------------------------------------------
// runInstallJob with attach
// ---------------------------------------------------------------------------

test("an attach install copies the files, registers the tools, and runs no compose and no postInstall", async () => {
  const id = "fx-attach-install";
  _setAppBundlesForTest(fixtureRepo({ id }));
  allowAttach(id);
  writeAttachEnv(id);
  const envBefore = readFileSync(join(destDirFor(id), ".env"));
  const modeBefore = statSync(join(destDirFor(id), ".env")).mode & 0o777;

  const { composeCalls, dockerCalls } = seams();
  const hookCalls = [];
  _setHookRunnerForTest(async (...args) => { hookCalls.push(args); return { stdout: "", stderr: "" }; });

  const job = _createJobForTest(id, "install");
  try {
    const v = await validateInstall(id, { attach: true, requireEnv: true, envVars: { ATTACH_URL: "http://127.0.0.1:3999" } });
    assert.equal(v.ok, true, JSON.stringify(v));
    const out = await runInstallJob(id, { ATTACH_URL: "http://127.0.0.1:3999", ATTACH_ADMIN_PASSWORD: "Owner-Typed-Pass-123" }, {
      job,
      installedSnapshot: v.installed,
      consentVerified: v.consentVerified,
      manifest: v.manifest,
      ownerEnv: { ATTACH_URL: "http://127.0.0.1:3999", ATTACH_ADMIN_PASSWORD: "Owner-Typed-Pass-123" },
      editedEnv: ["ATTACH_URL"],
      attach: v.attach === true,
    });
    assert.equal(out.ok, true, `install failed: ${out.reason}`);
    assert.equal(out.needsRestart, true, "the MCP entry + panel need a restart to load");
  } finally {
    _finishJobForTest(job, "complete");
    resetSeams();
  }

  // 1. no compose at all (no pull, no up, no down)
  assert.deepEqual(composeCalls, [], "an attach install runs no docker compose command");
  assert.ok(!dockerCalls.some((c) => /compose (up|pull|down)/.test(c)), `docker calls: ${dockerCalls.join(" | ")}`);
  // 2. no post-install hook
  assert.deepEqual(hookCalls, [], "postInstall (which configures the OTHER instance's app) never runs");
  assert.ok(!job.log.some((l) => /post-install/i.test(l)), job.log.join("\n"));
  // 3. the .env is untouched — byte-identical, mode kept, no generated secret, no shipped source .env
  const envAfter = readFileSync(join(destDirFor(id), ".env"));
  assert.deepEqual(envAfter, envBefore, "the attach script's .env is byte-identical");
  assert.equal(statSync(join(destDirFor(id), ".env")).mode & 0o777, modeBefore, "and keeps its mode");
  assert.ok(!envAfter.includes("ATTACH_DB_PASSWORD") && !envAfter.includes("SHIPPED_BY_SOURCE"), envAfter.toString());
  assert.equal(job.log.some((l) => /Generated \d+ internal secret/.test(l)), false, "no secret was generated");

  // 3b. the owner-approved attach wording, and only it: the copy line says where the settings
  // file stands, and the old "Attached: ... .env ..." line is gone (the copy line covers it).
  assert.ok(job.log.includes(LOG_SAID.copied), `the approved copy line is in the log: ${job.log.join("\n")}`);
  assert.equal(job.log.filter((l) => l === LOG_SAID.copied).length, 1, "exactly once");
  assert.ok(!job.log.some((l) => l.startsWith("Copied bundle files")), `no normal-install copy line on an attach: ${job.log.join("\n")}`);
  assert.ok(!job.log.includes(LOG_SAID.removedAttachEnvLine), `the removed line is not in the log: ${job.log.join("\n")}`);
  assert.ok(!job.log.some((l) => /attach script wrote it/.test(l)), `nothing repeats the settings-file wording: ${job.log.join("\n")}`);

  // The files and the tools DID install.
  assert.equal(existsSync(join(destDirFor(id), "server/index.js")), true, "the server code was copied");
  assert.equal(existsSync(join(destDirFor(id), "docker-compose.yml")), true, "the compose file was copied (never run)");
  assert.equal(existsSync(join(CROW_HOME, "panels", `${id}.js`)), true, "the panel was installed");

  // 4. the installed.json record marks it attached
  const record = installedRecords().find((i) => i.id === id);
  assert.ok(record, "the install was recorded");
  assert.equal(record.attached, true, "attached: true is what every later boot pass reads");

  // The MCP entry exists, carries the typed value (the entry is the ONLY place this instance's
  // child can read it — the .env is the attach script's), and never a typed SECRET.
  const entry = addonsDoc()[id];
  assert.ok(entry, "the MCP server was registered");
  assert.equal(entry.command, "node");
  assert.deepEqual(entry.args, ["server/index.js"]);
  assert.equal(entry.env.ATTACH_URL, "http://127.0.0.1:3999", "the owner-typed URL reached the entry");
  assert.deepEqual(entry.ownerSet, ["ATTACH_URL"], "with owner provenance, so the sandbox trusts it");
  assert.equal("ATTACH_ADMIN_PASSWORD" in entry.env, false, "a typed secret is never written into the entry plain");
});

test("an attach install of an app that declares a Crow first admin says the account belongs to the other Crow, and runs no setup", async () => {
  const id = "fx-attach-admin";
  const repoRoot = fixtureRepo({ id, firstAdmin: "setup" });
  _setAppBundlesForTest(repoRoot);
  allowAttach(id);
  writeAttachEnv(id);
  const { composeCalls } = seams();
  const hookCalls = [];
  _setHookRunnerForTest(async (...args) => { hookCalls.push(args); return { stdout: "", stderr: "" }; });
  const manifest = JSON.parse(readFileSync(join(repoRoot, id, "manifest.json"), "utf8"));
  const job = _createJobForTest(id, "install");
  try {
    const out = await runInstallJob(id, { ATTACH_URL: "http://127.0.0.1:3999" }, {
      job, installedSnapshot: [], consentVerified: false, manifest,
      ownerEnv: { ATTACH_URL: "http://127.0.0.1:3999" }, editedEnv: [], attach: true,
    });
    assert.equal(out.ok, true, `install failed: ${out.reason}`);
  } finally {
    _finishJobForTest(job, "complete");
    resetSeams();
  }
  assert.deepEqual(composeCalls, [], "an attach install runs no docker compose command");
  assert.deepEqual(hookCalls, [], "the postInstall hook (the OTHER instance's setup) never runs");
  assert.ok(job.log.includes(LOG_SAID.admin), `the approved admin line is in the log: ${job.log.join("\n")}`);
  assert.ok(job.log.includes(LOG_SAID.copied), `and so is the approved copy line: ${job.log.join("\n")}`);
  assert.ok(!job.log.some((l) => /first admin|API token/i.test(l)), `no first-admin/token step ran: ${job.log.join("\n")}`);
});

test("the owner's typed value is not claimed when it is merely the manifest default", async () => {
  const id = "fx-attach-default";
  const repoRoot = fixtureRepo({ id });
  _setAppBundlesForTest(repoRoot);
  allowAttach(id);
  writeAttachEnv(id);
  seams();
  const manifest = JSON.parse(readFileSync(join(repoRoot, id, "manifest.json"), "utf8"));
  const job = _createJobForTest(id, "install");
  try {
    const typed = "http://127.0.0.1:3070"; // == the manifest default
    const out = await runInstallJob(id, { ATTACH_URL: typed }, {
      job, installedSnapshot: [], consentVerified: false, manifest,
      ownerEnv: { ATTACH_URL: typed }, editedEnv: [], attach: true,
    });
    assert.equal(out.ok, true, `install failed: ${out.reason}`);
  } finally {
    _finishJobForTest(job, "complete");
    resetSeams();
  }
  const entry = addonsDoc()[id];
  assert.equal(entry.env?.ATTACH_URL ?? "http://127.0.0.1:3070", "http://127.0.0.1:3070");
  assert.deepEqual(entry.ownerSet ?? [], [], "a manifest default is not an owner choice");
});

test("an attach install that is not the local owner's own request claims no owner provenance", async () => {
  const id = "fx-attach-peer";
  const repoRoot = fixtureRepo({ id });
  _setAppBundlesForTest(repoRoot);
  allowAttach(id);
  writeAttachEnv(id);
  seams();
  const manifest = JSON.parse(readFileSync(join(repoRoot, id, "manifest.json"), "utf8"));
  const job = _createJobForTest(id, "install");
  try {
    // `ownerEnv: null` is how a request that is not the local owner's own arrives (the route
    // passes it only for the owner): the value still reaches the child, but nothing may be
    // claimed for it — the wall's host/bind rules read only real owner claims.
    const out = await runInstallJob(id, { ATTACH_URL: "http://127.0.0.1:3999" }, {
      job, installedSnapshot: [], consentVerified: false, manifest, ownerEnv: null, attach: true,
    });
    assert.equal(out.ok, true, `install failed: ${out.reason}`);
  } finally {
    _finishJobForTest(job, "complete");
    resetSeams();
  }
  const entry = addonsDoc()[id];
  assert.equal(entry.env.ATTACH_URL, "http://127.0.0.1:3999", "the value still reaches the child");
  assert.deepEqual(entry.ownerSet, [], "but the wall is told nothing about who typed it");
});

// ---------------------------------------------------------------------------
// boot paths
// ---------------------------------------------------------------------------

test("the compose catch-up does nothing for an attached record (its compose file is not rewritten)", async () => {
  const id = "fx-attach-catchup";
  const repoRoot = fixtureRepo({ id });
  _setAppBundlesForTest(repoRoot);
  // Installed at the REPO version (so no version refresh runs) with a compose file that is
  // NOT the repo's, recorded as Crow's own copy — exactly the state catchUpInstalledCompose
  // copies over for a normal install.
  const destDir = destDirFor(id);
  mkdirSync(destDir, { recursive: true });
  const installedCompose = "name: fx-attach-project\nservices:\n  web:\n    image: fixture:0-OLD\n";
  writeFileSync(join(destDir, "docker-compose.yml"), installedCompose);
  writeFileSync(join(destDir, "manifest.json"), JSON.stringify({ id, type: "bundle", version: "1.0.0" }, null, 2));
  writeFileSync(join(destDir, ".env"), ATTACH_ENV, { mode: 0o600 });
  writeFileSync(join(CROW_HOME, "installed.json"), JSON.stringify([{ id, type: "bundle", version: "1.0.0", attached: true, installedAt: "2026-01-01T00:00:00.000Z" }], null, 2));
  // Mark the installed bytes as Crow's own record, which is what lets the catch-up copy.
  const { recordInstalledCompose } = await import("../servers/gateway/bundle-compose-state.js");
  recordInstalledCompose(destDir, JSON.parse(readFileSync(join(repoRoot, id, "manifest.json"), "utf8")));

  const composeCalls = [];
  _setComposeRunnerForTest(async (args) => { composeCalls.push(args.join(" ")); return { stdout: "", stderr: "" }; });
  _setDockerRunnerForTest(async () => ({ stdout: "", stderr: "" }));
  const lines = [];
  let out;
  try {
    out = await repairInstalledBundleAssets({ appBundles: repoRoot, run: async () => ({ stdout: "", stderr: "" }), log: (m) => lines.push(m) });
  } finally {
    resetSeams();
  }
  assert.deepEqual(out.errors, []);
  assert.equal(readFileSync(join(destDir, "docker-compose.yml"), "utf8"), installedCompose,
    "the attached record's compose file is never replaced by the repo's");
  assert.ok(!out.repaired.some((r) => /compose updated/.test(r)), JSON.stringify(out.repaired));
  assert.equal(readFileSync(join(destDir, ".env"), "utf8"), ATTACH_ENV, ".env untouched by the boot pass");
  assert.deepEqual(composeCalls, [], "no compose command at boot");
});

test("the boot catch-ups never hand an attached record to the first-admin or API-token pass", async () => {
  const id = "fx-attach-boot";
  writeFileSync(join(CROW_HOME, "installed.json"), JSON.stringify([
    { id, type: "bundle", version: "1.0.0", attached: true, installedAt: "2026-01-01T00:00:00.000Z" },
  ], null, 2));

  const offered = [];
  const summary = await runBootCatchUps({
    settled: async () => {},
    firstAdmin: async ({ onlyId }) => { offered.push(`admin:${onlyId}`); return { ran: [] }; },
    apiToken: async ({ onlyId }) => { offered.push(`token:${onlyId}`); return { ran: [] }; },
    log: () => {},
    warn: () => {},
  });
  assert.deepEqual(offered, [], "an attached add-on is not even given a pipeline");
  assert.deepEqual(summary, { firstAdmin: [], apiToken: [] });

  // And each pass refuses it on its own, however it is called (the boot wiring is not the only
  // caller: an operator-facing retry could name the id directly).
  const entry = { id, type: "bundle", attached: true, installedAt: "2026-01-01T00:00:00.000Z" };
  const deps = {
    listInstalled: async () => [entry],
    getManifest: () => { throw new Error("an attached record must never be looked up as an app of its own"); },
    close: async () => {},
  };
  assert.deepEqual(await runFirstAdminCatchUp({ deps, onlyId: id }), { checked: 0, ran: [] });
  assert.deepEqual(await runApiTokenCatchUp({ deps, onlyId: id }), { checked: 0, ran: [] });
});

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

async function withRouter(fn) {
  const app = express();
  app.use(express.json());
  app.use(bundlesRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

async function waitForJob(jobId) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const job = _getJobForTest(jobId);
    if (job && job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`job ${jobId} never finished`);
}

test("uninstalling an attached record removes its MCP entry, its record and its folder, and runs no compose down", async () => {
  const id = "fx-attach-remove";
  const repoRoot = fixtureRepo({ id });
  _setAppBundlesForTest(repoRoot);
  const destDir = destDirFor(id);
  mkdirSync(join(destDir, "server"), { recursive: true });
  writeFileSync(join(destDir, "server/index.js"), "// fixture server\n");
  writeFileSync(join(destDir, "docker-compose.yml"), "name: fx-attach-project\nservices:\n  web:\n    image: fixture:1\n");
  writeFileSync(join(destDir, ".env"), ATTACH_ENV, { mode: 0o600 });
  writeFileSync(join(destDir, "manifest.json"), JSON.stringify({ id, type: "bundle", version: "1.0.0" }, null, 2));
  writeFileSync(join(CROW_HOME, "installed.json"), JSON.stringify([
    { id, type: "bundle", version: "1.0.0", attached: true, installedAt: "2026-01-01T00:00:00.000Z" },
  ], null, 2));
  const addonsPath = join(CROW_HOME, "mcp-addons.json");
  writeFileSync(addonsPath, JSON.stringify({ [id]: { command: "node", args: ["server/index.js"], env: { ATTACH_URL: "http://127.0.0.1:3070" }, ownerSet: [] } }, null, 2));

  const { composeCalls, dockerCalls } = seams();
  _setRestartHookForTest(() => {});

  let job;
  try {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/bundles/api/uninstall`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bundle_id: id, delete_data: true }),
      });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      job = await waitForJob(body.job_id);
    });
  } finally {
    resetSeams();
  }

  assert.notEqual(job.status, "failed", job.log.join("\n"));
  assert.deepEqual(composeCalls, [], "no `docker compose down` (and no volume removal) for an attached record");
  assert.deepEqual(dockerCalls, [], "the other instance's project is not even looked at");
  assert.equal(id in addonsDoc(), false, "the MCP entry is gone");
  assert.equal(installedRecords().some((i) => i.id === id), false, "the install record is gone");
  assert.equal(existsSync(destDir), false, "the bundle copy (including its .env) is gone");
  assert.ok(!job.log.some((l) => /Containers stopped|volumes removed/.test(l)), job.log.join("\n"));
  // The owner-approved sentence: the uninstall says what it did NOT touch, in exactly these words.
  assert.ok(job.log.includes(LOG_SAID.untouched), `the approved uninstall line is in the log: ${job.log.join("\n")}`);
  assert.ok(!job.log.some((l) => /Attached:/.test(l)), `no "Attached:" prefix survives the reword: ${job.log.join("\n")}`);
});

test("GET /bundles/api/status reports an attached record as its own state, not as a missing container", async () => {
  const id = "fx-attach-status";
  _setAppBundlesForTest(fixtureRepo({ id }));
  mkdirSync(destDirFor(id), { recursive: true });
  writeFileSync(join(destDirFor(id), "docker-compose.yml"), "name: fx-attach-project\nservices:\n  web:\n    image: fixture:1\n");
  writeFileSync(join(CROW_HOME, "installed.json"), JSON.stringify([
    { id, type: "bundle", version: "1.0.0", attached: true, installedAt: "2026-01-01T00:00:00.000Z" },
  ], null, 2));
  const { composeCalls } = seams();
  try {
    await withRouter(async (base) => {
      const res = await fetch(`${base}/bundles/api/status`);
      const body = await res.json();
      const info = body.bundles.find((b) => b.id === id);
      assert.ok(info, JSON.stringify(body));
      assert.equal(info.attached, true);
      assert.equal(info.containers, null);
      assert.equal(info.running, null);
    });
  } finally {
    resetSeams();
  }
  assert.deepEqual(composeCalls, [], "no `docker compose ps` against the other instance's project");
});