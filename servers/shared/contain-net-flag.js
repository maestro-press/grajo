/**
 * The per-bot network closure (bot network-closure plan, step 1): a leaf module, no imports, so the
 * bridge's contain plan reads ONE rule.
 *
 * The operator env `CROW_PI_CONTAIN_NET=off` keeps the host network for every contained bot. A bot
 * whose MAC'd definition carries `contain_net: true` gets the CLOSED network anyway (the egress
 * relay, its own network namespace). The definition is MAC'd (servers/shared/bot-def-mac.js), so
 * only the owner's own writes can set it, and the bridge reads it from the definition `loadBot`
 * VERIFIED. With the env unset the network is closed for every bot and the key changes nothing.
 */

/** The operator env that keeps the host network for contained bots. */
export const CONTAIN_NET_ENV = "CROW_PI_CONTAIN_NET";

/** The per-bot opt-in, a top-level field of the bot definition. */
export const CONTAIN_NET_DEF_KEY = "contain_net";

/** Does the operator env keep the host network ("off", any case)? */
export function containNetEnvOff(env = process.env) {
  const raw = env && typeof env === "object" ? env[CONTAIN_NET_ENV] : undefined;
  return String(raw || "").toLowerCase() === "off";
}

/** Does this definition ask for the closed network? Strictly the boolean `true`. */
export function defOptsIntoContainNet(def) {
  return !!(def && typeof def === "object" && !Array.isArray(def) && def[CONTAIN_NET_DEF_KEY] === true);
}

/**
 * Which network a contained spawn gets: `{ closed, reason }`, reason one of
 *   "default"     — the env leaves the network closed (every bot);
 *   "contain_net" — the env keeps the host network, this definition asked for closure;
 *   "env-off"     — the env keeps the host network and the definition did not ask.
 */
export function containNetDecision(def, env = process.env) {
  if (!containNetEnvOff(env)) return { closed: true, reason: "default" };
  if (defOptsIntoContainNet(def)) return { closed: true, reason: "contain_net" };
  return { closed: false, reason: "env-off" };
}
