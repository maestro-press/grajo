/**
 * The DESTINATION NAMES of a private-layer release, and nothing else.
 *
 * A release says "these private map layers may go HERE": to the report's own recipients (`email_full`), to a
 * public `/r/` link (`share_link`), to the artifact public link (`publish`), to the blog (`blog`), or to ONE
 * requester — a bot (`bot:<id>`) or a connected session (`grant:<id>`). This module is the closed enum and
 * its parsing, with NO key and NO imports, because both the host store (`private-release.js`, which holds the
 * MAC key) and the artifacts bundle (which is on a bot's load path) have to agree on what a destination is.
 *
 * A subject id is a plain token: letters, digits, `.`, `_`, `@`, `-`. Never a colon, so `bot:<id>` has exactly
 * one reading, and never a path.
 */

/** The destination whose mail carries the report itself. */
export const DEST_EMAIL_FULL = "email_full";

/** The destination whose page a reader outside Crow opens (`/r/<token>`, tier `a`/`b`). */
export const DEST_SHARE_LINK = "share_link";

/** The destination that publishes a report version at the artifact public link (`/a/<token>`). */
export const DEST_PUBLISH = "publish";

/** The destination that puts a report's dashboard in a public blog post. */
export const DEST_BLOG = "blog";

/** The two destination FAMILIES that name ONE requester (`bot:<id>`, `grant:<id>`). */
export const DEST_BOT = "bot";
export const DEST_GRANT = "grant";

/** The fixed destinations, in the order a sentence names them. */
export const FIXED_RELEASE_DESTINATIONS = Object.freeze([
  DEST_EMAIL_FULL, DEST_SHARE_LINK, DEST_PUBLISH, DEST_BLOG,
]);

/** A bot or session id is a plain token, never a path and never a second colon. */
export const SUBJECT_ID_RE = /^[A-Za-z0-9._@-]{1,80}$/;

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** The destination string for one bot (`bot:<id>`), or "" for an id this product will not write. */
export function botDestination(botId) {
  return typeof botId === "string" && SUBJECT_ID_RE.test(botId) ? `${DEST_BOT}:${botId}` : "";
}

/** The destination string for one connected session (`grant:<id>`), or "" for an unusable id. */
export function grantDestination(grantId) {
  return typeof grantId === "string" && SUBJECT_ID_RE.test(grantId) ? `${DEST_GRANT}:${grantId}` : "";
}

/**
 * The requester a `bot:`/`grant:` destination names, or null for a fixed destination or an unusable value.
 *
 * @param {*} value
 * @returns {{family: "bot"|"grant", id: string}|null}
 */
export function destinationSubject(value) {
  if (typeof value !== "string") return null;
  const cut = value.indexOf(":");
  if (cut <= 0) return null;
  const family = value.slice(0, cut);
  const id = value.slice(cut + 1);
  if (family !== DEST_BOT && family !== DEST_GRANT) return null;
  if (!SUBJECT_ID_RE.test(id)) return null;
  return { family, id };
}

/** The family of one destination: `email_full`, `share_link`, `publish`, `blog`, `bot` or `grant`. */
export function destinationFamily(value) {
  const subject = destinationSubject(value);
  if (subject) return subject.family;
  return FIXED_RELEASE_DESTINATIONS.includes(value) ? value : "";
}

/** Is this a destination this product can release? */
export function isReleaseDestination(value) {
  return FIXED_RELEASE_DESTINATIONS.includes(value) || destinationSubject(value) != null;
}

/** The requester ONE destination names, for a sentence: `{family, id}` or null. */
export function requesterOf(value) {
  return destinationSubject(value);
}