/**
 * The Workspace (Nextcloud) nightly backup, `bundles/workspace/ops/backup.sh`.
 *
 * The files snapshot tars ALL of /var/www/html inside the nextcloud container.
 * Maintenance mode does not stop Nextcloud from logging, so a client request
 * during the copy writes `data/nextcloud.log` WHILE tar reads it; GNU tar exits
 * 1 ("file changed as we read it"), `set -o pipefail` turns that into a failed
 * backup, and the nightly run dies. A restore does not need the logs
 * (ops/restore.sh uses only the db dump, the files tar and bundle.env), so the
 * in-container tar leaves Nextcloud's own log files out — and only those: any
 * OTHER tar failure must still fail the backup.
 *
 * Everything runs for real (bash, backup.sh, the real tar that packs the three
 * encrypted members) in a scratch dir under os.tmpdir(), with a fake
 * `docker compose` and a fake gpg. Nothing here can touch a real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rmScratch } from "./helpers/safe-rm.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_BUNDLE_OPS = join(ROOT, "bundles", "workspace", "ops");

/** Every exclude the fix puts on the in-container tar, exactly as written. */
const EXCLUDES = [
  "--exclude=./data/nextcloud.log",
  "--exclude=./data/nextcloud.log.*",
  "--exclude=./data/flow.log",
  "--exclude=./data/audit.log",
  "--exclude=./data/audit.log.*",
];

// Each scratch dir is held in its context's constant from setup; cleanup never
// reads process.env (tests/test-cleanup-hygiene.test.js).
const ctxs = [];
after(() => {
  for (const c of ctxs) rmScratch(c.root);
});

const names = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : []);
const mode = (p) => statSync(p).mode & 0o777;

/**
 * A scratch run: a fake bundle dir (copies of the real backup.sh and lib.sh, so
 * BUNDLE_DIR resolves there), a passphrase file, a DEST, a data root, a
 * CROW_HOME, and the two fakes. The fakes' argv log lives in the scratch dir.
 */
function ctxNew() {
  const root = mkdtempSync(join(tmpdir(), "crow-workspace-backup-"));
  const bundle = join(root, "bundle");
  const ops = join(bundle, "ops");
  const dest = join(root, "dest");
  const dataRoot = join(root, "workspace");
  const crowHome = join(root, "crow-home");
  for (const d of [ops, dest, dataRoot, crowHome]) mkdirSync(d, { recursive: true });

  // COPIES, not the originals: BUNDLE_DIR falls back to the script's parent's
  // parent, so it has to be this scratch dir.
  for (const f of ["backup.sh", "lib.sh"]) copyFileSync(join(REAL_BUNDLE_OPS, f), join(ops, f));
  writeFileSync(join(bundle, ".env"), "WORKSPACE_ADMIN_USER=admin\n");
  const passfile = join(root, "passphrase");
  writeFileSync(passfile, "correct horse battery staple\n", { mode: 0o600 });
  chmodSync(passfile, 0o600);

  const argvLog = join(root, "dc-argv.log");
  const dc = join(root, "fake-dc");
  writeFileSync(dc, `#!/usr/bin/env bash
# A fake \`docker compose\`: record the full argv (one arg per line, then a
# separator), and answer like the real services would.
{
  printf '%s\\n' "$@"
  printf -- '----\\n'
} >> ${JSON.stringify(argvLog)}
for a in "$@"; do
  if [ "$a" = "tar" ]; then
    printf 'fake-tar-bytes\\n'
    [ "\${FAKE_TAR_RC:-0}" = "0" ] || exit "\${FAKE_TAR_RC}"
    exit 0
  fi
done
printf 'fake-output\\n'
exit 0
`);
  chmodSync(dc, 0o755);

  const gpg = join(root, "fake-gpg");
  writeFileSync(gpg, `#!/usr/bin/env bash
# A fake gpg: copy stdin to the file named after -o (drop every other option).
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
[ -n "$out" ] || exit 2
cat > "$out"
`);
  chmodSync(gpg, 0o755);

  const ctx = { root, bundle, dest, dataRoot, crowHome, passfile, dc, gpg, argvLog };
  ctxs.push(ctx);
  return ctx;
}

/**
 * The explicit env the run gets: PATH and HOME only (never the whole
 * process.env), plus the paths this test chose.
 */
function envFor(ctx, extra = {}) {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: join(ctx.root, "home"),
    CROW_HOME: ctx.crowHome,
    CROW_BUNDLE_DIR: ctx.bundle,
    WORKSPACE_DATA_ROOT: ctx.dataRoot,
    WORKSPACE_BACKUP_DEST: ctx.dest,
    WORKSPACE_BACKUP_PASSFILE: ctx.passfile,
    WORKSPACE_DC: ctx.dc,
    WORKSPACE_GPG: ctx.gpg,
    ...extra,
  };
}

function runBackup(ctx, extraEnv = {}) {
  return spawnSync("bash", [join(ctx.bundle, "ops", "backup.sh")], {
    env: envFor(ctx, extraEnv),
    encoding: "utf8",
    timeout: 120_000,
  });
}

/** Every recorded invocation's argv, in order. */
function dcCalls(ctx) {
  if (!existsSync(ctx.argvLog)) return [];
  return readFileSync(ctx.argvLog, "utf8")
    .split("----\n")
    .filter((block) => block.trim() !== "")
    .map((block) => block.split("\n").filter((line, i, all) => !(i === all.length - 1 && line === "")));
}

/** The archive files this run put in DEST. */
const archives = (ctx) => names(ctx.dest).filter((n) => /^crow-workspace-.*\.tar$/.test(n));

test("the nightly files copy leaves out Nextcloud's own log files", () => {
  const ctx = ctxNew();
  const r = runBackup(ctx);
  assert.equal(r.status, 0, `backup.sh failed:\n${r.stdout}\n${r.stderr}`);

  const made = archives(ctx);
  assert.equal(made.length, 1, `expected one archive in DEST, saw ${JSON.stringify(names(ctx.dest))}`);

  const calls = dcCalls(ctx);
  const tarCall = calls.find((argv) => argv.includes("tar") && argv.includes("/var/www/html"));
  assert.ok(tarCall, `no in-container tar of /var/www/html was run; calls were ${JSON.stringify(calls)}`);

  // The copy still covers the whole document root.
  assert.deepEqual(tarCall.slice(tarCall.indexOf("-C"), tarCall.indexOf("-C") + 2), ["-C", "/var/www/html"],
    `-C /var/www/html must stay: ${JSON.stringify(tarCall)}`);

  // Each exclude is present EXACTLY as written — the `*` arrives at tar as a
  // literal asterisk (the host shell did not glob-expand it).
  for (const ex of EXCLUDES) {
    assert.ok(tarCall.includes(ex), `${ex} is missing from the tar argv: ${JSON.stringify(tarCall)}`);
  }

  // ...and they are tar options, so they come BEFORE the final `.`.
  const dot = tarCall.lastIndexOf(".");
  assert.ok(dot > 0, `the tar argv must end with the "." root argument: ${JSON.stringify(tarCall)}`);
  for (const ex of EXCLUDES) {
    assert.ok(tarCall.indexOf(ex) < dot, `${ex} must come before the final ".": ${JSON.stringify(tarCall)}`);
  }

  // Only the log files: no broader exclusion that would drop user data.
  const excludes = tarCall.filter((a) => a.startsWith("--exclude"));
  assert.deepEqual(excludes, EXCLUDES, `the tar excludes are exactly Nextcloud's log files: ${JSON.stringify(excludes)}`);
});

test("a tar that fails for any other reason still fails the backup", () => {
  const ctx = ctxNew();
  const r = runBackup(ctx, { FAKE_TAR_RC: "1" });
  assert.notEqual(r.status, 0, `a failing tar must fail the backup:\n${r.stdout}\n${r.stderr}`);
  assert.deepEqual(archives(ctx), [], `no archive may be left in DEST, saw ${JSON.stringify(names(ctx.dest))}`);
  // The run really did reach the files copy (so it is not failing earlier).
  const calls = dcCalls(ctx);
  assert.ok(calls.some((argv) => argv.includes("tar") && argv.includes("/var/www/html")),
    `expected the in-container tar to have run; calls were ${JSON.stringify(calls)}`);
  assert.match(r.stderr, /ALERT/, `the failure is reported loudly: ${r.stderr}`);
});