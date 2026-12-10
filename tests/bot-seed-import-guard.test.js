/**
 * The seed never enters a bot — a CI guard over bot-reachable code.
 *
 * One exception, stated here so nobody reads this header as a claim the code does not keep:
 * Ramble's stdio server (bundles/ramble/server/server.js) still reaches the identity as its LAST
 * fallback, for a db no gateway has ever written a public-persona cache to, so it stays on the
 * allow-list below — and when its tools take that fallback they mint nothing.
 * Everywhere else the seed never enters a bot.
 *
 * The bot-run extensions need CREDENTIALS, never the instance seed: storage needs the opened
 * Shared Storage settings (piped over the fd by scripts/pi-bots/mcp_writer.mjs), and Ramble
 * needs public persona authors. So no code that a Crow bot can execute may import the modules
 * that hold the seed — or the key the stored-verifier MACs are minted under:
 *
 *   servers/sharing/identity.js    — the master seed, every derived key, loadOrCreateIdentity
 *   servers/sharing/secret-box.js  — the HKDF "crow-secret-box-v1" seal key over that seed
 *   servers/shared/token-mac.js    — <CROW_HOME>/secrets/token-hmac.key: the HMAC key a
 *                                    stored credential's verifier is computed with. A bot that
 *                                    read it could forge the very rows the keyed hashes exist
 *                                    to protect, so it is host-only like the two above.
 *   servers/gateway/keychain/key.js — <CROW_HOME>/secrets/keychain.key: the keychain's OWN key
 *                                    (never the instance seed). It seals saved provider API keys
 *                                    and add-on secrets, so a bot that read it could open both.
 *   servers/gateway/keychain/provider-key-box.js — the provider-key box sealed under that key:
 *                                    the envelope, its AAD and its fingerprint. A bot that could
 *                                    import it could derive over the key; provider keys reach a
 *                                    bot only through servers/shared/provider-keyring.js, whose
 *                                    implementation the GATEWAY installs.
 *
 * "Bot-reachable" is DERIVED, not hard-coded:
 *   - every stdio server the bot catalog can emit (CORE_SERVERS + CONDITIONAL_SERVERS): the
 *     directory of that server's entry file, walked whole;
 *   - every bundle's server/ (any add-on can be enabled for a bot in Bot Builder);
 *   - scripts/pi-bots/** — the engine itself, and the fetch/CLI helpers it runs.
 *
 * COMBINED_SERVER (crow-core) is deliberately NOT in that set: scripts/pi-bots/crow-server-
 * catalog.mjs emits per-server blocks only and never crow-core, so no bot runs it — it is the
 * OWNER's combined spawn, and it imports the whole sharing server. A test below pins the
 * exclusion (the catalog must never start emitting crow-core); if that changes, this set must
 * grow and the sharing tree must stop needing the seed. For the same reason crow-sharing's
 * directory is never a ROOT (it is a BOT_EXCLUDED_SERVERS name), though the walk still walks
 * INTO servers/sharing through imports — see the next paragraph.
 *
 * The guard is TRANSITIVE. A bot that imports a module which imports the seed has reached the
 * seed, so the walk follows the static import graph from that file set — relative specifiers,
 * `require("…")`, literal `import("…")` and the bundle `appImport("…")` seam, including
 * re-exports (`export … from`) — and fails on the FIRST file that reaches the two modules
 * below, reporting the whole chain (`servers/memory/server.js -> … -> servers/sharing/identity.js`).
 *
 * The stop set is ALLOWED_HOST_SIDE: a file listed there IS the host side (it opens a value
 * and pipes the opened config), so a chain that reaches it is fine and the walk stops there.
 * The seed's own home is walked like any other tree — reaching servers/sharing/identity.js
 * from anywhere is exactly the violation.
 *
 * A non-literal specifier (`import(name)`, a template literal, `require(prefix + name)`,
 * `appImport(dynamic)`) cannot be followed by any static check, so a bot-reachable file that
 * uses one FAILS unless it is in ALLOWED_DYNAMIC_IMPORT with a reason. This is checked over
 * the WHOLE WALKED SET — the starting trees AND every file the walk reaches through imports —
 * not just the starting trees. A file that is reached by an import is bot-reachable in exactly
 * the same sense as one that starts there, so a computed specifier in it hides its target just
 * as well: `servers/gateway/fix-it/owner-rule.js` was such a file (a lazy `import(new
 * URL(…).href)` of the owner rule, used to keep the gateway's session checks off the walk's
 * radar), and it was a guard EVASION, not a fix. The real fix was to cut the chain at its
 * source: the ownership helpers a bot-reachable server needs live in
 * servers/shared/project-ownership.js, so servers/research/server.js never loads the
 * lifecycle's delete machinery (servers/gateway/proxy.js → fix-it → the session checks).
 *
 * REMAINING LIMIT, stated plainly: this is static analysis of the source. It follows only
 * specifiers written as string literals in this repo's bot-reachable trees, and it only looks
 * at the FILES this repo's own import graph reaches. Code reached through a node_modules
 * package's own internals, through a computed specifier in a file that is allow-listed with a
 * reason, or through a file this walk cannot resolve (a missing extension-less path, a symlink
 * target outside the repo) is NOT covered — the allow-list entries and the review of each
 * non-literal import are the human half of the check.
 *
 * TWO MORE LIMITS, both about where the walk STOPS. (a) The non-literal-import review runs over
 * `walked`, which is the starting trees plus everything the walk reached — and the walk stops at
 * every ALLOWED_HOST_SIDE entry (that file IS the host side), so a file reachable only BEYOND
 * one of those entries is never scanned for a computed specifier either. (b) Neither check says
 * anything about the gateway's session checks for such a file. Those are covered — with NO stop
 * set at all — by tests/bundle-server-no-gateway-auth.test.js, which walks the same bot-loadable
 * trees and fails if any chain reaches servers/gateway/dashboard/auth.js, local-session.js or
 * servers/gateway/token-store.js.
 *
 * ALLOWED_HOST_SIDE lists the files that legitimately touch the seed, each with the reason.
 * Every entry is one of two shapes: the bridge's HOST-SIDE hydration (it opens the value and
 * pipes only the opened config, never the key) or a module whose seed use sits behind a
 * host-only condition (the gateway process, never a bot child).
 * A NEW entry must be justified in the same way — "it is convenient" is exactly the change
 * this test exists to refuse.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { CORE_SERVERS, CONDITIONAL_SERVERS, ROOT } from "../scripts/server-registry.js";
import { crowServerCatalog } from "../scripts/pi-bots/crow-server-catalog.mjs";

/** The host-only modules a bot-reachable file may never import (see the header). */
const GUARDED_MODULES = [
  "servers/sharing/identity.js",
  "servers/sharing/secret-box.js",
  "servers/shared/token-mac.js",
  // The keychain's OWN key, and the provider-key box sealed under it: a bot that
  // read either could open every saved provider key and every add-on secret.
  "servers/gateway/keychain/key.js",
  "servers/gateway/keychain/provider-key-box.js",
  // The profile-key helper (the one module that calls the box for the `profile`
  // purpose): gateway-only, never bot-reachable.
  "servers/gateway/ai/profile-keys.js",
  // The Phone owner-approval seal and dial ledger (phone 0.2.12): it mints and checks the
  // approval MAC under the token-mac key and writes <CROW_HOME>/secrets/phone-approval-
  // generations.json. Only the gateway (bundles/phone/panel/routes.js) loads it; a bot that
  // could import it could seal its own call.
  "servers/shared/phone-approval-seal.js",
  // The ntfy reminder buttons' token store (#72 a): a bot that could mint or read these could pause
  // a reminder or dismiss a notification. Gateway-only; servers/shared/notifications.js (which the
  // memory server loads) never imports it.
  "servers/gateway/reminder-action-tokens.js",
  // The HOME LOCATION store: the owner's address at <CROW_HOME>/secrets/home-location.json. Only
  // the gateway reads it (For You's weather falls back to the home city), and a bot that could
  // import the reader could read the address — the file lives in the directory no sandbox binds.
  "servers/shared/home-location.js",
  // The private map layer RELEASE store (`servers/gateway/reports/private-release.js`): it mints and checks the
  // `report:private-release` MAC under the token-mac key and writes the host ledger
  // `<CROW_HOME>/secrets/report-private-releases.json` that owns each release's generation. A bot that could
  // import it could allow itself the owner's private map layers. Gateway and owner CLI only.
  "servers/gateway/reports/private-release.js",
  // The derived sync-outbox key (F1 §2.3): K_sync = HKDF-SHA256(<token-hmac master>, "",
  // "sync:outbox"), written to <CROW_HOME>/secrets/sync-outbox.key. A bot that could read it could
  // forge a sealed outbox row (the MAC's whole point is that it cannot); the loader of the MASTER it
  // is derived from is token-mac (guarded above), and the derivation itself is the gateway boot's
  // (servers/gateway/boot/sync-outbox-key.js, which imports token-mac). The host-only seal
  // (servers/shared/sync-outbox-seal.js) reads the derived key through this module.
  "servers/shared/sync-outbox-key.js",
  // Box for bots (phase 3): the Box CLIENT holds the owner's Box credential (the app's client secret
  // and the rotating refresh token), and the secrets reader is the one module that opens
  // <CROW_HOME>/secrets/box-files.json. A bot's Box tools are served by the GATEWAY's door
  // (servers/gateway/box-files/bot-door.js, mounted at boot); no bot-reachable file may import either.
  "servers/gateway/box-files/client.js",
  "servers/gateway/box-files/secrets.js",
].map((p) => resolve(ROOT, p));

/** Where those modules live: not a ROOT of the walk, see the header. */
const SEED_HOME = resolve(ROOT, "servers", "sharing");

/**
 * Files allowed to reach the seed, each because it is HOST-SIDE. Keys and values are repo
 * relative paths and the reason. Adding an entry is a security decision, not a formality.
 */
export const ALLOWED_HOST_SIDE = Object.freeze({
  "servers/storage/s3-client.js":
    "the storage client. Its openers (loadSharedStorageFromDb/Sync, useDbStorageConfig, " +
    "useDbStorageConfigFromInstance, initStorageFromInstance) open storage.shared.* for the " +
    "OWNER's path (the gateway, an owner's own spawn); a hydrated bot turn goes through " +
    "adoptHostStorage with its own scoped bot storage key and never reaches them, and a " +
    "file-delivery bot turn is explicitly off (tests/pibot-shared-storage-hydrate.test.js and " +
    "tests/bot-storage-key.test.js pin both).",
  "scripts/pi-bots/bridge.mjs":
    "the bot ENGINE — the host process that spawns pi; a bot never loads it. Its one seed import " +
    "is identity.js's identityDataDir, used only as the ANCHOR of the directory whose " +
    "identity.json the child's sandbox must mask (it is handed to identityCandidates()); the " +
    "path is passed on and the seed itself is never read, opened or derived from. It also " +
    "installs the provider-key DISPLAY source (servers/gateway/keychain/provider-key-values.js) " +
    "into servers/shared/secret-values-collect.js's seam, so the masking set can include the " +
    "saved provider keys — the values are masked, never handed to a bot.",
  "scripts/pi-bots/identity-candidates.mjs":
    "the ONE list of identity-named files a spawn must mask. Its identity.js import sits inside " +
    "identityAnchors(), the host-side anchor resolver called by the bridge's spawn path and by " +
    "the boot check; only the seed directory PATH is taken from it, and it is imported lazily " +
    "so this module stays dependency-free for the settings and unit-test callers.",
  "scripts/pi-bots/gateways/crow-messages.mjs":
    "Crow Messages' HOST-SIDE adapter (the pibot-gateways process, never a bot child): it reads " +
    "the instance identity to address this instance on its own relay, which is the same " +
    "authority the gateway has.",
  "servers/sharing/instance-sync.js":
    "instance sync's signing (identity.js's sign/verify) is reached only from emitChange and " +
    "the feed paths, which run in the GATEWAY process that owns the feeds; a bot's server " +
    "reaches this module through sync-emit only for its pure helpers (SYNCED_TABLES, " +
    "shouldSyncRow, shouldInitInstanceSync, stripLocalOnlyColumns), and takes the queue path " +
    "there instead of signing anything.",
  "servers/sharing/managers.js":
    "the sharing-managers aggregator (peer manager, sync, nostr). servers/shared/history/erase.js " +
    "reaches it through a LAZY import inside the peer-announce path only; a bot child that loads " +
    "erase.js for its DDL/tombstone tables never calls eraseEventsFor, so no manager (and no " +
    "identity) is loaded on that path.",
  "servers/shared/addon-secrets.js":
    "the add-on keychain seam — a REVIEWED door between bot-reachable code and " +
    "servers/gateway/keychain/key.js (now on the guarded list). It reasons only about an " +
    "add-on's own env NAMES: the sync reader opens exactly the names that add-on's spawn was " +
    "given, and the sealer needs the same key to seal a save. It never reads the instance " +
    "seed, never lists another add-on's keys, and never touches provider keys: those have TWO " +
    "reviewed doors of their own, and neither is this one — the read/write seam " +
    "servers/shared/provider-keyring.js (whose cryptographic half, " +
    "servers/gateway/keychain/provider-key-box.js, is host side and refused here), and the " +
    "HOST-ONLY display collector servers/gateway/keychain/provider-key-values.js, which the bot " +
    "engine installs into the masking set and no bot-reachable file imports.",
  "servers/gateway/addon-keys-paths.js":
    "the REVIEWED path pair, not host-side: it resolves {dbPath, keyPath} for the gateway's own " +
    "add-on seal and for a bundled add-on's install-time reader (bundles/campaigns/server/key.js " +
    "reaches it through the app root). It returns two PATHS and never opens either; the key " +
    "module it imports is the same one servers/shared/addon-secrets.js is allowed to reach, and " +
    "a bot that holds the path still cannot read <CROW_HOME>/secrets in the walled tiers.",
  "bundles/ramble/server/server.js":
    "Ramble's stdio server takes its PUBLIC persona authors from the gateway's cache in " +
    "ramble_settings (local.persona.real/.world/.caw, written at boot) and reaches the identity " +
    "only as the fallback for a db no gateway has written one to — a fallback that reads and " +
    "never mints (loadIdentityIfPresent, never loadOrCreateIdentity) and whose own tests pin " +
    "that. A bot turn on a running gateway never gets there; with no cache and no readable " +
    "identity it answers 'Ramble needs the Crow gateway (with sharing on) to have run.' instead.",
});

/**
 * Files allowed to use a NON-literal import specifier (`import(x)`, a template literal,
 * `require(prefix + y)`, `appImport(dynamic)`), each with the reason the target can only be
 * one of a known set. A static walk cannot follow these, so every entry is a place where the
 * guard is knowingly blind. Keep it empty unless there is no alternative.
 */
export const ALLOWED_DYNAMIC_IMPORT = Object.freeze({
  "bundles/*/server/app-root.js":
    "the app-root seam ITSELF: appImport(rel) is import(pathToFileURL(join(APP_ROOT, rel)).href), " +
    "fixed by construction. Every call site passes a literal, and the transitive walk reads each " +
    "of those appImport(\"…\") edges.",
  "bundles/artifacts/server/design.js":
    "createDesign takes importKit/importShared as INJECTED seams (tests pass fakes); the defaults " +
    "load the installed Design-kit copy from a computed path and the app's shared design-kit " +
    "module through a literal appImport, neither of which reaches the seed.",
  "bundles/meta-glasses/server/device-store.js":
    "a shim that loads the app's servers/shared/device-store.js from the first of three fixed " +
    "repo roots that has it (CROW_APP_ROOT, the checkout, ~/crow) — one fixed repo file, no " +
    "caller-controlled path.",
  "bundles/meta-glasses/server/server.js":
    "_providerPath is one of the fixed repo paths to the AI provider adapter module, chosen by a " +
    "version check — never a caller-controlled specifier.",
  "bundles/studio/server/render.js":
    "require(join(ENGINE_DIR, \"resample.js\")): a fixed file name inside the bundle's own engine " +
    "directory, not a caller-controlled path.",
  "servers/gateway/dashboard/settings/registry.js":
    "loadAddonSettings() imports the settings-section.js of each INSTALLED add-on " +
    "(join(CROW_HOME, 'bundles', id, 'settings-section.js')). Every id is checked against the " +
    "gateway's bundle-id rule (isValidBundleId, servers/gateway/skills-catalog.js) BEFORE the " +
    "join, and a record whose id fails it is skipped with a warning, so the file name and the " +
    "directory are both fixed: the target is always one add-on's own settings section — the " +
    "settings door of the install mechanism itself. It cannot be a literal specifier: the " +
    "set of add-ons is the operator's, not the repo's. The gateway calls this at boot; " +
    "bot-reachable code reaches the module only for readSetting/writeSetting (never GROUPS, " +
    "never loadAddonSettings).",
  "servers/shared/sync-outbox-seam.js":
    "the sync-outbox SEAM itself (F1 §2.3), the reviewed door between bot-loadable code " +
    "(servers/shared/sync-emit.js, which the memory server, sharing and Ramble all load) and the " +
    "HOST-ONLY seal (servers/shared/sync-outbox-seal.js, which holds the derived key and writes the " +
    "one sync_outbox INSERT). The specifier is built from this module's own directory " +
    "(new URL('./sync-outbox-seal.js', import.meta.url)) — never a caller-controlled path — and the " +
    "import runs ONLY after the derived-key probe in this same file accepted a 32-byte 0600 " +
    "secrets/sync-outbox.key in this user's 0700 secrets dir, so a sandboxed bot (no secrets/, no " +
    "key) never loads the key-holding module at all. It cannot be a literal specifier: the seam is " +
    "node-builtins-only by contract (it sits on a bot's load path) and a static import of the seal " +
    "would put the derived key's loader on that path.",
});

/** File extensions the guard reads (the trees it scans are JS/ESM). */
const CODE_FILE = /\.(?:js|mjs|cjs)$/;

/** Every regular file under `dir` (recursive, no symlinks followed). */
function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && CODE_FILE.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * The bot-reachable file set, derived from the registry + the bundles tree + scripts/pi-bots.
 * `root` is the repo root (a fixture root in the temp-copy test).
 */
export function botReachableFiles({ root = ROOT } = {}) {
  const files = [];
  const seen = new Set();
  const add = (list) => { for (const f of list) if (!seen.has(f)) { seen.add(f); files.push(f); } };
  add(coreBotServerFiles({ root }));
  add(bundleServerFiles({ root }));
  add(walk(resolve(root, "scripts", "pi-bots")));
  return files;
}

/**
 * Every code file under the directory of each stdio server the bot catalog can emit
 * (CORE_SERVERS + CONDITIONAL_SERVERS), walked whole. The seed's own home is skipped: those
 * modules ARE the guarded thing (see the header), and servers/sharing is never a bot entry
 * (the catalog emits `crow-sharing` only for the OWNER's combined spawn).
 *
 * Exported because tests/bundle-server-no-gateway-auth.test.js scans the SAME core server
 * trees for the gateway's session checks — one derivation, so the two guards cannot drift
 * apart on which trees are bot-reachable.
 */
export function coreBotServerFiles({ root = ROOT } = {}) {
  const files = [];
  const seen = new Set();
  const seedHome = resolve(root, "servers", "sharing");
  for (const spec of [...CORE_SERVERS, ...CONDITIONAL_SERVERS]) {
    const entry = Array.isArray(spec.args) ? spec.args[0] : null;
    if (typeof entry !== "string" || !entry) continue;
    const dir = resolve(root, dirname(entry));
    if (dir === seedHome || dir.startsWith(seedHome + sep)) continue;
    for (const f of walk(dir)) if (!seen.has(f)) { seen.add(f); files.push(f); }
  }
  return files;
}

/** Every code file under every `bundles/<id>/server/` (any add-on can be enabled for a bot). */
export function bundleServerFiles({ root = ROOT } = {}) {
  const files = [];
  const seen = new Set();
  let bundles = [];
  try { bundles = readdirSync(resolve(root, "bundles"), { withFileTypes: true }); } catch { bundles = []; }
  for (const b of bundles) {
    if (!b.isDirectory()) continue;
    const serverDir = resolve(root, "bundles", b.name, "server");
    let st = null;
    try { st = statSync(serverDir); } catch { st = null; }
    if (!(st && st.isDirectory())) continue;
    for (const f of walk(serverDir)) if (!seen.has(f)) { seen.add(f); files.push(f); }
  }
  return files;
}

/** The string-literal specifier of every import/require/appImport call in `src`. */
export function importSpecifiers(src) {
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,                        // import … from "x" | export … from "x"
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,             // dynamic import("x")
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,            // createRequire / CJS
    /\bappImport\s*\(\s*["']([^"']+)["']\s*\)/g,          // the app-root seam bundles use
  ];
  const out = [];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(src)) !== null) out.push(m[1]);
  }
  return out;
}

/** Does this specifier name one of the guarded host-only modules, from a file at `file`? */
export function namesSeedModule(spec, file, { root = ROOT } = {}) {
  const guarded = GUARDED_MODULES.map((p) => (root === ROOT ? p : resolve(root, relative(ROOT, p))));
  const clean = String(spec).split("?")[0];
  if (!clean) return false;
  let abs = null;
  if (clean.startsWith(".")) abs = resolve(dirname(file), clean);
  else if (clean.startsWith("/")) abs = clean;
  // The appImport seam names a REPO-relative path ("servers/storage/s3-client.js"), which a
  // bundle resolves against its app root. A bare package name never is one.
  else if (/^(?:servers|bundles|scripts|src)\//.test(clean)) abs = resolve(root, clean);
  else return false;
  return guarded.includes(abs) || guarded.includes(abs + ".js");
}

/**
 * The repo file a specifier names, from a file at `file`, or null when it names nothing this
 * guard can read. Only the shapes a bot-reachable file uses to reach repo code resolve: a
 * relative specifier, an app-root one ("servers/…", "bundles/…", "scripts/…", "src/…") and
 * an absolute path inside the root. A bare package name (a node: builtin, "zod", "@scope/x")
 * names code outside this repo — see the header's remaining limit.
 */
export function resolveImportTarget(spec, file, { root = ROOT } = {}) {
  const clean = String(spec || "").split("?")[0];
  if (!clean) return null;
  let abs = null;
  if (clean.startsWith(".")) abs = resolve(dirname(file), clean);
  else if (clean.startsWith("/")) abs = clean;
  else if (/^(?:servers|bundles|scripts|src)\//.test(clean)) abs = resolve(root, clean);
  else return null;
  const candidates = [abs, abs + ".js", abs + ".mjs", abs + ".cjs", join(abs, "index.js")];
  for (const candidate of candidates) {
    if (candidate !== root && !candidate.startsWith(root + sep)) continue; // never outside the root
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* try the next shape */ }
  }
  return null;
}

/**
 * The TRANSITIVE walk: every chain from the bot-reachable file set to a seed module.
 *
 * Breadth-first over the static import graph, one entry per file (the shortest chain wins so
 * the report is readable). ALLOWED_HOST_SIDE is the stop set: a file listed there is host
 * side, so a chain that reaches it is fine and the walk does not continue through it — those
 * files are reported back in `reachedAllowed` so the list itself cannot rot.
 *
 * @returns {{violations: Array<{file: string, spec: string, line: number, chain: string[]}>,
 *            reachedAllowed: Set<string>,
 *            walked: string[]}} repo-relative paths throughout; `walked` is EVERY file the
 *            walk read (abs paths) — the whole bot-reachable set, not just the seeds. The
 *            non-literal-import check runs over it, because a file reached by an import is
 *            as bot-reachable as one that starts the walk.
 */
export function walkSeedImports(files, { root = ROOT, allow = ALLOWED_HOST_SIDE } = {}) {
  const relOf = (f) => relative(root, f).split(sep).join("/");
  const allowAbs = new Set(Object.keys(allow).map((relPath) => resolve(root, relPath)));
  const violations = [];
  const reachedAllowed = new Set();
  const visited = new Set();
  const queue = [...files].map((file) => ({ file, chain: [relOf(file)] }));
  while (queue.length > 0) {
    const { file, chain } = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    // An allow-listed file IS the host side: it is a stop, never a violation (whatever it
    // imports is the host's business), and it counts as reached so the list cannot rot.
    if (allowAbs.has(file)) { reachedAllowed.add(relOf(file)); continue; }
    let src;
    try { src = readFileSync(file, "utf8"); } catch { continue; }
    for (const spec of importSpecifiers(src)) {
      if (namesSeedModule(spec, file, { root })) {
        violations.push({ file: relOf(file), spec, line: lineOf(src, spec), chain: [...chain, spec] });
        continue;
      }
      const target = resolveImportTarget(spec, file, { root });
      if (!target) continue;
      if (allowAbs.has(target)) { reachedAllowed.add(relOf(target)); continue; }
      if (visited.has(target)) continue;
      queue.push({ file: target, chain: [...chain, relOf(target)] });
    }
  }
  return { violations, reachedAllowed, walked: [...visited] };
}

/** The 1-based line a specifier sits on, for the failure message (0 when it cannot be found). */
function lineOf(src, spec) {
  const at = src.split("\n").findIndex((line) => line.includes(spec));
  return at === -1 ? 0 : at + 1;
}

/** The shapes a static walk cannot follow: a computed / template / concatenated specifier. */
const NON_LITERAL_IMPORTS = [
  /\bimport\(\s*(?=[^"'\s])/,     // dynamic import(name), import(`./x/${y}.js`)
  /\brequire\(\s*(?=[^"'\s])/,    // require(prefix + name)
  /\bappImport\(\s*(?=[^"'\s])/,  // the app-root seam with a computed path
];

/**
 * True when `rel` is on a reviewed list: an exact key, or a key holding one `*` that matches
 * exactly one path segment (e.g. "bundles/∗/server/app-root.js").
 */
function allowListHas(allow, rel) {
  if (Object.prototype.hasOwnProperty.call(allow, rel)) return true;
  for (const key of Object.keys(allow)) {
    if (!key.includes("*")) continue;
    const re = new RegExp("^" + key.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+") + "$");
    if (re.test(rel)) return true;
  }
  return false;
}

/**
 * `text` with COMMENTS blanked to spaces (newlines kept, string bodies untouched), so a
 * position in the result is the same position — and the same line — in the original. Only the
 * DETECTOR needs this: prose like "// `import()` cannot load it" is not a call, while a real
 * `import("…")` must stay visible (a literal specifier is not the thing being refused).
 */
function blankedForScan(text) {
  const out = text.split("");
  let i = 0;
  let mode = null; // null | "line" | "block" | a quote character
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (mode === null) {
      if (c === "/" && next === "/") { mode = "line"; out[i] = " "; out[i + 1] = " "; i += 2; continue; }
      if (c === "/" && next === "*") { mode = "block"; out[i] = " "; out[i + 1] = " "; i += 2; continue; }
      if (c === '"' || c === "'" || c === "`") { mode = c; i += 1; continue; }
      i += 1;
      continue;
    }
    if (mode === "line") { if (c === "\n") mode = null; else out[i] = " "; i += 1; continue; }
    if (mode === "block") {
      if (c === "*" && next === "/") { out[i] = " "; out[i + 1] = " "; mode = null; i += 2; continue; }
      if (c !== "\n") out[i] = " ";
      i += 1;
      continue;
    }
    // Inside a string: only find its end (a backslash escapes the next character).
    if (c === "\\") { i += 2; continue; }
    if (c === mode) mode = null;
    i += 1;
  }
  return out.join("");
}

/**
 * Bot-reachable files that use a non-literal import specifier, minus ALLOWED_DYNAMIC_IMPORT.
 * Such a file could import the seed (or anything else) and no static check would see it, so
 * the guard fails on it unless the file's reason is on the reviewed list. Each entry is
 * `"<file>:<line>: <source line>"` so the failure names the call.
 */
export function nonLiteralImportViolations(files, { root = ROOT, allow = ALLOWED_DYNAMIC_IMPORT } = {}) {
  const out = [];
  for (const file of files) {
    const rel = relative(root, file).split(sep).join("/");
    if (allowListHas(allow, rel)) continue;
    let raw;
    try { raw = readFileSync(file, "utf8"); } catch { continue; }
    const src = blankedForScan(raw);
    let best = null;
    for (const re of NON_LITERAL_IMPORTS) {
      const m = new RegExp(re.source, "g").exec(src);
      if (m && (best === null || m.index < best.index)) best = m;
    }
    if (!best) continue;
    const line = src.slice(0, best.index).split("\n").length;
    const snippet = raw.split("\n")[line - 1].trim().slice(0, 120);
    out.push(`${rel}:${line}: ${snippet}`);
  }
  return out;
}

/**
 * The violations in a file list: `[{file, spec, chain}]` for every chain that reaches a guard
 * module. Pure apart from reading the files, so a fixture list can be checked.
 */
export function seedImportViolations(files, { root = ROOT, allow = ALLOWED_HOST_SIDE } = {}) {
  return walkSeedImports(files, { root, allow }).violations;
}

// ─── the guard itself ───────────────────────────────────────────────────────

test("no bot-reachable file — transitively — imports the seed, the seal helpers or the token-mac key", () => {
  const files = botReachableFiles();
  assert.ok(files.length > 100, "the derived set is the real tree, not a handful of files: " + files.length);
  const { violations } = walkSeedImports(files);
  assert.deepEqual(
    violations,
    [],
    "bot-reachable code must not reach the identity, the seal helpers or the token-mac key. Move the work host-side " +
    "(scripts/pi-bots/mcp_writer.mjs opens a value and pipes the OPENED config), lazy-import it " +
    "behind the host-only condition, or add the file to ALLOWED_HOST_SIDE with the host-side reason. " +
    "Chains: " + violations.map((v) => `${v.file}:${v.line} -> ${v.spec} (${v.chain.join(" -> ")})`).join(" | "),
  );
});

test("no bot-reachable file uses a non-literal import specifier (a reviewed list only)", () => {
  // The SEED trees AND everything the walk reaches from them: a computed specifier in a
  // file that is reached by an import is just as unreadable to this guard as one in a
  // starting tree, so the review covers the whole set (see the header on owner-rule.js).
  const { walked } = walkSeedImports(botReachableFiles());
  // Non-vacuous: the walk really follows the graph (the starting trees plus the gateway modules a
  // bundle's server/ imports — ~765 files at the time of writing). A collapsed walk would make
  // this review meaningless.
  assert.ok(walked.length > 500, "the walk covers the real graph, not just the starting trees: " + walked.length);
  const offenders = nonLiteralImportViolations(walked);
  assert.deepEqual(
    offenders,
    [],
    "a computed import(" + "…" + ") cannot be followed by this guard, so it could reach the seed unseen. " +
    "Use a literal specifier, or add the file to ALLOWED_DYNAMIC_IMPORT with the reason its target " +
    "can only be a known set. Offenders: " + offenders.join(", "),
  );
});

test("the keychain key and the provider-key box are guarded too, and only a reviewed door reaches them", () => {
  const keyModule = resolve(ROOT, "servers", "gateway", "keychain", "key.js");
  const box = resolve(ROOT, "servers", "gateway", "keychain", "provider-key-box.js");
  assert.ok(GUARDED_MODULES.includes(keyModule), "the keychain's own key belongs in the guarded set");
  assert.ok(GUARDED_MODULES.includes(box), "the provider-key box seals under that key");
  // Both specifier shapes a bot-reachable file could use.
  assert.equal(namesSeedModule("../gateway/keychain/key.js", resolve(ROOT, "servers/shared/x.js"), { root: ROOT }), true);
  assert.equal(namesSeedModule("servers/gateway/keychain/provider-key-box.js", resolve(ROOT, "scripts/pi-bots/x.mjs"), { root: ROOT }), true);
  const files = botReachableFiles().map((f) => relative(ROOT, f).split(sep).join("/"));
  assert.equal(files.includes("servers/gateway/keychain/key.js"), false, "the key module is host-only");
  assert.equal(files.includes("servers/gateway/keychain/provider-key-box.js"), false, "the box is host-only");
  // The seam a bot IS allowed to call carries no imports and no key material.
  const seam = readFileSync(resolve(ROOT, "servers/shared/provider-keyring.js"), "utf8");
  assert.equal(/^\s*import\s/m.test(seam), false, "servers/shared/provider-keyring.js imports nothing");
  // A bot-reachable chain may reach the keychain key only through the reviewed doors.
  const { violations } = walkSeedImports(botReachableFiles());
  assert.equal(violations.some((v) => v.spec.includes("keychain/key")), false,
    "no bot-reachable chain imports the keychain key module");
});

test("the walk from servers/research/server.js reaches neither the gateway proxy nor the token-mac key", () => {
  // The chain this pins: servers/research/server.js -> servers/shared/project-lifecycle.js ->
  // servers/gateway/proxy.js -> fix-it/index.js -> every remedy -> the owner rule -> token-store.
  // A bot MCP child runs servers/research/server.js, so none of that may be on its load path.
  // The ownership helpers it needs live in servers/shared/project-ownership.js.
  const entry = resolve(ROOT, "servers", "research", "server.js");
  const { walked, violations } = walkSeedImports([entry]);
  const rels = walked.map((f) => relative(ROOT, f).split(sep).join("/"));
  assert.ok(rels.includes("servers/research/server.js"), "the walk really started at the research server");
  assert.ok(rels.includes("servers/shared/project-ownership.js"),
    "the research server takes the owner rule from project-ownership.js");
  for (const forbidden of ["servers/gateway/proxy.js", "servers/shared/token-mac.js"]) {
    assert.equal(rels.includes(forbidden), false,
      "servers/research/server.js is bot-reachable, so the walk from it must not reach " + forbidden +
      " (do not re-route the owner rule through servers/shared/project-lifecycle.js, and do not " +
      "wrap the import in a computed specifier — that is a guard evasion, not a fix)");
  }
  assert.deepEqual(violations, [], "and no guarded module is reached another way either");
});

test("the token-mac key module is guarded like the seed, and no bot entry reaches it", () => {
  const tokenMac = resolve(ROOT, "servers", "shared", "token-mac.js");
  assert.ok(GUARDED_MODULES.includes(tokenMac),
    "servers/shared/token-mac.js belongs in the guarded set: it holds the HMAC key every stored verifier is minted under");
  // Both specifier shapes a bot-reachable file could use.
  assert.equal(namesSeedModule("../../../servers/shared/token-mac.js", resolve(ROOT, "bundles/x/server/y.js"), { root: ROOT }), true);
  assert.equal(namesSeedModule("servers/shared/token-mac.js", resolve(ROOT, "scripts/pi-bots/x.mjs"), { root: ROOT }), true);
  const files = botReachableFiles().map((f) => relative(ROOT, f).split(sep).join("/"));
  assert.equal(files.includes("servers/shared/token-mac.js"), false,
    "the key module is host-only and can never be a bot entry");
  const { violations } = walkSeedImports(botReachableFiles());
  assert.equal(violations.some((v) => v.spec.includes("token-mac")), false,
    "no bot-reachable chain imports the token-mac key module");
});

test("the derived set covers the places that matter (it cannot shrink silently)", () => {
  const files = botReachableFiles().map((f) => relative(ROOT, f).split(sep).join("/"));
  for (const rel of [
    "servers/storage/index.js",
    "servers/storage/s3-client.js",
    "servers/memory/index.js",
    "bundles/studio/server/index.js",
    "bundles/sunvox-studio/server/server.js",
    "bundles/data-dashboard/server/server.js",
    "bundles/ramble/server/server.js",
    "scripts/pi-bots/mcp_writer.mjs",
    "scripts/pi-bots/bot-world.mjs",
    "scripts/pi-bots/gateways/crow-messages.mjs",
  ]) {
    assert.ok(files.includes(rel), rel + " is bot-reachable and must be in the guarded set");
  }
  assert.ok(!files.some((f) => f.startsWith("servers/sharing/")), "the seed's own home is not scanned");
  assert.ok(!files.some((f) => f.startsWith("servers/core/")), "crow-core is the owner's combined spawn, never a bot entry");
});

test("the exclusion of the combined crow-core server still holds (the catalog never emits it)", () => {
  const home = mkdtempSync(join(tmpdir(), "crow-seed-catalog-"));
  try {
    const { servers } = crowServerCatalog(home);
    assert.equal(Object.prototype.hasOwnProperty.call(servers, "crow-core"), false,
      "bots get per-server blocks; if the catalog ever emits crow-core, add it back to the guarded set");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("every ALLOWED_HOST_SIDE entry exists, still reaches the seed, and is still on a real chain", () => {
  const { reachedAllowed, walked } = walkSeedImports(botReachableFiles());
  // The whole bot-reachable set — the starting trees AND everything the walk reaches — because
  // a reached file is as bot-reachable as a starting one (that is what ALLOWED_DYNAMIC_IMPORT
  // covers now; servers/gateway/dashboard/settings/registry.js is reached, not a starting file).
  const allFiles = new Set([...botReachableFiles(), ...walked]);
  const allRels = [...allFiles].map((f) => relative(ROOT, f).split(sep).join("/"));
  for (const [rel, reason] of Object.entries(ALLOWED_HOST_SIDE)) {
    const file = resolve(ROOT, rel);
    assert.ok(reason.length > 40, rel + ": the allow-list entry carries a reason");
    const src = readFileSync(file, "utf8");
    assert.ok(
      importSpecifiers(src).some((spec) => namesSeedModule(spec, file)),
      rel + " is on the allow-list but no longer imports the seed: delete the entry",
    );
    assert.ok(
      reachedAllowed.has(rel),
      rel + " is on the allow-list but nothing bot-reachable reaches it any more: delete the entry",
    );
  }
  for (const [rel, reason] of Object.entries(ALLOWED_DYNAMIC_IMPORT)) {
    assert.ok(reason.length > 20, rel + ": the non-literal-import entry carries a reason");
    assert.ok(
      allRels.some((f) => allowListHas({ [rel]: reason }, f)),
      rel + " is allow-listed for a non-literal import but no bot-reachable file matches it",
    );
  }
});

// ─── the guard refuses a planted import (fixture list + a temp tree) ─────────

test("a fixture list IS flagged: relative, dynamic, require and the appImport seam alike", () => {
  const root = mkdtempSync(join(tmpdir(), "crow-seed-guard-"));
  try {
    mkdirSync(join(root, "servers", "sharing"), { recursive: true });
    mkdirSync(join(root, "bundles", "planted", "server"), { recursive: true });
    mkdirSync(join(root, "scripts", "pi-bots"), { recursive: true });
    writeFileSync(join(root, "servers", "sharing", "identity.js"), "export const x = 1;\n");
    writeFileSync(join(root, "servers", "sharing", "secret-box.js"), "export const y = 1;\n");
    const planted = {
      "bundles/planted/server/index.js": 'import { loadIdentityIfPresent } from "../../../servers/sharing/identity.js";\n',
      "bundles/planted/server/dynamic.mjs": 'const m = await import("../../../servers/sharing/secret-box.js");\n',
      "scripts/pi-bots/require-it.mjs": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst box = require("../../servers/sharing/secret-box.js");\n',
      "scripts/pi-bots/seam.mjs": 'const { loadIdentityIfPresent } = await appImport("servers/sharing/identity.js");\n',
      "scripts/pi-bots/clean.mjs": 'import { readFileSync } from "node:fs";\n',
    };
    for (const [rel, src] of Object.entries(planted)) writeFileSync(join(root, rel), src);
    const files = Object.keys(planted).map((rel) => join(root, rel));
    const violations = seedImportViolations(files, { root });
    const flagged = violations.map((v) => v.file).sort();
    assert.deepEqual(flagged, [
      "bundles/planted/server/dynamic.mjs",
      "bundles/planted/server/index.js",
      "scripts/pi-bots/require-it.mjs",
      "scripts/pi-bots/seam.mjs",
    ]);
    assert.equal(violations.some((v) => v.file === "scripts/pi-bots/clean.mjs"), false, "a plain import is fine");

    // The allow-list is by path, and the same planted import under an allowed name is skipped.
    const allowed = seedImportViolations([join(root, "scripts/pi-bots/seam.mjs")], {
      root, allow: { "scripts/pi-bots/seam.mjs": "a fixture that stands in for the host-side hydration" },
    });
    assert.deepEqual(allowed, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a planted import in a COPY of the real tree is caught by the same derivation", () => {
  // Copy the shape, not the bytes: the derivation walks whatever `root` it is given, so a
  // planted file in a bot-reachable directory of a copy is found without touching this repo.
  const root = mkdtempSync(join(tmpdir(), "crow-seed-copy-"));
  try {
    mkdirSync(join(root, "servers", "sharing"), { recursive: true });
    mkdirSync(join(root, "servers", "storage"), { recursive: true });
    writeFileSync(join(root, "servers", "sharing", "identity.js"), "export const x = 1;\n");
    writeFileSync(join(root, "servers", "storage", "index.js"), "// the child entry\n");
    writeFileSync(join(root, "servers", "storage", "sneaky.js"),
      'import { loadOrCreateIdentity } from "../sharing/identity.js";\n');
    const files = botReachableFiles({ root });
    const rels = files.map((f) => relative(root, f).split(sep).join("/")).sort();
    assert.deepEqual(rels, ["servers/storage/index.js", "servers/storage/sneaky.js"], "the copy's own tree is derived");
    // The chain is reported whole: the entry that was imported, then the specifier that reaches
    // the seed.
    assert.deepEqual(
      seedImportViolations(files, { root }).map(({ file, spec, chain }) => ({ file, spec, chain })),
      [
        { file: "servers/storage/sneaky.js", spec: "../sharing/identity.js", chain: ["servers/storage/sneaky.js", "../sharing/identity.js"] },
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});