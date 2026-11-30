/**
 * The media digest email goes only to the owner's address in the environment
 * (CROW_MEDIA_DIGEST_TO, the media bundle's .env), never to an address read from
 * crow.db. Bots can write crow.db, so a recipient stored there could be pointed
 * anywhere without the owner seeing it (security S18). The digest rows keep the
 * schedule and the on/off switch; the address is not theirs to hold.
 *
 * The transport is the `transport` seam of checkAndSendDigests: a stub that
 * records each message, so no SMTP server is involved.
 */
import "./helpers/media-isolate.js";   // first: this file's own home, data dir and database
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { freshMediaDb, seedSource, seedArticle, REPO } from "./helpers/media-fixtures.js";
import { checkAndSendDigests } from "../bundles/media/server/digest.js";
import { createMediaServer } from "../bundles/media/server/server.js";

const OWNER = "owner@example.test";
const OTHER = "someone-else@example.test";
const SAVED = { host: process.env.CROW_SMTP_HOST, port: process.env.CROW_SMTP_PORT, to: process.env.CROW_MEDIA_DIGEST_TO };
const fixtures = [];
// Monday 30 Nov 2026, 08:00 local time: inside every schedule's morning window
const MONDAY_8AM = new Date(2026, 10, 30, 8, 0, 0);

after(() => {
  for (const f of fixtures) f.cleanup();
  for (const [key, env] of [["host", "CROW_SMTP_HOST"], ["port", "CROW_SMTP_PORT"], ["to", "CROW_MEDIA_DIGEST_TO"]]) {
    if (SAVED[key] === undefined) delete process.env[env];
    else process.env[env] = SAVED[key];
  }
});

beforeEach(() => {
  // a closed local port: a real send attempt fails fast instead of reaching anything
  process.env.CROW_SMTP_HOST = "127.0.0.1";
  process.env.CROW_SMTP_PORT = "1";
  delete process.env.CROW_MEDIA_DIGEST_TO;
});

function recorder() {
  const sent = [];
  return { sent, transport: { sendMail: async (msg) => { sent.push(msg); return { messageId: `m${sent.length}` }; } } };
}

async function dueDigest(rows) {
  const f = await freshMediaDb("media-digest-to");
  fixtures.push(f);
  const source = await seedSource(f.db, { name: "Feed", url: "https://example.test/feed" });
  await seedArticle(f.db, { source_id: source, title: "A story", pub_date: "2026-11-29T10:00:00Z", url: "https://example.test/a" });
  for (const email of rows) {
    await f.db.execute({
      sql: "INSERT INTO media_digest_preferences (schedule, email, enabled, last_sent) VALUES ('daily_morning', ?, 1, NULL)",
      args: [email],
    });
  }
  return f;
}

test("the digest goes to the owner's address from the environment, never to an address a row holds", async () => {
  process.env.CROW_MEDIA_DIGEST_TO = OWNER;
  const f = await dueDigest([OTHER]);
  const r = recorder();
  await checkAndSendDigests(f.db, { transport: r.transport, now: MONDAY_8AM });
  assert.deepEqual(r.sent.map((m) => m.to), [OWNER]);
});

test("with no owner address in the environment nothing is sent, whatever a row says", async () => {
  const f = await dueDigest([OTHER]);
  const r = recorder();
  await checkAndSendDigests(f.db, { transport: r.transport, now: MONDAY_8AM });
  assert.deepEqual(r.sent, []);
});

test("extra digest rows do not multiply the email: one send per due digest", async () => {
  process.env.CROW_MEDIA_DIGEST_TO = OWNER;
  const f = await dueDigest([OTHER, "third@example.test", null]);
  const r = recorder();
  await checkAndSendDigests(f.db, { transport: r.transport, now: MONDAY_8AM });
  assert.deepEqual(r.sent.map((m) => m.to), [OWNER]);
});

async function callSettings(f, args) {
  const server = createMediaServer(f.dbPath);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    return await client.callTool({ name: "crow_media_digest_settings", arguments: args });
  } finally {
    await client.close();
  }
}

test("crow_media_digest_settings refuses to set a recipient and writes nothing", async () => {
  const f = await freshMediaDb("media-digest-tool");
  fixtures.push(f);
  const res = await callSettings(f, { email: OTHER, enabled: true });
  assert.equal(res.isError, true, JSON.stringify(res));
  assert.match(res.content[0].text, /CROW_MEDIA_DIGEST_TO/);
  const { rows } = await f.db.execute("SELECT * FROM media_digest_preferences");
  assert.equal(rows.length, 0, "a refused call writes no row");
});

test("crow_media_digest_settings still sets the schedule and reports the recipient from the environment", async () => {
  process.env.CROW_MEDIA_DIGEST_TO = OWNER;
  const f = await freshMediaDb("media-digest-tool-ok");
  fixtures.push(f);
  const res = await callSettings(f, { schedule: "weekly", enabled: true });
  assert.notEqual(res.isError, true, JSON.stringify(res));
  assert.match(res.content[0].text, /Schedule: weekly/);
  assert.match(res.content[0].text, new RegExp(`Recipient: ${OWNER}`));
});

test("the panel has no recipient field to post and its save writes no address", () => {
  const panel = readFileSync(join(REPO, "bundles/media/panel/media.js"), "utf8");
  assert.doesNotMatch(panel, /name="digest_email"/);
  assert.doesNotMatch(panel, /SET email = \?/);
  assert.doesNotMatch(panel, /INSERT INTO media_digest_preferences \(email/);
});
