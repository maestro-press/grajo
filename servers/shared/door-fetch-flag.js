/**
 * The relayed door page-fetch switch: a leaf module, no imports, like core-doors-flag.js.
 *
 * With `CROW_BOT_DOOR_FETCH` on ("1", "true", "on" or "yes"; off when unset), a RELAYED (contained)
 * session on the projects bot door gets a real page fetch, run by the gateway under the contained
 * bot's own egress relay rules (servers/gateway/door-page-fetch.js). Off, a relayed session keeps the
 * refusing fetch seam it has today. Web search stays refused either way: it carries the owner's
 * search API key.
 */

/** The env name of the instance-wide flag. */
export const DOOR_FETCH_ENV = "CROW_BOT_DOOR_FETCH";

/** Is the flag on in this env? Off for anything but an explicit yes. */
export function doorFetchFlagOn(env = process.env) {
  const raw = env && typeof env === "object" ? env[DOOR_FETCH_ENV] : undefined;
  if (typeof raw !== "string") return false;
  return ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
}
