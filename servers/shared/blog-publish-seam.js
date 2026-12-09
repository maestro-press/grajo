/**
 * The blog PUBLISH seal seam (116 R1): the import-free way code that must not hold the token-mac key
 * reaches the one owner-side blog sealer and the public reader's verifier
 * (`servers/shared/blog-publish-seal.js`, which is HOST-ONLY: it holds the key and writes
 * `<CROW_HOME>/secrets/blog-publish-seals.json`).
 *
 * WHY A SEAM AT ALL. The blog MCP server (`servers/blog/server.js`) is a CORE server a contained bot
 * can be spawned with, so it is bot-reachable code and may never import the key module. The gateway
 * imports the seal module at boot, and that import installs it here — so the gateway's own blog
 * server (the `/blog-mcp` mount, the tool router, the operator's voice turn) can seal, while a stdio
 * server in a bot's process finds nothing installed and refuses to publish.
 *
 * THIS MODULE IMPORTS NOTHING AND HOLDS NO KEY — same contract as `bot-schedule-seam.js`.
 *
 * NOTHING INSTALLED → FAIL CLOSED: `sealPublicPostSealed` throws `BLOG_PUBLISH_SEAL_UNAVAILABLE` (the blog
 * server turns that into one model-facing refusal and publishes nothing), a verify answers
 * `{ serve: false, reason: "no-seal" }`, and a withdrawal does nothing. The same holds for the
 * `blog:settings` seal (`sealPublicBlogSettingsSealed`), which is what makes a stdio blog server's
 * settings tools refuse instead of writing a public setting nothing will seal.
 *
 * FIRST INSTALL WINS. `installBlogPublishSealImpl` refuses to REPLACE a seal that is already
 * installed in this process (only the host module's own re-install passes `{replace: true}`), so code
 * that runs later in a process the host already sealed cannot swap the seal for its own. Stated
 * limit: this is one process's memory; `clearBlogPublishSeal()` is the test seam and would let a
 * caller in the same process start over, which is why the real defence is that a bot's own process
 * holds no key and a forged ledger record verifies nowhere (116 R2 containment test).
 */

/** Thrown by `sealPublicPostSealed` in a process with no seal installed. */
export const BLOG_PUBLISH_SEAL_UNAVAILABLE = "BLOG_PUBLISH_SEAL_UNAVAILABLE";

const SLOT = Symbol.for("crow.blog-publish-seal/1");
const IMPL_KEYS = ["seal", "withdraw", "verify", "served", "sealSettings", "settingsView"];
const slot = globalThis[SLOT] || (globalThis[SLOT] = Object.fromEntries(IMPL_KEYS.map((k) => [k, null])));

/**
 * Install the seal module's implementation:
 *   seal(row, opts)       → `{ generation, viewDigest, charts, unbound }` (throws on failure). `charts`
 *                           holds only the sections the project tie BOUND; `unbound` names each section
 *                           it did not (`{sectionId, caseStudyId, reason}`), which the caller reports.
 *   withdraw(id)          → true when a live ledger entry was turned withdrawn (throws when it cannot be written)
 *   verify(row)           → `{ serve, reason }`, synchronous
 *   served(rows)          → the rows that serve, in order
 *   sealSettings(submitted) → `{ generation, digest, settings }` for the `blog:settings` record
 *                           (throws on failure). `submitted` is EXACTLY the keys the owner's action
 *                           wrote; the previously SEALED values and the code defaults fill the rest.
 *   settingsView()        → `{ generation, values }` for the record when it VERIFIES, else null
 *                           (what the owner's settings forms render, so a save re-seals what it
 *                           was shown and never a row a bot wrote)
 *
 * A second installer is REFUSED while a seal is installed (first wins); only the host module's own
 * re-install passes `{ replace: true }`.
 * @returns {boolean} true when this call installed the implementation
 */
export function installBlogPublishSealImpl(impl = {}, { replace = false } = {}) {
  if (!replace && typeof slot.seal === "function") return false;
  for (const k of IMPL_KEYS) slot[k] = typeof impl[k] === "function" ? impl[k] : null;
  return true;
}

/** Forget the installed implementation (the test seam). */
export function clearBlogPublishSeal() {
  for (const k of IMPL_KEYS) slot[k] = null;
}

/** True when this process can seal a published blog post. */
export function blogPublishSealInstalled() {
  return typeof slot.seal === "function";
}

/**
 * Seal one post row as it stands now (the owner's publish only). `options.charts` is the binding list
 * the caller collected with `collectChartBindings`. Throws `BLOG_PUBLISH_SEAL_UNAVAILABLE` when this
 * process holds no seal.
 */
export function sealPublicPostSealed(row, options = {}) {
  if (typeof slot.seal !== "function") {
    const err = new Error("Crow cannot seal a public blog post in this process (no publish seal installed).");
    err.code = BLOG_PUBLISH_SEAL_UNAVAILABLE;
    throw err;
  }
  return slot.seal(row, options);
}

/**
 * Seal the blog-wide PUBLIC settings after an OWNER save. `submitted` is EXACTLY the key/value map the
 * owner's action wrote: every other public key is carried forward from the previous VERIFIED record
 * (or its code default on a first seal), never read from a row. Throws
 * `BLOG_PUBLISH_SEAL_UNAVAILABLE` when this process holds no seal — which is what makes a stdio blog
 * server REFUSE a public-settings write instead of writing one nothing can seal.
 */
export function sealPublicBlogSettingsSealed(submitted) {
  if (typeof slot.sealSettings !== "function") {
    const err = new Error("Crow cannot seal the public blog's settings in this process (no publish seal installed).");
    err.code = BLOG_PUBLISH_SEAL_UNAVAILABLE;
    throw err;
  }
  return slot.sealSettings(submitted);
}

/** True when this process can seal the blog's public settings (the same installer as a post seal). */
export function blogSettingsSealInstalled() {
  return typeof slot.sealSettings === "function";
}

/**
 * The values the blog's settings record holds, when one exists and verifies (`{generation, values}`),
 * or null (no record — the install is pre-era or the owner has not saved yet — or no seal in this
 * process, or a record that does not verify). The owner's settings forms render THESE, never the
 * rows, so a bot's write to a key the owner did not touch cannot be blessed by a later save.
 */
export function publicBlogSettingsSealedView() {
  if (typeof slot.settingsView !== "function") return null;
  try {
    const view = slot.settingsView();
    return view && typeof view === "object" && view.values && typeof view.values === "object" ? view : null;
  } catch {
    return null;
  }
}

/**
 * Turn a post's ledger entry `withdrawn` BEFORE its row leaves the public site. Answers false when
 * there is nothing to withdraw (or no seal is installed here); throws when the ledger cannot be
 * written, and the caller then still knows the row itself is about to stop serving.
 */
export function withdrawPublicPostSealed(id) {
  if (typeof slot.withdraw !== "function") return false;
  return slot.withdraw(id) === true;
}

/** Verify one row: `{ serve: boolean, reason: string }`. No seal installed is a refusal. */
export function verifyPublicPostSealed(row) {
  if (typeof slot.verify !== "function") return { serve: false, reason: "no-seal" };
  try {
    return slot.verify(row);
  } catch (err) {
    return { serve: false, reason: (err && err.code) || "verify-failed" };
  }
}

/** The rows of `rows` that serve, in order. No seal installed is a refusal for every row. */
export function servedPublicPostsSealed(rows) {
  if (typeof slot.served !== "function") return [];
  try {
    return slot.served(rows) || [];
  } catch {
    return [];
  }
}