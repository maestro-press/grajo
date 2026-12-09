/**
 * Box files, phase 2a: the owner's approval page — `/dashboard/box-files/pending` (the list) and
 * `/dashboard/box-files/pending/<id>` (one card), with `POST .../approve` and `POST .../discard`.
 *
 * A Box write an AI turn asked for is only STAGED (`../box-files/mcp.js` never calls Box). It happens
 * when the OWNER approves it here:
 *
 *   - the record is CLAIMED before anything else (`claimPendingRecord`): one request, one approval, so
 *     a double click (or two gateways on one home) cannot write Box twice. The claim is released when
 *     nothing was written, and KEPT when a settle could not be recorded (never approvable again); a
 *     claim whose HOLDER IS GONE is recovered when the card is opened — the request is settled "check
 *     in Box" (its write may have landed), never "failed" — while a LIVE holder's claim is untouched;
 *   - the record is re-read and its SEAL verified, and the staged `.bin` is re-hashed against the
 *     sealed `sha256`, so approve acts on exactly the sealed bytes (`../box-files/approve.js`);
 *   - the names on the card are read from Box BY ID at display and again at approve; only a new file's
 *     or a new folder's own name is the AI's, and it is shown with control/bidi/zero-width characters
 *     escaped;
 *   - the root folder, a lock held by someone else, an unrecorded Box-side change (until "Replace
 *     anyway") and the same sha1 are all refused before any upload;
 *   - the outcome shown is the READ-BACK's: "Done", or "check in Box" when what Crow read differs. It
 *     comes from the settled record, never from a query string, so a crafted URL cannot claim success.
 *
 * THE RAILS are phase 1's setup page's, re-applied on this prefix: the dashboard session, the
 * dashboard's CSRF rail (this router is mounted after it, in `dashboard/index.js`), an explicit
 * Tailscale-Funnel refusal whatever the gateway-wide switch says, an explicit refusal of an
 * egress-relayed socket, and the owner rule (`isLocalPasswordSessionOn`).
 *
 * Every sentence is the dashboard's own i18n (`boxFiles.*`, including the failure reasons), rendered in
 * the owner's language; the exported `BOX_PENDING_FAILURE_TEXT` constants (`../box-files/approve.js`)
 * are the same lines in English, for callers and log lines.
 */
import { Router } from "express";
import { createDbClient } from "../../db.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { isLocalPasswordSessionOn } from "../dashboard/local-session.js";
import { escapeHtml } from "../dashboard/shared/components.js";
import { csrfTokenForRequest } from "../dashboard/shared/csrf.js";
import { parseCookies } from "../dashboard/auth.js";
import { SUPPORTED_LANGS, t, fill } from "../dashboard/shared/i18n.js";
import { readSetting } from "../dashboard/settings/registry.js";
import { isRelayedSocket } from "../../shared/bot-doors.js";
import { gatewayBoxFilesClient } from "../box-files/client.js";
import {
  BOX_PENDING_CLAIM_REFUSED_KEY, BOX_PENDING_REVIEW_PATH, claimPendingRecord, discardPendingRecord,
  listPendingRecords, readPendingRecord, readPendingWrite, recoverPendingClaim, releasePendingClaim,
  settlePendingRecord,
} from "../box-files/pending-store.js";
import {
  BOX_PENDING_FAILURE_CODES, approvePendingWrite, boxPendingFailureText, describePendingRecord,
} from "../box-files/approve.js";

/** The list page; one card is `<this>/<id>`. */
export const BOX_FILES_PENDING_PATH = BOX_PENDING_REVIEW_PATH;
/** A staged request's id: 128 bits, hex. */
export const BOX_PENDING_ID_RE = /^[0-9a-f]{32}$/;

/** The page's vocabulary → the approved i18n keys. */
export const BOX_FILES_PENDING_KEYS = Object.freeze({
  title: "boxFiles.title",
  cardUpload: "boxFiles.cardUpload",
  cardNewVersion: "boxFiles.cardNewVersion",
  cardFolder: "boxFiles.cardFolder",
  cardCopy: "boxFiles.cardCopy",
  approve: "boxFiles.approve",
  notNow: "boxFiles.notNow",
  replaceAnyway: "boxFiles.replaceAnyway",
  done: "boxFiles.done",
  checkInBox: "boxFiles.checkInBox",
  locked: "boxFiles.locked",
  unrecordedChange: "boxFiles.unrecordedChange",
  noChange: "boxFiles.noChange",
});

/** One approved sentence, or "" when the key has none (never a hard-coded fallback). */
export function boxPendingText(name, lang) {
  const key = BOX_FILES_PENDING_KEYS[name];
  return key ? t(key, lang) : "";
}

/** The whole table, per supported language, read through the same lookup. */
export const BOX_FILES_PENDING_COPY = Object.freeze(Object.fromEntries(SUPPORTED_LANGS.map((lang) => [
  lang,
  Object.freeze(Object.fromEntries(Object.keys(BOX_FILES_PENDING_KEYS).map((name) => [name, boxPendingText(name, lang)]))),
])));

const FUNNEL_REFUSAL_TEXT = "Forbidden: private path not reachable via Tailscale Funnel.";

const e = escapeHtml;

/** Whether this request reached Crow through Tailscale Funnel (the gateway's own marker header). */
function funneledRequest(req) {
  return Boolean(req?.headers?.["tailscale-funnel-request"]);
}

const CSS = `
:root { --bg:#f7f6f3; --card:#fff; --sky:#eef1f3; --ink:#22303a; --dim:#5d6d78; --teal:#0e6b62; --line:#dde4e8; --warn:#8a5300; --warn-soft:#fbefd6; }
@media (prefers-color-scheme: dark) { :root { --bg:#161615; --card:#1b242b; --sky:#131a1f; --ink:#e4ebef; --dim:#8fa0ab; --teal:#4fbdb0; --line:#2a353d; --warn:#f0b955; --warn-soft:#3a2d12; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 20px 14px 40px; display:grid; gap:14px; }
h1 { font-size:1.35rem; margin:0; }
.card { background:var(--sky); border:1px solid var(--line); border-radius:12px; padding:14px; display:grid; gap:10px; min-width:0; }
.sentence { margin:0; overflow-wrap:anywhere; }
.meta { font-size:13px; color:var(--dim); overflow-wrap:anywhere; }
.warn { font-size:13px; color:var(--warn); background:var(--warn-soft); border-radius:6px; padding:6px 8px; }
.status { border-radius:8px; padding:10px; }
.status.ok { background:#e6f4f1; color:#0e6b62; }
.status.bad { background:var(--warn-soft); color:var(--warn); }
@media (prefers-color-scheme: dark) { .status.ok { background:#12312d; color:#8fe0d3; } }
.actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
button, a.open { min-height:44px; padding:10px 14px; font:inherit; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--ink); cursor:pointer; display:inline-flex; align-items:center; justify-content:center; text-decoration:none; }
button.primary { background:var(--teal); border-color:var(--teal); color:#fff; }
button:disabled { opacity:.55; cursor:default; }
`;

/** The page's own language: the dashboard setting, else the login pages' cookie, else English. */
async function pageLang(db, req) {
  let lang = null;
  try { lang = await readSetting(db, "language"); } catch { /* no settings table: the cookie decides */ }
  if (!SUPPORTED_LANGS.includes(lang)) lang = parseCookies(req).crow_lang;
  return SUPPORTED_LANGS.includes(lang) ? lang : "en";
}

const folderLabel = (desc) => desc?.folder?.path || desc?.folder?.name || null;

/** The sentence a request is shown with. `{file}` and `{folder}` come from Box wherever Box knows them. */
function sentenceOf(record, desc, lang) {
  const c = (name) => boxPendingText(name, lang);
  // A settled request has no live Box read; the name it recorded when it settled is the one to show.
  const file = desc?.file?.name || desc?.stagedName || record.result?.file || "";
  if (!file && record.state !== "open") return "";
  if (record.op === "upload") {
    return fill(c("cardUpload"), {
      file,
      folder: folderLabel(desc) || `#${record.target.parent_id}`,
    });
  }
  if (record.op === "new_version") {
    return fill(c("cardNewVersion"), { file });
  }
  if (record.op === "create_folder") {
    return fill(c("cardFolder"), {
      name: file,
      folder: folderLabel(desc) || `#${record.target.parent_id}`,
    });
  }
  return fill(c("cardCopy"), {
    file,
    folder: folderLabel(desc) || `#${record.target.parent_id}`,
  });
}

/** The fixed line for a settled outcome, in the owner's language. `done`, `check in Box`, `locked`,
 *  `no change` and `unrecorded change` have their own approved keys; every other reason is one of the
 *  approved `boxFiles.failure.*` lines (and the unknown person in a lock line is `boxFiles.unknownPerson`). */
function outcomeOf(record, lang) {
  const c = (name) => boxPendingText(name, lang);
  const failure = (name) => boxPendingFailureText(name, lang);
  const code = record.result?.code || null;
  const file = record.result?.file || "";
  if (record.state === "done" || code === "done") return { kind: "ok", text: c("done") };
  if (record.state === "check_in_box" || code === "read_back") return { kind: "bad", text: c("checkInBox") };
  if (code === "locked") {
    return { kind: "bad", text: fill(c("locked"), { file, name: record.result?.name || failure("unknown_person") }) };
  }
  if (code === "no_change") return { kind: "bad", text: c("noChange") };
  if (code === "unrecorded_change") return { kind: "bad", text: fill(c("unrecordedChange"), { file }) };
  if (record.state === "expired" || code === "expired") return { kind: "bad", text: failure("expired") };
  if (code && BOX_PENDING_FAILURE_CODES.includes(code)) return { kind: "bad", text: failure(code) };
  return { kind: "bad", text: failure("read_back") };
}

/** The version/sha1/who line, for a new version (from Box, never from the request). */
function metaOf(record, desc) {
  if (record.op !== "new_version" || !desc?.file) return "";
  const parts = [];
  if (desc.file.version !== null && desc.file.version !== undefined) parts.push(`v${escapeHtml(String(desc.file.version))}`);
  if (desc.file.sha1) parts.push(`sha1 ${escapeHtml(String(desc.file.sha1).slice(0, 12))}`);
  if (desc.file.modifiedBy) parts.push(escapeHtml(desc.file.modifiedBy));
  return parts.length ? `<div class="meta">${parts.join(" · ")}</div>` : "";
}

/** One request's card markup: the sentence, the Box-derived detail, the state, and the buttons. */
function cardHtml(record, { desc, lang, csrf, blocked = false, showActions = true }) {
  const c = (name) => boxPendingText(name, lang);
  const action = `${BOX_FILES_PENDING_PATH}/${record.id}`;
  const hidden = `<input type="hidden" name="_csrf" value="${e(csrf)}">`;
  const status = record.state === "open" ? "" : outcomeOf(record, lang);
  const statusHtml = status ? `<div class="status ${status.kind}" role="status">${e(status.text)}</div>` : "";
  const sentence = sentenceOf(record, desc, lang);
  const warning = blocked
    ? `<div class="warn">${e(fill(c("unrecordedChange"), { file: desc?.file?.name || record.result?.file || "" }))}</div>`
    : "";
  // "Replace anyway" answers the card the owner is LOOKING at: the version id it shows rides along in a
  // hidden field, and the server accepts the answer only for that exact Box state.
  const shownVersionId = record.op === "new_version" && desc?.file?.versionId
    ? String(desc.file.versionId)
    : null;
  let buttons = "";
  if (record.state === "open" && showActions) {
    buttons = `<div class="actions">
<form method="post" action="${e(action)}/approve" style="display:inline">${hidden}<button class="primary" type="submit"${blocked ? " disabled" : ""}>${e(c("approve"))}</button></form>
${blocked ? `<form method="post" action="${e(action)}/approve" style="display:inline">${hidden}<input type="hidden" name="replace_anyway" value="1">${shownVersionId ? `<input type="hidden" name="shown_version_id" value="${e(shownVersionId)}">` : ""}<button type="submit">${e(c("replaceAnyway"))}</button></form>` : ""}
<form method="post" action="${e(action)}/discard" style="display:inline">${hidden}<button type="submit">${e(c("notNow"))}</button></form>
</div>`;
  }
  return `<section class="card">
${sentence ? `<div class="sentence">${e(sentence)}</div>` : ""}
${metaOf(record, desc)}
${warning}
${statusHtml}
${buttons}
</section>`;
}

function page(lang, body) {
  const title = boxPendingText("title", lang);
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
 * @param {number|(() => number)} [deps.now] clock seam
 * @param {Function} [deps.notify] the bell seam for staging (tests)
 * @param {{warn: Function, error: Function}} [deps.log]
 * @returns {import("express").Router}
 */
export function boxFilesPendingRouter(dashboardAuth, deps = {}) {
  const router = Router();
  const openDb = typeof deps.openDb === "function" ? deps.openDb : () => createDbClient();
  const ownerCheck = typeof deps.ownerCheck === "function" ? deps.ownerCheck : isLocalPasswordSessionOn;
  const client = deps.client || gatewayBoxFilesClient();
  const log = deps.log || console;
  const homeOf = () => (typeof deps.crowHome === "function" ? deps.crowHome() : deps.crowHome) || resolveCrowHome();
  const nowOf = () => (typeof deps.now === "function" ? deps.now() : deps.now);

  /** Never cached, never framed, never carrying a referrer. */
  const guardHeaders = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  };

  /** A public surface must never serve an approval page, whatever the gateway-wide switch says. */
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

  router.use(BOX_FILES_PENDING_PATH, dashboardAuth);
  router.use(BOX_FILES_PENDING_PATH, guardHeaders);
  router.use(BOX_FILES_PENDING_PATH, funnelGuard);
  router.use(BOX_FILES_PENDING_PATH, relayedGuard);
  router.use(BOX_FILES_PENDING_PATH, ownerGuard);

  const send = (res, statusCode, lang, body) => res.status(statusCode).type("html").send(page(lang, body));
  const notFound = (res, lang) => send(res, 404, lang, `<div class="card"><div class="status bad">${e(boxPendingFailureText("missing", lang))}</div></div>`);

  /** One request's card, with whatever Box says about it right now. */
  async function cardFor(record, { lang, csrf, blocked = false }) {
    const desc = record.state === "open" ? await describePendingRecord({ record, client }) : null;
    const isBlocked = blocked || Boolean(desc?.ok && desc.unrecorded);
    return cardHtml(record, { desc: desc?.ok ? desc : null, lang, csrf, blocked: isBlocked });
  }

  /* --------------------------------------------------------------------- the list */

  router.get(BOX_FILES_PENDING_PATH, async (req, res) => {
    let lang = "en";
    const db = openDb();
    try {
      lang = await pageLang(db, req);
      const listed = listPendingRecords({ crowHome: homeOf(), now: nowOf() });
      if (!listed.ok) return send(res, 500, lang, `<div class="status bad">${e(boxPendingFailureText("store", lang))}</div>`);
      const csrf = csrfTokenForRequest(req);
      const cards = [];
      for (const record of listed.records) cards.push(await cardFor(record, { lang, csrf }));
      return send(res, 200, lang, cards.join("\n"));
    } catch (err) {
      log.warn(`[box-files] the approval list could not be drawn (${(err && err.code) || "error"})`);
      if (!res.headersSent) return send(res, 500, lang, `<div class="status bad">${e(boxPendingFailureText("store", lang))}</div>`);
      return undefined;
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  /* ----------------------------------------------------------------- one request */

  router.get(`${BOX_FILES_PENDING_PATH}/:id`, async (req, res) => {
    let lang = "en";
    const db = openDb();
    try {
      lang = await pageLang(db, req);
      const id = String(req.params.id);
      if (!BOX_PENDING_ID_RE.test(id)) return notFound(res, lang);
      // A claim left by a process that is GONE is recovered when the card is OPENED: its write may have
      // landed, so the request is settled "check in Box" (never "failed") and the claim is released.
      // A LIVE holder's claim is never touched.
      await recoverPendingClaim({ crowHome: homeOf(), id, now: nowOf() });
      const read = readPendingRecord({ crowHome: homeOf(), id });
      if (!read.ok) return notFound(res, lang);
      const card = await cardFor(read.record, { lang, csrf: csrfTokenForRequest(req) });
      return send(res, 200, lang, card);
    } catch (err) {
      log.warn(`[box-files] the approval card could not be drawn (${(err && err.code) || "error"})`);
      if (!res.headersSent) return send(res, 500, lang, `<div class="status bad">${e(boxPendingFailureText("store", lang))}</div>`);
      return undefined;
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  /* --------------------------------------------------------------------- approve */

  router.post(`${BOX_FILES_PENDING_PATH}/:id/approve`, async (req, res) => {
    const db = openDb();
    let lang = "en";
    try {
      lang = await pageLang(db, req);
    } catch { /* the cookie decides, or English */ } finally {
      try { db.close(); } catch { /* already closed */ }
    }
    const id = String(req.params.id);
    const cardUrl = `${BOX_FILES_PENDING_PATH}/${id}`;
    if (!BOX_PENDING_ID_RE.test(id)) return notFound(res, lang);

    // THE CLAIM, BEFORE ANY BOX CALL: one request, one approval. A second click — in this process or in
    // another gateway on the same home — is refused in fixed words instead of writing Box twice.
    const claim = claimPendingRecord({ crowHome: homeOf(), id });
    if (!claim.ok) {
      if (claim.reason === "claimed") {
        return send(res, 409, lang, `<div class="card"><div class="status bad">${e(t(BOX_PENDING_CLAIM_REFUSED_KEY, lang))}</div></div>`);
      }
      if (claim.reason === "not_found") return notFound(res, lang);
      if (claim.reason === "not_open") return res.redirect(303, cardUrl);
      log.warn(`[box-files] the request could not be claimed (${claim.reason || "error"}); nothing was sent`);
      return send(res, 500, lang, `<div class="status bad">${e(boxPendingFailureText("store", lang))}</div>`);
    }

    // THE SEAL AND THE BYTES: what is approved is exactly what was sealed.
    const read = readPendingWrite({ crowHome: homeOf(), id, now: nowOf() });
    if (!read.ok) {
      // A request that could not be verified is settled as failed, so the owner is TOLD (and Box is
      // never called). A request that is simply not there answers 404.
      if (read.reason === "not_found") {
        releasePendingClaim({ crowHome: homeOf(), id, token: claim.token });
        return notFound(res, lang);
      }
      // A SETTLED request is never rewritten by a late second approve: its outcome already stands (a
      // `done` stays done), so the claim goes back and the card is shown as it is.
      if (read.record && read.record.state !== "open") {
        releasePendingClaim({ crowHome: homeOf(), id, token: claim.token });
        return res.redirect(303, cardUrl);
      }
      const settled = await settlePendingRecord({ crowHome: homeOf(), id, state: "failed", code: read.reason, now: nowOf(), claim: claim.token });
      if (!settled.ok) log.warn(`[box-files] the outcome could not be recorded (${settled.reason || "error"}); the request stays claimed`);
      return res.redirect(303, cardUrl);
    }
    const record = read.record;
    if (record.state !== "open") {
      releasePendingClaim({ crowHome: homeOf(), id, token: claim.token });
      return res.redirect(303, cardUrl);
    }

    const replaceAnyway = String(req.body?.replace_anyway ?? "") === "1";
    const shownVersionId = typeof req.body?.shown_version_id === "string" ? req.body.shown_version_id : null;
    const outcome = await approvePendingWrite({
      record,
      bytes: read.bytes,
      client,
      crowHome: homeOf(),
      replaceAnyway,
      shownVersionId,
      now: nowOf(),
    });

    if (outcome.state === "open") {
      // Nothing was written: the claim goes back, and the card comes back with the reason and the
      // "Replace anyway" button for the state it now shows.
      releasePendingClaim({ crowHome: homeOf(), id, token: claim.token });
      const card = await cardFor(record, { lang, csrf: csrfTokenForRequest(req), blocked: true });
      return send(res, 409, lang, card);
    }

    const settled = await settlePendingRecord({
      crowHome: homeOf(),
      id,
      state: outcome.state,
      code: outcome.code,
      file: outcome.file ?? null,
      name: outcome.name ?? null,
      now: nowOf(),
      claim: claim.token,
    });
    // A settle that cannot be written KEEPS the claim, so the request can never be approved again; the
    // owner sees it on the card and the operator sees this line.
    if (!settled.ok) log.warn(`[box-files] the outcome could not be recorded (${settled.reason || "error"}); the request stays claimed`);
    return res.redirect(303, cardUrl);
  });

  /* --------------------------------------------------------------------- discard */

  router.post(`${BOX_FILES_PENDING_PATH}/:id/discard`, async (req, res) => {
    const id = String(req.params.id);
    let lang = "en";
    {
      const db = openDb();
      try { lang = await pageLang(db, req); } catch { /* the cookie decides, or English */ } finally {
        try { db.close(); } catch { /* already closed */ }
      }
    }
    if (!BOX_PENDING_ID_RE.test(id)) return notFound(res, lang);
    const removed = await discardPendingRecord({ crowHome: homeOf(), id });
    if (!removed.ok) {
      // An approval is handling it: the request may not be thrown away underneath it.
      if (removed.reason === "claimed") {
        return send(res, 409, lang, `<div class="card"><div class="status bad">${e(t(BOX_PENDING_CLAIM_REFUSED_KEY, lang))}</div></div>`);
      }
      log.warn(`[box-files] a staged request could not be discarded (${removed.reason || "error"})`);
    }
    return res.redirect(303, BOX_FILES_PENDING_PATH);
  });

  return router;
}

export default boxFilesPendingRouter;