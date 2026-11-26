/**
 * Profile keys are DEVICE-LOCAL (orchestrator decision, 2026-11-25).
 *
 * The four settings whose profiles carry a provider API key (`ai_profiles`,
 * `tts_profiles`, `stt_profiles`, `vision_profiles`) still sync, but the keys inside
 * them never leave the instance:
 *
 *   - outbound, every emit path removes `apiKey` and `apiKeySealed` from every
 *     profile before the entry is signed (`stripProfileKeysFromSettingRow`);
 *   - inbound, after the LWW decision says an entry applies, every incoming profile
 *     loses whatever key field it carried and gets THIS instance's own key for the
 *     same profile id, if it has one (`restoreLocalProfileKeys`).
 *
 * So no instance ever infers anything about a key from another instance's blob, and
 * no key byte ever rides a feed, the outbox or a peer's database.
 *
 * Pure, and its only import is the endpoint normalizer instance-sync.js already
 * imports (servers/shared/provider-endpoint.js), so instance-sync.js (which a bot
 * process loads for its pure helpers) and the stdio outbox door
 * (servers/shared/sync-emit.js) import it statically without reaching the keychain,
 * the key box or the profile-key helper (tests/profile-key-local-lazy-import).
 * Nothing here returns, logs or throws a key value.
 *
 * Two real blob shapes are handled: an array of profiles (`[{id, ...}]`, what every
 * writer stores today) and an object map (`{<id>: {...}}`). Any other JSON value
 * (null, a number, a string) carries no profile key field and passes as it is.
 */
import { providerEndpointKey } from "./provider-endpoint.js";

export const PROFILE_KEY_SETTINGS = Object.freeze(["ai_profiles", "tts_profiles", "stt_profiles", "vision_profiles"]);

/** The two fields that hold a profile key (legacy plaintext, and the at-rest `sk1:`). */
export const PROFILE_KEY_FIELDS = Object.freeze(["apiKey", "apiKeySealed"]);

export function isProfileKeySetting(key) {
  return typeof key === "string" && PROFILE_KEY_SETTINGS.includes(key);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function withoutKeyFields(profile) {
  if (!isPlainObject(profile)) return profile;
  const out = { ...profile };
  for (const f of PROFILE_KEY_FIELDS) delete out[f];
  return out;
}

/** Parse a stored/incoming blob. `{ ok: false }` when it is not JSON. */
function parseBlob(value) {
  if (typeof value !== "string") return { ok: false };
  try {
    return { ok: true, parsed: JSON.parse(value) };
  } catch {
    return { ok: false };
  }
}

/**
 * One blob with both key fields removed from every profile.
 *
 * `""` passes through unchanged (it carries no profile). A value that does not
 * parse passes through unchanged with `unparseable: true` (it cannot carry a parsed
 * key field; the caller logs one line, never the value). A parsed value is
 * re-serialized only when a key field was actually removed, so a keyless blob goes
 * out byte-for-byte as stored.
 *
 * @param {unknown} value
 * @returns {{ value: unknown, stripped: boolean, unparseable: boolean }}
 */
export function stripProfileKeysFromValue(value) {
  if (value === "" || value === null || value === undefined) return { value, stripped: false, unparseable: false };
  const p = parseBlob(value);
  if (!p.ok) return { value, stripped: false, unparseable: true };
  const has = (o) => isPlainObject(o) && PROFILE_KEY_FIELDS.some((f) => Object.hasOwn(o, f));
  let next;
  if (Array.isArray(p.parsed)) {
    if (!p.parsed.some(has)) return { value, stripped: false, unparseable: false };
    next = p.parsed.map(withoutKeyFields);
  } else if (isPlainObject(p.parsed)) {
    if (!Object.values(p.parsed).some(has)) return { value, stripped: false, unparseable: false };
    next = Object.fromEntries(Object.entries(p.parsed).map(([k, v]) => [k, withoutKeyFields(v)]));
  } else {
    return { value, stripped: false, unparseable: false };
  }
  return { value: JSON.stringify(next), stripped: true, unparseable: false };
}

/**
 * The outbound strip for one `dashboard_settings` row (any table/key may be passed;
 * only the four profile settings are touched). Returns a NEW row when it changed
 * anything, else the same row. Logs one line, naming only the setting, for an
 * unparseable value.
 * @param {object} row
 * @returns {object}
 */
/** Setting keys whose unparseable value was already logged by this process (once each). */
const _warnedUnparseable = new Set();

export function stripProfileKeysFromSettingRow(row) {
  if (!row || typeof row !== "object" || !isProfileKeySetting(row.key)) return row;
  const r = stripProfileKeysFromValue(row.value);
  if (r.unparseable) {
    if (!_warnedUnparseable.has(row.key)) {
      _warnedUnparseable.add(row.key);
      console.warn(`[profile-keys] ${row.key}: value is not JSON; sent as stored (it carries no profile key field)`);
    }
    return row;
  }
  return r.stripped ? { ...row, value: r.value } : row;
}

/** The profile kind of each setting. */
const KIND_OF_SETTING = Object.freeze({ ai_profiles: "ai", tts_profiles: "tts", stt_profiles: "stt", vision_profiles: "vision" });
/** Kinds whose profile may be in pointer mode (`provider_id` names a providers row). */
const POINTER_KINDS = new Set(["ai", "vision"]);

function hasKeyField(p) {
  return isPlainObject(p) && PROFILE_KEY_FIELDS.some((f) => Object.hasOwn(p, f));
}
function shapeOf(parsed) {
  return Array.isArray(parsed) ? "array" : isPlainObject(parsed) ? "map" : "other";
}
/** [id, profile] pairs of a parsed blob, in order (array: `p.id`; map: the map key). */
function entriesOf(parsed) {
  if (Array.isArray(parsed)) return parsed.map((p) => [isPlainObject(p) && typeof p.id === "string" && p.id !== "" ? p.id : null, p]);
  if (isPlainObject(parsed)) return Object.entries(parsed).map(([k, p]) => [k, p]);
  return [];
}
/** Same stored value: absent, null and "" are all "none"; anything else must be identical. */
function sameRaw(a, b) {
  const none = (v) => v === undefined || v === null || v === "";
  if (none(a) && none(b)) return true;
  return typeof a === typeof b && (typeof a !== "object" ? a === b : JSON.stringify(a) === JSON.stringify(b));
}

/**
 * How an incoming profile relates to OUR keyed local profile of the same id:
 *   "moved"   - its destination moved (our key must not follow it): keep ours whole;
 *   "pointer" - it is now in pointer mode under a different (or newly set)
 *               `provider_id`: it applies, but carries no key (pointer mode uses the
 *               providers row's key and endpoint, which the providers hold covers);
 *   "same"    - a non-destination edit (name, model, voice, ...): it applies with our key.
 *
 * A destination move is: `provider_id` going from set to unset (pointer -> direct),
 * a change of `provider`, or a change of `providerEndpointKey(baseUrl)`. Fields per
 * kind: ai `provider`/`baseUrl`/`provider_id`; tts and stt `provider`/`baseUrl`;
 * vision `baseUrl`/`provider_id` and `provider` when either side has it.
 */
function destinationRelation(kind, local, incoming) {
  // Judged on the RAW stored values, exactly as the readers see them: a reader
  // matches `provider` exactly for its default URL ("openrouter", "meta"), so a
  // trimmed comparison here would call "openrouter " unchanged while the reader
  // sends our key to a different service. Any difference in a destination field is
  // a move, except a baseUrl that names the same endpoint (trailing slash).
  if (POINTER_KINDS.has(kind) && !sameRaw(local.provider_id, incoming.provider_id)) {
    // Readers enter pointer mode on any truthy provider_id; pointer mode never uses
    // the profile's own key, so a switch INTO pointer mode applies keyless.
    if (incoming.provider_id) return "pointer";
    if (local.provider_id) return "moved";
  }
  const compareProvider = kind !== "vision" || Object.hasOwn(local, "provider") || Object.hasOwn(incoming, "provider");
  if (compareProvider && !sameRaw(local.provider, incoming.provider)) return "moved";
  if (!sameRaw(local.baseUrl, incoming.baseUrl)) {
    const strOrNone = (v) => v === undefined || v === null || typeof v === "string";
    if (!strOrNone(local.baseUrl) || !strOrNone(incoming.baseUrl)) return "moved";
    if (providerEndpointKey(local.baseUrl) !== providerEndpointKey(incoming.baseUrl)) return "moved";
  }
  return "same";
}

/**
 * The value to store for an incoming profile blob that LWW says applies.
 *
 * Every incoming profile loses `apiKey`/`apiKeySealed` (whatever a peer put there:
 * an old peer's plaintext, an `sk1:` sealed under ITS keychain, junk). Then, for a
 * profile id whose LOCAL copy holds a key field, the incoming profile is judged
 * against that local copy (destinationRelation):
 *   - a non-destination edit applies and gets THIS instance's key fields, verbatim;
 *   - a destination move (provider, endpoint, pointer -> direct) is NOT applied for
 *     that id: the WHOLE local profile (endpoint and key) is kept in its place, so our
 *     key is never attached to an endpoint a peer chose. A bot with crow.db write on a
 *     peer could otherwise move a profile and collect our key on its next request.
 *     LIMIT, deliberate (parity with the providers endpoint hold): a legitimate move
 *     made on another box does not reach a box that holds a key for that profile
 *     until its owner edits it there. A held-conflict notice is a follow-up;
 *   - a switch into pointer mode (a new provider_id) applies, keyless.
 * Only the FIRST incoming entry with a given id can get our key; a later duplicate
 * gets none (an extra copy marked default must not carry it). A profile absent
 * locally, or keyless locally, arrives keyless; a profile the incoming blob omits is
 * gone (ordinary LWW).
 *
 * When the local blob holds any key and its shape differs from the incoming one
 * (array vs map, or a container vs anything else) the result is `{ keep: true,
 * reason: "shape" }`: the caller leaves the local row unchanged. `""` applies as
 * `""`. An incoming value that does not parse is `{ keep: true, reason:
 * "unparseable" }`. A local value that does not parse holds no key. Never throws.
 *
 * @param {unknown} incomingValue
 * @param {unknown} localValue
 * @param {string} [settingKey] one of PROFILE_KEY_SETTINGS (decides the fields judged)
 * @returns {{ keep: true, reason: string } | { keep: false, value: string, moved: number }}
 */
export function restoreLocalProfileKeys(incomingValue, localValue, settingKey = "ai_profiles") {
  try {
    if (incomingValue === "" || incomingValue === null || incomingValue === undefined) return { keep: false, value: "", moved: 0 };
    const inc = parseBlob(incomingValue);
    if (!inc.ok) return { keep: true, reason: "unparseable" };
    const kind = KIND_OF_SETTING[settingKey] || "ai";
    const loc = parseBlob(localValue);
    // id -> the FIRST local profile with that id, only when it holds a key field.
    const keyedLocal = new Map();
    const seenLocal = new Set();
    if (loc.ok) {
      for (const [id, p] of entriesOf(loc.parsed)) {
        if (id === null || seenLocal.has(id)) continue;
        seenLocal.add(id);
        if (hasKeyField(p)) keyedLocal.set(id, p);
      }
    }
    if (keyedLocal.size > 0 && shapeOf(loc.parsed) !== shapeOf(inc.parsed)) return { keep: true, reason: "shape" };
    let moved = 0;
    const used = new Set();
    const restore = (id, p) => {
      if (!isPlainObject(p)) return p;
      const out = withoutKeyFields(p);
      if (id === null || used.has(id)) return out;
      used.add(id);
      const mine = keyedLocal.get(id);
      if (!mine) return out;
      const rel = destinationRelation(kind, mine, p);
      if (rel === "moved") { moved++; return { ...mine }; }
      if (rel === "pointer") return out;
      for (const f of PROFILE_KEY_FIELDS) if (Object.hasOwn(mine, f)) out[f] = mine[f];
      return out;
    };
    let next;
    if (Array.isArray(inc.parsed)) next = entriesOf(inc.parsed).map(([id, p]) => restore(id, p));
    else if (isPlainObject(inc.parsed)) next = Object.fromEntries(entriesOf(inc.parsed).map(([id, p]) => [id, restore(id, p)]));
    else next = inc.parsed;
    return { keep: false, value: JSON.stringify(next), moved };
  } catch {
    return { keep: true, reason: "error" };
  }
}
