/**
 * Crow Tax — AES-256-GCM Encryption for PII
 *
 * Encrypts sensitive data (SSN, names) before storing in SQLite.
 * Key is derived from CROW_TAX_ENCRYPTION_KEY via PBKDF2.
 *
 * Two on-disk formats:
 *   - encrypt()/decrypt() — an older release's format, one salted key per record. A value in
 *     it is refused by open() unless the caller asks for it explicitly: the one-time sealing
 *     pass (at-rest.js) is the only such caller, and only while its window is open.
 *   - createKeyring().seal()/open() — the current format (V2_PREFIX), one derived key per
 *     process, and a key id so a record nothing opens is reported instead of read as text.
 *     A sealed record is bound to its own associated-data label (table.column:rowId, see
 *     aadFor in at-rest.js), so a value moved to another row or column is damage.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, pbkdf2Sync, createHash } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const SALT_LENGTH = 16;
const KEY_LENGTH = 32;
// The older encrypt()/decrypt() format derives one key per record at this cost, and keeps it.
const LEGACY_KDF_ITERATIONS = 100000;
/** The cost of the one derivation the current format does per process. */
export const V2_KDF_ITERATIONS = 600000;
const KEY_ID_LENGTH = 8;
const KEY_ID_LABEL = "crow-tax-key-id";

/** Marks a record sealed in the current format (seal()/open() below). Values without it
 * were written by an older release: the per-record-salt format of encrypt()/decrypt(). */
export const V2_PREFIX = "crowtax:v2:";

/** A stored record that no available key opens. Carries a plain-language message. */
export class TaxKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = "TaxKeyError";
  }
}

const EXAMPLE_KEY_MESSAGE =
  "CROW_TAX_ENCRYPTION_KEY is the example value published in Crow's repository. Set a passphrase of your own in Extensions, and put the old one in CROW_TAX_ENCRYPTION_KEY_PREVIOUS so returns saved with it stay readable (they move to the new passphrase when the tax server next starts, or when each is saved).";

/** What a value in the older per-record format is told once the one-time upgrade has run. */
export const OLDER_FORMAT_MESSAGE =
  "This tax record is in an older format that is no longer accepted, now that the one-time upgrade has run.";

export function wrongKeyMessage() {
  return "These tax records were saved with a different encryption key. Put the key that saved them in CROW_TAX_ENCRYPTION_KEY (or, right after a change, the old one in CROW_TAX_ENCRYPTION_KEY_PREVIOUS) so they can be read and moved to the new key.";
}

// Derived keys, one per distinct (passphrase, salt) for the life of the process. Only the
// derived key is kept; the passphrase itself never goes in here.
const DERIVED = new Map();
let v2Derivations = 0;

function deriveOnce(passphrase, salt) {
  const id = createHash("sha256").update(String(passphrase)).update(salt).digest("hex");
  const hit = DERIVED.get(id);
  if (hit) return hit;
  const derived = pbkdf2Sync(passphrase, salt, V2_KDF_ITERATIONS, KEY_LENGTH, "sha256");
  v2Derivations++;
  DERIVED.set(id, derived);
  return derived;
}

/** How many PBKDF2 derivations for the current format this process has done. Test hook. */
export function kdfDerivationCount() {
  return v2Derivations;
}

const keyIdOf = (derived) => createHmac("sha256", derived).update(KEY_ID_LABEL).digest().subarray(0, KEY_ID_LENGTH);

/**
 * A keyring seals and opens records with one passphrase (and the one it replaced). The
 * salt is the instance's, so the derived key is computed once for the whole process.
 * `indexKey` is the stable 32 bytes an HMAC index column is built from.
 */
export function createKeyring({ salt, key, previous = "", indexKey = null } = {}) {
  if (!Buffer.isBuffer(salt) || salt.length !== SALT_LENGTH) {
    throw new Error("The tax key salt must be 16 bytes.");
  }
  if (indexKey !== null && (!Buffer.isBuffer(indexKey) || indexKey.length !== KEY_LENGTH)) {
    throw new Error("The tax index key must be 32 bytes.");
  }

  const current = key ? { passphrase: key, derived: deriveOnce(key, salt), keyId: null } : null;
  if (current) current.keyId = keyIdOf(current.derived);
  const prev = previous && previous !== key
    ? { passphrase: previous, derived: deriveOnce(previous, salt), keyId: null }
    : null;
  if (prev) prev.keyId = keyIdOf(prev.derived);
  const keys = [current, prev].filter(Boolean);

  /** Seal one record, bound to its own associated-data label (`aad`). */
  function seal(plain, aad) {
    if (typeof aad !== "string" || aad === "") {
      throw new Error("An associated-data label is required to seal a tax record.");
    }
    if (!current) throw new TaxKeyError("CROW_TAX_ENCRYPTION_KEY is not set: nothing can be saved.");
    if (isExampleKey(current.passphrase)) throw new Error(EXAMPLE_KEY_MESSAGE);
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, current.derived, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
    const packed = Buffer.concat([current.keyId, iv, cipher.getAuthTag(), ciphertext]);
    return V2_PREFIX + packed.toString("base64");
  }

  function open(stored, { allowPlaintext = false, allowLegacy = false, aad } = {}) {
    const text = typeof stored === "string" ? stored : String(stored ?? "");

    if (text.startsWith(V2_PREFIX)) {
      if (typeof aad !== "string" || aad === "") {
        throw new Error("An associated-data label is required to open a tax record.");
      }
      const packed = Buffer.from(text.slice(V2_PREFIX.length), "base64");
      if (packed.length <= KEY_ID_LENGTH + IV_LENGTH + TAG_LENGTH) {
        throw new Error("This tax record is damaged: it is too short to be a sealed record.");
      }
      const keyId = packed.subarray(0, KEY_ID_LENGTH);
      const match = keys.find((k) => k.keyId.equals(keyId));
      if (!match) throw new TaxKeyError(wrongKeyMessage());
      const iv = packed.subarray(KEY_ID_LENGTH, KEY_ID_LENGTH + IV_LENGTH);
      const tag = packed.subarray(KEY_ID_LENGTH + IV_LENGTH, KEY_ID_LENGTH + IV_LENGTH + TAG_LENGTH);
      const ciphertext = packed.subarray(KEY_ID_LENGTH + IV_LENGTH + TAG_LENGTH);
      let plain;
      try {
        const decipher = createDecipheriv(ALGORITHM, match.derived, iv);
        decipher.setAAD(Buffer.from(aad, "utf8"));
        decipher.setAuthTag(tag);
        plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      } catch {
        throw new Error("This tax record is damaged: it could not be opened with the key that sealed it.");
      }
      return { plain, format: "v2", usedPrevious: match === prev };
    }

    const trimmed = text.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      if (allowPlaintext) return { plain: text, format: "plaintext", usedPrevious: false };
      throw new Error("This tax record is not encrypted, and the one-time migration has already run. It cannot be read as text.");
    }

    // Written by an older release: the per-record-salt format, opened with whichever key seals it.
    // Only the one-time sealing pass asks for this, and only while its window is open: a value in
    // this format is bound to no row, so once the window has closed it is not read as a record.
    if (allowLegacy !== true) throw new TaxKeyError(OLDER_FORMAT_MESSAGE);
    for (const k of keys) {
      try {
        return { plain: decrypt(text, k.passphrase), format: "legacy", usedPrevious: k === prev };
      } catch { /* try the next key */ }
    }
    throw new TaxKeyError(wrongKeyMessage());
  }

  function hmac(value) {
    if (!indexKey) throw new Error("No tax index key: an index value cannot be computed.");
    return createHmac("sha256", indexKey).update(String(value)).digest("hex");
  }

  return {
    seal,
    open,
    hmac,
    // The passphrases themselves, for the file-level (CROWTAXDOC1) paths that derive their
    // own key per file. Derived keys are never handed out.
    currentKey: key || "",
    previousKey: previous || "",
    // Which key seals with now, as 16 hex characters ("" when there is no key): the same
    // id a sealed record carries at its front, so nothing has to be derived to say it.
    keyIdHex: current ? current.keyId.toString("hex") : "",
  };
}

/** True when an opened value is not already sealed in the current format with the current key. */
export function needsUpgrade(opened) {
  return !opened || opened.format !== "v2" || opened.usedPrevious === true;
}

// SHA-256 of the example key once published in this bundle's .env.example.
const PUBLISHED_EXAMPLE_KEYS = new Set(["113e3beef46e2a2ab77b0c3ea62ef37d823b82eab4f713a44af32bcdd2655365"]);

/** The example passphrase once published in this repo (matched by hash only, so no real
 * passphrase is ever refused for its shape). Only encryption refuses it; decrypt() still
 * opens data an install saved with it. */
export function isExampleKey(passphrase) {
  return PUBLISHED_EXAMPLE_KEYS.has(createHash("sha256").update(String(passphrase).trim()).digest("hex"));
}

/** Decrypt with the current passphrase, else the previous one (after a key change). */
export function decryptWithFallback(encoded, passphrases) {
  let last;
  for (const p of passphrases.filter(Boolean)) {
    try { return decrypt(encoded, p); } catch (err) { last = err; }
  }
  throw last || new Error("Encryption passphrase required (CROW_TAX_ENCRYPTION_KEY)");
}

function deriveKey(passphrase, salt) {
  // The older format's per-record key (one derivation per record, which is why the current
  // format above derives once per process).
  return pbkdf2Sync(passphrase, salt, LEGACY_KDF_ITERATIONS, KEY_LENGTH, "sha256");
}

/**
 * Encrypt a string. Returns base64-encoded: salt + iv + tag + ciphertext
 */
export function encrypt(plaintext, passphrase) {
  if (!passphrase) throw new Error("Encryption passphrase required (CROW_TAX_ENCRYPTION_KEY)");
  if (isExampleKey(passphrase)) throw new Error(EXAMPLE_KEY_MESSAGE);

  const salt = randomBytes(SALT_LENGTH);
  const key = deriveKey(passphrase, salt);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  let encrypted = cipher.update(plaintext, "utf8");
  encrypted = Buffer.concat([encrypted, cipher.final()]);
  const tag = cipher.getAuthTag();

  // Pack: salt(16) + iv(12) + tag(16) + ciphertext
  const packed = Buffer.concat([salt, iv, tag, encrypted]);
  return packed.toString("base64");
}

/**
 * Decrypt a base64-encoded encrypted string.
 */
export function decrypt(encoded, passphrase) {
  if (!passphrase) throw new Error("Encryption passphrase required (CROW_TAX_ENCRYPTION_KEY)");

  const packed = Buffer.from(encoded, "base64");
  const salt = packed.subarray(0, SALT_LENGTH);
  const iv = packed.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const tag = packed.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + TAG_LENGTH);
  const ciphertext = packed.subarray(SALT_LENGTH + IV_LENGTH + TAG_LENGTH);

  const key = deriveKey(passphrase, salt);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  let decrypted = decipher.update(ciphertext);
  decrypted = Buffer.concat([decrypted, decipher.final()]);
  return decrypted.toString("utf8");
}
