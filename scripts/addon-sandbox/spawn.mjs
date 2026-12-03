/**
 * The walled spawn of one stdio MCP add-on: the mode decision, the command line
 * the wall runs, and everything the spawn owns (the egress relay, the door
 * token, the bind fds) with one cleanup for all of it.
 *
 * Two exports:
 *  - `addonWallMode` decides BETWEEN "walled" and "unwalled" from the gateway's
 *    env and `<CROW_HOME>/addon-walls.json` only. Nothing the add-on can write
 *    is consulted: not its data folder, not crow.db, not the child env.
 *  - `wrapAddonSpawn` builds a walled spawn. It never decides the mode: it is
 *    called only when the mode is "walled", and it fails CLOSED. Every error
 *    while building the wall (the plan, a bind fd, the relay, the seccomp file,
 *    the probe) closes what was opened, removes the relay dir, clears the token
 *    and throws `AddonWallRefused`. A caller never falls back to an unwalled
 *    spawn after a walled attempt.
 *
 * The child fd layout of a walled spawn:
 *   0,1,2 stdio; 3 the seccomp program (`--seccomp 3`, "ignore" when the arch
 *   has no filter table); 4 the info pipe (`--info-fd 4`); 5.. the plan's fds.
 * The add-on itself inherits exactly 0, 1 and 2: bwrap consumes its own fds,
 * and the in-namespace entry (`pi_netns_entry.mjs`) hands the command only the
 * three the wall names.
 */
import { closeSync, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ADDON_DOORS, clearAddonDoorToken, doorPredicateFor, mintAddonDoorToken } from "../../servers/shared/addon-doors.js";
import {
  brokerDoorPredicateFor, clearBrokerDoorToken, isBrokerDoorAddon, mintBrokerDoorToken,
} from "../../servers/shared/addon-broker-doors.js";
import { addonModelOpGrant, wallModeOverride } from "../../servers/shared/addon-walls-file.js";
import {
  ADDON_MODEL_OPS, addonModelPredicateFor, clearAddonModelToken, mintAddonModelToken,
} from "../../servers/shared/addon-model-door.js";
import {
  ADDON_SYNC_DOOR_FLAG, addonSyncDoorAllows, clearAddonSyncToken, isAddonSyncDoorAddon, mintAddonSyncToken,
} from "../../servers/shared/addon-sync-door.js";
import { createEgressRelay } from "../pi-bots/pi_egress.mjs";
import { probePiSandbox, scrubSandboxEnv } from "../pi-bots/pi_sandbox.mjs";
import { buildSeccompProgram, seccompSupported } from "../pi-bots/pi_seccomp.mjs";
import { ADDON_WALLS_CODE_DEFAULT, hostWallsDefault, killSwitchOn } from "./host-switch.mjs";
import { isLoopbackHost } from "./profile.mjs";
import { wallChildEnv, wallResiduals } from "./wall-env.mjs";
import { buildAddonPlan } from "./plan.mjs";

/** The in-namespace entry the walled command runs first. */
const NETNS_ENTRY = fileURLToPath(new URL("../pi-bots/pi_netns_entry.mjs", import.meta.url));
/** An add-on id is one lowercase slug; it names folders and a relay dir. */
const ADDON_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
/** Where the door token appears inside the wall (bind DATA, never a host file). */
const DOOR_TOKEN_MOUNT = "/run/crow-addon/door-token";
/** bwrap reads the seccomp program here; bwrap's info pipe is the next fd. */
const SECCOMP_CHILD_FD = 3;
const INFO_CHILD_FD = 4;
/** The proxy variables the wall always decides for itself. */
const PROXY_VARS = [
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
  "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
];
/** The reason `probePiSandbox` gives when there is no bwrap binary at all. */
const BWRAP_MISSING_PREFIX = "bubblewrap (bwrap) is not installed";
/** The reason strings the mode decision hands a status surface. */
const KILL_SWITCH_REASON = "walls switched off by the operator (CROW_ADDON_WALLS=off)";
const DEFAULT_OFF_REASON = "walls are off on this computer";
const OWNER_REASON = "your choice";

/** The per-host default when the operator set none (host-switch.mjs owns it). */
export { ADDON_WALLS_CODE_DEFAULT };

/**
 * A wall that could not be built: the add-on stays OFF. `code` says WHICH rule
 * refused it (`installed-changed` today), so a caller can word its card for that
 * rule; a refusal with no code reads as the plain one.
 */
export class AddonWallRefused extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = "AddonWallRefused";
    this.code = typeof code === "string" && code ? code : null;
  }
}

/** `err` as an AddonWallRefused, keeping its message and any code it already carries. */
function asRefused(err) {
  if (err instanceof AddonWallRefused) return err;
  const text = err && typeof err.message === "string" && err.message ? err.message : "the wall could not be built";
  return new AddonWallRefused(
    /^add-on refused/.test(text) ? text : "add-on refused: " + text,
    err && typeof err.code === "string" ? err.code : null,
  );
}

/**
 * Whether one add-on runs walled on this computer.
 *
 * The precedence, from the GATEWAY's env and the wall file only:
 *  1. `CROW_ADDON_WALLS=off` — the operator's kill switch;
 *  2. `CROW_ADDON_WALLS_DEFAULT` is not "walled" — the per-host default; unset
 *     means the code default (`ADDON_WALLS_CODE_DEFAULT`, off in this release);
 *  3. the owner's `"unwalled"` choice for this id in `addon-walls.json`;
 *  4. walled.
 * A missing, unreadable or corrupt wall file reads as no choice at all, so it
 * can never unwall anything.
 *
 * @returns {{mode: "walled"|"unwalled", reason: string|null, source: "kill-switch"|"default"|"owner"|"walled"}}
 */
export function addonWallMode({ id, gatewayEnv = process.env, crowHome } = {}) {
  const env = gatewayEnv && typeof gatewayEnv === "object" ? gatewayEnv : {};
  if (killSwitchOn(env)) {
    return { mode: "unwalled", reason: KILL_SWITCH_REASON, source: "kill-switch" };
  }
  if (hostWallsDefault(env) !== "walled") {
    return { mode: "unwalled", reason: DEFAULT_OFF_REASON, source: "default" };
  }
  let override = null;
  try {
    override = wallModeOverride(crowHome, id);
  } catch {
    override = null; // an unreadable file is no choice: fail closed
  }
  if (override === "unwalled") {
    return { mode: "unwalled", reason: OWNER_REASON, source: "owner" };
  }
  return { mode: "walled", reason: null, source: "walled" };
}

/**
 * Write a seccomp program to an already-unlinked temp file and return its read
 * fd: nothing is left on disk for anyone to find, and the fd is the only way to
 * the bytes. The dir is removed either way.
 */
function openSeccompProgram(build, tmpdirFn) {
  const dir = mkdtempSync(join(tmpdirFn(), "crow-addon-seccomp-" + process.pid + "-"));
  const file = join(dir, "filter.bpf");
  let fd = null;
  try {
    writeFileSync(file, build(), { mode: 0o600 });
    fd = openSync(file, "r");
    unlinkSync(file);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
  return fd;
}

/**
 * Build a walled spawn for one add-on.
 *
 * `deps` is a test seam; production passes nothing and gets the real modules.
 * The caller decides the mode (see `addonWallMode`) and calls this only for
 * "walled".
 *
 * @param {object} o
 * @param {string} o.id
 * @param {string} o.command
 * @param {string[]} o.args
 * @param {object} [o.baseEnv]        the gateway's env: read ONLY through the wall's allowlist and the
 *                                    manifest's declared keys (wall-env.mjs), never spread
 * @param {object} [o.ownEnv]         the add-on's own env (entry env, connection values, derived keys)
 * @param {"addon"|"service"|"builtin"} [o.envKind] which env rule applies (wall-env.mjs): only a
 *                                    bundle add-on takes declared keys from the gateway env
 * @param {object} o.profile          `deriveProfile`'s output
 * @param {object} o.entry            the add-on's registry entry
 * @param {string} o.crowHome
 * @param {string} o.dataDir
 * @param {string} o.appRoot
 * @param {string} o.home
 * @param {string} o.nodeBin
 * @param {number} o.gatewayPort
 * @param {string} [o.installDir]
 * @param {string} [o.dataSubdir]
 * @param {{names: string[], addrs: string[]}} [o.selfTargets]
 * @param {Function} [o.listenerOwner]
 * @param {Function} [o.containerOwner]
 * @param {object} [o.deps] { probe, buildPlan, createRelay, seccompSupported, buildSeccompProgram, mintToken, clearToken,
 *                            modelGrant, mintModelToken, clearModelToken, mintSyncToken, clearSyncToken, log, tmpdir }
 * @param {"run"|"warmup"} [o.purpose] a prepare run ("warmup") never gets a model token
 * @returns {Promise<object>} a WallResult
 * @throws {AddonWallRefused}
 */
export async function wrapAddonSpawn(o = {}) {
  const deps = o.deps && typeof o.deps === "object" ? o.deps : {};
  const id = o.id;
  if (typeof id !== "string" || !ADDON_ID_RE.test(id)) {
    throw new AddonWallRefused("add-on refused: invalid add-on id");
  }

  // The child env is the wall's own build, whatever env the spawn site holds:
  // an allowlisted slice of the gateway env, the declared keys, the add-on's own.
  // The env rule: a caller that names none gets the NARROWEST one (no declared or
  // storage passthrough); a name that is not one of the three is a refusal.
  const envKind = o.envKind === undefined || o.envKind === null ? "service" : o.envKind;
  if (!["addon", "service", "builtin"].includes(envKind)) {
    throw new AddonWallRefused("add-on refused: unknown spawn kind");
  }
  const childEnv = wallChildEnv({ id, kind: envKind, baseEnv: o.baseEnv, ownEnv: o.ownEnv, noStorage: o.noStorage === true, stripActor: o.stripActor === true });

  let probe;
  try {
    probe = typeof deps.probe === "function" ? deps.probe() : probePiSandbox();
  } catch (err) {
    throw asRefused(err);
  }

  // No usable bwrap: no wall, and say so. `setpriv --no-new-privs` still keeps
  // sudo and setuid binaries out of reach; without that either, the child is
  // plain. This is the one branch that returns `walled: false`, and only for a
  // probe that says bwrap is not installed at all: a bwrap that is present but
  // cannot start a sandbox here (a refused user namespace, a blocked binary, a
  // probe that timed out) is a refusal, never a weaker tier.
  if (!probe || probe.ok !== true) {
    const reason = probe && typeof probe.reason === "string" ? probe.reason : null;
    const notInstalled = reason !== null && reason.startsWith(BWRAP_MISSING_PREFIX);
    if (!notInstalled) {
      throw new AddonWallRefused(
        "add-on refused: bwrap is installed but cannot start a sandbox here ("
        + (reason || "the probe gave no reason")
        + ")",
      );
    }
    if (probe.setpriv) {
      return {
        walled: false,
        tier: "nnp",
        cmd: probe.setpriv,
        args: ["--no-new-privs", o.command, ...(Array.isArray(o.args) ? o.args : [])],
        env: scrubSandboxEnv(childEnv),
        reason,
      };
    }
    return { walled: false, tier: "none", reason };
  }
  if (probe.pidns === false) {
    throw new AddonWallRefused("add-on refused: bwrap cannot make a PID namespace here");
  }

  const buildPlan = typeof deps.buildPlan === "function" ? deps.buildPlan : buildAddonPlan;
  const createRelay = typeof deps.createRelay === "function" ? deps.createRelay : createEgressRelay;
  const supportsSeccomp = typeof deps.seccompSupported === "function" ? deps.seccompSupported : seccompSupported;
  const buildProgram = typeof deps.buildSeccompProgram === "function" ? deps.buildSeccompProgram : buildSeccompProgram;
  const mintToken = typeof deps.mintToken === "function" ? deps.mintToken : mintAddonDoorToken;
  const clearToken = typeof deps.clearToken === "function" ? deps.clearToken : clearAddonDoorToken;
  const mintBrokerToken = typeof deps.mintBrokerToken === "function" ? deps.mintBrokerToken : mintBrokerDoorToken;
  const clearBrokerToken = typeof deps.clearBrokerToken === "function" ? deps.clearBrokerToken : clearBrokerDoorToken;
  const tmpdirFn = typeof deps.tmpdir === "function" ? deps.tmpdir : osTmpdir;
  const log = typeof deps.log === "function" ? deps.log : (line) => console.log(line);
  const modelGrant = typeof deps.modelGrant === "function" ? deps.modelGrant : addonModelOpGrant;
  const mintModelToken = typeof deps.mintModelToken === "function" ? deps.mintModelToken : mintAddonModelToken;
  const clearModelToken = typeof deps.clearModelToken === "function" ? deps.clearModelToken : clearAddonModelToken;
  const mintSyncToken = typeof deps.mintSyncToken === "function" ? deps.mintSyncToken : mintAddonSyncToken;
  const clearSyncToken = typeof deps.clearSyncToken === "function" ? deps.clearSyncToken : clearAddonSyncToken;

  const profile = o.profile && typeof o.profile === "object" ? o.profile : {};
  const net = profile.network && typeof profile.network === "object" ? profile.network : {};
  const hosts = Array.isArray(net.hosts) ? net.hosts.filter((h) => h && typeof h.host === "string") : [];
  const selfTargets = {
    names: Array.isArray(o.selfTargets?.names) ? [...o.selfTargets.names] : [],
    addrs: Array.isArray(o.selfTargets?.addrs) ? [...o.selfTargets.addrs] : [],
  };

  // The relay (and with it any path to the gateway port) exists only when the add-on reaches something.
  const needsNet = net.internet === true || hosts.length > 0;
  const stdioExtra = [];
  let relayDir = null;
  let relay = null;
  let token = null;
  // "owner" = the add-on's own door slot (addon-doors.js); "broker" = a broker child's own
  // credential (addon-broker-doors.js). Never both.
  let tokenKind = null;
  // The model-op token (addon-model-door.js): separate from, and beside, the door token above.
  let modelToken = null;
  let modelOps = [];
  // The sync-door token (addon-sync-door.js): this spawn's own, cleared with the rest.
  let syncToken = null;
  let cleaned = false;

  /** Close every host fd still in `stdioExtra` (the number is dropped first). */
  function discardFds() {
    for (const entry of stdioExtra) {
      if (!Number.isInteger(entry.fd)) continue;
      const fd = entry.fd;
      entry.fd = null;
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }

  /** Everything this spawn opened, in one idempotent place. */
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    discardFds();
    if (relay) {
      try {
        const done = relay.close?.();
        if (done && typeof done.then === "function") done.catch(() => {});
      } catch { /* the relay may already be down */ }
    }
    if (token && tokenKind === "broker") {
      try { clearBrokerToken(token); } catch { /* nothing held */ }
    } else if (token) {
      try { clearToken(id, token); } catch { /* nothing held */ }
    }
    if (modelToken) {
      try { clearModelToken(modelToken); } catch { /* nothing held */ }
    }
    if (syncToken) {
      try { clearSyncToken(syncToken); } catch { /* nothing held */ }
    }
    if (relayDir) {
      try { rmSync(relayDir, { recursive: true, force: true }); } catch { /* already gone */ }
    }
  }

  try {
    // 1. The relay socket dir, only when this add-on reaches anything.
    if (needsNet) {
      relayDir = mkdtempSync(join(tmpdirFn(), "crow-addon-net-" + process.pid + "-" + id + "-"));
    }

    // 2. The door token: only for an add-on whose own door set it is.
    const doors = Array.isArray(profile.doors) ? profile.doors : [];
    if (doors.includes(id) && Object.prototype.hasOwnProperty.call(ADDON_DOORS, id)) {
      token = mintToken(id);
      tokenKind = "owner";
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
        throw new AddonWallRefused("add-on refused: the door token could not be minted");
      }
    } else if (doors.length === 0 && profile.brokerDoor === id && isBrokerDoorAddon(id)
      && o.brokerDoor && typeof o.brokerDoor === "object") {
      // A broker child's own credential, carrying its fixed bot actor (never the owner's slot).
      try { token = mintBrokerToken(id, o.brokerDoor); } catch { token = null; }
      tokenKind = "broker";
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
        token = null;
        throw new AddonWallRefused("add-on refused: the door token could not be minted");
      }
    }

    // 2b. The owner's model-op grant (`modelOps` in addon-walls.json), read fail-closed:
    // an unreadable file or a broken entry is no grant. A grant mints this spawn's own
    // model token; the gateway reads the grant again on every call.
    // A prepare run (purpose "warmup") never gets one. The gateway port is reached the
    // way a door-only add-on reaches it: through the add-on's own network block (the
    // relay exists only when the profile reaches something). A granted add-on with no
    // network block gets no token, and the operator gets one line saying so.
    if (o.purpose !== "warmup") {
      for (const op of Object.keys(ADDON_MODEL_OPS)) {
        let granted = null;
        try { granted = modelGrant(o.crowHome, id, op); } catch { granted = null; }
        if (typeof granted === "string" && granted) modelOps.push(op);
      }
    }
    if (modelOps.length && !needsNet) {
      modelOps = [];
      try { log(`[addon-wall] ${id}: model access is granted, but the add-on has no network block, so the model door stays closed`); } catch { /* logging never changes the wall */ }
    }
    if (modelOps.length) {
      try { modelToken = mintModelToken(id); } catch { modelToken = null; }
      if (typeof modelToken !== "string" || !/^[0-9a-f]{64}$/.test(modelToken)) {
        modelToken = null;
        throw new AddonWallRefused("add-on refused: the door token could not be minted");
      }
    }

    // 2c. THE SYNC DOOR (servers/shared/addon-sync-door.js): only the OWNER walled spawn of an add-on
    // on the reviewed list, never a prepare run and never a child copy (a broker child's `bots/<tag>`
    // folder, a project service's `services/<uuid>` one) - a bot's add-on writes stay local. A listed
    // add-on with no network block has no relay to reach the gateway through, so it gets no token and
    // the operator gets one line. The token is never in the child's env: the relay injects it, and the
    // child sees only the plain flag.
    const childCopy = typeof o.dataSubdir === "string" && o.dataSubdir !== "";
    const syncDoorWanted = o.purpose !== "warmup" && !childCopy && isAddonSyncDoorAddon(id);
    if (syncDoorWanted && !needsNet) {
      try { log(`[addon-wall] ${id}: sync is open to this add-on, but it has no network block, so the sync door stays closed`); } catch { /* logging never changes the wall */ }
    }
    if (syncDoorWanted && needsNet) {
      try { syncToken = mintSyncToken(id); } catch { syncToken = null; }
      if (typeof syncToken !== "string" || !/^[0-9a-f]{64}$/.test(syncToken)) {
        syncToken = null;
        throw new AddonWallRefused("add-on refused: the door token could not be minted");
      }
    }

    // 3. The file side of the wall.
    const plan = buildPlan({
      id,
      profile,
      entry: o.entry,
      home: o.home,
      crowHome: o.crowHome,
      appRoot: o.appRoot,
      nodeBin: o.nodeBin,
      dataDir: o.dataDir,
      gatewayPort: o.gatewayPort,
      selfTargets: [...selfTargets.names, ...selfTargets.addrs],
      relayDir,
      doorTokenFd: token ? -1 : undefined,
      modelDoor: modelToken !== null,
      syncDoor: syncToken !== null,
      fdBase: 5,
      installDir: o.installDir,
      dataSubdir: o.dataSubdir,
    });
    if (!plan || typeof plan !== "object") throw new Error("the plan is not an object");
    const planNet = plan.net && typeof plan.net === "object" ? plan.net : null;

    // 4. The plan's own fds, registered now so that a later failure closes them.
    // The door token is bind DATA: it travels as a pipe the gateway writes once,
    // never as a host file. A layout this spawn cannot honour (an fd where bwrap's
    // own fds go, a slot that is not a whole number, a token with nothing minted)
    // is a refusal with every plan fd closed: a silently skipped entry would leak
    // its host fd into the gateway for the life of the process.
    const planFds = Array.isArray(plan.fds) ? plan.fds : [];
    const refusePlanFds = () => {
      const closed = new Set();
      for (const entry of stdioExtra) {
        if (!Number.isInteger(entry.fd)) continue;
        const fd = entry.fd;
        entry.fd = null;
        closed.add(fd);
        try { closeSync(fd); } catch { /* already closed */ }
      }
      for (const spec of planFds) {
        if (!spec || !Number.isInteger(spec.fd) || spec.fd < 0 || closed.has(spec.fd)) continue;
        closed.add(spec.fd);
        try { closeSync(spec.fd); } catch { /* already closed */ }
      }
      throw new AddonWallRefused("add-on refused: the plan's fd layout cannot be passed to the wall");
    };
    for (const spec of planFds) {
      if (!spec || typeof spec !== "object") continue;
      if (!Number.isInteger(spec.childFd)) refusePlanFds();
      if (spec.childFd === SECCOMP_CHILD_FD || spec.childFd === INFO_CHILD_FD) refusePlanFds();
      if (spec.role === "door-token") {
        if (!token) refusePlanFds();
        stdioExtra.push({ childFd: spec.childFd, pipe: "write", role: "door-token", data: token });
        continue;
      }
      if (!Number.isInteger(spec.fd) || spec.fd < 0) refusePlanFds();
      stdioExtra.push({ childFd: spec.childFd, fd: spec.fd, role: spec.role });
    }

    // 5. The relay, hosted in this process, for the lifetime of the spawn.
    if (planNet && planNet.sock) {
      const loopback = [];
      const plainHttpHosts = [];
      const listed = [];
      for (const h of hosts) {
        const port = Number(h.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
        if (isLoopbackHost(h.host)) {
          // A media add-on's TTS port is the one entry the gateway makes itself:
          // it keeps that provenance (and the compose project it belongs to) so
          // the relay can re-check the named exception rather than trust a name.
          if (h.source === "gateway-tts" && typeof h.ownerProject === "string" && h.ownerProject) {
            loopback.push({ port, source: "gateway-tts", ownerProject: h.ownerProject });
          } else {
            loopback.push({ port, source: h.source === "owner" ? "owner" : "default" });
          }
        } else if (h.scheme === "http") plainHttpHosts.push({ host: h.host, port });
        else listed.push({ host: h.host, port });
      }
      relay = createRelay({
        dir: relayDir,
        botId: "addon:" + id,
        gatewayPort: o.gatewayPort,
        egressPorts: [443],
        addon: {
          id,
          isDoor: token && tokenKind === "broker" ? brokerDoorPredicateFor(id) : token ? doorPredicateFor(id) : () => false,
          // ORed with isDoor in the relay; the token is injected on a matching request only.
          modelDoor: modelToken ? { allows: addonModelPredicateFor(modelOps), token: modelToken } : null,
          // The add-on sync door: its own exact predicate and this spawn's token, same rule.
          syncDoor: syncToken ? { allows: addonSyncDoorAllows, token: syncToken } : null,
          internet: net.internet === true,
          loopback,
          hosts: listed,
          plainHttpHosts,
          selfTargets,
          listenerOwner: o.listenerOwner,
          containerOwner: o.containerOwner,
        },
      });
      if (!relay || typeof relay !== "object" || typeof relay.close !== "function") {
        throw new Error("the egress relay did not start");
      }
    }

    // 6. The seccomp program, on an already-unlinked fd (bwrap reads it there).
    const withSeccomp = supportsSeccomp() === true;
    let seccompFd = null;
    if (withSeccomp) {
      seccompFd = openSeccompProgram(buildProgram, tmpdirFn);
      if (!Number.isInteger(seccompFd)) throw new Error("the seccomp filter could not be handed to the sandbox");
      stdioExtra.push({ childFd: SECCOMP_CHILD_FD, fd: seccompFd, role: "seccomp" });
    }
    const tier = withSeccomp ? "walled" : "walled-noseccomp";

    // 7. The info pipe (`--info-fd`): bwrap writes the child's pid and exit
    // status there, and the plan's fds sit above it.
    stdioExtra.push({ childFd: INFO_CHILD_FD, pipe: "read", role: "info" });

    // 8. The command line: the plan, then bwrap's own fds, then the entry that
    // hands the add-on exactly fds 0, 1 and 2.
    const ports = planNet && Array.isArray(planNet.ports) ? planNet.ports : [];
    const inner = [
      o.nodeBin,
      NETNS_ENTRY,
      ...(planNet && planNet.sock
        ? ["--sock", planNet.sock, "--ports", ports.join(","), "--proxy-port", String(planNet.proxyPort)]
        : []),
      "--fds", "0,1,2",
      "--",
      o.command,
      ...(Array.isArray(o.args) ? o.args : []),
    ];
    const args = [
      ...(Array.isArray(plan.args) ? plan.args : []),
      ...(withSeccomp ? ["--seccomp", String(SECCOMP_CHILD_FD)] : []),
      "--info-fd", String(INFO_CHILD_FD),
      "--",
      ...inner,
    ];

    // 9. The env: the plan's own, never the gateway's proxy or token settings.
    const env = { ...childEnv };
    for (const name of Array.isArray(plan.unsetEnv) ? plan.unsetEnv : []) delete env[name];
    for (const name of PROXY_VARS) delete env[name];
    for (const name of Object.keys(env)) if (name.startsWith("CROW_ADDON_DOOR")) delete env[name];
    delete env[ADDON_SYNC_DOOR_FLAG];
    const scrubbed = scrubSandboxEnv(env);
    Object.assign(scrubbed, plan.env && typeof plan.env === "object" ? plan.env : {});
    if (token) scrubbed.CROW_ADDON_DOOR_TOKEN_FILE = DOOR_TOKEN_MOUNT;
    // Only a spawn that really got the predicate learns the door exists; the token itself never
    // travels in this env (the relay injects it).
    if (syncToken) scrubbed[ADDON_SYNC_DOOR_FLAG] = "1";

    return {
      walled: true,
      tier,
      cmd: probe.bwrap,
      args,
      env: scrubbed,
      stdioExtra,
      relay,
      profile,
      refused: Array.isArray(plan.refused) ? plan.refused : [],
      // What this add-on still reaches beyond its wall (LEDGER N1b-13 storage).
      residuals: wallResiduals({ id, kind: envKind, noStorage: o.noStorage === true }),
      discardFds,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw asRefused(err);
  }
}