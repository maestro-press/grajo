/**
 * The add-on broker's rollout switch (design D3b): a leaf module, no imports, so the gateway's door,
 * the bot catalog and the signer (scripts/pi-bots/actor-sig.mjs) read ONE rule.
 *
 * Two halves, BOTH required before a bot may reach an installed add-on through the broker:
 *   1. the process env `CROW_BOT_ADDON_BROKER` is on ("1" or "true"; off when unset);
 *   2. the bot's MAC'd definition carries `addon_broker: true` and lists the add-on in `addon_grants`.
 */

export const ADDON_BROKER_ENV = "CROW_BOT_ADDON_BROKER";
export const ADDON_BROKER_DEF_KEY = "addon_broker";
export const ADDON_GRANTS_DEF_KEY = "addon_grants";

/** An add-on id as the door path and the signed thread carry it: no `|`, no uppercase, no slash. */
export const ADDON_ID_RE = /^[a-z0-9-]{1,64}$/;

/** Is the instance-wide flag on in this env? Off for anything but "1" / "true". */
export function addonBrokerFlagOn(env = process.env) {
  const raw = env && typeof env === "object" ? env[ADDON_BROKER_ENV] : undefined;
  if (typeof raw !== "string") return false;
  return ["1", "true"].includes(raw.trim().toLowerCase());
}

function isObj(def) { return !!def && typeof def === "object" && !Array.isArray(def); }

/** Does this definition opt the bot in? Strictly the boolean `true`. */
export function defOptsIntoAddonBroker(def) {
  return isObj(def) && def[ADDON_BROKER_DEF_KEY] === true;
}

/** Does the definition grant this add-on? A non-array `addon_grants` grants nothing. */
export function defGrantsAddon(def, id) {
  return isObj(def) && Array.isArray(def[ADDON_GRANTS_DEF_KEY]) && def[ADDON_GRANTS_DEF_KEY].includes(id);
}

/** Both halves: the flag is on AND the definition opted in. */
export function addonBrokerRequested(def, env = process.env) {
  return addonBrokerFlagOn(env) && defOptsIntoAddonBroker(def);
}

/** The signed thread slot of an `addon` actor: `<addonId>|<threadId>`. The id has no `|`. */
export function encodeAddonThread(addonId, threadId) {
  if (typeof addonId !== "string" || !ADDON_ID_RE.test(addonId)) throw new TypeError("encodeAddonThread: invalid add-on id");
  if (typeof threadId !== "string" || threadId === "") throw new TypeError("encodeAddonThread: empty thread id");
  return `${addonId}|${threadId}`;
}

/** Split at the FIRST `|`; null when the id part is not a valid add-on id or the thread part is empty. */
export function decodeAddonThread(s) {
  if (typeof s !== "string") return null;
  const i = s.indexOf("|");
  if (i < 0) return null;
  const addonId = s.slice(0, i);
  const threadId = s.slice(i + 1);
  if (!ADDON_ID_RE.test(addonId) || threadId === "") return null;
  return { addonId, threadId };
}
