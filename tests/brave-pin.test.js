// The pinned brave-search install: the spawn-time check (scripts/pi-bots/brave-pin.mjs), the writer's
// pin pass (pinNoDbIntegrations), and the installer helper (scripts/ops/brave-pin/pin-install.mjs).
// No network: the installer runs on local fixture tarballs through its fetch seam and --tarballs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "brave-pin-"));
after(() => rmScratch(root));

const pin = await import("../scripts/pi-bots/brave-pin.mjs");
const cat = await import("../scripts/pi-bots/crow-server-catalog.mjs");
const inst = await import("../scripts/ops/brave-pin/pin-install.mjs");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

// ---- the spawn-time check over a fake fs -------------------------------------
const DIR = "/usr/local/lib/crow-mcp/brave-search-0.6.2";
const ENTRY_REL = pin.BRAVE_PIN_ENTRY_REL;
const ENTRY_DATA = Buffer.from("#!/usr/bin/env node\nconsole.log('x')\n");
function fakeTree() {
  const nodes = new Map();
  const dir = (p) => nodes.set(p, { kind: "dir", uid: 0, mode: 0o755 });
  let cur = DIR + "/" + ENTRY_REL;
  for (cur = cur.slice(0, cur.lastIndexOf("/")); cur; cur = cur.slice(0, cur.lastIndexOf("/"))) dir(cur);
  dir("/");
  nodes.set(DIR + "/" + ENTRY_REL, { kind: "file", uid: 0, mode: 0o644, data: ENTRY_DATA });
  const manifest = Buffer.from(`${sha256(ENTRY_DATA)}  ${ENTRY_REL}\n${"a".repeat(64)}  node_modules/zod/package.json\n`
    .split("\n").filter(Boolean).sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join("\n") + "\n");
  nodes.set(DIR + "/MANIFEST.sha256", { kind: "file", uid: 0, mode: 0o644, data: manifest });
  const fs = {
    lstatSync(p) {
      const n = nodes.get(p);
      if (!n) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
      return { uid: n.uid, mode: n.mode, isFile: () => n.kind === "file", isDirectory: () => n.kind === "dir", isSymbolicLink: () => n.kind === "link" };
    },
    readFileSync(p) { const n = nodes.get(p); if (!n || n.kind !== "file") throw new Error("ENOENT"); return n.data; },
  };
  return { nodes, fs, manifestSha256: sha256(manifest) };
}
const check = (t, over = {}) => pin.verifyPinnedInstall({ dir: DIR, entryRel: ENTRY_REL, fs: t.fs, manifestSha256: t.manifestSha256, ...over });

test("verifyPinnedInstall: a clean root-owned tree with the pinned manifest passes", () => {
  assert.equal(check(fakeTree()), null);
});

const CHECKED_IN = join(import.meta.dirname, "..", "scripts", "ops", "brave-pin", "MANIFEST.sha256");

test("the code-held manifest constant is the sha256 of the checked-in expected manifest (a reviewed pair)", () => {
  const buf = readFileSync(CHECKED_IN);
  assert.match(pin.BRAVE_PIN_MANIFEST_SHA256, /^[0-9a-f]{64}$/);
  assert.equal(sha256(buf), pin.BRAVE_PIN_MANIFEST_SHA256);
  const lines = pin.parseManifest(buf.toString("utf8"));
  assert.ok(lines, "the checked-in manifest is in the strict format");
  assert.equal(lines.size, 765);
  assert.ok(lines.has(pin.BRAVE_PIN_ENTRY_REL), "it lists the entry script");
  // every line is a file of one of the 15 locked packages, and every package has its package.json
  const pkgs = inst.readLock().map((p) => p.path);
  for (const rel of lines.keys()) assert.ok(pkgs.some((p) => rel.startsWith(p + "/")), rel);
  for (const p of pkgs) assert.ok(lines.has(p + "/package.json"), p);
  assert.deepEqual([...lines.keys()], [...lines.keys()].sort(), "sorted the way the installer sorts");
  assert.equal(pin.BRAVE_PIN_ENTRY, DIR + "/" + ENTRY_REL);
  // a tree whose manifest is not the reviewed one fails closed on the manifest check
  const t = fakeTree();
  assert.equal(pin.verifyPinnedInstall({ dir: DIR, entryRel: ENTRY_REL, fs: t.fs }), "manifest");
});

const failures = {
  "the entry not root-owned": [(t) => { t.nodes.get(DIR + "/" + ENTRY_REL).uid = 1000; }, "chain"],
  "the entry group-writable": [(t) => { t.nodes.get(DIR + "/" + ENTRY_REL).mode = 0o664; }, "chain"],
  "the entry a symlink": [(t) => { t.nodes.get(DIR + "/" + ENTRY_REL).kind = "link"; }, "chain"],
  "an ancestor not root-owned": [(t) => { t.nodes.get("/usr/local/lib/crow-mcp").uid = 1000; }, "chain"],
  "an ancestor world-writable": [(t) => { t.nodes.get("/usr/local").mode = 0o757; }, "chain"],
  "an ancestor group-writable": [(t) => { t.nodes.get(DIR + "/node_modules").mode = 0o775; }, "chain"],
  "a symlink in the chain": [(t) => { t.nodes.get("/usr/local/lib").kind = "link"; }, "chain"],
  "/ not root-owned": [(t) => { t.nodes.get("/").uid = 5; }, "chain"],
  "the manifest hash differs": [(t) => { t.manifestSha256 = "b".repeat(64); }, "manifest"],
  "the manifest constant malformed": [(t) => { t.manifestSha256 = "xyz"; }, "manifest"],
  "the manifest not root-owned": [(t) => { t.nodes.get(DIR + "/MANIFEST.sha256").uid = 1000; }, "manifest"],
  "the manifest a symlink": [(t) => { t.nodes.get(DIR + "/MANIFEST.sha256").kind = "link"; }, "manifest"],
  "the manifest missing the entry line": [(t) => {
    const m = Buffer.from(`${"a".repeat(64)}  node_modules/zod/package.json\n`);
    t.nodes.get(DIR + "/MANIFEST.sha256").data = m; t.manifestSha256 = sha256(m);
  }, "manifest"],
  "a malformed manifest": [(t) => {
    const m = Buffer.from(`not a manifest\n`); t.nodes.get(DIR + "/MANIFEST.sha256").data = m; t.manifestSha256 = sha256(m);
  }, "manifest"],
  "the entry hash differs": [(t) => { t.nodes.get(DIR + "/" + ENTRY_REL).data = Buffer.from("planted"); }, "entry"],
  "the entry missing": [(t) => { t.nodes.delete(DIR + "/" + ENTRY_REL); }, "fs"],
  "the fs throwing": [(t) => { t.fs.lstatSync = () => { throw new Error("EIO"); }; }, "fs"],
  "the manifest unreadable": [(t) => { t.fs.readFileSync = () => { throw new Error("EACCES"); }; }, "fs"],
};
for (const [label, [mutate, want]] of Object.entries(failures)) {
  test(`verifyPinnedInstall fails closed: ${label} -> ${want}`, () => {
    const t = fakeTree();
    mutate(t);
    assert.equal(check(t, { manifestSha256: t.manifestSha256 }), want);
  });
}

test("verifyPinnedInstall: a relative dir or an entry escaping the dir fails the chain check", () => {
  const t = fakeTree();
  assert.equal(check(t, { dir: "usr/local" }), "chain");
  assert.equal(check(t, { entryRel: "../../../../etc/passwd" }), "chain");
});

test("parseManifest: strict lines only", () => {
  const h = "c".repeat(64);
  assert.equal(pin.parseManifest(`${h}  a/b.js\n`).get("a/b.js"), h);
  for (const bad of ["", `${h}  a\n${h}  a\n`, `${h}  /abs\n`, `${h}  a/../b\n`, `${h} a\n`, `${h}  a`, `${h.toUpperCase()}  a\n`, `${h}  a\n\n`]) {
    assert.equal(pin.parseManifest(bad), null, JSON.stringify(bad));
  }
});

// ---- the writer's pin pass (allowlist env + fail-closed drop) ------------------
const NODE_DIR = cat.pinnedNodeDir();
const reviewed = (env = { BRAVE_API_KEY: "k-test" }) => ({ command: "node", args: [pin.BRAVE_PIN_ENTRY], env });
const NPX = () => ({ command: "npx", args: ["-y", "@modelcontextprotocol/server-brave-search"], env: { BRAVE_API_KEY: "k" } });
// Names an attacker-influenced env could carry; every one must reach the child as "" (or not at all).
const HOSTILE = ["OPENSSL_CONF", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_COMPILE_CACHE", "NODE_ICU_DATA", "NODE_USE_SYSTEM_CA", "SSL_CERT_FILE",
  "SSL_CERT_DIR", "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "LD_BIND_NOW", "NODE_REDIRECT_WARNINGS", "NODE_V8_COVERAGE", "NODE_OPTIONS",
  "NODE_PATH", "NODE_EXTRA_CA_CERTS", "npm_config_cache", "NPM_CONFIG_USERCONFIG", "CROW_DB_PATH", "SOME_OTHER_NAME"];
const PROXY = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_USE_ENV_PROXY"];

test("pinnedNodeDir is the directory of bare 'node' under resolve-command.js (process.execPath)", () => {
  assert.equal(NODE_DIR, join(process.execPath, ".."));
});

test("pinNoDbIntegrations: a passing check sets envExact, pins PATH and blanks EVERY other seen name (allowlist)", () => {
  const servers = { "brave-search": reviewed({ BRAVE_API_KEY: "k-test", CROW_STORAGE_FROM_HOST: "0", CROW_ACTOR_BOT_ID: "b", FROM_CANONICAL: "1" }) };
  const inherited = [...HOSTILE, "HOME", "TMPDIR", "PATH", ...PROXY, "BRAVE_API_KEY", "USER"];
  const r = cat.pinNoDbIntegrations(servers, { check: () => null, inheritedNames: inherited });
  assert.deepEqual(r, { warnings: [], dropped: [] });
  const b = servers["brave-search"];
  assert.deepEqual(Object.keys(b).sort(), ["args", "command", "env", "envExact"]);
  assert.equal(b.envExact, true);
  assert.equal(b.command, "node");
  const env = b.env;
  assert.equal(env.PATH, NODE_DIR);
  assert.equal(env.BRAVE_API_KEY, "k-test");
  assert.equal(env.CROW_STORAGE_FROM_HOST, "0");
  assert.equal(env.CROW_ACTOR_BOT_ID, "b");
  for (const k of [...HOSTILE, "FROM_CANONICAL", "USER"]) assert.equal(env[k], "", k);
  for (const k of ["HOME", "TMPDIR", ...PROXY]) assert.ok(!(k in env), k + " is not set by the writer (inherited or spawn-time)");
  // the blanked names that are never seen are blanked anyway
  for (const k of pin.PINNED_CHILD_BLANKED_ENV) assert.ok(k in env, k);
  assert.ok(cat.isNoDbIntegrationBlock("brave-search", b), "the pinned env is the reviewed shape");
  // a value the canonical block carried for a hostile name is overwritten with ""
  const s2 = { "brave-search": reviewed({ BRAVE_API_KEY: "k", NODE_OPTIONS: "--require /tmp/x.js", OPENSSL_CONF: "/tmp/o.cnf" }) };
  cat.pinNoDbIntegrations(s2, { check: () => null });
  assert.equal(s2["brave-search"].env.NODE_OPTIONS, "");
  assert.equal(s2["brave-search"].env.OPENSSL_CONF, "");
});

test("finishPinnedIntegrationEnv: proxies copied from the spawn env, every other spawn name blanked, HOME/TMPDIR inherited", () => {
  const servers = { "brave-search": reviewed({ BRAVE_API_KEY: "k" }) };
  cat.pinNoDbIntegrations(servers, { check: () => null });
  const spawnEnv = { PATH: "/tmp/evil:/usr/bin", HOME: "/h", TMPDIR: "/tmp", HTTPS_PROXY: "http://127.0.0.1:39080", https_proxy: "http://127.0.0.1:39080",
    NO_PROXY: "127.0.0.1", NODE_USE_ENV_PROXY: "1", PI_PROVIDER: "x", CUSTOM: "v", ...Object.fromEntries(HOSTILE.map((k) => [k, "/tmp/x"])) };
  const cfg = { mcpServers: { ...servers, other: { command: "x", env: { A: "1" } } } };
  const r = cat.finishPinnedIntegrationEnv(cfg, spawnEnv);
  assert.equal(r.changed, true);
  assert.notEqual(r.mcpConfig, cfg);
  assert.deepEqual(cfg.mcpServers["brave-search"], servers["brave-search"], "the input is not mutated");
  const env = r.mcpConfig.mcpServers["brave-search"].env;
  assert.equal(env.PATH, NODE_DIR);
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:39080");
  assert.equal(env.https_proxy, "http://127.0.0.1:39080");
  assert.equal(env.NO_PROXY, "127.0.0.1");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.ok(!("HTTP_PROXY" in env), "a proxy name the spawn does not carry stays absent");
  for (const k of [...HOSTILE, "PI_PROVIDER", "CUSTOM"]) assert.equal(env[k], "", k);
  assert.ok(!("HOME" in env) && !("TMPDIR" in env));
  assert.equal(r.mcpConfig.mcpServers["brave-search"].envExact, true);
  assert.deepEqual(r.mcpConfig.mcpServers.other, { command: "x", env: { A: "1" } });
  assert.ok(cat.isNoDbIntegrationBlock("brave-search", r.mcpConfig.mcpServers["brave-search"]), "still the reviewed shape after the spawn pass");
  // nothing pinned: unchanged, same object
  const none = { mcpServers: { "brave-search": { disabled: true } } };
  assert.deepEqual(cat.finishPinnedIntegrationEnv(none, spawnEnv), { changed: false, mcpConfig: none });
});

test("bridge: the spawn pass runs on pi's final env right before the config is piped", () => {
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "pi-bots", "bridge.mjs"), "utf8");
  const at = src.indexOf("finishPinnedIntegrationEnv(opts.mcpConfig, launch.env)");
  assert.ok(at > 0);
  assert.ok(at < src.indexOf("this.proc = spawn(launch.cmd"), "before the spawn");
  assert.ok(at < src.indexOf("cfgPipe.end(JSON.stringify(opts.mcpConfig"), "before the config is piped");
});

for (const failed of ["chain", "manifest", "entry", "fs"]) {
  test(`pinNoDbIntegrations: a failed ${failed} check leaves brave-search out with exactly one line naming it`, () => {
    const servers = { "brave-search": reviewed({ BRAVE_API_KEY: "SECRET-VALUE" }) };
    const r = cat.pinNoDbIntegrations(servers, { check: () => failed });
    assert.deepEqual(servers["brave-search"], { disabled: true });
    assert.deepEqual(r.dropped, ["brave-search"]);
    assert.deepEqual(r.warnings, [`[no-db] brave-search: the pinned install failed its ${failed} check; left out`]);
  });
}

test("pinNoDbIntegrations: a check that throws fails closed; the default check (no install here) fails closed", () => {
  const s = { "brave-search": reviewed() };
  assert.deepEqual(cat.pinNoDbIntegrations(s, { check: () => { throw new Error("boom"); } }).dropped, ["brave-search"]);
  // The DEFAULT check reads this host's real install: a host with a verified pinned install keeps the
  // block, any other host (CI) leaves it out. Either way the result follows the real check.
  const d = { "brave-search": reviewed() };
  const r = cat.pinNoDbIntegrations(d);
  if (pin.verifyPinnedInstall() === null) {
    assert.equal(d["brave-search"].command, "node");
    assert.deepEqual(d["brave-search"].args, [pin.BRAVE_PIN_ENTRY]);
    assert.deepEqual(r.warnings, []);
  } else {
    assert.deepEqual(d["brave-search"], { disabled: true });
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /^\[no-db\] brave-search: the pinned install failed its (chain|manifest|fs) check; left out$/);
  }
});

test("pinNoDbIntegrations: the npx block (and any other non-pinned brave-search shape) is DISABLED with the one fixed line", () => {
  const shapes = [NPX(), reviewed({ BRAVE_API_KEY: "k" }), { url: "http://127.0.0.1:1/x" }];
  shapes[1].args = [pin.BRAVE_PIN_ENTRY, "--x"];
  for (const block of [...shapes, { command: "/usr/bin/node", args: [pin.BRAVE_PIN_ENTRY] }, { command: "bash", args: ["-c", "x"] }]) {
    let called = 0;
    const servers = { "brave-search": block, other: { command: "npx", args: ["-y", "x"] } };
    const r = cat.pinNoDbIntegrations(servers, { check: () => { called++; return null; } });
    assert.equal(called, 0, "not checked");
    assert.deepEqual(servers["brave-search"], { disabled: true });
    assert.deepEqual(r.warnings, ["[no-db] brave-search: only the pinned install may run; the npx block was left out"]);
    assert.deepEqual(servers.other, { command: "npx", args: ["-y", "x"] }, "other servers are not this pass's business");
  }
});

test("pinNoDbIntegrations: an add-on copy (resolved node path + cwd + pin) becomes the bare pinned shape", () => {
  const servers = { "brave-search": { command: process.execPath, args: [pin.BRAVE_PIN_ENTRY], cwd: "/x/bundles/brave-search", command_sha256: "a".repeat(64),
    env: { BRAVE_API_KEY: "k" } } };
  const r = cat.pinNoDbIntegrations(servers, { check: () => null });
  assert.deepEqual(r.dropped, []);
  assert.equal(servers["brave-search"].command, "node");
  assert.deepEqual(Object.keys(servers["brave-search"]).sort(), ["args", "command", "env", "envExact"]);
  assert.ok(cat.isNoDbIntegrationBlock("brave-search", servers["brave-search"]));
});

test("isNoDbIntegrationBlock: pinned names accept only their fixed values; envExact must be exactly true", () => {
  const ok = (env, over = {}) => cat.isNoDbIntegrationBlock("brave-search", { ...reviewed({ BRAVE_API_KEY: "k", ...env }), ...over });
  assert.equal(ok({ PATH: NODE_DIR, NODE_OPTIONS: "", npm_config_x: "", OPENSSL_CONF: "", ANY: "" }), true);
  assert.equal(ok({ HTTPS_PROXY: "http://127.0.0.1:39080", NODE_USE_ENV_PROXY: "1" }), true);
  assert.equal(ok({}, { envExact: true }), true);
  for (const v of [false, "true", 1, null]) assert.equal(ok({}, { envExact: v }), false, String(v));
  assert.equal(ok({ PATH: "/tmp/evil:" + NODE_DIR }), false);
  assert.equal(ok({ PATH: "/usr/bin" }), false);
  for (const k of HOSTILE) assert.equal(ok({ [k]: "/tmp/x" }), false, k);
  assert.equal(ok({ HOME: "/x" }), false, "HOME is inherited from pi, never set by the block");
  assert.equal(ok({ TMPDIR: "" }), false);
  assert.equal(ok({ HTTPS_PROXY: "/x/crow.db" }), false);
});

test("registry shapes: the core registry and the brave-search bundle are the pinned launch, never npx", async () => {
  const { EXTERNAL_SERVERS } = await import("../scripts/server-registry.js");
  const reg = EXTERNAL_SERVERS.find((s) => s.name === "brave-search");
  assert.equal(reg.command, "node");
  assert.deepEqual(reg.args, [pin.BRAVE_PIN_ENTRY]);
  const root2 = join(import.meta.dirname, "..");
  const manifest = JSON.parse(readFileSync(join(root2, "bundles", "brave-search", "manifest.json"), "utf8"));
  const addons = JSON.parse(readFileSync(join(root2, "registry", "add-ons.json"), "utf8"))["add-ons"].find((a) => a.id === "brave-search");
  for (const m of [manifest, addons]) {
    assert.equal(m.server.command, "node");
    assert.deepEqual(m.server.args, [pin.BRAVE_PIN_ENTRY]);
  }
  assert.equal(addons.version, manifest.version);
});

// ---- the installer helper over local fixtures ----------------------------------
function tarEntry(name, data, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0", 257); h.write("00", 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length);
  return Buffer.concat([h, data, pad]);
}
const tgz = (files, extra = []) => gzipSync(Buffer.concat([
  ...Object.entries(files).map(([n, d]) => tarEntry("package/" + n, Buffer.from(d))), ...extra, Buffer.alloc(1024)]));
const integrity = (b) => "sha512-" + createHash("sha512").update(b).digest("base64");
const REG = "https://registry.npmjs.org/";
const A_FILES = { "package.json": '{"name":"@scope/a","version":"1.0.0"}', "dist/index.js": "import 'b';\n" };
const B_FILES = { "package.json": '{"name":"b","version":"2.0.0"}', "index.js": "module.exports = 1;\n" };
const manifestOf = (pkgs) => Object.entries(pkgs).flatMap(([p, files]) => Object.entries(files).map(([rel, d]) => [`${p}/${rel}`, d]))
  .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([rel, d]) => `${sha256(Buffer.from(d))}  ${rel}`).join("\n") + "\n";

function fixture(over = {}, expectedFiles = null) {
  const dir = mkdtempSync(join(root, "inst-"));
  chmodSync(dir, 0o755);
  const tarballs = join(dir, "tarballs"); mkdirSync(tarballs);
  const a = tgz(A_FILES);
  const b = tgz(B_FILES);
  writeFileSync(join(tarballs, "a-1.0.0.tgz"), a);
  writeFileSync(join(tarballs, "b-2.0.0.tgz"), b);
  const lock = { name: "x", lockfileVersion: 3, requires: true, packages: {
    "": { dependencies: { "@scope/a": "1.0.0" } },
    "node_modules/@scope/a": { version: "1.0.0", resolved: `${REG}@scope/a/-/a-1.0.0.tgz`, integrity: integrity(a) },
    "node_modules/b": { version: "2.0.0", resolved: `${REG}b/-/b-2.0.0.tgz`, integrity: integrity(b) },
    ...over,
  } };
  const lockPath = join(dir, "lock.json");
  writeFileSync(lockPath, JSON.stringify(lock));
  const expected = manifestOf(expectedFiles || { "node_modules/@scope/a": A_FILES, "node_modules/b": B_FILES });
  const expectedManifestPath = join(dir, "EXPECTED.sha256");
  writeFileSync(expectedManifestPath, expected);
  const stagingBase = join(dir, "stage-base"); mkdirSync(stagingBase, { mode: 0o755 }); chmodSync(stagingBase, 0o755);
  const me = { uid: process.getuid(), gid: process.getgid() };
  const target = join(dir, "lib", "crow-mcp", "pkg-1.0.0");
  const opts = { target, lockPath, tarballs, stagingBase, expectedManifestPath, manifestSha256: sha256(Buffer.from(expected)), ...me };
  return { dir, tarballs, lockPath, a, b, target, opts, ...me };
}
const verifyOf = (f, over = {}) => inst.verify({ target: f.target, uid: f.uid, gid: f.gid, chainRoot: f.dir, manifestSha256: f.opts.manifestSha256, ...over });

test("installer: the checked-in lock is today's 15 packages, all registry-resolved, all sha512", () => {
  const pkgs = inst.readLock();
  assert.equal(pkgs.length, 15);
  assert.ok(pkgs.every((p) => p.resolved.startsWith(REG) && p.integrity.startsWith("sha512-")));
  const brave = pkgs.find((p) => p.name === "@modelcontextprotocol/server-brave-search");
  assert.equal(brave.version, "0.6.2");
  assert.equal(inst.TARGET, pin.BRAVE_PIN_DIR);
  assert.equal(inst.EXPECTED_MANIFEST_PATH, CHECKED_IN);
});

test("installer: --tarballs install lays out the lock's paths, the manifest equals the expected one, modes 0755/0644; verify passes", async () => {
  const f = fixture();
  const r = await inst.install(f.opts);
  assert.equal(readFileSync(join(f.target, "node_modules/@scope/a/dist/index.js"), "utf8"), "import 'b';\n");
  assert.equal(readFileSync(join(f.target, "node_modules/b/index.js"), "utf8"), "module.exports = 1;\n");
  const manifest = readFileSync(join(f.target, "MANIFEST.sha256"));
  assert.deepEqual(manifest, readFileSync(f.opts.expectedManifestPath));
  assert.equal(r.manifestSha256, f.opts.manifestSha256);
  assert.deepEqual(verifyOf(f), []);
  // the staging dir the script made itself is gone afterwards
  assert.deepEqual(readdirSync(f.opts.stagingBase), []);
});

test("installer: a built tree that differs from the checked-in manifest is refused; nothing is installed", async () => {
  const f = fixture({}, { "node_modules/@scope/a": A_FILES, "node_modules/b": { ...B_FILES, "index.js": "other();\n" } });
  await assert.rejects(inst.install(f.opts), /does not match the checked-in manifest; refused/);
  assert.equal(existsSync(f.target), false);
  assert.deepEqual(readdirSync(join(f.dir, "lib", "crow-mcp")), [], "no build dir is left behind");
});

test("installer: an expected manifest whose sha256 is not the reviewed constant is refused before any download", async () => {
  const f = fixture();
  let fetched = 0;
  await assert.rejects(inst.install({ ...f.opts, tarballs: undefined, manifestSha256: "c".repeat(64), fetchImpl: async () => { fetched++; } }),
    /not the reviewed constant/);
  assert.equal(fetched, 0);
  assert.equal(existsSync(f.target), false);
});

test("installer: an integrity mismatch is refused and nothing is installed", async () => {
  const f = fixture();
  writeFileSync(join(f.tarballs, "b-2.0.0.tgz"), tgz({ "package.json": "{}", "index.js": "planted();\n" }));
  await assert.rejects(inst.install(f.opts), /b@2\.0\.0: integrity mismatch; refused/);
  assert.equal(existsSync(f.target), false);
});

test("installer: a resolved URL outside the registry is refused before any fetch", async () => {
  for (const resolved of ["https://evil.example/b/-/b-2.0.0.tgz", "http://registry.npmjs.org/b/-/b-2.0.0.tgz", "file:///tmp/b-2.0.0.tgz",
    "https://registry.npmjs.org.evil.example/b/-/b-2.0.0.tgz", "https://registry.npmjs.org/c/-/c-2.0.0.tgz"]) {
    const f = fixture();
    const lock = JSON.parse(readFileSync(f.lockPath, "utf8"));
    lock.packages["node_modules/b"].resolved = resolved;
    writeFileSync(f.lockPath, JSON.stringify(lock));
    let fetched = 0;
    await assert.rejects(inst.install({ ...f.opts, tarballs: undefined, fetchImpl: async () => { fetched++; throw new Error("no network"); } }), /lock: b /);
    assert.equal(fetched, 0, resolved);
  }
});

test("installer: the fetch seam is called with the registry URL and no redirects", async () => {
  const f = fixture();
  const seen = [];
  const bytes = { [`${REG}@scope/a/-/a-1.0.0.tgz`]: f.a, [`${REG}b/-/b-2.0.0.tgz`]: f.b };
  const fetchImpl = async (url, init) => { seen.push([url, init.redirect]); return { ok: true, status: 200, arrayBuffer: async () => bytes[url] }; };
  await inst.install({ ...f.opts, tarballs: undefined, fetchImpl });
  assert.deepEqual(seen, [[`${REG}@scope/a/-/a-1.0.0.tgz`, "error"], [`${REG}b/-/b-2.0.0.tgz`, "error"]]);
});

test("readTarball: a real-npm-shaped tarball (package/ prefix, dir entries, a pax path header) is read with the prefix stripped", () => {
  const long = "dist/" + "x".repeat(120) + ".js";
  const recLen = (s) => { let n = s.length + 3; while (String(n).length + 1 + s.length + 1 !== n) n = String(n).length + 1 + s.length + 1; return n; };
  const rec = "path=package/" + long;
  const paxBody = Buffer.from(`${recLen(rec)} ${rec}\n`);
  const gz = gzipSync(Buffer.concat([
    tarEntry("package/", Buffer.alloc(0), "5"),
    tarEntry("package/dist/", Buffer.alloc(0), "5"),
    tarEntry("package/package.json", Buffer.from("{}")),
    tarEntry("package/dist/index.js", Buffer.from("x();\n")),
    tarEntry("PaxHeader/long", paxBody, "x"),
    tarEntry("package/dist/truncated-name", Buffer.from("long();\n")),
    Buffer.alloc(1024),
  ]));
  const entries = inst.readTarball(gz);
  assert.deepEqual(entries.map((e) => [e.rel, e.type]), [["dist", "dir"], ["package.json", "file"], ["dist/index.js", "file"], [long, "file"]]);
  assert.equal(entries[3].data.toString(), "long();\n");
  // a symlink, a path escaping package/, or a name outside it is refused
  assert.throws(() => inst.readTarball(gzipSync(Buffer.concat([tarEntry("package/x", Buffer.alloc(0), "2"), Buffer.alloc(1024)]))), /unsupported entry type/);
  assert.throws(() => inst.readTarball(gzipSync(Buffer.concat([tarEntry("package/../../etc/x", Buffer.from("1")), Buffer.alloc(1024)]))), /unsafe path/);
  assert.throws(() => inst.readTarball(gzipSync(Buffer.concat([tarEntry("other/x", Buffer.from("1")), Buffer.alloc(1024)]))), /unsafe path/);
});

test("installer: the staging dir is made fresh (0700) under a base the installing user owns; an unsafe base is refused", () => {
  const f = fixture();
  const s1 = inst.makeStaging(f.opts.stagingBase, f.uid);
  assert.equal(statSync(s1).mode & 0o7777, 0o700);
  assert.notEqual(s1, inst.makeStaging(f.opts.stagingBase, f.uid), "a new dir every run");
  chmodSync(f.opts.stagingBase, 0o777);
  assert.throws(() => inst.makeStaging(f.opts.stagingBase, f.uid), /unsafe mode/);
  chmodSync(f.opts.stagingBase, 0o755);
  assert.throws(() => inst.makeStaging(f.opts.stagingBase, f.uid + 1), /not owned/);
  const link = join(f.dir, "base-link");
  symlinkSync(f.opts.stagingBase, link);
  assert.throws(() => inst.makeStaging(link, f.uid), /not a real directory/);
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "ops", "brave-pin", "pin-install.mjs"), "utf8");
  assert.match(src, /flag: "wx"/);
  assert.match(src, /openSync\(p, "wx"/);
});

test("installer: a symlink planted at the install's parent folder is refused, never followed", async () => {
  const f = fixture();
  const elsewhere = join(f.dir, "elsewhere"); mkdirSync(elsewhere);
  mkdirSync(join(f.dir, "lib"));
  symlinkSync(elsewhere, join(f.dir, "lib", "crow-mcp"));
  await assert.rejects(inst.install(f.opts), /not a real directory/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("installer: a lock entry with an install script is refused", () => {
  const f = fixture({ "node_modules/c": { version: "1.0.0", resolved: `${REG}c/-/c-1.0.0.tgz`, integrity: "sha512-" + "A".repeat(86) + "==", hasInstallScript: true } });
  assert.throws(() => inst.readLock(f.lockPath), /declares an install script/);
});

test("installer: a re-install keeps the previous tree as .prev", async () => {
  const f = fixture();
  await inst.install(f.opts);
  await inst.install(f.opts);
  assert.ok(existsSync(join(f.target + ".prev", "MANIFEST.sha256")));
  assert.deepEqual(verifyOf(f), []);
});

test("installer --verify: the manifest against the constant, a changed/added/removed file, a wrong mode, a writable ancestor; never writes", async () => {
  const f = fixture();
  await inst.install(f.opts);
  const v = (over) => verifyOf(f, over);
  assert.deepEqual(v(), []);
  // the on-disk manifest is compared with the reviewed constant
  assert.ok(v({ manifestSha256: "d".repeat(64) }).includes("MANIFEST.sha256: sha256 is not the reviewed constant"));
  assert.ok(inst.verify({ target: f.target, uid: f.uid, gid: f.gid, chainRoot: f.dir }).includes("MANIFEST.sha256: sha256 is not the reviewed constant"),
    "the default is BRAVE_PIN_MANIFEST_SHA256");
  const file = join(f.target, "node_modules/b/index.js");
  writeFileSync(file, "planted();\n");
  assert.ok(v().some((p) => /node_modules\/b\/index\.js: sha256 differs/.test(p)));
  writeFileSync(file, "module.exports = 1;\n");
  assert.deepEqual(v(), []);
  writeFileSync(join(f.target, "node_modules/b/extra.js"), "x");
  chmodSync(join(f.target, "node_modules/b/extra.js"), 0o644);
  assert.ok(v().some((p) => /extra\.js: not in the manifest/.test(p)));
  rmScratch(join(f.target, "node_modules/b/extra.js"));
  chmodSync(file, 0o664);
  assert.ok(v().some((p) => /index\.js: mode 664 is not 644/.test(p)));
  chmodSync(file, 0o644);
  chmodSync(join(f.dir, "lib"), 0o777);
  assert.ok(v().some((p) => /ancestor writable by group or others/.test(p)));
  chmodSync(join(f.dir, "lib"), 0o755);
  const before = readFileSync(join(f.target, "MANIFEST.sha256"));
  rmScratch(file);
  assert.ok(v().some((p) => /index\.js: listed in the manifest but missing/.test(p)));
  assert.deepEqual(readFileSync(join(f.target, "MANIFEST.sha256")), before, "verify never writes");
  assert.ok(inst.verify({ target: f.target, uid: f.uid + 1, gid: f.gid, chainRoot: f.dir, manifestSha256: f.opts.manifestSha256 })
    .some((p) => /owner is not the expected owner/.test(p)));
});

test("install.sh: refuses to run unless root; set -euo pipefail; a bad argument is a usage error", () => {
  const sh = join(import.meta.dirname, "..", "scripts", "ops", "brave-pin", "install.sh");
  const src = readFileSync(sh, "utf8");
  assert.match(src, /^set -euo pipefail$/m);
  const env = { PATH: process.env.PATH, NODE_BIN: process.execPath };
  if (process.getuid() !== 0) {
    for (const args of [["--verify"], []]) {
      const r = spawnSync("bash", [sh, ...args], { encoding: "utf8", env });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /run as root/);
    }
  }
  for (const args of [["/some/staging"], ["--verify", "x"], ["--tarballs"]]) {
    const u = spawnSync("bash", [sh, ...args], { encoding: "utf8", env });
    assert.equal(u.status, 2);
    assert.match(u.stderr, /usage:/);
  }
});

test("bundle contract: only the brave-search bundle, with the pinned entry as its single argument, may point outside its folder", async () => {
  const { validateManifest } = await import("../scripts/lib/bundle-contract.mjs");
  const { BRAVE_PIN_ENTRY } = await import("../scripts/pi-bots/brave-pin.mjs");
  const fs = await import("node:fs"); const path = await import("node:path"); const os = await import("node:os");
  const real = JSON.parse(fs.readFileSync(new URL("../bundles/brave-search/manifest.json", import.meta.url), "utf8"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bp-contract-"));
  const check = (id, args) => {
    const dir = path.join(root, id); fs.mkdirSync(dir, { recursive: true });
    const m = { ...real, id, server: { ...real.server, args } };
    const r = validateManifest(m, dir);
    return (r.errors || []).filter((e) => String(e).includes("server entry")).length;
  };
  assert.equal(check("brave-search", [BRAVE_PIN_ENTRY]), 0, "the reviewed exception");
  // The exception only matters where the entry file does NOT exist (CI, any host without the install):
  // the contract already accepts an absolute server entry that exists on disk, for any bundle.
  if (!fs.existsSync(BRAVE_PIN_ENTRY)) {
    assert.equal(check("other-addon", [BRAVE_PIN_ENTRY]), 1, "another bundle may not use it");
    assert.equal(check("brave-search", [BRAVE_PIN_ENTRY, "extra"]), 1, "only as the single argument");
  }
  fs.rmSync(root, { recursive: true, force: true });
});
