import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createAddonBroker, ADDON_BROKER_LIMITS } from "../servers/gateway/addon-broker/broker.js";

function harness(over = {}) {
  let t = 1000;
  const timers = new Map();
  let nextId = 1;
  const spawns = [];
  const children = [];
  const spawnChild = async (id, cfg, opts) => {
    spawns.push({ id, cfg, opts });
    const c = { client: { close: async () => { c.closed = (c.closed || 0) + 1; } }, transport: { onclose: null }, tools: [] };
    children.push(c);
    return c;
  };
  const advance = (ms) => {
    t += ms;
    for (const [h, x] of [...timers]) if (x.at <= t) { timers.delete(h); x.fn(); }
  };
  const raw = createAddonBroker({
    spawnChild, readEntry: () => ({ command: "x" }), crowHome: "/nonexistent-crow-home",
    readWorkspacePin: () => null,
    now: () => t,
    setTimer: (fn, ms) => { const h = nextId++; timers.set(h, { fn, at: t + ms }); return h; },
    clearTimer: (h) => timers.delete(h),
    ...over,
  });
  // `broker.acquire` is one COMPLETED call (acquire, then release); `raw` keeps a call in flight.
  const broker = { ...raw, acquire: async (r) => { const x = await raw.acquire(r); x.release?.(); return x; } };
  return { broker, raw, spawns, children, advance };
}
const req = (botId, threadId = "t", addonId = "a1") => ({ botId, botName: botId, threadId, addonId, projectId: 1 });

test("reuses within a thread", async () => {
  const h = harness();
  await h.broker.acquire(req("b1"));
  await h.broker.acquire(req("b1"));
  assert.equal(h.spawns.length, 1);
  await h.broker.acquire(req("b1", "t2"));
  assert.equal(h.spawns.length, 2);
});

test("per-bot cap evicts own LRU", async () => {
  const h = harness();
  await h.broker.acquire(req("A", "1"));
  h.advance(10);
  await h.broker.acquire(req("A", "2"));
  h.advance(10);
  await h.broker.acquire(req("A", "3"));
  assert.equal(h.broker.size().byBot.A, 2);
  assert.equal(h.children[0].closed, 1);
});

test("per-box cap refuses other bots", async () => {
  const h = harness();
  for (const b of ["A", "B", "C", "D"]) { await h.broker.acquire(req(b, "1")); await h.broker.acquire(req(b, "2")); }
  assert.equal(h.broker.size().box, 8);
  await assert.rejects(h.broker.acquire(req("E")), { code: "ADDON_BROKER_BUSY" });
});

test("idle reap", async () => {
  const h = harness();
  await h.broker.acquire(req("b1"));
  h.advance(ADDON_BROKER_LIMITS.idleMs);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.children[0].closed, 1);
  assert.equal(h.broker.size().box, 0);
});

test("crash budget", async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) {
    await h.broker.acquire(req("b1"));
    h.children[i].transport.onclose();
    assert.equal(h.broker.size().box, 0);
  }
  await assert.rejects(h.broker.acquire(req("b1")), { code: "ADDON_BROKER_STOPPED" });
  h.advance(ADDON_BROKER_LIMITS.spawnWindowMs + 1);
  await h.broker.acquire(req("b1"));
  assert.equal(h.spawns.length, 4);
});

test("concurrent acquire", async () => {
  const h = harness();
  await Promise.all([1, 2, 3, 4, 5].map(() => h.broker.acquire(req("b1"))));
  assert.equal(h.spawns.length, 1);
});

test("reapBot closes only that bot", async () => {
  const h = harness();
  await h.broker.acquire(req("A", "1"));
  await h.broker.acquire(req("A", "2"));
  await h.broker.acquire(req("B", "1"));
  assert.equal(await h.broker.reapBot("A"), 2);
  assert.deepEqual(h.broker.size().byBot, { B: 1 });
  assert.equal(h.children[2].closed, undefined);
});

test("workspace: no pin means no writeDirs; a pin means exactly [pin]", async () => {
  const h = harness();
  await h.broker.acquire(req("b1"));
  assert.ok(!h.spawns[0].opts.writeDirs || h.spawns[0].opts.writeDirs.length === 0);
  const h2 = harness({ readWorkspacePin: () => "/srv/ws/proj" });
  await h2.broker.acquire(req("b1"));
  assert.deepEqual(h2.spawns[0].opts.writeDirs, ["/srv/ws/proj"]);
});

test("actor env, data tag, host, noDb", async () => {
  const h = harness();
  await h.broker.acquire({ botId: "b1", botName: "Bee", threadId: "th", addonId: "a1" });
  const o = h.spawns[0].opts;
  assert.deepEqual(o.extraEnv, {
    CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "b1", CROW_ACTOR_BOT_NAME: "Bee",
    CROW_ACTOR_THREAD: "th", CROW_BOT_SESSION: "b1",
  });
  assert.equal(o.botDataTag, createHash("sha256").update("b1").digest("hex").slice(0, 16));
  assert.equal(o.addonHost, "bot");
  assert.equal(o.noDb, true);
  assert.equal(o.ownerMode, undefined);
});

test("entry kinds and ids", async () => {
  const h = harness({ readEntry: () => ({ transport: "satellite" }) });
  await assert.rejects(h.broker.acquire(req("b1")), { code: "ADDON_BROKER_UNAVAILABLE" });
  const h2 = harness({ readEntry: () => null });
  await assert.rejects(h2.broker.acquire(req("b1")), { code: "ADDON_BROKER_UNAVAILABLE" });
  let called = 0;
  const h3 = harness({ readEntry: () => { called++; return {}; } });
  await assert.rejects(h3.broker.acquire(req("b1", "t", "Bad Id")), { code: "ADDON_BROKER_UNAVAILABLE" });
  assert.equal(called, 0);
  await assert.rejects(h3.broker.acquire(req("b/../1")), { code: "ADDON_BROKER_UNAVAILABLE" });
});

test("spawn errors map", async () => {
  const mk = (code) => harness({ spawnChild: async () => { throw Object.assign(new Error("secret stderr"), { code }); } });
  await assert.rejects(mk("ADDON_NOT_WALLED").broker.acquire(req("b1")), { code: "ADDON_BROKER_UNAVAILABLE" });
  for (const c of ["ADDON_BAD_WRITE_DIR", "ADDON_BAD_DATA_TAG", "ADDON_BAD_EXTRA_ENV", "X"]) {
    await assert.rejects(mk(c).broker.acquire(req("b1")), (e) => e.code === "ADDON_BROKER_STOPPED" && e.cause.code === c && !/secret/.test(e.message));
  }
});

const slow = (h, live) => async (id, cfg, opts) => {
  await new Promise((r) => setImmediate(r));
  live.n++;
  live.max = Math.max(live.max, live.n);
  const c = { client: { close: async () => { live.n--; } }, transport: { onclose: null }, tools: [] };
  return c;
};

test("3 concurrent distinct-thread acquires for one bot never exceed perBot", async () => {
  const h = harness();
  const res = await Promise.allSettled(["1", "2", "3"].map((t) => h.broker.acquire(req("A", t))));
  assert.ok(h.broker.size().byBot.A <= 2);
  assert.equal(res.filter((r) => r.status === "rejected" && r.reason.code === "ADDON_BROKER_BUSY").length, 1);
});

test("concurrent acquires at the per-bot cap each evict a distinct LRU and stay at 2", async () => {
  const h = harness();
  await h.broker.acquire(req("A", "1"));
  h.advance(5);
  await h.broker.acquire(req("A", "2"));
  const res = await Promise.allSettled([h.broker.acquire(req("A", "3")), h.broker.acquire(req("A", "4"))]);
  assert.equal(h.broker.size().byBot.A, 2);
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 2);
  assert.equal(h.children.filter((c) => c.closed === 1).length, 2);
});

test("9 concurrent across 5 bots never exceed the box cap", async () => {
  const h = harness();
  let worst = 0;
  const inner = h.broker;
  const h2 = harness({ spawnChild: async (id, c, o) => { await new Promise((r) => setImmediate(r)); worst = Math.max(worst, inner2.size().box); return { client: { close: async () => {} }, transport: {}, tools: [] }; } });
  const inner2 = h2.broker;
  const jobs = [];
  for (const [b, n] of [["A", 2], ["B", 2], ["C", 2], ["D", 2], ["E", 1]]) for (let i = 0; i < n; i++) jobs.push(h2.broker.acquire(req(b, String(i))));
  await Promise.allSettled(jobs);
  assert.ok(worst <= 8 && inner2.size().box <= 8);
  void inner; void h;
});

test("unavailable acquire at the cap does not evict or burn budget", async () => {
  let entry = { command: "x" };
  const h = harness({ readEntry: (id) => (id === "gone" ? null : entry) });
  await h.broker.acquire(req("A", "1"));
  await h.broker.acquire(req("A", "2"));
  for (let i = 0; i < 5; i++) await assert.rejects(h.broker.acquire(req("A", "3", "gone")), { code: "ADDON_BROKER_UNAVAILABLE" });
  assert.equal(h.children[0].closed, undefined);
  assert.equal(h.broker.size().byBot.A, 2);
  entry = { command: "x" };
  await h.broker.acquire(req("A", "3", "gone2"));
  assert.equal(h.children[0].closed, 1);
});

test("spent budget does not evict", async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) { await h.broker.acquire(req("A", "k")); h.children[i].transport.onclose(); }
  await h.broker.acquire(req("B", "1")).catch(() => {});
  await h.broker.acquire(req("A", "x"));
  await h.broker.acquire(req("A", "y"));
  await assert.rejects(h.broker.acquire(req("A", "k")), { code: "ADDON_BROKER_STOPPED" });
  assert.equal(h.broker.size().byBot.A, 2);
  assert.ok(h.children.slice(3).every((c) => !c.closed));
});

test("throwing readEntry, bad thread id", async () => {
  const h = harness({ readEntry: () => { throw new Error("boom"); } });
  await assert.rejects(h.broker.acquire(req("b1")), (e) => e.code === "ADDON_BROKER_UNAVAILABLE" && e.cause?.message === "boom");
  const h2 = harness();
  for (const t of ["", undefined, 5, "x".repeat(257)]) await assert.rejects(h2.broker.acquire({ botId: "b1", threadId: t, addonId: "a1" }), { code: "ADDON_BROKER_UNAVAILABLE" });
});

test("closeAll refuses later acquires and closes in-flight spawns", async () => {
  const live = { n: 0, max: 0 };
  const h = harness();
  const h2 = harness({ spawnChild: slow(h, live) });
  const p = h2.broker.acquire(req("b1"));
  await new Promise((r) => setImmediate(r));
  const done = h2.broker.closeAll();
  await assert.rejects(p, { code: "ADDON_BROKER_UNAVAILABLE" });
  await done;
  assert.equal(live.n, 0);
  assert.equal(h2.broker.size().box, 0);
  await assert.rejects(h2.broker.acquire(req("b1")), { code: "ADDON_BROKER_UNAVAILABLE" });
});

test("a waiter on a reaped child gets a refusal, not a closed client", async () => {
  const live = { n: 0, max: 0 };
  const h = harness({ spawnChild: slow(null, live) });
  const a = h.broker.acquire(req("b1"));
  const b = h.broker.acquire(req("b1"));
  await new Promise((r) => setImmediate(r));
  await h.broker.reapBot("b1");
  await assert.rejects(a, { code: "ADDON_BROKER_UNAVAILABLE" });
  await assert.rejects(b, { code: "ADDON_BROKER_UNAVAILABLE" });
  assert.equal(live.n, 0);
});

test("prunes spent spawn logs", async () => {
  const h = harness();
  await h.broker.acquire(req("b1"));
  h.advance(ADDON_BROKER_LIMITS.spawnWindowMs + 1);
  await h.broker.acquire(req("b2"));
  assert.equal(h.spawns.length, 2);
});

test("a project move closes the old child and spawns under the new project's pin", async () => {
  const pins = { 7: "/pin/seven", 9: "/pin/nine" };
  const h = harness({ readWorkspacePin: (pid) => pins[pid] ?? null });
  await h.broker.acquire({ ...req("b1"), projectId: 7 });
  await h.broker.acquire({ ...req("b1"), projectId: 7 });
  assert.equal(h.spawns.length, 1);
  await h.broker.acquire({ ...req("b1"), projectId: 9 });
  assert.equal(h.spawns.length, 2);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.children[0].closed, 1, "the old child is closed");
  assert.deepEqual(h.spawns[0].opts.writeDirs, ["/pin/seven"]);
  assert.deepEqual(h.spawns[1].opts.writeDirs, ["/pin/nine"]);
  assert.equal(h.broker.size().box, 1);
});

// ---- D3b final review: I2 reapAll, I3 crash-only budget, F1 admission race, M1 in-flight calls ----

test("I2: reapAll closes every child but the broker keeps serving (closeAll does not)", async () => {
  const h = harness();
  await h.broker.acquire(req("A", "1"));
  await h.broker.acquire(req("B", "1"));
  assert.equal(typeof h.raw.reapAll, "function");
  await h.raw.reapAll();
  assert.equal(h.children[0].closed, 1);
  assert.equal(h.children[1].closed, 1);
  assert.equal(h.broker.size().box, 0);
  await h.broker.acquire(req("A", "1"));
  assert.equal(h.spawns.length, 3, "a later acquire spawns again");
});

test("I2: a null-id defs-changed event on the REAL broker reaps every child and a later acquire succeeds", async () => {
  const { EventEmitter } = await import("node:events");
  const { subscribeBrokerToDefChanges } = await import("../servers/gateway/addon-broker/mount.js");
  for (const payload of [{ bot_id: null }, {}, undefined]) {
    const h = harness();
    const bus = new EventEmitter();
    const off = subscribeBrokerToDefChanges(h.raw, bus);
    await h.broker.acquire(req("A", "1"));
    bus.emit("pibots:defs-changed", payload);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.children[0].closed, 1, JSON.stringify(payload));
    const x = await h.broker.acquire(req("A", "1"));
    assert.ok(x.client, "the broker is still open");
    off();
  }
});

test("I3: one bot alternating 3 add-ons in one thread for 6 rounds never hits the crash budget (evictions are free)", async () => {
  const h = harness();
  for (let round = 0; round < 6; round++) {
    for (const a of ["a1", "a2", "a3"]) await h.broker.acquire(req("A", "t", a));
  }
  assert.equal(h.spawns.length, 18, "every acquire evicted and respawned");
  assert.ok(h.broker.size().byBot.A <= 2);
});

test("I3: idle reaps, reapBot and reapAll never burn the budget", async () => {
  const h = harness();
  for (let i = 0; i < 4; i++) {
    await h.broker.acquire(req("A"));
    h.advance(ADDON_BROKER_LIMITS.idleMs);
    await new Promise((r) => setImmediate(r));
  }
  for (let i = 0; i < 4; i++) { await h.broker.acquire(req("A")); await h.raw.reapBot("A"); }
  for (let i = 0; i < 4; i++) { await h.broker.acquire(req("A")); await h.raw.reapAll?.(); }
  await h.broker.acquire(req("A"));
  assert.equal(h.spawns.length, 13);
});

test("I3: a transport close after the broker closed the child is not a crash; a failed spawn is", async () => {
  const h = harness();
  for (let i = 0; i < 4; i++) {
    await h.broker.acquire(req("A"));
    await h.raw.reapBot("A");
    h.children[i].transport.onclose(); // the close the broker itself caused
  }
  await h.broker.acquire(req("A"));
  let n = 0;
  const f = harness({ spawnChild: async () => { n++; throw new Error("exit 1"); } });
  for (let i = 0; i < 3; i++) await assert.rejects(f.broker.acquire(req("A")), { code: "ADDON_BROKER_STOPPED" });
  await assert.rejects(f.broker.acquire(req("A")), { code: "ADDON_BROKER_STOPPED" });
  assert.equal(n, 3, "the fourth is refused by the budget, without a spawn");
});

test("F1: a project flip while an older acquire reads its entry leaves ONE child for the bot/thread/add-on", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let reads = 0;
  const h = harness({ readEntry: async () => { reads++; if (reads === 1) await gate; return { command: "x" }; } });
  const older = h.broker.acquire({ ...req("A"), projectId: 7 });
  await new Promise((r) => setImmediate(r));
  await h.broker.acquire({ ...req("A"), projectId: 9 });
  release();
  await older;
  await new Promise((r) => setImmediate(r));
  assert.equal(h.broker.size().box, 1, "never two children for one (bot, thread, add-on)");
});

test("M1: a call in flight longer than idleMs is not reaped; the idle timer starts when it ends", async () => {
  const h = harness();
  const x = await h.raw.acquire(req("A"));
  assert.equal(typeof x.release, "function", "acquire hands back a release");
  h.advance(ADDON_BROKER_LIMITS.idleMs * 3);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.children[0].closed, undefined, "busy: not reaped");
  x.release();
  x.release(); // idempotent
  h.advance(ADDON_BROKER_LIMITS.idleMs - 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.children[0].closed, undefined, "the timer started at release, not at acquire");
  h.advance(1);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.children[0].closed, 1);
});

test("M1: LRU eviction skips a child with a call in flight; all own children busy is ADDON_BROKER_BUSY", async () => {
  const h = harness();
  const busy = await h.raw.acquire(req("A", "1")); // the LRU, but busy
  h.advance(10);
  await h.broker.acquire(req("A", "2"));
  h.advance(10);
  await h.broker.acquire(req("A", "3"));
  assert.equal(h.children[0].closed, undefined, "the busy LRU is kept");
  assert.equal(h.children[1].closed, 1, "the idle one is evicted");
  const busy2 = await h.raw.acquire(req("A", "3"));
  await assert.rejects(h.raw.acquire(req("A", "4")), { code: "ADDON_BROKER_BUSY" });
  busy.release(); busy2.release();
  await h.broker.acquire(req("A", "4"));
  assert.equal(h.broker.size().byBot.A, 2);
});

// ---- D3b closing fix C2: admission-rate cap ----
test("C2: at most spawnsPerBotWindow successful spawns per bot per window; reuse and other bots are unaffected", async () => {
  const h = harness();
  const L = ADDON_BROKER_LIMITS;
  assert.equal(L.spawnsPerBotWindow, 20);
  assert.equal(L.spawnsPerBotWindowMs, 600000);
  const ids = ["a1", "a2", "a3"];
  let n = 0;
  for (; n < 20; n++) await h.broker.acquire(req("A", "t", ids[n % 3])); // cycling add-ons: evictions, no crashes
  assert.equal(h.spawns.length, 20);
  await h.broker.acquire(req("A", "t", ids[19 % 3])); // a live child: reuse is not a spawn
  assert.equal(h.spawns.length, 20);
  await assert.rejects(h.broker.acquire(req("A", "t", ids[20 % 3])), { code: "ADDON_BROKER_BUSY", message: "the add-on broker is full" });
  assert.equal(h.spawns.length, 20);
  await h.broker.acquire(req("B", "t", "a1")); // another bot
  assert.equal(h.spawns.length, 21);
  h.advance(L.spawnsPerBotWindowMs + 1);
  await h.broker.acquire(req("A", "t", ids[20 % 3]));
  assert.equal(h.spawns.length, 22);
});
