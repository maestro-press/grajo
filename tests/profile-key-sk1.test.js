/**
 * The at-rest `sk1:` purpose of the provider-key box (profile-key design §2.1, profile
 * purpose) and the gateway-only keychain loader. Moved here from the deleted
 * profile-key-transport test when the `ps1:` transit box was removed (profile keys no
 * longer travel between instances). Every key here is a fixture.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { seal, open, makeProfileKeyring, isProfileSlotId } from "../servers/gateway/keychain/provider-key-box.js";
import { loadKeychainKey, keychainKeyState } from "../servers/gateway/keychain/key.js";
import {
  hasProviderKey, isProviderKeyEnvelope, parseStoredKey, parseProfileEnvelope, isProfileKeyEnvelope,
} from "../servers/shared/provider-key-shape.js";

const scratch = mkdtempSync(join(tmpdir(), "crow-pk-sk1-"));
after(() => { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ } });

const sentinel = () => `sentinel-${randomUUID()}`;

// ─── sk1: at rest (the profile purpose of the P1a box) ───────────────────────
const keyA = { id: "0123456789abcdef", seed: randomBytes(32) };
const keyB = { id: "fedcba9876543210", seed: randomBytes(32) };

test("sk1: round trip, envelope shape, slot validation", () => {
  const k = sentinel();
  const env = seal({ purpose: "profile", slotId: "ai/p1", plaintext: k, key: keyA });
  assert.match(env, /^sk1:0123456789abcdef:[0-9a-f]{16}:[A-Za-z0-9_-]+$/);
  assert.equal(open({ purpose: "profile", slotId: "ai/p1", stored: env, key: keyA }), k);
  for (const kind of ["ai", "tts", "stt", "vision"]) assert.equal(isProfileSlotId(`${kind}/x`), true);
  for (const bad of ["x/p1", "ai", "ai/", "/p1", "", "provider/p1"]) {
    assert.equal(isProfileSlotId(bad), false);
    assert.throws(() => seal({ purpose: "profile", slotId: bad, plaintext: k, key: keyA }));
    assert.equal(open({ purpose: "profile", slotId: bad, stored: env, key: keyA }), null);
  }
});

test("sk1: another kind, another profile id, another key id, a tampered body all open null", () => {
  const k = sentinel();
  const env = seal({ purpose: "profile", slotId: "stt/p1", plaintext: k, key: keyA });
  assert.equal(open({ purpose: "profile", slotId: "tts/p1", stored: env, key: keyA }), null);
  assert.equal(open({ purpose: "profile", slotId: "stt/p2", stored: env, key: keyA }), null);
  assert.equal(open({ purpose: "profile", slotId: "stt/p1", stored: env, key: keyB }), null);
  const [pre, id, fp, body] = env.split(":");
  assert.equal(open({ purpose: "profile", slotId: "stt/p1", stored: `${pre}:${id}:${fp}:${body.slice(0, -2)}${body.slice(-2) === "AA" ? "BB" : "AA"}`, key: keyA }), null);
  assert.equal(open({ purpose: "profile", slotId: "stt/p1", stored: `${pre}:${id}:${"0".repeat(16)}:${body}`, key: keyA }), null);
});

test("sk1:/pk1: separation: the prefix is inside the AAD, so neither opens as the other", () => {
  const k = sentinel();
  // A provider slot id that happens to be profile-shaped, so the slot rule is not what refuses.
  const pk = seal({ slotId: "stt/p1", plaintext: k, key: keyA });
  const sk = seal({ purpose: "profile", slotId: "stt/p1", plaintext: k, key: keyA });
  assert.match(pk, /^pk1:/);
  const swap = (e, from, to) => to + e.slice(from.length);
  // Real values never cross-open (different parser prefix check):
  assert.equal(open({ purpose: "profile", slotId: "stt/p1", stored: pk, key: keyA }), null);
  assert.equal(open({ slotId: "stt/p1", stored: sk, key: keyA }), null);
  // And with the prefix rewritten to defeat the prefix check, the AAD still refuses:
  assert.equal(open({ purpose: "profile", slotId: "stt/p1", stored: swap(pk, "pk1", "sk1"), key: keyA }), null);
  assert.equal(open({ slotId: "stt/p1", stored: swap(sk, "sk1", "pk1"), key: keyA }), null);
  // Sanity: each opens as itself.
  assert.equal(open({ slotId: "stt/p1", stored: pk, key: keyA }), k);
  assert.equal(open({ purpose: "profile", slotId: "stt/p1", stored: sk, key: keyA }), k);
});

test("sk1: provider parsers are unchanged for pk1: and never accept sk1:", () => {
  const k = sentinel();
  const pk = seal({ slotId: "prov-1", plaintext: k, key: keyA });
  const sk = seal({ purpose: "profile", slotId: "ai/p1", plaintext: k, key: keyA });
  assert.equal(parseStoredKey(pk).kind, "envelope");
  assert.equal(isProviderKeyEnvelope(pk), true);
  // To the provider parsers an sk1: is an ordinary string, not an envelope.
  assert.equal(parseStoredKey(sk).kind, "plain");
  assert.equal(isProviderKeyEnvelope(sk), false);
  // The profile parser recognises only its own.
  assert.equal(parseProfileEnvelope(sk).kind, "envelope");
  assert.equal(isProfileKeyEnvelope(sk), true);
  assert.equal(isProfileKeyEnvelope(pk), false);
  assert.equal(parseProfileEnvelope(pk).kind, "none");
  assert.equal(parseProfileEnvelope("sk1:short").kind, "malformed");
  assert.equal(parseProfileEnvelope("none").kind, "none");
  assert.equal(parseProfileEnvelope(null).kind, "none");
  assert.equal(hasProviderKey("none"), false);
});

test("sk1: makeProfileKeyring seals and opens by slot; no key refuses closed", () => {
  const k = sentinel();
  const kr = makeProfileKeyring(keyA);
  const env = kr.seal("vision/v1", k);
  assert.equal(kr.open("vision/v1", env), k);
  assert.equal(kr.open("vision/v2", env), null);
  const none = makeProfileKeyring(null);
  assert.equal(none.open("vision/v1", env), null);
  assert.throws(() => none.seal("vision/v1", k), (e) => !String(e.message).includes(k));
});

// ─── gateway-only mint (design §2.8) ─────────────────────────────────────────
test("mint: the loader creates nothing in a stdio-like env with no key file", () => {
  const home = join(scratch, "stdio-home");
  const before = existsSync(home);
  assert.equal(loadKeychainKey({ crowHome: home }), null);
  assert.equal(keychainKeyState({ crowHome: home }).state, "missing");
  assert.equal(existsSync(home), before);
  assert.equal(existsSync(join(home, "secrets", "keychain.key")), false);
  // The CROW_HOME environment with no arguments (what a stdio process does).
  const envHome = join(scratch, "env-home");
  const prev = process.env.CROW_HOME;
  process.env.CROW_HOME = envHome;
  try {
    assert.equal(loadKeychainKey(), null);
    assert.equal(loadKeychainKey({}), null);
    assert.equal(keychainKeyState().state, "missing");
  } finally {
    if (prev === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = prev;
  }
  assert.equal(existsSync(envHome), false);
  // The same with the home present but no secrets/ dir, and with an empty secrets dir.
  const home2 = mkdtempSync(join(scratch, "h2-"));
  assert.equal(loadKeychainKey({ crowHome: home2 }), null);
  assert.deepEqual(readdirSync(home2), []);
});

test("mint: the helper imports no minting or identity code, and only the gateway's keyring install calls it", () => {
  const src = readFileSync(new URL("../servers/gateway/ai/profile-keys.js", import.meta.url), "utf8");
  assert.equal(/createKeychainKey|ensureWriteKey|sharing\/identity|secret-box/.test(src), false);
  // The transit box is gone; the one production caller of the helper and of the
  // profile purpose is the gateway's boot install of the profile keyring.
  assert.equal(existsSync(new URL("../servers/gateway/keychain/profile-key-transport.js", import.meta.url)), false);
  assert.deepEqual(productionImportersOfProfileKeys(), ["servers/gateway/keychain/profile-keys-install.js"]);
});
function productionImportersOfProfileKeys() {
  const root = new URL("..", import.meta.url).pathname;
  const hits = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === "tests") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(m?js)$/.test(e.name) && !/ai\/profile-keys\.js$/.test(p)) {
        const s = readFileSync(p, "utf8");
        if ((/(?:from|import\(|require\()\s*["'][^"']*(?:profile-key-transport|ai\/profile-keys)\.js["']/.test(s) || /makeProfileKeyring|PROFILE_KEY_PURPOSE|purpose:\s*["']profile["']/.test(s)) && !p.endsWith("keychain/provider-key-box.js")) hits.push(p.slice(root.length));
      }
    }
  };
  for (const d of ["servers", "scripts", "bundles"]) { try { walk(join(root, d)); } catch { /* absent */ } }
  return hits.sort();
}
