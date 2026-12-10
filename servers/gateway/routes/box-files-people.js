/**
 * Box files, phase 2b: the owner's BOX ADDRESS BOOK page —
 * `/dashboard/box-files/people` (the list), with `POST .../people/add` and `POST .../people/remove`.
 *
 * Crow assigns a Box task and writes a Box @mention only to somebody the OWNER wrote down here: the AI
 * names a person and Crow matches that string against this list (`../box-files/people.js`), so it never
 * guesses a login (R4 had a guessed first.last login bounce). The list lives in
 * `<CROW_HOME>/secrets/box-files-people.json`, never in `crow.db`, for the same reason 2a's pending
 * records do: a contained bot has `crow.db` read-write, and an entry it could add would put its own login
 * behind a name the owner trusts.
 *
 * WHEN AN ENTRY IS SAVED ITS LOGIN IS CHECKED WITH BOX (`GET /users?filter_term=…&fields=login,name`):
 *
 *   Box answers with an exact login   → saved.
 *   Box answers with no match         → REFUSED, with the approved sentence "Box does not know this
 *                                       login." Nothing is written.
 *   403 / 404 / no answer at all      → SAVED, unverified, with one log line and no new sentence: a Box
 *                                       account that is not an admin cannot list users (Box answers 403
 *                                       there), and a check Crow could not make is not proof that the
 *                                       owner's colleague does not exist. The tools still resolve the
 *                                       entry through this list; a wrong login simply never matches a
 *                                       folder collaborator at approval time, which the card reports.
 *
 * THE RAILS are 2a's approval page's, re-applied on this prefix: the dashboard session, the dashboard's
 * CSRF rail (this router is mounted after it, in `dashboard/index.js`), an explicit Tailscale-Funnel
 * refusal whatever the gateway-wide switch says, an explicit refusal of an egress-relayed socket, and
 * the owner rule (`isLocalPasswordSessionOn`).
 *
 * Every sentence is the dashboard's own i18n: the address book's `boxFiles.people.*` keys (operator
 * approved), and — for the Remove button on each row — the existing generic `common.remove`. The add
 * form's own button is the approved `boxFiles.people.add` ("Add person"), and a name or login that is
 * not one is refused with the approved `boxFiles.people.invalid` sentence, with the form drawn again.
 */
import { Router } from "express";
import { createDbClient } from "../../db.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { isLocalPasswordSessionOn } from "../dashboard/local-session.js";
import { escapeHtml } from "../dashboard/shared/components.js";
import { csrfTokenForRequest } from "../dashboard/shared/csrf.js";
import { parseCookies } from "../dashboard/auth.js";
import { SUPPORTED_LANGS, t } from "../dashboard/shared/i18n.js";
import { readSetting } from "../dashboard/settings/registry.js";
import { isRelayedSocket } from "../../shared/bot-doors.js";
import { gatewayBoxFilesClient } from "../box-files/client.js";
import { addPerson, normalLogin, readPeople, removePerson, validatePerson } from "../box-files/people.js";

/** The page. */
export const BOX_FILES_PEOPLE_PATH = "/dashboard/box-files/people";

/**
 * The page's vocabulary → i18n keys. `add` is the approved "Add person", `invalid` the approved line
 * for a name or login that cannot be an entry, and `remove` the generic `common.remove` the rest of the
 * dashboard already uses (the rows keep it). `badField` stays for the two places that are not about an
 * invalid entry — a list this Crow cannot read, and a cap or store failure.
 */
export const BOX_FILES_PEOPLE_KEYS = Object.freeze({
  title: "boxFiles.people.title",
  help: "boxFiles.people.help",
  nameLabel: "boxFiles.people.fieldsName",
  loginLabel: "boxFiles.people.fieldsLogin",
  unknownLogin: "boxFiles.people.unknownLogin",
  add: "boxFiles.people.add",
  invalid: "boxFiles.people.invalid",
  remove: "common.remove",
  badField: "skills.errorBadRequest",
  // phase 4: the one line a page that cannot be drawn answers (plain text, in the owner's language)
  pageError: "boxFiles.pageError",
});

/** One approved sentence for this page, or "" when the key has none (never a hard-coded fallback). */
export function boxPeopleText(name, lang) {
  const key = BOX_FILES_PEOPLE_KEYS[name];
  return key ? t(key, lang) : "";
}

/** The whole table, per supported language, read through the same lookup. */
export const BOX_FILES_PEOPLE_COPY = Object.freeze(Object.fromEntries(SUPPORTED_LANGS.map((lang) => [
  lang,
  Object.freeze(Object.fromEntries(Object.keys(BOX_FILES_PEOPLE_KEYS).map((name) => [name, boxPeopleText(name, lang)]))),
])));

const FUNNEL_REFUSAL_TEXT = "Forbidden: private path not reachable via Tailscale Funnel.";
const e = escapeHtml;

/** Whether this request reached Crow through Tailscale Funnel (the gateway's own marker header). */
function funneledRequest(req) {
  return Boolean(req?.headers?.["tailscale-funnel-request"]);
}

/**
 * Check one login with Box, as the page does when an entry is saved.
 *
 * Answers `{verdict: "match"|"unknown"|"unverified", reason}`. Only a REAL answer from Box's own user
 * list decides `match` or `unknown`; a refusal (403 — a non-admin account cannot list users — or 404), a
 * transport failure and an unreadable body are all `unverified`, which saves the entry and says so in one
 * log line. Nothing from Box's answer is kept beyond the comparison.
 *
 * @param {{client: object, login: string}} args
 * @returns {Promise<{verdict: string, reason: string|null}>}
 */
export async function checkLoginWithBox({ client, login } = {}) {
  const wanted = normalLogin(login);
  if (!wanted) return { verdict: "unverified", reason: "shape" };
  let response;
  try {
    response = await client.boxFetch(
      `/users?filter_term=${encodeURIComponent(wanted)}&fields=login,name`,
      { method: "GET", headers: { accept: "application/json" } },
    );
  } catch (err) {
    return { verdict: "unverified", reason: (err && typeof err.code === "string" && err.code) || "request_failed" };
  }
  if (!response || !response.ok) {
    return { verdict: "unverified", reason: `status ${response ? Number(response.status) || 0 : 0}` };
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    return { verdict: "unverified", reason: "body" };
  }
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const exact = entries.some((entry) => String(entry?.login || "").trim().toLowerCase() === wanted);
  return exact ? { verdict: "match", reason: null } : { verdict: "unknown", reason: null };
}

const CSS = `
:root { --bg:#f7f6f3; --card:#fff; --sky:#eef1f3; --ink:#22303a; --dim:#5d6d78; --teal:#0e6b62; --line:#dde4e8; --warn:#8a5300; --warn-soft:#fbefd6; }
@media (prefers-color-scheme: dark) { :root { --bg:#161615; --card:#1b242b; --sky:#131a1f; --ink:#e4ebef; --dim:#8fa0ab; --teal:#4fbdb0; --line:#2a353d; --warn:#f0b955; --warn-soft:#3a2d12; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 20px 14px 40px; display:grid; gap:14px; }
h1 { font-size:1.35rem; margin:0; }
.help { margin:0; color:var(--dim); }
.card { background:var(--sky); border:1px solid var(--line); border-radius:12px; padding:14px; display:grid; gap:10px; min-width:0; }
.field { display:grid; gap:4px; }
.field label { font-size:.85rem; color:var(--dim); }
.field input { width:100%; min-height:44px; font-size:16px; padding:10px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--ink); }
.field input[aria-invalid="true"] { border-color:var(--warn); }
button { min-height:44px; padding:10px 14px; font:inherit; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--ink); cursor:pointer; }
button.primary { background:var(--teal); border-color:var(--teal); color:#fff; }
.status { border-radius:8px; padding:10px; }
.status.bad { background:var(--warn-soft); color:var(--warn); }
.people { list-style:none; margin:0; padding:0; display:grid; gap:8px; }
.person { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 12px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; justify-content:space-between; }
.who { display:grid; gap:2px; min-width:0; }
.pname { font-weight:600; overflow-wrap:anywhere; }
.plogin { font-size:13px; color:var(--dim); overflow-wrap:anywhere; }
.empty { color:var(--dim); }
`;

/** The page's own language: the dashboard setting, else the login pages' cookie, else English. */
async function pageLang(db, req) {
  let lang = null;
  try { lang = await readSetting(db, "language"); } catch { /* no settings table: the cookie decides */ }
  if (!SUPPORTED_LANGS.includes(lang)) lang = parseCookies(req).crow_lang;
  return SUPPORTED_LANGS.includes(lang) ? lang : "en";
}

/** One entry: the owner's name, the login, and a Remove button that names the login it removes. */
function personRow(person, { lang, csrf }) {
  const c = (name) => boxPeopleText(name, lang);
  return `<li class="person">
<div class="who"><span class="pname">${e(person.name)}</span><span class="plogin">${e(person.login)}</span></div>
<form method="post" action="${e(BOX_FILES_PEOPLE_PATH)}/remove" style="display:inline">
<input type="hidden" name="_csrf" value="${e(csrf)}">
<input type="hidden" name="login" value="${e(person.login)}">
<button type="submit">${e(c("remove"))}</button>
</form>
</li>`;
}

/** The add form: the two approved field labels, and the approved "Add person" button. */
function addForm({ lang, csrf, name = "", login = "", invalid = null }) {
  const c = (name_) => boxPeopleText(name_, lang);
  const mark = (field) => (invalid === field ? ' aria-invalid="true"' : "");
  return `<section class="card">
<form method="post" action="${e(BOX_FILES_PEOPLE_PATH)}/add">
<input type="hidden" name="_csrf" value="${e(csrf)}">
<div class="field"><label for="box-person-name">${e(c("nameLabel"))}</label>
<input id="box-person-name" name="name" autocomplete="off" value="${e(name)}"${mark("name")}></div>
<div class="field"><label for="box-person-login">${e(c("loginLabel"))}</label>
<input id="box-person-login" name="login" type="email" autocomplete="off" spellcheck="false" value="${e(login)}"${mark("login")}></div>
<button class="primary" type="submit">${e(c("add"))}</button>
</form>
</section>`;
}

function page(lang, body) {
  const title = boxPeopleText("title", lang);
  return `<!doctype html>
<html lang="${lang === "es" ? "es" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${e(title)}</title>
<style>${CSS}</style>
</head>
<body><main>
<h1>${e(title)}</h1>
${body}
</main></body></html>`;
}

/**
 * The router.
 *
 * @param {Function} dashboardAuth the dashboard's auth middleware (re-applied on this prefix)
 * @param {object} [deps]
 * @param {Function} [deps.openDb] this request's crow.db client (the owner rule's own reader)
 * @param {Function} [deps.ownerCheck] the owner rule (`isLocalPasswordSessionOn`)
 * @param {object} [deps.client] the Box client (the process-wide one by default)
 * @param {string|(() => string)} [deps.crowHome] this instance's home
 * @param {{warn: Function, error: Function}} [deps.log]
 * @returns {import("express").Router}
 */
export function boxFilesPeopleRouter(dashboardAuth, deps = {}) {
  const router = Router();
  const openDb = typeof deps.openDb === "function" ? deps.openDb : () => createDbClient();
  const ownerCheck = typeof deps.ownerCheck === "function" ? deps.ownerCheck : isLocalPasswordSessionOn;
  const client = deps.client || gatewayBoxFilesClient();
  const log = deps.log || console;
  const homeOf = () => (typeof deps.crowHome === "function" ? deps.crowHome() : deps.crowHome) || resolveCrowHome();

  /** Never cached, never framed, never carrying a referrer. */
  const guardHeaders = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  };

  /** A public surface must never serve this page, whatever the gateway-wide switch says. */
  const funnelGuard = (req, res, next) => {
    if (funneledRequest(req)) return res.status(403).type("text/plain").send(FUNNEL_REFUSAL_TEXT);
    next();
  };

  /** A socket the egress relay opened is a contained bot: never the owner, whatever it presents. */
  const relayedGuard = (req, res, next) => {
    if (isRelayedSocket(req.socket)) return res.status(403).type("text/plain").send("Forbidden: not reachable from a contained bot.");
    next();
  };

  /** The owner: this machine's own password session, read once per request with its own client. */
  const ownerGuard = async (req, res, next) => {
    const db = openDb();
    try {
      let owner = false;
      try { owner = (await ownerCheck(db, req)) === true; } catch { owner = false; }
      if (!owner) {
        // The approved owner-only line, in the owner's language (Crow's existing `fixit.flash` key).
        let lang = "en";
        try { lang = await pageLang(db, req); } catch { /* the cookie decides, or English */ }
        return res.status(403).type("text/plain").send(t("fixit.flash.ownerOnly", lang));
      }
      return next();
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  };

  router.use(BOX_FILES_PEOPLE_PATH, dashboardAuth);
  router.use(BOX_FILES_PEOPLE_PATH, guardHeaders);
  router.use(BOX_FILES_PEOPLE_PATH, funnelGuard);
  router.use(BOX_FILES_PEOPLE_PATH, relayedGuard);
  router.use(BOX_FILES_PEOPLE_PATH, ownerGuard);

  /**
   * The page: the list, the add form, and — when a save was refused — the one sentence that says why.
   * `notice` is a key of `BOX_FILES_PEOPLE_KEYS` (or null), never a string from the wire.
   */
  async function sendPage(req, res, { statusCode = 200, notice = null, values = {}, invalid = null } = {}) {
    const db = openDb();
    let lang = "en";
    try {
      lang = await pageLang(db, req);
      const c = (name) => boxPeopleText(name, lang);
      const listed = readPeople({ crowHome: homeOf() });
      const csrf = csrfTokenForRequest(req);
      const noticeHtml = notice ? `<div class="status bad" role="status">${e(c(notice))}</div>` : "";
      // An address book that cannot be read is shown as such (the list is never half-shown), and no
      // entry of it is used: `readPeople` answers `ok: false` for a file this Crow cannot trust.
      let list = "";
      if (!listed.ok) {
        list = `<ul class="people"><li class="empty">${e(c("badField"))}</li></ul>`;
      } else if (listed.people.length > 0) {
        list = `<ul class="people">${listed.people.map((person) => personRow(person, { lang, csrf })).join("\n")}</ul>`;
      }
      const html = page(lang, `<p class="help">${e(c("help"))}</p>
${noticeHtml}
${addForm({ lang, csrf, name: values.name || "", login: values.login || "", invalid })}
${list}`);
      res.status(statusCode).type("html").send(html);
    } catch (err) {
      log.warn(`[box-files] the address book page could not be drawn (${(err && err.code) || "error"})`);
      if (!res.headersSent) res.status(500).type("text/plain").send(boxPeopleText("pageError", lang));
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  }

  /* --------------------------------------------------------------------- list */

  router.get(BOX_FILES_PEOPLE_PATH, async (req, res) => {
    await sendPage(req, res);
  });

  /* ---------------------------------------------------------------------- add */

  router.post(`${BOX_FILES_PEOPLE_PATH}/add`, async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const login = typeof req.body?.login === "string" ? req.body.login : "";
    const checked = validatePerson({ name, login });
    if (!checked.person) {
      // Not a name, not a login: nothing is saved, and the form comes back marked with the approved
      // sentence for exactly this.
      const invalid = checked.error === "login" ? "login" : "name";
      return sendPage(req, res, { statusCode: 400, notice: "invalid", values: { name, login }, invalid });
    }

    // THE LOGIN IS CHECKED WITH BOX when the entry is saved. A Box answer with no exact match refuses the
    // save; a Box answer Crow could not get (403 for a non-admin account, 404, no answer) saves it
    // unverified — one log line, no new owner text.
    const checkedLogin = await checkLoginWithBox({ client, login: checked.person.login });
    if (checkedLogin.verdict === "unknown") {
      return sendPage(req, res, {
        statusCode: 400,
        notice: "unknownLogin",
        values: { name: checked.person.name, login: checked.person.login },
        invalid: "login",
      });
    }
    if (checkedLogin.verdict !== "match") {
      log.warn(`[box-files] the login of a new Box person could not be checked with Box (${checkedLogin.reason || "error"}); it is saved unverified`);
    }

    const added = await addPerson({ crowHome: homeOf(), name: checked.person.name, login: checked.person.login });
    if (!added.ok) {
      // A cap or a store failure is not a sentence the owner has: the fields stay filled and the status
      // is the generic "a field was invalid" line rather than a new one invented here.
      log.warn(`[box-files] a Box person could not be saved (${added.code || "error"})`);
      return sendPage(req, res, {
        statusCode: added.code === "cap" ? 409 : 500,
        notice: "badField",
        values: { name: checked.person.name, login: checked.person.login },
      });
    }
    return res.redirect(303, BOX_FILES_PEOPLE_PATH);
  });

  /* ------------------------------------------------------------------- remove */

  router.post(`${BOX_FILES_PEOPLE_PATH}/remove`, async (req, res) => {
    const login = typeof req.body?.login === "string" ? normalLogin(req.body.login) : null;
    if (!login) return res.redirect(303, BOX_FILES_PEOPLE_PATH);
    const removed = await removePerson({ crowHome: homeOf(), login });
    if (!removed.ok) log.warn(`[box-files] a Box person could not be removed (${removed.reason || "error"})`);
    return res.redirect(303, BOX_FILES_PEOPLE_PATH);
  });

  return router;
}

export default boxFilesPeopleRouter;