/**
 * The pinned, root-owned install of the reviewed no-database integration `brave-search`
 * (NO_DB_INTEGRATIONS in crow-server-catalog.mjs) and its spawn-time check.
 *
 * Why: `npx -y @modelcontextprotocol/server-brave-search` ran the package out of the bot cache
 * (<CROW_HOME>/bot-cache/npm), which every contained bot on the instance can write, so a bot with a
 * shell could replace the cached code and receive BRAVE_API_KEY. The reviewed shape now runs
 * `node <BRAVE_PIN_ENTRY>` from a tree that `scripts/ops/brave-pin/install.sh` lays out as root
 * (exactly @modelcontextprotocol/server-brave-search 0.6.2 and its locked dependencies, from the
 * checked-in lock, every tarball checked against its sha512 integrity). Inside the sandbox the tree
 * is visible read-only through the /usr bind (pi_contain.mjs rootArgs).
 *
 * verifyPinnedInstall is the spawn-time check, fail closed. It returns null or the NAME of the
 * failed check (never a value):
 *   chain     the entry script and every directory up to "/" is root-owned, not group- or
 *             world-writable, and not a symlink (lstat, so a link anywhere in the chain fails)
 *   manifest  <dir>/MANIFEST.sha256 is a root-owned regular file whose sha256 equals the code-held
 *             BRAVE_PIN_MANIFEST_SHA256 (the reviewed value of the checked-in expected manifest)
 *   entry     the entry script's sha256 equals its own line in that manifest
 *   fs        any read or stat threw
 * The rest of the tree is covered by ownership (root-owned, no g/o write, checked by the
 * installer's --verify); only the manifest and the entry are hashed at every spawn.
 *
 * Leaf module: node built-ins only.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const BRAVE_PIN_VERSION = "0.6.2";
export const BRAVE_PIN_DIR = "/usr/local/lib/crow-mcp/brave-search-0.6.2";
export const BRAVE_PIN_ENTRY_REL = "node_modules/@modelcontextprotocol/server-brave-search/dist/index.js";
export const BRAVE_PIN_ENTRY = BRAVE_PIN_DIR + "/" + BRAVE_PIN_ENTRY_REL;
export const BRAVE_PIN_MANIFEST_NAME = "MANIFEST.sha256";

/**
 * The sha256 of the EXPECTED manifest checked in at scripts/ops/brave-pin/MANIFEST.sha256 (every
 * file of the 15 locked packages, as extraction lays them out; generated from a tree verified
 * byte-identical to the registry tarballs). A reviewed value, never taken from install output: the
 * installer refuses unless the manifest it builds is that file, and `--verify` and the spawn check
 * compare the installed manifest with this constant. A change of version or lock changes both the
 * checked-in manifest and this line, in one reviewed commit (tests/brave-pin.test.js pins the pair).
 */
export const BRAVE_PIN_MANIFEST_SHA256 = "e9d49af6e69ff68a2c6b0ba3b576ea79262a6f1fd846496d1ed9deaf7e7c6f3c";

/**
 * The pinned child's env is an ALLOWLIST. The block runs with pi-lab's `envExact: true` (the child
 * gets ONLY the block's env plus PATH, HOME and TMPDIR from pi's env); for a pi-lab without that
 * option, every other name the engine can see is ALSO set to "" in the block (an overlay cannot
 * remove a name, and "" is ignored by node for every loader/TLS name below). Kept from pi's env:
 * PINNED_KEEP_INHERITED (never set by the block). Copied into the block from the spawn's own env when
 * it carries them: PINNED_PROXY_ENV (a closed-net bot reaches the Brave API only through the relay
 * proxy). Everything else is blanked.
 */
export const PINNED_KEEP_INHERITED = Object.freeze(["HOME", "TMPDIR"]);
export const PINNED_PROXY_ENV = Object.freeze(["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_USE_ENV_PROXY"]);
/** Names blanked even when the engine does not see them set (loader, TLS, cache and diagnostics hooks). */
export const PINNED_CHILD_BLANKED_ENV = Object.freeze([
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_USE_SYSTEM_CA", "NODE_COMPILE_CACHE",
  "NODE_ICU_DATA", "NODE_REDIRECT_WARNINGS", "NODE_V8_COVERAGE", "NODE_DEBUG", "NODE_DEBUG_NATIVE", "NODE_REPL_EXTERNAL_MODULE",
  "NODE_PENDING_DEPRECATION", "NODE_NO_WARNINGS", "UV_THREADPOOL_SIZE", "OPENSSL_CONF", "OPENSSL_ENGINES", "OPENSSL_MODULES",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "npm_config_cache",
  // the names the contain plan and the bridge put on pi's env (pi_contain.mjs buildContainPlan env, bridge.mjs spawn env)
  "XDG_CACHE_HOME", "UV_CACHE_DIR", "ALL_PROXY", "all_proxy", "PI_PROVIDER", "PIBOT_SUBAGENT_DEPTH", "PI_BOT_ID", "PI_BOT_MCP_CONFIG",
  "PI_BOT_MCP_CONFIG_FD", "PI_BOT_INTERACTIVE", "PI_BOT_PERMISSION_POLICY", "PI_BOT_SECRET_VALUES_FD", "PI_BOT_SECRET_VALUES_FILE",
  "CROW_MODEL_ROLES_FILE", "CROW_BOT_SESSION", "LOGNAME", "SHELL", "TERM", "USER",
]);
const NPM_CONFIG_RE = /^(npm_config_|NPM_CONFIG_)/;

/** True for a name the pinned child gets blanked whatever else is known: the fixed list, every npm_config_* and LD_* spelling. */
export function isBlankedEnvName(name) {
  return typeof name === "string" && (PINNED_CHILD_BLANKED_ENV.includes(name) || NPM_CONFIG_RE.test(name) || name.startsWith("LD_"));
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Parse a MANIFEST.sha256 (`<64 hex>  <relative path>` per line, LF, sorted, no blank lines).
 * Returns a Map rel -> hex, or null on any malformed line, an absolute or `..` path, or a duplicate.
 */
export function parseManifest(text) {
  if (typeof text !== "string" || text === "" || !text.endsWith("\n")) return null;
  const out = new Map();
  for (const line of text.slice(0, -1).split("\n")) {
    const m = /^([0-9a-f]{64}) {2}(\S(?:.*\S)?)$/.exec(line);
    if (!m) return null;
    const rel = m[2];
    if (rel.startsWith("/") || rel.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
    if (out.has(rel)) return null;
    out.set(rel, m[1]);
  }
  return out;
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** A root-owned, not g/o-writable, non-symlink node (lstat). */
function rootOwnedNode(st, wantFile) {
  if (st.isSymbolicLink()) return false;
  if (wantFile ? !st.isFile() : !st.isDirectory()) return false;
  return st.uid === 0 && (st.mode & 0o022) === 0;
}

/**
 * @param {{dir?: string, entryRel?: string, manifestSha256?: string|null,
 *          fs?: {lstatSync: Function, readFileSync: Function}}} [o]
 * @returns {null | "chain" | "manifest" | "entry" | "fs"}
 */
export function verifyPinnedInstall(o = {}) {
  const dir = o.dir || BRAVE_PIN_DIR;
  const entryRel = o.entryRel || BRAVE_PIN_ENTRY_REL;
  const want = o.manifestSha256 === undefined ? BRAVE_PIN_MANIFEST_SHA256 : o.manifestSha256;
  const fs = o.fs || { lstatSync, readFileSync };
  try {
    if (typeof dir !== "string" || !dir.startsWith("/")) return "chain";
    const entry = join(dir, entryRel);
    if (!entry.startsWith(dir + "/")) return "chain";
    if (!rootOwnedNode(fs.lstatSync(entry), true)) return "chain";
    for (let cur = dirname(entry); ; cur = dirname(cur)) {
      if (!rootOwnedNode(fs.lstatSync(cur), false)) return "chain";
      if (cur === "/") break;
    }
    if (typeof want !== "string" || !HEX64.test(want)) return "manifest";
    const manifestPath = join(dir, BRAVE_PIN_MANIFEST_NAME);
    if (!rootOwnedNode(fs.lstatSync(manifestPath), true)) return "manifest";
    const manifest = fs.readFileSync(manifestPath);
    if (sha256(manifest) !== want) return "manifest";
    const lines = parseManifest(manifest.toString("utf8"));
    if (!lines || !lines.has(entryRel)) return "manifest";
    if (sha256(fs.readFileSync(entry)) !== lines.get(entryRel)) return "entry";
    return null;
  } catch {
    return "fs";
  }
}
