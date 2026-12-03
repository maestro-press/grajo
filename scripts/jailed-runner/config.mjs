/**
 * The jailed runner's operator config (spec §9.1).
 *
 * The interpreter and every bind path that does NOT come from the caller live
 * here: the Blender binary and its install dir, the CAD venv, the CAD python, the
 * CAD root and the CAD project's read-only inputs, the run base and each
 * profile's default CPU set. A caller never passes an interpreter, an extra bind
 * or an environment variable, and the config can only be written (or overridden)
 * by the operator.
 *
 * Path: $CROW_JAILED_RUNNER_CONFIG, else <home>/.config/crow/jailed-runner.json.
 *
 * Read like any operator secret file, and read WITHOUT A TOCTOU: the file is
 * opened `O_RDONLY|O_NOFOLLOW` and every check (a regular file, this user's, no
 * group or other bits, no larger than CONFIG_MAX_BYTES) is made on THAT fd with
 * fstat, and the text comes from that same fd. So the file whose owner and mode
 * were checked is exactly the file that was read, and a link is refused outright
 * rather than followed to something else. Anything else is reported, never
 * guessed at: the core turns that into a refusal (`cad-python` is then "not
 * configured on this machine") or, for `blender`, falls back to the default
 * binary only if it exists.
 *
 * The BIND ROOTS are confined by the core (./core.mjs): a config that names a
 * folder outside the allowed roots is refused there, so this module only has to
 * hand back what the operator wrote.
 */
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const CONFIG_FILE_NAME = "jailed-runner.json";
export const CONFIG_MAX_BYTES = 64 * 1024;
/** The one default interpreter path the spec allows in code. */
export const DEFAULT_BLENDER_BINARY = "/opt/blender/blender";
/** Where the operator's runs live when the config names no `runBase`: under this home. */
export const DEFAULT_RUN_BASE_DIRS = Object.freeze([".local", "state", "crow-jailed-runner", "runs"]);

/** Where the operator config lives for this environment. */
export function configPath(env = {}) {
  const explicit = typeof env.CROW_JAILED_RUNNER_CONFIG === "string" ? env.CROW_JAILED_RUNNER_CONFIG.trim() : "";
  if (explicit) return explicit.startsWith("~/") ? join(env.HOME || homedir(), explicit.slice(2)) : explicit;
  return join(env.HOME || homedir(), ".config", "crow", CONFIG_FILE_NAME);
}

/** The operator's state directory for the RUNNER'S OWN FILES (the refusal log):
 * `$XDG_STATE_HOME`, else `<home>/.local/state`. It is deliberately NOT the run
 * base: `defaultRunBase` never reads the environment. */
export function stateDir(env = {}) {
  const state = typeof env.XDG_STATE_HOME === "string" ? env.XDG_STATE_HOME.trim() : "";
  if (state && isAbsolute(state)) return state;
  return join(env.HOME || homedir(), ".local", "state");
}

/**
 * The run base used when the config names none: `<home>/.local/state/crow-jailed-runner/runs`.
 *
 * `home` is the OPERATING SYSTEM's home for this user (`os.userInfo().homedir`,
 * passed in by the core), never `$HOME` and never `$XDG_STATE_HOME`: a caller, a
 * service manager or a shell can set either one, and where a run's outputs land
 * is not the caller's to move. An empty result means "no home found": the core
 * refuses rather than guessing one.
 */
export function defaultRunBase(home) {
  const spelled = typeof home === "string" ? home.trim() : "";
  if (!spelled || !isAbsolute(spelled)) return "";
  return join(spelled, ...DEFAULT_RUN_BASE_DIRS);
}

/** Read at most `limit` bytes from `fd`. */
function readFd(fd, limit) {
  const buf = Buffer.alloc(limit);
  let total = 0;
  for (;;) {
    const n = readSync(fd, buf, total, limit - total, total);
    if (n <= 0) break;
    total += n;
    if (total >= limit) break;
  }
  return buf.subarray(0, total).toString("utf8");
}

/**
 * Load and check the operator config.
 *
 * `openConfig` is a test seam only (the CLI and every in-process caller use the
 * real open); it must return an open fd for the file, and the checks below run on
 * that fd either way. The open carries `O_NONBLOCK`, so a FIFO where the config
 * should be cannot block the runner: it opens at once and the fstat below refuses
 * it as not a regular file.
 *
 * @param {{env?: object, ownUid?: number, openConfig?: (p: string) => number}} deps
 * @returns {{file: string, ok: true, config: object} | {file: string, ok: false, missing?: boolean, reason: string}}
 */
export function loadConfig({ env = {}, ownUid = typeof process.getuid === "function" ? process.getuid() : 0, openConfig } = {}) {
  const file = configPath(env);
  if (typeof file !== "string" || !isAbsolute(file)) return { file: String(file), ok: false, reason: "its path is not absolute" };
  let fd;
  try {
    fd = typeof openConfig === "function" ? openConfig(file) : openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC | constants.O_NONBLOCK);
  } catch (error) {
    const code = error && error.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { file, ok: false, missing: true, reason: "the file is not there" };
    if (code === "ELOOP") return { file, ok: false, linked: true, reason: "it is a symbolic link, and the operator config is never read through one" };
    return { file, ok: false, reason: `it could not be opened (${code || "error"})` };
  }
  try {
    let st;
    try {
      st = fstatSync(fd);
    } catch (error) {
      return { file, ok: false, reason: `it could not be read (${(error && error.code) || "error"})` };
    }
    if (!st || typeof st.isFile !== "function" || !st.isFile()) return { file, ok: false, reason: "it is not a regular file" };
    if (typeof st.uid === "number" && st.uid !== ownUid) return { file, ok: false, reason: "it belongs to another user" };
    const mode = typeof st.mode === "number" ? st.mode & 0o777 : 0;
    if (mode & 0o077) return { file, ok: false, reason: `it is readable by other users (mode 0${mode.toString(8)})` };
    if (typeof st.size === "number" && st.size > CONFIG_MAX_BYTES) return { file, ok: false, reason: `it is larger than the ${CONFIG_MAX_BYTES}-byte cap` };
    let text;
    try {
      text = readFd(fd, CONFIG_MAX_BYTES + 1);
    } catch (error) {
      return { file, ok: false, reason: `it could not be read (${(error && error.code) || "error"})` };
    }
    if (text.length > CONFIG_MAX_BYTES) return { file, ok: false, reason: `it is larger than the ${CONFIG_MAX_BYTES}-byte cap` };
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { file, ok: false, reason: "it is not valid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { file, ok: false, reason: "it is not a JSON object" };
    return { file, ok: true, config: parsed };
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
  }
}