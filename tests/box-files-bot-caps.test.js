/**
 * Box phase 3, part 5: a bot's Box CALLS are capped (§5), and a Box file NAME is never a path.
 *
 *   - per bot: 60 calls per 10 minutes, and 4 in flight — a Bot Builder turn cannot use the owner's
 *     Box as a bulk export, however eager the model is;
 *   - a refused call costs nothing and reads nothing: it answers one fixed code and sentence;
 *   - the cap is shared by every session of the same bot in this process (it is keyed by the bot id,
 *     never by the mount's server instance);
 *   - downloads are returned in the tool answer, so a file's own name is only ever a value: it never
 *     becomes a path, a query or a header.
 */
import { test as nodeTest, after } from "node:test";
import assert from "node:assert/strict";

const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);

let M = null;
async function mods() {
  if (M) return M;
  M = {
    caps: await import("../servers/gateway/box-files/bot-caps.js"),
    box: await import("../servers/gateway/box-files/mcp.js"),
    client: (await import("../servers/gateway/box-files/client.js")).BOX_ERROR_TEXT,
  };
  return M;
}

after(async () => { const m = await mods(); m.caps._resetBotBoxCapsForTest?.(); });

test("sixty calls in ten minutes, then a refusal; the window slides", async () => {
  await mods();
  const clock = { now: 1_000_000 };
  const limiter = M.caps.createBotBoxCap({ now: () => clock.now });
  for (let i = 0; i < 60; i += 1) {
    assert.equal(limiter.enter().ok, true, `call ${i + 1}`);
    limiter.leave();
  }
  const refused = limiter.enter();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "too_many_calls");
  // Ten minutes later the oldest calls have fallen out of the window.
  clock.now += 10 * 60 * 1000 + 1;
  assert.equal(limiter.enter().ok, true);
  limiter.leave();
});

test("four calls in flight at once, and the fifth waits for a slot", async () => {
  await mods();
  const limiter = M.caps.createBotBoxCap({ now: () => 1_000_000 });
  for (let i = 0; i < 4; i += 1) assert.equal(limiter.enter().ok, true);
  const fifth = limiter.enter();
  assert.equal(fifth.ok, false);
  assert.equal(fifth.code, "too_many_calls");
  limiter.leave();
  assert.equal(limiter.enter().ok, true, "a finished call frees its slot");
});

test("the cap is per BOT, shared by every session of it in this process", async () => {
  await mods();
  const a = M.caps.botBoxCapFor("keeper", { now: () => 5_000_000 });
  const b = M.caps.botBoxCapFor("keeper", { now: () => 5_000_000 });
  assert.equal(a, b, "one cap per bot id, not one per server instance");
  const other = M.caps.botBoxCapFor("second", { now: () => 5_000_000 });
  assert.notEqual(other, a);
  for (let i = 0; i < 60; i += 1) { a.enter(); a.leave(); }
  assert.equal(a.enter().ok, false);
  assert.equal(other.enter().ok, true, "another bot has its own sixty");
  other.leave();
});

test("a refused call answers one fixed code and sentence, and reads nothing", async () => {
  await mods();
  const calls = [];
  const client = {
    async boxFetch(url) {
      calls.push(String(url));
      return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const limiter = M.caps.createBotBoxCap({ now: () => 7_000_000 });
  for (let i = 0; i < 60; i += 1) { limiter.enter(); limiter.leave(); }
  const server = M.box.createBoxFilesServer({
    client,
    bot: { actor: { kind: "box-files", id: "keeper", botSession: true }, readScope: async () => ({ ok: true, folders: ["4242"] }) },
    limiter,
  });
  // The server publishes the tools; drive one call the way the SDK would (the registered handler).
  const handler = server._registeredTools?.box_list?.handler || server._registeredTools?.box_list?.callback;
  assert.equal(typeof handler, "function", "the tool is registered");
  const answer = await handler({ folder_id: "4242" });
  const text = (answer.content || []).map((entry) => entry.text).join("\n");
  assert.match(text, /too_many_calls/);
  assert.equal(text.includes(M.client.too_many_calls), true, "the fixed sentence, not Box's");
  assert.deepEqual(calls, [], "a refused call never reaches Box");
});