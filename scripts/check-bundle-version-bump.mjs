#!/usr/bin/env node
/**
 * Bundle version bump check (CI static-checks).
 *
 * An installed copy of a bundle (`~/.crow/bundles/<id>/`) is refreshed from the
 * repo only when the repo manifest's `version` differs from the installed one,
 * so a change to a bundle's shipped files without a bump never reaches an
 * existing install.
 *
 *   node scripts/check-bundle-version-bump.mjs --base <commit>
 *
 * Diffs <commit>..HEAD, and for every bundle with a non-exempt changed path
 * reports it when the manifest version did not change. Exits 1 when any bundle
 * needs a bump and lacks one, 2 when there is no usable base commit. Exemptions
 * are read from the manifest at HEAD: the compose file it names, the root
 * Markdown its refreshFiles copies, and the skills/ and tests/ folders.
 *
 * The diff is `<base>..HEAD` of the checked-out commit, as the skill history
 * check compares against the base; on a PR whose checkout is a merge commit the
 * base is the PR's base commit, so base-side changes are not counted as the PR's.
 */
import { execFileSync } from "node:child_process";
import { isAbsolute, relative as relativePath } from "node:path";
import { pathToFileURL } from "node:url";

/** The repo-relative path of a bundle's manifest, relative to the bundle dir. */
const MANIFEST_PATH = "manifest.json";

/** A compose file name a bundle root may carry. */
const ROOT_COMPOSE = /^(docker-)?compose\.ya?ml$/;
/** The skills/ folder at the bundle root. */
const ROOT_SKILLS = /^skills\//;
/** Markdown directly in the bundle root (no folder). */
const ROOT_MARKDOWN = /^[^/]+\.md$/;
/** Test folders at the bundle root. */
const ROOT_TESTS = /^tests?\//;

/**
 * Paths inside a bundle that need no bump, matched against the bundle-relative
 * path. Each one is anchored at the bundle root: a bundle ships runtime files
 * with these shapes further down (a curriculum .md, a vendored skills folder, a
 * per-panel compose file), and a change to one of those still needs a bump.
 *
 * The compose and Markdown entries are narrowed by the manifest at HEAD in
 * `isExempt`: only the compose file the boot catch-up refreshes and only root
 * Markdown the manifest does not list in refreshFiles are exempt.
 */
export const EXEMPT_PATTERNS = [
  // The compose file at the bundle root is caught up on every boot, at any version.
  ROOT_COMPOSE,
  // The skills/ folder at the bundle root is synced on every boot.
  ROOT_SKILLS,
  // Markdown at the bundle root is only refreshed through manifest refreshFiles.
  ROOT_MARKDOWN,
  // Test folders at the bundle root never ship.
  ROOT_TESTS,
];

/**
 * The bundle-relative path of the compose file the boot catch-up refreshes: the
 * manifest's plain-relative `docker.composefile`, else docker-compose.yml, else
 * null when the declared value is not a plain relative path inside the bundle
 * (the same rule the gateway's manifestComposeFile applies).
 */
function composeFileOf(manifest) {
  const declared = manifest?.docker?.composefile;
  if (declared === undefined || declared === null || declared === "") return "docker-compose.yml";
  if (typeof declared !== "string" || isAbsolute(declared) || declared.includes("\\") || declared.includes("$")) return null;
  const rel = relativePath(".", declared);
  if (!rel || rel.startsWith("..")) return null;
  return rel;
}

/**
 * The bundle-relative path a refreshFiles entry refreshes, or null when the
 * gateway's refresh skips it: entries are read as a path relative to ".", and
 * only the first 50 are considered.
 */
function refreshedRelPath(entry) {
  if (typeof entry !== "string" || !entry || isAbsolute(entry) || entry.includes("\\") || entry.includes("$")) return null;
  const rel = relativePath(".", entry);
  if (!rel || rel === MANIFEST_PATH || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

/** True when a manifest's refreshFiles names a bundle-relative path, or a folder above it. */
function refreshFilesCover(manifest, relPath) {
  const list = manifest?.refreshFiles;
  if (!Array.isArray(list)) return false;
  return list.slice(0, 50).some((entry) => {
    const rel = refreshedRelPath(entry);
    return rel !== null && (rel === relPath || relPath.startsWith(`${rel}/`));
  });
}

/**
 * True when a bundle-relative path is exempt from the bump. Without a manifest
 * the whole exempt set applies; with the manifest at HEAD the compose file must
 * be the one it names and root Markdown must not be listed in refreshFiles.
 */
export function isExempt(relPath, headManifest) {
  const p = String(relPath);
  const hasManifest = headManifest !== null && headManifest !== undefined;
  const composeRel = hasManifest ? composeFileOf(headManifest) : null;
  if (!EXEMPT_PATTERNS.some((re) => re.test(p))) {
    // A manifest may declare its compose file under a name of its own.
    return composeRel !== null && p === composeRel;
  }
  if (ROOT_COMPOSE.test(p)) {
    if (!hasManifest) return true;
    return composeRel !== null && p === composeRel;
  }
  if (ROOT_MARKDOWN.test(p)) return !refreshFilesCover(headManifest, p);
  return true; // skills/ and tests/ at the bundle root
}

/**
 * The bundle a repo-relative path belongs to, or null. A file directly in
 * `bundles/` (bundles/skill-history.json) is not a bundle.
 */
export function bundleIdOf(path) {
  const m = /^bundles\/([^/]+)\/.+$/.exec(String(path));
  return m ? m[1] : null;
}

/**
 * Every bundle that changed a shipped file and did not bump its manifest
 * version: a sorted [{ id, files }], `files` being the changed bundle-relative
 * paths, sorted.
 *
 * @param {object} input
 * @param {string[]} input.changedPaths  repo-relative paths, both sides of a
 *   rename included
 * @param {(id: string) => object|null} input.baseManifest  parsed manifest at
 *   the base commit, or null when there is none
 * @param {(id: string) => object|null} input.headManifest  parsed manifest at
 *   HEAD, or null when there is none
 */
export function bundlesMissingBump({ changedPaths = [], baseManifest = () => null, headManifest = () => null } = {}) {
  const changedByBundle = new Map();
  const headCache = new Map();
  const headOf = (id) => {
    if (!headCache.has(id)) headCache.set(id, headManifest(id) ?? null);
    return headCache.get(id);
  };
  for (const p of changedPaths) {
    const id = bundleIdOf(p);
    if (!id) continue;
    const rel = p.slice(`bundles/${id}/`.length);
    if (isExempt(rel, headOf(id))) continue;
    if (!changedByBundle.has(id)) changedByBundle.set(id, new Set());
    changedByBundle.get(id).add(rel);
  }

  const out = [];
  for (const id of [...changedByBundle.keys()].sort()) {
    const base = baseManifest(id) ?? null;
    const head = headOf(id);
    if (!head) continue; // bundle removed
    if (!base) continue; // new bundle: no install carries the old copy
    // A bump is a changed version string (a missing version compares as
    // undefined). A manifest.json edit whose only difference is the version is
    // that bump, so it needs no separate accounting: manifest.json counts as a
    // shipped file like any other, and only a non-version edit reaches here
    // with the version unchanged.
    if (base.version !== head.version) continue;
    out.push({ id, files: [...changedByBundle.get(id)].sort() });
  }
  return out;
}

/**
 * Bundle ids that changed at least one non-exempt path (the ones examined).
 * `headManifest` is optional: without it the whole exempt set applies.
 */
export function changedBundleIds(changedPaths = [], headManifest = null) {
  const cache = new Map();
  const headOf = (id) => {
    if (typeof headManifest !== "function") return null;
    if (!cache.has(id)) cache.set(id, headManifest(id) ?? null);
    return cache.get(id);
  };
  const ids = new Set();
  for (const p of changedPaths) {
    const id = bundleIdOf(p);
    if (!id) continue;
    if (isExempt(p.slice(`bundles/${id}/`.length), headOf(id))) continue;
    ids.add(id);
  }
  return [...ids].sort();
}

const MISSING = Symbol("missing");
const INVALID = Symbol("invalid");

function git(args) {
  return execFileSync("git", args, {
    cwd: process.cwd(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Parsed `--name-status -M` output: every path of every change, both sides of a rename/copy. */
function parseNameStatus(text) {
  const paths = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    // A, M, D, T carry one path; R<score> and C<score> carry the old and the
    // new one, and both sides count.
    for (const p of line.split("\t").slice(1)) if (p) paths.push(p);
  }
  return paths;
}

/** The manifest of `id` at `rev`: parsed object, MISSING, or INVALID. */
function readManifestAt(rev, id) {
  let text;
  try {
    text = git(["show", `${rev}:bundles/${id}/${MANIFEST_PATH}`]);
  } catch {
    return MISSING;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return INVALID;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return INVALID;
  return parsed;
}

function listFiles(files) {
  const shown = files.slice(0, 5).join(", ");
  return files.length > 5 ? `${shown}, …` : shown;
}

function main() {
  const args = process.argv.slice(2);
  const bi = args.indexOf("--base");
  const base = bi >= 0 ? args[bi + 1] : undefined;
  if (!base || base.startsWith("--")) {
    console.error("usage: node scripts/check-bundle-version-bump.mjs --base <commit>");
    console.error("the base commit is required: the check compares it against HEAD");
    process.exit(2);
  }

  let inside = "";
  try {
    inside = git(["rev-parse", "--is-inside-work-tree"]).trim();
  } catch {
    inside = "";
  }
  if (inside !== "true") {
    console.error("not inside a git work tree: the check compares two commits of the repo git runs in");
    process.exit(2);
  }

  try {
    git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  } catch {
    console.error(`--base ${base}: no such commit in this repository`);
    process.exit(2);
  }

  let changedPaths;
  try {
    changedPaths = parseNameStatus(git(["diff", "--name-status", "-M", base, "HEAD"]));
  } catch (e) {
    console.error(`git diff --name-status -M ${base} HEAD failed: ${String(e.message).trim()}`);
    process.exit(2);
  }

  const invalid = new Set();
  const baseCache = new Map();
  const headCache = new Map();
  const baseManifest = (id) => {
    if (!baseCache.has(id)) {
      const r = readManifestAt(base, id);
      baseCache.set(id, r === MISSING || r === INVALID ? null : r);
    }
    return baseCache.get(id);
  };
  const headManifest = (id) => {
    if (!headCache.has(id)) {
      const r = readManifestAt("HEAD", id);
      if (r === INVALID) invalid.add(id);
      headCache.set(id, r === MISSING || r === INVALID ? null : r);
    }
    return headCache.get(id);
  };

  const offenders = bundlesMissingBump({ changedPaths, baseManifest, headManifest });
  const examined = changedBundleIds(changedPaths, headManifest);

  for (const id of [...invalid].sort()) {
    console.error(`bundles/${id}: ${MANIFEST_PATH} at HEAD is not valid JSON`);
  }
  for (const { id, files } of offenders) {
    console.error(`bundles/${id}: changed without a manifest.json version bump (${listFiles(files)})`);
  }
  if (offenders.length) {
    console.error(`bump "version" in ${offenders.map((o) => `bundles/${o.id}/${MANIFEST_PATH}`).join(", ")} — an installed copy is refreshed only when the version changes`);
    process.exit(1);
  }
  if (invalid.size) process.exit(1);

  console.log(`bundle version bump check: OK (${examined.length} changed bundle(s))`);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();