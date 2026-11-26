/**
 * The profile-key helper (servers/gateway/ai/profile-keys.js, design §2.2/§2.3): the
 * precedence and blank-field rules and the "no keyring means no key" rule. Keys are
 * fixtures. (The retired `ps1:` transit helpers and their tests are gone: profile keys
 * are device-local and never travel.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  readProfileKey, sealProfileForStorage, applySubmittedKey, stripProfileKeys, PROFILE_KEY_SEAL_UNAVAILABLE,
} from "../servers/gateway/ai/profile-keys.js";
import { makeProfileKeyring } from "../servers/gateway/keychain/provider-key-box.js";

const sentinel = () => `sentinel-${randomUUID()}`;
const keyA = { id: "0123456789abcdef", seed: randomBytes(32) };
const keyB = { id: "fedcba9876543210", seed: randomBytes(32) };
const krA = makeProfileKeyring(keyA);
const krB = makeProfileKeyring(keyB);
const kind = "stt";
const prof = (extra = {}) => ({ id: "p1", name: "Groq", provider: "groq", baseUrl: "", defaultModel: "m", isDefault: true, ...extra });
const sealedOf = (plain, kr = krA, id = "p1") => kr.seal(`${kind}/${id}`, plain);
/** A value shaped like the retired `ps1:` transit envelope (never valid at rest). */
const strayPs1 = () => `ps1:${randomBytes(48).toString("base64url")}`;
const SK1 = /^sk1:[0-9a-f]{16}:[0-9a-f]{16}:[A-Za-z0-9_-]+$/;

// ─── read ────────────────────────────────────────────────────────────────────
test("read: plaintext wins over the sealed value; sealed opens; no keyring, no id, junk -> null", () => {
  const a = sentinel(), b = sentinel();
  assert.equal(readProfileKey(prof({ apiKey: a, apiKeySealed: sealedOf(b) }), { kind, keyring: krA }), a);
  assert.equal(readProfileKey(prof({ apiKey: "", apiKeySealed: sealedOf(b) }), { kind, keyring: krA }), b);
  assert.equal(readProfileKey(prof({ apiKeySealed: sealedOf(b) }), { kind, keyring: null }), null);
  assert.equal(readProfileKey(prof({ apiKey: a }), { kind, keyring: undefined }), null);
  assert.equal(readProfileKey(prof({ apiKeySealed: sealedOf(b) }), { kind, keyring: krB }), null);
  assert.equal(readProfileKey(prof({ apiKeySealed: sealedOf(b) }), { kind: "tts", keyring: krA }), null);
  assert.equal(readProfileKey({ ...prof({ apiKeySealed: sealedOf(b) }), id: "p2" }, { kind, keyring: krA }), null);
  assert.equal(readProfileKey(prof({ apiKeySealed: "keep" }), { kind, keyring: krA }), null);
  assert.equal(readProfileKey(null, { kind, keyring: krA }), null);
  assert.equal(readProfileKey(prof({ apiKeySealed: "sk1:bad" }), { kind, keyring: krA }), null);
  const throwing = { open() { throw new Error("boom"); }, seal() { throw new Error("boom"); } };
  assert.equal(readProfileKey(prof({ apiKeySealed: sealedOf(b) }), { kind, keyring: throwing }), null);
});

// ─── seal for storage ────────────────────────────────────────────────────────
test("seal: plaintext + sealed -> the plaintext is sealed and replaces it; apiKey blanked", () => {
  const a = sentinel(), b = sentinel();
  const out = sealProfileForStorage(prof({ apiKey: a, apiKeySealed: sealedOf(b) }), { kind, keyring: krA });
  assert.equal(out.apiKey, "");
  assert.match(out.apiKeySealed, SK1);
  assert.equal(readProfileKey(out, { kind, keyring: krA }), a);
  assert.equal(out.name, "Groq");
});

test("seal: idempotent on a sealed profile, unchanged with no key, input never mutated", () => {
  const a = sentinel();
  const once = sealProfileForStorage(prof({ apiKey: a }), { kind, keyring: krA });
  const twice = sealProfileForStorage(once, { kind, keyring: krA });
  assert.deepEqual(twice, once);
  const keyless = prof({ apiKey: "" });
  assert.deepEqual(sealProfileForStorage(keyless, { kind, keyring: krA }), keyless);
  const keylessNoField = prof();
  assert.deepEqual(sealProfileForStorage(keylessNoField, { kind, keyring: null }), keylessNoField);
  const input = prof({ apiKey: a });
  const snapshot = JSON.stringify(input);
  sealProfileForStorage(input, { kind, keyring: krA });
  assert.equal(JSON.stringify(input), snapshot);
});

test("seal: a plaintext key with no keyring refuses (value-free), never stores it", () => {
  const a = sentinel();
  assert.throws(() => sealProfileForStorage(prof({ apiKey: a }), { kind, keyring: null }),
    (e) => e.code === PROFILE_KEY_SEAL_UNAVAILABLE && !String(e.message).includes(a) && !String(e.stack).includes(a));
  const liar = { open: () => null, seal: () => `ps1:${a}` };
  assert.throws(() => sealProfileForStorage(prof({ apiKey: a }), { kind, keyring: liar }), (e) => e.code === PROFILE_KEY_SEAL_UNAVAILABLE);
});

test("seal: a ps1: or keep in apiKeySealed never survives into storage form", () => {
  const out = sealProfileForStorage(prof({ apiKeySealed: strayPs1() }), { kind, keyring: krA });
  assert.equal("apiKeySealed" in out, false);
  assert.equal(JSON.stringify(out).includes("ps1:"), false);
  assert.equal("apiKeySealed" in sealProfileForStorage(prof({ apiKeySealed: "keep" }), { kind, keyring: krA }), false);
});

// ─── submitted key (blank-field rule) ────────────────────────────────────────
test("submitted: edit+blank keeps the stored key, create+blank is none, non-blank seals", () => {
  const a = sentinel(), b = sentinel();
  const existing = sealProfileForStorage(prof({ apiKey: a }), { kind, keyring: krA });
  for (const blank of ["", "   ", undefined, null]) {
    const kept = applySubmittedKey(existing, blank, { mode: "edit", kind, keyring: krA });
    assert.equal(kept.apiKeySealed, existing.apiKeySealed);
    const created = applySubmittedKey(existing, blank, { mode: "create", kind, keyring: krA });
    assert.equal("apiKeySealed" in created, false);
    assert.equal(created.apiKey || "", "");
  }
  const edited = applySubmittedKey(existing, `  ${b}  `, { mode: "edit", kind, keyring: krA });
  assert.equal(edited.apiKey, "");
  assert.equal(readProfileKey(edited, { kind, keyring: krA }), b);
  const made = applySubmittedKey(prof(), b, { mode: "create", kind, keyring: krA });
  assert.match(made.apiKeySealed, SK1);
  assert.throws(() => applySubmittedKey(prof(), b, { mode: "create", kind, keyring: null }), (e) => e.code === PROFILE_KEY_SEAL_UNAVAILABLE);
});

test("strip: removes both fields and nothing else", () => {
  const out = stripProfileKeys(prof({ apiKey: sentinel(), apiKeySealed: sealedOf(sentinel()) }));
  assert.equal("apiKey" in out, false);
  assert.equal("apiKeySealed" in out, false);
  assert.equal(out.name, "Groq");
});

const localWith = (plain) => sealProfileForStorage(prof({ apiKey: plain }), { kind, keyring: krA });

test("no storage-form output ever contains ps1:", () => {
  const a = sentinel();
  const outs = [
    sealProfileForStorage(prof({ apiKey: a }), { kind, keyring: krA }),
    sealProfileForStorage(prof({ apiKeySealed: strayPs1() }), { kind, keyring: krA }),
    sealProfileForStorage(prof({ apiKeySealed: "keep" }), { kind, keyring: krA }),
    applySubmittedKey(prof(), a, { mode: "create", kind, keyring: krA }),
  ];
  for (const o of outs) assert.equal(JSON.stringify(o).includes("ps1:"), false);
});

test("a planted plaintext never appears in an error or in a returned value (except the read result)", () => {
  const a = sentinel();
  const trap = { open() { throw new Error(a); }, seal() { throw new Error(a); } };
  const run = (fn) => { try { return fn(); } catch (e) { assert.equal(`${e.message}${e.stack}`.includes(a), false); return null; } };
  const results = [
    run(() => sealProfileForStorage(prof({ apiKey: a }), { kind, keyring: trap })),
    run(() => applySubmittedKey(prof(), a, { mode: "create", kind, keyring: trap })),
  ];
  for (const r of results) assert.equal(JSON.stringify(r ?? null).includes(a), false);
});

// ─── round 2 ─────────────────────────────────────────────────────────────────
test("none: a trimmed exact `none` is no key everywhere (stored as apiKey \"\", never sealed, never a failure)", () => {
  for (const none of ["none", "  none\n"]) {
    const out = sealProfileForStorage(prof({ apiKey: none }), { kind, keyring: krA });
    assert.equal(out.apiKey, "");
    assert.equal("apiKeySealed" in out, false);
    // Not even a keyring is needed: nothing is sealed.
    assert.equal(sealProfileForStorage(prof({ apiKey: none }), { kind, keyring: null }).apiKey, "");
    assert.equal(readProfileKey(prof({ apiKey: none }), { kind, keyring: krA }), null);
    // A submitted "none" is an explicit no-key, in both modes.
    for (const mode of ["create", "edit"]) {
      const sub = applySubmittedKey(localWith(sentinel()), none, { mode, kind, keyring: krA });
      assert.equal("apiKeySealed" in sub, false);
      assert.equal(sub.apiKey, "");
    }
  }
  // The casing rule is P1a's: only the exact lower-case sentinel is "no key".
  const upper = sealProfileForStorage(prof({ apiKey: "None" }), { kind, keyring: krA });
  assert.match(upper.apiKeySealed, SK1);
});

test("edit + blank re-normalises: stray ps1/keep dropped, legacy plaintext sealed, a sealed key kept", () => {
  const l = sentinel();
  const stray = applySubmittedKey(prof({ apiKeySealed: "keep" }), "", { mode: "edit", kind, keyring: krA });
  assert.equal("apiKeySealed" in stray, false);
  const ps = applySubmittedKey(prof({ apiKeySealed: strayPs1() }), "  ", { mode: "edit", kind, keyring: krA });
  assert.equal(JSON.stringify(ps).includes("ps1:"), false);
  const legacy = applySubmittedKey(prof({ apiKey: l }), undefined, { mode: "edit", kind, keyring: krA });
  assert.equal(legacy.apiKey, "");
  assert.equal(readProfileKey(legacy, { kind, keyring: krA }), l);
  assert.equal(JSON.stringify(legacy).includes(l), false);
  const sealed = localWith(sentinel());
  assert.equal(applySubmittedKey(sealed, "", { mode: "edit", kind, keyring: krA }).apiKeySealed, sealed.apiKeySealed);
  assert.throws(() => applySubmittedKey(prof({ apiKey: l }), "", { mode: "edit", kind, keyring: null }),
    (e) => e.code === PROFILE_KEY_SEAL_UNAVAILABLE && !String(e.message).includes(l));
});

test("seal: a non-string apiKey does not survive into storage", () => {
  for (const junk of [5, null, {}, [], true]) {
    const out = sealProfileForStorage(prof({ apiKey: junk }), { kind, keyring: krA });
    assert.equal(out.apiKey, "");
    assert.equal("apiKeySealed" in out, false);
    const withSealedKey = sealProfileForStorage(prof({ apiKey: junk, apiKeySealed: sealedOf(sentinel()) }), { kind, keyring: krA });
    assert.equal(withSealedKey.apiKey, "");
    assert.match(withSealedKey.apiKeySealed, SK1);
  }
});

test("submitted: an unknown or missing mode throws a value-free error and never drops the key", () => {
  const a = sentinel();
  const existing = localWith(a);
  for (const mode of [undefined, null, "", "update", "EDIT", 1]) {
    assert.throws(() => applySubmittedKey(existing, a, { mode, kind, keyring: krA }),
      (e) => e.code === "PROFILE_KEY_MODE_INVALID" && !String(e.message + e.stack).includes(a));
    assert.throws(() => applySubmittedKey(existing, "", { mode, kind, keyring: krA }), (e) => e.code === "PROFILE_KEY_MODE_INVALID");
  }
  assert.throws(() => applySubmittedKey(existing, "", {}), (e) => e.code === "PROFILE_KEY_MODE_INVALID");
});

// ─── static guard (design §4 Guards) ─────────────────────────────────────────
test.todo("static: no production file but profile-keys.js writes a non-empty apiKey into the four blobs " +
  "(not expressible yet: the settings sections, kiosk profiles.js and roles-api still write apiKey directly until the readers/writers are rewired in PR 3)");

test("the helper imports no identity or mint code, and only the gateway's keyring install imports it", () => {
  const src = readFileSync(new URL("../servers/gateway/ai/profile-keys.js", import.meta.url), "utf8");
  assert.equal(/sharing\/identity|secret-box|createKeychainKey|loadKeychainKey/.test(src), false);
  const root = new URL("..", import.meta.url).pathname;
  const hits = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "tests"].includes(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.m?js$/.test(e.name) && !p.endsWith("ai/profile-keys.js")) {
        if (/(?:from|import\(|require\()\s*["'][^"']*profile-keys\.js["']/.test(readFileSync(p, "utf8"))) hits.push(p.slice(root.length));
      }
    }
  };
  for (const d of ["servers", "scripts", "bundles"]) { try { walk(join(root, d)); } catch { /* absent */ } }
  // Profile keys never travel, so instance sync does not import it; the one importer is
  // the gateway's boot install of the profile keyring (the reader seam's opener).
  assert.deepEqual(hits.sort(), ["servers/gateway/keychain/profile-keys-install.js"]);
});
