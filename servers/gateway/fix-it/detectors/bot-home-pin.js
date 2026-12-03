/**
 * Fix-it detector: a bot's HOME PROJECT needs the owner's answer before its rows may sync (F1 §3.3,
 * PR2 T11).
 *
 * The converter (`servers/gateway/boot/bot-home-pin.js`) decides, per verified and enabled bot with no
 * `home_project_uuid`, whether the pin can be written on its own. It writes one when every paired peer
 * answered "unknown" (or there are no peer entries). Everything else lands HERE, in the owner's
 * review:
 *
 *   - a peer that KNOWS the uuid, shown as "on <peer> this uuid is '<name>'" — the one independent
 *     signal about what that uuid means, because `project_spaces.uuid`, the project NAME and
 *     `memories.project_uuid` are all bot-writable;
 *   - agreeing names do NOT auto-pin (a full relabel swaps the names too): the card only pre-ticks the
 *     match with a line that says a name can be changed here;
 *   - a peer unreachable for 7 days ("could not ask"), with a bad signature counting as unreachable;
 *   - a project that is archived, or a uuid another bot's home project already pins for a different
 *     project.
 *
 * "Pin" writes the pin through `writeBotDef` (via the converter's `pinReviewedBot`, which re-reads the
 * row AND the project's uuid, so a project that moved under the card is refused rather than confirmed
 * blindly). "Not now" is the dashboard's standard dismiss every card carries (`fixit.notNow`): the
 * review entry stays, the door stays closed, and the next hourly pass re-raises the card when the
 * dismissal window elapses.
 *
 * EVERY DISPLAYED VALUE IS ESCAPED. The peer's name, its name for the project and the local project
 * name all come out of crow.db (bot-writable), so each is flattened to one printable line (control and
 * C1 characters shown as `\uXXXX`, `'` and `"` escaped) and capped. The stored `fix_it_items` title
 * and body are never rendered for this source (the retired-bundle rule): the whole card is built in
 * code, in the dashboard's own language.
 *
 * The action handler re-checks the OWNER gates itself — a live dashboard session, never a relayed
 * socket, never a Funnel request — even though the route it hangs off already sits behind
 * `dashboardAuth`, so the verb fails closed wherever it is mounted.
 */
import { isRelayedSocket } from "../../../shared/bot-doors.js";
import { escapeHtml } from "../../dashboard/shared/components.js";
import { csrfInput } from "../../dashboard/shared/csrf-input.js";
import { fill, t } from "../../dashboard/shared/i18n.js";
import * as store from "../../../shared/fix-it/store.js";
import {
  clearHomePinReview, pinReviewedBot, readHomePinState,
} from "../../../shared/bot-home-pin.js";

/** This detector's source name. */
export const SOURCE = "bot-home-pin";

/** The same value, for a caller that prefers a namespaced constant (the sync-outbox card's shape). */
export const HOME_PIN_SOURCE = SOURCE;

/** The POST action name the card's Pin form carries (`/dashboard/fix-it/action`). */
export const HOME_PIN_ACTION = "bot-home-pin";

const LANG = (lang) => (lang === "es" ? "es" : "en");

/** A bot id this card may act on (the same shape the definition table accepts). */
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;

/**
 * One bot-written value as ONE printable line: C0/C1 controls, format characters and line/paragraph
 * separators become their `\uXXXX` spelling, so nothing can repaint a line or hide inside one.
 */
function shown(value, max = 200) {
  return Array.from(String(value ?? ""))
    .slice(0, max)
    .map((ch) => {
      const code = ch.codePointAt(0);
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
        return `\\u${code.toString(16).padStart(4, "0")}`;
      }
      return ch;
    })
    .join("");
}

/** `shown` then HTML-escaped (quotes included: the words land inside attributes too). */
const esc = (value, max = 200) => escapeHtml(shown(value, max)).replace(/'/g, "&#39;");

/** The card's title, in the dashboard's language: the bot that needs an answer. */
export function cardTitleFor(entry, lang = "en") {
  const bot = shown(entry?.display_name || entry?.bot_id || "", 80);
  return fill(t("botHomePin.titleFor", LANG(lang)), { bot });
}

/** The card's body text, in the dashboard's language. */
export function cardWhy(lang = "en") {
  return t("botHomePin.why", LANG(lang));
}

/** One peer's line: what that peer calls the uuid, or that it could not be asked. */
function peerLine(peer, lang) {
  const peerName = shown(peer.peer_name || peer.peer_id, 80);
  if (peer.unreachable) return fill(t("botHomePin.peerUnreachable", LANG(lang)), { peer: peerName });
  if (peer.archived) return fill(t("botHomePin.peerArchived", LANG(lang)), { peer: peerName });
  return fill(t("botHomePin.peerLine", LANG(lang)), { peer: peerName, name: shown(peer.name ?? "", 120) });
}

/** Where a card form sends the owner back: the two code-held targets only. */
function returnTargetOfReq(req) {
  return String(req?.path || "").includes("/perch") ? "sheet" : "nest";
}

const hidden = (name, value) => `<input type="hidden" name="${esc(name, 40)}" value="${esc(value, 200)}">`;

/**
 * The card's model, rendered here in code so no stored `fix_it_items` value is ever displayed.
 *
 * @returns {Promise<{id: number, count: number, title: string, why: string, remedies: object[],
 *   details: object[], html: string}>}
 */
export async function botHomePinCardModel(item, { lang = "en", req = null, db = null } = {}) {
  const language = LANG(lang);
  const base = { id: item?.id, count: item?.count ?? 1, remedies: [], details: [] };
  const botId = typeof item?.context?.bot === "string" ? item.context.bot : (typeof item?.dedupKey === "string" ? item.dedupKey : "");
  const state = readHomePinState();
  const entry = BOT_ID_RE.test(botId) ? state.review[botId] : null;
  if (!entry) {
    // The question is gone (answered elsewhere, or the bot was moved): say so rather than render a
    // click that would be refused. The stored row is never read.
    return {
      ...base,
      title: botId ? cardTitleFor({ bot_id: botId }, language) : t("botHomePin.goneTitle", language),
      why: t("botHomePin.gone", language),
      html: "",
    };
  }
  const ret = returnTargetOfReq(req);
  const peers = entry.peers
    .map((peer) => `<li>${esc(peerLine(peer, language), 240)}</li>`)
    .join("");
  const namesMatch = entry.names_match ? `<p class="fixit-homepin-note">${esc(t("botHomePin.namesMatch", language))}</p>` : "";
  const pinForm = `<form method="POST" action="/dashboard/fix-it/action" class="fixit-homepin-form">${csrfInput(req)}`
    + hidden("action", HOME_PIN_ACTION) + hidden("op", "pin") + hidden("bot", botId) + hidden("return", ret)
    + `<button type="submit" class="btn btn-secondary">${esc(t("botHomePin.pin", language))}</button></form>`;
  const html = `<div class="fixit-homepin" data-home-pin="${esc(botId, 128)}" data-home-pin-reason="${esc(entry.reason, 40)}">
      <p class="fixit-homepin-line">${esc(fill(t("botHomePin.localLine", language), { project: shown(entry.project_name, 120) }))}</p>
      <p class="fixit-homepin-uuid"><code>${esc(fill(t("botHomePin.uuidLine", language), { uuid: entry.uuid }), 80)}</code></p>
      ${peers ? `<ul class="fixit-homepin-peers">${peers}</ul>` : ""}
      ${namesMatch}
      <div class="fixit-homepin-actions">${pinForm}</div>
    </div>`;
  return { ...base, title: cardTitleFor(entry, language), why: cardWhy(language), html };
}

/**
 * Reconcile the cards with the host state file: one card per bot waiting for the owner, and every
 * other card of this source resolved. Called by the converter after a pass and by the boot check.
 * Never throws into boot (the caller catches; a card is not a boot blocker).
 */
export async function syncBotHomePinCards(db) {
  if (!db || typeof db.execute !== "function") return { open: 0 };
  const state = readHomePinState();
  const waiting = Object.keys(state.review).filter((botId) => BOT_ID_RE.test(botId));
  // A pass that changes nothing re-upserts nothing: `upsertItem` bumps `count`, and an hourly check
  // would otherwise turn one waiting bot into a ×240 badge after ten days.
  const open = new Map();
  for (const item of await store.listBySource(db, SOURCE)) {
    if (item.status === "pending") open.set(item.dedupKey, item);
  }
  for (const botId of waiting) {
    const entry = state.review[botId];
    const title = cardTitleFor(entry, "en");
    const why = cardWhy("en");
    const prior = open.get(botId);
    if (prior && prior.title === title && prior.why === why && prior.context?.uuid === entry.uuid) continue;
    await store.upsertItem(db, {
      source: SOURCE,
      dedupKey: botId,
      // Stored in EN (a boot pass has no language); the card renders every word from code in the
      // dashboard's own language (the retired-bundle rule).
      title,
      why,
      severity: "warn",
      remedies: [],
      context: { bot: botId, uuid: entry.uuid },
    });
  }
  const keep = new Set(waiting);
  const { rows } = await db.execute({
    sql: "SELECT dedup_key FROM fix_it_items WHERE source=? AND status='pending'",
    args: [SOURCE],
  });
  for (const row of rows || []) {
    if (!keep.has(String(row.dedup_key))) await store.resolveByKey(db, SOURCE, String(row.dedup_key));
  }
  return { open: waiting.length };
}

/** May this request act on the card? A live dashboard session, no relayed socket, no Funnel. */
export function ownerActionAllowed(req) {
  if (!req || typeof req !== "object") return false;
  if (isRelayedSocket(req.socket)) return false;
  // The Funnel marker (isAllowedNetwork's own first rule): a Funnel client cannot remove it.
  if (req.headers && req.headers["tailscale-funnel-request"]) return false;
  // `dashboardAuth` sets this only for a valid owner session on an allowed network.
  return typeof req.dashboardSession === "string" && req.dashboardSession !== "";
}

/**
 * POST /dashboard/fix-it/action with `action=bot-home-pin`: the card's Pin verb.
 *
 * The bot comes from a body value, so it is checked against the state file's pending entries only —
 * a crafted POST cannot pin an arbitrary bot, and a bot whose question was answered elsewhere answers
 * `fixit_bot_home_pin_stale` instead of writing anything.
 */
export async function handleBotHomePinCardAction(req, res, { db, returnTo } = {}) {
  if (!ownerActionAllowed(req)) return returnTo("fixit_error");
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const op = typeof body.op === "string" ? body.op : "";
  const botId = typeof body.bot === "string" ? body.bot : "";
  if (op !== "pin" || !BOT_ID_RE.test(botId)) return returnTo("fixit_error");
  const entry = readHomePinState().review[botId];
  if (!entry) return returnTo("fixit_bot_home_pin_stale");
  try {
    const r = await pinReviewedBot(db, { botId, uuid: entry.uuid });
    if (r.ok) {
      clearHomePinReview(botId);
      await syncBotHomePinCards(db);
      return returnTo("fixit_bot_home_pinned");
    }
    if (r.reason === "uuid-changed") {
      // The project moved under the card: drop the entry (the next pass asks again) and say so.
      clearHomePinReview(botId);
      await syncBotHomePinCards(db);
      return returnTo("fixit_bot_home_pin_changed");
    }
    return returnTo("fixit_bot_home_pin_refused");
  } catch (err) {
    console.error(`[bot-home-pin] the review action failed: ${err?.message ?? err}`);
    return returnTo("fixit_error");
  }
}

export default {
  source: SOURCE,
  // Nothing emits an event for a waiting pin: it is a BOOT check, like the retired-bundle card, and it
  // resolves itself as soon as nothing is waiting.
  events: [],
  async onEvent() {},
  /**
   * Keep one card per waiting bot open, and resolve the rest. Never throws into boot.
   *
   * `opts`: `{ db }` — the store's own client by default (the fix-it store carries it).
   */
  async check(store_, opts = {}) {
    const db = opts.db || store_.db || null;
    if (!db || typeof db.execute !== "function") return { open: 0 };
    try {
      return await syncBotHomePinCards(db);
    } catch {
      return { open: 0 };
    }
  },
};