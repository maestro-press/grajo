/**
 * The profile-key READER seam (profile-key design §2.3).
 *
 * The four profile blobs (`ai_profiles`, `tts_profiles`, `stt_profiles`,
 * `vision_profiles`) may hold a profile key sealed at rest as
 * `apiKeySealed: "sk1:..."` with `apiKey: ""` (servers/gateway/ai/profile-keys.js
 * `sealProfileForStorage`). The keys are device-local: instance sync never carries
 * them, and keeps this instance's own on every receipt. The readers that hand a
 * key to an adapter (`includeKeys: true`) live in modules a bot process can load,
 * so they must not import the gateway's keychain, the box or the helper (the
 * bot import guard refuses that). The gateway INSTALLS the opener here at boot
 * (servers/gateway/keychain/profile-keys-install.js); everybody else calls
 * through it. Same pattern as servers/shared/provider-keyring.js.
 *
 * Deliberately dependency-free. Before an install (a stdio server, a bundle, a
 * bot, a CLI, a test) nothing opens: a sealed key reads as no key. A non-empty
 * plaintext `apiKey` always wins (precedence rule, design §2.2) and is returned
 * exactly as before, so a plaintext blob reads the same as it did yesterday.
 *
 * Nothing here logs, returns in an error or throws a key value.
 */

/** The one installation slot. */
const slot = { keyring: null, read: null };

/**
 * Install the gateway's profile keyring and opener.
 * @param {{keyring?: {open: Function, seal: Function}|null,
 *          read?: ((profile: object, kind: string) => string|null)|null}} impl
 */
export function installProfileKeys(impl = {}) {
  const kr = impl?.keyring;
  slot.keyring = kr && typeof kr.open === "function" && typeof kr.seal === "function" ? kr : null;
  slot.read = typeof impl?.read === "function" ? impl.read : null;
}

/** Forget the installed implementation (the test seam). */
export function clearProfileKeys() {
  slot.keyring = null;
  slot.read = null;
}

/** The installed profile keyring, or null (not the gateway, or no usable keychain key). */
export function installedProfileKeyring() {
  return slot.keyring;
}

/**
 * One profile's usable key, or null. A non-empty plaintext `apiKey` wins (it is
 * returned untouched, exactly as the readers did before); otherwise an
 * `apiKeySealed` is opened through the installed reader. Never throws.
 * @param {object} profile
 * @param {"ai"|"tts"|"stt"|"vision"} kind
 * @returns {string|null}
 */
export function profileKeyOf(profile, kind) {
  try {
    if (!profile || typeof profile !== "object") return null;
    if (typeof profile.apiKey === "string" && profile.apiKey.trim() !== "") return profile.apiKey;
    if (typeof profile.apiKeySealed !== "string" || profile.apiKeySealed === "" || !slot.read) return null;
    const opened = slot.read(profile, kind);
    return typeof opened === "string" && opened !== "" ? opened : null;
  } catch {
    return null;
  }
}

/**
 * The `includeKeys: true` form of a parsed profile list: each profile whose key is
 * sealed gets its opened key in `apiKey` (`""` when it cannot be opened here) and
 * loses `apiKeySealed`; a profile with a plaintext key, or with no key, is returned
 * as it is. Non-array input is returned unchanged. Never throws.
 * @param {unknown} profiles
 * @param {"ai"|"tts"|"stt"|"vision"} kind
 */
export function withOpenedProfileKeys(profiles, kind) {
  if (!Array.isArray(profiles)) return profiles;
  return profiles.map((p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) return p;
    if (!Object.hasOwn(p, "apiKeySealed")) return p;
    if (typeof p.apiKey === "string" && p.apiKey.trim() !== "") {
      const { apiKeySealed, ...rest } = p;
      return rest;
    }
    const key = profileKeyOf(p, kind);
    const { apiKeySealed, ...rest } = p;
    return { ...rest, apiKey: key ?? "" };
  });
}

/** The `includeKeys: false` form: both key fields removed. */
export function withoutProfileKeys(profiles) {
  if (!Array.isArray(profiles)) return profiles;
  return profiles.map((p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) return p;
    const { apiKey, apiKeySealed, ...rest } = p;
    return rest;
  });
}
