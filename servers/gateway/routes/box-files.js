/**
 * Box files: the Dashboard → Services → Box setup page and its four writes.
 *
 *   GET  /dashboard/box-files                       the page (guided steps, redirect URI, Connect/Disconnect)
 *   POST /dashboard/box-files/credentials           save the app's client id and secret
 *   POST /dashboard/box-files/connect               start the sign-in (PKCE, same-host rule)
 *   GET  /dashboard/box-files/oauth/callback        Box sends the browser back here
 *   POST /dashboard/box-files/disconnect            delete the credential, then ask Box to revoke it
 *
 * THE PAGE IS A GUIDE (phase 2c): five numbered steps through Box's own Developer Console, each
 * with a "What you should see:" line, the two values the owner must hand to Box (the redirect URI,
 * and afterwards the saved Client ID for a managed organisation) beside a Copy button, and the
 * phase-1 credentials form and Connect button where the guide says they belong. Its copy is the
 * approved `boxFiles.guide.*` table (the i18n file), `**bold**` markers rendered as <strong>.
 *
 * THE RAILS ARE CROW MAIL'S, copied in the same order: this router is mounted inside the dashboard
 * router, after `dashboardAuth` and after the dashboard's CSRF middleware, and it re-applies the
 * parts it must not inherit from a mount's position — its own `dashboardAuth` on the prefix, the
 * no-store/referrer/frame headers, an explicit Tailscale-Funnel refusal (a provider redirect must
 * never be served from the public internet, even with `CROW_DASHBOARD_PUBLIC=true`), an explicit
 * refusal of an egress-relayed socket (a contained bot is never the owner), and the owner rule
 * (`isLocalPasswordSessionOn`: this machine's own password session, never a peer's SSO session and
 * never a request that started on this box).
 *
 * THE SIGN-IN IS THE MAIL WIZARD'S. `createFlowStore` (mail/oauth/state.js) keeps the PKCE verifier
 * and the client secret for one flow, keyed by an unguessable state token and bound to the dashboard
 * session; `take()` SPENDS the token before the code, the error parameter or anything else is read,
 * so a replay, an expired flow and another session's flow are one answer and store nothing. ONE
 * pending flow exists for the whole instance (`totalCap: 1`), so a second Connect — from any session
 * — replaces the first and invalidates its state. PKCE plus the client secret, as Box's User
 * Authentication requires.
 *
 * THE APP SAVE IS THE CLIENT'S (`client.saveCredentials`): one read-modify-write under the credential
 * file's lock, so a token rotation that lands while the owner is pasting an app is kept.
 *
 * THE REDIRECT URI AND THE HOST RULE come from the configured dashboard address
 * (`CROW_GATEWAY_URL`, never the request's own headers, and never a plain `http://localhost`): the
 * URI Box must be told is `<origin>/dashboard/box-files/oauth/callback`, and Connect refuses to
 * start unless the page is open AT that origin, naming the address to open instead.
 *
 * NOTHING HERE ECHOES A SECRET. Every value the owner pastes and every token Box issues is
 * registered with the masking recorder before anything can log them — the app's client secret and
 * the tokens that STAY on disk in the Box owner's display set AS WELL AS this instance's on-disk
 * service-hash list, while a value that is one-time or rotating (the OAuth `code`, the pair) goes to
 * the display set ONLY: a hash per sign-in would grow a file without bound and keep holding a code
 * Box has already retired. Responses carry fixed keys and fixed sentences; the page shows only
 * "saved".
 *
 * A DISCONNECT IS ONLY "DISCONNECTED" WHEN THE FILE IS GONE. `client.disconnect()` answers
 * `{deleted, revoked}`; a delete that failed (or a lock that could not be taken) is `deleted:false`
 * and Box is not asked to revoke a grant the file still holds. The page then says
 * `boxFiles.notDisconnected`, never `boxFiles.revokeOk`/`revokeFailed`.
 */
import { Router } from "express";
import { createDbClient } from "../../db.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { isLocalPasswordSessionOn } from "../dashboard/local-session.js";
import { escapeHtml } from "../dashboard/shared/components.js";
import { csrfTokenForRequest } from "../dashboard/shared/csrf.js";
import { parseCookies, sessionTokenFromRequest } from "../dashboard/auth.js";
import { SUPPORTED_LANGS, t, fill } from "../dashboard/shared/i18n.js";
import { readSetting } from "../dashboard/settings/registry.js";
import { isRelayedSocket } from "../../shared/bot-doors.js";
import { recordDisplaySecretValues, recordServiceSecretValues } from "../../shared/secret-values.js";
import { issuerSource, resolveIssuerUrl } from "../issuer-url.js";
import { gatewayListenPort } from "../listen-port.js";
import { createFlowStore } from "../mail/oauth/state.js";
import { challengeFor, newVerifier } from "../mail/oauth/pkce.js";
import { BOX_ENDPOINTS, BOX_FILES_DISPLAY_OWNER, BoxFilesError, gatewayBoxFilesClient } from "../box-files/client.js";
import { BOX_PENDING_REVIEW_PATH } from "../box-files/pending-store.js";
import { readBoxFilesSecrets } from "../box-files/secrets.js";
import { BOX_FILES_PEOPLE_PATH } from "./box-files-people.js";

/** The page. */
export const BOX_FILES_PATH = "/dashboard/box-files";
/** Where Box sends the browser back (the URI the app must be told about). */
export const BOX_FILES_CALLBACK_PATH = "/dashboard/box-files/oauth/callback";
/** The changes waiting for the owner's approval (phase 2a's page; the link below points here). */
export const BOX_FILES_PENDING_PATH = BOX_PENDING_REVIEW_PATH;

/** Every status key the page understands, as a fixed key in `?boxStatus=`. */
export const BOX_FILES_STATUS_KEYS = Object.freeze([
  "connected", "saved", "disconnected", "disconnected_no_revoke", "not_disconnected", "refused", "expired",
]);

/** Every notice key the page understands, as a fixed key in `?boxError=`. */
export const BOX_FILES_ERROR_KEYS = Object.freeze(["no_address", "wrong_address", "credentials", "missing_credentials"]);

/**
 * The page's copy, keyed by name. EVERY approved sentence lives in the dashboard's own i18n table
 * (`boxFiles.*` in servers/gateway/dashboard/shared/i18n.js, the operator-approved EN/ES, verbatim);
 * this file keeps no copy of its own — the map below is only the page's vocabulary → key, and
 * `boxFilesText` is the one lookup the page uses.
 *
 * `saved`, `credentials`, `revokeOk`, `revokeFailed` and `notDisconnected` are the page's own
 * connective words (what just happened); they say nothing about Box and carry no value.
 */
export const BOX_FILES_KEYS = Object.freeze({
  title: "boxFiles.title",
  intro: "boxFiles.intro",
  // Phase 1's three short step sentences are no longer printed: the guided page's five numbered
  // steps replaced them. These three names stay in the page's vocabulary and now name the guide's
  // step TITLES (the phase-1 tests read the page's copy through BOX_FILES_COPY).
  step1: "boxFiles.guide.step1.title",
  step2: "boxFiles.guide.step2.title",
  step3: "boxFiles.guide.step3.title",
  // The guided setup page (phase 2c): five numbered steps, each with its own title, body and
  // "What you should see:" line, plus the Copy word and the managed-organisation box.
  guideStep1Title: "boxFiles.guide.step1.title",
  guideStep1Body: "boxFiles.guide.step1.body",
  guideStep1See: "boxFiles.guide.step1.see",
  guideStep2Title: "boxFiles.guide.step2.title",
  guideStep2Body: "boxFiles.guide.step2.body",
  guideStep2See: "boxFiles.guide.step2.see",
  guideStep3Title: "boxFiles.guide.step3.title",
  guideStep3Body: "boxFiles.guide.step3.body",
  guideStep3See: "boxFiles.guide.step3.see",
  guideStep4Title: "boxFiles.guide.step4.title",
  guideStep4Body: "boxFiles.guide.step4.body",
  guideStep4See: "boxFiles.guide.step4.see",
  guideStep5Title: "boxFiles.guide.step5.title",
  guideStep5Body: "boxFiles.guide.step5.body",
  guideStep5See: "boxFiles.guide.step5.see",
  guideSeeLabel: "boxFiles.guide.seeLabel",
  guideCopy: "boxFiles.guide.copy",
  guideCopied: "boxFiles.guide.copied",
  guideAdminTitle: "boxFiles.guide.admin.title",
  guideAdminBody: "boxFiles.guide.admin.body",
  connect: "boxFiles.connect",
  connected: "boxFiles.connected",
  disconnect: "boxFiles.disconnect",
  noAddress: "boxFiles.noAddress",
  refused: "boxFiles.refused",
  expired: "boxFiles.expired",
  wrongAddress: "boxFiles.wrongAddress",
  // the credentials form: its two field labels and its own submit button
  clientIdLabel: "boxFiles.clientIdLabel",
  clientSecretLabel: "boxFiles.clientSecretLabel",
  save: "boxFiles.save",
  // operational
  saved: "boxFiles.saved",
  credentials: "boxFiles.credentials",
  revokeOk: "boxFiles.revokeOk",
  revokeFailed: "boxFiles.revokeFailed",
  // the local credential could not be removed, so nothing was disconnected
  notDisconnected: "boxFiles.notDisconnected",
  // phase 2b: the way to the Box ADDRESS BOOK, whose title is the link's own words (no new sentence)
  peopleTitle: "boxFiles.people.title",
  // phase 4: the way to the CHANGES WAITING list, whose approved words are the link's own label
  pendingTitle: "boxFiles.pending.title",
  // phase 4: the one line a page that cannot be drawn answers (plain text, in the owner's language)
  pageError: "boxFiles.pageError",
});

/**
 * One approved sentence for this page, in `lang` (English when the key has no Spanish row).
 * @param {string} name a key of BOX_FILES_KEYS
 * @param {string} lang a SUPPORTED_LANGS code
 * @returns {string}
 */
export function boxFilesText(name, lang) {
  const key = BOX_FILES_KEYS[name];
  return key ? t(key, lang) : "";
}

/** The whole table, per supported language, read through the same lookup (never a second copy). */
export const BOX_FILES_COPY = Object.freeze(Object.fromEntries(SUPPORTED_LANGS.map((lang) => [
  lang,
  Object.freeze(Object.fromEntries(Object.keys(BOX_FILES_KEYS).map((name) => [name, boxFilesText(name, lang)]))),
])));

const CLIENT_ID_MAX = 256;
const CLIENT_SECRET_MAX = 1024;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** The Funnel refusal, the same sentence the gateway-wide middleware uses for a private path. */
const FUNNEL_REFUSAL_TEXT = "Forbidden: private path not reachable via Tailscale Funnel.";

/**
 * The instance's dashboard address and the Box callback on it.
 *
 * `resolveIssuerUrl` degrades to `http://localhost:<port>` when `CROW_GATEWAY_URL` is unset, is not
 * a URL, or is a non-localhost http origin — and none of those is an address Box can redirect a
 * browser back to, so all three are `no_dashboard_address`. A request that arrived through Tailscale
 * Funnel gets the same answer: the callback refuses a funneled request, so a redirect URI on that
 * origin could never come back.
 *
 * @param {object} [env]
 * @param {{funneled?: boolean}} [options]
 * @returns {{redirectUri: string|null, reason: string|null}}
 */
export function boxRedirectUri(env = process.env, { funneled = false } = {}) {
  if (funneled === true) return { redirectUri: null, reason: "no_dashboard_address" };
  const resolved = resolveIssuerUrl({ publicUrl: issuerSource(env), port: gatewayListenPort(env) });
  if (resolved.configured !== true || resolved.degraded === true) {
    return { redirectUri: null, reason: "no_dashboard_address" };
  }
  // A plain localhost (or any http) origin is not an address Box can send a browser back to, and
  // `resolveIssuerUrl` deliberately tolerates `http://localhost` for the MCP issuer. Box needs a real
  // https address, so it is refused here by name.
  const host = resolved.url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (resolved.url.protocol !== "https:" || loopback) {
    return { redirectUri: null, reason: "no_dashboard_address" };
  }
  return { redirectUri: `${resolved.url.origin}${BOX_FILES_CALLBACK_PATH}`, reason: null };
}

/** Whether this request reached Crow through Tailscale Funnel (the gateway's own marker header). */
function funneledRequest(req) {
  return Boolean(req?.headers?.["tailscale-funnel-request"]);
}

/** The dashboard session handling this request, from the auth middleware or the cookie it left. */
function sessionFor(req) {
  if (typeof req.dashboardSession === "string" && req.dashboardSession !== "") return req.dashboardSession;
  const token = sessionTokenFromRequest(req);
  return typeof token === "string" && token !== "" ? token : null;
}

/** The origin this request was made against, for the same-host rule. Never trusted for anything else. */
function requestOrigin(req) {
  const proto = String(req?.headers?.["x-forwarded-proto"] || req?.protocol || "http").split(",")[0].trim().toLowerCase();
  const host = String(req?.headers?.host || "").trim().toLowerCase();
  if (!host || (proto !== "http" && proto !== "https")) return null;
  return `${proto}://${host}`;
}

/** A trimmed value that can be one, or null. */
function cleanValue(value, max) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) return null;
  return trimmed;
}

/* ------------------------------------------------------------------------- page */

const CSS = `
:root { --bg:#f7f6f3; --card:#fff; --sky:#eef1f3; --ink:#22303a; --dim:#5d6d78; --teal:#0e6b62; --line:#dde4e8; --warn:#8a5300; --warn-soft:#fbefd6; }
@media (prefers-color-scheme: dark) { :root { --bg:#161615; --card:#1b242b; --sky:#131a1f; --ink:#e4ebef; --dim:#8fa0ab; --teal:#4fbdb0; --line:#2a353d; --warn:#f0b955; --warn-soft:#3a2d12; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 20px 14px 40px; display:grid; gap:14px; }
h1 { font-size:1.35rem; margin:0; }
.card { background:var(--sky); border:1px solid var(--line); border-radius:12px; padding:14px; display:grid; gap:10px; min-width:0; }
.step { font-size:11px; text-transform:uppercase; letter-spacing:.07em; font-weight:700; color:var(--teal); }
.intro { margin:0; }
code.uri { display:block; overflow-wrap:anywhere; background:var(--card); border:1px solid var(--line); border-radius:8px; padding:8px; font-size:.9rem; }
.field { display:grid; gap:4px; }
.field label { font-size:.85rem; color:var(--dim); }
.field input { width:100%; min-height:44px; font-size:16px; padding:10px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--ink); }
button { min-height:44px; padding:10px 14px; font:inherit; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--ink); cursor:pointer; }
button.primary { background:var(--teal); border-color:var(--teal); color:#fff; }
a.open { color:var(--teal); }
.status { border-radius:8px; padding:10px; }
.status.ok { background:#e6f4f1; color:#0e6b62; }
.status.bad { background:var(--warn-soft); color:var(--warn); }
@media (prefers-color-scheme: dark) { .status.ok { background:#12312d; color:#8fe0d3; } }
.connected { font-weight:600; }
.guide-step { display:grid; gap:6px; }
.step-title { font-size:1.02rem; margin:0; }
.see { margin:0; font-size:.92rem; color:var(--dim); }
.see-label { color:var(--ink); }
.field-copy { display:flex; gap:8px; align-items:start; flex-wrap:wrap; }
.field-copy code.uri { flex:1 1 16rem; }
button.copy { display:inline-flex; align-items:center; gap:6px; }
button.copy[hidden] { display:none; }
button.copy.copied { background:var(--teal); border-color:var(--teal); color:#fff; }
.ico { font-size:1rem; line-height:1; }
`;

/** The page's own language: the dashboard setting, else the login pages' cookie, else English. */
async function pageLang(db, req) {
  let lang = null;
  try { lang = await readSetting(db, "language"); } catch { /* no settings table: the cookie decides */ }
  if (!SUPPORTED_LANGS.includes(lang)) lang = parseCookies(req).crow_lang;
  return SUPPORTED_LANGS.includes(lang) ? lang : "en";
}

const e = escapeHtml;

/** The fixed sentences the page shows above the card: what just happened. */
function noticeOf({ lang, status, error, address }) {
  const c = (name) => boxFilesText(name, lang);
  const ok = (text) => `<div class="status ok">${e(text)}</div>`;
  const bad = (text) => `<div class="status bad">${e(text)}</div>`;
  if (error === "no_address" || error === "no_dashboard_address") return bad(c("noAddress"));
  if (error === "wrong_address") return bad(fill(c("wrongAddress"), { address: String(address || "") }));
  if (error === "credentials" || error === "missing_credentials") return bad(c("credentials"));
  if (status === "refused") return bad(c("refused"));
  if (status === "expired") return bad(c("expired"));
  if (status === "saved") return ok(c("saved"));
  if (status === "disconnected") return ok(c("revokeOk"));
  if (status === "disconnected_no_revoke") return ok(c("revokeFailed"));
  // The LOCAL credential was not removed: nothing is disconnected, whatever Box would have said.
  if (status === "not_disconnected") return bad(c("notDisconnected"));
  return "";
}

/**
 * The page. Everything that came from the owner or from the wire is escaped, and the secret is never
 * rendered: the secret field is always empty and says nothing about what is stored.
 */
function renderPage({ lang, status, error, address, redirectUri, savedClientId, account, connected, csrf }) {
  const c = (name) => boxFilesText(name, lang);
  const hidden = `<input type="hidden" name="_csrf" value="${e(csrf)}">`;
  const copyWord = c("guideCopy");
  const seeLabel = c("guideSeeLabel");
  // Step 3's value: the URI the app must be told leastways. It is selectable TEXT, so the page still
  // works with JavaScript off; the Copy button stays hidden until the page's own script can act.
  const redirect = redirectUri
    ? `<div class="field-copy"><code class="uri" id="box-redirect-uri">${e(redirectUri)}</code>${copyButton(redirectUri, copyWord)}</div>`
    : `<div class="status bad">${e(c("noAddress"))}</div>`;
  // Step 4's form: phase 1's, unchanged in shape — its two labels and its Save button.
  const credentialsForm = `<form method="post" action="${e(BOX_FILES_PATH)}/credentials">
    ${hidden}
    <div class="field"><label for="box-client-id">${e(c("clientIdLabel"))}</label>
      <input id="box-client-id" name="client_id" autocomplete="off" spellcheck="false" value="${e(savedClientId || "")}"></div>
    <div class="field"><label for="box-client-secret">${e(c("clientSecretLabel"))}</label>
      <input id="box-client-secret" name="client_secret" type="password" autocomplete="new-password" spellcheck="false" value=""></div>
    <button type="submit">${e(c("save"))}</button>
  </form>`;
  // Step 5's: phase 1's Connect Box button, unchanged.
  const connectForm = `<form method="post" action="${e(BOX_FILES_PATH)}/connect">${hidden}<button class="primary" type="submit">${e(c("connect"))}</button></form>`;
  const connectedLine = connected && account?.name
    ? `<div class="connected">${e(fill(c("connected"), { name: String(account.name) }))}</div>`
    : "";
  const disconnectForm = connected
    ? `<form method="post" action="${e(BOX_FILES_PATH)}/disconnect">${hidden}<button type="submit">${e(c("disconnect"))}</button></form>`
    : "";
  // What the owner should see in step 5 names the Box account, the same name `boxFiles.connected`
  // shows. Before a sign-in there IS no name, so an ellipsis stands in for it and the sentence's own
  // words are untouched.
  const accountName = account?.name ? String(account.name) : "…";
  // The managed-organisation box: it carries the SAVED CLIENT ID only — never the secret — and only
  // once there is a Client ID to show.
  const admin = savedClientId
    ? `<section class="card" id="box-admin">
  <h2 class="step-title">${e(c("guideAdminTitle"))}</h2>
  <p class="intro">${guideHtml(c("guideAdminBody"))}</p>
  <div class="field-copy"><code class="uri" id="box-admin-client-id">${e(savedClientId)}</code>${copyButton(savedClientId, copyWord)}</div>
</section>`
    : "";
  return `<!doctype html>
<html lang="${lang === "es" ? "es" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${e(c("title"))}</title>
<style>${CSS}</style>
</head>
<body><main>
<h1>${e(c("title"))}</h1>
${noticeOf({ lang, status, error, address })}
<p class="intro">${e(c("intro"))}</p>
<p class="intro"><a class="open" href="${e(BOX_FILES_PENDING_PATH)}">${e(c("pendingTitle"))}</a></p>
<p class="intro"><a class="open" href="${e(BOX_FILES_PEOPLE_PATH)}">${e(c("peopleTitle"))}</a></p>
<section class="card">
${guideStep({ number: 1, title: c("guideStep1Title"), body: c("guideStep1Body"), label: seeLabel, see: c("guideStep1See") })}
${guideStep({ number: 2, title: c("guideStep2Title"), body: c("guideStep2Body"), label: seeLabel, see: c("guideStep2See") })}
${guideStep({ number: 3, title: c("guideStep3Title"), body: c("guideStep3Body"), label: seeLabel, see: c("guideStep3See"), extra: redirect })}
${guideStep({ number: 4, title: c("guideStep4Title"), body: c("guideStep4Body"), label: seeLabel, see: c("guideStep4See"), extra: credentialsForm })}
${guideStep({ number: 5, title: c("guideStep5Title"), body: c("guideStep5Body"), label: seeLabel, see: fill(c("guideStep5See"), { name: accountName }), extra: connectForm })}
</section>
${admin}
${connectedLine ? `<section class="card">${connectedLine}${disconnectForm}</section>` : ""}
</main>
${copyScript(lang)}
</body></html>`;
}

/**
 * The approved guide text: escaped FIRST, then its `**bold**` markers become real emphasis. The
 * markers never reach the page as asterisks, and no approved word is changed.
 * @param {string} text an approved `boxFiles.guide.*` sentence
 * @returns {string} HTML
 */
function guideHtml(text) {
  return e(text).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

/**
 * One Copy button: an icon AND the word (never an icon alone, never colour alone), the exact value it
 * copies in `data-copy`, and `hidden` until the page's own script can act on it — so a reader with
 * JavaScript off sees no dead button, only the selectable value beside it.
 * @param {string} value the exact value to copy
 * @param {string} label the approved word (Copy/Copiar)
 * @returns {string} HTML
 */
function copyButton(value, label) {
  return `<button type="button" class="copy" data-copy="${e(value)}" hidden><span class="ico" aria-hidden="true">⧉</span> <span class="copy-word" aria-live="polite">${e(label)}</span></button>`;
}

/**
 * One numbered guided step: its number, title, body (with the approval's bold markers as <strong>),
 * an optional control of its own, and its "What you should see:" line.
 * @param {{number: number, title: string, body: string, label: string, see: string, extra?: string}} step
 * @returns {string} HTML
 */
function guideStep({ number, title, body, label, see, extra = "" }) {
  return `<div class="guide-step">
  <div class="step">${number}</div>
  <h2 class="step-title">${e(title)}</h2>
  <p class="intro">${guideHtml(body)}</p>${extra}
  <p class="see"><strong class="see-label">${e(label)}</strong> ${guideHtml(see)}</p>
</div>`;
}

/**
 * The page's own script — inline, never external (the gateway's CSP allows inline script and the page
 * loads nothing else). A Copy button writes its `data-copy` value through the clipboard API and swaps
 * its word to "Copied" for two seconds; when the clipboard cannot be used it SELECTS the value beside
 * the button instead, so the person can copy it by hand. The strings are embedded as JSON with `<`
 * escaped, so no approved text can close the tag.
 * @param {string} lang a SUPPORTED_LANGS code
 * @returns {string} HTML
 */
function copyScript(lang) {
  const strings = JSON.stringify({ copy: boxFilesText("guideCopy", lang), copied: boxFilesText("guideCopied", lang) })
    .replace(/</g, "\\u003c");
  return `<script>
(function(){
  var S = ${strings};
  var buttons = document.querySelectorAll('button[data-copy]');
  for (var i = 0; i < buttons.length; i++) {
    (function(btn){
      // With no script the button stays hidden and the value beside it is plain selectable text.
      btn.hidden = false;
      var word = btn.querySelector('.copy-word');
      var icon = btn.querySelector('.ico');
      var timer = null;
      function restore(){
        btn.classList.remove('copied');
        if (word) word.textContent = S.copy;
        if (icon) icon.textContent = '⧉';
      }
      function done(){
        btn.classList.add('copied');
        if (word) word.textContent = S.copied;
        if (icon) icon.textContent = '✓';
        if (timer) clearTimeout(timer);
        timer = setTimeout(restore, 2000);
      }
      function selectValue(){
        var holder = btn.parentNode ? btn.parentNode.querySelector('.uri') : null;
        if (!holder) return;
        try {
          var range = document.createRange();
          range.selectNodeContents(holder);
          var sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (e) {}
      }
      btn.addEventListener('click', function(){
        var value = btn.getAttribute('data-copy') || '';
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(value).then(done, selectValue);
            return;
          }
        } catch (e) {}
        selectValue();
      });
    })(buttons[i]);
  }
})();
</script>`;
}

/* ----------------------------------------------------------------------- router */

/**
 * The Box setup router.
 *
 * @param {Function} dashboardAuth the dashboard's auth middleware (re-applied on this prefix)
 * @param {object} [deps]
 * @param {Function} [deps.openDb] this request's crow.db client (the owner rule's own reader)
 * @param {Function} [deps.ownerCheck] the owner rule (`isLocalPasswordSessionOn`)
 * @param {object} [deps.client] the Box client (the process-wide one by default)
 * @param {object} [deps.flowStore] the in-memory sign-in store (one per router instance; ONE pending
 *   flow, so a new Connect replaces the previous one)
 * @param {Function} [deps.recordSecrets] the masking recorder for a value that STAYS — the app's
 *   client secret — into the instance's on-disk service-hash list
 * @param {Function} [deps.recordDisplaySecrets] the display-mask recorder, called with the Box owner
 *   (`{owner: "box-files"}`) so a keychain re-prime (`primeSecretValues`) never unmasks the value;
 *   the one-time OAuth `code` and the rotating pair go HERE ONLY
 * @param {{warn: Function, error: Function}} [deps.log]
 * @returns {import("express").Router}
 */
export function boxFilesRouter(dashboardAuth, deps = {}) {
  const router = Router();
  const openDb = typeof deps.openDb === "function" ? deps.openDb : () => createDbClient();
  const ownerCheck = typeof deps.ownerCheck === "function" ? deps.ownerCheck : isLocalPasswordSessionOn;
  const client = deps.client || gatewayBoxFilesClient();
  // ONE pending sign-in for the WHOLE instance: a second Connect replaces the first (so a person who
  // opens the page twice never leaves a live state token behind), and the caps keep an abandoned
  // flow's PKCE verifier and client secret from sitting in memory.
  const flowStore = deps.flowStore ?? createFlowStore({ perSessionCap: 1, totalCap: 1 });
  const recordSecrets = typeof deps.recordSecrets === "function" ? deps.recordSecrets : recordServiceSecretValues;
  const recordDisplaySecrets = typeof deps.recordDisplaySecrets === "function" ? deps.recordDisplaySecrets : recordDisplaySecretValues;
  const log = deps.log || console;
  /** This instance's home: the injected one (tests), else the process's own. */
  const crowHomeOf = () => (typeof deps.crowHome === "function" ? deps.crowHome() : deps.crowHome) || resolveCrowHome();

  /** Never cached, never framed, never carrying a referrer (the callback URL holds the code). */
  const guardHeaders = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  };

  /** A provider redirect must never be served over Funnel, whatever the gateway-wide switch says. */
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

  router.use(BOX_FILES_PATH, dashboardAuth);
  router.use(BOX_FILES_PATH, guardHeaders);
  router.use(BOX_FILES_PATH, funnelGuard);
  router.use(BOX_FILES_PATH, relayedGuard);
  router.use(BOX_FILES_PATH, ownerGuard);

  /**
   * Mask values that may reach a log line.
   *
   * `onDisk` (the default) is for a value that STAYS — the app's client secret: its hash joins the
   * instance's on-disk service-hash list AND it joins the Box owner's display set (so a later
   * keychain re-prime never unmasks it). `onDisk: false` is for a value that is one-time or
   * rotating — the OAuth `code`: it is held in THIS process's display set only, because a hash per
   * sign-in would grow the on-disk list without bound and keep holding a code Box has retired.
   */
  const mask = (values, { onDisk = true } = {}) => {
    const list = (values || []).filter((value) => typeof value === "string" && value !== "");
    if (!list.length) return;
    if (onDisk) {
      try { recordSecrets(list); } catch (err) { log.warn(`[box-files] a secret could not be registered for masking (${(err && err.code) || "error"})`); }
    }
    try { recordDisplaySecrets(list, { owner: BOX_FILES_DISPLAY_OWNER }); } catch (err) { log.warn(`[box-files] a secret could not be registered for masking (${(err && err.code) || "error"})`); }
  };

  const redirectToPage = (res, params) => {
    const query = new URLSearchParams(params).toString();
    res.redirect(302, `${BOX_FILES_PATH}${query ? `?${query}` : ""}`);
  };

  /** The page, from the credential on disk and whatever just happened. */
  async function sendPage(req, res, { statusCode = 200, status = null, error = null, address = null } = {}) {
    const db = openDb();
    let lang = "en";
    try {
      lang = await pageLang(db, req);
      const read = readBoxFilesSecrets({ crowHome: crowHomeOf() });
      const { redirectUri } = boxRedirectUri(process.env, { funneled: funneledRequest(req) });
      const state = client.status();
      const html = renderPage({
        lang,
        status: status ?? req.query?.boxStatus ?? null,
        error: error ?? req.query?.boxError ?? null,
        address,
        redirectUri,
        savedClientId: read.secrets?.clientId || null,
        account: state.account,
        connected: state.connected,
        csrf: csrfTokenForRequest(req),
      });
      res.status(statusCode).type("html").send(html);
    } catch (err) {
      log.warn(`[box-files] the page could not be drawn (${(err && err.code) || "error"})`);
      if (!res.headersSent) res.status(500).type("text/plain").send(boxFilesText("pageError", lang));
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  }

  /* -------------------------------------------------------------------- page */

  router.get(BOX_FILES_PATH, async (req, res) => {
    await sendPage(req, res);
  });

  /* --------------------------------------------------------------- credentials */

  router.post(`${BOX_FILES_PATH}/credentials`, async (req, res) => {
    const clientId = cleanValue(req.body?.client_id, CLIENT_ID_MAX);
    const clientSecret = cleanValue(req.body?.client_secret, CLIENT_SECRET_MAX);
    if (!clientId || !clientSecret) {
      return sendPage(req, res, { statusCode: 400, error: "credentials" });
    }
    // The secret joins the masking set before the writer can put it on disk — the on-disk service
    // list AND the Box owner's display set (which a later keychain re-prime does not touch).
    mask([clientSecret]);
    // The save itself is the CLIENT's, because it is a read-modify-write that must happen under the
    // credential file's lock: a rotation that lands while the owner is pasting an app is kept, and a
    // new app id drops the old grant (the client changes only the app, never the pair).
    try {
      await client.saveCredentials({ clientId, clientSecret });
    } catch (err) {
      log.warn(`[box-files] the app could not be saved (${(err && err.code) || "error"})`);
      return sendPage(req, res, { statusCode: 500, error: "credentials" });
    }
    return redirectToPage(res, { boxStatus: "saved" });
  });

  /* ------------------------------------------------------------------- connect */

  router.post(`${BOX_FILES_PATH}/connect`, async (req, res) => {
    const { redirectUri } = boxRedirectUri(process.env, { funneled: funneledRequest(req) });
    if (!redirectUri) return sendPage(req, res, { statusCode: 400, error: "no_address" });

    // The same-host rule: the sign-in must start at the address the callback will come back to.
    const origin = new URL(redirectUri).origin;
    if (requestOrigin(req) !== origin) {
      return sendPage(req, res, { statusCode: 409, error: "wrong_address", address: origin });
    }

    const read = readBoxFilesSecrets({ crowHome: crowHomeOf() });
    const clientId = read.secrets?.clientId || null;
    const clientSecret = read.secrets?.clientSecret || null;
    if (!clientId || !clientSecret) return sendPage(req, res, { statusCode: 400, error: "missing_credentials" });

    const sessionId = sessionFor(req);
    if (!sessionId) return sendPage(req, res, { statusCode: 403 });

    const verifier = newVerifier();
    const state = flowStore.begin({
      sessionId,
      provider: "box",
      verifier,
      clientId,
      clientSecret,
      redirectUri,
    });
    const url = new URL(BOX_ENDPOINTS.authorizeUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challengeFor(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    return res.redirect(302, url.toString());
  });

  /* ------------------------------------------------------------------ callback */

  router.get(BOX_FILES_CALLBACK_PATH, async (req, res) => {
    const sessionId = sessionFor(req);
    const state = typeof req.query?.state === "string" ? req.query.state : "";
    // SPEND the flow first: a replay, an expired flow and another session's flow are one answer.
    const flow = sessionId ? flowStore.take(state, sessionId) : null;
    if (!flow) return redirectToPage(res, { boxStatus: "expired" });
    // The person pressed Deny at Box (or Box refused for its own reason). Nothing is stored.
    if (req.query?.error) return redirectToPage(res, { boxStatus: "refused" });
    const code = typeof req.query?.code === "string" ? req.query.code : "";
    if (!code) return redirectToPage(res, { boxStatus: "expired" });

    mask([code], { onDisk: false });
    const { clientId, clientSecret, redirectUri, verifier } = flow;
    // The record is spent; drop the secrets it held.
    flow.verifier = null;
    flow.clientSecret = null;
    try {
      const tokens = await client.exchangeCode({ code, verifier, redirectUri, clientId, clientSecret });
      const account = await client.fetchAccount(tokens.accessToken);
      await client.storeSession({ clientId, clientSecret, tokens, account });
      return redirectToPage(res, { boxStatus: "connected" });
    } catch (err) {
      log.warn(`[box-files] the sign-in could not be finished (${err instanceof BoxFilesError ? err.code : "error"})`);
      return redirectToPage(res, { boxStatus: "refused" });
    }
  });

  /* ----------------------------------------------------------------- disconnect */

  router.post(`${BOX_FILES_PATH}/disconnect`, async (req, res) => {
    // The client answers `{deleted, revoked}`. Only a credential that is really GONE may be called
    // "Disconnected": a delete that failed (or a lock that could not be taken) leaves the file —
    // and the grant it holds — in place, and Box is not asked to revoke it.
    let result = { deleted: false, revoked: false };
    try {
      result = await client.disconnect();
    } catch (err) {
      log.warn(`[box-files] disconnect failed (${err instanceof BoxFilesError ? err.code : "error"})`);
    }
    if (result?.deleted !== true) return redirectToPage(res, { boxStatus: "not_disconnected" });
    return redirectToPage(res, { boxStatus: result.revoked === true ? "disconnected" : "disconnected_no_revoke" });
  });

  return router;
}

export default boxFilesRouter;