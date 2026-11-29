/**
 * PM Workspace — which copy of this server is running.
 *
 * OWNER mode is the one long-lived copy the gateway starts and supervises: the gateway sets
 * CROW_ADDON_HOST=gateway LAST, and only on that copy (servers/gateway/proxy.js addonStdioEnv),
 * and the bot config writer strips the name from every bot block. Only that copy sends mail and
 * runs the schedulers.
 *
 * Everything else is BOT mode, fail closed: a bot's private copy, a broker child
 * (CROW_ADDON_HOST=bot), a satellite or service copy, an MCP client's own stdio copy. The absence
 * of a bot actor is not a signal (a bot copy started without an actor has none).
 */
export function isOwnerMode(env = process.env) {
  return Boolean(env) && env.CROW_ADDON_HOST === "gateway";
}
