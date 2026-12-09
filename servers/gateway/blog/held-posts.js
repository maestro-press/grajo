/**
 * HELD public blog posts (116 R4) — the published+public rows that are NOT one the owner sealed.
 *
 * WHY THEY ARE HELD. `blog_posts` lives in crow.db, which every contained bot can write, so from the
 * moment an install is CONVERTED (`<secrets>/blog-publish-era.json`) a published+public row that
 * carries no live, verified publish seal is not served: Crow cannot say the owner published it. That is
 * the seal's own rule (`servers/shared/blog-publish-seal.js`), unchanged here — this module is the one
 * place that names the SET of such rows, so the boot notice, the owner's confirm page and the CLI all
 * mean the same thing by "held".
 *
 * WHAT "HELD" MEANS, EXACTLY. A row is held when its seal verdict is anything but `sealed`: never
 * sealed, withdrawn, edited after publishing, a MAC that does not verify, or a seals file that cannot
 * be read. The decision is ERA-INDEPENDENT on purpose: a pre-era install still SERVES those rows, but it
 * is exactly the set a conversion would take off the public site, which is what the owner has to look at
 * before (or after) converting. A row whose seal verifies is never held, whatever the era says.
 *
 * WHAT THE OWNER DOES WITH IT. The dashboard page (`/dashboard/blog/confirm-public`, mounted by the Blog
 * panel) shows each held post's candidate public view and a digest over the shown set; confirming posts
 * that digest back and seals EXACTLY those posts through the publish seal's own writer. Nothing here
 * writes a seal itself.
 *
 * HOST ONLY: it reads the seal ledger (which holds the instance key's only consumer), so no
 * bot-reachable file may import it.
 */
import { createHash } from "node:crypto";
import {
  blogPublishSealsPath, heldPublicPosts, sealPublicPost,
} from "../../shared/blog-publish-seal.js";
import { withLedgerLock } from "../../shared/host-ledger.js";
import { PUBLIC_VIEW_COLUMNS, publicViewDigest, publicViewOf } from "../../blog/public-view.js";
import { collectChartBindingsDetailed } from "../../blog/chart-bindings.js";

/** The owner's confirm page (mounted by `dashboard/panels/blog.js`, before the panel catch-all). */
export const HELD_POSTS_PATH = "/dashboard/blog/confirm-public";

/** The rows a held-post reader loads: every row a public page could serve, whole public view included. */
export const HELD_ROWS_SQL =
  `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts WHERE status = 'published' AND visibility = 'public' ORDER BY id`;

/**
 * The rows of `rows` that are HELD — see the header. The seal ledger is read ONCE for the whole set.
 * @param {object[]} rows `HELD_ROWS_SQL`'s rows
 * @returns {object[]}
 */
export function heldRowsOf(rows) {
  return heldPublicPosts(rows);
}

/**
 * The digest the confirm page shows and its button posts: a sha256 over the SORTED `id:view` pairs of
 * every shown post, `view` being the FULL canonical public view digest the publish seal binds
 * (`publicViewDigest(publicViewOf(row))`). Editing any field of any shown post — its title, its body,
 * its slug — changes this digest, so a page opened before an edit can never confirm the edit.
 * @param {object[]} rows the held rows the page rendered
 * @returns {string} 64 hex characters
 */
export function heldPostsDigest(rows) {
  const pairs = (Array.isArray(rows) ? rows : [])
    .map((row) => `${Number(row.id)}:${publicViewDigest(publicViewOf(row))}`)
    .sort();
  return createHash("sha256").update(JSON.stringify({ v: 1, posts: pairs })).digest("hex");
}

/**
 * Seal the held posts a page SHOWED, and only when they are still exactly the ones it showed.
 *
 * `digest` is the page's own digest (`heldPostsDigest`) over every shown post's id + full canonical
 * public-view hash. The re-read and the comparison run in ONE SYNCHRONOUS step under the publish seals
 * lock (`db.runTransaction` reads on the same connection, with no `await` in between), so a concurrent
 * publish, seal or row edit cannot slip between "this is what the owner saw" and "this is what gets
 * sealed". Anything different and NOTHING is sealed.
 *
 * The sealing itself goes through the publish seal's own writer, one post at a time (it takes the same
 * file lock per write, so it cannot be called from inside the checked section), over the exact rows the
 * check verified: what the owner confirmed is what the seal binds.
 *
 * @param {{runTransaction: Function, execute: Function}} db
 * @param {string} digest the digest the page showed
 * @returns {Promise<number[]|null>} the sealed post ids, or null when the set had changed
 */
export async function confirmHeldPosts(db, digest) {
  const checked = await db.runTransaction((run) => withLedgerLock(blogPublishSealsPath(), () => {
    const held = heldRowsOf(run({ sql: HELD_ROWS_SQL, args: [] }).rows);
    if (held.length === 0 || heldPostsDigest(held) !== digest) return null;
    return held;
  }, { label: "the blog publish seals file", lockedCode: "BLOG_PUBLISH_SEALS_LOCKED" }));
  if (!checked) return null;

  const sealedIds = [];
  for (const row of checked) {
    try {
      // #355: the same project tie the owner's own publish applies. A section it refuses is not bound
      // (that chart draws nothing); the page shows nothing new, the log names it.
      const collected = await collectChartBindingsDetailed(db, row.content);
      const outcome = sealPublicPost(row, { charts: collected.charts });
      const unbound = [...collected.unbound, ...(outcome?.unbound || [])];
      if (unbound.length > 0) {
        console.warn(`[blog] post ${row.id}: ${unbound.length} chart section(s) were not bound to a dataset: ${
          unbound.map((u) => `${u.sectionId} (case study ${u.caseStudyId}): ${u.reason}`).join("; ")}`);
      }
      sealedIds.push(Number(row.id));
    } catch (err) {
      console.warn(`[blog] post ${row.id}: the owner's confirmation could not be sealed (${err?.code || err?.message || err})`);
    }
  }
  return sealedIds;
}