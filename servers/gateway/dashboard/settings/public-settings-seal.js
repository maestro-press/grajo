/**
 * Seal the blog's PUBLIC settings after an owner save in the dashboard (116 R2/R3).
 *
 * The public blog renders the `blog:settings` SEALED VALUES (site title, tagline, author, theme flags,
 * custom CSS, podcast fields), never the rows: crow.db is bot-writable, so a value a bot wrote to a key
 * the owner did not touch must never be blessed. Each settings writer therefore passes the EXACT
 * key/value map its own action wrote, and the seal helper carries the rest forward from the previous
 * (verified) record or falls back to the code defaults — it never reads a row.
 *
 * The owner's forms render the sealed values too (`sealedBlogSettingValues`), so submitting a form
 * unchanged re-seals exactly what was sealed instead of laundering a bot's row write into the record.
 *
 * Reached through the import-free seam (`servers/shared/blog-publish-seam.js`), never the key-holding
 * seal module: this file sits under the dashboard's settings tree, which a bundle's server code can
 * reach, and the seam holds no key of its own.
 *
 * A save ALWAYS keeps the owner's rows (their settings page must not lose what they typed). What a
 * failed seal costs is only the public rendering of them, and that is logged, never silently
 * pretended: with no seal in this process — or a seal file that cannot be written — the next public
 * page renders the code defaults until an owner save seals again.
 */
import {
  blogSettingsSealInstalled, publicBlogSettingsSealedView, sealPublicBlogSettingsSealed,
} from "../../../shared/blog-publish-seam.js";

/**
 * The sealed public values when a VERIFIED record exists, else null (no record yet → the caller
 * renders the rows exactly as it always did).
 * @returns {Record<string, string|null>|null}
 */
export function sealedBlogSettingValues() {
  const view = publicBlogSettingsSealedView();
  return view && view.values ? view.values : null;
}

/**
 * Seal the public settings after an owner save.
 * @param {Record<string, unknown>} submitted EXACTLY the keys this owner action wrote
 * @param {string} label the log prefix of the saving section ("blog", "theme")
 * @returns {Promise<boolean>} true when the record was written
 */
export async function sealBlogSettingsAfterSave(submitted, label = "blog") {
  if (!blogSettingsSealInstalled()) {
    console.warn(`[${label}] this process holds no publish seal, so the public blog's settings render the code defaults`);
    return false;
  }
  try {
    sealPublicBlogSettingsSealed(submitted);
    return true;
  } catch (err) {
    console.warn(`[${label}] the public settings could not be sealed (${err?.code || err?.message || err}); public pages render the code defaults`);
    return false;
  }
}