/**
 * An older checkout of this repo, for mixed-version tests.
 *
 * oldTree(sha) adds a detached git worktree for `sha` in a scratch dir under
 * os.tmpdir(), links node_modules to this checkout's when package-lock.json is
 * unchanged between `sha` and HEAD (else runs `npm ci --ignore-scripts` and
 * gives better-sqlite3 its native binary, see nativeSqlite), and
 * returns { dir, importModule(rel), cleanup() }. It never skips: a missing
 * object is fetched (`git fetch --depth=1 origin <sha>`), and any failure
 * throws. Memoised per sha within a process. Callers MUST call cleanup() in
 * after(); it removes the worktree and the scratch dir. As a backstop, a
 * process 'exit' handler (and SIGINT/SIGTERM handlers that re-raise the
 * signal) synchronously cleans every tree still held, so a file that forgets
 * after(), throws, or is killed does not leave a ~700 MB worktree on disk and
 * registered in `git worktree list`.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, realpathSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const git = (args, opts = {}) => execFileSync("git", args, { cwd: REPO, stdio: "pipe", encoding: "utf8", ...opts });

const memo = new Map();
const cleanups = new Set();
let hooked = false;

function cleanAll() {
  for (const c of [...cleanups]) { try { c(); } catch {} }
}

function hookProcess() {
  if (hooked) return;
  hooked = true;
  process.on("exit", cleanAll);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    const h = () => {
      cleanAll();
      process.removeListener(sig, h);
      process.kill(process.pid, sig);
    };
    process.once(sig, h);
  }
}

function hasObject(sha) {
  try { git(["cat-file", "-e", `${sha}^{commit}`]); return true; } catch { return false; }
}

async function build(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`oldTree: a full 40-hex sha is required, got ${sha}`);
  if (!hasObject(sha)) git(["fetch", "--depth=1", "origin", sha], { timeout: 120_000 });
  const scratch = mkdtempSync(join(tmpdir(), "crow-old-tree-"));
  const dir = join(scratch, "tree");
  git(["worktree", "add", "--detach", dir, sha], { timeout: 120_000 });
  let removed = false;
  hookProcess();
  const cleanup = () => {
    if (removed) return;
    removed = true;
    cleanups.delete(cleanup);
    memo.delete(sha);
    try { git(["worktree", "remove", "--force", dir]); } catch {}
    rmSync(scratch, { recursive: true, force: true });
    try { git(["worktree", "prune"]); } catch {}
  };
  cleanups.add(cleanup);
  try {
    let lockSame = false;
    try { git(["diff", "--quiet", sha, "HEAD", "--", "package-lock.json"]); lockSame = true; } catch {}
    const here = join(REPO, "node_modules");
    if (lockSame && existsSync(here)) {
      symlinkSync(realpathSync(here), join(dir, "node_modules"), "dir");
    } else {
      execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, stdio: "pipe", timeout: 600_000 });
      nativeSqlite(dir, here);
    }
  } catch (err) {
    cleanup();
    throw err;
  }
  return {
    dir,
    importModule: (rel) => import(pathToFileURL(join(dir, rel)).href),
    cleanup,
  };
}

/**
 * `npm ci --ignore-scripts` leaves better-sqlite3 (the one dependency with an
 * install script) without its native binary, so the old tree could not open a
 * database. When the old tree pins the same better-sqlite3 version as this
 * checkout, its build directory is linked to this checkout's; otherwise only
 * that package's own install script runs (`npm rebuild better-sqlite3`).
 * @param {string} dir the old tree
 * @param {string} here this checkout's node_modules
 */
function nativeSqlite(dir, here) {
  const versionOf = (root) => {
    try {
      return JSON.parse(readFileSync(join(root, "better-sqlite3", "package.json"), "utf8")).version;
    } catch {
      return null;
    }
  };
  const theirs = versionOf(join(dir, "node_modules"));
  if (theirs === null) return;
  const ours = versionOf(here);
  const ourBuild = join(here, "better-sqlite3", "build");
  const theirBuild = join(dir, "node_modules", "better-sqlite3", "build");
  if (theirs === ours && existsSync(ourBuild) && !existsSync(theirBuild)) {
    symlinkSync(realpathSync(ourBuild), theirBuild, "dir");
    return;
  }
  execFileSync("npm", ["rebuild", "better-sqlite3", "--no-audit", "--no-fund"], { cwd: dir, stdio: "pipe", timeout: 600_000 });
}

export function oldTree(sha) {
  if (!memo.has(sha)) {
    const p = build(sha);
    p.catch(() => memo.delete(sha));
    memo.set(sha, p);
  }
  return memo.get(sha);
}
