/**
 * The refusal log (spec §9.2): one JSON line per refusal, outside any project,
 * so the owner sees what was flagged even when the run dir is a scratch folder.
 *
 *   $XDG_STATE_HOME/jailed-runner/refusals.jsonl     (default ~/.local/state/...)
 *
 * The folder is 0700 and the file 0600. A line holds the time, the caller, the
 * profile, the operation, the findings and the sha256 of the script. It NEVER
 * holds the script itself, or any of its text.
 *
 * Appending is best effort: a refusal log that cannot be written must never turn
 * a refusal into a crash (the refusal is already in result.json, which the caller
 * sees, and the log's own failure would be a silent one by design).
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const REFUSAL_LOG_DIR = "jailed-runner";
export const REFUSAL_LOG_FILE = "refusals.jsonl";

/** The refusal log's path for this environment. */
export function refusalLogPath(env = {}) {
  const state = typeof env.XDG_STATE_HOME === "string" && isAbsolute(env.XDG_STATE_HOME) && env.XDG_STATE_HOME.trim()
    ? env.XDG_STATE_HOME
    : join(env.HOME || homedir(), ".local", "state");
  return join(state, REFUSAL_LOG_DIR, REFUSAL_LOG_FILE);
}

/**
 * Append one refusal. The entry is exactly what the log may hold: time, caller,
 * profile, op, findings and the script's sha256.
 * @returns {boolean} whether the line was written (never throws).
 */
export function appendRefusal(entry, { env = {} } = {}) {
  const line = {
    time: String(entry.time || new Date().toISOString()),
    caller: entry.caller === null || entry.caller === undefined ? null : String(entry.caller),
    profile: entry.profile === null || entry.profile === undefined ? null : String(entry.profile),
    op: entry.op === null || entry.op === undefined ? null : String(entry.op),
    findings: Array.isArray(entry.findings) ? entry.findings.map((f) => ({ rule: String(f.rule), line: Number(f.line) || 0, excerpt: String(f.excerpt || "") })) : [],
    sha256: String(entry.sha256 || ""),
  };
  const file = refusalLogPath(env);
  try {
    const dir = join(file, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(file, JSON.stringify(line) + "\n", { mode: 0o600, flag: "a" });
    chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}