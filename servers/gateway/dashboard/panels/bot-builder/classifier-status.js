/**
 * Bot Builder: the state of the safety classifier that bash policy "auto"
 * depends on — for the hint under the bash setting (and any other surface
 * that offers "auto", e.g. the simplified Abilities tab).
 *
 *   ready           a local classifier is configured and answered /models
 *   not-responding  configured (setting or installed candidate) but down —
 *                   start it on the Models page
 *   missing         nothing installed — install the candidate (one click on
 *                   the Models page; size from the model catalog)
 *   misconfigured   the bot_safety_classifier setting names something that
 *                   is gone, disabled, not local, or not served
 *   contained-unreachable
 *                   the setting is a RAW endpoint this instance serves, but no
 *                   single own model row stands at that address — so a
 *                   CONTAINED bot's classifier cannot ride a door and is
 *                   dropped (ask in Perch, refuse in channels). Only on an
 *                   instance whose bots really run contained. The answer comes
 *                   from the SAME mapping the contained spawn uses
 *                   (containedClassifierDoorId), so the two cannot disagree.
 *                   When the address IS stood for by a row another instance
 *                   wrote (classifierEndpointForeignRows), the hint says that
 *                   instead: nothing of OURS serves it, but something does.
 *
 * Without a ready classifier "auto" still works fail-closed: in a Perch chat
 * every command asks, in a channel every command is refused.
 */
import { readFileSync } from "node:fs";
import { escapeHtml } from "../../shared/components.js";
import { t, fill } from "../../shared/i18n.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSetting } from "../../settings/registry.js";
import { getOwnAddresses } from "../../../../shared/locality.js";
import { getOrCreateLocalInstanceId } from "../../../instance-registry.js";
import { CLASSIFIER_SETTING_KEY, selectClassifierWithRole, resolveClassifierEndpoint } from "../../../../shared/bot-bash-policy.js";
import { resolveRole, loadRoleContext } from "../../../../shared/model-roles-store.js";
import { isCloudKey } from "../../../../shared/model-roles.js";
import { containedClassifierDoorId, classifierEndpointForeignRows } from "../../../../../scripts/pi-bots/pi_contain_agent.mjs";
import { piSandboxMode } from "../../../../../scripts/pi-bots/pi_sandbox.mjs";

/** The state name for "selected and responding, but a contained bot could not reach it". */
export const CONTAINED_UNREACHABLE_STATE = "contained-unreachable";

/**
 * Do this instance's bots run contained? The FIRST half of the bridge's own
 * contained-spawn decision (bridge.mjs: `piSandboxMode(process.env) !== "off" &&
 * containSelected(env, botId)`); the second half is per bot, and this hint is
 * about the instance. Off is the only mode that never contains anything.
 * No probe is run: the bridge decides containment from the mode (plus the bot
 * selection) BEFORE it spawns, not from whether bwrap worked. With
 * PIBOT_SUPERVISOR=external the gateway's own env is not the bots' env — the
 * only signal this process has is still this one.
 */
export function containedBotsOnThisInstance(env = process.env) {
  try { return piSandboxMode(env) !== "off"; } catch { return true; }
}

const CATALOG = join(dirname(fileURLToPath(import.meta.url)), "../../../../../registry/model-catalog.json");

/** Default-quant download size (MB) and licence of a catalog model, or null. */
export function catalogInstallInfo(modelId, catalogPath = CATALOG) {
  try {
    const cat = JSON.parse(readFileSync(catalogPath, "utf8"));
    const m = (cat.models || []).find((x) => x.id === modelId);
    if (!m) return null;
    const q = (m.quants || []).find((x) => x.quant === m.default_quant) || (m.quants || [])[0];
    return { modelId, sizeMb: q ? Math.round(q.size_mb) : null, minRamMb: q ? q.min_ram_mb || null : null, license: m.license || null };
  } catch { return null; }
}

export async function getClassifierStatus(db, { probe = true, fetchImpl = fetch, timeoutMs = 1500, lookup } = {}) {
  let setting = null;
  let providers = [];
  try { setting = await readSetting(db, CLASSIFIER_SETTING_KEY); } catch { setting = null; }
  try {
    providers = (await db.execute("SELECT id, base_url, host, provider_type, models, disabled, gpu_policy, instance_id FROM providers")).rows;
  } catch { providers = []; }
  let ownAddresses = null, ownInstanceId = null;
  try { ownAddresses = getOwnAddresses(); } catch {}
  try { ownInstanceId = getOrCreateLocalInstanceId(); } catch {}
  // A chosen safety role sits between the setting and the automatic pick
  // (seeded never counts). isCloud reads the camelCase role-context providers;
  // selectBotClassifier keeps the raw rows above (N1). Every path needs the
  // provider list: a door row on loopback can forward to a cloud upstream, so
  // the setting and the automatic pick walk doors too. No list means every
  // door counts as cloud (fail closed).
  let roleKey = null, roleProviders = null;
  try {
    const ps = (await loadRoleContext(db)).providers;
    if (Array.isArray(ps)) roleProviders = ps;
  } catch { roleProviders = null; }
  if (setting == null || String(setting).trim() === "") {
    try {
      roleKey = (await resolveRole(db, "role:safety", { need: "chat", chosenOnly: true })).key;
    } catch { roleKey = null; }
  }
  const isCloud = roleProviders
    ? (k) => isCloudKey(k, { providers: roleProviders, ownAddrs: ownAddresses })
    : () => true;
  const picked = selectClassifierWithRole({ setting, roleKey, rows: providers, ownAddresses, ownInstanceId, isCloud });
  const sel = await resolveClassifierEndpoint(picked, { lookup });
  if (!sel.ok) {
    return {
      state: sel.reason === "none" ? "missing" : "misconfigured",
      reason: sel.reason, ref: sel.ref || null,
      install: catalogInstallInfo(sel.installModel),
    };
  }
  const base = { providerId: sel.providerId || sel.where, model: sel.model, source: sel.source, where: sel.where, here: sel.here };
  // A RAW endpoint selection (`setting-endpoint`) rides no provider id, so a
  // contained spawn can only reach it through the endpoint map: exactly one of
  // THIS instance's own, enabled, door-eligible (vouched) rows at the same base
  // URL serving the model. No map answer means a contained bot gets no classifier
  // at all — say so (and only where bots really are contained; an uncontained
  // instance keeps the plain "ready"). A provider list this render could not
  // read decides nothing: it never turns a maybe into a warning.
  const unreachable = sel.source === "setting-endpoint" && containedBotsOnThisInstance() && roleProviders != null &&
    containedClassifierDoorId({ url: sel.url, model: sel.model, rows: roleProviders, ownInstanceId }) === null;
  // Why it is unreachable changes the hint's wording, never the state: a row that
  // matches in every way EXCEPT that it is another instance's means the address is
  // served, just not by us (same filters as the mapping, minus the own-row check).
  const foreignRow = unreachable && roleProviders != null &&
    classifierEndpointForeignRows({ url: sel.url, model: sel.model, rows: roleProviders, ownInstanceId }).length > 0;
  const unreachableStatus = { state: CONTAINED_UNREACHABLE_STATE, ref: setting == null ? null : String(setting), foreignRow, ...base };
  if (!probe) return unreachable ? unreachableStatus : { state: "ready", ...base };
  try {
    // Never follow a redirect (same rule as pi-lab's classifier call).
    const r = await fetchImpl(`${sel.url}/models`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!r.ok) return { state: "not-responding", ...base };
    return unreachable ? unreachableStatus : { state: "ready", ...base };
  } catch {
    return { state: "not-responding", ...base };
  }
}

/**
 * The status line under Run commands when Auto is chosen: where commands are
 * checked, or why there is no safety check and what to do about it.
 */
export async function classifierStatusHtml(db, lang, opts = {}) {
  let st;
  try { st = await getClassifierStatus(db, opts); } catch { st = { state: "missing", install: null }; }
  const where = st.where ? (st.here ? `${st.where} (${t("botbuilder.classifierThisMachine", lang)})` : st.where) : "?";
  let msg;
  if (st.state === "ready") {
    msg = fill(t("botbuilder.classifierReady", lang), { model: st.model, provider: st.providerId, where });
  } else if (st.state === CONTAINED_UNREACHABLE_STATE) {
    // Rendered like the misconfigured state (and with the same Models link): the
    // setting is not wrong, it just cannot be reached by a contained bot — and
    // say when the address IS served, by another instance's row.
    const key = st.foreignRow ? "botbuilder.classifierContainedForeignRow" : "botbuilder.classifierContainedUnreachable";
    msg = fill(t(key, lang), { ref: st.ref || "?" });
  } else if (st.state === "not-responding") {
    msg = fill(t("botbuilder.classifierNotResponding", lang), { model: st.model, provider: st.providerId, where });
  } else if (st.state === "misconfigured") {
    msg = fill(t("botbuilder.classifierMisconfigured", lang), { ref: st.ref || "?", reason: st.reason || "?" });
    if (st.reason === "setting-cloud") msg += " " + t("botbuilder.classifierSettingCloud", lang);
  } else {
    const size = st.install && st.install.sizeMb ? `${(st.install.sizeMb / 1024).toFixed(1)} GB` : "?";
    msg = fill(t("botbuilder.classifierMissing", lang), { model: (st.install && st.install.modelId) || "qwen3.5-4b", size });
  }
  const link = st.state === "ready" ? "" : ` <a href="/dashboard/model-catalog">${escapeHtml(t("botbuilder.classifierOpenModels", lang))}</a>`;
  return `<p class="btb-hint" data-testid="classifier-status" data-state="${escapeHtml(st.state)}">${escapeHtml(msg)}${link}</p>`;
}
