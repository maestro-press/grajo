/**
 * The id the Trading panel makes for a new bot has to be one the engine's own rule accepts.
 *
 * The engine keeps that rule in its Python source (`bundles/coinbase/engine/src/crow_coinbase/
 * store.py`), so this file reads it from there at test time and builds a JS RegExp from it: the
 * panel's ids and the engine's rule cannot drift apart without this file failing.
 *
 * A bot is created through the panel's own route over the shared harness (a real express app, the
 * real body parser and the real gates), and the id under test is the one the panel posted to the
 * engine, read back off the fake engine's request log.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { scaffold, cleanupScratch, REPO } from "./helpers/coinbase-panel-harness.mjs";

const STORE_PY = join(REPO, "bundles", "coinbase", "engine", "src", "crow_coinbase", "store.py");

/** The engine's bot id rule, read out of its own source: the pattern text and a RegExp of it. */
function engineBotIdRule() {
  const source = readFileSync(STORE_PY, "utf8");
  const line = source.split("\n").find((text) => /^\s*BOT_ID_RE\s*=\s*re\.compile\(r"/.test(text));
  assert.ok(line, `store.py still declares BOT_ID_RE as re.compile(r"...")`);
  const pattern = line.slice(line.indexOf('r"') + 2, line.lastIndexOf('")'));
  assert.equal(typeof pattern, "string");
  assert.ok(pattern.length > 0, "the engine's id pattern was read, not left empty");
  return { pattern, regex: new RegExp(pattern) };
}

/** The body the panel posted to the engine to create one bot, off the engine's request log. */
function postedBotBody(fake, seenBefore) {
  const records = fake.calls("POST", "/bots");
  assert.ok(
    records.length > seenBefore,
    "the panel asked the engine to create a bot",
  );
  return JSON.parse(records[records.length - 1].body);
}

after(() => {
  cleanupScratch();
});

test("test_new_bot_ids_are_accepted_by_the_engine_rule", async () => {
  const { pattern, regex } = engineBotIdRule();

  const h = await scaffold();
  try {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const before = h.fake.calls("POST", "/bots").length;
      const created = await h.post("/api/coinbase/bots", {
        product: "BTC-USDC",
        strategy: "rebalance",
      });
      assert.ok(created.status === 200 || created.status === 201, created.text);
      assert.equal(created.json?.ok, true);

      const body = postedBotBody(h.fake, before);
      const id = String(body.id ?? "");

      assert.match(id, regex, `bot id "${id}" is one the engine's rule ${pattern} accepts`);
      assert.equal(id.length, 9, `bot id "${id}" is nine characters`);
      assert.equal(id.startsWith("bot"), true, `bot id "${id}" starts with "bot"`);
    }
  } finally {
    await h.close();
  }
});