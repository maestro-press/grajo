/**
 * The add-on broker's reviewed policy (design D3b). Code-held, empty in this PR: no add-on is
 * reviewed yet, so every id is "unreviewed" and spawns with no database and no shared storage.
 * Adding an id here is a code change that needs review.
 */
import { registryEntryFor, declaredEnvKeys } from "../addon-env.js";
import { ADDON_ID_RE } from "../../shared/addon-broker-flag.js";

export const ADDON_BROKER_POLICY = Object.freeze({
  reviewedDb: Object.freeze([]),
  reviewedNoDb: Object.freeze([]),
});

const validId = (id) => typeof id === "string" && ADDON_ID_RE.test(id);

/** "reviewed-db" | "reviewed-nodb" | "unreviewed" (an invalid id is unreviewed). */
export function brokerClassFor(id) {
  if (!validId(id)) return "unreviewed";
  if (ADDON_BROKER_POLICY.reviewedDb.includes(id)) return "reviewed-db";
  if (ADDON_BROKER_POLICY.reviewedNoDb.includes(id)) return "reviewed-nodb";
  return "unreviewed";
}

/** Spawn options per class. Storage is off for every class in this PR. */
export function brokerSpawnOptions(id) {
  return { noDb: brokerClassFor(id) !== "reviewed-db", storage: false };
}

/**
 * Does this add-on carry credentials (so a bot needs an explicit grant)? False only for a published,
 * non-community registry entry with no env_vars items and no server.envKeys; true otherwise (fail closed).
 */
export function carriesCredentials(id, { registryFor = registryEntryFor } = {}) {
  if (!validId(id)) return true;
  const entry = registryFor(id);
  if (!entry || typeof entry !== "object") return true;
  if (entry.origin === "community") return true;
  // Conservative: any env_vars item (secret, generated, propagate:false or plain) or any
  // server.envKeys means credentials, even where declaredEnvKeys drops it as non-passthrough.
  if (Array.isArray(entry.env_vars) ? entry.env_vars.length > 0 : entry.env_vars != null) return true;
  const sk = entry.server?.envKeys;
  if (Array.isArray(sk) ? sk.length > 0 : sk != null) return true;
  return declaredEnvKeys(entry).length > 0;
}
