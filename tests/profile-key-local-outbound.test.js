/**
 * Device-local profile keys, OUTBOUND: the four profile blobs leave an instance
 * without `apiKey` / `apiKeySealed` in any profile, on every path (a live save,
 * reemitSyncableSettingsOnce, the stdio outbox and its drain, a parked entry
 * flushed when the feed arms, the lk re-emit), and the strip happens BEFORE the
 * entry is signed. The byte scan then proves no planted plaintext or sk1 is in any
 * feed file or the outbox. Keys are `sentinel-<uuid>` fixtures; nothing is printed.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verify } from "../servers/sharing/identity.js";
import { stripProfileKeysFromValue, stripProfileKeysFromSettingRow, PROFILE_KEY_SETTINGS } from "../servers/shared/profile-key-settings.js";
import { ensureSyncTables } from "../servers/shared/sync-stamp.js";
import { drainOnce } from "../servers/sharing/sync-outbox-drain.js";
import { emitOrQueue, _setEligibilityForTest } from "../servers/shared/sync-emit.js";
import { installSealedOutbox } from "./helpers/sealed-outbox.mjs";
import {
  sentinel, makeIdentity, makeKeyring, scratchRoot, freshInstance, link, pair, newEntries, connect,
  saveSetting, putSetting, anyKeyField, scanDir, scanOutbox,
} from "./helpers/profile-key-local-harness.mjs";

const { root, cleanup } = scratchRoot("outbound");
after(cleanup);
after(() => _setEligibilityForTest(null));

// The stdio outbox door writes a SEALED row (F1 T4): a real seal over a scratch Crow home.
const sealedOutbox = await installSealedOutbox({ label: "profile-key-outbound", home: join(root, "home") });
after(() => sealedOutbox.cleanup());

const ID_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const ID_B = "bbbbbbbb-0000-4000-8000-0000000000b2";
const identity = await makeIdentity();
const prof = (id, extra = {}) => ({ id, name: `p-${id}`, provider: "groq", baseUrl: "", defaultModel: "m", ...extra });

let n = 0;
async function pairAB({ lk = true } = {}) {
  n += 1;
  const a = freshInstance(root, `a${n}`, ID_A, { identity });
  const b = freshInstance(root, `b${n}`, ID_B, { identity });
  await link(a, b);
  if (lk) { connect(a, ID_B, { lk: true }); await a.m._lkReemitIdle(ID_B); }
  await newEntries(a, b);
  return { a, b };
}

/** The entry's signature verifies over exactly what it carries (so the strip came first). */
function signedOverStripped(entry) {
  const { signature, ...unsigned } = entry;
  return verify(JSON.stringify(unsigned), signature, identity.ed25519Pubkey);
}

test("unit: both shapes are stripped; '' and an unparseable value pass through unchanged", () => {
  const k = sentinel();
  const arr = JSON.stringify([prof("p1", { apiKey: k }), prof("p2", { apiKey: "", apiKeySealed: `sk1:${k}` }), prof("p3")]);
  const a = stripProfileKeysFromValue(arr);
  assert.equal(a.stripped, true);
  assert.equal(a.value.includes(k), false);
  assert.equal(anyKeyField(JSON.parse(a.value)), false);
  assert.deepEqual(JSON.parse(a.value).map((p) => p.id), ["p1", "p2", "p3"]);
  const map = JSON.stringify({ p1: prof("p1", { apiKey: k }), p2: prof("p2", { apiKeySealed: `sk1:${k}` }) });
  const m = stripProfileKeysFromValue(map);
  assert.equal(m.value.includes(k), false);
  assert.deepEqual(Object.keys(JSON.parse(m.value)), ["p1", "p2"]);
  assert.equal(anyKeyField(JSON.parse(m.value)), false);
  assert.deepEqual(stripProfileKeysFromValue(""), { value: "", stripped: false, unparseable: false });
  assert.deepEqual(stripProfileKeysFromValue("{nope"), { value: "{nope", stripped: false, unparseable: true });
  // A keyless blob goes out byte-for-byte as stored.
  const keyless = JSON.stringify([prof("p1")]);
  assert.equal(stripProfileKeysFromValue(keyless).value, keyless);
  // Only the four settings are touched.
  const other = { key: "nav_groups", value: JSON.stringify([{ apiKey: k }]) };
  assert.equal(stripProfileKeysFromSettingRow(other), other);
});

test("unit: an unparseable profile blob logs one line, with no value, once per setting per process", () => {
  const k = sentinel();
  const lines = [];
  const orig = console.warn;
  console.warn = (...args) => lines.push(args.join(" "));
  try {
    const row = { key: "ai_profiles", value: `{${k}` };
    assert.equal(stripProfileKeysFromSettingRow(row), row);
    assert.equal(stripProfileKeysFromSettingRow({ key: "ai_profiles", value: `{${sentinel()}` }).key, "ai_profiles");
    assert.equal(stripProfileKeysFromSettingRow({ key: "ai_profiles", value: "{again" }).value, "{again");
    stripProfileKeysFromSettingRow({ key: "stt_profiles", value: "{x" });
  } finally {
    console.warn = orig;
  }
  assert.equal(lines.length, 2, "once for ai_profiles, once for stt_profiles");
  assert.equal(lines.some((l) => l.includes(k)), false);
  assert.match(lines[0], /ai_profiles/);
  assert.match(lines[1], /stt_profiles/);
});

test("live save: no apiKey or apiKeySealed in the signed entry, for every one of the four settings", async () => {
  const { a, b } = await pairAB();
  for (const key of PROFILE_KEY_SETTINGS) {
    const k = sentinel();
    await saveSetting(a, key, [prof("p1", { apiKey: k }), prof("p2", { apiKey: "", apiKeySealed: `sk1:0123456789abcdef:0123456789abcdef:${k}` })]);
    const [e] = await newEntries(a, b);
    assert.equal(e.row.key, key);
    assert.equal(anyKeyField(JSON.parse(e.row.value)), false, key);
    assert.equal(JSON.stringify(e).includes(k), false, key);
    assert.ok(signedOverStripped(e), "the signature covers the stripped row");
  }
  // The local row is untouched by the strip (the key stays on this instance).
  const { rows } = await a.db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'ai_profiles'", args: [] });
  assert.equal(anyKeyField(JSON.parse(rows[0].value)), true);
});

test("live save: an object-map blob is stripped; '' and unparseable go as stored", async () => {
  const { a, b } = await pairAB();
  const k = sentinel();
  await saveSetting(a, "tts_profiles", { t1: prof("t1", { apiKey: k }) });
  await saveSetting(a, "stt_profiles", "");
  await saveSetting(a, "vision_profiles", "{not json");
  const es = await newEntries(a, b);
  assert.deepEqual(es.map((e) => e.row.key), ["tts_profiles", "stt_profiles", "vision_profiles"]);
  assert.equal(es[0].row.value.includes(k), false);
  assert.deepEqual(Object.keys(JSON.parse(es[0].row.value)), ["t1"]);
  assert.equal(es[1].row.value, "");
  assert.equal(es[2].row.value, "{not json");
});

test("byte scan: no planted plaintext or sk1 in feed files or the outbox, on the live, reemit-once, drain, parked-flush and lk re-emit paths", async () => {
  const a = freshInstance(root, "scan-a", ID_A, { identity });
  const b = freshInstance(root, "scan-b", ID_B, { identity });
  const kr = makeKeyring();
  const plain = sentinel();
  const sealedPlain = sentinel();
  const sk1 = kr.seal("stt/p2", sealedPlain);
  const blob = [prof("p1", { apiKey: plain }), prof("p2", { apiKey: "", apiKeySealed: sk1 })];

  // 1. Parked: B is paired and lk-capable but its feed is not armed yet.
  await pair(a, b);
  connect(a, ID_B, { lk: true });
  await a.m._lkReemitIdle(ID_B);
  await saveSetting(a, "stt_profiles", blob);
  assert.equal(a.m.pendingEmitStats()[ID_B] >= 1, true, "the live save parked for the unarmed feed");
  // 2. The feed arms: the parked entry flushes.
  await a.m.initInstance(ID_B, null);
  await a.m._drainPendingEmits(ID_B);
  // 3. The one-shot boot re-emit.
  await a.m.reemitSyncableSettingsOnce();
  // 4. The stdio outbox door and its drain.
  _setEligibilityForTest(() => true);
  await ensureSyncTables(a.db);
  await putSetting(a, "ai_profiles", [prof("a1", { apiKey: plain }), prof("a2", { apiKeySealed: sk1 })]);
  const q = await emitOrQueue(null, a.db, "dashboard_settings", "update", { key: "ai_profiles", value: JSON.stringify([prof("a1", { apiKey: plain }), prof("a2", { apiKeySealed: sk1 })]), instance_id: null });
  assert.equal(q?.queued, true);
  assert.deepEqual(await scanOutbox(a.db, plain), [], "no plaintext queued in the outbox");
  assert.deepEqual(await scanOutbox(a.db, "sk1:"), [], "no sk1 queued in the outbox");
  assert.ok((await scanOutbox(a.db, "ai_profiles")).length > 0, "control: the outbox row IS there");
  await drainOnce(a.m, a.db);
  // 5. The lk re-emit on a new capable connection after a drop.
  for (const c of a.m._peerProofs.get(ID_B).keys()) c.emit("close");
  connect(a, ID_B, { lk: true });
  await a.m._lkReemitIdle(ID_B);

  const entries = await newEntries(a, b);
  const profileEntries = entries.filter((e) => PROFILE_KEY_SETTINGS.includes(e.row.key));
  assert.ok(profileEntries.length >= 5, `every path appended (${profileEntries.length})`);
  for (const e of profileEntries) assert.equal(anyKeyField(JSON.parse(e.row.value)), false);

  for (const needle of [plain, sealedPlain, sk1, "sk1:"]) {
    assert.deepEqual(scanDir(a.feedDir, needle), [], "A's feed files");
    assert.deepEqual(await scanOutbox(a.db, needle), []);
  }
  // Positive controls: the scans do find what is there.
  assert.ok(scanDir(a.feedDir, "stt_profiles").length > 0, "control: the feed files carry the profile entries");
  const planted = join(a.feedDir, "control");
  mkdirSync(planted, { recursive: true });
  writeFileSync(join(planted, "x.bin"), Buffer.from(`xx${plain}yy`, "utf8"));
  assert.equal(scanDir(a.feedDir, plain).length, 1, "control: a planted file under the feed dir is found");
});
