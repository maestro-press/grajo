/**
 * Tier A integrity guard for the native runtime under its own user (C6, Revision 1).
 *
 * crow-native@<port>.service runs whatever binary sits in
 * <CROW_HOME>/data/runtimes/llamacpp, loads whatever model sits in
 * <CROW_HOME>/data/models/blobs, and takes its request from
 * <CROW_HOME>/native-units/<port>.args. A CONTAINED bot must not be able to touch
 * any of the three. This pins that the contain plan (scripts/pi-bots/pi_contain.mjs
 * buildContainPlan) never BINDS any of them — not read-only, not read-write — in any
 * mode it has (the default data-dir bind, noDb, an operator keep-list, a bot's own
 * write_paths / read_paths / workspace naming them), and that when the data dir
 * root IS bound read-write the runtimes and models entries are masked over
 * (present or not yet created).
 *
 * Uncontained same-uid code can still choose what runs, as it can for everything
 * else on the box; root-owned verified copies are a separate owner decision.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { buildContainPlan, ContainRefused } from "../scripts/pi-bots/pi_contain.mjs";

const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-native-contain-")));
after(() => rmSync(T, { recursive: true, force: true }));
const mk = (...p) => { const d = join(...p); mkdirSync(d, { recursive: true }); return d; };

const H = mk(T, "home", "alex");
const node = mk(H, ".nvm", "versions", "node", "v24.0.0");
mk(node, "bin"); writeFileSync(join(node, "bin", "node"), "");
const cliRoot = mk(node, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
mk(cliRoot, "dist"); writeFileSync(join(cliRoot, "dist", "cli.js"), "");
const app = mk(H, "crow");
const piLab = mk(H, "pi-lab");
const agent = mk(H, ".pi", "agent");
for (const d of ["pkg", "agents", "prompts", "bin", "sessions"]) mk(agent, d);
const shadow = mk(T, "shadow");
const crowHome = mk(H, ".crow");
const data = mk(crowHome, "data");
writeFileSync(join(data, "crow.db"), "");
const session = mk(T, "sess", "bot-a");
const work = mk(data, "projects", "p1", "workspace");
const cache = mk(crowHome, "bot-cache");

// The three protected trees, populated the way the runtime leaves them.
const runtimes = mk(data, "runtimes", "llamacpp", "b10068");
writeFileSync(join(runtimes, "llama-server"), "#!/bin/sh\n");
const runtimesRoot = join(data, "runtimes");
const blobs = mk(data, "models", "blobs");
writeFileSync(join(blobs, "qwen.gguf"), "GGUF");
const modelsRoot = join(data, "models");
const units = mk(crowHome, "native-units");
writeFileSync(join(units, "18100.args"), "CROW_NATIVE_PORT=18100\n");

const PROTECTED = [runtimesRoot, join(data, "runtimes", "llamacpp"), blobs, modelsRoot, units];

function base(over = {}) {
  return {
    home: H, uid: 1000, nodeBin: join(node, "bin", "node"), cliPath: join(cliRoot, "dist", "cli.js"),
    appRoot: app, piLabDir: piLab, piAgentDir: agent, shadowAgentDir: shadow,
    crowHome, dataDir: data, botCacheDir: cache,
    sessionDir: session, cwd: session, workspaceDir: null,
    writePaths: [], readPaths: [], mcpServers: [],
    systemDirs: ["/usr", "/etc"], ...over,
  };
}

/** [flag, src, dest] for every bind-like op; [flag, dest] for tmpfs. */
function ops(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (["--ro-bind", "--bind", "--ro-bind-try", "--bind-try", "--dev-bind", "--symlink"].includes(args[i])) { out.push([args[i], args[i + 1], args[i + 2]]); i += 2; }
    else if (["--bind-fd", "--ro-bind-fd"].includes(args[i])) { out.push([args[i], `fd:${args[i + 1]}`, args[i + 2]]); i += 2; }
    else if (["--tmpfs", "--dev", "--proc", "--chdir", "--remount-ro", "--dir"].includes(args[i])) { out.push([args[i], null, args[i + 1]]); i += 1; }
  }
  return out;
}
const atOrUnder = (p, root) => p === root || p.startsWith(root + sep);

function assertNothingProtectedBound(plan, label) {
  for (const [flag, src, dest] of ops(plan.args)) {
    if (!["--ro-bind", "--bind", "--ro-bind-try", "--bind-try", "--dev-bind", "--bind-fd", "--ro-bind-fd"].includes(flag)) continue;
    if (src === "/dev/null") continue; // a file mask
    for (const root of PROTECTED) {
      assert.ok(!(typeof src === "string" && atOrUnder(src, root)), `${label}: ${flag} binds a protected source ${src}`);
      // A bind whose DEST is a protected path (and whose source is not /dev/null) would put
      // a host directory there; only a mask may land on one.
      assert.ok(!atOrUnder(dest, root), `${label}: ${flag} ${src} lands on a protected path ${dest}`);
    }
  }
}

/** When the data dir root is bound, runtimes/ and models/ must each be masked at their own path. */
function assertMaskedWhenDataBound(plan, label) {
  const o = ops(plan.args);
  const dataBound = o.some(([f, s, d]) => (f === "--bind" || f === "--ro-bind") && s === data && d === data);
  if (!dataBound) return;
  for (const name of [runtimesRoot, modelsRoot]) {
    const masked = o.some(([f, s, d]) => d === name && (f === "--tmpfs" || (f === "--ro-bind" && s !== name)));
    assert.ok(masked, `${label}: ${name} is masked over the read-write data dir`);
  }
}

function plans() {
  const cases = [
    ["default", {}],
    ["noDb (core doors)", { noDb: true, dbPaths: [join(data, "crow.db")] }],
    ["workspace bound", { workspaceDir: work, workspacePin: work }],
    ["keep-list naming them", { dataKeep: ["runtimes", "models", "native-units"] }],
    ["write_paths naming them", { writePaths: [runtimesRoot, blobs, units, join(runtimes, "llama-server")] }],
    ["read_paths naming them", { readPaths: [runtimesRoot, blobs, units, modelsRoot] }],
    ["write_paths naming their parents", { writePaths: [crowHome, join(data, "models")] }],
    ["noDb + write_paths naming them", { noDb: true, dbPaths: [join(data, "crow.db")], writePaths: [runtimesRoot, blobs, units] }],
  ];
  return cases;
}

for (const [label, over] of plans()) {
  test(`contain plan never binds the runtime, the model blobs or the unit args: ${label}`, () => {
    let plan;
    try {
      plan = buildContainPlan(base(over));
    } catch (err) {
      // A refused spawn binds nothing at all.
      assert.ok(err instanceof ContainRefused, `${label}: ${err && err.message}`);
      // This case states the matching pin, so the plan must be BUILT and masked below,
      // never refused: the catch branch would hide a regression behind a passing test.
      assert.notEqual(label, "workspace bound", `${label}: the pinned workspace must build a plan`);
      return;
    }
    assertNothingProtectedBound(plan, label);
    assertMaskedWhenDataBound(plan, label);
  });
}

test("the masks hold for runtimes/ and models/ that do not exist yet (named as mount points)", () => {
  const fresh = mk(T, "fresh-home", ".crow");
  const freshData = mk(fresh, "data");
  writeFileSync(join(freshData, "crow.db"), "");
  const plan = buildContainPlan(base({ crowHome: fresh, dataDir: freshData, botCacheDir: mk(fresh, "bot-cache") }));
  const o = ops(plan.args);
  for (const name of ["runtimes", "models"]) {
    const p = join(freshData, name);
    assert.ok(o.some(([f, , d]) => d === p && (f === "--tmpfs" || f === "--ro-bind")), `${name} masked although absent`);
    assert.ok((plan.mountPoints || []).includes(p), `${name} named as a mount point`);
  }
});
