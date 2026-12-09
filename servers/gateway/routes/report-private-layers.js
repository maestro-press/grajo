/**
 * The owner's page for a report's PRIVATE MAP LAYERS: `/dashboard/reports/<id>/private-layers`.
 *
 * WHY IT EXISTS. A boundary set can be marked private (`servers/shared/boundary-sets.js` audience), and a
 * report that draws one may leave Crow only on the owner's own choice, for one destination and one recipe
 * revision (`servers/gateway/reports/private-release.js`). Go-live asks for that choice inline (409
 * `private_layer_choice` on the report API); this page is the same choice standing on its own, which is what
 * a notice about a held delivery opens, and where a release is withdrawn again.
 *
 * WHAT IT SHOWS. The layers the report's head revision draws — their titles as the receipts give them, through
 * `safeText` (a title is a file's text, not this page's) — the destinations that revision's delivery reaches,
 * the recipe revision, and the digest over exactly that tuple. One checkbox per destination, all unchecked,
 * and "Send anyway" disabled until one is checked. A private-only project (`reports/private-only.js`) gets the
 * fixed line and no controls at all: nothing may leave Crow from it.
 *
 * THE POST IS BOUND TO WHAT WAS SHOWN. It carries the digest the page rendered; the page re-derives the tuple
 * and compares, and a difference answers 409 with the "changed while you looked" line and writes NOTHING. The
 * checked destinations are the ones released, each through `writeRelease` (owner actor only).
 *
 * WITHDRAW (plan Rev 2.1). The page also lists every release this home holds for the report. Each row's
 * "Withdraw" opens a confirmation that names the destination and says what withdrawing does and does not do;
 * only that confirmation's "Withdraw" POSTs, and it calls `withdrawRelease` (the host ledger goes `withdrawn`
 * first, then the row is deleted). "Keep it" goes back with nothing written.
 *
 * MOUNT AND RAILS. Mounted inside `servers/gateway/dashboard/index.js` after `dashboardAuth` and the real
 * `csrfMiddleware`, like the reports API and the phone confirm page: session plus CSRF, Funnel refused
 * upstream, a relayed socket refused by `dashboardAuth`, and this router's own owner check
 * (`isLocalPasswordSessionOn`) so a peer single-sign-on session, a bot or a connected session gets 403 and no
 * row is read. Every response is `no-store` and refuses to be framed.
 */
import { Router } from "express";
import { createDbClient } from "../../db.js";
import { isLocalPasswordSessionOn } from "../dashboard/local-session.js";
import { parseCookies } from "../dashboard/auth.js";
import { csrfInput } from "../dashboard/shared/csrf.js";
import { escapeHtml } from "../dashboard/shared/components.js";
import { SUPPORTED_LANGS, fill, t } from "../dashboard/shared/i18n.js";
import { readSetting } from "../dashboard/settings/registry.js";
import { safeText } from "../../shared/sync-outbox-review.js";
import { getReport } from "../reports/store.js";
import { listRecipients } from "../reports/approvals.js";
import { buildApprovalsDeps } from "../reports/approvals-deps.js";
import { reportPagePath } from "../reports/links.js";
import { reportIsPrivate } from "../reports/private-only.js";
import {
  destinationName, dropPrivateLayerAsk, listPrivateLayerAsks,
} from "../reports/private-layer-notices.js";
import { verifyBotDef } from "../../shared/bot-def-mac.js";
import { sealOfVersion } from "../reports/layer-privacy.js";
import { liveGrants, readSessionGrants } from "../../shared/session-grants.js";
import {
  DEST_BLOG, DEST_EMAIL_FULL, DEST_PUBLISH, DEST_SHARE_LINK, isReleaseDestination, listReleases,
  privateLayerChoiceFor, privateRunChoice, releaseScope, withdrawRelease, writeRelease,
} from "../reports/private-release.js";

/** The page's mount point. */
export const PRIVATE_LAYERS_PAGE = "/dashboard/reports";

/** A report id, exactly what the store mints. */
const REPORT_ID_RE = /^rpt-[0-9a-f]{16}$/;

/** The digest a page renders into its form and checks on the way back. */
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** The frame and cache headers every answer here carries. */
function guardHeaders(req, res, next) {
  res.setHeader("X-Frame-Options", "DENY");
  const csp = String(res.getHeader("Content-Security-Policy") || "");
  const kept = csp.split(";").map((part) => part.trim()).filter((part) => part && !/^frame-ancestors\b/i.test(part));
  res.setHeader("Content-Security-Policy", [...kept, "frame-ancestors 'none'"].join("; "));
  res.setHeader("Cache-Control", "no-store");
  next();
}

/** The page's language: the dashboard's (the setting, else the login pages' cookie), "en" by default. */
async function pageLang(db, req) {
  let lang = null;
  try { lang = await readSetting(db, "language"); } catch { /* no settings table: the cookie decides */ }
  if (!SUPPORTED_LANGS.includes(lang)) lang = parseCookies(req).crow_lang;
  return SUPPORTED_LANGS.includes(lang) ? lang : "en";
}

/**
 * The approved SHORT name of one destination (plan list A), for a sentence that names it. `bot` and `session`
 * carry the id the destination already names; the ASK cards replace it with the verified display name.
 */
function destinationWords(destination, lang, who = {}) {
  return destinationName(destination, lang, who);
}

/** The checkbox/destination LINE (plan strings 3) for one destination family. */
function destinationLine(destination, lang, who = {}) {
  if (destination === DEST_EMAIL_FULL) return t("projectReports.privateLayers.lineEmail", lang);
  if (destination === DEST_SHARE_LINK) return t("projectReports.privateLayers.lineShareLink", lang);
  if (destination === DEST_PUBLISH) return t("projectReports.privateLayers.linePublish", lang);
  if (destination === DEST_BLOG) return t("projectReports.privateLayers.lineBlog", lang);
  if (destination.startsWith("bot:")) {
    return fill(t("projectReports.privateLayers.lineBot", lang), { bot: safeText(who.bot || destination.slice(4)) });
  }
  if (destination.startsWith("grant:")) {
    return fill(t("projectReports.privateLayers.lineSession", lang), {
      session: safeText(who.session || destination.slice(6)),
    });
  }
  return safeText(destination);
}

/** One layer's title as a page may print it: the receipt's text, escaped by `safeText` first. */
function layerTitle(layer) {
  const title = layer && typeof layer.title === "string" && layer.title.trim() ? layer.title : layer?.id;
  return safeText(title == null ? "" : title);
}

/** The page shell: one card, no scripts from anywhere, the dashboard's own colours. */
function page(lang, title, body) {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>
:root { --bg: #f7f6f3; --card: #ffffff; --text: #1d1c1a; --muted: #6b6862; --line: #e3e0da; --accent: #2b5fd9; --accent-text: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #201f1d; --text: #ecebe8; --muted: #a29f98; --line: #34322f; --accent: #7aa2ff; --accent-text: #0d0d0c; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 40rem; margin: 0 auto; padding: 24px 16px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 20px; margin-bottom: 16px; }
h1 { font-size: 1.3rem; line-height: 1.3; margin: 0 0 8px; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 0 0 10px; }
p, li, label { overflow-wrap: anywhere; }
.meta { color: var(--muted); font-size: .9rem; margin: 0 0 12px; }
label { display: flex; gap: 10px; align-items: flex-start; margin: 10px 0; }
input[type=checkbox] { margin-top: 4px; }
.actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 18px; }
button, a.button { min-height: 44px; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; border: 1px solid var(--line); background: var(--card); color: var(--text); padding: 0 16px; display: inline-flex; align-items: center; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
button[disabled] { opacity: .5; cursor: default; }
a { color: var(--accent); }
.row { display: flex; gap: 12px; align-items: baseline; justify-content: space-between; border-top: 1px solid var(--line); padding: 12px 0; flex-wrap: wrap; }
.row:first-of-type { border-top: 0; }
.gap { color: var(--muted); font-size: .9rem; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

/** The client that keeps "Send anyway" disabled until a checkbox is checked. No inline handler, no eval. */
const TOGGLE_SCRIPT = `<script>
(function () {
  var box = document.querySelector("[data-rpl-form]");
  if (!box) return;
  var go = box.querySelector("[data-rpl-send]");
  var boxes = box.querySelectorAll("input[type=checkbox]");
  function update() {
    var on = false;
    for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) on = true;
    if (go) { if (on) go.removeAttribute("disabled"); else go.setAttribute("disabled", ""); }
  }
  for (var i = 0; i < boxes.length; i++) boxes[i].addEventListener("change", update);
  update();
})();
</script>`;

function message(res, status, lang, heading, line) {
  res.status(status).type("html").send(page(lang, heading,
    `<div class="card"><h1>${escapeHtml(heading)}</h1><p>${escapeHtml(line)}</p></div>`));
}

/**
 * The choice block: the warning, one checkbox per reached destination, and the two buttons. Every value the
 * owner sees comes from the DERIVED tuple the digest was taken over.
 */
function choiceBlock(choice, lang, csrfToken, { runId = null } = {}) {
  // A layer nothing can pin has no yes to give: the hard refusal go-live answers (R1's code), not a 500.
  if (choice.unreleasable) {
    return `<div class="card"><h1>${escapeHtml(t("projectReports.privateLayers.warningTitle", lang))}</h1>
<p>${escapeHtml(t("projectReports.error.privateLayerPublicLink", lang))}</p></div>`;
  }
  const titles = choice.layers.map(layerTitle).filter(Boolean);
  const lines = choice.destinations.map((destination) => destinationLine(destination, lang)).join(" ");
  const body = fill(t("projectReports.privateLayers.warningBody", lang), {
    layers: titles.join(", "),
    destinations: lines,
  });
  const boxes = choice.destinations.map((destination) => `
<label><input type="checkbox" name="destination" value="${escapeHtml(destination)}">
<span>${escapeHtml(destinationLine(destination, lang))}</span></label>`).join("");
  return `
<div class="card" data-rpl-form>
<h1>${escapeHtml(t("projectReports.privateLayers.warningTitle", lang))}</h1>
<p>${escapeHtml(body)}</p>
<form method="post" action="" data-turbo="false">
${csrfInput({ csrfToken })}
<input type="hidden" name="action" value="allow">
<input type="hidden" name="digest" value="${escapeHtml(choice.digest)}">
${runId ? `<input type="hidden" name="run" value="${escapeHtml(runId)}">` : ""}
${boxes}
<div class="actions">
<button class="primary" type="submit" name="send" value="1" data-rpl-send disabled>${escapeHtml(t("projectReports.privateLayers.sendAnyway", lang))}</button>
<a class="button" href="${escapeHtml(choice.reportHref)}">${escapeHtml(t("projectReports.privateLayers.dontSend", lang))}</a>
</div>
</form>
</div>`;
}

/**
 * ONE ask: a bot or a connected session was refused, and this is the owner's yes for THAT requester — with the
 * requester named from its VERIFIED definition (a bot) or its live grant (a session), never from the request.
 * The digest binds the post to exactly the layers and revision shown.
 */
function askBlock(ask, lang, csrfToken) {
  const titles = ask.choice.layers.map(layerTitle).filter(Boolean);
  const body = fill(t("projectReports.privateLayers.warningBody", lang), {
    layers: titles.join(", "),
    destinations: destinationLine(ask.destination, lang, ask.who),
  });
  return `
<div class="card">
<h1>${escapeHtml(t("projectReports.privateLayers.warningTitle", lang))}</h1>
<p>${escapeHtml(body)}</p>
<div class="actions">
<form method="post" action="" data-turbo="false">
${csrfInput({ csrfToken })}
<input type="hidden" name="action" value="allow-ask">
<input type="hidden" name="digest" value="${escapeHtml(ask.choice.digest)}">
<input type="hidden" name="destination" value="${escapeHtml(ask.destination)}">
<input type="hidden" name="run" value="${escapeHtml(ask.runId || "")}">
<button class="primary" type="submit">${escapeHtml(t("projectReports.privateLayers.allow", lang))}</button>
</form>
<form method="post" action="" data-turbo="false">
${csrfInput({ csrfToken })}
<input type="hidden" name="action" value="dismiss-ask">
<input type="hidden" name="destination" value="${escapeHtml(ask.destination)}">
<button type="submit">${escapeHtml(t("projectReports.privateLayers.notNow", lang))}</button>
</form>
</div>
</div>`;
}

/** One live release's row, and its Withdraw link (which opens the confirmation, and writes nothing). */
function releaseRow(entry, reportId, csrfToken, lang) {
  const titles = entry.layers.map(layerTitle).filter(Boolean).join(", ");
  const when = entry.at ? new Date(entry.at).toISOString() : "";
  const rev = fill(t("projectReports.steps.rev", lang), { n: entry.recipeRev });
  // L4: a live ledger entry whose row does not verify covers NOTHING, and the page says so with the CLI's own
  // words rather than showing it as allowed.
  const standing = t(entry.verified
    ? "projectReports.privateLayers.inForce" : "projectReports.privateLayers.notInForce", lang);
  const href = `${PRIVATE_LAYERS_PAGE}/${encodeURIComponent(reportId)}/private-layers`
    + `?withdraw=${encodeURIComponent(entry.destination)}&rev=${entry.recipeRev}`;
  return `
<div class="row">
<div><strong>${escapeHtml(destinationWords(entry.destination, lang))}</strong>
<div class="gap">${escapeHtml(standing)} · ${escapeHtml(rev)}${titles ? ` · ${escapeHtml(titles)}` : ""}${when ? ` · ${escapeHtml(when)}` : ""}</div></div>
<a class="button" href="${escapeHtml(href)}" data-turbo="false">${escapeHtml(t("projectReports.privateLayers.withdraw", lang))}</a>
</div>`;
}

/** The confirmation the Withdraw link opens: the fixed line, and the two buttons that decide it. */
function confirmBlock(entry, reportId, csrfToken, lang) {
  const line = fill(t("projectReports.privateLayers.withdrawConfirm", lang), {
    destination: destinationWords(entry.destination, lang),
  });
  return `
<div class="card">
<h2>${escapeHtml(t("projectReports.privateLayers.withdraw", lang))}</h2>
<p>${escapeHtml(line)}</p>
<form method="post" action="" data-turbo="false">
${csrfInput({ csrfToken })}
<input type="hidden" name="action" value="withdraw">
<input type="hidden" name="destination" value="${escapeHtml(entry.destination)}">
<input type="hidden" name="rev" value="${escapeHtml(String(entry.recipeRev))}">
<div class="actions">
<button class="primary" type="submit" name="confirm" value="1">${escapeHtml(t("projectReports.privateLayers.withdraw", lang))}</button>
<a class="button" href="${escapeHtml(`${PRIVATE_LAYERS_PAGE}/${encodeURIComponent(reportId)}/private-layers`)}">${escapeHtml(t("projectReports.privateLayers.keepIt", lang))}</a>
</div>
</form>
</div>`;
}

/**
 * The recipe revision the owner's page is about: the one its LATEST RUN used (a held delivery is about that
 * run), else the report's head revision. Never throws: a read that fails is the head revision.
 */
async function pageRevisionOf(db, report) {
  try {
    const { rows } = await db.execute({
      sql: `SELECT recipe_rev FROM report_runs WHERE report_id = ? AND recipe_rev IS NOT NULL
             ORDER BY created_at DESC LIMIT 1`,
      args: [report.id],
    });
    const rev = Number(rows[0] == null ? NaN : rows[0].recipe_rev);
    if (Number.isSafeInteger(rev) && rev > 0) return rev;
  } catch {
    // No runs table, or no run: the head revision is the answer.
  }
  return Number(report.recipe_rev);
}

/**
 * The newest run of one report (`report_runs.id`), or null. That run's SEALED boundary sets are what the page
 * shows (plan L1): a sealed record is a fact about the run, unlike the recipe rows a later edit can move.
 */
async function latestRunOf(db, report) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT id FROM report_runs WHERE report_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      args: [report.id],
    });
    return rows[0] && rows[0].id ? String(rows[0].id) : null;
  } catch {
    return null;
  }
}

/**
 * The VERIFIED requester one ask names, or null. A bot must still carry a definition whose MAC verifies; a
 * session must still be a LIVE grant in this home's store. The name shown is the record's own label/id, never
 * a value from the ask ledger or the request.
 */
async function verifiedRequesterOfAsk(db, destination) {
  if (destination.startsWith("bot:")) {
    const botId = destination.slice(4);
    try {
      const { rows } = await db.execute({
        sql: "SELECT bot_id, definition, enabled, project_id, def_mac, def_generation FROM pi_bot_defs WHERE bot_id = ?",
        args: [botId],
      });
      const row = rows[0];
      if (!row) return null;
      const verdict = await verifyBotDef(row, { db });
      if (!verdict || verdict.ok !== true) return null;
      let name = botId;
      try {
        const parsed = JSON.parse(String(row.definition || "{}"));
        if (parsed && typeof parsed.name === "string" && parsed.name.trim()) name = parsed.name.trim();
      } catch { /* the verified definition is JSON by construction; the id is still a safe name */ }
      return { bot: safeText(name) };
    } catch {
      return null;
    }
  }
  if (destination.startsWith("grant:")) {
    const grantId = destination.slice(6);
    try {
      const read = readSessionGrants();
      if (!read.ok) return null;
      const grant = liveGrants(read.store).find((row) => String(row.id) === grantId);
      if (!grant) return null;
      return { session: safeText(grant.label || grant.id) };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The ask this home holds for one (report, destination), when it names an artifact VERSION and that version's
 * VERIFIED seal still names it: the one thing an allow is allowed to be about (round 3, item 1). The ask's run
 * came from bot-writable `report_versions`, so nothing is offered or written without this.
 *
 * @returns {Promise<object|null>}
 */
async function askOf(db, report, { destination, runId } = {}) {
  const listed = await listPrivateLayerAsks({ reportId: report.id });
  if (listed.fault) return null;
  const ask = listed.asks.find((entry) => entry.destination === destination && entry.runId === runId);
  if (!ask || !ask.artifactId || !Number.isInteger(ask.n)) return null;
  const { names } = await sealOfVersion(db, {
    reportId: report.id, runId, artifactId: ask.artifactId, n: ask.n,
  });
  return names ? ask : null;
}

/**
 * Every ask this home holds for the report, re-derived: the requester from its VERIFIED source, and the layers
 * and revision from the SEALED run. An ask whose requester no longer verifies, whose run is gone, or whose
 * sets cannot be pinned is dropped from the page (nothing to allow).
 */
async function askBlocks(db, report, lang, csrfToken) {
  const listed = await listPrivateLayerAsks({ reportId: report.id });
  if (listed.fault) return [];
  const blocks = [];
  for (const ask of listed.asks) {
    const who = await verifiedRequesterOfAsk(db, ask.destination);
    if (!who) continue;
    if (!ask.runId) continue;
    // The run comes from bot-writable `report_versions` (via the ask), so nothing is offered until that ask
    // names the artifact version the run's VERIFIED seal names (round 3, item 1).
    if (!(await askOf(db, report, { destination: ask.destination, runId: ask.runId }))) continue;
    const choice = await privateRunChoice(db, { report, runId: ask.runId, destinations: [ask.destination] });
    if (!choice || choice.unreleasable) continue;
    blocks.push(askBlock({ destination: ask.destination, runId: ask.runId, who, choice }, lang, csrfToken));
  }
  return blocks;
}

/**
 * The router. `deps.approvalsDeps` is handed to the recipients read (the same seam the report API uses);
 * `deps.ownerCheck` overrides this instance's own sign-in check (the report API's own seam, so a test can
 * drive the page without minting a session); `openDb` mints the request's crow.db client.
 */
export function reportPrivateLayersRouter(dashboardAuth, deps = {}) {
  const router = Router();
  const openDb = typeof deps.openDb === "function" ? deps.openDb : () => createDbClient();
  const ownerCheck = typeof deps.ownerCheck === "function" ? deps.ownerCheck : isLocalPasswordSessionOn;
  const approvalsDeps = buildApprovalsDeps(deps.approvalsDeps == null ? {} : deps.approvalsDeps);

  router.use(PRIVATE_LAYERS_PAGE, dashboardAuth);
  router.use(PRIVATE_LAYERS_PAGE, guardHeaders);

  /** The report the path names, or null: a malformed id is a 404 before anything is read. */
  const reportOf = async (db, id) => (REPORT_ID_RE.test(id) ? getReport(db, id) : null);

  /** Every release this home holds for the report, live ones first (as the ledger has them). */
  const releasesOf = async (db, report) => {
    const listed = await listReleases(db, { report });
    return { entries: listed.entries, fault: listed.fault };
  };

  router.get(`${PRIVATE_LAYERS_PAGE}/:id/private-layers`, async (req, res) => {
    const id = String(req.params.id);
    const db = openDb();
    let lang = "en";
    try {
      lang = await pageLang(db, req);
      const report = await reportOf(db, id);
      if (!report) return message(res, 404, lang, t("projectReports.privateLayers.pageHeading", lang),
        t("projectReports.error.generic", lang));
      if (!(await ownerCheck(db, req))) {
        return message(res, 403, lang, t("projectReports.privateLayers.pageHeading", lang),
          t("projectReports.error.generic", lang));
      }
      const reportHref = await reportPagePath(db, report);
      const csrfToken = req.csrfToken || "";
      const blocks = [];
      const privateOnly = await reportIsPrivate(db, report);
      if (privateOnly) {
        blocks.push(`<div class="card"><h1>${escapeHtml(t("projectReports.privateLayers.privateOnly", lang))}</h1></div>`);
      } else {
        let recipients = [];
        try {
          recipients = await listRecipients(db, report.id, approvalsDeps);
        } catch {
          recipients = [];
        }
        const runId = await latestRunOf(db, report);
        const choice = await privateLayerChoiceFor(db, {
          report,
          runId,
          recipeRev: await pageRevisionOf(db, report),
          recipients: recipients.filter((row) => row != null && (row.state === "approved" || row.state === "proposed")),
        });
        if (choice) blocks.push(choiceBlock({ ...choice, reportHref }, lang, csrfToken, { runId }));
        // The questions a bot or a connected session asked, each answered for THAT verified requester.
        blocks.push(...await askBlocks(db, report, lang, csrfToken));
      }

      // The confirmation a Withdraw link opened, else the list of what is allowed so far.
      const wantWithdraw = String(req.query?.withdraw || "");
      const wantRev = releaseScope(req.query?.rev);
      const listed = await releasesOf(db, report);
      const live = listed.entries.filter((entry) => entry.state === "live");
      const confirming = live.find((entry) => entry.destination === wantWithdraw && entry.scope === wantRev);
      if (confirming) blocks.push(confirmBlock(confirming, report.id, csrfToken, lang));
      const rows = live.map((entry) => releaseRow(entry, report.id, csrfToken, lang)).join("");
      blocks.push(`<div class="card">
<h2>${escapeHtml(t("projectReports.privateLayers.listHeading", lang))}</h2>
${rows || `<p class="gap">${escapeHtml(t("projectReports.privateLayers.listEmpty", lang))}</p>`}
</div>`);
      if (needsChoiceScript(blocks)) blocks.push(TOGGLE_SCRIPT);
      blocks.push(`<p class="gap"><a href="${escapeHtml(reportHref)}">${escapeHtml(t("common.back", lang))}</a></p>`);
      res.type("html").send(page(lang, t("projectReports.privateLayers.pageHeading", lang), blocks.join("")));
    } catch (err) {
      console.warn(`[report-private-layers] page ${id}: ${err?.code || err?.message || err}`);
      if (!res.headersSent) {
        message(res, 500, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
      }
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  router.post(`${PRIVATE_LAYERS_PAGE}/:id/private-layers`, async (req, res) => {
    const id = String(req.params.id);
    const db = openDb();
    let lang = "en";
    try {
      lang = await pageLang(db, req);
      const report = await reportOf(db, id);
      if (!report) return message(res, 404, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
      // The owner, on this instance's own sign-in: a peer's single sign-on session gets nothing to act on.
      if (!(await ownerCheck(db, req))) {
        return message(res, 403, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
      }
      const body = req.body == null || typeof req.body !== "object" ? {} : req.body;
      const action = String(body.action || "");
      const back = () => res.redirect(303, `${PRIVATE_LAYERS_PAGE}/${encodeURIComponent(report.id)}/private-layers`);

      if (action === "withdraw") {
        const destination = String(body.destination || "");
        const rev = releaseScope(body.rev);
        if (!isReleaseDestination(destination) || !rev) {
          return message(res, 400, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
        }
        await withdrawRelease(db, {
          reportId: report.id, destination, recipeRev: rev, actor: { kind: "owner" },
        });
        return back();
      }

      if (action === "dismiss-ask") {
        const destination = String(body.destination || "");
        if (!isReleaseDestination(destination)) {
          return message(res, 400, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
        }
        await dropPrivateLayerAsk({ reportId: report.id, destination });
        return back();
      }

      if (action === "allow-ask") {
        // ONE ask: the owner's yes for THAT requester, at THAT run's sealed revision. The requester is
        // re-verified HERE from its own record/definition, and the tuple is re-derived from the sealed run,
        // so a post that names another bot, another run, or layers the run never drew is `content_changed`.
        //
        // THE RUN IS NOT TAKEN FROM A ROW (round 3, item 1): it arrives from the ask ledger, and the ask was
        // recorded from bot-writable `report_versions`. So the ask itself must name an artifact VERSION, and
        // that version's run seal must still name it (`askOf` → `layer-privacy.js` `sealOfVersion`). A bot
        // that repoints a version at another run gets `content_changed` and nothing is written.
        const destination = String(body.destination || "");
        const runId = String(body.run || "");
        if (!isReleaseDestination(destination) || !runId) {
          return message(res, 400, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
        }
        const who = await verifiedRequesterOfAsk(db, destination);
        if (!who) {
          return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
            t("projectReports.privateLayers.changedWhileYouLooked", lang));
        }
        const named = await askOf(db, report, { destination, runId });
        if (!named) {
          return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
            t("projectReports.privateLayers.changedWhileYouLooked", lang));
        }
        if (await reportIsPrivate(db, report)) {
          return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
            t("projectReports.privateLayers.privateOnly", lang));
        }
        const choice = await privateRunChoice(db, { report, runId, destinations: [destination] });
        if (!choice || choice.unreleasable) {
          return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
            t("projectReports.error.privateLayerPublicLink", lang));
        }
        if (String(body.digest || "") !== choice.digest || !DIGEST_RE.test(choice.digest)) {
          return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
            t("projectReports.privateLayers.changedWhileYouLooked", lang));
        }
        await writeRelease(db, {
          report,
          destination,
          recipeRev: choice.recipeRev,
          setIds: choice.setIds,
          setDigests: choice.setDigests,
          actor: { kind: "owner" },
        });
        await dropPrivateLayerAsk({ reportId: report.id, destination });
        return back();
      }

      if (action !== "allow") {
        return message(res, 400, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
      }
      // The digest is what binds this POST to the page the owner read: it is re-derived HERE, from the same
      // sealed run the page used (when it had one) and the receipts as they stand now, and a difference
      // writes nothing.
      let recipients = [];
      try {
        recipients = await listRecipients(db, report.id, approvalsDeps);
      } catch {
        recipients = [];
      }
      const choiceRunId = body.run ? String(body.run) : await latestRunOf(db, report);
      const choice = await privateLayerChoiceFor(db, {
        report,
        runId: choiceRunId,
        recipeRev: await pageRevisionOf(db, report),
        recipients: recipients.filter((row) => row != null && (row.state === "approved" || row.state === "proposed")),
      });
      if (!choice) return back();
      if (String(body.digest || "") !== choice.digest || !DIGEST_RE.test(choice.digest)) {
        return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
          t("projectReports.privateLayers.changedWhileYouLooked", lang));
      }
      if (await reportIsPrivate(db, report)) {
        return message(res, 409, lang, t("projectReports.privateLayers.warningTitle", lang),
          t("projectReports.privateLayers.privateOnly", lang));
      }
      const raw = body.destination;
      const checked = [...new Set((Array.isArray(raw) ? raw : (raw == null ? [] : [raw]))
        .map((value) => String(value))
        .filter(isReleaseDestination))];
      for (const destination of choice.destinations.filter((entry) => checked.includes(entry))) {
        await writeRelease(db, {
          report: report,
          destination,
          recipeRev: choice.recipeRev,
          setIds: choice.setIds,
          setDigests: choice.setDigests,
          actor: { kind: "owner" },
        });
      }
      return back();
    } catch (err) {
      console.warn(`[report-private-layers] post ${id}: ${err?.code || err?.message || err}`);
      if (!res.headersSent) {
        message(res, 500, lang, t("projectReports.privateLayers.pageHeading", lang), t("projectReports.error.generic", lang));
      }
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  return router;
}

/** Does a rendered page carry the choice form (and so need the toggle script)? */
function needsChoiceScript(blocks) {
  return blocks.some((block) => typeof block === "string" && block.includes("data-rpl-form"));
}

export default reportPrivateLayersRouter;