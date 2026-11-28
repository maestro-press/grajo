/**
 * The add-on broker (design D3b): keeps ONE walled add-on MCP child per (bot, thread, add-on) for
 * contained bots, under box and per-bot caps, an idle reaper and a per-key spawn budget.
 * Host-side only. The door calls acquire (and the release it returns), reapBot, reapAll; the
 * gateway's shutdown calls closeAll.
 *
 * The spawn budget counts CRASHES only: a spawn that failed, or a child whose transport closed
 * without the broker closing it. An eviction, an idle reap, a project move, reapBot, reapAll and
 * closeAll never count. A child with a call in flight (acquired, not yet released) is never reaped
 * or evicted; its idle timer starts when its last call ends.
 *
 * A separate admission-rate limit counts EVERY spawn admitted for a bot (reuse of a live child does
 * not count): at most `spawnsPerBotWindow` per `spawnsPerBotWindowMs`, else ADDON_BROKER_BUSY.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ADDON_ID_RE } from "../../shared/addon-broker-flag.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { readWorkspacePin as realReadWorkspacePin } from "../../shared/project-workspace-pins.js";
import { spawnWalledAddonChild } from "../proxy.js";
import { brokerSpawnOptions } from "./policy.js";
import { isBrokerDoorAddon } from "../../shared/addon-broker-doors.js";

export const ADDON_BROKER_LIMITS = Object.freeze({
  perBox: 8, perBot: 2, idleMs: 600000, spawnsPerKeyWindow: 3, spawnWindowMs: 600000,
  spawnsPerBotWindow: 20, spawnsPerBotWindowMs: 600000,
});

const BOT_ID_RE = /^[A-Za-z0-9._@:-]+$/;

const refuse = (code, msg, cause) => {
  const e = new Error(msg);
  e.code = code;
  if (cause !== undefined) e.cause = cause;
  return e;
};

export function defaultReadEntry(crowHome) {
  return (id) => {
    try {
      const all = JSON.parse(readFileSync(join(crowHome || resolveCrowHome(), "mcp-addons.json"), "utf8"));
      return all && typeof all === "object" && Object.hasOwn(all, id) ? all[id] : null;
    } catch {
      return null;
    }
  };
}

export function createAddonBroker({
  spawnChild = spawnWalledAddonChild,
  readEntry,
  crowHome,
  readWorkspacePin = realReadWorkspacePin,
  limits = ADDON_BROKER_LIMITS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const readEntryFn = readEntry || defaultReadEntry(crowHome);
  /** key -> {key, budgetKey, botId, promise, child, lastUsed, timer, closed, closedBy, inflight} */
  const entries = new Map();
  /** budget key -> crash timestamps inside the window */
  const spawnLog = new Map();
  /** bot id -> admission timestamps (every admitted spawn) inside the window */
  const admitLog = new Map();
  let closing = false;

  function disarm(e) {
    if (e.timer !== null && e.timer !== undefined) { try { clearTimer(e.timer); } catch { /* gone */ } }
    e.timer = null;
  }

  /** Remove from the map NOW (so counts are right for the next caller), close the child after. */
  function detach(e, why) {
    if (entries.get(e.key) === e) entries.delete(e.key);
    e.closed = true;
    e.closedBy = e.closedBy || why;
    disarm(e);
  }

  async function closeChild(e) {
    if (e.child && !e.childClosed) { e.childClosed = true; try { await e.child.client?.close?.(); } catch { /* already gone */ } }
  }

  async function closeEntry(e, why) { detach(e, why); await closeChild(e); }

  function arm(e) {
    disarm(e);
    e.timer = setTimer(() => { e.timer = null; void closeEntry(e, "idle"); }, limits.idleMs);
    if (e.timer && typeof e.timer.unref === "function") e.timer.unref();
  }

  /** One crash against (bot, thread, add-on): a failed spawn, or a child that went away on its own. */
  function noteCrash(budgetKey) {
    const log = spawnLog.get(budgetKey) || [];
    log.push(now());
    spawnLog.set(budgetKey, log);
  }

  /** Close every entry of `budgetKey` bound under another key (another project): it may hold that project's folder. */
  function closeOtherProjects(budgetKey, key) {
    for (const x of [...entries.values()]) {
      if (x.budgetKey === budgetKey && x.key !== key) { detach(x, "project-moved"); void closeChild(x); }
    }
  }

  /** Hand a live child to one call: busy until the returned release() (idempotent) runs. */
  function lend(e, child) {
    e.inflight = (e.inflight || 0) + 1;
    e.lastUsed = now();
    disarm(e);
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      e.inflight = Math.max(0, (e.inflight || 0) - 1);
      e.lastUsed = now();
      if (e.inflight === 0 && !e.closed && entries.get(e.key) === e) arm(e);
    };
    return { client: child.client, tools: child.tools, release };
  }

  function pruneSpawnLog() {
    const t = now();
    for (const [k, log] of spawnLog) {
      const kept = log.filter((x) => t - x < limits.spawnWindowMs);
      if (kept.length === 0) spawnLog.delete(k); else spawnLog.set(k, kept);
    }
  }

  async function doSpawn(e, entry, { botName, threadId, addonId, projectId }) {
    const { botId } = e;
    let pin = null;
    try { pin = readWorkspacePin(projectId, { crowHome }); } catch { pin = null; }
    const opts = {
      extraEnv: {
        CROW_ACTOR_KIND: "bot",
        CROW_ACTOR_BOT_ID: botId,
        CROW_ACTOR_BOT_NAME: String(botName ?? botId),
        CROW_ACTOR_THREAD: String(threadId),
        CROW_BOT_SESSION: botId,
      },
      addonHost: "bot",
      noDb: brokerSpawnOptions(addonId).noDb,
      botDataTag: createHash("sha256").update(botId).digest("hex").slice(0, 16),
    };
    if (pin) opts.writeDirs = [pin];
    // A reviewed broker door (servers/shared/addon-broker-doors.js, studio only): the child's own
    // credential, minted by the wall for THIS key's fixed actor, never the owner's door slot.
    if (isBrokerDoorAddon(addonId)) {
      opts.brokerDoor = { botId, botName: String(botName ?? botId), threadId: String(threadId), projectId: projectId == null ? null : projectId };
    }
    let child;
    try {
      child = await spawnChild(addonId, entry, opts);
    } catch (err) {
      if (err?.code === "ADDON_NOT_WALLED") throw refuse("ADDON_BROKER_UNAVAILABLE", "that add-on is not available to a bot", err);
      throw refuse("ADDON_BROKER_STOPPED", "the add-on could not be started", err);
    }
    e.child = child;
    // Reaped, evicted or closeAll'd while it was starting: never track it, close it.
    if (e.closed || closing) {
      detach(e, "closing");
      await closeChild(e);
      throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker closed this child");
    }
    const tp = child.transport;
    if (tp) {
      const prev = tp.onclose;
      tp.onclose = (...a) => {
        try { prev?.apply(tp, a); } catch { /* the previous handler must not block removal */ }
        // A close the broker did not ask for is a crash; one it asked for (evict, idle, reap) is not.
        if (!e.closed) { noteCrash(e.budgetKey); detach(e, "crash"); }
      };
      if (tp.closed === true || tp._closed === true) { noteCrash(e.budgetKey); detach(e, "crash"); }
    }
    return child;
  }

  async function acquire({ botId, botName, threadId, addonId, projectId } = {}) {
    if (closing) throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker is closed");
    if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw refuse("ADDON_BROKER_UNAVAILABLE", "that bot cannot use add-ons");
    if (typeof addonId !== "string" || !ADDON_ID_RE.test(addonId)) throw refuse("ADDON_BROKER_UNAVAILABLE", "that add-on is not available");
    if (typeof threadId !== "string" || threadId.length === 0 || threadId.length > 256) throw refuse("ADDON_BROKER_UNAVAILABLE", "that thread id is not usable");
    const pid = projectId == null ? null : projectId;
    const key = JSON.stringify([botId, threadId, addonId, pid]);
    // The spawn budget is per (bot, thread, add-on): a project move must not reset it.
    const budgetKey = JSON.stringify([botId, threadId, addonId]);
    // A child bound under another project is closed (like an eviction) before this one is admitted:
    // it may have the old project's folder bound read-write. Run again at admission (below).
    closeOtherProjects(budgetKey, key);

    for (let attempt = 0; attempt < 2; attempt++) {
      if (closing) throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker is closed");
      pruneSpawnLog();
      const live = entries.get(key);
      if (live) {
        const child = await live.promise;
        if (!live.closed && entries.get(key) === live) return lend(live, child);
        if (live.closedBy === "evict" || live.closedBy === "idle") continue; // retry once
        throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker closed this child");
      }

      // Validate first: nothing is evicted or counted for an add-on that cannot start.
      let entry;
      try { entry = await readEntryFn(addonId); } catch (err) {
        throw refuse("ADDON_BROKER_UNAVAILABLE", "that add-on is not available", err);
      }
      if (!entry || typeof entry !== "object") throw refuse("ADDON_BROKER_UNAVAILABLE", "that add-on is not available");
      const tr = String(entry.transport || "stdio").toLowerCase();
      if (tr === "http" || tr === "satellite") throw refuse("ADDON_BROKER_UNAVAILABLE", "that add-on is not available to a bot");
      if (closing) throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker is closed");
      if (entries.has(key)) continue; // someone registered it while we read; join them

      // ---- one synchronous admission step: budget check, eviction, project close, registration ----
      const t = now();
      const log = spawnLog.get(budgetKey) || [];
      if (log.filter((x) => t - x < limits.spawnWindowMs).length >= limits.spawnsPerKeyWindow) {
        throw refuse("ADDON_BROKER_STOPPED", "that add-on keeps stopping; try again later");
      }
      // Per-bot admission rate: every admitted spawn counts (reuse of a live child does not).
      const admits = (admitLog.get(botId) || []).filter((x) => t - x < limits.spawnsPerBotWindowMs);
      if (admits.length >= limits.spawnsPerBotWindow) {
        admitLog.set(botId, admits);
        throw refuse("ADDON_BROKER_BUSY", "the add-on broker is full");
      }
      // A same-key child under another project registered while we read the entry: close it now,
      // in this synchronous step, so there is never a second child for one (bot, thread, add-on).
      closeOtherProjects(budgetKey, key);
      let mine = 0;
      for (const x of entries.values()) if (x.botId === botId) mine++;
      if (mine >= limits.perBot || entries.size >= limits.perBox) {
        // Only an own, started, idle child may be evicted: a call in flight is never cut off.
        let lru = null;
        for (const x of entries.values()) {
          if (x.botId === botId && x.child && !(x.inflight > 0) && (!lru || x.lastUsed < lru.lastUsed)) lru = x;
        }
        if (!lru) throw refuse("ADDON_BROKER_BUSY", "the add-on broker is full");
        detach(lru, "evict");
        void closeChild(lru);
      }
      admits.push(t);
      admitLog.set(botId, admits);
      const e = { key, budgetKey, botId, promise: null, child: null, lastUsed: t, timer: null, closed: false, closedBy: null, inflight: 0 };
      entries.set(key, e);
      e.promise = doSpawn(e, entry, { botName, threadId, addonId, projectId });
      let child;
      try {
        child = await e.promise;
      } catch (err) {
        // A spawn that FAILED is a crash; one the broker closed while it started, or a wall that
        // is not there for a bot (unavailable), is not.
        if (!e.closed && err?.code === "ADDON_BROKER_STOPPED") noteCrash(budgetKey);
        detach(e, "failed");
        throw err;
      }
      if (e.closed) throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker closed this child");
      return lend(e, child);
    }
    throw refuse("ADDON_BROKER_UNAVAILABLE", "the add-on broker closed this child");
  }

  async function reapBot(botId) {
    const mine = [...entries.values()].filter((e) => e.botId === botId);
    for (const e of mine) detach(e, "reap");
    for (const e of mine) {
      try { await e.promise; } catch { /* a failed spawn is already gone */ }
      await closeChild(e);
    }
    return mine.length;
  }

  async function closeEvery(why) {
    const all = [...entries.values()];
    for (const e of all) detach(e, why);
    for (const e of all) {
      try { await e.promise; } catch { /* already gone */ }
      await closeChild(e);
    }
    return all.length;
  }

  /** Every child, closed; the broker keeps serving (a def change with no bot id). */
  async function reapAll() { return closeEvery("reap"); }

  /** Gateway shutdown only: every child closed, and every later acquire refused. */
  async function closeAll() {
    closing = true;
    await closeEvery("closing");
  }

  function size() {
    const byBot = {};
    for (const e of entries.values()) byBot[e.botId] = (byBot[e.botId] || 0) + 1;
    return { box: entries.size, byBot };
  }

  return { acquire, reapBot, reapAll, closeAll, size };
}
