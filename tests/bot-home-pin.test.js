/**
 * T11 (F1 §3.3): the bot definition's home-project pin (`home_project_uuid`) and its boot converter.
 *
 * The door (T12) overwrites `project_uuid` on the wire with a uuid the OWNER vouched for, kept in the
 * verified definition. Nothing local can decide that uuid on its own: `memories.project_uuid`,
 * `project_spaces.uuid` and the project NAME are all bot-writable, so a bot could swap two projects'
 * uuids (and their names) before its rows ever left the box. Only the paired peers hold an
 * independent copy of what a uuid means, so the converter asks them (T10's client) before it pins:
 *
 *   - auto-pin ONLY when every peer in `secrets/peer-tokens.json` answered and none knows the uuid
 *     (or there are no peer entries at all);
 *   - any peer that KNOWS the uuid → an owner review card showing "on <peer> this uuid is '<name>'";
 *     agreeing names do NOT auto-pin (the local name is bot-writable), they only pre-tick the card;
 *   - a peer unreachable for 7 days → owner review ("could not ask <peer>"), and a bad signature
 *     counts as unreachable;
 *   - an unverified definition is skipped, never written.
 *
 * The pin is written ONLY by an owner save (the wizard, the Bot Builder save when the project
 * changes) and by the converter through `writeBotDef` — never by a paired peer, and a History
 * restore leaves it live (it is not in `BOT_DEFINITION_KEYS`). `pinMatchesProject(def, db)` is the
 * pure helper the door (T12) calls: a pin that disagrees with the definition's `project_id` is
 * refused there.
 *
 * Own scratch CROW_HOME / data dir / crow.db per test; never the real ~/.crow, and no peer is ever
 * dialled (the lookup answer is injected, as T10's own test covers the wire).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDbClient } from "../servers/db.js";
import { readVerifiedBotDef, writeBotDef } from "../servers/shared/bot-def-store.js";
import { writeBotDefEraState } from "../servers/shared/bot-def-mac.js";
import { forgetTokenMacKey } from "../servers/shared/token-mac.js";
import {
  HOME_PROJECT_UUID_KEY, PEER_UNREACHABLE_REVIEW_MS, homePinOf, pinMatchesProject,
  readHomePinState,
} from "../servers/shared/bot-home-pin.js";
import { runBotHomePinPass } from "../servers/gateway/boot/bot-home-pin.js";
import detector, {
  HOME_PIN_ACTION, SOURCE, HOME_PIN_SOURCE, botHomePinCardModel,
} from "../servers/gateway/fix-it/detectors/bot-home-pin.js";
import { applyPeerPatch, PATCHABLE_FIELDS } from "../servers/gateway/bot-federation.js";
import { handleFixItAction, renderFixItCards } from "../servers/gateway/fix-it/index.js";
import * as fixitStore from "../servers/shared/fix-it/store.js";
import * as creds from "../servers/shared/peer-credentials.js";
import { BOT_DEFINITION_KEYS } from "../servers/shared/history/covered.js";
import { t, fill } from "../servers/gateway/dashboard/shared/i18n.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const U_A = "11111111111111111111111111111111";
const U_B = "22222222222222222222222222222222";
const PEER = "inst-bravo-0002";

const roots = [];
const SAVED = {};
for (const key of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"]) SAVED[key] = process.env[key];
after(() => {
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A fresh scratch instance with the REAL schema (init-db), every in-process cache forgotten. */
function scratch() {
  const home = mkdtempSync(join(tmpdir(), "crow-bot-home-pin-"));
  roots.push(home);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = dataDir;
  process.env.CROW_DB_PATH = join(dataDir, "crow.db");
  forgetTokenMacKey();
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: process.env, cwd: ROOT, stdio: "pipe", timeout: 120_000,
  });
  const db = createDbClient(process.env.CROW_DB_PATH);
  writeBotDefEraState("converted");
  return {
    home,
    db,
    close: () => { try { db.close(); } catch { /* closed */ } },
  };
}

/** One project row, with the uuid the pin must name. */
async function createProject(db, { uuid, name, status = "active", archivedAt = null }) {
  const { rows } = await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status, archived_at) VALUES (?,?,?,?,?) RETURNING id",
    args: [uuid, `slug-${uuid.slice(0, 6)}`, name, status, archivedAt],
  });
  return Number(rows[0].id);
}

const DEF = { system_prompt: "help", models: { default: "prov/m1" }, tools: { crow_mcp: ["crow-memory"] } };

async function createBot(db, botId, { projectId = null, definition = DEF, enabled = 1 } = {}) {
  const r = await writeBotDef(db, {
    bot_id: botId, display_name: botId, definition, enabled, project_id: projectId, mode: "insert",
  });
  assert.equal(r.rowsAffected, 1);
}

const rowOf = async (db, botId) =>
  (await db.execute({ sql: "SELECT * FROM pi_bot_defs WHERE bot_id=?", args: [botId] })).rows[0] || null;
const defOf = async (db, botId) => JSON.parse((await rowOf(db, botId)).definition);

/** Register a paired peer in `secrets/peer-tokens.json` (the ONLY peer set the converter asks). */
function addPeer(id = PEER, { origin = "http://127.0.0.1:9", key = "ab".repeat(32) } = {}) {
  creds.setPeerCreds(id, { signing_key: key });
  assert.equal(creds.pinPeerOrigin(id, origin), true);
}

/** The instance name a peer row carries (DISPLAY ONLY: the card escapes it, nothing decides on it). */
async function namePeer(db, id, name) {
  await db.execute({
    sql: "INSERT OR REPLACE INTO crow_instances (id, name, crow_id) VALUES (?,?,?)",
    args: [id, name, `crow-${id}`],
  });
}

/**
 * An injected T10 answer: `answers` maps peerId → `{ [uuid]: { name } }` (a name means "this peer
 * knows the uuid"), `unreachable` lists peers that could not be asked (with a reason).
 */
function lookupAnswer({ peers = [], answers = {}, unreachable = [] } = {}) {
  const calls = [];
  const fn = async (uuids) => {
    calls.push([...uuids]);
    return {
      peers: [
        ...peers.map((id) => ({ peer_id: id, ok: true })),
        ...unreachable.map((entry) => ({ peer_id: entry.peer_id, ok: false, reason: entry.reason || "unreachable" })),
      ],
      unreachable: unreachable.map((entry) => entry.peer_id),
      everyPeerAnswered: unreachable.length === 0,
      results: uuids.map((uuid) => ({
        uuid,
        peers: peers.map((id) => {
          const hit = (answers[id] || {})[uuid];
          return { peer_id: id, known: !!hit, name: hit ? hit.name : null, archived: !!(hit && hit.archived) };
        }),
      })),
    };
  };
  fn.calls = calls;
  return fn;
}

const cards = async (db) => fixitStore.listBySource(db, SOURCE);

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

// ─── the key itself ─────────────────────────────────────────────────────────────────────────────

test("the key is not a history-captured or peer-patchable field, and a permitted peer patch keeps it", () => {
  assert.equal(HOME_PROJECT_UUID_KEY, "home_project_uuid");
  assert.ok(!BOT_DEFINITION_KEYS.includes(HOME_PROJECT_UUID_KEY),
    "not in BOT_DEFINITION_KEYS: a History restore leaves it as it is live (the contain_net rule)");
  assert.ok(!PATCHABLE_FIELDS.includes(HOME_PROJECT_UUID_KEY), "a paired peer can never set the pin");
  assert.throws(() => applyPeerPatch({ system_prompt: "x" }, { home_project_uuid: U_A }), /not patchable/);
  assert.throws(() => applyPeerPatch({ system_prompt: "x", home_project_uuid: U_A }, { home_project_uuid: U_B }), /not patchable/);
  // A permitted patch leaves the owner's pin exactly as it was.
  assert.equal(applyPeerPatch({ system_prompt: "x", home_project_uuid: U_A }, { system_prompt: "y" }).home_project_uuid, U_A);
});

test("homePinOf accepts only a well-formed uuid (a malformed value is no pin at all)", () => {
  assert.equal(homePinOf({ home_project_uuid: U_A }), U_A);
  assert.equal(homePinOf({ home_project_uuid: U_A.toUpperCase() }), U_A, "normalised to lowercase");
  for (const bad of [undefined, null, "", "not-a-uuid", "1".repeat(31), "1".repeat(33), 42, {}, [U_A]]) {
    assert.equal(homePinOf({ home_project_uuid: bad }), null, JSON.stringify(bad));
  }
  assert.equal(homePinOf(null), null);
});

test("pinMatchesProject: a pin that disagrees with the def's project_id is refused (the door's T12 rule)", async () => {
  const s = scratch();
  try {
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    const b = await createProject(s.db, { uuid: U_B, name: "Pine" });

    assert.deepEqual(await pinMatchesProject({ project_id: a, def: { home_project_uuid: U_A } }, s.db),
      { ok: true, reason: "ok", pin: U_A, current: U_A });
    // A bare definition carrying its own project_id is accepted too (the wizard's shape).
    assert.equal((await pinMatchesProject({ project_id: a, home_project_uuid: U_A }, s.db)).ok, true);
    // …and so is the verified read (`readVerifiedBotDef`'s answer) and a raw pi_bot_defs row.
    assert.equal((await pinMatchesProject({ def: { home_project_uuid: U_A }, row: { project_id: a } }, s.db)).ok, true);
    assert.equal((await pinMatchesProject({
      definition: JSON.stringify({ home_project_uuid: U_A }), project_id: a,
    }, s.db)).ok, true);

    const swapped = await pinMatchesProject({ project_id: a, def: { home_project_uuid: U_B } }, s.db);
    assert.equal(swapped.ok, false);
    assert.equal(swapped.reason, "mismatch", "the swapped uuid (project B's) is not project A's");

    assert.equal((await pinMatchesProject({ project_id: a, def: {} }, s.db)).reason, "no-pin");
    assert.equal((await pinMatchesProject({ project_id: null, def: { home_project_uuid: U_A } }, s.db)).reason, "no-project");
    assert.equal((await pinMatchesProject({ project_id: 9999, def: { home_project_uuid: U_A } }, s.db)).reason, "project-missing");

    // A uuid swapped locally BETWEEN two projects is still caught: the def names project A, whose
    // uuid is now B's, and the pin (A's old uuid) no longer matches.
    await s.db.execute({ sql: "UPDATE project_spaces SET uuid=? WHERE id=?", args: ["33333333333333333333333333333333", a] });
    await s.db.execute({ sql: "UPDATE project_spaces SET uuid=? WHERE id=?", args: [U_A, b] });
    const swappedLocally = await pinMatchesProject({ project_id: a, def: { home_project_uuid: U_A } }, s.db);
    assert.equal(swappedLocally.ok, false);
    assert.equal(swappedLocally.reason, "mismatch");
  } finally { s.close(); }
});

// ─── the converter: auto-pin ───────────────────────────────────────────────────────────────────

test("every peer answered unknown → the converter auto-pins the project's uuid, sealed and verified", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });

    const lookup = lookupAnswer({ peers: [PEER] });
    const out = await runBotHomePinPass({ db: s.db, lookup, now: Date.UTC(2026, 0, 1) });
    assert.deepEqual(out.pinned, ["helper"], JSON.stringify(out));
    assert.deepEqual(out.reviewBots, []);
    assert.deepEqual(lookup.calls, [[U_A]], "the peers were asked about exactly the candidate uuid");

    const def = await defOf(s.db, "helper");
    assert.equal(def[HOME_PROJECT_UUID_KEY], U_A);
    const verified = await readVerifiedBotDef(s.db, "helper");
    assert.equal(verified.ok, true, "the pin was written through writeBotDef, so the row still verifies");
    assert.equal((await pinMatchesProject({ project_id: project, def }, s.db)).ok, true);
    assert.deepEqual(await cards(s.db), [], "an auto-pin raises no card");
    assert.deepEqual(readHomePinState().review, {});
  } finally { s.close(); }
});

test("no entries in peer-tokens.json at all → auto-pin (the drain has nothing it can deliver to)", async () => {
  const s = scratch();
  try {
    const project = await createProject(s.db, { uuid: U_B, name: "Pine" });
    await createBot(s.db, "helper", { projectId: project });

    const out = await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 1) });
    assert.deepEqual(out.pinned, ["helper"], JSON.stringify(out));
    assert.equal((await defOf(s.db, "helper"))[HOME_PROJECT_UUID_KEY], U_B);
  } finally { s.close(); }
});

test("a bot without a project, a disabled bot and an already-pinned bot are left alone", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "no-project");
    await createBot(s.db, "off", { projectId: project, enabled: 0 });
    await createBot(s.db, "done", { projectId: project, definition: { ...DEF, home_project_uuid: U_A } });

    const lookup = lookupAnswer({ peers: [PEER] });
    const out = await runBotHomePinPass({ db: s.db, lookup, now: Date.UTC(2026, 0, 1) });
    assert.deepEqual(out.pinned, []);
    assert.deepEqual(out.reviewBots, []);
    assert.deepEqual(lookup.calls, [], "nothing needed deciding, so no peer was asked");
    assert.equal((await defOf(s.db, "no-project")).home_project_uuid, undefined);
    assert.equal((await defOf(s.db, "off")).home_project_uuid, undefined);
    assert.equal((await defOf(s.db, "done")).home_project_uuid, U_A);
  } finally { s.close(); }
});

// ─── the converter: owner review ──────────────────────────────────────────────────────────────

test("a peer that knows the uuid sends the pin to review, and the card shows the peer's name for it", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });

    const out = await runBotHomePinPass({
      db: s.db, now: Date.UTC(2026, 0, 1),
      lookup: lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Old Maple" } } } }),
    });
    assert.deepEqual(out.pinned, [], "a peer that knows it is never auto-pinned");
    assert.deepEqual(out.reviewBots, [{ bot_id: "helper", reason: "peer-knows" }], JSON.stringify(out));
    assert.equal((await defOf(s.db, "helper")).home_project_uuid, undefined);
    assert.equal(readHomePinState().review.helper.uuid, U_A);

    const [card] = await cards(s.db);
    assert.ok(card, "a review card is open");
    assert.equal(card.source, SOURCE);
    const model = await botHomePinCardModel(card, { lang: "en", req: OWNER_REQ(), db: s.db });
    assert.match(model.title, /helper/);
    assert.ok(
      model.html.includes(`On Bravo, this uuid is &#39;Old Maple&#39;.`),
      `the card says what that peer calls the uuid: ${model.html}`,
    );
    assert.ok(model.html.includes(U_A), "the uuid the owner is confirming is shown");
    assert.ok(model.html.includes("Maple"), "and the local project name");
    assert.match(model.html, /data-home-pin="helper"/);
  } finally { s.close(); }
});

test("agreeing names still go to review (a local relabel proves nothing): the card only pre-ticks the match", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });

    const out = await runBotHomePinPass({
      db: s.db, now: Date.UTC(2026, 0, 1),
      lookup: lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Maple" } } } }),
    });
    assert.deepEqual(out.pinned, [], "the names agreeing must NOT auto-pin");
    assert.deepEqual(out.reviewBots, [{ bot_id: "helper", reason: "peer-knows" }]);
    const state = readHomePinState();
    assert.equal(state.review.helper.names_match, true);

    const [card] = await cards(s.db);
    const model = await botHomePinCardModel(card, { lang: "en", req: OWNER_REQ(), db: s.db });
    assert.ok(model.html.includes(t("botHomePin.namesMatch", "en")), "the card pre-ticks the match");
  } finally { s.close(); }
});

test("a peer unreachable for 7 days goes to review; before that it just waits, and a peer that comes back auto-pins", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    const unreachable = () => lookupAnswer({ unreachable: [{ peer_id: PEER, reason: "unreachable" }] });

    const t0 = Date.UTC(2026, 0, 1);
    let out = await runBotHomePinPass({ db: s.db, now: t0, lookup: unreachable() });
    assert.deepEqual(out.pinned, []);
    assert.deepEqual(out.reviewBots, []);
    assert.deepEqual(out.waiting, ["helper"], JSON.stringify(out));
    assert.equal(readHomePinState().unreachable_since[PEER], t0, "the clock starts at the first failed ask");

    out = await runBotHomePinPass({ db: s.db, now: t0 + PEER_UNREACHABLE_REVIEW_MS - 60_000, lookup: unreachable() });
    assert.deepEqual(out.reviewBots, [], "one minute short of seven days is still waiting");
    assert.equal(readHomePinState().unreachable_since[PEER], t0, "the clock is not restarted by a retry");

    out = await runBotHomePinPass({ db: s.db, now: t0 + PEER_UNREACHABLE_REVIEW_MS + 60_000, lookup: unreachable() });
    assert.deepEqual(out.reviewBots, [{ bot_id: "helper", reason: "peer-unreachable" }], JSON.stringify(out));
    const [card] = await cards(s.db);
    const model = await botHomePinCardModel(card, { lang: "en", req: OWNER_REQ(), db: s.db });
    assert.ok(model.html.includes(fill(t("botHomePin.peerUnreachable", "en"), { peer: "Bravo" })), model.html);

    // A peer that answers again clears the clock: an all-unknown answer then auto-pins.
    const s2 = scratch();
    try {
      addPeer(PEER);
      const project2 = await createProject(s2.db, { uuid: U_B, name: "Pine" });
      await createBot(s2.db, "helper", { projectId: project2 });
      await runBotHomePinPass({ db: s2.db, now: t0, lookup: lookupAnswer({ unreachable: [{ peer_id: PEER }] }) });
      assert.ok(readHomePinState().unreachable_since[PEER]);
      const back = await runBotHomePinPass({ db: s2.db, now: t0 + 6 * 24 * 3600 * 1000, lookup: lookupAnswer({ peers: [PEER] }) });
      assert.deepEqual(back.pinned, ["helper"], "one all-unknown answer is enough to auto-pin");
      assert.equal(readHomePinState().unreachable_since[PEER], undefined, "the unreachable clock is cleared");
    } finally { s2.close(); }
  } finally { s.close(); }
});

test("a bad signature counts as unreachable, never as unknown", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    const bad = () => lookupAnswer({ unreachable: [{ peer_id: PEER, reason: "bad-signature" }] });

    const t0 = Date.UTC(2026, 0, 1);
    let out = await runBotHomePinPass({ db: s.db, now: t0, lookup: bad() });
    assert.deepEqual(out.pinned, [], "a response that fails its signature is never an auto-pin");
    assert.deepEqual(out.waiting, ["helper"]);
    out = await runBotHomePinPass({ db: s.db, now: t0 + PEER_UNREACHABLE_REVIEW_MS + 60_000, lookup: bad() });
    assert.deepEqual(out.reviewBots, [{ bot_id: "helper", reason: "peer-unreachable" }]);
  } finally { s.close(); }
});

test("an unverified definition is skipped: nothing is written and no card claims it can be pinned", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    // A contained bot widens its own definition: the row stops verifying.
    const tampered = JSON.stringify({ ...DEF, permission_policy: { bash: "allow" } });
    await s.db.execute({ sql: "UPDATE pi_bot_defs SET definition=? WHERE bot_id='helper'", args: [tampered] });
    assert.equal((await readVerifiedBotDef(s.db, "helper")).ok, false);

    const out = await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 1), lookup: lookupAnswer({ peers: [PEER] }) });
    assert.deepEqual(out.pinned, []);
    assert.deepEqual(out.skipped, ["helper"]);
    assert.equal((await rowOf(s.db, "helper")).definition, tampered, "the unverified row was not re-signed");
    assert.deepEqual(await cards(s.db), []);
  } finally { s.close(); }
});

test("an archived project, and a uuid another bot's home project already pins, go to the owner instead of auto-pinning", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const archived = await createProject(s.db, { uuid: U_A, name: "Old Maple", status: "archived", archivedAt: "2026-01-02T03:04:05Z" });
    await createBot(s.db, "helper", { projectId: archived });
    let out = await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 1), lookup: lookupAnswer({ peers: [PEER] }) });
    assert.deepEqual(out.reviewBots, [{ bot_id: "helper", reason: "project-archived" }], JSON.stringify(out));
    assert.equal((await defOf(s.db, "helper")).home_project_uuid, undefined);

    const s2 = scratch();
    try {
      addPeer(PEER);
      const a = await createProject(s2.db, { uuid: U_A, name: "Maple" });
      const b = await createProject(s2.db, { uuid: U_B, name: "Pine" });
      // "first" works in project A but its definition pins project B's uuid (a pin written earlier, or
      // swapped in crow.db). "second" works in project B: it must not take that uuid silently.
      await createBot(s2.db, "first", { projectId: a, definition: { ...DEF, home_project_uuid: U_B } });
      await createBot(s2.db, "second", { projectId: b });
      const answer = lookupAnswer({ peers: [PEER] });
      const out2 = await runBotHomePinPass({ db: s2.db, now: Date.UTC(2026, 0, 1), lookup: answer });
      assert.deepEqual(out2.pinned, [], "a uuid another bot's home project already pins is not reused silently");
      assert.deepEqual(out2.reviewBots, [{ bot_id: "second", reason: "uuid-used-elsewhere" }], JSON.stringify(out2));
    } finally { s2.close(); }
  } finally { s.close(); }
});

// ─── the card's two verbs ─────────────────────────────────────────────────────────────────────

test("Pin writes the pin through writeBotDef (and the row still verifies); Not now leaves it for later", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    await runBotHomePinPass({
      db: s.db, now: Date.UTC(2026, 0, 1),
      lookup: lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Old Maple" } } } }),
    });
    const [card] = await cards(s.db);

    const req = OWNER_REQ();
    req.body = { action: HOME_PIN_ACTION, op: "pin", bot: "helper", return: "nest" };
    const res = fakeRes();
    await handleFixItAction(req, res, { db: s.db });
    assert.match(String(res.url), /flash=fixit_bot_home_pinned/, String(res.url));
    assert.equal((await defOf(s.db, "helper"))[HOME_PROJECT_UUID_KEY], U_A);
    assert.equal((await readVerifiedBotDef(s.db, "helper")).ok, true);
    assert.deepEqual(readHomePinState().review, {}, "the review entry is settled");
    const after = await fixitStore.getItem(s.db, card.id);
    assert.equal(after.status, "resolved", "the card resolves itself");

    // A second click on the stale card changes nothing and says so.
    const again = fakeRes();
    await handleFixItAction({ ...OWNER_REQ(), body: { action: HOME_PIN_ACTION, op: "pin", bot: "helper" } }, again, { db: s.db });
    assert.match(String(again.url), /flash=fixit_bot_home_pin_stale/);
  } finally { s.close(); }
});

test("the card's verbs fail closed: a relayed socket, a Funnel request and a request with no owner session", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    await runBotHomePinPass({
      db: s.db, now: Date.UTC(2026, 0, 1),
      lookup: lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Old Maple" } } } }),
    });
    for (const [label, makeReq] of [["relayed", RELAYED_REQ], ["funnel", FUNNEL_REQ], ["anonymous", ANON_REQ]]) {
      const req = makeReq();
      req.body = { action: HOME_PIN_ACTION, op: "pin", bot: "helper", return: "nest" };
      const res = fakeRes();
      await handleFixItAction(req, res, { db: s.db });
      assert.match(String(res.url), /flash=fixit_error/, `${label}: refused`);
      assert.equal((await defOf(s.db, "helper")).home_project_uuid, undefined, `${label}: nothing pinned`);
    }
    // The detector answers its own action name and nothing else.
    assert.equal(detector.source, SOURCE);
    assert.equal(SOURCE, HOME_PIN_SOURCE);
  } finally { s.close(); }
});

test("Not now dismisses the card for a while; the review waits and the door stays closed", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    const lookup = () => lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Old Maple" } } } });
    await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 1), lookup: lookup() });
    const [card] = await cards(s.db);

    // The card's own "Not now" is the dashboard's standard dismiss (fixit.notNow), applied to it.
    const res = fakeRes();
    await handleFixItAction({ ...OWNER_REQ(), body: { action: "dismiss", item_id: String(card.id), return: "nest" } }, res, { db: s.db });
    assert.match(String(res.url), /flash=fixit_dismissed/);
    assert.equal((await fixitStore.getItem(s.db, card.id)).status, "dismissed");

    const again = await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 2), lookup: lookup() });
    assert.deepEqual(again.reviewBots, [{ bot_id: "helper", reason: "peer-knows" }], "it still waits for the owner");
    assert.equal((await cards(s.db))[0].status, "dismissed", "and the dismissed card stays hidden meanwhile");
    assert.equal((await defOf(s.db, "helper")).home_project_uuid, undefined, "the door stays closed: no pin");
  } finally { s.close(); }
});

test("every value the card shows is escaped (a peer's project name is bot-written text)", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: project });
    await runBotHomePinPass({
      db: s.db, now: Date.UTC(2026, 0, 1),
      lookup: lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "<script>alert(1)</script>\u001b[31m" } } } }),
    });
    const [card] = await cards(s.db);
    const model = await botHomePinCardModel(card, { lang: "en", req: OWNER_REQ(), db: s.db });
    assert.ok(!model.html.includes("<script>"), "no raw markup from a peer");
    assert.ok(!model.html.includes("\u001b"), "no raw escape from a peer");

    const page = await renderFixItCards(s.db, { lang: "en", req: OWNER_REQ() });
    assert.ok(!page.includes("<script>alert(1)</script>"), "and the Nest renderer escapes it too");
    assert.ok(page.includes("data-home-pin=\"helper\""));
  } finally { s.close(); }
});

// ─── the owner's own save ─────────────────────────────────────────────────────────────────────

test("the owner save writes the pin and its confirmation carries the pinned ENUM", async () => {
  const s = scratch();
  try {
    const project = await createProject(s.db, { uuid: U_A, name: "Maple" });
    // The wizard keeps a preselected project only for a live project with the local owner's member row.
    await s.db.execute({
      sql: "INSERT INTO project_members (project_id, contact_id, role) VALUES (?, NULL, 'owner')",
      args: [project],
    });
    await s.db.execute({
      sql: "INSERT OR REPLACE INTO providers (id, base_url, host, models, disabled) VALUES (?,?,?,?,0)",
      args: ["prov", "http://127.0.0.1:9/v1", "local", JSON.stringify([{ id: "m1" }])],
    });
    const { handleWizardCreate } = await import("../servers/gateway/dashboard/panels/bot-builder/wizard.js");
    const res = { redirected: null, redirectAfterPost(u) { this.redirected = u; }, send() { return this; } };
    await handleWizardCreate({
      body: {
        action: "wizard_create", nav: "create", tpl: "blank", display_name: "Fresh", bot_id: "wizard-pin",
        model: "prov/m1", gw_type: "none", project: String(project),
      },
    }, res, { db: s.db, lang: "en" });

    const row = await rowOf(s.db, "wizard-pin");
    assert.ok(row, `the wizard created the bot (${res.redirected})`);
    assert.equal(Number(row.project_id), project);
    assert.equal(JSON.parse(row.definition)[HOME_PROJECT_UUID_KEY], U_A);
    assert.equal((await readVerifiedBotDef(s.db, "wizard-pin")).ok, true);
    const url = String(res.redirected);
    // The confirmation carries only the ENUM: the panel composes the sentence (project name, uuid)
    // from its own rows, so the query string is never reflected into the page.
    assert.equal(new URL(url, "http://x").searchParams.get("pin"), "pinned", `the confirmation is the enum: ${url}`);
    assert.equal(new URL(url, "http://x").searchParams.get("bot"), "wizard-pin");
  } finally { s.close(); }
});

test("a Bot Builder save that moves the bot to another project re-pins it; an ordinary save keeps the pin", async () => {
  const s = scratch();
  try {
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    const b = await createProject(s.db, { uuid: U_B, name: "Pine" });
    await createBot(s.db, "helper", { projectId: a, definition: { ...DEF, home_project_uuid: U_A } });
    const { handleBotBuilderPost } = await import("../servers/gateway/dashboard/panels/bot-builder/api-handlers.js");
    const { rowRev } = await import("../servers/gateway/dashboard/panels/bot-builder/def-adapter.js");
    const post = async (body) => {
      const res = { redirected: null, headersSent: false, redirectAfterPost(u) { this.redirected = u; this.headersSent = true; } };
      await handleBotBuilderPost({ body, headers: {} }, res, { db: s.db });
      return res.redirected;
    };

    // An ordinary (partial) save keeps the owner's pin.
    const url = await post({ action: "save_advanced", bot_id: "helper", def_rev: rowRev(await rowOf(s.db, "helper")),
      adv_section: "helpers", multi_agent: "on", multi_agent__was: "off" });
    assert.ok(!new URL(url, "http://x").searchParams.get("error"), url);
    assert.equal((await defOf(s.db, "helper"))[HOME_PROJECT_UUID_KEY], U_A, "a partial writer keeps the key");

    // Moving the bot to another project re-pins it to THAT project's uuid.
    const moved = await post({ action: "save_tracker", bot_id: "helper", def_rev: rowRev(await rowOf(s.db, "helper")),
      project_id: String(b), project_id__was: String(a) });
    assert.ok(!new URL(moved, "http://x").searchParams.get("error"), moved);
    const row = await rowOf(s.db, "helper");
    assert.equal(Number(row.project_id), b);
    assert.equal(JSON.parse(row.definition)[HOME_PROJECT_UUID_KEY], U_B);
    assert.equal((await readVerifiedBotDef(s.db, "helper")).ok, true);
    assert.equal(new URL(String(moved), "http://x").searchParams.get("pin"), "pinned",
      `the confirmation is the enum (the panel composes the new uuid): ${moved}`);
  } finally { s.close(); }
});

test("the converter re-runs hourly and settles a review card the owner answered another way (a project change)", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    await createBot(s.db, "helper", { projectId: a });
    await runBotHomePinPass({
      db: s.db, now: Date.UTC(2026, 0, 1),
      lookup: lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Old Maple" } } } }),
    });
    assert.equal((await cards(s.db)).length, 1);

    // The owner pins it by hand through the other route: an owner save that sets the pin.
    const row = await rowOf(s.db, "helper");
    await writeBotDef(s.db, {
      bot_id: "helper",
      definition: { ...JSON.parse(row.definition), home_project_uuid: U_A },
      expectDefinition: row.definition, expectEnabled: row.enabled, expectProjectId: row.project_id,
    });
    const out = await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 2) });
    assert.deepEqual(out.reviewBots, []);
    const settled = await fixitStore.listBySource(s.db, SOURCE);
    assert.ok(settled.every((card) => card.status !== "pending"), "the card resolves once the pin is there");
  } finally { s.close(); }
});

// ─── an owner save must never pin a bot-writable uuid ────────────────────────────────────────────
//
// `project_spaces.uuid` is bot-writable, so an owner save may NOT re-read it and seal it as the pin:
// a bot that swaps its home project's uuid for the owner's main project's uuid would otherwise have
// its rows filed under the owner's project on every peer. The save path therefore applies EXACTLY the
// converter's rule (`decideHomePinCandidate`, servers/shared/bot-home-pin.js): keep an existing pin,
// and a NEW pin only when every peer answered unknown (or there are no peer entries).

/** The Bot Builder POST (PRG), with the save path's peer lookup injected. */
async function builderPost(db, body, opts = {}) {
  const { handleBotBuilderPost } = await import("../servers/gateway/dashboard/panels/bot-builder/api-handlers.js");
  const res = { redirected: null, headersSent: false, redirectAfterPost(u) { this.redirected = u; this.headersSent = true; } };
  await handleBotBuilderPost({ body, headers: {} }, res, { db, ...opts });
  return String(res.redirected || "");
}

test("a swapped project uuid is not re-read: an ordinary owner save keeps the pin it already has", async () => {
  const s = scratch();
  try {
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    const owner = await createProject(s.db, { uuid: U_B, name: "Main" });
    await createBot(s.db, "helper", { projectId: a, definition: { ...DEF, home_project_uuid: U_A } });
    // A contained bot swaps its own project's uuid for the owner's main project's uuid (and moves the
    // real one out of the way), so ANY re-read of `project_spaces.uuid` here takes the bot's value.
    await s.db.execute({ sql: "UPDATE project_spaces SET uuid=? WHERE id=?", args: ["33333333333333333333333333333333", owner] });
    await s.db.execute({ sql: "UPDATE project_spaces SET uuid=? WHERE id=?", args: [U_B, a] });

    // The owner's next ordinary save on this bot: the tracker tab, an unrelated field.
    const url = await builderPost(s.db, {
      action: "save_tracker", bot_id: "helper", project_id: String(a), show_cards: "on",
    });
    assert.ok(!new URL(url, "http://x").searchParams.get("error"), url);
    const def = JSON.parse((await rowOf(s.db, "helper")).definition);
    assert.equal(def.home_project_uuid, U_A, "the owner's own vouch is kept (a bot-writable uuid never became the pin)");
    assert.equal((await readVerifiedBotDef(s.db, "helper")).ok, true);
    assert.deepEqual(readHomePinState().review, {}, "and no question was opened for an unchanged project");
  } finally { s.close(); }
});

test("a project change to a uuid a peer knows writes NO pin, opens the card, and the save still succeeds", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    await namePeer(s.db, PEER, "Bravo");
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    const b = await createProject(s.db, { uuid: U_B, name: "Pine" });
    await createBot(s.db, "helper", { projectId: a, definition: { ...DEF, home_project_uuid: U_A } });
    const lookup = lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_B]: { name: "Owner Main" } } } });

    const url = await builderPost(s.db, {
      action: "save_tracker", bot_id: "helper", project_id: String(b), show_cards: "on",
    }, { lookup });
    assert.ok(!new URL(url, "http://x").searchParams.get("error"), url);
    const row = await rowOf(s.db, "helper");
    assert.equal(Number(row.project_id), b, "the save itself succeeded");
    assert.equal(JSON.parse(row.definition).home_project_uuid, undefined, "no pin was written from a bot-writable uuid");
    assert.equal((await readVerifiedBotDef(s.db, "helper")).ok, true, "the row still verifies");
    assert.deepEqual(lookup.calls, [[U_B]], "the peers were asked about the NEW project's uuid only");

    const state = readHomePinState();
    assert.equal(state.review.helper?.uuid, U_B);
    assert.equal(state.review.helper?.reason, "peer-knows");
    const [card] = await cards(s.db);
    assert.ok(card, "the Fix-it card appears");

    // The save's confirmation carries only the ENUM: the panel composes the sentence from its own
    // rows, so a crafted query string can never become Crow's own notice.
    assert.equal(new URL(url, "http://x").searchParams.get("pin"), "pending");
  } finally { s.close(); }
});

test("a project change every peer reports unknown pins the new project's uuid", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    const b = await createProject(s.db, { uuid: U_B, name: "Pine" });
    await createBot(s.db, "helper", { projectId: a, definition: { ...DEF, home_project_uuid: U_A } });
    const lookup = lookupAnswer({ peers: [PEER] });

    const url = await builderPost(s.db, {
      action: "save_tracker", bot_id: "helper", project_id: String(b), show_cards: "on",
    }, { lookup });
    assert.ok(!new URL(url, "http://x").searchParams.get("error"), url);
    const def = JSON.parse((await rowOf(s.db, "helper")).definition);
    assert.equal(def.home_project_uuid, U_B, "an unknown everywhere pins the new project");
    assert.equal((await readVerifiedBotDef(s.db, "helper")).ok, true);
    assert.deepEqual(readHomePinState().review, {}, "nothing went to review");
    assert.equal(new URL(url, "http://x").searchParams.get("pin"), "pinned",
      `the confirmation is the enum (the panel composes the new uuid): ${url}`);
  } finally { s.close(); }
});

test("a move clears the pin and leaves the decision to the converter's next pass", async () => {
  const s = scratch();
  try {
    addPeer(PEER);
    const a = await createProject(s.db, { uuid: U_A, name: "Maple" });
    const b = await createProject(s.db, { uuid: U_B, name: "Pine" });
    await createBot(s.db, "helper", { projectId: a, definition: { ...DEF, home_project_uuid: U_A } });
    const { moveBotToProject } = await import("../servers/gateway/dashboard/panels/bot-builder/move-bot.js");

    const r = await moveBotToProject(s.db, "helper", b, { crowHome: s.home });
    assert.equal(r.ok, true, JSON.stringify(r));
    const row = await rowOf(s.db, "helper");
    assert.equal(Number(row.project_id), b);
    assert.equal(JSON.parse(row.definition).home_project_uuid, undefined, "a move never pins an unchecked uuid");
    assert.deepEqual(readHomePinState().review, {}, "and it never stalls on a peer lookup either");

    // The converter's next pass decides: every peer answered unknown, so the pin lands there.
    const out = await runBotHomePinPass({ db: s.db, now: Date.UTC(2026, 0, 1), lookup: lookupAnswer({ peers: [PEER] }) });
    assert.deepEqual(out.pinned, ["helper"], JSON.stringify(out));
    assert.equal(JSON.parse((await rowOf(s.db, "helper")).definition).home_project_uuid, U_B);
  } finally { s.close(); }
});

test("the converter and the owner's save path make the SAME decision (one shared rule)", async () => {
  const { applyHomePin } = await import("../servers/gateway/dashboard/panels/bot-builder/home-pin.js");
  const NOW = Date.UTC(2026, 0, 1);
  const scenarios = [
    {
      label: "a peer knows the uuid", peers: true, action: "review", reason: "peer-knows",
      makeLookup: () => lookupAnswer({ peers: [PEER], answers: { [PEER]: { [U_A]: { name: "Old Maple" } } } }),
    },
    { label: "every peer answered unknown", peers: true, action: "pin", makeLookup: () => lookupAnswer({ peers: [PEER] }) },
    { label: "no peer entries at all", peers: false, action: "pin", makeLookup: null },
    {
      label: "a peer that could not be asked", peers: true, action: "wait",
      makeLookup: () => lookupAnswer({ unreachable: [{ peer_id: PEER }] }),
    },
    {
      label: "an archived project", peers: true, action: "review", reason: "project-archived", archived: true,
      makeLookup: () => lookupAnswer({ peers: [PEER] }),
    },
  ];
  for (const scenario of scenarios) {
    const s = scratch();
    try {
      if (scenario.peers) addPeer(PEER);
      const project = await createProject(s.db, {
        uuid: U_A, name: "Maple",
        status: scenario.archived ? "archived" : "active",
        archivedAt: scenario.archived ? "2026-01-02T03:04:05Z" : null,
      });
      await createBot(s.db, "conv-bot", { projectId: project });

      // The SAVE path's decision, on a definition it is about to write.
      const def = { ...DEF };
      const note = await applyHomePin(s.db, def, project, {
        botId: "save-bot", previousProjectId: null, now: NOW,
        lookup: scenario.makeLookup ? scenario.makeLookup() : undefined,
      });
      const saveEntry = readHomePinState().review["save-bot"] || null;

      // The CONVERTER's own pass, on the same facts.
      const out = await runBotHomePinPass({
        db: s.db, now: NOW, lookup: scenario.makeLookup ? scenario.makeLookup() : undefined,
      });
      const reviewed = out.reviewBots.find((b) => b.bot_id === "conv-bot") || null;
      const convAction = out.pinned.includes("conv-bot") ? "pin"
        : reviewed ? "review"
          : out.waiting.includes("conv-bot") ? "wait" : "skip";

      assert.equal(note.action, scenario.action, `${scenario.label}: the save's decision`);
      assert.equal(convAction, scenario.action, `${scenario.label}: the converter's decision`);
      assert.equal(note.action === "pin" ? (def[HOME_PROJECT_UUID_KEY] || null) : null,
        scenario.action === "pin" ? U_A : null, `${scenario.label}: only a pin action writes the uuid`);
      if (scenario.reason) {
        assert.equal(note.reason, scenario.reason, `${scenario.label}: the save's reason`);
        assert.equal(reviewed?.reason, scenario.reason, `${scenario.label}: the converter's reason`);
        assert.equal(saveEntry?.reason, scenario.reason, `${scenario.label}: the saved review entry`);
        assert.equal(saveEntry?.uuid, U_A);
      } else {
        assert.equal(saveEntry, null, `${scenario.label}: nothing went to review`);
      }
    } finally { s.close(); }
  }
});

test("the new save copy carries no em dash, and the pinned flash reads like its Spanish", () => {
  for (const lang of ["en", "es"]) {
    assert.ok(t("botbuilder.homePinPending", lang).includes("{project}"), `botbuilder.homePinPending (${lang})`);
    assert.ok(!t("botbuilder.homePinPending", lang).includes("\u2014"), `botbuilder.homePinPending (${lang}) has no em dash`);
  }
  assert.equal(t("fixit.flash.botHomePinned", "en"), "Done: that bot's home project is pinned.");
  assert.equal(t("fixit.flash.botHomePinned", "es"), "Listo: el proyecto base de ese bot está fijado.");
});