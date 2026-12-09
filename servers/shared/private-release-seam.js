/**
 * The PRIVATE-LAYER RELEASE seam: the import-free way a bot-reachable module asks this process's host side
 * two questions about a private map layer, without ever loading the key a release is MAC'd under.
 *
 * WHY A SEAM. `servers/gateway/reports/layer-privacy.js` re-judges a stored report artifact long after the
 * run (a bot's grant, a feedback round, a connected session's read) and the artifacts bundle loads that
 * module. The judgement that says whether the OWNER allowed a private set to reach `bot:<id>` or
 * `grant:<id>` is `privateReleaseCovers` in `servers/gateway/reports/private-release.js`, which holds the
 * MAC key through `servers/shared/token-mac.js` — HOST-ONLY, and `tests/bot-seed-import-guard.test.js`
 * refuses any bot-reachable chain that reaches it. So, exactly like `reports-seal-seam.js`,
 * `sync-outbox-seam.js` and `bot-job-seam.js`: the host module INSTALLS its functions here, and everybody
 * else calls through this file. This file imports NOTHING and holds NO KEY.
 *
 * ONE SLOT PER PROCESS: the slot lives on `globalThis` under a registered symbol, so an installed bundle
 * copy that resolved its own copy of this file still finds the installation.
 *
 * NOTHING INSTALLED → FAIL CLOSED, TWICE: `releaseCovers` answers false (a private layer is then never
 * covered, so the refusal stands) and `notePrivateLayerAsk` does nothing (no ask is recorded, so nobody is
 * told). Both directions are the safe side.
 */

const SLOT = Symbol.for("crow.private-layer-release/1");
const slot = globalThis[SLOT] || (globalThis[SLOT] = { covers: null, note: null });

/** Set once, so an ignored second install says so once rather than on every import. */
let secondInstallWarned = false;

/**
 * Install the host implementations:
 *   `covers(db, {report, destination, recipeRev, drawnSets, crowHome}) => Promise<boolean>`;
 *   `note({report, runId, destination, recipeRev, layers, title, actionUrl, artifactId, n, db}) => Promise<void>`.
 * Called by `private-release.js` on import.
 *
 * FIRST INSTALL WINS, deliberately (the `peer-bearer.js` rule). The slot is what every private-layer judgement
 * in this process reads, so a later install could swap the host half out from under them — including one
 * whose `covers` always answers YES. A second install (a module loaded twice by two URLs, an installed
 * bundle's own copy, a test harness) is therefore IGNORED and says so in one console line; nothing already
 * installed changes. A process that needs a different implementation must exit and restart.
 *
 * @param {{covers?: Function|null, note?: Function|null}} impl
 * @returns {boolean} true when this call installed; false when a first install already won
 */
export function installPrivateReleaseImpl(impl = {}) {
  if (typeof slot.covers === "function" || typeof slot.note === "function") {
    if (!secondInstallWarned) {
      secondInstallWarned = true;
      console.warn("[private-release] an implementation is already installed in this process; the later install was ignored");
    }
    return false;
  }
  slot.covers = typeof impl.covers === "function" ? impl.covers : null;
  slot.note = typeof impl.note === "function" ? impl.note : null;
  return Boolean(slot.covers || slot.note);
}

/**
 * Forget the installed implementation: TEST SEAM ONLY (there is no production caller, and a running gateway
 * must never lose its host half — see the first-install-wins rule). Named for it so nothing in `servers/`
 * reaches for it: uninstalling in a live process turns every release judgement into a refusal.
 */
export function clearPrivateRelease() {
  slot.covers = null;
  slot.note = null;
  secondInstallWarned = false;
}

/** True when this process holds the host half. */
export function privateReleaseInstalled() {
  return typeof slot.covers === "function";
}

/**
 * Does the owner's sealed release cover these drawn sets for this destination at this recipe revision?
 * False when nothing is installed, when the call throws, or when the host says no. Never throws.
 */
export async function releaseCovers(db, input = {}) {
  if (typeof slot.covers !== "function") return false;
  try {
    return (await slot.covers(db, input)) === true;
  } catch {
    return false;
  }
}

/**
 * Tell the owner a bot or a session asked for a private layer they have not allowed, at most once per
 * (report, destination, revision) per 24 h (the host owns that clock, outside crow.db). A no-op when
 * nothing is installed. Never throws: a notice that cannot be rung is not a reason to answer differently.
 */
export async function notePrivateLayerAsk(input = {}) {
  if (typeof slot.note !== "function") return;
  try {
    await slot.note(input);
  } catch {
    // A notice is a courtesy; the refusal already stands.
  }
}