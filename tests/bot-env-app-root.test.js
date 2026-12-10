/**
 * Backlog 144: every bot process carries CROW_APP_ROOT.
 *
 * A bundle resolver (`bundles/* /server/app-root.js`, ~23 copies) tries
 * `CROW_APP_ROOT` -> the in-repo guess -> `$HOME/crow`. `servers/gateway/index.js`
 * exports the app root for itself and its children, and `servers/shared/bot-env.js`
 * passes the name through the bot env allowlist — but three entry points run as
 * their own process from a unit, with no gateway above them:
 * `scripts/pi-bots/bridge_tick.mjs`, `scripts/pi-bots/discord_gateway.mjs` and
 * `scripts/pi-bots/gateways/gateway_runner.mjs` (the Telegram/Slack host). A bot
 * spawned by one of those fell through to the `~/crow` guess, which inside a
 * contain sandbox is the sandbox's writable tmpfs home — a bot shell in the same
 * sandbox could plant `servers/db.js` there and `appImport` would load it.
 *
 * This file pins (a) the derivation each entry point makes from its OWN file path,
 * (b) the belt in `scripts/pi-bots/bridge.mjs` that puts the name on every pi
 * child env, and (c) the mcp_writer finding: a bundle stdio block carries no app
 * root of its own, so it inherits the one pi has.
 *
 * STYLE PER ENTRY POINT: every one of the three is asserted STATICALLY — importing
 * any of them starts its real loop (bridge_tick runs a tick, discord_gateway opens
 * a discord.js Client per bot, gateway_runner's module body ends in an IIFE that
 * arms the gate/reaper/timers). So each test reads the file, requires the exact
 * derivation lines to appear BEFORE anything that starts work, and then evaluates
 * that same derivation with `import.meta.url` bound to the entry file's own URL,
 * so a wrong number of `..` segments would fail here rather than in production.
 *
 * The bridge env itself IS asserted dynamically: a stub pi child records the
 * CROW_APP_ROOT it was started with (the pattern of tests/bot-env-scrub.test.js).
 */
import "./helpers/pi-scratch-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The stub child is a bare node process: no sandbox wrapper, no pi-lab needed.
process.env.CROW_PI_SANDBOX = "off";

/**
 * The ONE derivation shape every entry point uses (the same three lines
 * `servers/gateway/index.js` uses), with the number of `..` segments captured.
 */
const DERIVATION = /const __appRootDir = dirnamePath\(fileURLToPath\(import\.meta\.url\)\);\nconst __appRoot = resolvePath\(__appRootDir, ((?:"\.\."(?:, "\.\.")*))\);\nprocess\.env\.CROW_APP_ROOT \|\|= __appRoot;/;

/**
 * Read `rel`, require the backlog-144 derivation before `workStarts`, and evaluate
 * that very derivation with `import.meta.url` = the entry file's own URL.
 * `preset` exercises the `||=` (an inherited value is kept, never replaced).
 */
function assertDerivation(rel, workStarts, preset = undefined) {
  const file = join(REPO, rel);
  const src = readFileSync(file, "utf8");
  // The file still parses as ESM (node --check honours the .mjs extension).
  assert.doesNotThrow(() => execFileSync(process.execPath, ["--check", file], { stdio: "pipe" }), `${rel}: must still parse`);
  const m = src.match(DERIVATION);
  assert.ok(m, `${rel}: the CROW_APP_ROOT derivation (const __appRootDir/__appRoot + "||=") is missing`);
  // The one-line comment citing the backlog item, immediately above it.
  const above = src.slice(Math.max(0, m.index - 400), m.index);
  assert.match(above, /\/\/ Backlog 144:/, `${rel}: the derivation must carry its backlog-144 comment line`);
  // As early as possible: before anything that starts this process's real work.
  const workAt = src.indexOf(workStarts);
  assert.ok(workAt > 0, `${rel}: the work-start marker ${JSON.stringify(workStarts)} was not found`);
  assert.ok(m.index < workAt, `${rel}: the derivation must come before ${JSON.stringify(workStarts)}`);
  // ...and before any spawn (none of the three spawns today; a future one must not run first).
  for (const marker of ["spawn(", "spawnSync(", "execFile(", "fork("]) {
    const at = src.indexOf(marker);
    assert.ok(at === -1 || m.index < at, `${rel}: ${marker} appears before the CROW_APP_ROOT derivation`);
  }
  // Evaluate the SAME lines, with import.meta.url bound to this file's URL.
  const url = new URL(`../${rel}`, import.meta.url).href;
  const block = m[0].replace(/import\.meta\.url/g, JSON.stringify(url));
  const run = (env) => {
    const proc = { env };
    // eslint-disable-next-line no-new-func -- evaluating the entry's own derivation text
    const fn = new Function("dirnamePath", "resolvePath", "fileURLToPath", "process", "env", block + "\nreturn env.CROW_APP_ROOT;");
    return fn(dirname, resolve, fileURLToPath, proc, env);
  };
  assert.equal(run({}), REPO, `${rel}: the derived app root is not this checkout`);
  if (preset !== undefined) assert.equal(run({ CROW_APP_ROOT: preset }), preset, `${rel}: an inherited CROW_APP_ROOT must win`);
  return { src, m };
}

test("bridge_tick.mjs (the Gmail tick unit) derives CROW_APP_ROOT from its own path (static)", () => {
  // Importing this file runs runBridgeTick(), so the assertion is static.
  assertDerivation("scripts/pi-bots/bridge_tick.mjs", "(async () => {", "/opt/inherited/checkout");
});

test("discord_gateway.mjs (the Discord unit) derives CROW_APP_ROOT from its own path (static)", () => {
  // Importing this file dials Discord (one discord.js Client per bot).
  assertDerivation("scripts/pi-bots/discord_gateway.mjs", "new Client(", "/opt/inherited/checkout");
});

test("gateways/gateway_runner.mjs (the Telegram/Slack host unit) derives CROW_APP_ROOT from its own path (static)", () => {
  // Importing this file runs its main() IIFE (gate, reaper, job and cron timers).
  assertDerivation("scripts/pi-bots/gateways/gateway_runner.mjs", "(function main() {", "/opt/inherited/checkout");
});

// ─── the belt in bridge.mjs: every pi child env carries CROW_APP_ROOT ──────────

/** Spawn the stub pi through the real PiRpc and read back the CROW_APP_ROOT it got. */
async function piChildAppRoot() {
  const dir = mkdtempSync(join(tmpdir(), "crow-approot-pi-"));
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const stub = join(dir, "stub-pi.mjs");
  const out = join(dir, "env.json");
  writeFileSync(stub, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(out)}, JSON.stringify({ appRoot: process.env.CROW_APP_ROOT ?? null }));`,
    "setTimeout(() => process.exit(0), 30);",
  ].join("\n"));
  const { PiRpc } = await import("../scripts/pi-bots/bridge.mjs");
  const pi = new PiRpc({
    def: { permission_policy: { bash: "deny", write_paths: [] } },
    sessionDir: dir,
    resolved: { provider: "p", model: "m", key: "p/m" },
    nodeBin: process.execPath,
    cliPath: stub,
    diagLog: () => {},
  });
  await new Promise((r) => pi.proc.on("exit", r));
  const value = JSON.parse(readFileSync(out, "utf8")).appRoot;
  rmSync(dir, { recursive: true, force: true });
  return value;
}

test("bridge: the pi child env carries this checkout's CROW_APP_ROOT when the parent has none", async () => {
  const saved = process.env.CROW_APP_ROOT;
  delete process.env.CROW_APP_ROOT;
  try {
    assert.equal(await piChildAppRoot(), REPO);
  } finally {
    if (saved !== undefined) process.env.CROW_APP_ROOT = saved;
  }
});

test("bridge: an inherited CROW_APP_ROOT is replaced by this checkout (round 2: the child gets BRIDGE_APP_ROOT)", async () => {
  const saved = process.env.CROW_APP_ROOT;
  process.env.CROW_APP_ROOT = "/opt/inherited/checkout";
  try {
    // Round 2 changes this deliberately: an inherited value that names another tree (a symlinked
    // /opt/crow, a second checkout) does not exist inside a contain sandbox, so it is not passed on.
    assert.equal(await piChildAppRoot(), REPO);
  } finally {
    if (saved === undefined) delete process.env.CROW_APP_ROOT; else process.env.CROW_APP_ROOT = saved;
  }
});

test("bridge: an inherited CROW_APP_ROOT that does not exist is ignored, with one log line per process", async () => {
  const saved = process.env.CROW_APP_ROOT;
  const bridge = await import("../scripts/pi-bots/bridge.mjs");
  process.env.CROW_APP_ROOT = "/nonexistent/crow";
  bridge._resetInheritedAppRootLogForTest();
  const lines = [];
  const realError = console.error;
  console.error = (...args) => { lines.push(args.map(String).join(" ")); };
  let first;
  let second;
  try {
    first = await piChildAppRoot();
    second = await piChildAppRoot();
  } finally {
    console.error = realError;
    if (saved === undefined) delete process.env.CROW_APP_ROOT; else process.env.CROW_APP_ROOT = saved;
  }
  assert.equal(first, REPO, "the child gets this checkout, not the inherited value");
  assert.equal(second, REPO, "a second spawn gets it too");
  const hits = lines.filter((l) => l.includes("CROW_APP_ROOT (/nonexistent/crow) differs from this bridge's checkout"));
  assert.equal(hits.length, 1, "the differing-value line is logged exactly once per process");
  assert.ok(hits[0].includes(REPO), "the line names this bridge's checkout");
  assert.ok(hits[0].includes("bot children get the checkout"), "the line says what the children get");
});

test("bridge: the belt is derived from bridge.mjs's own path and applied to the final env", () => {
  const src = readFileSync(join(REPO, "scripts/pi-bots/bridge.mjs"), "utf8");
  assert.match(src, /const BRIDGE_APP_ROOT = resolvePath\(dirname\(fileURLToPath\(import\.meta\.url\)\), "\.\.", "\.\."\);/);
  assert.match(src, /env\.CROW_APP_ROOT = BRIDGE_APP_ROOT;/);
  // Round 2: the assignment is unconditional, and the mismatching inherited value is logged once.
  assert.doesNotMatch(src, /env\.CROW_APP_ROOT = process\.env\.CROW_APP_ROOT/);
  assert.match(src, /let inheritedAppRootLogged = false;/);
  assert.match(src, /\[pi-bots\] CROW_APP_ROOT \(" \+ inherited \+ "\) differs from this bridge's checkout/);
  assert.equal(resolve(REPO, "scripts/pi-bots", "..", ".."), REPO, "bridge.mjs sits two levels under the checkout");
});

test("bot-env.js passes CROW_APP_ROOT through the bot env allowlist", async () => {
  // Without this the belt would be filtered out before it reached pi.
  const { buildBotBaseEnv, BOT_ENV_EXACT_KEYS } = await import("../servers/shared/bot-env.js");
  assert.ok(BOT_ENV_EXACT_KEYS.includes("CROW_APP_ROOT"), "CROW_APP_ROOT is on the bot env allowlist");
  const env = buildBotBaseEnv({ CROW_APP_ROOT: "/opt/inherited/checkout", LANG: "C.UTF-8", SOME_TOKEN: "t" });
  assert.equal(env.CROW_APP_ROOT, "/opt/inherited/checkout");
  assert.equal("SOME_TOKEN" in env, false);
});

// ─── mcp_writer: a bundle stdio block carries no app root of its own ───────────

test("mcp_writer: a bundle block carries no CROW_APP_ROOT, so it inherits pi's (the finding)", async () => {
  // mcp_writer only ever writes the INSTANCE values it derived (core catalog blocks) or
  // the add-on entry's own env. A bundle block therefore carries no app root — the name
  // reaches the bundle's app-root.js through the env pi was started with.
  const home = mkdtempSync(join(tmpdir(), "crow-approot-writer-"));
  try {
    writeFileSync(join(home, "mcp-addons.json"), JSON.stringify({
      ramble: { command: "node", args: ["server/index.js"], env: { RAMBLE_TAG: "1" } },
    }));
    const { extraServersFromExtensions } = await import("../scripts/pi-bots/mcp_writer.mjs");
    const { servers } = extraServersFromExtensions(
      { tools: { crow_mcp: ["ramble/*"] } }, home, { canonical: { mcpServers: {} } });
    const block = servers.ramble;
    assert.ok(block && block.command, "the bundle block was minted");
    assert.equal(Object.hasOwn(block.env || {}, "CROW_APP_ROOT"), false, "the writer sets no app root on a bundle block");
    assert.equal(block.env.RAMBLE_TAG, "1", "the entry's own env still rides along");
    // The contract this finding rests on, pinned: pi-lab lays a block's env OVER the env the
    // child inherits from pi (the same contract mcp_writer's stripActorEnv relies on), so the
    // bridge's belt reaches the bundle resolver. A change to that contract is caught here.
    const writerSrc = readFileSync(join(REPO, "scripts/pi-bots/mcp_writer.mjs"), "utf8");
    assert.match(writerSrc, /laid OVER the env the child inherits from pi/);
    const childEnv = { ...{ PATH: process.env.PATH, CROW_APP_ROOT: REPO }, ...(block.env || {}) };
    assert.equal(childEnv.CROW_APP_ROOT, REPO, "CROW_APP_ROOT survives the block env");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});