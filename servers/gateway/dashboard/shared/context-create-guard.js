/**
 * The dashboard's context views and the reserved `bot.` namespace (F1 §3.5, T13).
 *
 * A bot's context sections live under `bot.<hex(utf8(bot_id))>.` (the sync door's prefix,
 * `servers/shared/sync-door-policy.js`). Owner surfaces must refuse to CREATE a key in that
 * namespace — a peer applies a `crow_context` insert as an upsert by `section_key`, so an owner-made
 * section carrying a bot's prefix could be overwritten by that bot on every peer — while the owner
 * may still EDIT and DELETE one: the section belongs to its bot, and the owner may fix or remove it.
 *
 * The Settings views (`shared-context`, `device-context`) are READ-ONLY today: they render what the
 * AI reads and send the operator to the `crow_add_context_section` tool to edit. This guard is the
 * one place their POST path asks, so a future create form (or a hand-made POST) cannot forget the
 * rule, and the refusal is shown in both languages. The MCP tool applies the SAME rule from the same
 * module (`planContextCreateKey`), so the two can never drift.
 */
import { escapeHtml } from "./components.js";
import { isBotContextKey } from "../../../shared/sync-door-policy.js";
import { t } from "./i18n.js";

/** The POST action names a context view could receive for "create a section". */
export const CONTEXT_CREATE_ACTIONS = Object.freeze([
  "add-context-section",
  "create-context-section",
  "add-section",
  "save-new-context-section",
]);

/** The query flag a refusal redirect carries (the notice below is rendered from it). */
export const CONTEXT_REFUSED_QUERY = "context_refused";
/** The one refusal reason it carries today. */
export const CONTEXT_REFUSED_RESERVED = "reserved";

/** The `section_key` a create POST names, from either spelling a form may use. */
function requestedKey(req) {
  const body = req && req.body ? req.body : {};
  const key = body.section_key ?? body.sectionKey;
  return typeof key === "string" ? key : "";
}

/**
 * Is this POST a CREATE of a reserved `bot.` key? True only for a create action that names one, so
 * every ordinary POST on these views falls through exactly as before.
 * @param {{body?: object}} req
 * @param {string} action
 * @returns {boolean}
 */
export function isReservedContextCreate(req, action) {
  if (!CONTEXT_CREATE_ACTIONS.includes(String(action))) return false;
  return isBotContextKey(requestedKey(req));
}

/** The redirect a refusing view answers with (it carries the reason, never the key). */
export function contextRefusedRedirect(sectionId, base) {
  const root = base || `/dashboard/settings?section=${encodeURIComponent(sectionId)}`;
  return `${root}&${CONTEXT_REFUSED_QUERY}=${CONTEXT_REFUSED_RESERVED}`;
}

/**
 * The notice a view renders after such a refusal, or "" when this render is not that one.
 * @param {{query?: object}} req the render request (the settings panel passes it through)
 * @param {string} lang
 * @returns {string}
 */
export function contextRefusedNotice(req, lang = "en") {
  const query = req && req.query ? req.query : {};
  if (query[CONTEXT_REFUSED_QUERY] !== CONTEXT_REFUSED_RESERVED) return "";
  return `
    <div style="padding:12px;border:1px solid var(--crow-border);border-left:3px solid var(--crow-accent);border-radius:4px;margin-bottom:1rem;font-size:0.85rem">
      ${escapeHtml(t("settings.contextBotKeyRefused", lang))}
    </div>`;
}