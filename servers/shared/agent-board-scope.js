/**
 * The agent board token's project scope: which project slugs an agent token may see and change.
 *
 * It lives at `<CROW_HOME>/secrets/agent-board-projects.json` (`{ "projects": [{ "id", "uuid", "slug" }, ...] }`),
 * NOT in crow.db: crow.db is bot-writable, so a setting there would let a contained bot widen what
 * an agent token reaches. The secrets directory is never bound into a bot sandbox, and the file
 * is read with the same checks the repo uses for owner files there (servers/shared/bot-storage-key.js):
 * a real directory this user owns at mode 0700, and a regular file this user owns with no group or
 * other bits, opened O_NOFOLLOW, judged on the opened descriptor, size-capped.
 *
 * FAIL CLOSED: a missing file means no projects (a normal state, silent); a file or directory that
 * is refused (a symlink, loose mode, wrong owner, too large, not JSON) also means no projects, and
 * is a fault, reported with one warning line per process. Dependency-free except for the secrets
 * dir helper; nothing here opens crow.db.
 */
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, renameSync,
  unlinkSync, writeSync, fsyncSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { ensureSecretsDir } from "./secrets-dir.js";

export const AGENT_BOARD_SCOPE_FILE = "agent-board-projects.json";
export const AGENT_BOARD_SCOPE_MAX_BYTES = 16 * 1024;
export const AGENT_BOARD_SCOPE_MISSING = "missing";
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function agentBoardScopePath(crowHome) {
  return join(String(crowHome), "secrets", AGENT_BOARD_SCOPE_FILE);
}

let warned = false;
/** Test seam: forget that a warning was printed. */
export function resetAgentBoardScopeWarning() { warned = false; }

export function warnAgentBoardScope(reason) {
  if (warned) return;
  warned = true;
  console.warn(`[agent-board] the agent project scope was refused (${reason}); the agent token sees no projects`);
}

const mine = (st) => typeof process.getuid !== "function" || Number(st.uid) === process.getuid();

function readRaw(home) {
  const dir = join(String(home), "secrets");
  let dst;
  try { dst = lstatSync(dir); } catch (err) {
    if (err && err.code === "ENOENT") return { reason: AGENT_BOARD_SCOPE_MISSING };
    return { reason: `its secrets directory cannot be examined (${err?.code || "error"})` };
  }
  if (dst.isSymbolicLink()) return { reason: "its secrets directory is a symbolic link" };
  if (!dst.isDirectory()) return { reason: "its secrets directory is not a directory" };
  if (!mine(dst)) return { reason: "its secrets directory is not owned by this user" };
  if ((Number(dst.mode) & 0o777) !== 0o700) return { reason: "its secrets directory is not owner-only" };
  let fd;
  try {
    try {
      fd = openSync(agentBoardScopePath(home), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    } catch (err) {
      if (err && err.code === "ENOENT") return { reason: AGENT_BOARD_SCOPE_MISSING };
      if (err && err.code === "ELOOP") return { reason: "the scope file is a symbolic link" };
      return { reason: `the scope file cannot be opened (${err?.code || "error"})` };
    }
    const st = fstatSync(fd);
    if (!st.isFile()) return { reason: "the scope file is not a regular file" };
    if (!mine(st)) return { reason: "the scope file is not owned by this user" };
    if ((Number(st.mode) & 0o077) !== 0) return { reason: "the scope file is readable by other users" };
    if (Number(st.size) > AGENT_BOARD_SCOPE_MAX_BYTES) return { reason: "the scope file is too large" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { raw: buf.subarray(0, off).toString("utf8") };
  } catch (err) {
    return { reason: `the scope file cannot be read (${err?.code || "error"})` };
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* closed */ } }
  }
}

/**
 * The projects an agent token may use, as `{id, uuid, slug}` entries, or [] (fail closed). Warns once
 * per process on a fault. An old slug-only file is a fault (nothing in scope; the CLI rewrites it on
 * the next `projects set`).
 */
export function readAgentBoardProjects(crowHome) {
  const got = readRaw(crowHome);
  if (got.reason) {
    if (got.reason !== AGENT_BOARD_SCOPE_MISSING) warnAgentBoardScope(got.reason);
    return [];
  }
  let parsed;
  try { parsed = JSON.parse(got.raw); } catch { warnAgentBoardScope("the scope file is not JSON"); return []; }
  const list = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.projects : null;
  if (!Array.isArray(list)) { warnAgentBoardScope("the scope file has no projects list"); return []; }
  const out = [];
  for (const e of list) {
    const ok = e && typeof e === "object" && Number.isInteger(e.id) && (e.uuid === null || (typeof e.uuid === "string" && e.uuid !== ""))
      && isValidScopeSlug(e.slug);
    if (!ok) { warnAgentBoardScope("the scope file is not in the current format; run `projects set` again"); return []; }
    out.push({ id: e.id, uuid: e.uuid, slug: e.slug });
  }
  return out;
}

export function isValidScopeSlug(s) { return typeof s === "string" && SLUG_RE.test(s); }

/** Write the scope (`entries` are `{id, uuid, slug}`): temp file 0600 in the (0700) secrets dir, fsync, rename over the file. */
export function writeAgentBoardProjects(crowHome, entries) {
  const dir = join(String(crowHome), "secrets");
  ensureSecretsDir(dir);
  const final = agentBoardScopePath(crowHome);
  const tmp = `${final}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify({ projects: entries.map((e) => ({ id: e.id, uuid: e.uuid, slug: e.slug })) }, null, 2) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(tmp, final); } catch (err) { try { unlinkSync(tmp); } catch { /* gone */ } throw err; }
}

/** Remove the scope file (an absent file is already "no projects"). */
export function clearAgentBoardProjects(crowHome) {
  try { unlinkSync(agentBoardScopePath(crowHome)); } catch (err) { if (!err || err.code !== "ENOENT") throw err; }
}
