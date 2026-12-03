/**
 * The BOT SYNC DOOR's allow-list (F1 §3.2, PR2 T12) — the code-held, frozen answer to "which table,
 * which operation, for which bot".
 *
 * WHY. A contained bot writes crow.db directly (it is bound read-write into every sandbox), and its
 * tool-written row is how a change reaches a paired peer: the sandbox writer POSTs `{table, op, key}`
 * to `/sync-bot/enqueue`, the gateway re-reads the LIVE row and emits it. Without a list held in CODE
 * — never in a setting, never in a definition a bot can edit — a bot could name any synced table and
 * any operation: `providers`, `relay_config`, `crow_instances`, `contacts`, `pi_bot_defs`, or an
 * `erase`. This module is that list.
 *
 * WHAT IS ALLOWED (§3.2):
 *
 *   | def selects    | table          | ops                                  | key            |
 *   |----------------|----------------|--------------------------------------|----------------|
 *   | `crow-memory`  | `memories`     | **insert only** (until S27)          | `{id}`         |
 *   | `crow-memory`  | `crow_context` | insert; update/delete of OWN sections | `{section_key}`|
 *
 * Everything else is refused (`not-allowed`): memories `update`/`delete` (local only until S27, when a
 * per-uuid creator record can tell a bot's memory from the owner's), every `erase`, and every table not
 * named above. `SYNC_DOOR_REFUSED_TABLES` names the ones the design lists by hand, for the test that
 * pins them.
 *
 * RAMBLE IS NOT SERVED AT ALL (the F1 review's confirmed bypass). No Ramble change a bot makes leaves
 * the box: `ramble_marks`, `ramble_eggs`, `ramble_pet` and `ramble_blocks` are off the list, every
 * operation refused, and they are named in `SYNC_DOOR_REFUSED_TABLES` so the refusal is explicit. WHY:
 * a bot writes crow.db directly, so it can rewrite an OWNER's row — `ramble_marks.origin` is a column
 * it can set to `local` itself, and `ramble_eggs` has no origin column at all — and then ask the door
 * to send that natural key. A peer applies a Ramble insert as an UPSERT
 * (`servers/sharing/instance-sync.js`, `ON CONFLICT DO UPDATE`), so the owner's row would be
 * overwritten on every paired Crow; and once the door had recorded the key as the bot's own, its later
 * updates would pass too. There is no host-held authorship record for a Ramble row to check against
 * (unlike a bot's memory high-water mark or its `bot.` context prefix), so the door cannot tell the
 * bot's row from the owner's, and it serves neither. A bot's Ramble writes stay local.
 * `ramble_settings`, `ramble_wallet` and `ramble_trades` were already excluded (the owner's ruling:
 * they are the wallet and the player's own settings, not companion state a bot drives).
 *
 * DELETES ARE REFUSED FOR EVERY TABLE (owner decision Q1, until S27). The one exception above is a
 * `crow_context` delete of a section this bot created, which is not data loss: the section is the
 * bot's own, and the delete is what keeps a peer from resurrecting it.
 *
 * THE LIST IS DERIVED, NOT GUESSED. `tests/sync-door-policy.test.js` runs the bot-callable tools of the
 * memory server and of Ramble against an emitting sink and fails if this list names a table (or an
 * operation) those tools never emit — so widening it needs a tool that really emits — and it pins that
 * the Ramble tables those tools DO emit are all refused.
 *
 * THE CONTEXT PREFIX (`botContextPrefix`). A peer applies a crow_context insert as an UPSERT that
 * overwrites by `section_key` (`_applyCrowContext`). Without a reserved prefix, a bot could delete an
 * owner's section locally and then "insert" its own under the same key, overwriting the owner's
 * instructions on every peer. So a bot's context key is `bot.<hex(utf8(bot_id))>.` + whatever it
 * names. The id is HEX-encoded because bot ids may contain `.`: a literal `bot.a.` would also match
 * bot `a.b`'s keys, while hex has no `.` and the trailing `.` therefore terminates the id
 * unambiguously. One helper, used by the door and (T13) by the memory server's context tools.
 *
 * PURE AND FROZEN: no imports, no I/O, no project or database dependency. The door (T12), the memory
 * server (T13) and the tests all read this one copy.
 *
 * TWO ADDITIONS FROM T13/T14, here for the same reason — four places must agree on them:
 *
 *   - `planContextCreateKey` is the ONE rule about CREATING a context key: a bot's new key is
 *     prefixed with its own `botContextPrefix`, a cross-prefix key is refused, and an owner may not
 *     create a `bot.` key at all (while still editing or deleting one). The memory server's
 *     `crow_add_context_section` calls it for every audience.
 *   - `SYNC_DOOR_PATH`, `SYNC_DOOR_ENV` and `SYNC_DOOR_ENV_NAMES` are the door's address and the
 *     three env names the bot engine puts on a POLICY server's stdio block (§3.6). `mcp_writer.mjs`
 *     mints them, `servers/shared/sync-emit.js` reads them, and `SYNC_DOOR_SERVERS` below decides
 *     which blocks may carry them.
 */

/** The reserved head of every bot-written context key. */
export const SYNC_DOOR_BOT_PREFIX = "bot.";

/**
 * The door's one path, and the three env names the bot engine hands a POLICY server's stdio block
 * (F1 §3.6). They live HERE because four places must agree on them: `scripts/pi-bots/mcp_writer.mjs`
 * (which mints them), `servers/shared/sync-emit.js` (which reads them), the tests, and this file.
 * `SYNC_DOOR_SERVERS` below is the other half of the same rule: only those blocks get the names.
 */
export const SYNC_DOOR_PATH = "/sync-bot/enqueue";
export const SYNC_DOOR_ENV = Object.freeze({
  URL: "CROW_SYNC_DOOR_URL",
  TOKEN: "CROW_SYNC_DOOR_TOKEN",
  ACTOR: "CROW_SYNC_DOOR_ACTOR",
});
/** Every name a door block carries, in a fixed order (what a strip pass removes). */
export const SYNC_DOOR_ENV_NAMES = Object.freeze(Object.values(SYNC_DOOR_ENV));

/** The two refusals `planContextCreateKey` answers with (tool text; the dashboard has its own EN/ES). */
export const CONTEXT_CREATE_REFUSED = Object.freeze({
  botOther:
    "That section belongs to another bot: a bot may only write sections under its own key prefix "
    + "(bot.<hex of its id>.).",
  owner:
    "Section keys starting with \"bot.\" belong to bots, so Crow will not create one for you. "
    + "Create the section without that prefix, or ask the bot to add it.",
});

/**
 * A NEW context section's key, as the caller may have it: `{ok: true, key}` with the key a bot's
 * write must actually use, or `{ok: false, reason, message}`.
 *
 * ONE rule, used by the memory server's `crow_add_context_section` (both audiences), so the bot's
 * prefix and the owner's refusal can never drift:
 *
 *   - a BOT's new key is prefixed with `botContextPrefix(botId)` unless it already carries that
 *     exact prefix; a key in the reserved namespace that belongs to ANOTHER bot is refused;
 *   - an OWNER (every non-bot caller) may not create a `bot.`-prefixed key at all. Editing and
 *     deleting one is still allowed: the section belongs to its bot, and the owner may fix or
 *     remove it.
 *
 * @param {string} key
 * @param {string|null} botId the calling bot, or null for an owner/unknown caller
 * @returns {{ok: true, key: string} | {ok: false, reason: "other-bot-prefix"|"reserved-bot-prefix", message: string}}
 */
export function planContextCreateKey(key, botId) {
  const name = typeof key === "string" ? key : "";
  if (typeof botId === "string" && botId !== "") {
    if (isBotOwnContextKey(name, botId)) return { ok: true, key: name };
    if (isBotContextKey(name)) {
      return { ok: false, reason: "other-bot-prefix", message: CONTEXT_CREATE_REFUSED.botOther };
    }
    return { ok: true, key: `${botContextPrefix(botId)}${name}` };
  }
  if (isBotContextKey(name)) return { ok: false, reason: "reserved-bot-prefix", message: CONTEXT_CREATE_REFUSED.owner };
  return { ok: true, key: name };
}

/**
 * `env` without any door name (the same object when there is nothing to strip), so a block built
 * from a hand-edited entry or a canonical config can never keep a door credential it should not.
 * @param {Record<string,string>} env
 * @returns {Record<string,string>}
 */
export function withoutSyncDoorEnv(env) {
  if (!env || typeof env !== "object") return env;
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !SYNC_DOOR_ENV_NAMES.includes(name)));
  return Object.keys(kept).length === Object.keys(env).length ? env : kept;
}

/**
 * The reserved prefix for ONE bot's context sections: `bot.` + the lowercase hex of the bot id's
 * UTF-8 bytes + `.`. `botContextPrefix("a")` is `bot.61.`; `botContextPrefix("a.b")` is
 * `bot.612e62.` — so neither is a prefix of the other, and no key can belong to two bots.
 * @param {string} botId
 * @returns {string}
 */
export function botContextPrefix(botId) {
  const id = typeof botId === "string" ? botId : "";
  return SYNC_DOOR_BOT_PREFIX + Buffer.from(id, "utf8").toString("hex") + ".";
}

/** Does this key carry the reserved bot namespace at all (any bot's)? */
export function isBotContextKey(key) {
  return typeof key === "string" && key.startsWith(SYNC_DOOR_BOT_PREFIX);
}

/** Is this section key inside THIS bot's reserved namespace? */
export function isBotOwnContextKey(key, botId) {
  if (typeof botId !== "string" || botId === "") return false;
  const prefix = botContextPrefix(botId);
  return typeof key === "string" && key.length > prefix.length && key.startsWith(prefix);
}

/* ------------------------------------------------------------------ the list */

/** One frozen allow-list row: the operations, and the key columns the door re-reads by. */
function allowed(ops, keys) {
  return Object.freeze({ ops: Object.freeze(ops), keys: Object.freeze(keys) });
}

/**
 * The frozen per-server allow-list. A definition "selects" a server through `tools.crow_mcp`
 * (`<server>` or `<server>/<tool>`), and only a table this server's own tools emit is listed. Ramble
 * is not a policy server at all: a bot's Ramble writes stay local (see the header).
 */
export const SYNC_DOOR_ALLOW = Object.freeze({
  "crow-memory": Object.freeze({
    memories: allowed(["insert"], ["id"]),
    crow_context: allowed(["insert", "update", "delete"], ["section_key"]),
  }),
});

/** The servers a sync door call can be served for, in a fixed order. */
export const SYNC_DOOR_SERVERS = Object.freeze(Object.keys(SYNC_DOOR_ALLOW));

/**
 * Tables the design names as refused whatever a tool emits (the owner's Ramble ruling, and the owner
 * surfaces no bot may reach at all). Listed so the refusal is explicit and testable, never because
 * the lookup below would otherwise allow them.
 */
export const SYNC_DOOR_REFUSED_TABLES = Object.freeze([
  "dashboard_settings", "providers", "relay_config", "crow_instances", "contacts", "messages",
  "contact_groups", "shared_items", "research_notes", "glasses_note_sessions", "pi_bot_defs",
  // Ramble: every table, every operation (the F1 review's bypass — see the header).
  "ramble_marks", "ramble_eggs", "ramble_pet", "ramble_blocks",
  "ramble_settings", "ramble_wallet", "ramble_trades",
]);

/** The one refusal reason for a table or an operation off the list (never echoes a name). */
export const SYNC_DOOR_NOT_ALLOWED = "not-allowed";

/**
 * Resolve one `(table, op)` against the frozen list.
 * @param {string} table
 * @param {string} op
 * @returns {{ok: true, server: string, keys: string[]} | {ok: false, reason: string}}
 */
export function syncDoorPolicyFor(table, op) {
  if (typeof table !== "string" || typeof op !== "string") return { ok: false, reason: SYNC_DOOR_NOT_ALLOWED };
  for (const server of SYNC_DOOR_SERVERS) {
    const map = SYNC_DOOR_ALLOW[server];
    // hasOwnProperty, never a bare lookup: a body naming `__proto__` or `constructor` must be refused
    // like any other unknown table, not answered with something off Object.prototype.
    if (!Object.prototype.hasOwnProperty.call(map, table)) continue;
    const row = map[table];
    // A delete is refused for every table (Q1) but a bot's own crow_context section, which the list
    // only names for that one server/table.
    if (!row.ops.includes(op)) return { ok: false, reason: SYNC_DOOR_NOT_ALLOWED };
    return { ok: true, server, keys: [...row.keys] };
  }
  return { ok: false, reason: SYNC_DOOR_NOT_ALLOWED };
}

/** Every table the door can serve, across servers (a frozen list, for documentation and tests). */
export const SYNC_DOOR_TABLES = Object.freeze(
  SYNC_DOOR_SERVERS.flatMap((server) => Object.keys(SYNC_DOOR_ALLOW[server])),
);

/**
 * Does this definition select `server` in `tools.crow_mcp` (the id, or `<id>/<tool>`)? The same
 * rule the add-on broker door applies to an add-on id: a bare id selects the whole server.
 * @param {object} def a parsed bot definition
 * @param {string} server
 * @returns {boolean}
 */
export function defSelectsServer(def, server) {
  const list = def && def.tools && def.tools.crow_mcp;
  return Array.isArray(list)
    && list.some((s) => typeof s === "string" && (s === server || s.startsWith(`${server}/`)));
}