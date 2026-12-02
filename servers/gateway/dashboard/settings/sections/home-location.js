/**
 * Settings Section: Home location (Street address, City, State or region, ZIP or postal code).
 *
 * The value lives at `<CROW_HOME>/secrets/home-location.json` (servers/shared/home-location.js),
 * never in `crow.db`: `crow.db` is bound read-write into every contained bot, so an address stored
 * there is a value a bot could read or rewrite. The secrets directory is never bound into a
 * sandbox. Nothing on this page writes a settings row.
 *
 * THE WHOLE SECTION IS THE OWNER'S: `render`, `getPreview` and `handleAction` each require
 * `isLocalPasswordSessionOn(db, req)`. The manifest's `visibleTo` is the per-request hook the
 * settings registry/panel honour — it drops the menu row AND makes a direct GET or POST of this
 * section a 404 for every other session (SSO, peer, cross-host), with nothing written. The checks
 * inside the three methods are the section's own refusal, so a caller that reaches it some other
 * way still gets no form and no write.
 *
 * THE FORM NEVER ECHOES A SAVED VALUE: all four inputs render empty, every time, including after
 * an error. What is saved is reported as a word ("Saved" in the preview, the "already saved" line
 * above the form), never as the address.
 *
 * Every visible string comes from shared/i18n.js (`settings.section.homeLocation` and
 * `settings.homeLocation.*`); the generic "Save" is the existing `settings.save`.
 */

import { escapeHtml, formField } from "../../shared/components.js";
import { t } from "../../shared/i18n.js";
import { csrfInput } from "../../shared/csrf.js";
import { isLocalPasswordSessionOn } from "../../local-session.js";
import { resolveCrowHome } from "../../../../shared/crow-home.js";
import { clearHomeLocation, readHomeLocation, writeHomeLocation } from "../../../../shared/home-location.js";

/** The two actions this section owns. */
const SAVE = "save_home_location";
const CLEAR = "clear_home_location";

/** `?error=` codes this section redirects with, and the i18n key each one shows. */
const ERROR_KEYS = Object.freeze({
  "need-city-or-postal": "settings.homeLocation.errorNeedCityOrPostal",
  "control-chars": "settings.homeLocation.errorControlChars",
  "too-long": "settings.homeLocation.errorTooLong",
});

/** `?success=` codes. */
const SUCCESS_KEYS = Object.freeze({
  saved: "settings.homeLocation.successSaved",
  cleared: "settings.homeLocation.successCleared",
});

/** A `HomeLocationInvalid` reason as its `?error=` code; anything else is null (no approved line). */
function errorCodeFor(err) {
  if (err?.code !== "HomeLocationInvalid") return null;
  if (err.reason === "need_city_or_postal") return "need-city-or-postal";
  if (err.reason === "control_chars") return "control-chars";
  if (err.reason === "too_long") return "too-long";
  return null;
}

/**
 * A store fault with no approved message (a secrets directory the store refuses, an unavailable
 * home). It never shows a guessed string and never the address: one code-only warning line.
 */
function warnStoreFault(what, err) {
  console.warn(`[home-location] ${what} failed: ${String(err?.code || "unknown")}`);
}

/** The owner's own page: a local password session, on this box, from the owner's own device. */
async function isOwner(req, db) {
  try {
    return (await isLocalPasswordSessionOn(db, req)) === true;
  } catch {
    return false;
  }
}

/** Is a location saved? Any fault or absence reads as "not set". */
function hasSavedLocation() {
  try {
    return readHomeLocation({ crowHome: resolveCrowHome() }).location !== undefined;
  } catch {
    return false;
  }
}

export default {
  id: "home-location",
  group: "accounts",
  icon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-6.1-7-11a7 7 0 0 1 14 0c0 4.9-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>`,
  labelKey: "settings.section.homeLocation",
  navOrder: 20, // after Connection URLs (10)

  // The per-request rule (registry.isSectionVisible): no menu row and a 404 on the direct route
  // for every session that is not the owner's own local password session.
  async visibleTo(req, db) {
    return isOwner(req, db);
  },

  async getPreview({ db, lang, req }) {
    // The menu drops the row for a non-owner before asking, but the preview is the owner's too.
    if (!(await isOwner(req, db))) return "";
    return hasSavedLocation()
      ? t("settings.homeLocation.saved", lang)
      : t("settings.homeLocation.notSet", lang);
  },

  async render({ req, res, db, lang }) {
    // The panel 404s a non-owner before this runs (visibleTo); this is the section's own refusal.
    if (!(await isOwner(req, db))) {
      try { res?.status?.(404); } catch { /* a bare test response */ }
      return "";
    }

    const successMsg = SUCCESS_KEYS[req?.query?.success]
      ? `<div class="alert alert-success">${escapeHtml(t(SUCCESS_KEYS[req.query.success], lang))}</div>`
      : "";
    const errorMsg = ERROR_KEYS[req?.query?.error]
      ? `<div class="alert alert-error">${escapeHtml(t(ERROR_KEYS[req.query.error], lang))}</div>`
      : "";

    // Above the form, in words: reading the file, never its content.
    const alreadySaved = hasSavedLocation()
      ? `<div style="background:var(--crow-bg-deep);border:1px solid var(--crow-border);border-radius:8px;padding:0.75rem 1rem;margin-bottom:1rem">
          <p style="font-size:0.85rem;color:var(--crow-text-secondary)">${escapeHtml(t("settings.homeLocation.alreadySaved", lang))}</p>
        </div>`
      : "";

    // Four inputs, always empty: the saved address is never echoed back into the page.
    const fields = [
      formField(t("settings.homeLocation.street", lang), "street"),
      formField(t("settings.homeLocation.city", lang), "city"),
      formField(t("settings.homeLocation.region", lang), "region"),
      formField(t("settings.homeLocation.postal", lang), "postal"),
    ].join("");

    return `${successMsg}${errorMsg}
      <p style="color:var(--crow-text-secondary);font-size:0.9rem;margin-bottom:1rem">${escapeHtml(t("settings.homeLocation.description", lang))}</p>
      ${alreadySaved}
      <form method="POST" action="/dashboard/settings?section=home-location" data-turbo="false" style="margin:0">
        ${csrfInput(req)}
        <input type="hidden" name="action" value="${SAVE}">
        ${fields}
        <p style="font-size:0.8rem;color:var(--crow-text-tertiary);margin:0 0 0.75rem">${escapeHtml(t("settings.homeLocation.help", lang))}</p>
        <button type="submit" class="btn btn-secondary" style="width:100%">${escapeHtml(t("settings.save", lang))}</button>
      </form>
      <form method="POST" action="/dashboard/settings?section=home-location" data-turbo="false" style="margin:0.5rem 0 0">
        ${csrfInput(req)}
        <input type="hidden" name="action" value="${CLEAR}">
        <button type="submit" class="btn btn-secondary" style="width:100%">${escapeHtml(t("settings.homeLocation.clear", lang))}</button>
      </form>
      <p style="font-size:0.8rem;color:var(--crow-text-tertiary);margin-top:1.25rem;line-height:1.5">${escapeHtml(t("settings.homeLocation.privacy", lang))}</p>
      <p style="font-size:0.8rem;color:var(--crow-text-tertiary);margin-top:0.5rem;line-height:1.5">${escapeHtml(t("settings.homeLocation.forYou", lang))}</p>`;
  },

  async handleAction({ req, res, db, action }) {
    if (action !== SAVE && action !== CLEAR) return false;
    const home = () => resolveCrowHome();
    const back = (query = "") => {
      res.redirectAfterPost(`/dashboard/settings?section=home-location${query}`);
      return true;
    };

    // The owner's alone. Refused as a 404 (the page does not exist for them), with no write.
    if (!(await isOwner(req, db))) {
      res.status(404).type("text").send("Not found");
      return true;
    }

    if (action === CLEAR) {
      try {
        clearHomeLocation({ crowHome: home() });
      } catch (err) {
        // No approved line for a store fault, and never the address: one code-only warning.
        warnStoreFault("clear", err);
        return back();
      }
      return back("&success=cleared");
    }

    const body = req?.body || {};
    const fields = {
      street: body.street ?? "",
      city: body.city ?? "",
      region: body.region ?? "",
      postal: body.postal ?? "",
    };

    try {
      writeHomeLocation({ crowHome: home() }, fields);
    } catch (err) {
      const code = errorCodeFor(err);
      if (!code) {
        warnStoreFault("save", err);
        return back();
      }
      return back(`&error=${code}`);
    }
    return back("&success=saved");
  },
};