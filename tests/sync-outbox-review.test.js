/**
 * F1 §2.5 — OWNER REVIEW of HELD (unsealed) sync changes: the Fix-it card and
 * `scripts/cli/sync-outbox-review.mjs`.
 *
 * A held row is an outbox row with no `outbox_mac` (or one verifying only under an old key). It is
 * never sent and never purged unseen: it waits for the owner. What is pinned here:
 *
 *   - "send anyway" reads the row ONCE, compares the digest `D` the owner was SHOWN, and seals
 *     exactly those bytes with a fresh lamport, a new `entry_uuid` and `author = "owner-approved"`;
 *   - `D` binds the WHOLE reviewed tuple (table_name, op, row_json): a row whose payload, table or
 *     op changed after the card rendered has a different `D`, is refused, and is post-window;
 *   - a stale `D` (a row edited after the card rendered) is refused and nothing is sealed;
 *   - DISCARD deletes only the row: a held row's `entry_uuid` is bot-chosen, so a discard never
 *     refuses the ledger entry it names (a bot must not be able to suppress the owner's queue);
 *   - the S27 refusals: memories update/delete and every erase are never sent;
 *   - the id bound (N5): an out-of-range id in ANY of the five integer-id tables is refused;
 *   - the author is always shown as "unknown (unsealed)", never the row's own `author` column;
 *   - every displayed value is escaped (a raw ESC and a `</script>` in the payload never reach the
 *     page as themselves), and the payload is shown only inside a collapsed `details`;
 *   - the two held classes come from the host ledger's `window_set` (the deploy-window snapshot),
 *     and a row edited after the close drops to post-window;
 *   - the action route refuses a relayed socket, a Funnel request and a request with no owner
 *     session, exactly as `/dashboard` does;
 *   - a 10 000-row flood is bounded (listing capped, groups counted) and `--close-window` refuses
 *     past 5000 with the rev-5 message.
 *
 * Own scratch CROW_HOME / data dir / db; never the real ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../servers/db.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { insertSealed, outboxLedgerStateSealed, verifyOutboxRowSealed } from "../servers/shared/sync-outbox-seam.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import * as review from "../servers/shared/sync-outbox-review.js";
import detector, { SOURCE as REVIEW_SOURCE, AUTHOR_KEY } from "../servers/gateway/fix-it/detectors/sync-outbox-held.js";
import { BOOT_CHECK_DETECTORS, fixItCardModels, handleFixItAction } from "../servers/gateway/fix-it/index.js";
import * as fixitStore from "../servers/shared/fix-it/store.js";
import { t } from "../servers/gateway/dashboard/shared/i18n.js";
import * as cli from "../scripts/cli/sync-outbox-review.mjs";

const REPO = join(import.meta.dirname, "..");

// The five integer-id tables start LOW here, so an id of 5000 is out of range and an id of 5 is in it.
const sealed = await installSealedOutbox({
  label: "sync-outbox-review",
  seedDefaults: false,
  highWater: { memories: 100, research_notes: 100, shared_items: 100, relay_config: 100, glasses_note_sessions: 100 },
});

let dir;
let db;
let dbPath;

const OWNER_REQ = () => ({
  socket: { remoteAddress: "100.64.20.5" },
  headers: {},
  query: {},
  dashboardSession: "a-live-owner-session",
  body: {},
});
const RELAYED_REQ = () => ({ ...OWNER_REQ(), socket: { remoteAddress: "127.0.77.1" } });
const FUNNEL_REQ = () => ({ ...OWNER_REQ(), headers: { "tailscale-funnel-request": "?1" } });
const ANON_REQ = () => { const r = OWNER_REQ(); delete r.dashboardSession; return r; };

function fakeRes() {
  const out = { url: null };
  out.redirectAfterPost = (url) => { out.url = url; };
  out.redirect = (url) => { out.url = url; };
  return out;
}

/** A raw INSERT into sync_outbox: exactly what a bot with crow.db write access does. */
async function insertHeld({ table = "memories", op = "insert", rowJson, lamport = 3 } = {}) {
  const { rows } = await db.execute({
    sql: `INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts, author)
          VALUES (?, ?, ?, ?, 'bot:hank') RETURNING id`,
    args: [table, op, rowJson, lamport],
  });
  return Number(rows[0].id);
}

/**
 * `D` as the review computes it: sha256 over the WHOLE reviewed tuple (table, op, row_json). The
 * payload alone is not enough — `table_name` and `op` are bot-writable columns too.
 */
const digestOf = (rowJson, { table = "memories", op = "insert" } = {}) =>
  review.heldDigest({ table_name: table, op, row_json: rowJson });

const outboxRows = async () =>
  (await db.execute("SELECT * FROM sync_outbox ORDER BY id")).rows;

const sealedRows = async () =>
  (await db.execute("SELECT * FROM sync_outbox WHERE outbox_mac IS NOT NULL ORDER BY id")).rows;

const heldIds = async () =>
  (await db.execute("SELECT id FROM sync_outbox WHERE outbox_mac IS NULL AND refused_at IS NULL ORDER BY id"))
    .rows.map((r) => Number(r.id));

async function clearOutbox() {
  await db.execute("DELETE FROM sync_outbox");
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "crow-sync-outbox-review-db-"));
  dbPath = join(dir, "crow.db");
  // The instance env a CLI run carries: one Crow home (the sealed one), one data dir, one crow.db.
  process.env.CROW_DATA_DIR = dir;
  process.env.CROW_DB_PATH = dbPath;
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: dbPath },
    cwd: REPO,
    stdio: "pipe",
  });
  db = createDbClient(dbPath);
  await ensureSyncTables(db);
});

after(() => {
  try { db?.close(); } catch { /* closed */ }
  delete process.env.CROW_DATA_DIR;
  delete process.env.CROW_DB_PATH;
  sealed.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

// ── send anyway: the digest decides ───────────────────────────────────────────────────────────

test("a stale digest is refused and nothing is sealed; the matching digest seals exactly those bytes", async () => {
  await clearOutbox();
  // Deliberately NOT the JSON.stringify shape (spaces, key order): the bytes the owner reviewed are
  // the bytes that must be sealed, not a re-serialisation of them.
  const rowJson = '{"id": 5, "content": "hello there", "category": "general"}';
  const id = await insertHeld({ rowJson });
  const digest = digestOf(rowJson);

  const stale = await review.sendHeldRow(db, { id, digest: "0".repeat(64) });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "digest-stale");
  assert.equal((await sealedRows()).length, 0, "a stale digest seals nothing");
  assert.deepEqual(await heldIds(), [id], "and the held row is still there");

  const sent = await review.sendHeldRow(db, { id, digest });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const rows = await sealedRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].row_json, rowJson, "the very bytes reviewed were sealed");
  assert.equal(rows[0].author, "owner-approved");
  assert.equal(rows[0].table_name, "memories");
  assert.equal(rows[0].op, "insert");
  assert.equal(verifyOutboxRowSealed(rows[0]).ok, true, "the sealed row verifies");
  assert.deepEqual(await heldIds(), [], "the held row is gone");
  const [held] = await outboxRows();
  assert.equal(held.outbox_mac !== null, true);
});

test("a row edited after the card rendered has a new digest, so the old one is refused", async () => {
  await clearOutbox();
  const rowJson = '{"id": 6, "content": "as shown"}';
  const id = await insertHeld({ rowJson });
  const shownDigest = digestOf(rowJson);
  await db.execute({ sql: "UPDATE sync_outbox SET row_json = ? WHERE id = ?", args: ['{"id": 6, "content": "swapped"}', id] });
  const r = await review.sendHeldRow(db, { id, digest: shownDigest });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "digest-stale");
  assert.equal((await sealedRows()).length, 0);
});

test("the digest binds the WHOLE reviewed tuple: a changed table or op is stale and post-window", async () => {
  await clearOutbox();
  const reviewedJson = '{"id": 5, "content": "reviewed once"}';
  const tableRow = await insertHeld({ table: "research_notes", op: "insert", rowJson: reviewedJson });
  const opRow = await insertHeld({ table: "research_notes", op: "insert", rowJson: reviewedJson });
  const sameRow = await insertHeld({ table: "research_notes", op: "insert", rowJson: reviewedJson });
  // The owner reviews all three through a card/`--list`, and the deploy window is closed.
  const reviewed = digestOf(reviewedJson, { table: "research_notes", op: "insert" });
  const shown = await cli.showHeld({ dbFile: dbPath, id: tableRow });
  assert.equal(shown.ok, true, JSON.stringify(shown));
  assert.equal(shown.digest, reviewed, "the CLI's D is the tuple digest the card shows");
  const closed = await review.closeWindow(db);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.count, 3);

  // A bot keeps the payload but repoints the row at another table: the same bytes, another change.
  await db.execute({ sql: "UPDATE sync_outbox SET table_name = ? WHERE id = ?", args: ["dashboard_settings", tableRow] });
  // …and, on a second row, at another operation.
  await db.execute({ sql: "UPDATE sync_outbox SET op = ? WHERE id = ?", args: ["update", opRow] });

  const listing = await review.listHeldChanges(db);
  assert.equal(listing.ok, true, JSON.stringify(listing));
  const byId = new Map(listing.rows.map((r) => [r.id, r]));
  assert.notEqual(byId.get(tableRow).digest, reviewed, "the digest moves with the table name");
  assert.notEqual(byId.get(opRow).digest, reviewed, "the digest moves with the op");
  assert.equal(byId.get(tableRow).klass, review.CLASS_POST, "a row whose table changed is not the reviewed one");
  assert.equal(byId.get(opRow).klass, review.CLASS_POST, "a row whose op changed is not the reviewed one");

  for (const [label, id] of [["table", tableRow], ["op", opRow]]) {
    const refused = await review.sendHeldRow(db, { id, digest: reviewed });
    assert.equal(refused.ok, false, `${label}: the reviewed digest no longer names this row`);
    assert.equal(refused.reason, "digest-stale", label);
    const fromCli = await cli.sendHeld({ dbFile: dbPath, id, digest: reviewed });
    assert.equal(fromCli.ok, false, `${label}: the CLI refuses it too`);
    assert.match(fromCli.message, /digest/);
  }
  assert.equal((await sealedRows()).length, 0, "nothing was sealed for either altered row");
  assert.deepEqual(await heldIds(), [tableRow, opRow, sameRow], "all three stay held");

  // The row nobody touched still sends, with the digest the owner reviewed.
  const sent = await review.sendHeldRow(db, { id: sameRow, digest: reviewed });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal((await sealedRows())[0].row_json, reviewedJson);
});

test("the lamport is FRESH (the held row's is never trusted) and a new entry_uuid is minted", async () => {
  await clearOutbox();
  // A bot writes a lamport of 1 on a row that never went through the counter.
  const id = await insertHeld({ rowJson: '{"id": 7, "content": "old stamp"}', lamport: 1 });
  const digest = (await review.readHeldRow(db, id)).digest;
  const r = await review.sendHeldRow(db, { id, digest });
  assert.equal(r.ok, true, JSON.stringify(r));
  const [row] = await sealedRows();
  assert.ok(Number(row.lamport_ts) > 1, `a fresh lamport, not the held row's (got ${row.lamport_ts})`);
  assert.equal(Number(row.lamport_ts), Number(r.lamport));
  assert.ok(typeof row.entry_uuid === "string" && /^[0-9a-f]{32}$/.test(row.entry_uuid));
  assert.equal(row.outbox_generation, r.generation);
  const ledger = outboxLedgerStateSealed();
  assert.equal(ledger.ok, true);
  assert.equal(ledger.entries[row.entry_uuid].state, "queued");
  assert.equal(ledger.entries[row.entry_uuid].author, "owner-approved");
});

// ── S27 and the id bound (N5) ────────────────────────────────────────────────────────────────

test("S27: memories update, memories delete and every erase are never sent", async () => {
  await clearOutbox();
  const cases = [
    { table: "memories", op: "update", rowJson: '{"id": 5, "content": "edited"}' },
    { table: "memories", op: "delete", rowJson: '{"id": 5}' },
    { table: "dashboard_settings", op: "erase", rowJson: '{"key": "language"}' },
    { table: "research_notes", op: "erase", rowJson: '{"id": 5}' },
  ];
  for (const c of cases) {
    const id = await insertHeld(c);
    const digest = digestOf(c.rowJson, { table: c.table, op: c.op });
    const r = await review.sendHeldRow(db, { id, digest });
    assert.equal(r.ok, false, `${c.table} ${c.op} must not be sent`);
    assert.equal(r.reason, "never-sends");
    assert.ok((await heldIds()).includes(id), `${c.table} ${c.op} stays held`);
  }
  assert.equal((await sealedRows()).length, 0);
});

test("N5: an out-of-range id in each of the five integer-id tables is refused; an in-range one is sent", async () => {
  await clearOutbox();
  for (const table of review.SYNC_ID_TABLES) {
    const outJson = `{"id": 5000, "content": "poison ${table}"}`;
    const outId = await insertHeld({ table, rowJson: outJson });
    const refused = await review.sendHeldRow(db, { id: outId, digest: digestOf(outJson, { table }) });
    assert.equal(refused.ok, false, table);
    assert.equal(refused.reason, "id-range", table);
    assert.ok((await heldIds()).includes(outId), `${table}: still held`);
  }
  assert.equal((await sealedRows()).length, 0, "no out-of-range id ever left");

  // The owner's own row, inside the window, goes.
  const okJson = '{"id": 5, "content": "mine"}';
  const okId = await insertHeld({ table: "research_notes", rowJson: okJson });
  const sent = await review.sendHeldRow(db, { id: okId, digest: digestOf(okJson, { table: "research_notes" }) });
  assert.equal(sent.ok, true, JSON.stringify(sent));
});

test("a payload that is not a JSON object is refused, and so is a row that is not held", async () => {
  await clearOutbox();
  const id = await insertHeld({ rowJson: "{not json" });
  const r = await review.sendHeldRow(db, { id, digest: digestOf("{not json") });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "row-json");
  const missing = await review.sendHeldRow(db, { id: 999999, digest: "a".repeat(64) });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not-held");
});

// ── the card: the author, the escaping, the payload on request ───────────────────────────────

function nastyPayload() {
  // A raw ESC (terminal escape), a script tag (HTML) and a bidi override, all bot-written.
  return '{"id": 9, "content": "\u001b[31mPAYLOADMARK-7f3</script><b>x</b>\u202e", "category": "general"}';
}

async function renderCards({ lang = "en", query = {} } = {}) {
  const req = { ...OWNER_REQ(), query };
  const store = {
    db,
    upsertItem: (item) => fixitStore.upsertItem(db, item),
    resolveByKey: (source, key) => fixitStore.resolveByKey(db, source, key),
    markResolved: (id) => fixitStore.markResolved(db, id),
    listBySource: (source) => fixitStore.listBySource(db, source),
  };
  await detector.check(store, { db });
  const models = await fixItCardModels(db, { lang, req });
  return { models, html: models.map((m) => m.html || "").join("\n") };
}

test("the detector is a boot check and its card is registered under its own source", () => {
  assert.ok(BOOT_CHECK_DETECTORS.includes(detector), "the held-review card runs on the boot pass");
  assert.equal(detector.source, REVIEW_SOURCE);
  assert.deepEqual(detector.events, []);
});

test("the author is always shown as 'unknown (unsealed)' — the row's own author column never renders", async () => {
  await clearOutbox();
  await insertHeld({ rowJson: '{"id": 5, "content": "mine"}' });
  const { html } = await renderCards();
  assert.ok(html.includes(t("syncOutbox.authorUnknown", "en")), "the fixed label is shown");
  assert.equal(html.includes("hank"), false, "the row's own author value never reaches the page");
  assert.equal(review.authorLabel("en"), t("syncOutbox.authorUnknown", "en"));
  assert.equal(AUTHOR_KEY, "syncOutbox.authorUnknown");
});

test("every displayed value is escaped, and the payload is behind a collapsed details", async () => {
  await clearOutbox();
  await insertHeld({ rowJson: nastyPayload() });
  const { html } = await renderCards();
  assert.equal(html.includes("\u001b"), false, "no raw ESC reaches the page");
  assert.ok(html.includes("\\u001b"), "the ESC is shown as a visible escape");
  assert.equal(html.includes("</script>"), false, "the script tag is HTML-escaped");
  assert.ok(html.includes("&lt;/script&gt;"));
  assert.equal(html.includes("\u202e"), false, "no raw bidi override");
  assert.match(html, /<details[^>]*>\s*<summary>[^<]*<\/summary>/, "the payload is only shown on request");
  const detailsAt = html.indexOf("<details");
  const detailsEnd = html.indexOf("</details>");
  const markerAt = html.indexOf("PAYLOADMARK-7f3");
  assert.ok(detailsAt >= 0 && markerAt > detailsAt && markerAt < detailsEnd, "the payload sits INSIDE the collapsed details");
});

test("the card carries the digest D of the row as rendered, so the owner can send exactly those bytes", async () => {
  await clearOutbox();
  const rowJson = '{"id": 5, "content": "with a digest"}';
  const id = await insertHeld({ rowJson });
  const { html } = await renderCards();
  assert.ok(html.includes(digestOf(rowJson)), "the page shows D");
  // …and that digest is what the action takes.
  const req = OWNER_REQ();
  req.body = { action: "sync-outbox", op: "send", id: String(id), digest: digestOf(rowJson), return: "nest" };
  const res = fakeRes();
  await handleFixItAction(req, res, { db });
  assert.match(String(res.url), /flash=fixit_sync_sent/);
  assert.equal((await sealedRows())[0].row_json, rowJson);
});

// ── the classes: the deploy-window snapshot ──────────────────────────────────────────────────

test("window_set membership decides the class, and an edited row drops to post-window", async () => {
  await clearOutbox();
  const before = '{"id": 5, "content": "before the close"}';
  const edited = '{"id": 6, "content": "edited after the close"}';
  const idBefore = await insertHeld({ rowJson: before });
  const idEdited = await insertHeld({ rowJson: edited });
  const closed = await review.closeWindow(db);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.count, 2);

  // A bot edits one of the snapshotted rows after the window closed.
  await db.execute({ sql: "UPDATE sync_outbox SET row_json = ? WHERE id = ?", args: ['{"id": 6, "content": "swapped"}', idEdited] });
  // …and a new row arrives (new code seals; old code does not).
  const idNew = await insertHeld({ rowJson: '{"id": 7, "content": "after the close"}' });

  const listing = await review.listHeldChanges(db);
  assert.equal(listing.ok, true, JSON.stringify(listing));
  const byId = new Map(listing.rows.map((r) => [r.id, r]));
  assert.equal(byId.get(idBefore).klass, review.CLASS_DEPLOY);
  assert.equal(byId.get(idEdited).klass, review.CLASS_POST, "an edited row is not the reviewed one any more");
  assert.equal(byId.get(idNew).klass, review.CLASS_POST);

  const { html } = await renderCards();
  const deployAt = html.indexOf(t("syncOutbox.reviewTitleDeploy", "en"));
  const postAt = html.indexOf(t("syncOutbox.reviewTitlePost", "en"));
  assert.ok(deployAt >= 0, "the deploy-window card is there");
  assert.ok(postAt >= 0, "the post-window card is there");
  assert.ok(deployAt < postAt, "the deploy-window class is listed first");
  // The card must show D, so a row can be sent from the CLI too.
  assert.ok(html.includes(digestOf(before)));
});

test("groups are by (table, op) with counts, oldest first", async () => {
  await clearOutbox();
  for (let i = 0; i < 3; i += 1) await insertHeld({ table: "research_notes", op: "insert", rowJson: `{"id": ${5 + i}}` });
  await insertHeld({ table: "relay_config", op: "update", rowJson: '{"id": 5, "port": 1}' });
  const listing = await review.listHeldChanges(db);
  const keys = listing.groups.map((g) => `${g.table}:${g.op}:${g.klass}`);
  assert.deepEqual(keys, ["research_notes:insert:post-window", "relay_config:update:post-window"]);
  assert.deepEqual(listing.groups.map((g) => g.count), [3, 1]);
  assert.deepEqual(listing.groups[0].ids.slice(0, 3).length, 3);
});

test("the card pages: 25 held rows show 20 on page 1 and the rest on page 2", async () => {
  await clearOutbox();
  for (let i = 0; i < 25; i += 1) await insertHeld({ rowJson: `{"id": ${5 + i}, "content": "row ${i}"}` });
  const page1 = await renderCards();
  const page2 = await renderCards({ query: { held_page: "2" } });
  const countRows = (html) => (html.match(/data-sync-held-row=/g) || []).length;
  assert.equal(countRows(page1.html), review.REVIEW_PAGE_SIZE);
  assert.equal(countRows(page2.html), 5);
  assert.ok(page1.html.includes('data-sync-held-next'), "page 1 offers the next page");
});

// ── the action route: the gates ─────────────────────────────────────────────────────────────

test("the action refuses a relayed socket, a Funnel request and a request with no owner session", async () => {
  await clearOutbox();
  const rowJson = '{"id": 5, "content": "gated"}';
  const id = await insertHeld({ rowJson });
  const digest = digestOf(rowJson);
  for (const [label, makeReq] of [["relayed", RELAYED_REQ], ["funnel", FUNNEL_REQ], ["anonymous", ANON_REQ]]) {
    const req = makeReq();
    req.body = { action: "sync-outbox", op: "send", id: String(id), digest, return: "nest" };
    const res = fakeRes();
    await handleFixItAction(req, res, { db });
    assert.match(String(res.url), /flash=fixit_error/, `${label}: refused`);
    assert.equal((await sealedRows()).length, 0, `${label}: nothing sealed`);
    assert.deepEqual(await heldIds(), [id], `${label}: still held`);
  }
});

test("discard and discard-group delete the held rows, and send's refusals come back as their own flash", async () => {
  await clearOutbox();
  const a = await insertHeld({ table: "research_notes", op: "insert", rowJson: '{"id": 5}' });
  const b = await insertHeld({ table: "research_notes", op: "insert", rowJson: '{"id": 6}' });
  const settings = await insertHeld({ table: "dashboard_settings", op: "update", rowJson: '{"key": "language", "value": "es"}' });
  // S27: a memories update is never sent, whatever the owner says.
  const never = await insertHeld({ table: "memories", op: "update", rowJson: '{"id": 5, "content": "edited"}' });

  const cases = [
    [{ id: never, digest: digestOf('{"id": 5, "content": "edited"}', { table: "memories", op: "update" }) }, /flash=fixit_sync_refused_never/],
    [{ id: a, digest: "f".repeat(64) }, /flash=fixit_sync_refused_stale/],
    [{ id: a, digest: digestOf('{"id": 5000}', { table: "research_notes", op: "insert" }) }, /flash=fixit_sync_refused_stale/],
  ];
  for (const [body, expected] of cases) {
    const req = OWNER_REQ();
    req.body = { action: "sync-outbox", op: "send", return: "nest", ...body, id: String(body.id) };
    const res = fakeRes();
    await handleFixItAction(req, res, { db });
    assert.match(String(res.url), expected);
  }

  const discard = OWNER_REQ();
  discard.body = { action: "sync-outbox", op: "discard", id: String(a), return: "nest" };
  const res1 = fakeRes();
  await handleFixItAction(discard, res1, { db });
  assert.match(String(res1.url), /flash=fixit_sync_discarded/);
  assert.deepEqual(await heldIds(), [b, settings, never], "one row discarded");

  const group = OWNER_REQ();
  group.body = { action: "sync-outbox", op: "discard-group", table: "research_notes", opName: "insert", klass: "post-window", return: "nest" };
  const res2 = fakeRes();
  await handleFixItAction(group, res2, { db });
  assert.match(String(res2.url), /flash=fixit_sync_discarded/);
  assert.deepEqual(await heldIds(), [settings, never], "the whole group went");

  // An unknown op never falls through to a remedy.
  const bogus = OWNER_REQ();
  bogus.body = { action: "sync-outbox", op: "rm -rf", return: "nest" };
  const res3 = fakeRes();
  await handleFixItAction(bogus, res3, { db });
  assert.match(String(res3.url), /flash=fixit_error/);
});

// ── discard never touches the ledger ────────────────────────────────────────────────────────

test("discarding a held row never refuses the ledger entry its bot-chosen entry_uuid names", async () => {
  await clearOutbox();
  const ownerJson = '{"id": 5, "content": "the owner queued this"}';
  const makeQueued = (op) => insertSealed(db, {
    table: "research_notes",
    op,
    row: { id: 5, content: "the owner queued this" },
    rowJson: ownerJson,
    author: "owner",
  });
  const first = await makeQueued("insert");
  const second = await makeQueued("update");
  assert.equal(outboxLedgerStateSealed().entries[first.entryUuid].state, "queued");
  assert.equal(outboxLedgerStateSealed().entries[second.entryUuid].state, "queued");

  // The UNIQUE index over entry_uuid means the two rows cannot coexist, so the owner's own outbox
  // rows go and their ledger entries stay queued — exactly the orphan a planted held row would try
  // to make the owner's discard kill.
  await db.execute("DELETE FROM sync_outbox");
  const planted = await insertHeld({ table: "dashboard_settings", op: "update", rowJson: '{"key": "language", "value": "es"}' });
  const plantedToo = await insertHeld({ table: "dashboard_settings", op: "update", rowJson: '{"key": "theme", "value": "dark"}' });
  await db.execute({ sql: "UPDATE sync_outbox SET entry_uuid = ? WHERE id = ?", args: [first.entryUuid, planted] });
  await db.execute({ sql: "UPDATE sync_outbox SET entry_uuid = ? WHERE id = ?", args: [second.entryUuid, plantedToo] });

  // The owner discards one held row…
  const one = await review.discardHeldRow(db, planted);
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.equal(outboxLedgerStateSealed().entries[first.entryUuid].state, "queued",
    "the owner's queued entry is untouched by a discard");

  // …and then the whole group: still nothing in the ledger moves to refused.
  const group = await review.discardHeldGroup(db, { klass: review.CLASS_POST, table: "dashboard_settings", op: "update" });
  assert.equal(group.ok, true, JSON.stringify(group));
  assert.equal(group.count, 1);
  assert.deepEqual(await heldIds(), [], "both held rows are gone");
  const ledger = outboxLedgerStateSealed();
  assert.equal(ledger.ok, true);
  for (const entryUuid of [first.entryUuid, second.entryUuid]) {
    assert.equal(ledger.entries[entryUuid].state, "queued", "a discard never refuses a ledger entry");
    assert.equal(ledger.entries[entryUuid].reason, undefined, "nor writes a refusal reason on it");
  }
});

test("out-of-range send is refused with its own flash, and the row stays held", async () => {
  await clearOutbox();
  const rowJson = '{"id": 5000}';
  const id = await insertHeld({ table: "shared_items", rowJson });
  const req = OWNER_REQ();
  req.body = { action: "sync-outbox", op: "send", id: String(id), digest: digestOf(rowJson, { table: "shared_items" }), return: "nest" };
  const res = fakeRes();
  await handleFixItAction(req, res, { db });
  assert.match(String(res.url), /flash=fixit_sync_refused_id/);
  assert.deepEqual(await heldIds(), [id]);
});

// ── the CLI ─────────────────────────────────────────────────────────────────────────────────

test("the CLI lists, shows one in full, sends and discards", async () => {
  await clearOutbox();
  const rowJson = '{"id": 5, "content": "cli row"}';
  const id = await insertHeld({ rowJson });
  const digest = digestOf(rowJson);

  const listed = await cli.listHeld({ dbFile: dbPath });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const text = listed.lines.join("\n");
  assert.ok(text.includes(`#${id}`), "the row is listed");
  assert.ok(text.includes(digest), "--list prints the digest, so --send can name it");
  assert.ok(text.includes(t("syncOutbox.authorUnknown", "en")));

  const shown = await cli.showHeld({ dbFile: dbPath, id });
  assert.equal(shown.ok, true, JSON.stringify(shown));
  assert.ok(shown.lines.join("\n").includes("cli row"));

  const bogus = await cli.sendHeld({ dbFile: dbPath, id, digest: "0".repeat(64) });
  assert.equal(bogus.ok, false);
  assert.match(bogus.message, /digest/);

  const sent = await cli.sendHeld({ dbFile: dbPath, id, digest });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal((await sealedRows())[0].row_json, rowJson);

  const id2 = await insertHeld({ rowJson: '{"id": 6}' });
  const discarded = await cli.discardHeld({ dbFile: dbPath, id: id2 });
  assert.equal(discarded.ok, true, JSON.stringify(discarded));
  assert.deepEqual(await heldIds(), []);
});

test("the CLI shows a never-sent change with its reason, and discards a whole group", async () => {
  await clearOutbox();
  for (let i = 0; i < 2; i += 1) await insertHeld({ table: "relay_config", op: "update", rowJson: `{"id": ${5 + i}, "port": 1}` });
  const memories = await insertHeld({ table: "memories", op: "update", rowJson: '{"id": 5, "content": "edited"}' });

  const shown = await cli.showHeld({ dbFile: dbPath, id: memories });
  assert.equal(shown.ok, true, JSON.stringify(shown));
  assert.equal(shown.refusal, "never-sends");
  assert.match(shown.lines.join("\n"), /Crow will not send this one/);

  const group = await cli.discardGroupHeld({ dbFile: dbPath, group: "relay_config:update:post-window" });
  assert.equal(group.ok, true, JSON.stringify(group));
  assert.deepEqual(await heldIds(), [memories], "the group went, the memories row stayed");
  const missing = await cli.discardGroupHeld({ dbFile: dbPath, group: "relay_config:update" });
  assert.equal(missing.ok, false, "a malformed group key is refused");
  await clearOutbox();
});

test("the CLI refuses a crow.db that is not this Crow home's", async () => {
  const other = mkdtempSync(join(tmpdir(), "crow-sync-outbox-review-other-"));
  try {
    const foreign = join(other, "crow.db");
    execFileSync(process.execPath, ["scripts/init-db.js"], {
      env: { ...process.env, CROW_DATA_DIR: other, CROW_DB_PATH: foreign },
      cwd: REPO,
      stdio: "pipe",
    });
    const code = await cli.main(["--list"], { out: () => {}, err: () => {}, dbPath: foreign });
    assert.equal(code, 2, "a crow.db outside CROW_HOME is refused");
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test("--raise-hw shows MAX(id), seq and the blocked ids, and refuses past 2^40", async () => {
  await clearOutbox();
  const report = await cli.raiseHighWater({ dbFile: dbPath, table: "memories", value: 5000 });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.value, 5000);
  const text = report.lines.join("\n");
  assert.match(text, /max id/i);
  assert.match(text, /sequence/i);
  assert.match(text, /blocked/i);

  const tooBig = await cli.raiseHighWater({ dbFile: dbPath, table: "memories", value: 2 ** 40 + 1 });
  assert.equal(tooBig.ok, false);
  const unknown = await cli.raiseHighWater({ dbFile: dbPath, table: "blog_posts", value: 10 });
  assert.equal(unknown.ok, false);
  // never lowers
  const lower = await cli.raiseHighWater({ dbFile: dbPath, table: "memories", value: 10 });
  assert.equal(lower.ok, true);
  assert.equal(lower.value, 5000);
});

// ── a flood ─────────────────────────────────────────────────────────────────────────────────

test("a 10 000-row flood is bounded, and --close-window refuses past 5000 with the rev-5 message", async () => {
  await clearOutbox();
  await db.execute({
    sql: `INSERT INTO sync_outbox (table_name, op, row_json, lamport_ts)
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
          SELECT 'research_notes', 'insert', '{"id":' || i || '}', i FROM n`,
  });
  assert.equal((await heldIds()).length, 10000);

  const listing = await review.listHeldChanges(db);
  assert.equal(listing.ok, true, JSON.stringify({ reason: listing.reason }));
  assert.equal(listing.total, 10000);
  assert.equal(listing.capped, true, "the listing is capped");
  assert.equal(listing.rows.length, review.HELD_ROW_CAP, "…at the review cap");

  const closed = await review.closeWindow(db);
  assert.equal(closed.ok, false);
  assert.equal(closed.reason, "too-many");
  assert.equal(closed.count, 10000);
  const message = review.closeWindowMessage("en");
  assert.equal(message, t("syncOutbox.closeWindowTooMany", "en"));
  assert.match(message, /More than 5000 changes are waiting\./);

  const errLines = [];
  const code = await cli.main(["--close-window"], { out: () => {}, err: (s) => errLines.push(s), dbPath });
  assert.equal(code, 1, "the close refuses");
  assert.ok(errLines.join("").includes(message), "with the rev-5 message");

  const res = fakeRes();
  const page = await renderCards();
  assert.ok(page.html.length > 0, "the card still renders under a flood");
  assert.equal(res.url, null);
  await clearOutbox();
});