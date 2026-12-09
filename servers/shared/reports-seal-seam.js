/**
 * The reports MAIL-SEAL seam: the import-free way a bot-reachable module asks this process's host side to
 * verify one run's mail seal, without ever loading the key that seal is minted under.
 *
 * WHY A SEAM. `servers/gateway/reports/layer-privacy.js` re-judges a stored report artifact long after the
 * run (a bot's grant, a connected session's read, a public link) and must answer from what the run SEALED,
 * not from rows a contained bot can rewrite. Verifying that seal needs `servers/gateway/reports/mail-seal.js`,
 * which holds the MAC key through `servers/shared/token-mac.js` — HOST-ONLY, and `tests/bot-seed-import-
 * guard.test.js` refuses any bot-reachable chain that reaches it. The artifacts bundle loads `layer-privacy.js`
 * (`bundles/artifacts/server/store.js` and its delivery), so a plain import would put the key on a bot's load
 * path.
 *
 * So, exactly like `servers/shared/sync-outbox-seam.js`, `servers/shared/bot-job-seam.js` and
 * `servers/shared/bot-def-seal.js`: the host module INSTALLS its verifier here when it is imported, and
 * everybody else calls through this file. This file imports NOTHING and holds NO KEY, so it may sit on a
 * bot's load path.
 *
 * ONE SLOT PER PROCESS: the slot lives on `globalThis` under a registered symbol, so an installed bundle copy
 * that resolved its own copy of this file still finds the installation.
 *
 * NOTHING INSTALLED → FAIL CLOSED: `readVerifiedRunSeal` answers `{ok: false, reason: "no-seal"}`, which every
 * reader treats as "this process cannot verify a seal", and a non-owner reader is then refused.
 */

const SLOT = Symbol.for("crow.reports-mail-seal/1");
const slot = globalThis[SLOT] || (globalThis[SLOT] = { readSealedRun: null });

/** Set once, so an ignored second install says so once rather than on every import. */
let secondInstallWarned = false;

/**
 * Install the host verifier (`mail-seal.js`'s `readSealedRun`: `(db, {reportId, runId}) =>
 * {ok: true, fields} | {ok: false, reason}`). Called by mail-seal.js itself, on import.
 *
 * FIRST INSTALL WINS, deliberately (the `peer-bearer.js` rule). The slot is what every seal judgement in this
 * process reads, so a later install could swap the verifier out from under them — including one that always
 * answers `{ok: true}`. A second install (a module loaded twice by two URLs, an installed bundle's own copy, a
 * test harness) is therefore IGNORED and says so in one console line; nothing already installed changes. A
 * process that needs a different verifier must exit and restart.
 *
 * @param {{readSealedRun?: Function|null}} impl
 * @returns {boolean} true when this call installed; false when a first install already won
 */
export function installReportsSealImpl(impl = {}) {
  if (typeof slot.readSealedRun === "function") {
    if (!secondInstallWarned) {
      secondInstallWarned = true;
      console.warn("[reports-seal] a verifier is already installed in this process; the later install was ignored");
    }
    return false;
  }
  slot.readSealedRun = typeof impl.readSealedRun === "function" ? impl.readSealedRun : null;
  return Boolean(slot.readSealedRun);
}

/**
 * Forget the installed verifier: TEST SEAM ONLY (there is no production caller, and a running gateway must
 * never lose its verifier — see the first-install-wins rule). Named for it so nothing in `servers/` reaches for
 * it: uninstalling in a live process makes every seal judgement fall back to "cannot verify".
 */
export function clearReportsSeal() {
  slot.readSealedRun = null;
  secondInstallWarned = false;
}

/** True when this process holds a verifier it may use. */
export function reportsSealInstalled() {
  return typeof slot.readSealedRun === "function";
}

/**
 * One run's mail seal, VERIFIED under the token-mac key, or a refusal that says only why it did not verify
 * (`unsealed` when there is no record at all, `seal_mismatch` / `version_unsealed` / `unreadable` otherwise,
 * `no-seal` in a process with no verifier). Never throws.
 *
 * @param {object} db a libsql-shaped client
 * @param {{reportId: string, runId: string}} input
 * @returns {Promise<{ok: true, fields: object} | {ok: false, reason: string}>}
 */
export async function readVerifiedRunSeal(db, { reportId, runId } = {}) {
  if (typeof slot.readSealedRun !== "function") return { ok: false, reason: "no-seal" };
  try {
    const answer = await slot.readSealedRun(db, { reportId, runId });
    if (answer != null && answer.ok === true && answer.fields != null && typeof answer.fields === "object") {
      return answer;
    }
    const reason = answer != null && typeof answer.reason === "string" && answer.reason ? answer.reason : "unreadable";
    return { ok: false, reason };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}