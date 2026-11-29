#!/usr/bin/env node
/**
 * The pinned brave-search install (helper of install.sh; see docs/developers/brave-search-pin.md).
 *
 *   node pin-install.mjs install [--tarballs <dir>]
 *   node pin-install.mjs verify
 *
 * install: for each package of the CHECKED-IN lock beside this file (package-lock.json), take the
 * tarball from its `resolved` URL (https://registry.npmjs.org/ only, no redirect) or, with
 * --tarballs, from <dir>/<basename of resolved> (an offline copy: still checked against the lock),
 * verify its sha512 against `integrity` (refusing on any mismatch), extract it with this file's own
 * tar reader (regular files and directories only; no install script ever runs, npm is never
 * called), lay it out at the lock's `packages` path, and write MANIFEST.sha256 (every file's
 * sha256). The manifest it builds must be byte-for-byte the CHECKED-IN expected one beside this
 * file (MANIFEST.sha256), whose sha256 must equal the reviewed constant BRAVE_PIN_MANIFEST_SHA256
 * (scripts/pi-bots/brave-pin.mjs); anything else is refused before the tree is moved into place.
 * The tree is built beside the target, owned root:root, dirs 0755, files 0644, then renamed into
 * place; an existing install is kept as `<target>.prev`.
 *
 * Writes as root never follow a link: the tarball copies go into a fresh 0700 staging dir this
 * script makes itself (mkdtemp under a root-owned base, /root by default) with exclusive create,
 * every file of the tree is created exclusively inside a build dir made fresh, and the install's
 * parent folder is lstat'ed (a real directory) before its mode and owner are set.
 *
 * verify: the on-disk manifest's sha256 must equal BRAVE_PIN_MANIFEST_SHA256; then re-hashes every
 * file against it, refuses an unlisted or missing file, a symlink or other node type, a wrong
 * owner or mode, and a g/o-writable or non-root ancestor. Never writes. Exit 0 = clean, 1 = a
 * problem (named on stderr).
 *
 * The functions take an options object so tests can point them at a scratch tree, a test uid and
 * a fetch stub; the CLI uses the fixed target and uid 0.
 */
import { createHash } from "node:crypto";
import {
  chmodSync, chownSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
// Leaf module (node built-ins only): the reviewed constant and the target path.
import { BRAVE_PIN_DIR, BRAVE_PIN_MANIFEST_SHA256 } from "../../pi-bots/brave-pin.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const LOCK_PATH = join(HERE, "package-lock.json");
export const TARGET = BRAVE_PIN_DIR;
export const MANIFEST_NAME = "MANIFEST.sha256";
export const EXPECTED_MANIFEST_PATH = join(HERE, "MANIFEST.sha256");
export const STAGING_BASE = "/root";
export const REGISTRY = "https://registry.npmjs.org/";
const MAX_TARBALL = 50 * 1024 * 1024;
const MAX_UNPACKED = 200 * 1024 * 1024;

class PinError extends Error {}
const fail = (m) => { throw new PinError(m); };

/** The lock's packages as [{path, name, version, resolved, integrity}], validated strictly. */
export function readLock(lockPath = LOCK_PATH) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  if (!lock || lock.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== "object") fail("lock: not a v3 lockfile");
  const out = [];
  for (const [path, p] of Object.entries(lock.packages)) {
    if (path === "") continue;
    const m = /^node_modules\/((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)$/.exec(path);
    if (!m) fail(`lock: unexpected package path ${path}`);
    const name = m[1];
    if (!p || typeof p.version !== "string" || !/^\d+\.\d+\.\d+$/.test(p.version)) fail(`lock: ${name} has no exact version`);
    if (typeof p.resolved !== "string" || !p.resolved.startsWith(REGISTRY)) fail(`lock: ${name} is not resolved from ${REGISTRY}`);
    const want = `${REGISTRY}${name}/-/${name.split("/").pop()}-${p.version}.tgz`;
    if (p.resolved !== want) fail(`lock: ${name} resolved URL is not the registry tarball for ${p.version}`);
    if (typeof p.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(p.integrity)) fail(`lock: ${name} has no sha512 integrity`);
    if (p.hasInstallScript) fail(`lock: ${name} declares an install script`);
    out.push({ path, name, version: p.version, resolved: p.resolved, integrity: p.integrity });
  }
  if (!out.length) fail("lock: no packages");
  return out;
}

/** True when `buf` matches an npm `sha512-<base64>` integrity string. */
export function integrityMatches(buf, integrity) {
  return integrity === "sha512-" + createHash("sha512").update(buf).digest("base64");
}

/** The tarball bytes for one lock entry: a local copy (--tarballs) or an https fetch with no redirect. */
async function getTarball(pkg, { tarballs, fetchImpl }) {
  if (!pkg.resolved.startsWith(REGISTRY)) fail(`${pkg.name}: resolved is not ${REGISTRY}`);
  if (tarballs) return readFileSync(join(tarballs, basename(new URL(pkg.resolved).pathname)));
  const res = await (fetchImpl || fetch)(pkg.resolved, { redirect: "error" });
  if (!res.ok) fail(`${pkg.name}: download failed (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_TARBALL) fail(`${pkg.name}: tarball too large`);
  return buf;
}

/**
 * Entries of a gzipped npm tarball: [{rel, type: "file"|"dir", data}], `rel` with the leading
 * `package/` removed. Only regular files and directories; pax/GNU long-name headers are honoured;
 * any link, device, absolute or `..` path is refused.
 */
export function readTarball(gz) {
  const tar = gunzipSync(gz, { maxOutputLength: MAX_UNPACKED });
  const out = [];
  let off = 0;
  let longName = null;
  let paxPath = null;
  const str = (b) => { const z = b.indexOf(0); return (z < 0 ? b : b.subarray(0, z)).toString("utf8"); };
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(str(h.subarray(124, 136)).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) fail("tarball: bad size");
    const type = String.fromCharCode(h[156] || 48);
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = str(body); continue; }
    if (type === "x") {
      for (const rec of body.toString("utf8").split("\n")) {
        const m = /^\d+ path=(.*)$/.exec(rec);
        if (m) paxPath = m[1];
      }
      continue;
    }
    if (type === "g") continue;
    const prefix = str(h.subarray(345, 500));
    let name = paxPath || longName || (prefix ? prefix + "/" : "") + str(h.subarray(0, 100));
    longName = null; paxPath = null;
    const parts = name.split("/").filter((s) => s !== "" && s !== ".");
    if (name.startsWith("/") || parts.includes("..") || parts[0] !== "package") fail(`tarball: unsafe path ${name}`);
    const rel = parts.slice(1).join("/");
    if (type === "5") { if (rel) out.push({ rel, type: "dir" }); continue; }
    if (type !== "0" && type !== "\0") fail(`tarball: unsupported entry type for ${name}`);
    if (!rel) fail("tarball: file with no name");
    out.push({ rel, type: "file", data: Buffer.from(body) });
  }
  return out;
}

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** Every regular file under `root`, relative, sorted; any other node type throws. */
function listFiles(root) {
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) files.push(relative(root, p).split(sep).join("/"));
      else fail(`${relative(root, p)}: not a regular file or directory`);
    }
  };
  walk(root);
  return files.sort();
}

export function manifestText(root) {
  return listFiles(root).filter((f) => f !== MANIFEST_NAME).map((f) => `${sha256(readFileSync(join(root, f)))}  ${f}`).join("\n") + "\n";
}

function setTree(root, { uid, gid }) {
  const walk = (p) => {
    const st = lstatSync(p);
    if (st.isDirectory()) { chmodSync(p, 0o755); for (const n of readdirSync(p)) walk(join(p, n)); }
    else chmodSync(p, 0o644);
    chownSync(p, uid, gid);
  };
  walk(root);
}

function writeDurable(p, data) {
  const fd = openSync(p, "wx", 0o644);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

/** A real directory (lstat): owned by `uid`, not group- or world-writable. */
function ownDir(p, uid, exactMode) {
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) fail(`${p}: not a real directory`);
  if (st.uid !== uid) fail(`${p}: not owned by the installing user`);
  if (exactMode !== undefined ? (st.mode & 0o7777) !== exactMode : (st.mode & 0o022)) fail(`${p}: unsafe mode`);
}

/** A fresh 0700 staging dir this script makes itself under a root-owned base. */
export function makeStaging(base = STAGING_BASE, uid = 0) {
  ownDir(base, uid);
  const dir = mkdtempSync(join(base, "crow-brave-pin-"));
  ownDir(dir, uid, 0o700);
  return dir;
}

/** The checked-in expected manifest, refused unless its sha256 is the reviewed constant. */
export function expectedManifest(path = EXPECTED_MANIFEST_PATH, want = BRAVE_PIN_MANIFEST_SHA256) {
  const buf = readFileSync(path);
  if (typeof want !== "string" || sha256(buf) !== want) fail("expected manifest: its sha256 is not the reviewed constant");
  return buf;
}

/**
 * @param {{target?: string, lockPath?: string, tarballs?: string, fetchImpl?: Function, uid?: number, gid?: number,
 *          stagingBase?: string, expectedManifestPath?: string, manifestSha256?: string}} [o]
 * @returns {Promise<{target: string, manifestSha256: string, files: number}>}
 */
export async function install(o = {}) {
  const target = o.target || TARGET;
  const uid = o.uid ?? 0, gid = o.gid ?? 0;
  const pkgs = readLock(o.lockPath || LOCK_PATH);
  const expected = expectedManifest(o.expectedManifestPath || EXPECTED_MANIFEST_PATH,
    o.manifestSha256 === undefined ? BRAVE_PIN_MANIFEST_SHA256 : o.manifestSha256);
  const staging = makeStaging(o.stagingBase || STAGING_BASE, uid);
  try {
    return await installFrom(pkgs, expected, staging, target, uid, gid, o);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function installFrom(pkgs, expected, staging, target, uid, gid, o) {
  // Every tarball is fetched and verified before anything is laid out.
  const verified = [];
  for (const pkg of pkgs) {
    const buf = await getTarball(pkg, o);
    if (!integrityMatches(buf, pkg.integrity)) fail(`${pkg.name}@${pkg.version}: integrity mismatch; refused`);
    writeFileSync(join(staging, `${pkg.name.replace("/", "__")}-${pkg.version}.tgz`), buf, { mode: 0o600, flag: "wx" });
    verified.push({ pkg, entries: readTarball(buf) });
  }
  // The install's own parent (crow-mcp) is ours: root-owned 0755 like the tree. Its ancestors are
  // the system's (/usr/local/lib), checked by verify, never changed here. lstat first, so a link
  // planted at that name is refused rather than followed by chmod/chown.
  mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
  const parent = lstatSync(dirname(target));
  if (parent.isSymbolicLink() || !parent.isDirectory()) fail(`${dirname(target)}: not a real directory`);
  chmodSync(dirname(target), 0o755);
  chownSync(dirname(target), uid, gid);
  const build = `${target}.new-${process.pid}`;
  rmSync(build, { recursive: true, force: true });
  mkdirSync(build, { mode: 0o755 });
  try {
    for (const { pkg, entries } of verified) {
      const base = join(build, ...pkg.path.split("/"));
      mkdirSync(base, { recursive: true });
      for (const e of entries) {
        const p = join(base, ...e.rel.split("/"));
        if (!p.startsWith(base + sep)) fail(`${pkg.name}: entry escapes its folder`);
        if (e.type === "dir") { mkdirSync(p, { recursive: true }); continue; }
        mkdirSync(dirname(p), { recursive: true });
        writeDurable(p, e.data);
      }
    }
    const text = manifestText(build);
    if (!Buffer.from(text).equals(expected)) fail("the built tree does not match the checked-in manifest; refused");
    writeDurable(join(build, MANIFEST_NAME), text);
    setTree(build, { uid, gid });
    const prev = `${target}.prev`;
    if (existsSync(target)) {
      rmSync(prev, { recursive: true, force: true });
      renameSync(target, prev);
    }
    renameSync(build, target);
    return { target, manifestSha256: sha256(Buffer.from(text)), files: text.split("\n").length - 1 };
  } catch (e) {
    rmSync(build, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Read-only check of an installed tree. Returns [] when clean, else a list of problems.
 * @param {{target?: string, uid?: number, gid?: number, chainRoot?: string, manifestSha256?: string}} [o]
 *   chainRoot: the last ancestor checked (default "/"; a test stops at its scratch root).
 */
export function verify(o = {}) {
  const target = o.target || TARGET;
  const want = o.manifestSha256 === undefined ? BRAVE_PIN_MANIFEST_SHA256 : o.manifestSha256;
  const chainRoot = o.chainRoot || "/";
  const uid = o.uid ?? 0, gid = o.gid ?? 0;
  const problems = [];
  const owned = (p, st, mode) => {
    if (st.uid !== uid || st.gid !== gid) problems.push(`${p}: owner is not the expected owner`);
    if ((st.mode & 0o7777) !== mode) problems.push(`${p}: mode ${(st.mode & 0o7777).toString(8)} is not ${mode.toString(8)}`);
  };
  try {
    for (let cur = dirname(target); ; cur = dirname(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) problems.push(`${cur}: not a directory`);
      if (st.uid !== 0 && st.uid !== uid) problems.push(`${cur}: ancestor not owned by root`);
      if (st.mode & 0o022) problems.push(`${cur}: ancestor writable by group or others`);
      if (cur === chainRoot || cur === dirname(cur)) break;
    }
    const top = lstatSync(target);
    if (top.isSymbolicLink() || !top.isDirectory()) return [...problems, `${target}: not a directory`];
    const listed = new Map();
    const manifestPath = join(target, MANIFEST_NAME);
    const mst = lstatSync(manifestPath);
    if (!mst.isFile()) return [...problems, `${MANIFEST_NAME}: not a regular file`];
    owned(MANIFEST_NAME, mst, 0o644);
    if (sha256(readFileSync(manifestPath)) !== want) problems.push(`${MANIFEST_NAME}: sha256 is not the reviewed constant`);
    for (const line of readFileSync(manifestPath, "utf8").split("\n").filter(Boolean)) {
      const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
      if (!m) { problems.push("manifest: malformed line"); continue; }
      listed.set(m[2], m[1]);
    }
    const seen = new Set();
    const walk = (d) => {
      const st = lstatSync(d);
      owned(relative(target, d) || ".", st, 0o755);
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        const rel = relative(target, p).split(sep).join("/");
        const s = lstatSync(p);
        if (s.isDirectory()) { walk(p); continue; }
        if (!s.isFile()) { problems.push(`${rel}: not a regular file`); continue; }
        if (rel === MANIFEST_NAME) continue;
        owned(rel, s, 0o644);
        seen.add(rel);
        if (!listed.has(rel)) problems.push(`${rel}: not in the manifest`);
        else if (sha256(readFileSync(p)) !== listed.get(rel)) problems.push(`${rel}: sha256 differs from the manifest`);
      }
    };
    walk(target);
    for (const rel of listed.keys()) if (!seen.has(rel)) problems.push(`${rel}: listed in the manifest but missing`);
    if (!problems.length) process.stdout.write(`manifest sha256: ${sha256(readFileSync(manifestPath))}\n`);
  } catch (e) {
    problems.push(`could not be read (${e && e.code ? e.code : "error"})`);
  }
  return problems;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "verify" && rest.length === 0) {
    const problems = verify();
    for (const p of problems) process.stderr.write(`brave-pin verify: ${p}\n`);
    process.stdout.write(problems.length ? "brave-pin verify: FAILED\n" : "brave-pin verify: OK\n");
    return problems.length ? 1 : 0;
  }
  if (cmd === "install") {
    let tarballs;
    if (rest.length === 2 && rest[0] === "--tarballs") tarballs = rest[1];
    else if (rest.length !== 0) throw new PinError("usage: install [--tarballs <dir>]");
    const r = await install({ tarballs });
    process.stdout.write(`installed ${r.files} files at ${r.target}\n`);
    process.stdout.write(`manifest sha256: ${r.manifestSha256}\n`);
    return 0;
  }
  throw new PinError("usage: pin-install.mjs install [--tarballs <dir>] | verify");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => {
    process.stderr.write(`brave-pin: ${e instanceof PinError ? e.message : (e && e.code) || "error"}\n`);
    process.exit(2);
  });
}
