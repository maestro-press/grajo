#!/usr/bin/env node
/**
 * `blog-publish-era` — the OWNER's switch from "trust what is already public" to "serve only what the
 * owner sealed" for the public blog (116 R3, R4).
 *
 *   node scripts/cli/blog-publish-era.mjs --show
 *       Print the era record and every published+public post that does NOT carry a live, verified
 *       publish seal (its id, escaped title and why). Those are the posts that are HELD — not served —
 *       once the era is `converted`. Also prints the settings note: an install with no sealed settings
 *       serves the code defaults until the owner saves Settings → Blog.
 *
 *   node scripts/cli/blog-publish-era.mjs --convert
 *       Take the publish-seals lock and write era `converted` (the same conversion the gateway's boot
 *       writes, and it writes it even when posts are held — 116 R4's decision). It then prints every
 *       held post (id + escaped title) and points the operator at the dashboard page where the owner
 *       confirms the ones that are theirs. `converted` is final (the era writer refuses any OTHER state
 *       over it).
 *
 * NEVER run automatically: this is the owner's decision. Run it as the user the gateway runs as, with
 * that instance's CROW_HOME (and CROW_DB_PATH / CROW_DATA_DIR when they are set for it). crow.db is opened
 * READ-ONLY; the era record lives in `<CROW_HOME>/secrets/blog-publish-era.json` and is written only under
 * the seals lock. Never prints a key. Every string from crow.db (a bot can write it) is escaped.
 */
import { existsSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import Database from "better-sqlite3";

import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import { withLedgerLock } from "../../servers/shared/host-ledger.js";
import {
  blogPublishEraStatePath, blogPublishSealsPath, readBlogPublishEraState, verifyPublicPost,
  writeBlogPublishEraState,
} from "../../servers/shared/blog-publish-seal.js";
import { PUBLIC_VIEW_COLUMNS } from "../../servers/blog/public-view.js";
import { HELD_POSTS_PATH } from "../../servers/gateway/blog/held-posts.js";

const SAMPLE = 200;

function usage() {
  process.stderr.write(
    "usage:\n"
    + "  node scripts/cli/blog-publish-era.mjs --show\n"
    + "  node scripts/cli/blog-publish-era.mjs --convert\n",
  );
  return 2;
}

/** Text a bot can write, printable: everything outside printable ASCII escaped. */
export function safeText(v) {
  return String(v).replace(/[^\x20-\x7e]/gu, (c) => {
    const cp = c.codePointAt(0);
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
  });
}

/**
 * This crow.db must belong to THIS instance (the same rule the other owner CLIs use): under
 * CROW_HOME, or this instance's own data dir. Otherwise the era written beside CROW_HOME's key would
 * decide another instance's rows.
 * @returns {string|null} why not, or null when it belongs
 */
export function dbBelongsToHome(dbFile, crowHome, env = process.env) {
  let db;
  let home;
  try { db = realpathSync(dbFile); home = realpathSync(crowHome); } catch { return "crow.db or CROW_HOME cannot be resolved"; }
  if (db.startsWith(home + sep)) return null;
  try {
    if (db === realpathSync(join(resolveInstanceDataDir(env), "crow.db"))) return null;
  } catch { /* falls through */ }
  return `crow.db (${db}) is not under CROW_HOME (${home}) nor this instance's data dir; set CROW_HOME and CROW_DB_PATH for the same instance`;
}

function dbPath(env = process.env) {
  if (env.CROW_DB_PATH) return env.CROW_DB_PATH;
  return join(resolveInstanceDataDir(env), "crow.db");
}

/**
 * Every published+public post that is NOT served by a verified seal as it stands now — the HELD posts.
 * A withdrawn entry, an entry whose row changed after publishing, an entry whose MAC does not verify and
 * an unsealed row all count. Era-independent: this is the set the seal refuses once the era is
 * `converted`.
 * @returns {Array<{id: number, title: string, reason: string}>}
 */
export function unsealedPublicPosts(dbFile) {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(
      `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts WHERE status = 'published' AND visibility = 'public' ORDER BY id`,
    ).all();
    const out = [];
    for (const row of rows) {
      const verdict = verifyPublicPost(row);
      if (verdict.reason === "sealed") continue;
      out.push({ id: Number(row.id), title: String(row.title ?? ""), reason: String(verdict.reason ?? "unknown") });
    }
    return out;
  } finally {
    db.close();
  }
}

/** The note `--show` prints about the public blog's SETTINGS (they are sealed separately, 116 R2). */
export const SETTINGS_NOTE =
  "note: the public blog's settings are sealed too — an install with no sealed settings serves the code"
  + " defaults (\"Crow Blog\") until the owner saves Settings → Blog.";

/** How the era record reads, for the owner. */
function eraLabel() {
  const era = readBlogPublishEraState();
  const state = era.state === "absent" ? "not set (pre-era: unsealed published posts serve)" : era.state;
  return state;
}

function printPosts(posts) {
  for (const post of posts.slice(0, SAMPLE)) {
    process.stdout.write(`  #${post.id}  "${safeText(post.title)}"  (${safeText(post.reason)})\n`);
  }
  if (posts.length > SAMPLE) process.stdout.write(`  ... and ${posts.length - SAMPLE} more\n`);
}

function main(argv) {
  const args = argv.slice(2);
  const show = args.length === 1 && args[0] === "--show";
  const convert = args.length === 1 && args[0] === "--convert";
  if (!show && !convert) return usage();

  let crowHome;
  try { crowHome = resolveCrowHome(); } catch (err) { process.stderr.write(`${err.message}\n`); return 2; }
  const path = dbPath();
  if (!existsSync(path)) { process.stderr.write("crow.db not found for this instance (set CROW_HOME / CROW_DB_PATH)\n"); return 2; }
  const mismatch = dbBelongsToHome(path, crowHome);
  if (mismatch) { process.stderr.write(`${mismatch}\n`); return 2; }

  const sealsPath = blogPublishSealsPath();
  process.stdout.write(`crow.db:    ${path}\nseals file: ${sealsPath}\nera file:   ${blogPublishEraStatePath()}\n`);

  if (show) {
    const posts = unsealedPublicPosts(path);
    process.stdout.write(`era:        ${eraLabel()}\n`);
    process.stdout.write(`unsealed published public posts: ${posts.length}\n`);
    printPosts(posts);
    if (posts.length > 0) {
      process.stdout.write("\nThese posts are not served once the era is converted. Confirm the ones that are yours"
        + ` from the Crow's Nest at ${HELD_POSTS_PATH}, or publish them again from the dashboard.\n`);
    }
    process.stdout.write(`\n${SETTINGS_NOTE}\n`);
    return 0;
  }

  // --convert: one critical section. The era is written even when posts are held (116 R4: the decision
  // is "serve only what I sealed"; the rest wait for the owner's confirmation page), and the held posts
  // are printed afterwards so the operator knows exactly what went on hold.
  let held = [];
  try {
    held = withLedgerLock(sealsPath, () => {
      const posts = unsealedPublicPosts(path);
      writeBlogPublishEraState("converted", { reason: "owner CLI: serve only sealed posts; the rest are held for confirmation" });
      return posts;
    }, { label: "the blog publish seals file", lockedCode: "BLOG_PUBLISH_SEALS_LOCKED" });
  } catch (err) {
    process.stderr.write(`not converted: ${safeText(err?.code || err?.message || err)}\n`);
    return 1;
  }

  process.stdout.write("converted: the public blog now serves only posts the owner sealed.\n");
  if (held.length > 0) {
    process.stdout.write(`held (not served until the owner confirms them): ${held.length}\n`);
    printPosts(held);
    process.stdout.write(`\nConfirm the ones that are yours from the Crow's Nest at ${HELD_POSTS_PATH}.\n`);
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main(process.argv);
}