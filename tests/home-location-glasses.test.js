/**
 * The HOME LOCATION on the META GLASSES turn (design 23e §2, I1: "The kiosk and glasses device paths
 * set `ownerTurn: true`").
 *
 * A glasses turn is the wearer's own speech, so `bundles/meta-glasses/server/session.js` marks it the
 * owner's turn exactly as the kiosk display does, and `servers/gateway/voice/turn.js` adds the §2
 * context line to that turn's model request — and only when the words are about a place.
 *
 * The shared runner keeps the rest of the rule: a turn that is NOT the owner's own (a relayed answer,
 * a system check) never gets the line, whatever the caller asked for.
 *
 * Every fixture place is `123 Placeholder St, Exampletown, EX 00000` (public-repo hygiene).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harness } from "./fixtures/voice-turn-harness.mjs";

const root = mkdtempSync(join(tmpdir(), "home-location-glasses-"));
process.env.CROW_HOME = join(root, "home");
process.env.CROW_DATA_DIR = join(root, "data");
delete process.env.CROW_DB_PATH;
mkdirSync(process.env.CROW_HOME, { recursive: true });

const PLACE = Object.freeze({ street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" });
const CITY_LINE = "[Home] The owner's home location: Exampletown, EX 00000.";
const PLACEHOLDER = "[home address]";
const WEATHER = "what's the weather near me";

let homeLocation;
let createGlassesTurns;
let readEnvelope;
let crowVoiceTurnOptions;
let VOICE_DENY_TOOLS;

before(async () => {
  homeLocation = await import("../servers/shared/home-location.js");
  homeLocation.writeHomeLocation({ crowHome: process.env.CROW_HOME }, PLACE);
  // The HOST's install of the copy guard (servers/gateway/index.js does the same at boot): without it
  // the saved conversation's redaction has nothing to redact WITH.
  homeLocation.installHomeGuardSeam({ crowHome: () => process.env.CROW_HOME });
  ({ createGlassesTurns } = await import("../bundles/meta-glasses/server/session.js"));
  ({ readEnvelope } = await import("../bundles/meta-glasses/server/envelope.js"));
  ({ crowVoiceTurnOptions, VOICE_DENY_TOOLS } = await import("../servers/gateway/voice/crow-voice.js"));
});

after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

/**
 * One glasses turn over the REAL session runner (`createGlassesTurns`) wired to the shared fake voice
 * runner, so the line is asserted where the model reads it.
 */
async function glassesTurn({ transcript = WEATHER, rounds } = {}) {
  const h = harness(rounds ? { rounds } : {});
  const spoken = [];
  const turns = createGlassesTurns({
    voice: {
      runVoiceTurn: (o) => { spoken.push(o); return h.runner.runVoiceTurn(o); },
      transcribe: async () => ({ text: transcript }),
      speakText: async () => true,
      convo: h.runner.convo,
    },
    openDb: () => ({ close() {} }),
    findDevice: async () => ({ id: "glasses-home", token_hash: "x", bound_bot_id: "household", voice_settings: { lang: "en" } }),
    listTtsProfiles: async () => [{ id: "k", provider: "kokoro", isDefault: true }],
    botToolNames: async () => [],
    capture: async () => ({}),
    describePhoto: async () => null,
    readEnvelope,
    playback: { state: () => "idle", control: () => {}, start: () => {} },
    crowVoice: { turnOptions: crowVoiceTurnOptions, VOICE_DENY_TOOLS },
    log: () => {},
  });
  const entry = await turns.runTurn({ deviceId: "glasses-home", audio: Buffer.alloc(4), send: { text: () => {}, binary: () => {} } });
  return { h, spoken, entry };
}

test("glasses: a wearer's own place turn carries the §2 line in the model request", async () => {
  const t = await glassesTurn();
  assert.equal(t.entry.failed, null, JSON.stringify(t.entry));
  assert.equal(t.spoken.length, 1, "the turn reached the shared voice runner");
  assert.equal(t.spoken[0].ownerTurn, true, "the glasses device path marks the wearer's own speech");

  const user = t.h.log[0].messages.at(-1);
  assert.equal(user.role, "user");
  assert.ok(String(user.content).includes(CITY_LINE), String(user.content));
  assert.ok(String(user.content).includes(WEATHER));
  assert.equal(String(user.content).includes(PLACE.street), false, "Q1a: a weather question gets the city and ZIP only");
});

test("glasses: a turn that is not the owner's own — a relayed answer — never carries it", async () => {
  // The relay contract of the shared runner: a relayed transcript is somebody else's words, so the
  // line is not added even when the caller marks the turn the owner's (the glasses path does).
  const relayed = harness();
  await relayed.runner.runVoiceTurn({
    db: {}, device: { ...relayed.device, id: "glasses-home" }, transcript: WEATHER, sink: relayed.sink,
    surface: "glasses", ownerTurn: true, relayThreadId: "thread-1",
  });
  assert.equal(JSON.stringify(relayed.log[0].messages).includes("[Home]"), false, JSON.stringify(relayed.log[0].messages));

  // And a turn nobody marked the owner's is not one either (a system check, a device test).
  const unchecked = harness();
  await unchecked.runner.runVoiceTurn({
    db: {}, device: { ...unchecked.device, id: "glasses-home" }, transcript: WEATHER, sink: unchecked.sink, surface: "glasses",
  });
  assert.equal(JSON.stringify(unchecked.log[0].messages).includes("[Home]"), false);
});

test("glasses: the saved conversation keeps the plain transcript and the reply's copy is redacted (§6, Q4a)", async () => {
  const t = await glassesTurn({ rounds: [[{ type: "content_delta", text: "You are at 123  placeHOLDER st today." }, { type: "done" }]] });
  assert.equal(t.entry.failed, null, JSON.stringify(t.entry));

  // The room heard the reply as the model wrote it (Q4a: stored copies are redacted, the live reply is not).
  assert.ok(t.h.calls.spoken.join(" ").includes("placeHOLDER"), t.h.calls.spoken.join(" "));

  const saved = t.h.runner.convo.get("glasses-home") || [];
  assert.ok(saved.length >= 2, JSON.stringify(saved));
  const user = saved.find((m) => m.role === "user");
  const assistant = saved.find((m) => m.role === "assistant");
  assert.equal(String(user.content).includes("[Home]"), false, "the injected line is never saved");
  assert.equal(String(user.content), WEATHER, "the plain transcript is what is saved");
  assert.equal(String(assistant.content).includes("placeHOLDER"), false, String(assistant.content));
  assert.ok(String(assistant.content).includes(PLACEHOLDER), String(assistant.content));
});