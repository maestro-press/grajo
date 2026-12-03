/**
 * T12 (F1 §3.5/§3.8): the reserved `bot.<hex(utf8(bot_id))>.` context prefix, and the boot
 * converter's legacy-key list.
 *
 * WHY HEX. A peer applies a crow_context insert as an upsert keyed by `section_key`, so a bot that
 * could name ANY key could delete an owner section locally and re-insert its own under the same key,
 * overwriting the owner's instructions on every peer. The prefix is the answer, and the id is
 * hex-encoded because bot ids may contain `.`: a literal `bot.a.` would also match bot `a.b`'s keys,
 * while hex contains no `.` and the trailing `.` therefore terminates the id unambiguously.
 *
 * This file pins:
 *   - `botContextPrefix("a")` = `bot.61.` and `botContextPrefix("a.b")` = `bot.612e62.`;
 *   - no cross-match in either direction (nor on a near-miss key);
 *   - ids containing `@`, `:` and `-` round-trip through the prefix;
 *   - the boot converter lists an EXISTING `bot.`-prefixed section, and a listed key is a TOMBSTONE:
 *     deleting the section never drops it (only an owner action removes one, I2);
 *   - a missing or unreadable list is NOT an empty one: `readSyncDoorLegacyKeyState` says it is not
 *     ready, and the door refuses every `bot.` context key until the first snapshot exists (I4).
 *
 * The door's own refusal of a listed key (403 `legacy-key`) is exercised in `tests/sync-door.test.js`,
 * where the real route is mounted; so is the delete / re-create / push attack. Here the converter and
 * the list are the subject.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import {
  botContextPrefix, isBotContextKey, isBotOwnContextKey,
} from "../servers/shared/sync-door-policy.js";
import {
  _resetLegacyKeyWarnings, readSyncDoorLegacyKeys, readSyncDoorLegacyKeyState, syncDoorLegacyKeysPath,
} from "../servers/shared/sync-door-ledger.js";
import { runSyncDoorLegacyKeyPass } from "../servers/gateway/boot/sync-door-legacy-keys.js";
import { rmScratch } from "./helpers/safe-rm.js";

const REPO = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "sync-door-prefix-"));
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"]) SAVED[key] = process.env[key];
process.env.CROW_HOME = join(root, "crow");
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_DB_PATH = join(root, "data", "crow.db");
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });

let db = null;
const quiet = { log: () => {}, warn: () => {} };

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, cwd: REPO, stdio: "pipe", timeout: 120_000 });
  db = createDbClient(process.env.CROW_DB_PATH);
});

after(() => {
  try { db?.close(); } catch { /* closed */ }
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmScratch(root);
});

/* ------------------------------------------------------------- the prefix */

test("the prefix is `bot.` + the lowercase hex of the UTF-8 id + `.`", () => {
  assert.equal(botContextPrefix("a"), "bot.61.");
  assert.equal(botContextPrefix("a.b"), "bot.612e62.");
  assert.equal(botContextPrefix("canary"), Buffer.from("canary", "utf8").toString("hex").replace(/^/, "bot.") + ".");
  assert.equal(botContextPrefix(""), "bot..");
  assert.equal(botContextPrefix(null), "bot..");
  assert.equal(botContextPrefix(undefined), "bot..");
});

test("no cross-match: bot `a` never owns `bot.612e62.x`, and bot `a.b` never owns `bot.61.x`", () => {
  assert.equal(isBotOwnContextKey("bot.61.mine", "a"), true, "positive control");
  assert.equal(isBotOwnContextKey("bot.612e62.mine", "a.b"), true, "positive control");
  assert.equal(isBotOwnContextKey("bot.612e62.mine", "a"), false);
  assert.equal(isBotOwnContextKey("bot.61.mine", "a.b"), false);
  // Near misses: the trailing dot is what terminates the id, so these are not `a`'s either.
  assert.equal(isBotOwnContextKey("bot.612e62", "a"), false);
  assert.equal(isBotOwnContextKey("bot.61x.mine", "a"), false);
  assert.equal(isBotOwnContextKey("bot.61", "a"), false, "the prefix itself is not a key");
  assert.equal(isBotOwnContextKey("bot..mine", "a"), false);
  assert.equal(isBotOwnContextKey("bot.61.mine", ""), false, "no bot id, no ownership");
  assert.equal(isBotOwnContextKey(undefined, "a"), false);
  assert.equal(isBotOwnContextKey(42, "a"), false);
});

test("ids containing @ : - round-trip, and hex keeps them unambiguous", () => {
  for (const botId of ["bot@host", "thread:17", "canary-bot", "a.b@c:d-e"]) {
    const prefix = botContextPrefix(botId);
    assert.match(prefix, /^bot\.[0-9a-f]+\.$/, `${botId}: hex only, one trailing dot`);
    assert.equal(prefix.split(".").length, 3, `${botId}: exactly three dot-separated parts`);
    const key = `${prefix}section`;
    assert.equal(isBotContextKey(key), true);
    assert.equal(isBotOwnContextKey(key, botId), true, `${botId} owns its own key`);
    // No other id in the set claims that key.
    for (const other of ["bot@host", "thread:17", "canary-bot", "a.b@c:d-e"]) {
      if (other === botId) continue;
      assert.equal(isBotOwnContextKey(key, other), false, `${other} must not own ${botId}'s key`);
    }
  }
});

test("the reserved namespace is recognised for ANY bot, and an ordinary key is not", () => {
  assert.equal(isBotContextKey("bot.61.x"), true);
  assert.equal(isBotContextKey("bot.zzz"), true, "the check is the prefix, not the encoding");
  assert.equal(isBotContextKey("bot."), true, "the namespace head is in the namespace (no key, though)");
  for (const key of ["botanical", "identity", "writing_style", "Bot.61.x", "", "bot"]) {
    assert.equal(isBotContextKey(key), false, key);
  }
});

/* -------------------------------------------------------- the boot converter */

/** Insert one crow_context section (the shape the converter reads). */
async function addSection(sectionKey, { projectId = null, deviceId = null, content = "legacy" } = {}) {
  await db.execute({
    sql: "INSERT INTO crow_context (section_key, section_title, content, sort_order, enabled, device_id, project_id) VALUES (?,?,?,?,?,?,?)",
    args: [sectionKey, sectionKey, content, 100, 1, deviceId, projectId],
  });
}

test("the converter lists an existing bot-prefixed section, 0600 in secrets/, and never prunes it", async () => {
  _resetLegacyKeyWarnings();
  // The snapshot happens when the list does not exist yet.
  rmSync(syncDoorLegacyKeysPath(), { force: true });

  // An owner-created key that happens to match bot `a`'s prefix — exactly the pre-convention case.
  await addSection("bot.61.legacy-note");
  // And an ordinary section that must never be listed.
  await addSection("project_guidelines");

  const first = await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.equal(first.written, true);
  assert.deepEqual(first.keys, ["bot.61.legacy-note"]);
  assert.deepEqual(readSyncDoorLegacyKeys(), ["bot.61.legacy-note"]);
  assert.equal(statSync(syncDoorLegacyKeysPath()).mode & 0o777, 0o600, "the list is 0600");
  assert.equal(statSync(join(process.env.CROW_HOME, "secrets")).mode & 0o777, 0o700, "inside the 0700 secrets dir");

  // Idempotent: an unchanged pass writes nothing (and says so by not rewriting the file).
  const second = await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.equal(second.written, false);

  // I2: a listed key is a TOMBSTONE. Deleting the section does NOT drop it — otherwise a bot could
  // delete the owner's section, wait one hourly pass, re-create the key and push it through the
  // door over the owner's copy on every peer.
  await db.execute({ sql: "DELETE FROM crow_context WHERE section_key = ?", args: ["bot.61.legacy-note"] });
  const third = await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.equal(third.written, false, "the pass writes nothing over a usable list");
  assert.deepEqual(readSyncDoorLegacyKeys(), ["bot.61.legacy-note"], "the tombstone stays");
});

test("the listed key is one the prefix rule alone would ACCEPT — the list is what refuses it", async () => {
  _resetLegacyKeyWarnings();
  rmSync(syncDoorLegacyKeysPath(), { force: true });
  await addSection("bot.61.owner-made");
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });

  assert.equal(isBotOwnContextKey("bot.61.owner-made", "a"), true, "bot `a` could otherwise update it");
  assert.equal(readSyncDoorLegacyKeys().includes("bot.61.owner-made"), true, "and the door refuses it until the owner removes it");

  await db.execute({ sql: "DELETE FROM crow_context WHERE section_key = ?", args: ["bot.61.owner-made"] });
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.deepEqual(readSyncDoorLegacyKeys(), ["bot.61.owner-made"], "deleting the section removes nothing (I2)");
});

test("the snapshot is taken ONCE: a key created after it is never adopted by a later pass", async () => {
  _resetLegacyKeyWarnings();
  rmSync(syncDoorLegacyKeysPath(), { force: true });
  await db.execute({ sql: "DELETE FROM crow_context WHERE section_key LIKE 'bot.%'" });
  await addSection("bot.61.old-one");
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.deepEqual(readSyncDoorLegacyKeys(), ["bot.61.old-one"]);

  // A section the DOOR creates afterwards carries the same prefix and must keep being served.
  await addSection("bot.61.new-one");
  const later = await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.equal(later.written, false, "nothing changed: the new key is not adopted");
  assert.deepEqual(readSyncDoorLegacyKeys(), ["bot.61.old-one"], "the snapshot is not widened");
});

test("a missing list is not ready (and reads as empty); a written one is ready", async () => {
  _resetLegacyKeyWarnings();
  rmSync(syncDoorLegacyKeysPath(), { force: true });
  assert.deepEqual(readSyncDoorLegacyKeyState(), { ready: false, keys: [] }, "missing is not empty (I4)");
  await db.execute({ sql: "DELETE FROM crow_context WHERE section_key LIKE 'bot.%'" });
  await runSyncDoorLegacyKeyPass({ db, logger: quiet });
  assert.deepEqual(readSyncDoorLegacyKeyState(), { ready: true, keys: [] }, "the first snapshot makes it usable");
});