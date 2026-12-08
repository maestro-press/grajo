/**
 * The public-link listener's sandbox CSP, as ONE frozen value, so "is this address the listener?" can be
 * answered by comparison instead of by a guess.
 *
 * WHY IT IS ITS OWN MODULE, AND WHY IT IMPORTS NOTHING: the value has to be true of the listener process
 * (`scripts/artifact-public/server.mjs`, which sends it on every response) and readable by the gateway's
 * Check (`servers/gateway/reports/public-link-check.js`, which decides whether a front DOES reach only
 * that listener). A shared module is the only way the two cannot drift, so it holds no code, no imports
 * and no state — just the strings.
 *
 * THE LISTENER ITSELF DOES NOT IMPORT THIS FILE: it is the one process the public front door reaches, and
 * it is pinned to `node:` built-ins only (a test reads its source and refuses any other specifier). Its
 * `BASE_CSP` / `FORM_CSP` literals therefore stay where they are, and a test pins them equal to these —
 * changing either one without the other turns that test red.
 *
 * The difference between the two is the comment page and nothing else: `allow-forms` and
 * `form-action 'self'` are added only for a page the door says carries a comment form.
 */

/** The CSP every listener response carries (its 404 pages, its 429/503 pages, a report page). */
export const PUBLIC_LISTENER_CSP =
  "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

/** The one relaxation: the comment page's own CSP, when the door says `form: true`. */
export const PUBLIC_LISTENER_FORM_CSP =
  "sandbox allow-popups allow-popups-to-escape-sandbox allow-forms; default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self'";