/**
 * The artifact-trust RECORD seam: the import-free way bot-loadable code reaches the host record that
 * proves a version or a title is CLEAN (`servers/shared/artifact-trust-record.js`).
 *
 * WHY A SEAM. The record is MAC'd under the token-mac key (`servers/shared/artifact-trust-record.js`
 * imports `token-mac.js`, which `tests/bot-seed-import-guard.test.js` keeps out of every
 * bot-reachable import graph). But the WRITERS and READERS of artifact trust live in a bundle's
 * `server/` directory (`bundles/artifacts/server/store.js` and the modules that ask it), which the
 * seed guard treats as bot-reachable. They never hold the key themselves: this module holds no key,
 * no file path and imports nothing, and `artifact-trust-record.js` INSTALLS its implementation here
 * when it is imported — the gateway's pre-listen boot does that (`servers/gateway/boot/artifact-trust-era.js`).
 *
 * FAIL CLOSED WITH NOTHING INSTALLED. A process that never installed the record can write nothing
 * (each writer is a no-op that answers false) and can prove nothing (each check answers false, so
 * every version and title it reads is TAINTED). That is exactly the rule the design asks for: only
 * the gateway, which holds the record, can make a version read clean. For the SESSION ledger the
 * nothing-installed answer is the opposite value — `isSessionTaintedOnHost` answers TRUE (a pair
 * nothing can prove is not on the ledger is treated as tainted; a missing ledger can only ever make
 * a session read tainted, never clean).
 *
 * THE REPORT ANCHOR (lane A backlog 128) rides the same slot: `reportAnchorOf` names the artifact a
 * report's, or answers `{fault}`, and with nothing installed it answers `{fault: "uninstalled"}` — a
 * process that holds no record cannot prove an artifact is ORDINARY either, so the callers that refuse
 * on a fault keep refusing (an ordinary artifact never depends on the anchor, so it is never hurt).
 *
 * FIRST INSTALL WINS (the house pattern, `servers/shared/peer-bearer.js`): a second install in the
 * same process is IGNORED with one console line. The slot is what every reader in this process
 * consults, so a later install (a module loaded twice by two URLs, a bundle's own copy, a test
 * harness) could swap the verifier out from under them — the one thing this seam must never allow.
 *
 * ONE SLOT PER PROCESS: the slot lives on `globalThis` under a registered symbol, so a bundled copy
 * that resolved its own copy of this file still finds the installation.
 */

const SLOT = Symbol.for("crow.artifact-trust/1");
const IMPL_KEYS = ["recordCleanVersion", "recordCleanTitle", "isVersionClean", "isTitleClean", "recordSessionTaint", "isSessionTaintedOnHost", "recordRoundTaint", "isRoundTaintedOnHost", "recordReportArtifact", "recordReportVersion", "reportAnchorOf"];
const slot = globalThis[SLOT] || (globalThis[SLOT] = Object.fromEntries(IMPL_KEYS.map((k) => [k, null])));
/** Set once, so an ignored second install says so once rather than on every import. */
let secondInstallWarned = false;

/**
 * Install the record's implementation:
 *   recordCleanVersion(artifactId, n, contentHash, clearedBy, filesDigest, sourceSha256) → boolean
 *   recordCleanTitle(artifactId, title)                          → boolean
 *   isVersionClean(artifactId, n, contentHash, filesDigest, sourceSha256) → boolean (a verified entry matches)
 *   isTitleClean(artifactId, title)                              → boolean
 *   recordSessionTaint(botId, threadId)                          → boolean (append-only)
 *   isSessionTaintedOnHost(botId, threadId)                      → boolean (unusable ledger → true)
 *   recordRoundTaint(botId, threadId)                            → boolean (append-only; the round kind)
 *   isRoundTaintedOnHost(botId, threadId)                        → boolean (only the round kind; unusable → true)
 *   recordReportArtifact(artifactId, reportId)                   → boolean (anchor an artifact as a report's)
 *   recordReportVersion(artifactId, reportId, n)                 → boolean (anchor one version)
 *   reportAnchorOf(artifactId)                                   → {listed, reportIds, versions} | {fault}
 * @returns {boolean} true when this call installed; false when a first install already won
 */
export function installArtifactTrust(impl = {}) {
  const installed = IMPL_KEYS.some((k) => typeof slot[k] === "function");
  if (installed) {
    if (!secondInstallWarned) {
      secondInstallWarned = true;
      console.warn("[artifact-trust] a record implementation is already installed in this process; the later install was ignored");
    }
    return false;
  }
  for (const k of IMPL_KEYS) slot[k] = typeof impl[k] === "function" ? impl[k] : null;
  return IMPL_KEYS.some((k) => typeof slot[k] === "function");
}

/** Forget the installed implementation (the test seam). */
export function clearArtifactTrust() {
  for (const k of IMPL_KEYS) slot[k] = null;
  secondInstallWarned = false;
}

/** True when this process can write and verify the artifact trust record. */
export function artifactTrustInstalled() {
  return typeof slot.isVersionClean === "function";
}

/** Record one clean version. Nothing installed (or a refusal) → false; never throws. */
export function recordCleanVersion(artifactId, n, contentHash, clearedBy, filesDigest, sourceSha256) {
  if (typeof slot.recordCleanVersion !== "function") return false;
  try { return slot.recordCleanVersion(artifactId, n, contentHash, clearedBy, filesDigest, sourceSha256) === true; } catch { return false; }
}

/** Record one clean title. Nothing installed (or a refusal) → false; never throws. */
export function recordCleanTitle(artifactId, title) {
  if (typeof slot.recordCleanTitle !== "function") return false;
  try { return slot.recordCleanTitle(artifactId, title) === true; } catch { return false; }
}

/** Is this exact version (artifact, n, content hash, file manifest, source) proven clean? Never throws. */
export function isVersionClean(artifactId, n, contentHash, filesDigest, sourceSha256) {
  if (typeof slot.isVersionClean !== "function") return false;
  try { return slot.isVersionClean(artifactId, n, contentHash, filesDigest, sourceSha256) === true; } catch { return false; }
}

/** Is this exact title proven clean by the host record? Never throws. */
export function isTitleClean(artifactId, title) {
  if (typeof slot.isTitleClean !== "function") return false;
  try { return slot.isTitleClean(artifactId, title) === true; } catch { return false; }
}

/**
 * Record one (bot, thread) session as tainted on the host ledger (append-only). Nothing installed (or
 * a refusal) → false; never throws. A write that fails leaves the session to the DB rows, which a bot
 * can delete — the caller's own in-memory mark is the fail-closed belt there, not this.
 */
export function recordSessionTaint(botId, threadId) {
  if (typeof slot.recordSessionTaint !== "function") return false;
  try { return slot.recordSessionTaint(botId, threadId) === true; } catch { return false; }
}

/**
 * Is this (bot, thread) pair tainted ON THE HOST LEDGER? There is no "nothing installed → clean"
 * answer here: with no record installed nothing can be proven absent from the ledger, so this answers
 * TRUE (tainted), exactly like an unreadable or missing ledger file does.
 */
export function isSessionTaintedOnHost(botId, threadId) {
  if (typeof slot.isSessionTaintedOnHost !== "function") return true;
  try { return slot.isSessionTaintedOnHost(botId, threadId) !== false; } catch { return true; }
}

/**
 * Record one (bot, thread) pair as an UNTRUSTED ROUND on the host ledger (append-only; strengthens a
 * session entry to a round entry). Nothing installed (or a refusal) → false; never throws.
 */
export function recordRoundTaint(botId, threadId) {
  if (typeof slot.recordRoundTaint !== "function") return false;
  try { return slot.recordRoundTaint(botId, threadId) === true; } catch { return false; }
}

/**
 * Is this (bot, thread) pair tainted by an UNTRUSTED ROUND on the host ledger? The D23 lock question.
 * With no record installed nothing can be proven absent, so this answers TRUE (fail closed), exactly
 * like an unreadable or missing ledger.
 */
export function isRoundTaintedOnHost(botId, threadId) {
  if (typeof slot.isRoundTaintedOnHost !== "function") return true;
  try { return slot.isRoundTaintedOnHost(botId, threadId) !== false; } catch { return true; }
}

/**
 * Anchor one ARTIFACT as a report's (see `artifact-trust-record.js`): the positive host proof that this
 * artifact belongs to a report, written BEFORE its version batch (an anchor never hurts). Nothing
 * installed (or a refusal) → false; never throws.
 */
export function recordReportArtifact(artifactId, reportId) {
  if (typeof slot.recordReportArtifact !== "function") return false;
  try { return slot.recordReportArtifact(artifactId, reportId) === true; } catch { return false; }
}

/**
 * Anchor one VERSION of a report artifact, AFTER its row committed. Nothing installed (or a refusal) →
 * false; never throws.
 */
export function recordReportVersion(artifactId, reportId, n) {
  if (typeof slot.recordReportVersion !== "function") return false;
  try { return slot.recordReportVersion(artifactId, reportId, n) === true; } catch { return false; }
}

/**
 * THE ANCHOR READ: `{listed: true, reportIds, versions(n)}` when a verified entry names this artifact a
 * report's, `{listed: false}` when the record is readable and holds no anchor for it, and `{fault}` when
 * nothing can be proven (missing/unreadable/unsafe/over-cap/corrupt record, a bad MAC, an entry of
 * another kind replayed into the report map). With nothing installed the answer is `{fault:
 * "uninstalled"}`: this process holds no record, so it can prove neither that the artifact is a
 * report's nor that it is ordinary — and the callers refuse on a fault when the DB calls it one.
 * Never throws.
 */
export function reportAnchorOf(artifactId) {
  if (typeof slot.reportAnchorOf !== "function") return { fault: "uninstalled" };
  try {
    const answer = slot.reportAnchorOf(artifactId);
    if (answer && typeof answer === "object" && typeof answer.listed === "boolean") return answer;
    if (answer && typeof answer === "object" && typeof answer.fault === "string") return answer;
    return { fault: "answer" };
  } catch {
    return { fault: "read" };
  }
}