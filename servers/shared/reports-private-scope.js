/**
 * The owner's "private reports only" project list.
 *
 * A project on this list can never have a report reachable through the public artifact listener, and
 * its report emails never carry item detail (reports/private-only.js enforces it at go-live, link
 * minting, delivery, the public door and the email layout).
 *
 * It lives at `<CROW_HOME>/secrets/reports-private-projects.json` =
 * {"projects": [{"id": N, "uuid": "...", "slug": "..."}, ...]}, NOT in crow.db: a contained bot has crow.db read-write, so a setting there could be cleared by the
 * very code the rule exists to hold back. Same safe-reader pattern as servers/shared/bot-storage-key.js:
 * the secrets directory must be a real directory this user owns at mode 0700, and the file a regular
 * file this user owns with no group/other bits, opened O_NOFOLLOW and fstat'ed on that descriptor,
 * size-capped. Never created or repaired here. NO FILE is checked for first: a missing list file is a
 * normal state whatever the secrets directory looks like.
 *
 * WHY id AND uuid AND slug: project_spaces and reports are bot-writable crow.db rows, so a bot could
 * rename a slug or repoint a report's project_id. The owner CLI records all three at `set` time, and a
 * project is private on ANY match (report project_id = a listed id, or its project's current uuid or
 * slug = a listed one).  An entry without an integer id (including a bare slug) is a fault.
 *
 * NO FILE is a normal state: no private projects. A file that is present but unusable (unsafe mode,
 * symlink, oversized, not the expected JSON, an unreadable directory) is a FAULT, and a fault FAILS
 * CLOSED: every project counts as private, with one warning per process. HOST-SIDE, dependency-free.
 */

import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const REPORTS_PRIVATE_FILE = "reports-private-projects.json";
export const REPORTS_PRIVATE_MAX_BYTES = 64 * 1024;

export function reportsPrivatePath(crowHome) {
  return join(String(crowHome), "secrets", REPORTS_PRIVATE_FILE);
}

function errCode(err) {
  return (err && err.code) || "read error";
}

/** @returns {{dir: string|null, missing: boolean, reason: string|null}} */
function trustedDir(dir) {
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { dir: null, missing: true, reason: null };
    return { dir: null, missing: false, reason: `its secrets directory cannot be examined (${errCode(err)})` };
  }
  if (st.isSymbolicLink()) return { dir: null, missing: false, reason: "its secrets directory is a symbolic link" };
  if (!st.isDirectory()) return { dir: null, missing: false, reason: "its secrets directory is not a directory" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) {
    return { dir: null, missing: false, reason: "its secrets directory is not owned by this user" };
  }
  const mode = Number(st.mode) & 0o777;
  if (mode !== 0o700) {
    return { dir: null, missing: false, reason: `its secrets directory is not owner-only (mode ${mode.toString(8)})` };
  }
  return { dir, missing: false, reason: null };
}

/** @returns {{raw: string|null, missing: boolean, reason: string|null}} */
function readFileSafe(path, maxBytes = REPORTS_PRIVATE_MAX_BYTES) {
  let fd;
  try {
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if (err && err.code === "ENOENT") return { raw: null, missing: true, reason: null };
      if (err && err.code === "ELOOP") return { raw: null, missing: false, reason: "it is a symbolic link" };
      return { raw: null, missing: false, reason: `it cannot be opened (${errCode(err)})` };
    }
    const st = fstatSync(fd);
    if (!st.isFile()) return { raw: null, missing: false, reason: "it is not a regular file" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) {
      return { raw: null, missing: false, reason: "it is not owned by this user" };
    }
    if ((Number(st.mode) & 0o077) !== 0) {
      return { raw: null, missing: false, reason: `it is readable by other users (mode ${(Number(st.mode) & 0o777).toString(8)})` };
    }
    if (Number(st.size) > maxBytes) return { raw: null, missing: false, reason: "it is too large" };
    if (Number(st.size) === 0) return { raw: null, missing: false, reason: "it is empty" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { raw: buf.subarray(0, off).toString("utf8"), missing: false, reason: null };
  } catch (err) {
    return { raw: null, missing: false, reason: `it cannot be read (${errCode(err)})` };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/**
 * Read the list.
 * @param {{crowHome?: string|(() => string)}} [opts]
 * @returns {{slugs: string[], entries: object[], fault: string|null}} `fault` non-null means UNUSABLE: every project is private
 */
export function readReportsPrivateProjects({ crowHome } = {}) {
  let home;
  try {
    home = typeof crowHome === "function" ? crowHome() : crowHome;
  } catch {
    home = null;
  }
  if (typeof home !== "string" || home === "") return { slugs: [], entries: [], fault: "no Crow home was resolved" };
  // The FILE first: no list file is a normal state whatever shape the secrets directory is in, so a
  // loosened directory alone never makes every report private. Only a PRESENT file gets the full checks.
  try {
    lstatSync(reportsPrivatePath(home));
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { slugs: [], entries: [], fault: null };
    }
    return { slugs: [], entries: [], fault: `it cannot be examined (${errCode(err)})` };
  }
  const dir = trustedDir(join(home, "secrets"));
  if (dir.missing) return { slugs: [], entries: [], fault: null };
  if (!dir.dir) return { slugs: [], entries: [], fault: dir.reason };
  const file = readFileSafe(reportsPrivatePath(home));
  if (file.missing) return { slugs: [], entries: [], fault: null };
  if (file.raw === null) return { slugs: [], entries: [], fault: file.reason };
  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return { slugs: [], entries: [], fault: "it is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.projects)) {
    return { slugs: [], entries: [], fault: "it has no projects list" };
  }
  const entries = [];
  for (const raw of parsed.projects) {
    // Every entry needs an integer id (the CLI writes id, uuid and slug). A bare slug, or an entry with
    // no id, is NOT accepted: a slug and a uuid are bot-writable, so such an entry would free the project
    // once a bot renamed it. The owner re-runs `set`.
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Number.isSafeInteger(raw.id) || raw.id <= 0) {
      return { slugs: [], entries: [], fault: "an entry has no project id (run `reports-private.mjs set` again)" };
    }
    entries.push({
      id: raw.id,
      uuid: typeof raw.uuid === "string" ? raw.uuid.trim() : "",
      slug: typeof raw.slug === "string" ? raw.slug.trim() : "",
    });
  }
  return { slugs: [...new Set(entries.map((e) => e.slug).filter(Boolean))], entries, fault: null };
}

/**
 * One owner file in `<CROW_HOME>/secrets`, read with the same checks as the private list (the file first,
 * then a 0700 directory of ours, then an O_NOFOLLOW regular file of ours with no group/other bits, at
 * most `maxBytes`). Shared with the other reports owner files (`reports-link-files.js`).
 *
 * @returns {{raw: string|null, missing: boolean, fault: string|null}}
 */
export function readOwnerSecretText(home, fileName, maxBytes = REPORTS_PRIVATE_MAX_BYTES) {
  if (typeof home !== "string" || home === "") return { raw: null, missing: false, fault: "no Crow home was resolved" };
  const path = join(home, "secrets", fileName);
  try {
    lstatSync(path);
  } catch (err) {
    if (err && err.code === "ENOENT") return { raw: null, missing: true, fault: null };
    return { raw: null, missing: false, fault: `it cannot be examined (${errCode(err)})` };
  }
  const dir = trustedDir(join(home, "secrets"));
  if (dir.missing) return { raw: null, missing: true, fault: null };
  if (!dir.dir) return { raw: null, missing: false, fault: dir.reason };
  const file = readFileSafe(path, maxBytes);
  if (file.missing) return { raw: null, missing: true, fault: null };
  if (file.raw === null) return { raw: null, missing: false, fault: file.reason };
  return { raw: file.raw, missing: false, fault: null };
}

let warnedFault = false;

/** Does a project (`{id, uuid, slug}`, any part may be missing) match any listed entry? */
export function entryMatches(entries, project) {
  const p = project && typeof project === "object" ? project : {};
  return entries.some((e) => (
    (e.id !== null && p.id != null && Number(p.id) === e.id)
    || (e.uuid && p.uuid && String(p.uuid) === e.uuid)
    || (e.slug && p.slug && String(p.slug) === e.slug)
  ));
}

/**
 * The list state a caller judges against, warning once per process when it is unusable.
 * @returns {{entries: object[], fault: string|null}} a fault means every project is private
 */
export function reportsPrivateState({ crowHome, warn } = {}) {
  const state = readReportsPrivateProjects({ crowHome });
  if (state.fault && !warnedFault) {
    warnedFault = true;
    (warn || ((m) => console.warn(m)))(
      `[reports] the private-reports list is unusable (${state.fault}); every project is treated as private until it is fixed`,
    );
  }
  return { entries: state.entries || [], fault: state.fault };
}

/**
 * Is this project private? A fault answers true for everything (fail closed). A project that cannot be
 * identified (null) is private whenever the list is non-empty.
 * @param {{id?: number, uuid?: string, slug?: string}|null} project the project's parts
 */
export function isReportsPrivateProject(project, opts = {}) {
  const state = reportsPrivateState(opts);
  if (state.fault) return true;
  if (!state.entries.length) return false;
  if (project == null || project === "") return true;
  return entryMatches(state.entries, project);
}

/** Test seam: forget that the fault warning was shown. */
export function resetReportsPrivateWarning() {
  warnedFault = false;
}
