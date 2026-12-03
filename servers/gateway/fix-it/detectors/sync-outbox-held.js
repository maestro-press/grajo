/**
 * Fix-it detector: sync changes Crow REFUSED to send because it could not verify who wrote them
 * (F1 §2.5) — the owner's review card, with the CLI (`scripts/cli/sync-outbox-review.mjs`) as its
 * shell-side twin.
 *
 * `sync_outbox` is how a change written with no live sync manager reaches paired peers later, and
 * crow.db is bound read-write into every contained bot. Since F1 a queued row is SEALED (a keyed MAC
 * over its whole tuple, under a key only the gateway and the owner's own stdio processes hold), and
 * the drain only ever claims a sealed row: an UNSEALED row — a raw INSERT, a row queued by a process
 * still running old code across the deploy, a row whose MAC is under a key that has since been reset
 * — is HELD. Held is not a ledger state: the row simply waits, is never sent, and is never purged
 * unseen. This card is where the owner sees it.
 *
 * TWO CLASSES, FROM THE HOST LEDGER (design §2.5, N4 v). A held row's own `author` and `created_at`
 * are bot-writable, so nothing on the row can name a class. `sync-outbox-review --close-window` (run
 * once the stale writers and the bots are stopped) records the exact SET of held ids and digests in
 * `<CROW_HOME>/secrets/sync-outbox-generations.json`; a held row is in the DEPLOY-WINDOW class only
 * while it is in that set and its tuple (`table_name`, `op`, `row_json`) is unchanged, and everything
 * else is POST-WINDOW ("probably not from you"). The deploy-window class is listed first, groups are
 * by (table, op) with counts, oldest first, and the rows are paged.
 *
 * EVERY DISPLAYED VALUE IS ESCAPED. The author is always "unknown (unsealed)" — the row's own column
 * is never shown (N4 i). The payload appears only inside a collapsed `details`, escaped. The card
 * carries each row's digest `D` — sha256 over the WHOLE reviewed tuple (table, op and payload), so a
 * changed table or op cannot keep the reviewed digest — which is exactly what "send anyway" (this
 * card, or `--send <id> --digest <D>`) requires back.
 *
 * ONE ITEM, NOT ONE PER ROW: a 5000-row deploy window would otherwise open 5000 cards. `check()`
 * keeps a single card open while anything is held and resolves it the moment nothing is.
 *
 * The card's words come from the dashboard's i18n table in code (the retired-bundle rule: a stored
 * `fix_it_items` title/why is a crow.db value and is never rendered for this source). The action
 * handler re-checks the OWNER gates itself — a live dashboard session, never a relayed socket, never
 * a Funnel request — even though the route it hangs off (`/dashboard/fix-it/action`) already sits
 * behind `dashboardAuth`, so the verbs here fail closed wherever they are mounted.
 */
import { isRelayedSocket } from "../../../shared/bot-doors.js";
import { escapeHtml } from "../../dashboard/shared/components.js";
import { csrfInput } from "../../dashboard/shared/csrf-input.js";
import { fill, t } from "../../dashboard/shared/i18n.js";
import * as review from "../../../shared/sync-outbox-review.js";

export const SOURCE = "sync-outbox-held";

/** The one i18n key the author label always comes from (never the row's own column). */
export const AUTHOR_KEY = review.AUTHOR_KEY;

/** One card while anything is held. */
export const dedupKeyFor = () => "held";

const LANG = (lang) => (lang === "es" ? "es" : "en");
const esc = (v) => escapeHtml(String(v ?? ""));

/** The card's title. */
export function cardTitle(lang = "en") {
  return t("syncOutbox.heldTitle", LANG(lang));
}

/** The card's body, in the dashboard's language: what is waiting and that nothing was sent. */
export function cardWhy(lang = "en") {
  return t("syncOutbox.reviewWhy", LANG(lang));
}

/**
 * Where a card form sends the owner back: the two code-held targets only, decided from the path the
 * card was rendered on (never from request input the redirect would echo).
 */
function returnTargetOfReq(req) {
  return String(req?.path || "").includes("/perch") ? "sheet" : "nest";
}

/** The page a request asks for: 1 when absent or garbage. */
export function pageOf(req) {
  const raw = req?.query && typeof req.query === "object" ? req.query.held_page : null;
  const n = Number.parseInt(String(Array.isArray(raw) ? raw[0] : raw ?? ""), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 1;
}

/**
 * The classic Nest, as a LINK: a bare /dashboard/nest is a landing in the new shell (303 to Chat), so a
 * link that means the classic Nest carries a query (the same rule `fix-it/flash.js`'s RETURN_TARGETS
 * follows).
 */
const NEST_LINK = "/dashboard/nest?open=1";

/** The page's own URL with a different `held_page` (keeps the sheet's `?sheet=attention`). */
function pageHref(req, page) {
  const params = new URLSearchParams();
  const query = req?.query && typeof req.query === "object" ? req.query : {};
  for (const [key, value] of Object.entries(query)) {
    if (key === "held_page") continue;
    if (typeof value === "string") params.set(key, value);
  }
  params.set("held_page", String(page));
  const path = typeof req?.path === "string" && req.path.startsWith("/") ? req.path : NEST_LINK;
  return `${path}${path.includes("?") ? "&" : "?"}${params.toString()}`;
}

/** A hidden field, escaped. */
const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

/** The two verbs a single row offers (send is absent when the row can never be sent). */
function rowActions(row, { ret, req, lang }) {
  const shared = hidden("action", "sync-outbox") + hidden("id", row.id) + hidden("return", ret);
  const send = row.refusal
    ? `<div class="fixit-sync-refused">${esc(t("syncOutbox.reviewSendRefused", lang))}: ${esc(t(review.REFUSAL_FLASH_KEYS[row.refusal] || "fixit.flash.syncRefused", lang))}</div>`
    : `<form method="POST" action="/dashboard/fix-it/action" class="fixit-sync-form">${csrfInput(req)}`
      + `${shared}${hidden("op", "send")}${hidden("digest", row.digest)}`
      + `<button type="submit" class="btn btn-secondary">${esc(t("syncOutbox.reviewSend", lang))}</button></form>`;
  const discard = `<form method="POST" action="/dashboard/fix-it/action" class="fixit-sync-form">${csrfInput(req)}`
    + `${shared}${hidden("op", "discard")}`
    + `<button type="submit" class="btn btn-text">${esc(t("syncOutbox.reviewDiscard", lang))}</button></form>`;
  return send + discard;
}

/** One row (and its collapsed payload). Every value is bot-written, so it is escaped twice: `shown`
 *  makes control and invisible characters visible, `esc` keeps it out of the markup. */
function rowHtml(row, { ret, req, lang }) {
  const payload = review.payloadForDisplay(row.rawJson);
  const warning = row.notABotChange
    ? `<div class="fixit-sync-note">${esc(t("syncOutbox.reviewNotBotChange", lang))}</div>`
    : "";
  return `<tr data-sync-held-row="${esc(row.id)}">
      <td><code>${esc(row.key)}</code><div class="fixit-sync-note">${esc(review.shown(row.table))} · ${esc(review.shown(row.op))}</div></td>
      <td>${esc(fill(t("syncOutbox.reviewWhen", lang), { when: review.shown(row.created_at, 30) }))}</td>
      <td>${esc(row.author)}</td>
      <td><code class="fixit-sync-digest">${esc(review.shown(row.digest, 64))}</code></td>
      <td>${warning}${rowActions(row, { ret, req, lang })}</td>
    </tr>
    <tr class="fixit-sync-payload-row"><td colspan="5">
      <details><summary>${esc(t("syncOutbox.reviewShowPayload", lang))}</summary>
        <pre class="fixit-sync-payload">${esc(payload)}</pre>
        <p class="fixit-sync-note">${esc(t("syncOutbox.reviewPayloadNote", lang))}</p>
      </details>
    </td></tr>`;
}

/** The groups of one class, each with its "discard all" verb. */
function groupsHtml(groups, { ret, req, lang }) {
  if (groups.length === 0) return "";
  const rows = groups.map((g) => `<tr>
      <td>${esc(fill(t("syncOutbox.reviewGroupLine", lang), { count: g.count, table: review.shown(g.table), op: review.shown(g.op) }))}</td>
      <td><form method="POST" action="/dashboard/fix-it/action" class="fixit-sync-form">${csrfInput(req)}`
      + `${hidden("action", "sync-outbox")}${hidden("op", "discard-group")}${hidden("table", g.table)}`
      + `${hidden("opName", g.op)}${hidden("klass", g.klass)}${hidden("return", ret)}`
      + `<button type="submit" class="btn btn-text">${esc(fill(t("syncOutbox.reviewDiscardGroup", lang), { count: g.count }))}</button>`
      + `</form></td></tr>`).join("");
  return `<table class="fixit-sync-groups"><tbody>${rows}</tbody></table>`;
}

/** One class's section: its heading and body, its groups, then its page of rows. */
function classSection({ klass, rows, groups, lang, ret, req }) {
  if (rows.length === 0) return "";
  const deploy = klass === review.CLASS_DEPLOY;
  const title = deploy ? t("syncOutbox.reviewTitleDeploy", lang) : t("syncOutbox.reviewTitlePost", lang);
  const why = deploy ? t("syncOutbox.reviewWhyDeploy", lang) : t("syncOutbox.reviewWhyPost", lang);
  return `<section class="fixit-sync-class" data-sync-held-class="${esc(klass)}">
      <h4 class="fixit-sync-class-title">${esc(title)}</h4>
      <p class="fixit-sync-note">${esc(why)}</p>
      ${groupsHtml(groups, { ret, req, lang })}
      <table class="fixit-sync-rows"><tbody>${rows.map((r) => rowHtml(r, { ret, req, lang })).join("")}</tbody></table>
    </section>`;
}

/**
 * The card's model, rendered here in code so no stored `fix_it_items` value is ever displayed.
 *
 * @returns {Promise<{id: number, count: number, title: string, why: string, remedies: object[],
 *   details: object[], html: string}>}
 */
export async function syncOutboxCardModel(item, { lang = "en", req = null, db = null } = {}) {
  const language = LANG(lang);
  const base = { id: item?.id, count: item?.count ?? 1, remedies: [], details: [] };
  const title = cardTitle(language);
  if (!db || typeof db.execute !== "function") {
    return { ...base, title, why: cardWhy(language), html: "" };
  }
  const listing = await review.listHeldChanges(db, { now: Date.now(), lang: language });
  if (!listing.ok) {
    // A review that cannot read the outbox says so rather than showing an empty list.
    return { ...base, title, why: fill(t("syncOutbox.reviewUnreadable", language), {}), html: "" };
  }
  if (listing.total === 0) return { ...base, title, why: cardWhy(language), html: "" };

  const ret = returnTargetOfReq(req);
  const deployRows = listing.rows.filter((r) => r.klass === review.CLASS_DEPLOY);
  const postRows = listing.rows.filter((r) => r.klass === review.CLASS_POST);
  const ordered = [...deployRows, ...postRows];
  const pages = Math.max(1, Math.ceil(ordered.length / review.REVIEW_PAGE_SIZE));
  const page = Math.min(pageOf(req), pages);
  const from = (page - 1) * review.REVIEW_PAGE_SIZE;
  const pageRows = ordered.slice(from, from + review.REVIEW_PAGE_SIZE);
  const deployCount = deployRows.length;
  const postCount = postRows.length;

  // The payload is read for THIS page only (a flood must not put 5000 bodies on a page).
  const payloadById = new Map();
  for (const row of pageRows) {
    const full = await review.readHeldRow(db, row.id);
    payloadById.set(row.id, full ? full.row_json : "");
  }
  const withPayload = pageRows.map((r) => ({ ...r, rawJson: payloadById.get(r.id) ?? "" }));

  const body = [
    classSection({ klass: review.CLASS_DEPLOY, lang: language, ret, req, groups: listing.groups.filter((g) => g.klass === review.CLASS_DEPLOY), rows: withPayload.filter((r) => r.klass === review.CLASS_DEPLOY) }),
    classSection({ klass: review.CLASS_POST, lang: language, ret, req, groups: listing.groups.filter((g) => g.klass === review.CLASS_POST), rows: withPayload.filter((r) => r.klass === review.CLASS_POST) }),
  ].join("");

  const counts = fill(t("syncOutbox.reviewCounts", language), {
    held: listing.capped ? `${listing.total} (${t("syncOutbox.reviewCapped", language)})` : listing.total,
    deploy: deployCount,
    post: postCount,
  });
  const pager = pages > 1
    ? `<div class="fixit-sync-pager">`
      + (page > 1 ? `<a href="${esc(pageHref(req, page - 1))}">${esc(t("syncOutbox.reviewPageNewer", language))}</a> ` : "")
      + `<span>${esc(fill(t("syncOutbox.reviewPage", language), { from: from + 1, to: from + pageRows.length, total: ordered.length }))}</span>`
      + (page < pages ? ` <a href="${esc(pageHref(req, page + 1))}" data-sync-held-next>${esc(t("syncOutbox.reviewPageOlder", language))}</a>` : "")
      + `</div>`
    : "";

  return {
    ...base,
    title,
    why: `${cardWhy(language)} ${counts}`,
    html: `${body}${pager}`,
  };
}

/** May this request act on a held row? A live dashboard session, no relayed socket, no Funnel. */
export function ownerActionAllowed(req) {
  if (!req || typeof req !== "object") return false;
  if (isRelayedSocket(req.socket)) return false;
  // The Funnel marker (isAllowedNetwork's own first rule): a Funnel client cannot remove it.
  if (req.headers && req.headers["tailscale-funnel-request"]) return false;
  // `dashboardAuth` sets this only for a valid owner session on an allowed network.
  return typeof req.dashboardSession === "string" && req.dashboardSession !== "";
}

/** The flash code one send refusal deserves (§2.5). */
function flashForRefusal(reason) {
  switch (reason) {
    case "digest-stale": return "fixit_sync_refused_stale";
    case "never-sends": return "fixit_sync_refused_never";
    case "id-range": return "fixit_sync_refused_id";
    default: return "fixit_sync_refused";
  }
}

/**
 * POST /dashboard/fix-it/action with `action=sync-outbox`: the card's three verbs.
 *
 * Every field is re-validated here and in the review core (`servers/shared/sync-outbox-review.js`);
 * a body value never selects anything but a row id, the digest the owner was shown, and a group.
 *
 * @param {object} req
 * @param {object} res
 * @param {{db: object, returnTo: (flash: string, params?: object) => void}} deps
 */
export async function handleSyncOutboxCardAction(req, res, { db, returnTo } = {}) {
  if (!ownerActionAllowed(req)) return returnTo("fixit_error");
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const op = typeof body.op === "string" ? body.op : "";
  try {
    if (op === "send") {
      const r = await review.sendHeldRow(db, { id: body.id, digest: body.digest });
      return returnTo(r.ok ? "fixit_sync_sent" : flashForRefusal(r.reason));
    }
    if (op === "discard") {
      const r = await review.discardHeldRow(db, body.id);
      return returnTo(r.ok ? "fixit_sync_discarded" : "fixit_error");
    }
    if (op === "discard-group") {
      const r = await review.discardHeldGroup(db, { klass: body.klass, table: body.table, op: body.opName });
      return returnTo(r.ok ? "fixit_sync_discarded" : "fixit_error");
    }
  } catch (err) {
    console.error(`[sync-outbox] the review action failed: ${err?.message ?? err}`);
  }
  return returnTo("fixit_error");
}

export default {
  source: SOURCE,
  // Nothing emits an event for a held row: it is a BOOT check, like the retired-bundle card, and it
  // resolves itself as soon as nothing is held.
  events: [],
  async onEvent() {},
  /**
   * Keep ONE card open while anything is held, and resolve it when nothing is. Never throws into
   * boot (`runBootChecks` isolates a detector, but a review that cannot read the outbox is expected).
   *
   * `opts`: `{ db }` — the store's own client by default (the fix-it store carries it).
   */
  async check(store, opts = {}) {
    const db = opts.db || store.db || null;
    if (!db || typeof db.execute !== "function") return { held: 0 };
    let total = 0;
    try {
      total = await review.countHeldRows(db);
    } catch {
      return { held: 0 };
    }
    if (total === 0) {
      try { await store.resolveByKey(SOURCE, dedupKeyFor()); } catch { /* no row yet */ }
      return { held: 0 };
    }
    await store.upsertItem({
      source: SOURCE,
      dedupKey: dedupKeyFor(),
      // Stored in EN (a boot pass has no language); the card renders every word from code in the
      // dashboard's own language (the retired-bundle rule).
      title: cardTitle("en"),
      why: cardWhy("en"),
      severity: "warn",
      remedies: [],
      context: {},
    });
    return { held: total };
  },
};