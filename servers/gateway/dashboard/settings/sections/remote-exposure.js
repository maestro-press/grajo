/**
 * Settings Section: Remote Tool Exposure (Multi-Instance group) — F4a Layer 2a.
 *
 * Per-instance, LOCAL-ONLY (never synced) exposure controls, in two shapes:
 *   1. the all-trusted-peers allowlist (`remote_exposed_tools`) — the checkbox
 *      list below, an explicit "share with all my Crows" statement;
 *   2. per-device allowances (`remote_exposed_tools_by_peer`, N1b-8) — what a
 *      Fix-it "Allow" card grants to the ONE peer that asked, with an expiry.
 *      Listed here with the peer and the expiry, and renewable or removable.
 * Default = nothing exposed (deny-all). The authoritative enforcement is
 * server-side in peer-exposure.js; this UI only edits the exposure settings.
 *
 * Both keys are deliberately ABSENT from sync-allowlist.js, so writeSetting
 * downgrades them to local scope automatically — each instance is sovereign
 * over what it exposes.
 *
 * THE OWNER'S "Public report links" BLOCK (Reports Task 6d) lives here too: the one place the owner sets
 * the address a report mail's public `/r/<token>` link points at, Checks that the address reaches ONLY the
 * public-link listener, and turns it off. The address itself is an OWNER FILE
 * (`<CROW_HOME>/secrets/reports-public-origin.json`, servers/shared/reports-link-files.js), never a
 * crow.db row: crow.db is bound read-write into every contained bot, and a bot that chose this address
 * would choose where every public link in the owner's report mail points (lane B's B1). The block is the
 * owner's alone (`isLocalPasswordSessionOn`, never a relayed socket, never a `Tailscale-Funnel-Request`),
 * writes through the SAME owner file writer the CLI uses, and its Check is the SAME function the CLI's
 * `check` verb calls (servers/gateway/reports/public-link-check.js) — the route takes no URL, probes only
 * the address in the form or the stored one, and answers one outcome code whose approved sentence the
 * page shows (servers/shared/reports-public-links-strings.js).
 *
 * The old `dashboard_settings` `reports.public_origin` row is never trusted, never read live and never
 * deleted. Instead the gateway SNAPSHOTS it ONCE, at the first boot after this update, into
 * `<CROW_HOME>/secrets/reports-public-origin-legacy.json` (`servers/shared/reports-link-files.js`), and
 * this block offers the owner that snapshot's value ONCE ("address from before") with Use / Ignore. A row
 * that appeared AFTER the snapshot is never offered and never announced: the offer is fixed at boot, so a
 * bot cannot create one later. The owner's answer (`used` / `ignored`) and the bell's once-only claim live
 * in that same file. IGNORE IS THE DEFAULT: the prompt asks the owner to confirm the address is their OWN
 * (anyone who controls it would receive their report links), Ignore comes first and carries the ordinary
 * button style, Use is the plainer one and nothing is pre-selected or focused. Use runs the SAME Check the
 * button runs, on the SNAPSHOT's value, and only `ok` writes the owner file: any other answer shows
 * `useFailedCheck` followed by that Check result's sentence, writes nothing, and spends one of the Check
 * budget's six slots (rev 4.1, lane B's approval condition). Use is a ONE-TIME answer: once the snapshot
 * records `used` or `ignored` the prompt is gone, and a Use posted anyway changes nothing (the same rule
 * the render side applies) — the answer is read from the owner's own secrets file, never from a form.
 */
import { createHash } from "node:crypto";
import { writeSetting } from "../registry.js";
import {
  getPeerExposures,
  grantIsActive,
  renewPeerGrant,
  removePeerGrant,
} from "../../../peer-exposure-store.js";
import { normalizePeerId } from "../../../../shared/peer-id.js";
import { getLocalCatalog } from "../../../capability-registry.js";
import { getOrCreateLocalInstanceId, getInstance } from "../../../instance-registry.js";
import { escapeHtml } from "../../shared/components.js";
import { resolveFriendlyName } from "../../../fix-it/friendly-names.js";
import { isLocalPasswordSessionOn } from "../../local-session.js";
import { isRelayedSocket } from "../../../../shared/bot-doors.js";
import { resolveCrowHome } from "../../../../shared/crow-home.js";
import {
  clearReportsPublicOrigin, exactHttpsOrigin, readReportsPublicOrigin,
  readReportsPublicOriginLegacy, resolveReportOriginLegacy, writeReportsPublicOrigin,
} from "../../../../shared/reports-link-files.js";
import {
  CHECK_SENTENCE_KEYS, fillAddress, publicReportLinksStrings,
} from "../../../../shared/reports-public-links-strings.js";
import { CHECK_CODES, checkPublicLinkOrigin, takeCheckSlot } from "../../../reports/public-link-check.js";

const SECTION_URL = "/dashboard/settings?section=remote-exposure";

/** The five actions the "Public report links" block owns. */
const SAVE_PUBLIC_LINKS = "save_public_report_links";
const CHECK_PUBLIC_LINKS = "check_public_report_links";
const TURN_OFF_PUBLIC_LINKS = "turn_off_public_report_links";
const USE_LEGACY_PUBLIC_LINKS = "use_legacy_public_report_origin";
const IGNORE_LEGACY_PUBLIC_LINKS = "ignore_legacy_public_report_origin";
const PUBLIC_LINKS_ACTIONS = new Set([
  SAVE_PUBLIC_LINKS, CHECK_PUBLIC_LINKS, TURN_OFF_PUBLIC_LINKS, USE_LEGACY_PUBLIC_LINKS, IGNORE_LEGACY_PUBLIC_LINKS,
]);

/**
 * The owner's own page, for the block only: a local password session on this box, never a request that
 * arrived through Funnel and never a relayed (contained bot) socket. A throw is a no.
 */
async function isOwner(req, db) {
  if (req?.headers && req.headers["tailscale-funnel-request"]) return false;
  if (isRelayedSocket(req?.socket)) return false;
  try {
    return (await isLocalPasswordSessionOn(db, req)) === true;
  } catch {
    return false;
  }
}

/**
 * A one-way key for the Check budget: the session's own digest, so the process-wide counter map never holds
 * a session token. "owner" when the request carries no session (a test's bare request).
 */
function sessionDigest(session) {
  const value = typeof session === "string" ? session : "";
  return value ? createHash("sha256").update(value).digest("hex") : "owner";
}

/**
 * The boot snapshot of the old bot-writable row, `{present, value, resolvedAt, resolution, fault}`
 * (`servers/shared/reports-link-files.js`). It is the ONLY source of the "address from before": this
 * block never reads that row, so a value a bot writes after the snapshot can never be offered.
 */
function legacyOriginState() {
  try {
    return readReportsPublicOriginLegacy({ crowHome: () => resolveCrowHome(), warn: () => {} });
  } catch {
    return { present: false, value: null, resolvedAt: null, resolution: null, fault: "unreadable" };
  }
}

/**
 * The public-origin owner file's state, `{value, fault}` (`servers/shared/reports-link-files.js`). An
 * unusable file is `{value: null, fault}`: the block shows "off" (fail closed) and does not offer the old
 * address.
 */
function publicOriginState() {
  try {
    return readReportsPublicOrigin({ crowHome: () => resolveCrowHome(), warn: () => {} });
  } catch {
    return { value: null, fault: "unreadable" };
  }
}

/** The stored public origin (an exact https origin), or null. An unusable file reads as "not set". */
function storedPublicOrigin() {
  return publicOriginState().value;
}

/**
 * The "Public report links" block. Every value it shows is escaped, including the stored origin (it is
 * owner-typed, but it is rendered into HTML) and the legacy row's value (which may have been planted by a
 * bot). The field is prefilled with the stored origin so Check can be pressed beside it; the legacy value
 * is shown ONLY in the prompt, escaped, and is never written until the owner presses Use it.
 */
function renderPublicLinksBlock({ req, lang }) {
  const S = publicReportLinksStrings(lang);
  const origin = storedPublicOrigin();
  const query = req?.query || {};

  const alerts = [];
  if (query.success === "saved") alerts.push(`<div class="alert alert-success">${escapeHtml(S.saved)}</div>`);
  if (query.error === "bad-address") alerts.push(`<div class="alert alert-error">${escapeHtml(S.badAddress)}</div>`);
  if (typeof query.use_check === "string" && query.use_check && query.use_check !== CHECK_CODES.ok) {
    // Use ran the same Check and the address did not pass: the approved "not used" line, FOLLOWED BY
    // that Check result's own sentence. Nothing was written. `invalid_address` is the input refusal.
    const key = CHECK_SENTENCE_KEYS[query.use_check];
    const sentence = query.use_check === "invalid_address" || !key ? S.badAddress : S[key];
    alerts.push(`<div class="alert alert-error">${escapeHtml(`${S.useFailedCheck} ${sentence}`)}</div>`);
  }
  if (typeof query.check === "string") {
    // One code, one approved sentence. `invalid_address` is not a probe outcome: it is the input
    // refusal, and it shows the approved "bad address" line. An unknown code renders no guess.
    if (query.check === "invalid_address") {
      alerts.push(`<div class="alert alert-error">${escapeHtml(S.badAddress)}</div>`);
    } else {
      const key = CHECK_SENTENCE_KEYS[query.check];
      if (key) {
        const sentence = query.check === "ok" ? fillAddress(S[key], origin || "") : S[key];
        alerts.push(`<div class="alert ${query.check === "ok" ? "alert-success" : "alert-error"}">${escapeHtml(sentence)}</div>`);
      }
    }
  }

  const status = origin
    ? `<p style="margin:0 0 0.75rem;font-size:0.9rem">${escapeHtml(fillAddress(S.statusOn, origin))}</p>`
    : `<p style="margin:0 0 0.75rem;font-size:0.9rem;color:var(--crow-text-muted)">${escapeHtml(S.statusOff)}</p>`;
  const confirm = escapeHtml(JSON.stringify(S.turnOffConfirm));

  return `<h4 style="font-size:0.95rem;margin:1.75rem 0 0.4rem">${escapeHtml(S.title)}</h4>
    ${alerts.join("")}
    <div style="color:var(--crow-text-secondary);font-size:0.9rem;line-height:1.5;margin-bottom:0.75rem">${escapeHtml(S.intro)}</div>
    ${status}
    <form method="POST" action="${SECTION_URL}" style="margin:0">
      <input type="hidden" name="_csrf" value="${escapeHtml(req?.csrfToken || "")}">
      <label style="display:block;font-size:0.9rem;margin-bottom:0.25rem" for="public-report-links-origin">${escapeHtml(S.fieldLabel)}</label>
      <input id="public-report-links-origin" type="text" name="origin" value="${escapeHtml(origin || "")}" autocomplete="off" spellcheck="false" style="width:100%;box-sizing:border-box">
      <p style="font-size:0.8rem;color:var(--crow-text-tertiary);margin:0.35rem 0 0.75rem;line-height:1.5">${escapeHtml(S.fieldHelp)}</p>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap">
        <button type="submit" name="action" value="${SAVE_PUBLIC_LINKS}" class="btn btn-secondary">${escapeHtml(S.save)}</button>
        <button type="submit" name="action" value="${CHECK_PUBLIC_LINKS}" class="btn btn-text" style="background:none;border:1px solid var(--crow-border,#2222);border-radius:6px;cursor:pointer;padding:0.35rem 0.7rem">${escapeHtml(S.check)}</button>
        <button type="submit" name="action" value="${TURN_OFF_PUBLIC_LINKS}" class="btn btn-text" style="background:none;border:none;color:var(--crow-text-muted);cursor:pointer;padding:0 0.25rem" onclick="return confirm(${confirm})">${escapeHtml(S.turnOff)}</button>
      </div>
    </form>`;
}

/**
 * The "address from before" prompt: only while the BOOT SNAPSHOT holds an address, no owner file does,
 * and the owner has not answered yet. It never auto-uses the value, and it never looks at crow.db — a row
 * written after the snapshot is not an offer.
 *
 * NOTHING IS PRE-SELECTED, AND IGNORE IS THE FIRST AND PRIMARY CHOICE: the snapshot came from a row a bot
 * could write, so the page must never make Use the easy tap. Use carries the plainer style (the Check
 * button's shape) and no `autofocus`; Ignore is first in the markup and keeps the ordinary button class.
 */
function renderLegacyOriginPrompt({ req, lang, legacy }) {
  if (!legacy || !legacy.present || legacy.fault || !legacy.value || legacy.resolution) return "";
  // No prompt when an owner file is there at all: a present-but-unusable file is the owner's to fix with
  // Save, and re-offering a value from before would only invite the old address back.
  const state = publicOriginState();
  if (state.value || state.fault) return "";
  const S = publicReportLinksStrings(lang);
  return `<div style="border:1px solid var(--crow-border,#2222);border-radius:8px;padding:0.75rem 1rem;margin:1rem 0 0">
      <p style="font-size:0.85rem;margin:0 0 0.5rem;line-height:1.5">${escapeHtml(fillAddress(S.legacyPrompt, legacy.value))}</p>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap">
        <form method="POST" action="${SECTION_URL}" style="margin:0">
          <input type="hidden" name="_csrf" value="${escapeHtml(req?.csrfToken || "")}">
          <button type="submit" name="action" value="${IGNORE_LEGACY_PUBLIC_LINKS}" class="btn btn-secondary">${escapeHtml(S.ignore)}</button>
        </form>
        <form method="POST" action="${SECTION_URL}" style="margin:0">
          <input type="hidden" name="_csrf" value="${escapeHtml(req?.csrfToken || "")}">
          <button type="submit" name="action" value="${USE_LEGACY_PUBLIC_LINKS}" class="btn btn-text" style="background:none;border:1px solid var(--crow-border,#2222);border-radius:6px;cursor:pointer;padding:0.35rem 0.7rem">${escapeHtml(S.useIt)}</button>
        </form>
      </div>
    </div>`;
}

/** Format an ISO timestamp for display; "" when unparseable. */
function formatWhen(iso) {
  const t = Date.parse(iso || "");
  if (!Number.isFinite(t)) return "";
  return new Date(t).toISOString().slice(0, 10);
}

/** Best-effort display label for a peer: its stored name, else a short id. */
async function peerLabel(db, peerId) {
  let name = null;
  try { name = (await getInstance(db, peerId))?.name || null; } catch { name = null; }
  return name && String(name).trim() ? String(name).trim() : `${peerId.slice(0, 8)}…`;
}

/**
 * The "Per-device allowances" block: one row per (peer, capability) grant, with
 * its state — active with an expiry, expired (still listed so it can be renewed
 * or removed), or "until you remove it".
 */
async function renderPeerGrants(db) {
  const grants = await getPeerExposures(db);
  const now = Date.now();
  const entries = [];
  for (const [peerId, caps] of grants) {
    for (const [capability, grant] of caps) entries.push({ peerId, capability, grant });
  }
  entries.sort((a, b) => `${a.peerId}:${a.capability}`.localeCompare(`${b.peerId}:${b.capability}`));

  const states = await Promise.all(entries.map(async (e) => {
    const label = await peerLabel(db, e.peerId);
    let state;
    if (e.grant.expiresAt == null) state = "until you remove it";
    else if (grantIsActive(e.grant, now)) state = `expires ${escapeHtml(formatWhen(e.grant.expiresAt))}`;
    else state = `<strong style="color:var(--crow-error)">expired</strong> ${escapeHtml(formatWhen(e.grant.expiresAt))}`;
    return { ...e, label, state };
  }));

  const rows = states.map((e) => {
    const friendly = resolveFriendlyName(e.capability);
    const actionForm = (action, buttonText) => `<form method="POST" style="display:inline">
        <input type="hidden" name="action" value="${action}">
        <input type="hidden" name="peer" value="${escapeHtml(e.peerId)}">
        <input type="hidden" name="cap" value="${escapeHtml(e.capability)}">
        <button type="submit" class="btn btn-text" style="background:none;border:none;color:var(--crow-text-muted);cursor:pointer;padding:0 0.25rem">${buttonText}</button>
      </form>`;
    return `<div style="display:flex;align-items:center;gap:0.6rem;flex-wrap:wrap;padding:0.5rem 0;border-bottom:1px solid var(--crow-border,#2222)">
      <span style="flex:1 1 16rem">${escapeHtml(e.label)} <span style="color:var(--crow-text-muted);font-size:0.85rem">(${escapeHtml(e.peerId)})</span>
        <br><span style="font-size:0.85rem;color:var(--crow-text-muted)">${escapeHtml(friendly)} — ${e.state}</span></span>
      ${actionForm("renew_peer_exposure", "Renew 30 days")}
      ${actionForm("remove_peer_exposure", "Remove")}
    </div>`;
  }).join("");

  const body = rows || `<p style="color:var(--crow-text-muted);padding:0.8rem 0;margin:0">No one-device allowances yet. An “Allow” card on the Nest creates one, for the device that asked only.</p>`;
  return `<h4 style="font-size:0.95rem;margin:1.75rem 0 0.4rem">Per-device allowances</h4>
    <div style="color:var(--crow-text-secondary);font-size:0.9rem;line-height:1.5;margin-bottom:0.5rem">
      Capabilities allowed for a single device, usually from an “Allow” card on the Nest. An expired allowance
      stops working on its own and can be renewed or removed here. Nothing here is listed above, so it is never
      shared with your other devices.
    </div>
    <div style="border:1px solid var(--crow-border,#2222);border-radius:8px;padding:0 0.8rem">${body}</div>`;
}

export default {
  id: "remote-exposure",
  group: "otherCrows",
  icon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 1v6m0 6v6"/><path d="M4.2 4.2l4.2 4.2m6.4 6.4l4.2 4.2"/><path d="M1 12h6m6 0h6"/></svg>`,
  labelKey: "settings.section.remoteExposure",
  hidden: true,
  navOrder: 6,

  async getPreview({ settings }) {
    let n = 0;
    try {
      const arr = JSON.parse(settings?.remote_exposed_tools || "[]");
      n = Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x.length > 0).length : 0;
    } catch { n = 0; }
    return n === 0 ? "none exposed" : `${n} exposed`;
  },

  async render({ req, res, db, lang }) {
    const catalog = await getLocalCatalog(db, { instanceId: getOrCreateLocalInstanceId() });
    // The owner's "Public report links" block, and the one-time "address from before" prompt: rendered
    // only for the owner's own local password session, never for a relayed socket or a Funnel request.
    const owner = await isOwner(req, db);
    const publicLinks = owner
      ? renderPublicLinksBlock({ req, lang }) + renderLegacyOriginPrompt({ req, lang, legacy: legacyOriginState() })
      : "";
    // Distinct capabilities by canonicalId (core categories + installed addons).
    const seen = new Set();
    const caps = [];
    for (const t of catalog.tools) {
      if (!t.canonicalId || seen.has(t.canonicalId)) continue;
      seen.add(t.canonicalId);
      caps.push(t);
    }
    caps.sort((a, b) => String(a.name).localeCompare(String(b.name)));

    const rows = caps.map((c) => {
      const on = c.exposed === true;
      const friendly = resolveFriendlyName(c.canonicalId, c.name);
      return `<label style="display:flex;align-items:center;gap:0.6rem;padding:0.4rem 0;border-bottom:1px solid var(--crow-border,#2222)">
        <input type="checkbox" name="cap" value="${escapeHtml(c.canonicalId)}" ${on ? "checked" : ""}>
        <span style="flex:1">${escapeHtml(friendly)} <span style="color:var(--crow-text-muted);font-size:0.85rem">(${escapeHtml(c.category)}${c.bundleId ? " · addon" : ""})</span></span>
        <code style="color:var(--crow-text-muted);font-size:0.8rem">${escapeHtml(c.canonicalId)}</code>
      </label>`;
    }).join("");

    return `<form method="POST">
      <input type="hidden" name="action" value="set_remote_exposure">
      <div style="margin-bottom:1rem;color:var(--crow-text-secondary);font-size:0.9rem;line-height:1.5">
        Choose which capabilities <strong>trusted paired instances</strong> may invoke on this
        instance. Exposing a capability lets a peer's bots/agents run its tools here;
        destructive tools still require their in-tool confirmation. Nothing is exposed by
        default. <strong>This setting is local to this instance and never synced.</strong>
      </div>
      <div style="border:1px solid var(--crow-border,#2222);border-radius:8px;padding:0 0.8rem">
        ${rows || '<p style="color:var(--crow-text-muted);padding:0.8rem 0">No capabilities found on this instance.</p>'}
      </div>
      <div style="margin-top:1.5rem">
        <button type="submit" class="btn btn-secondary">Save exposure</button>
      </div>
    </form>
    ${publicLinks}
    ${await renderPeerGrants(db)}`;
  },

  async handleAction({ req, res, db, action, lang }) {
    if (PUBLIC_LINKS_ACTIONS.has(action)) {
      // The block is the owner's alone. A non-owner gets the same 404 the owner-only settings pages give,
      // with nothing written; a relayed socket and a Funnel request are refused the same way.
      if (!(await isOwner(req, db))) {
        res.status(404).type("text").send("Not found");
        return true;
      }
      const back = (query = "") => {
        res.redirectAfterPost(`${SECTION_URL}${query}`);
        return true;
      };
      const home = () => resolveCrowHome();
      const body = req.body || {};

      if (action === SAVE_PUBLIC_LINKS) {
        try {
          writeReportsPublicOrigin({ crowHome: home }, body.origin);
        } catch (err) {
          if (err?.code === "ReportsLinkValueInvalid") return back("&error=bad-address");
          // No approved line for a store fault, and never the address: one code-only warning.
          console.warn(`[reports] public report links save failed: ${String(err?.code || "unknown")}`);
          return back();
        }
        return back("&success=saved");
      }

      if (action === CHECK_PUBLIC_LINKS) {
        // Six a minute per owner session. The key is a digest: the session token itself is never kept in
        // a process-wide map. A refused check spends no probe.
        if (!takeCheckSlot(`dashboard:${sessionDigest(req.dashboardSession)}`)) return back("&check=too_many");
        // NO URL FROM THE REQUEST: the address in the form being submitted, else the stored one.
        const typed = typeof body.origin === "string" ? body.origin.trim() : "";
        const origin = typed || storedPublicOrigin();
        if (!origin) return back("&check=invalid_address");
        let code;
        try {
          code = await checkPublicLinkOrigin(origin);
        } catch {
          code = "refused";
        }
        return back(`&check=${encodeURIComponent(code)}`);
      }

      if (action === TURN_OFF_PUBLIC_LINKS) {
        try {
          clearReportsPublicOrigin({ crowHome: home });
        } catch (err) {
          console.warn(`[reports] public report links turn off failed: ${String(err?.code || "unknown")}`);
        }
        return back();
      }

      if (action === USE_LEGACY_PUBLIC_LINKS) {
        // The value offered is the BOOT SNAPSHOT's, never a live read of the bot-writable row: what the
        // owner saw is what is checked and, on `ok`, written.
        const legacy = legacyOriginState();
        const value = legacy.present && !legacy.fault ? legacy.value : null;
        // The owner already answered (Used it or Ignored it): the offer is spent, and a Use replayed after
        // that writes nothing and spends no Check. Same rule as the render side's `legacy.resolution` guard.
        if (legacy.resolution) return back();
        if (!value) return back();
        // It must be an address at all before anything is probed (the approved "bad address" line, and no
        // Check slot spent on a value no probe can judge).
        if (!exactHttpsOrigin(value)) return back("&error=bad-address");
        // USE RUNS CHECK FIRST, and it costs one of the same six-a-minute slots the Check button uses.
        if (!takeCheckSlot(`dashboard:${sessionDigest(req.dashboardSession)}`)) return back("&use_check=too_many");
        let code;
        try {
          code = await checkPublicLinkOrigin(value);
        } catch {
          code = CHECK_CODES.refused;
        }
        // Only `ok` writes the owner file. Anything else shows the "not used" line plus this result's
        // sentence and leaves both the file and the snapshot exactly as they were.
        if (code !== CHECK_CODES.ok) return back(`&use_check=${encodeURIComponent(code)}`);
        try {
          writeReportsPublicOrigin({ crowHome: home }, value);
        } catch (err) {
          if (err?.code === "ReportsLinkValueInvalid") return back("&error=bad-address");
          console.warn(`[reports] public report links use-old failed: ${String(err?.code || "unknown")}`);
          return back();
        }
        // The answer is recorded in the same snapshot, so the prompt does not come back.
        try {
          await resolveReportOriginLegacy({ crowHome: home, warn: () => {} }, "used");
        } catch (err) {
          console.warn(`[reports] public report links use-old record failed: ${String(err?.code || "unknown")}`);
        }
        return back("&success=saved");
      }

      // IGNORE: recorded in the boot snapshot beside the origin file, so the prompt stops and crow.db is
      // untouched.
      try {
        await resolveReportOriginLegacy({ crowHome: home, warn: () => {} }, "ignored");
      } catch (err) {
        console.warn(`[reports] public report links ignore-old failed: ${String(err?.code || "unknown")}`);
      }
      return back();
    }

    const body = req.body || {};
    // N1b-8: one-device allowances — renew (+30 days from now) or remove.
    if (action === "renew_peer_exposure" || action === "remove_peer_exposure") {
      const peerId = normalizePeerId(body.peer);
      const capability = typeof body.cap === "string" ? body.cap.trim() : "";
      if (!peerId || !capability) {
        res.redirectAfterPost(SECTION_URL);
        return true;
      }
      if (action === "remove_peer_exposure") await removePeerGrant(db, { peerId, capability });
      else await renewPeerGrant(db, { peerId, capability, days: 30 });
      res.redirectAfterPost(SECTION_URL);
      return true;
    }
    if (action !== "set_remote_exposure") return false;
    // Checkboxes: req.body.cap is a string (one) or array (many) or undefined (none).
    let selected = req.body.cap;
    if (selected == null) selected = [];
    else if (!Array.isArray(selected)) selected = [selected];
    const clean = [...new Set(selected.filter((x) => typeof x === "string" && x.length > 0))];
    // Local scope (not in sync-allowlist → writeSetting downgrades anyway; be explicit).
    await writeSetting(db, "remote_exposed_tools", JSON.stringify(clean), { scope: "local" });
    res.redirectAfterPost(SECTION_URL);
    return true;
  },
};
