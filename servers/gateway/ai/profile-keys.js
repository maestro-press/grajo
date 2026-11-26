/**
 * The profile-key helper (profile-key design §2.3): the ONE module that handles a
 * profile's API key at rest. A "profile" is an entry of the `ai_profiles` /
 * `tts_profiles` / `stt_profiles` / `vision_profiles` blobs.
 *
 * Fields on a profile object:
 *   apiKey         legacy plaintext. Always "" once sealed; a NON-EMPTY value always
 *                  wins over apiKeySealed (it is the newer write from an older writer).
 *   apiKeySealed   `sk1:...` at rest, absent when there is no key.
 *
 * Profile keys are DEVICE-LOCAL: instance sync never carries them (it strips both
 * fields on the way out and restores this instance's own on the way in), so nothing
 * here deals with a key in transit.
 *
 * The functions are PURE over a parsed profile object plus a keyring:
 *
 *   keyring = { open(slotId, stored) -> plaintext|null, seal(slotId, plaintext) -> sk1 }
 *             (provider-key-box.js `makeProfileKeyring(key)` builds one; slot id is
 *             `<kind>/<profileId>`). NO keyring means "this is not the gateway": every
 *             read is null. The helper installs and mints nothing and imports no
 *             identity, so a process that was never handed a keyring (a stdio server,
 *             a bundle, a bot) can never open a key.
 *
 * Nothing here logs. Errors are fixed, value-free sentences with a code.
 *
 * Its one production caller is the gateway's boot install of the profile keyring
 * (servers/gateway/keychain/profile-keys-install.js).
 */
import { PROFILE_KINDS } from "../keychain/provider-key-box.js";
import { isProfileKeyEnvelope, isValidProfileId } from "../../shared/provider-key-shape.js";

export const PROFILE_KEY_SEAL_UNAVAILABLE = "PROFILE_KEY_SEAL_UNAVAILABLE";
function refuse(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isObj(v) { return v != null && typeof v === "object" && !Array.isArray(v); }
/**
 * The key text of a value: trimmed, and "" for anything that is not a key. The exact
 * trimmed `none` is the sentinel a keyless row has always used (providerKeyFp and
 * parseStoredKey in provider-key-shape.js compare it case-sensitively, so `None` IS a
 * key); it is NEVER sealed and never counts as a failure. A keyless profile stores
 * `apiKey: ""` with no `apiKeySealed`, the form an empty key has today; the readers that
 * want a placeholder (`apiKey || "none"`) keep working unchanged.
 */
function trimmed(v) {
  if (typeof v !== "string") return "";
  const t = v.trim();
  return t === "none" ? "" : t;
}
function slotOf(kind, profile) {
  const id = isObj(profile) ? profile.id : undefined;
  if (!PROFILE_KINDS.includes(kind) || !isValidProfileId(id)) return null;
  return `${kind}/${id}`;
}
function usableKeyring(keyring) {
  return keyring && typeof keyring.open === "function" && typeof keyring.seal === "function" ? keyring : null;
}
/** A copy of the profile with both key fields removed. */
function bare(profile) {
  const out = { ...profile };
  delete out.apiKey;
  delete out.apiKeySealed;
  return out;
}
/** A copy with the key fields set from `sealed` (an sk1, or null for none). */
function withSealed(profile, sealed) {
  const out = bare(profile);
  if (typeof sealed === "string" && sealed !== "") { out.apiKeySealed = sealed; out.apiKey = ""; }
  else if (Object.hasOwn(profile, "apiKey")) out.apiKey = "";
  return out;
}

/**
 * The plaintext key of a profile, or null. A non-empty plaintext `apiKey` wins; else the
 * `sk1:` is opened with the keyring. No keyring, no slot, or anything that does not open:
 * null. Never throws.
 *
 * @param {object} profile
 * @param {{kind: string, keyring?: object|null}} opts
 * @returns {string|null}
 */
export function readProfileKey(profile, { kind, keyring } = {}) {
  try {
    const kr = usableKeyring(keyring);
    const slot = slotOf(kind, profile);
    if (!kr || !slot) return null;
    const plain = trimmed(profile.apiKey);
    if (plain !== "") return plain;
    if (!isProfileKeyEnvelope(profile.apiKeySealed)) return null;
    const opened = kr.open(slot, profile.apiKeySealed);
    return typeof opened === "string" && opened !== "" ? opened : null;
  } catch {
    return null;
  }
}

/**
 * The profile in storage form: a key is `apiKeySealed: sk1:...` with `apiKey: ""`
 * (a non-empty plaintext wins and replaces the sealed value). A profile with no key is
 * returned unchanged; an already-sealed one is returned as is (idempotent). An
 * `apiKeySealed` that is not an `sk1:` shape (a retired `ps1:` or "keep", junk) is dropped: a
 * storage-form profile never carries one. Throws PROFILE_KEY_SEAL_UNAVAILABLE rather than
 * leave a plaintext key unsealed.
 *
 * @param {object} profile
 * @param {{kind: string, keyring?: object|null}} opts
 * @returns {object}
 */
export function sealProfileForStorage(profile, { kind, keyring } = {}) {
  if (!isObj(profile)) return profile;
  const plain = trimmed(profile.apiKey);
  if (plain !== "") {
    const kr = usableKeyring(keyring);
    const slot = slotOf(kind, profile);
    if (!kr || !slot) throw refuse(PROFILE_KEY_SEAL_UNAVAILABLE, "Crow cannot seal a saved profile key on this instance.");
    let sealed;
    try { sealed = kr.seal(slot, plain); } catch { sealed = null; }
    if (typeof sealed !== "string" || !isProfileKeyEnvelope(sealed)) {
      throw refuse(PROFILE_KEY_SEAL_UNAVAILABLE, "Crow cannot seal a saved profile key on this instance.");
    }
    return withSealed(profile, sealed);
  }
  if (isProfileKeyEnvelope(profile.apiKeySealed)) {
    return profile.apiKey === "" ? { ...profile } : withSealed(profile, profile.apiKeySealed);
  }
  // No key. A stray non-sk1 `apiKeySealed` ("keep", a ps1) must not reach storage, and
  // an `apiKey` that is not a key ("none", whitespace, a non-string) is stored as "".
  if (Object.hasOwn(profile, "apiKeySealed") || (Object.hasOwn(profile, "apiKey") && profile.apiKey !== "")) {
    return withSealed(profile, null);
  }
  return { ...profile };
}

/**
 * The blank-field rule of the settings forms (design §2.3). Edit + blank keeps the stored
 * `apiKeySealed` (the profile is returned as it is); create + blank means no key; a
 * non-blank submission is sealed. Returns a new profile object.
 *
 * @param {object} existing the profile being edited, or the new profile's base fields
 * @param {unknown} submittedKey
 * @param {{mode: "create"|"edit", kind: string, keyring?: object|null}} opts
 */
export function applySubmittedKey(existing, submittedKey, { mode, kind, keyring } = {}) {
  if (mode !== "create" && mode !== "edit") {
    throw refuse("PROFILE_KEY_MODE_INVALID", "applySubmittedKey: mode must be create or edit");
  }
  const base = isObj(existing) ? existing : {};
  // An explicit `none` is "no key" (the sentinel), in both modes: never sealed.
  if (typeof submittedKey === "string" && submittedKey.trim() === "none") return withSealed(base, null);
  const typed = trimmed(submittedKey);
  if (typed === "") {
    return mode === "edit" ? sealProfileForStorage(base, { kind, keyring }) : bare(base);
  }
  return sealProfileForStorage({ ...base, apiKey: typed }, { kind, keyring });
}

/** Both key fields removed (the switch to `auto` / pointer mode). */
export function stripProfileKeys(profile) {
  return isObj(profile) ? bare(profile) : profile;
}
