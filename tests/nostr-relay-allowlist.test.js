/**
 * CROW_NOSTR_RELAYS — the operator allowlist of Nostr relays (owner decision:
 * when it is set, the instance dials ONLY those relays; unset leaves today's
 * defaults ∪ relay_config merge byte-identical; CROW_DISABLE_NOSTR=1 still wins).
 *
 * Loopback `ws://` is allowed by the parser for tests, so the dial cases below
 * use the local relay fixture from tests/fixtures/nostr-relay.mjs and never
 * touch a public relay.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseRelayAllowlist,
  resolveRelayAllowlist,
  filterToAllowlist,
  relayAllowed,
  _resetRelayAllowlistNotices,
  RELAY_ALLOWLIST_INVALID_LINE,
  RELAY_ALLOWLIST_ROWS_IGNORED_LINE,
} from "../servers/shared/nostr-relay-allowlist.js";
import { NostrManager, DEFAULT_RELAYS } from "../servers/sharing/nostr.js";
import * as cmStore from "../scripts/pi-bots/gateways/crow-messages-store.mjs";
import { connectRelays as botConnectRelays } from "../scripts/pi-bots/gateways/nostr-client.mjs";
import { startNostrRelay } from "./fixtures/nostr-relay.mjs";

const identity = { secp256k1Pubkey: "a".repeat(64), secp256k1Priv: new Uint8Array(32) };

/** A libsql-shaped stub whose only query is the enabled relay_config read. */
function stubDb(relayUrls) {
  return { async execute() { return { rows: relayUrls.map((u) => ({ relay_url: u })) }; } };
}

/** Run fn with the two Nostr env vars replaced; always restores them. */
async function withEnv(vars, fn) {
  const keys = ["CROW_NOSTR_RELAYS", "CROW_DISABLE_NOSTR"];
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

// ---------------------------------------------------------------- the parser

test("parseRelayAllowlist: unset or empty/whitespace means no allowlist (null)", () => {
  assert.equal(parseRelayAllowlist({}), null);
  assert.equal(parseRelayAllowlist({ CROW_NOSTR_RELAYS: "" }), null);
  assert.equal(parseRelayAllowlist({ CROW_NOSTR_RELAYS: "   " }), null);
  assert.equal(parseRelayAllowlist({ CROW_NOSTR_RELAYS: " , ,\n\t" }), null);
});

test("parseRelayAllowlist: one entry and several comma/whitespace-separated entries", () => {
  assert.deepEqual(
    parseRelayAllowlist({ CROW_NOSTR_RELAYS: "wss://relay.example.org" }),
    ["wss://relay.example.org"],
  );
  assert.deepEqual(
    parseRelayAllowlist({ CROW_NOSTR_RELAYS: "wss://one.example.org,wss://two.example.org" }),
    ["wss://one.example.org", "wss://two.example.org"],
  );
  assert.deepEqual(
    parseRelayAllowlist({ CROW_NOSTR_RELAYS: "  wss://one.example.org \n wss://two.example.org\twss://three.example.org/relay " }),
    ["wss://one.example.org", "wss://two.example.org", "wss://three.example.org/relay"],
  );
});

test("parseRelayAllowlist: normalizes (scheme/host case, bare-host trailing slash) and dedupes case-insensitively", () => {
  assert.deepEqual(
    parseRelayAllowlist({
      CROW_NOSTR_RELAYS: "WSS://Relay.Example.ORG/, wss://relay.example.org, wss://RELAY.example.org/ , wss://other.example.org/relay/",
    }),
    ["wss://relay.example.org", "wss://other.example.org/relay/"],
  );
});

test("parseRelayAllowlist: ws:// is accepted only for a loopback host", () => {
  assert.deepEqual(
    parseRelayAllowlist({ CROW_NOSTR_RELAYS: "ws://127.0.0.1:7777" }),
    ["ws://127.0.0.1:7777"],
  );
  assert.deepEqual(parseRelayAllowlist({ CROW_NOSTR_RELAYS: "ws://localhost:7777/x" }), ["ws://localhost:7777/x"]);
  assert.deepEqual(parseRelayAllowlist({ CROW_NOSTR_RELAYS: "ws://[::1]:7777" }), ["ws://[::1]:7777"]);
  // Not loopback → the whole value is invalid.
  assert.deepEqual(parseRelayAllowlist({ CROW_NOSTR_RELAYS: "ws://relay.example.org" }), []);
});

test("parseRelayAllowlist: any invalid entry makes the WHOLE value invalid (fail closed → [])", () => {
  const invalid = [
    "http://relay.example.org",
    "https://relay.example.org",
    "ws://relay.example.org",              // ws outside loopback
    "wss://user:pw@relay.example.org",     // credentials
    "wss://relay.example.org/path?x=1",    // query
    "wss://relay.example.org/#frag",       // fragment
    "not a url",
    "relay.example.org",                   // no scheme
    "wss://good.example.org, http://bad.example.org", // one good, one bad
  ];
  for (const value of invalid) {
    assert.deepEqual(parseRelayAllowlist({ CROW_NOSTR_RELAYS: value }), [], `expected [] for ${value}`);
  }
});

// ------------------------------------------------- filter/relayAllowed helpers

test("filterToAllowlist replaces rather than intersects; relayAllowed matches normalized URLs", () => {
  const custom = ["wss://relay.damus.io", "wss://relay.example.org"];
  const allow = ["wss://relay.example.org"];

  assert.equal(filterToAllowlist(custom, null), custom, "no allowlist → the caller's array, untouched");
  assert.deepEqual(filterToAllowlist(custom, allow), allow, "the allowlist replaces the caller's list");
  assert.deepEqual(filterToAllowlist([], allow), allow, "an empty caller list still dials the allowlist");
  assert.deepEqual(filterToAllowlist(custom, []), [], "invalid allowlist → nothing");

  assert.equal(relayAllowed("wss://relay.example.org", allow), true);
  assert.equal(relayAllowed("wss://relay.example.org/", allow), true, "trailing slash normalized");
  assert.equal(relayAllowed("WSS://RELAY.EXAMPLE.ORG", allow), true, "case-insensitive");
  assert.equal(relayAllowed("wss://relay.damus.io", allow), false);
  assert.equal(relayAllowed("not a url", allow), false);
  assert.equal(relayAllowed("wss://relay.damus.io", null), true, "no allowlist → everything allowed");
});

// ----------------------------------------------------------- NostrManager

test("NostrManager.getConfiguredRelays: the allowlist replaces defaults AND relay_config rows", async () => {
  _resetRelayAllowlistNotices();
  await withEnv({ CROW_NOSTR_RELAYS: "wss://relay.example.org" }, async () => {
    const logs = [];
    const orig = console.log;
    console.log = (...a) => { logs.push(a.join(" ")); };
    try {
      const mgr = new NostrManager(identity, stubDb(["wss://row.example.org"]));
      assert.deepEqual(await mgr.getConfiguredRelays(), ["wss://relay.example.org"]);
      // A second read is still exactly the allowlist, and the "rows ignored"
      // line is not repeated.
      assert.deepEqual(await mgr.getConfiguredRelays(), ["wss://relay.example.org"]);
      assert.equal(DEFAULT_RELAYS.includes("wss://relay.example.org"), false, "sanity: not a default");
    } finally {
      console.log = orig;
    }
    assert.equal(
      logs.filter((l) => l === RELAY_ALLOWLIST_ROWS_IGNORED_LINE).length,
      1,
      "one fixed line, once per process",
    );
  });
});

test("NostrManager.getConfiguredRelays: unset env keeps today's defaults ∪ rows merge", async () => {
  await withEnv({ CROW_NOSTR_RELAYS: undefined }, async () => {
    const mgr = new NostrManager(identity, stubDb(["wss://row.example.org"]));
    const relays = await mgr.getConfiguredRelays();
    for (const url of DEFAULT_RELAYS) assert.ok(relays.includes(url), `expected default ${url}`);
    assert.ok(relays.includes("wss://row.example.org"), "rows still merge in");
    assert.equal(relays.length, DEFAULT_RELAYS.length + 1);
  });
});

test("_doConnectRelays dials ONLY the allowlist even when customRelays names another relay", async () => {
  // Two LOCAL relays: the one on the allowlist, and one it must never reach.
  // Without the allowlist both would connect and show up in the map.
  const allowed = await startNostrRelay();
  const forbidden = await startNostrRelay();
  try {
    await withEnv({ CROW_NOSTR_RELAYS: allowed.url, CROW_DISABLE_NOSTR: undefined }, async () => {
      const mgr = new NostrManager(identity, null);
      const urls = await mgr._doConnectRelays([forbidden.url, allowed.url]);
      assert.deepEqual(urls, [allowed.url], "the non-allowed relay was never dialled");
      assert.deepEqual([...mgr.relays.keys()], [allowed.url]);
      await mgr.destroy();
    });
  } finally {
    await allowed.close();
    await forbidden.close();
  }
});

test("a relay outside the allowlist already in the map is never published to", async () => {
  await withEnv({ CROW_NOSTR_RELAYS: "wss://relay.example.org" }, async () => {
    const mgr = new NostrManager(identity, null);
    const published = [];
    mgr.relays.set("wss://relay.damus.io", {
      connected: true,
      publish: async () => { published.push("damus"); return true; },
    });
    mgr.relays.set("wss://relay.example.org", {
      connected: true,
      publish: async () => { published.push("allowed"); return true; },
    });
    const accepted = await mgr.publishRendezvousEvent({ id: "e1", kind: 1 });
    assert.deepEqual(accepted, ["wss://relay.example.org"]);
    assert.deepEqual(published, ["allowed"]);
  });
});

test("CROW_DISABLE_NOSTR=1 still wins over the allowlist — no dials at all", async () => {
  await withEnv({ CROW_NOSTR_RELAYS: "wss://relay.example.org", CROW_DISABLE_NOSTR: "1" }, async () => {
    const mgr = new NostrManager(identity, null);
    const t0 = Date.now();
    assert.deepEqual(await mgr.connectRelays(), []);
    assert.equal(mgr.relays.size, 0, "no relay connections were made");
    assert.ok(Date.now() - t0 < 2000, "returned immediately — no dial attempts");
  });
});

test("an invalid CROW_NOSTR_RELAYS dials nothing and logs the fixed line once per process", async () => {
  _resetRelayAllowlistNotices();
  await withEnv({ CROW_NOSTR_RELAYS: "http://relay.example.org", CROW_DISABLE_NOSTR: undefined }, async () => {
    const warnings = [];
    const orig = console.warn;
    console.warn = (...a) => { warnings.push(a.join(" ")); };
    try {
      assert.deepEqual(resolveRelayAllowlist(), [], "fail closed: no allowlist entries");
      assert.deepEqual(resolveRelayAllowlist(), [], "same answer on a second read");
      const mgr = new NostrManager(identity, null);
      const t0 = Date.now();
      assert.deepEqual(await mgr.connectRelays(), []);
      assert.equal(mgr.relays.size, 0, "nothing dialled");
      assert.ok(Date.now() - t0 < 2000, "no dial attempts");
      // Fail closed also applies to the configured-relay read: never defaults.
      const configured = new NostrManager(identity, stubDb(["wss://row.example.org"]));
      assert.deepEqual(await configured.getConfiguredRelays(), []);
    } finally {
      console.warn = orig;
    }
    assert.equal(
      warnings.filter((w) => w === RELAY_ALLOWLIST_INVALID_LINE).length,
      1,
      "exactly one fixed line",
    );
  });
});

// --------------------------------------------------------------- bot side

test("bot resolveRelays (better-sqlite3 store) returns the allowlist, ignoring rows and defaults", async () => {
  const rows = [{ relay_url: "wss://row.example.org" }];
  const db = { prepare: () => ({ all: () => rows }) };
  await withEnv({ CROW_NOSTR_RELAYS: "wss://relay.example.org" }, () => {
    assert.deepEqual(cmStore.resolveRelays(db), ["wss://relay.example.org"]);
  });
  await withEnv({ CROW_NOSTR_RELAYS: undefined }, () => {
    assert.deepEqual(cmStore.resolveRelays(db), ["wss://row.example.org"], "unset → today's behaviour");
  });
});

test("bot resolveRelays (gateway admin, libsql) returns the allowlist, ignoring rows and defaults", async () => {
  const admin = await import("../servers/gateway/dashboard/panels/bot-builder/crow-messages-admin.js");
  const db = stubDb(["wss://row.example.org"]);
  await withEnv({ CROW_NOSTR_RELAYS: "wss://relay.example.org" }, async () => {
    assert.deepEqual(await admin.resolveRelays(db), ["wss://relay.example.org"]);
  });
  await withEnv({ CROW_NOSTR_RELAYS: undefined }, async () => {
    assert.deepEqual(await admin.resolveRelays(db), ["wss://row.example.org"], "unset → today's behaviour");
  });
});

test("bot connectRelays drops a relay outside the allowlist before any socket is opened", async () => {
  const allowed = await startNostrRelay();
  const forbidden = await startNostrRelay();
  try {
    await withEnv({ CROW_NOSTR_RELAYS: allowed.url }, async () => {
      const mapped = await botConnectRelays([forbidden.url, allowed.url]);
      assert.deepEqual([...mapped.keys()], [allowed.url]);
      for (const r of mapped.values()) { try { r.close(); } catch { /* already closed */ } }
    });
  } finally {
    await allowed.close();
    await forbidden.close();
  }
});

// ------------------------------------------------ default-port normalization

// `new URL` serializes away the scheme's default port (443 for wss, 80 for ws), so
// a spelling with and without it names one relay: the allowlist entry, the stored
// relay_config row and an invite hint all compare equal after normalization. Any
// OTHER port is a different relay and is not allowed.

import { normalizeRelayUrl } from "../servers/shared/nostr-relay-allowlist.js";

test("normalizeRelayUrl drops the scheme's default port, so :443 and the bare host are one entry", () => {
  assert.equal(normalizeRelayUrl("wss://relay.example.org:443"), "wss://relay.example.org");
  assert.equal(normalizeRelayUrl("wss://relay.example.org"), "wss://relay.example.org");
  assert.equal(normalizeRelayUrl("ws://127.0.0.1:80"), "ws://127.0.0.1");
  assert.equal(normalizeRelayUrl("wss://relay.example.org:444"), "wss://relay.example.org:444", "another port is another relay");
});

test("an allowlist entry covers the default-port and mixed-case spellings, and only the default port", () => {
  const allow = parseRelayAllowlist({ CROW_NOSTR_RELAYS: "wss://relay.example.org" });
  assert.equal(relayAllowed("wss://relay.example.org:443", allow), true, ":443 is the same relay");
  assert.equal(relayAllowed("wss://Relay.Example.org/", allow), true, "case and trailing slash are the same relay");
  assert.equal(relayAllowed("wss://relay.example.org:444", allow), false, "a non-default port is not allowed");
});

// --------------------------------------- a bot's own sharing server sees them
//
// A bot's pi does not inherit the operator's environment (servers/shared/bot-env.js
// is an explicit allowlist), so the writer copies CROW_NOSTR_RELAYS from ITS OWN env
// onto the bot blocks that run the sharing server. These tests drive the real
// writeBotMcp with that env injected through `opts.env`, the same seam the
// __CROW_BOT_CORE_DOORS__ checks use.

import { writeBotMcp, applyNostrRelayEnv } from "../scripts/pi-bots/mcp_writer.mjs";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A scratch instance, a canonical file carrying the combined `crow-core` stdio entry. */
function writerFixture() {
  const dir = mkdtempSync(join(tmpdir(), "nostr-relay-bot-"));
  const home = join(dir, "home");
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const binding = {
    CROW_HOME: home,
    CROW_DATA_DIR: join(home, "data"),
    CROW_DB_PATH: join(home, "data", "crow.db"),
    CROW_TASKS_DB_PATH: join(home, "data", "tasks.db"),
  };
  const canonical = { mcpServers: {
    "crow-core": { command: "node", args: ["servers/mcp/combined.js"], env: { CROW_DB_PATH: binding.CROW_DB_PATH } },
  } };
  return { home, binding, canonical, sessionDir: join(dir, "session") };
}

const BOT_DEF = { tools: { crow_mcp: ["crow-core", "crow-memory"] } };

function writeFor(f, def, env) {
  return writeBotMcp(def, {
    sessionDir: f.sessionDir, crowHome: f.home, canonical: f.canonical, binding: f.binding,
    write: false, env,
  }).json.mcpServers;
}

test("a bot's sharing block carries the operator's CROW_NOSTR_RELAYS, never a def's spawn_env value", () => {
  const f = writerFixture();
  const servers = writeFor(f, { ...BOT_DEF, spawn_env: { CROW_NOSTR_RELAYS: "wss://bot.example.org" } },
    { CROW_NOSTR_RELAYS: "wss://relay.example.org" });
  assert.equal(servers["crow-core"].env.CROW_NOSTR_RELAYS, "wss://relay.example.org",
    "the operator's value is set last, over any other source");
  assert.equal(servers["crow-core"].env.CROW_DB_PATH, f.binding.CROW_DB_PATH, "the rest of the block is untouched");
  assert.ok(!("CROW_NOSTR_RELAYS" in servers["crow-memory"].env), "a non-sharing block is unchanged");
});

test("operator CROW_NOSTR_RELAYS unset: the sharing block is exactly what it is today", () => {
  const f = writerFixture();
  const asked = writeFor(f, { ...BOT_DEF, spawn_env: { CROW_NOSTR_RELAYS: "wss://bot.example.org" } }, {});
  const plain = writeFor(f, BOT_DEF, {});
  assert.ok(!("CROW_NOSTR_RELAYS" in asked["crow-core"].env), "nothing is added, and a def's value never boards the block");
  assert.deepEqual(asked["crow-core"].env, plain["crow-core"].env, "unchanged from today, with or without a def spawn_env");
});

test("applyNostrRelayEnv: sharing stdio blocks only, and the operator's value wins", () => {
  const servers = {
    "crow-sharing": { command: "node", args: ["servers/sharing/index.js"], env: { CROW_NOSTR_RELAYS: "wss://bot.example.org", A: "1" } },
    "crow-core": { command: "node", args: ["servers/mcp/combined.js"] },
    board: { command: "node", args: ["servers/gateway/board-mcp.js"], env: { A: "1" } },
    "crow-memory": { url: "http://127.0.0.1:3001/memory-bot/mcp" },
  };
  const out = applyNostrRelayEnv(servers, { env: { CROW_NOSTR_RELAYS: "wss://relay.example.org" } });
  assert.equal(out["crow-sharing"].env.CROW_NOSTR_RELAYS, "wss://relay.example.org", "a block value cannot win");
  assert.equal(out["crow-sharing"].env.A, "1", "the rest of the block's env survives");
  assert.equal(out["crow-core"].env.CROW_NOSTR_RELAYS, "wss://relay.example.org");
  assert.ok(!("CROW_NOSTR_RELAYS" in out.board.env), "a block that runs no sharing server gets nothing");
  assert.equal(out["crow-memory"].env, undefined, "a {url} door block spawns no child of ours");
});

test("applyNostrRelayEnv: an unset or blank operator value leaves every block as it is", () => {
  for (const env of [{}, { CROW_NOSTR_RELAYS: "" }, { CROW_NOSTR_RELAYS: "   " }, { CROW_NOSTR_RELAYS: undefined }]) {
    const servers = { "crow-sharing": { command: "node", env: { CROW_NOSTR_RELAYS: "wss://bot.example.org" } } };
    const out = applyNostrRelayEnv(servers, { env });
    assert.equal(out["crow-sharing"].env.CROW_NOSTR_RELAYS, "wss://bot.example.org", "left exactly as today");
  }
  // The shape a bot's config really carries for crow-sharing is the door, not a child.
  const door = applyNostrRelayEnv({ "crow-sharing": { url: "http://127.0.0.1:3001/sharing-bot/mcp", headers: {} } },
    { env: { CROW_NOSTR_RELAYS: "wss://relay.example.org" } });
  assert.equal(door["crow-sharing"].env, undefined);
});