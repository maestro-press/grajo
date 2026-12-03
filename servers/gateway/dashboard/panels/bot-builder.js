/**
 * Bot Builder Panel — thin orchestrator.
 *
 * Wires together panels/bot-builder/ submodules: css, data-queries, peer-edit,
 * api-handlers, editor, html. Same manifest shape as the monolithic original.
 */
import { botBuilderStyles } from "./bot-builder/css.js";
import { tableMissing } from "./bot-builder/data-queries.js";
import { escapeHtml, section } from "../shared/components.js";
import { t, fill } from "../shared/i18n.js";
import { botRuntimeActive } from "./bot-runtime-flag.js";
import { handlePeerEdit } from "./bot-builder/peer-edit.js";
import { handleBotBuilderPost } from "./bot-builder/api-handlers.js";
import { renderBotEditor } from "./bot-builder/editor.js";
import { renderBotList } from "./bot-builder/html.js";
import { renderWizard } from "./bot-builder/wizard.js";
import { renderDeleteConfirm } from "./bot-builder/delete-bot.js";
import { isFingerprint } from "../../../shared/bot-git/host-keys.js";
import { renderVoiceBotEditor, VOICE_ERROR_KEYS } from "./bot-builder/voice-bot-editor.js";
import { isVoiceBotId } from "../../../shared/voice-bot.js";
import { HOME_PROJECT_UUID_KEY, homePinOf } from "../../../shared/bot-home-pin.js";
import { homePinConfirmation } from "./bot-builder/home-pin.js";

const PAGE_CSS = botBuilderStyles();

// ?error= codes that have their own words (the Crow voice bot's refusals and
// its editor's saves); every other code keeps rendering raw.
const ERROR_KEYS = {
  voice_bot_readonly: "botbuilder.voiceBotReadonly",
  voice_bot_permanent: "botbuilder.voiceBotPermanent",
  ...VOICE_ERROR_KEYS,
  // Per-bot git access (Safety tab): git-access.js redirects the refusal as a
  // fixed code (never a filesystem message), and each code is the SAME sentence
  // the Git access card shows for that state — one wording, two places.
  git_owner_only: "botbuilder.gitOwnerOnly",
  git_no_bwrap: "botbuilder.gitNoBwrap",
  git_no_pidns: "botbuilder.gitNoPidns",
  git_old_bwrap: "botbuilder.gitOldBwrap",
  git_policy: "botbuilder.gitPolicy",
  git_no_tools: "botbuilder.gitNoTools",
  git_bad_path: "botbuilder.gitBadPath",
  git_contained: "botbuilder.gitContained",
  git_already_on: "botbuilder.gitAlreadyOn",
  git_key_failed: "botbuilder.gitKeyFailed",
  git_off_failed: "botbuilder.gitOffFailed",
  git_unsupported: "botbuilder.gitUnsupported",
  // The host-confirm and connection-test refusals (C3, C4). Same rule: a fixed
  // code, never a filesystem or ssh message.
  git_host_invalid: "botbuilder.gitHostInvalid",
  git_host_pinned: "botbuilder.gitHostPinnedErr",
  git_scan_empty: "botbuilder.gitScanEmpty",
  git_scan_stale: "botbuilder.gitScanStale",
  git_host_failed: "botbuilder.gitHostFailed",
  git_not_on: "botbuilder.gitNotOn",
  git_test_invalid: "botbuilder.gitTestInvalid",
};

// C4 Task 8: q.error="engine_required" / q.warn="bot_runtime_off" are the
// ONLY two values these params ever carry from api-handlers.js's Task 7
// gate (the gateways-tab save redirect) — every other error/warn value
// keeps rendering raw (baseNotice/warnNotice below), unchanged from before
// this task. Both banners carry a button engine-gate-client.js wires up
// (the script ships on every editor tab; see editor.js).
function engineRequiredBanner(lang) {
  return `<p class="btb-notice-err">${escapeHtml(t("botbuilder.engineGateBannerErrorBody", lang))} ` +
    `<button type="button" id="engine-gate-open-btn" class="btb-btn btb-btn-sm btb-btn-inline">` +
    `${escapeHtml(t("botbuilder.engineGateInstallBtn", lang))}</button></p>`;
}
function botRuntimeOffBanner(lang) {
  return `<p class="btb-notice-warn">${escapeHtml(t("botbuilder.runtimeOffBannerBody", lang))} ` +
    `<button type="button" id="bot-runtime-enable-btn" class="btb-btn btb-btn-sm btb-btn-inline">` +
    `${escapeHtml(t("botbuilder.runtimeOffEnableBtn", lang))}</button> ` +
    `<span id="bot-runtime-enable-status" class="btb-hint"></span></p>`;
}

/**
 * `?warn=` as a LIST. One save can raise more than one independent warning
 * (e.g. an engine channel on a disarmed runtime alongside a free-form field
 * error), and api-handlers appends each as its own `&warn=` — which express's
 * query parser hands back as an array. Rendering `String(q.warn)` on that
 * array would print the values comma-joined as raw text and drop both
 * banners. Single-value `?warn=` is unchanged, and free-form warn strings are
 * NOT split on anything (several of them legitimately contain commas).
 */
function warnValues(raw) {
  if (raw == null) return [];
  return (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
}

/**
 * The deleted notice's git half (per-bot git access, C5): the delete handler
 * passes the removed key's fingerprint, so the owner is told on the same page
 * which deploy key to take off the forge. Only the exact `SHA256:` fingerprint
 * shape is rendered — anything else in the query string is dropped instead of
 * printed.
 */
function deletedGitNote(q, lang) {
  const fp = isFingerprint(q && q.git_fp) ? q.git_fp : null;
  if (!fp) return "";
  return " " + escapeHtml(fill(t("botbuilder.delGitKeyNotice", lang), { fp }));
}

/** The two `?pin=` codes the save handlers may send; anything else renders nothing. */
const PIN_NOTICE_CODES = Object.freeze({ pinned: true, pending: true });

/**
 * The save confirmation's home-project pin line, keyed by an ENUM (`?pin=pinned|pending`).
 *
 * The query string is attacker-controlled, so it is NEVER rendered: a crafted link could otherwise
 * put an arbitrary sentence in Crow's own status notice. Only the enum is read, and the project's
 * name and the pinned uuid come from this instance's own rows (read here, escaped here). The same
 * sentence composer the save handlers use (`homePinConfirmation`) fills the i18n text.
 *
 * Exported for the test that pins the enum rule.
 *
 * @returns {Promise<string>} the notice's HTML, or "" when there is nothing to say
 */
export async function pinNoticeHtml(q, db, lang) {
  const code = typeof q?.pin === "string" ? q.pin : "";
  if (!Object.hasOwn(PIN_NOTICE_CODES, code)) return "";
  const botId = typeof q?.bot === "string" ? q.bot : "";
  if (!botId) return "";

  let row = null;
  try {
    const { rows } = await db.execute({ sql: "SELECT definition, project_id FROM pi_bot_defs WHERE bot_id = ?", args: [botId] });
    row = rows?.[0] || null;
  } catch { row = null; }

  let projectName = "";
  if (row && row.project_id != null) {
    try {
      const { rows } = await db.execute({ sql: "SELECT name FROM project_spaces WHERE id = ?", args: [Number(row.project_id)] });
      projectName = rows?.[0]?.name ? String(rows[0].name).slice(0, 120) : "";
    } catch { projectName = ""; }
  }

  let text = null;
  if (code === "pending") {
    if (!projectName) return "";
    text = homePinConfirmation({ action: "review", project_name: projectName }, lang);
  } else {
    let uuid = null;
    try {
      const def = row ? JSON.parse(String(row.definition || "{}")) : null;
      uuid = homePinOf({ [HOME_PROJECT_UUID_KEY]: def?.[HOME_PROJECT_UUID_KEY] });
    } catch { uuid = null; }
    text = uuid && projectName
      ? homePinConfirmation({ uuid, project_name: projectName }, lang)
      : t("fixit.flash.botHomePinned", lang);
  }
  if (!text) return "";
  return `<p class="btb-notice-ok" role="status">${escapeHtml(text.slice(0, 400))}</p>`;
}

export default {
  id: "bot-builder",
  name: "Bot Builder",
  icon: "tool",
  route: "/dashboard/bot-builder",
  navOrder: 14,
  category: "tools",

  async handler(req, res, { db, layout, lang, kioskAvailable = false }) {
    const notAvail = await tableMissing(db);

    // ---- F4a L3: remote edit of a TRUSTED PEER's bot (?peer=<instanceId>&bot=<botId>) ----
    // Runs BEFORE the notAvail gate (peer-edit works even when pi_bot_defs is missing here).
    if (await handlePeerEdit(req, res, { db, layout })) return;

    // ---- POST ----
    if (req.method === "POST" && !notAvail) {
      await handleBotBuilderPost(req, res, { db });
      if (res.headersSent) return;
    }

    if (notAvail) {
      return res.send(layout({
        title: "Bot Builder",
        content: section("Bot Builder",
          `<p>The Bot Builder tables are not initialized on this instance.</p>` +
          `<p>Run <code>npm run init-db</code> on the host whose crow.db this gateway uses, then reload.</p>`),
      }));
    }

    const runtimeActive = await botRuntimeActive(db);
    const runtimeBanner = runtimeActive ? "" :
      `<p class="btb-notice-warn">${escapeHtml(t("botbuilder.noticeRuntimeInactive", lang))}</p>`;

    const q = req.query || {};
    // ?created= renders as the review tab's callout (editor.js), not here —
    // both messages stacked read as a double banner (PR #191 review m2).
    const baseNotice = q.saved ? `<p class="btb-notice-ok" role="status">${escapeHtml(t("botbuilder.noticeSaved", lang))}</p>`
      : q.deleted ? `<p class="btb-notice-ok" role="status">${escapeHtml(fill(t("botbuilder.noticeDeleted", lang), { id: String(q.deleted) }))}${deletedGitNote(q, lang)}</p>`
      : q.error === "engine_required" ? engineRequiredBanner(lang)
      : typeof q.error === "string" && Object.hasOwn(ERROR_KEYS, q.error) ? `<p class="btb-notice-err">${escapeHtml(t(ERROR_KEYS[q.error], lang))}</p>`
      : q.error ? `<p class="btb-notice-err">${escapeHtml(String(q.error))}</p>` : "";
    // Soft, non-blocking warning (e.g. AI-tab model pair not in models.json).
    // Independent of the base notice so it can ride alongside a Saved.
    const warnNotice = warnValues(q.warn).map((w) =>
      w === "bot_runtime_off" ? botRuntimeOffBanner(lang)
        : `<p class="btb-notice-warn">${escapeHtml(w)}</p>`).join("");
    // F1 §3.3 (T11): the save confirmation's home-project pin line, keyed by an ENUM and composed
    // from this instance's own rows (see pinNoticeHtml) — never from the reflected query value.
    const pinNotice = await pinNoticeHtml(q, db, lang);
    const notice = runtimeBanner + baseNotice + pinNotice + warnNotice;

    // ---- guided-creation wizard (Item 5 PR1, spec §D1) ----
    // GET ?new=1 renders step 0 fresh. POST action="wizard_step" renders the
    // target step HERE (the POST path needs layout/lang, which api-handlers
    // doesn't receive — spec round-2 MINOR-4); the review step's
    // action="wizard_create" with nav="back" deliberately falls through
    // handleBotBuilderPost without sending, and re-renders here too.
    const bodyAction = req.method === "POST" ? String((req.body || {}).action || "") : "";
    if (bodyAction === "wizard_step" || bodyAction === "wizard_create" || (req.method !== "POST" && q.new)) {
      return renderWizard(req, res, { db, layout, lang, PAGE_CSS, notice });
    }

    // ---- the Crow voice editor: ?bot=crow.voice, whatever tab (or confirm_delete) says ----
    if (q.bot && isVoiceBotId(String(q.bot))) {
      return renderVoiceBotEditor(req, res, { db, layout, lang, PAGE_CSS, notice, kioskAvailable });
    }

    // ---- delete confirmation page (Item 5 PR2, spec §D5) — plain GET ----
    if (q.bot && q.confirm_delete) {
      let row = null;
      try {
        row = (await db.execute({ sql: "SELECT bot_id, display_name, definition FROM pi_bot_defs WHERE bot_id=?", args: [String(q.bot)] })).rows[0] || null;
      } catch { row = null; }
      if (!row) return res.redirectAfterPost("/dashboard/bot-builder?error=unknown_bot");
      return renderDeleteConfirm(req, res, { db, layout, lang, PAGE_CSS, bot: row });
    }

    // ---- editor for one bot (C5: delegated to editor.js) ----
    if (q.bot) {
      return renderBotEditor(req, res, { db, layout, lang, PAGE_CSS, botId: String(q.bot), notice, q });
    }

    // ---- list + create + run monitor (C6: delegated to html.js) ----
    return renderBotList(res, { db, layout, notice, PAGE_CSS, req, kioskAvailable });
  },
};
