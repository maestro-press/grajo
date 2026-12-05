/**
 * Workspace toolset configuration, read lazily from <CROW_HOME>/bundles/workspace/.env.
 * Bootstrap writes WORKSPACE_BOT_APP_PASSWORD after the MCP server is registered, so the
 * file is re-parsed whenever its mtime changes. The bundle codec decodes installer quoting.
 * Nothing here is ever logged.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { appImport } from "./app-root.js";
import { WsError } from "./result.js";
const { parseEnvText } = await appImport("servers/gateway/bundle-env-codec.js");

export const BOT_USER = "crow-bot";
/** A Nextcloud user name: 2-32 chars, lowercase, starting with a letter (the manifest's WORKSPACE_ADMIN_USER rule). */
export const USER_RE = /^[a-z][a-z0-9._-]{1,31}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const crowHome = () => process.env.CROW_HOME || join(homedir(), ".crow");
export const envPath = () => join(crowHome(), "bundles", "workspace", ".env");

let cache = null;
function readEnv() {
  const p = envPath();
  let st;
  try { st = statSync(p); } catch { return {}; }
  if (cache && cache.path === p && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.values;
  const values = parseEnvText(readFileSync(p, "utf8"));
  cache = { path: p, mtimeMs: st.mtimeMs, size: st.size, values };
  return values;
}

export function getConfig() {
  const e = readEnv();
  const host = HOST_RE.test(e.WORKSPACE_PUBLIC_HOST || "") ? e.WORKSPACE_PUBLIC_HOST : "";
  const port = /^[0-9]{2,5}$/.test(e.WORKSPACE_NC_SERVE_PORT || "") ? e.WORKSPACE_NC_SERVE_PORT : "8456";
  const appPassword = e.WORKSPACE_BOT_APP_PASSWORD || "";
  if (e.WORKSPACE_BOOTSTRAP_DONE !== "1" || !appPassword || !host) {
    throw new WsError("not_ready", `Crow Workspace setup has not finished. On the Crow machine run: bash ${join(crowHome(), "bundles", "workspace", "ops", "bootstrap.sh")}`);
  }
  // The bot's own Nextcloud login: crow-bot on the instance that runs Workspace; an attached instance has its own
  // least-privilege user (ops/attach.sh writes it). Present but invalid fails closed, and the message never echoes it.
  const rawUser = String(e.WORKSPACE_BOT_USER ?? "").trim();
  if (rawUser && !USER_RE.test(rawUser)) {
    throw new WsError("not_ready", "WORKSPACE_BOT_USER in the Workspace settings is not a valid Nextcloud user name (2-32 lowercase letters, digits, dots, dashes or underscores, starting with a letter). Fix that line in the bundle .env, then try again.");
  }
  const user = rawUser || BOT_USER;
  const jwtSecret = e.WORKSPACE_ONLYOFFICE_JWT_SECRET || "";
  // Comment loop (§3.2 a): the owners' Nextcloud uids; default the admin login bootstrap uses.
  const listed = String(e.WORKSPACE_OWNER_UIDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  const ownerUids = Object.freeze(listed.length ? [...new Set(listed)] : [e.WORKSPACE_ADMIN_USER || "admin"]);
  // Every account a comment may come from: crow-bot and this instance's own bot always, plus the other instances'
  // bots the first instance listed (attach.sh appends its own). An invalid name is ignored.
  const extraBots = String(e.WORKSPACE_KNOWN_BOT_USERS || "").split(",").map((x) => x.trim()).filter((x) => USER_RE.test(x));
  const knownBotUsers = Object.freeze([...new Set([BOT_USER, user, ...extraBots])]);
  return Object.freeze({
    user, appPassword, jwtSecret, host, knownBotUsers,
    // Attached to another instance's Workspace (ops/attach.sh): no comment watcher, no editor secret.
    attached: e.WORKSPACE_ATTACHED === "1",
    ncUrl: (process.env.WORKSPACE_NC_INTERNAL_URL || "http://127.0.0.1:3070").replace(/\/+$/, ""),
    ooUrl: (process.env.WORKSPACE_OO_INTERNAL_URL || "http://127.0.0.1:3071").replace(/\/+$/, ""),
    webBase: `https://${host}:${port}`,
    secrets: Object.freeze([appPassword, jwtSecret].filter(Boolean)),
    ownerUids,
    // Set (bootstrap: a duplicate owner display name) → the comment watcher does nothing.
    commentLoopBlocked: e.WORKSPACE_COMMENT_LOOP_BLOCKED || "",
    // Desktop Word refuses ONLYOFFICE's own zip container; ON (the default) re-writes such a file when its editor
    // session closes. Only an explicit WORKSPACE_REPACK_FOR_WORD=0/off/false/no turns it off.
    repackForWord: !["0", "off", "false", "no"].includes(String(e.WORKSPACE_REPACK_FOR_WORD ?? "").trim().toLowerCase()),
    // Nextcloud's instance id (the "<instanceid>_" of people.xml uids), when the editor has not shown it yet.
    ncInstanceId: /^[A-Za-z0-9]{1,64}$/.test(e.WORKSPACE_NC_INSTANCE_ID || process.env.WORKSPACE_NC_INSTANCE_ID || "") ? (e.WORKSPACE_NC_INSTANCE_ID || process.env.WORKSPACE_NC_INSTANCE_ID) : "",
  });
}

/**
 * Every form a secret can take on the wire: plain, URL-encoded, and inside an HTTP Basic header
 * (base64 / base64url of "<user>:<secret>"). Longest first so a form never leaves a partial match behind.
 */
function secretForms(c) {
  const out = new Set();
  for (const v of c?.secrets || []) {
    if (!v) continue;
    out.add(v); out.add(encodeURIComponent(v));
    const basic = Buffer.from(`${c.user || BOT_USER}:${v}`);
    out.add(basic.toString("base64")); out.add(basic.toString("base64url"));
  }
  return [...out].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** Replace every secret occurrence; a null cfg tries the live config and tolerates not_ready. */
export function redact(text, cfg) {
  let s = String(text);
  let c = cfg;
  if (!c) { try { c = getConfig(); } catch { c = null; } }
  for (const v of secretForms(c)) s = s.split(v).join("[redacted]");
  return s;
}

/** redact() applied to every string inside a JSON-able value (keys included). */
export function redactDeep(value, cfg) {
  if (typeof value === "string") return redact(value, cfg);
  if (Array.isArray(value)) return value.map((x) => redactDeep(x, cfg));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k, cfg), redactDeep(v, cfg)]));
  return value;
}
