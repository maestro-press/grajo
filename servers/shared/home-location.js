/**
 * The HOME LOCATION — the owner's street, city, region and postal code — as the gateway needs it
 * (For You's weather falls back to the home city when the owner has saved no weather city).
 *
 * It lives at `<CROW_HOME>/secrets/home-location.json`:
 *
 *   { v: 1, street, city, region, postal, updated_at }
 *
 * WHY the file and not a setting: `crow.db` is bound READ-WRITE into every contained bot, so a
 * home address stored there is a value a bot could rewrite (or read). The secrets directory is
 * never bound into a sandbox. The file format is deliberately small and flat: every field is a
 * string (empty allowed), at least one of `city`/`postal` must be non-empty, `street` is capped at
 * 200 characters and every other field at 80, the whole file at 4096 bytes, and no field may carry
 * a control character — an address is one line of text per part, never a place to smuggle bytes.
 *
 * The read rules are copied from `servers/shared/bot-storage-key.js`, and for the same reason:
 * the DIRECTORY must be a real (not symlinked) directory this user alone owns at mode 0700 exactly,
 * and the FILE must be a regular file this user alone can read (no group/other bits), reached
 * without a symlink (`O_NOFOLLOW`) and fstat'ed on the descriptor that was opened — so the file
 * judged is the file read even if the path is replaced a moment later. Nothing here repairs
 * anything: a directory someone loosened is a refusal, never a chmod.
 *
 * HOST-SIDE ONLY (see tests/bot-seed-import-guard.test.js): it imports node builtins and nothing
 * else — no database, no gateway module — so nothing it pulls in could open crow.db. It never
 * caches: every call reads the file, so an operator's edit lands on the next read.
 *
 * THE CONTEXT LINE (`homeContext`) is built from a result the CALLER already read — this module's
 * trigger tests and line builder never open anything, so a consumer decides when (and for whose
 * turn) the address is even looked up. The line carries the city and ZIP only, and the full street
 * address only when the owner's own words ask for distance or directions (design Q1a): most of the
 * exposure goes away, and the full address is a deliberate answer to a question that needs it.
 * The triggers are matched on the OWNER's words only — whole words, case-insensitive — and a
 * `[Crow]` line is stripped first, defensively, because model-written text is not the owner's.
 *
 * A FAULT CARRIES A CODE AND NOTHING ELSE. `{fault: "file_mode"}`, never the text it read: the
 * address must not end up in a log line through an error object.
 *
 * THE COPIES (design §6, C1). The model may repeat what it was told, so every gateway write a
 * model's text reaches runs `redactHome(text, location)` — the saved STREET is replaced by
 * `[home address]`, and so is the whole address when it is written out; the city and ZIP alone are
 * left alone (Q1a: they are not the secret). `carriesHome(value, location)` answers the other half:
 * a memory or board write whose args carry the street is REFUSED with one fixed sentence, never
 * stored. The live reply the owner sees is not touched — only stored copies.
 *
 * Those writers are, most of them, bot-reachable servers, and this store is host-only, so they do
 * not import it: they ask `servers/shared/home-guard.js` (an import-free seam) and the gateway
 * installs this store into that seam at boot with `installHomeGuardSeam` below. `redactHome` and
 * `carriesHome` themselves are pure: a location is passed in, so a caller that already read the
 * store (or has none) never touches the file twice.
 */

import {
  chmodSync, closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { HOME_LOCATION_REFUSAL, installHomeGuard } from "./home-guard.js";

/** The exact sentence a tool returns when a write would carry the address (design §3/§6). */
export { HOME_LOCATION_REFUSAL };

/** The file's name inside `<CROW_HOME>/secrets`. */
export const HOME_LOCATION_FILE = "home-location.json";
/** A home location is a few hundred bytes; anything this large is not one. */
export const HOME_LOCATION_MAX_BYTES = 4096;
/** The street is the long field; every other part is a name or a code. */
export const HOME_LOCATION_STREET_MAX = 200;
export const HOME_LOCATION_FIELD_MAX = 80;
/** The record's version (`v`); a file of another version is not read as this one. */
export const HOME_LOCATION_VERSION = 1;

const SECRETS_MODE = 0o700;
const FILE_MODE = 0o600;
/** C0, DEL and C1: an address part is one line of printable text. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
/** The fields, in the order they are joined, with each one's length cap. */
const FIELDS = Object.freeze([
  ["street", HOME_LOCATION_STREET_MAX],
  ["city", HOME_LOCATION_FIELD_MAX],
  ["region", HOME_LOCATION_FIELD_MAX],
  ["postal", HOME_LOCATION_FIELD_MAX],
]);

/** `<CROW_HOME>/secrets/home-location.json`. */
export function homeLocationPath(crowHome) {
  return join(String(crowHome), "secrets", HOME_LOCATION_FILE);
}

/** The home a caller passed, or null when it passed none (never a guess at this box's home). */
function resolveHome(crowHome) {
  const home = typeof crowHome === "function" ? crowHome() : crowHome;
  return typeof home === "string" && home !== "" ? home : null;
}

/**
 * The secrets directory, judged: a real directory (a symlink is refused, so the file it holds
 * cannot be moved elsewhere without notice), this user's, mode 0700 exactly.
 * @returns {{dir: string|null, fault: string|null}} `dir` null with no fault means "absent".
 */
function statSecretsDir(home) {
  const dir = join(home, "secrets");
  let st;
  try {
    st = lstatSync(dir); // lstat, never stat: a symlinked secrets dir is refused, not followed
  } catch (err) {
    if (err && err.code === "ENOENT") return { dir: null, fault: null };
    return { dir: null, fault: "not_dir" };
  }
  if (st.isSymbolicLink && st.isSymbolicLink()) return { dir: null, fault: "symlink" };
  if (typeof st.isDirectory !== "function" || !st.isDirectory()) return { dir: null, fault: "not_dir" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { dir: null, fault: "dir_owner" };
  if ((Number(st.mode) & 0o777) !== SECRETS_MODE) return { dir: null, fault: "dir_mode" };
  return { dir, fault: null };
}

/**
 * Read the file through ONE opened descriptor: O_NOFOLLOW refuses a symlink at the path, and every
 * check below is made on that descriptor.
 * @returns {{raw: string|null, missing?: true, fault?: string}}
 */
function readLocationFile(path) {
  let fd;
  try {
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if (err && err.code === "ENOENT") return { raw: null, missing: true };
      if (err && err.code === "ELOOP") return { raw: null, fault: "symlink" };
      return { raw: null, fault: "not_file" };
    }
    let st;
    try {
      st = fstatSync(fd);
    } catch {
      return { raw: null, fault: "not_file" };
    }
    if (!st.isFile()) return { raw: null, fault: "not_file" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { raw: null, fault: "file_owner" };
    if ((Number(st.mode) & 0o077) !== 0) return { raw: null, fault: "file_mode" };
    if (Number(st.size) > HOME_LOCATION_MAX_BYTES) return { raw: null, fault: "too_big" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { raw: buf.subarray(0, off).toString("utf8") };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/** The four trimmed fields of a stored record, or null when `parsed` is not one this store writes. */
function parseLocation(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.v !== undefined && Number(parsed.v) !== HOME_LOCATION_VERSION) return null;
  const location = {};
  for (const [key, max] of FIELDS) {
    const raw = parsed[key];
    if (raw !== undefined && typeof raw !== "string") return null;
    const value = String(raw ?? "");
    // Checked before trimming: a trailing newline is still a control character in the file.
    if (CONTROL_CHARS.test(value)) return null;
    const trimmed = value.trim();
    if (trimmed.length > max) return null;
    location[key] = trimmed;
  }
  if (!location.city && !location.postal) return null;
  return location;
}

/**
 * The home location, or why it will not be used.
 *
 * @param {{crowHome?: string|(() => string)}} [opts] the instance's home
 * @returns {{location: {street: string, city: string, region: string, postal: string}}
 *   | {missing: true} | {fault: string}} a fault carries a CODE only, never content.
 */
export function readHomeLocation({ crowHome } = {}) {
  const home = resolveHome(crowHome);
  if (!home) return { missing: true };
  const dir = statSecretsDir(home);
  if (dir.fault) return { fault: dir.fault };
  if (!dir.dir) return { missing: true };

  const file = readLocationFile(homeLocationPath(home));
  if (file.missing) return { missing: true };
  if (file.fault) return { fault: file.fault };

  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return { fault: "bad_json" };
  }
  const location = parseLocation(parsed);
  if (!location) return { fault: "bad_shape" };
  return { location };
}

/** An invalid write: `.code` names the family, `.reason` the rule, and nothing else travels. */
function invalid(reason) {
  return Object.assign(new Error(`home-location: ${reason}`), { code: "HomeLocationInvalid", reason });
}

/** A directory this store will not write into (code only). */
function dirRefused(fault) {
  return Object.assign(new Error(`home-location: secrets directory refused (${fault})`), { code: "HomeLocationDirRefused", fault });
}

/** The four fields as the file holds them, or a throw naming the rule that failed. */
function validate(fields) {
  const raw = {};
  for (const [key] of FIELDS) {
    const value = fields && fields[key] !== undefined && fields[key] !== null ? String(fields[key]) : "";
    if (CONTROL_CHARS.test(value)) throw invalid("control_chars");
    raw[key] = value;
  }
  const location = {};
  for (const [key, max] of FIELDS) {
    const trimmed = raw[key].trim();
    if (trimmed.length > max) throw invalid("too_long");
    location[key] = trimmed;
  }
  if (!location.city && !location.postal) throw invalid("need_city_or_postal");
  return location;
}

/**
 * `<home>/secrets`, created 0700 when it is absent. An existing one that fails the checks is
 * refused — never repaired, never written through.
 */
function ensureSecretsDir(home) {
  const dir = join(home, "secrets");
  const before = statSecretsDir(home);
  if (before.fault) throw dirRefused(before.fault);
  if (before.dir) return dir;
  let created = false;
  try {
    mkdirSync(dir, { mode: SECRETS_MODE });
    created = true;
  } catch (err) {
    if (err && err.code === "EEXIST") {
      // Someone made it between the check and here: fall through to the re-check below.
    } else if (err && err.code === "ENOENT") {
      // No crow home yet: make it owner-only too, then the directory inside it.
      mkdirSync(home, { recursive: true, mode: SECRETS_MODE });
      mkdirSync(dir, { mode: SECRETS_MODE });
      created = true;
    } else {
      throw dirRefused("not_dir");
    }
  }
  // A directory we just made is ours to tighten (mkdir's mode is masked by the umask); one that
  // was already there is never touched.
  if (created) {
    try { chmodSync(dir, SECRETS_MODE); } catch { /* the re-check below decides */ }
  }
  const after = statSecretsDir(home);
  if (after.fault) throw dirRefused(after.fault);
  if (!after.dir) throw dirRefused("not_dir");
  return dir;
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch { /* not supported here */ } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

/** Write `data` to `dest` (0600) through a per-writer temp file: fsync, rename, fsync the dir. */
function writeDurable(dest, data) {
  const tmp = `${dest}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, FILE_MODE);
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, dest);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw err;
  }
  // Belt & suspenders — a rename can keep the temp file's mode, and 0600 is what was intended.
  try { chmodSync(dest, FILE_MODE); } catch { /* already 0600 */ }
  fsyncDir(dirname(dest));
}

/**
 * Save the home location: validated first (nothing is created for an invalid write), then written
 * durably to `<CROW_HOME>/secrets/home-location.json` (0600, in a directory created 0700 if absent).
 *
 * @returns {{street: string, city: string, region: string, postal: string}} the stored location
 */
export function writeHomeLocation({ crowHome } = {}, fields = {}) {
  const home = resolveHome(crowHome);
  if (!home) {
    throw Object.assign(new Error("home-location: no Crow home was resolved"), { code: "HomeLocationUnavailable" });
  }
  const location = validate(fields);
  ensureSecretsDir(home);
  const record = {
    v: HOME_LOCATION_VERSION,
    street: location.street,
    city: location.city,
    region: location.region,
    postal: location.postal,
    updated_at: new Date().toISOString(),
  };
  const data = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(data) > HOME_LOCATION_MAX_BYTES) throw invalid("too_long");
  writeDurable(homeLocationPath(home), data);
  return location;
}

/**
 * Remove the stored home location. Absent is fine (returns false). A secrets directory that fails
 * the checks is refused, so nothing is unlinked through a path this store would not read.
 */
export function clearHomeLocation({ crowHome } = {}) {
  const home = resolveHome(crowHome);
  if (!home) return false;
  const dir = statSecretsDir(home);
  if (dir.fault) throw dirRefused(dir.fault);
  if (!dir.dir) return false;
  const path = homeLocationPath(home);
  try {
    unlinkSync(path);
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
  fsyncDir(dir.dir);
  return true;
}

const text = (value) => String(value ?? "").trim();

/**
 * `city, region postal` — the same join `fullAddress` makes without the street.
 * Any empty part is dropped with its separator: "Exampletown, EX 00000", "Exampletown", "00000".
 */
export function cityAndPostal(loc) {
  const l = loc || {};
  const city = text(l.city);
  const region = text(l.region);
  const postal = text(l.postal);
  let out = "";
  if (city) out = city;
  if (region) out = out ? `${out}, ${region}` : region;
  if (postal) out = out ? `${out} ${postal}` : postal;
  return out;
}

/** `street, city, region postal`, e.g. "123 Placeholder St, Exampletown, EX 00000". */
export function fullAddress(loc) {
  const street = text(loc && loc.street);
  const line = cityAndPostal(loc);
  if (!street) return line;
  return line ? `${street}, ${line}` : street;
}

// ─── the copies: redaction and the deep scan (design §6, C1; Q1a, Q3a, Q4a) ──

/** What a redacted copy shows instead of the address. */
export const HOME_LOCATION_PLACEHOLDER = "[home address]";

/** How deep and how wide `carriesHome` looks before it refuses to say "no" (fail closed). */
export const HOME_SCAN_MAX_DEPTH = 20;
export const HOME_SCAN_MAX_NODES = 10000;

// Global on purpose: `String.replace` with a non-global pattern escapes only the first special
// character. One constant for every literal this module turns into a pattern (the address forms and
// the §2 phrase lists below).
const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/**
 * USPS street suffixes and compass directionals, BOTH WAYS: a model normalises an address, so a saved
 * "St" must match "Street" (and the reverse), a saved "N" must match "North" (and the reverse).
 * Trailing punctuation is handled by the separator and the lookahead, not by these forms. `Way` and
 * `Sq`/`Square` are here too, as the design's list fixes them.
 */
const ADDRESS_WORD_FORMS = (() => {
  const forms = new Map();
  const add = (a, b) => {
    const pair = a.toLowerCase() === b.toLowerCase() ? [a] : [a, b];
    for (const form of pair) forms.set(form.toLowerCase(), pair);
  };
  for (const [short, long] of [
    ["St", "Street"], ["Ave", "Avenue"], ["Rd", "Road"], ["Dr", "Drive"], ["Ln", "Lane"],
    ["Blvd", "Boulevard"], ["Ct", "Court"], ["Pl", "Place"], ["Pkwy", "Parkway"], ["Hwy", "Highway"],
    ["Cir", "Circle"], ["Ter", "Terrace"], ["Trl", "Trail"], ["Way", "Way"], ["Sq", "Square"],
    ["N", "North"], ["S", "South"], ["E", "East"], ["W", "West"],
    ["NE", "Northeast"], ["NW", "Northwest"], ["SE", "Southeast"], ["SW", "Southwest"],
    // Unit designators, the same both ways: a saved "Apt" matches "Apartment" and the reverse.
    ["Apt", "Apartment"], ["Unit", "Unit"], ["Ste", "Suite"], ["No", "Number"], ["Rm", "Room"],
    ["Fl", "Floor"], ["Bldg", "Building"], ["#", "#"],
  ]) add(short, long);
  return forms;
})();

/** The designators that end a street's own unit ("Apt 4", "Suite 12", "#4B"), lowercased. */
const UNIT_DESIGNATORS = new Set([
  "apt", "apartment", "unit", "ste", "suite", "#", "no", "number",
  "rm", "room", "fl", "floor", "bldg", "building",
]);

/** Between two words of one address: any whitespace run, and any RUN of `,`/`.` with optional
 *  whitespace around it (the punctuation may sit with or without whitespace on either side:
 *  "123, Placeholder", "123.Placeholder", "St., Apt", "N. Placeholder"). At least one character,
 *  so two words never glue together; the run is one character class, never a nested quantifier. */
const WORD_SEPARATOR = "(?:\\s*[.,]+\\s*|\\s+)";
/** The store caps the street at 200 characters; a full address is at most a few hundred more. */
const PATTERN_MAX_CHARS = 1024;
const PATTERN_MAX_WORDS = 200;

/** The words of a saved value, without the commas/periods a separator supplies (or a street's period). */
function addressWords(value) {
  return String(value ?? "")
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^[.,]+|[.,]+$/g, ""))
    .filter(Boolean);
}

/**
 * A saved word split into a unit designator and its value when it is written as one token: "#4B"
 * becomes "#", "4B"; "Apt.4" becomes "Apt", "4". Anything else is one word, unchanged. The split
 * lets the unit's junction in the pattern accept "#4B" and "# 4B" alike (see `wordsBody`).
 */
function unitWordParts(word) {
  if (word.length > 1 && word.startsWith("#")) return ["#", word.slice(1)];
  const glued = /^([A-Za-z]+)\.([\p{L}\p{N}][\p{L}\p{N}-]*)$/u.exec(word);
  if (glued && UNIT_DESIGNATORS.has(glued[1].toLowerCase())) return [glued[1], glued[2]];
  return [word];
}

/**
 * How many trailing words a street's unit occupies (`"Apt 4"` -> 2), or 0 when it ends with none.
 * The words are already split by `unitWordParts`, so the unit is always designator + value; the
 * street must keep at least TWO building words (`123 Placeholder`), because a one-word building
 * would be the bare house number, and hiding every "123" in a text is not this address.
 */
function trailingUnitWords(words) {
  const n = words.length;
  if (n < 4) return 0; // two unit words plus at least two building words
  if (!UNIT_DESIGNATORS.has(words[n - 2].toLowerCase())) return 0;
  return /^[\p{L}\p{N}][\p{L}\p{N}-]*$/u.test(words[n - 1]) ? 2 : 0;
}

/** One saved word as a pattern: a literal, or every spelling of a suffix/directional. Trailing
 *  punctuation is left OUT of the pattern: the separator consumes a `,`/`.` between words, and the
 *  lookahead permits one at the end (`St.` is matched as `St`, so the sentence's period is kept). */
function wordPattern(word) {
  const forms = ADDRESS_WORD_FORMS.get(word.toLowerCase());
  if (!forms) return word.replace(REGEX_SPECIALS, "\\$&");
  return `(?:${forms.map((form) => form.replace(REGEX_SPECIALS, "\\$&")).join("|")})`;
}

/** The words joined by `WORD_SEPARATOR`. The junction AFTER a unit designator may be empty, so a
 *  saved "#4B" matches "#4B" and "# 4B", and a saved "Apt 4" matches "Apt.4" — the unit and its
 *  value are one thing, written either way. */
function wordsBody(words) {
  let body = "";
  for (let i = 0; i < words.length; i += 1) {
    if (i > 0) {
      body += UNIT_DESIGNATORS.has(words[i - 1].toLowerCase())
        ? `(?:${WORD_SEPARATOR})?`
        : WORD_SEPARATOR;
    }
    body += wordPattern(words[i]);
  }
  return body;
}

/**
 * One saved value's words as a pattern: every run of whitespace in the value matches ANY run of
 * whitespace in the text (a pasted line break, two spaces, a tab), any run of `,`/`.` may sit
 * between its words (with optional whitespace), every suffix, compass word and unit designator
 * matches either spelling (St/Street, N/North, Apt/Apartment), the match is case-insensitive, and
 * it may not start or end in the middle of a longer word or number ("5123 Placeholder St" is
 * another address, not this one). The pattern is built from the SAVED words with every literal
 * escaped — never from the text — and a value past the size bounds has no pattern at all.
 */
function wordsPattern(words) {
  if (!words.length || words.length > PATTERN_MAX_WORDS) return null;
  // No `g` flag on purpose: `test()` on a global regex carries `lastIndex` between calls, which
  // would make a deep scan skip every other hit. `replaceEvery` loops instead.
  return new RegExp(`(?<![\\p{L}\\p{N}])${wordsBody(words)}(?![\\p{L}\\p{N}])`, "iu");
}

/** One saved value (the street, or the whole address) as a pattern: null when empty or too long.
 *  A unit glued to its value (`"#4B"`, `"Apt.4"`) is split first, so both spellings match. */
function valuePattern(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > PATTERN_MAX_CHARS) return null;
  return wordsPattern(addressWords(raw).flatMap(unitWordParts));
}

/**
 * The saved STREET as patterns: the street as it stands (its unit included, both spellings), and —
 * when it ends with a unit designator and its value ("Apt 4", "Suite 12", "#4B") — the building
 * part ALONE. A model that drops the unit ("123 Placeholder St") or moves it to the front
 * ("Apt 4, 123 Placeholder St") is still carrying the owner's home, so both forms are matched.
 * Longest first: the whole street becomes one placeholder before the building can.
 */
function streetPatterns(street) {
  const raw = String(street ?? "").trim();
  if (!raw || raw.length > PATTERN_MAX_CHARS) return [];
  const words = addressWords(raw).flatMap(unitWordParts);
  if (!words.length || words.length > PATTERN_MAX_WORDS) return [];
  const patterns = [];
  const wholeStreet = wordsPattern(words);
  if (wholeStreet) patterns.push(wholeStreet);
  const drop = trailingUnitWords(words);
  if (drop) {
    const building = wordsPattern(words.slice(0, words.length - drop));
    if (building) patterns.push(building);
  }
  return patterns;
}

/** Replace every occurrence (a non-global pattern replaces one), bounded in case a replacement could
 *  itself re-match. `[home address]` never can. */
function replaceEvery(input, pattern, replacement) {
  let out = input;
  for (let i = 0; i < 1000; i += 1) {
    const next = out.replace(pattern, replacement);
    if (next === out) return out;
    out = next;
  }
  return out;
}

/** The saved street, and the whole saved address, as the two patterns redaction replaces. */
function addressPatterns(loc) {
  const street = text(loc && loc.street);
  if (!street) return []; // no street: the city and ZIP alone are not the secret (Q1a)
  const full = fullAddress(loc);
  // Longest first: the whole address becomes ONE placeholder, not the street plus a leftover city.
  const whole = full && full !== street ? valuePattern(full) : null;
  const patterns = streetPatterns(street);
  return whole ? [whole, ...patterns] : patterns;
}

/**
 * A stored copy of a model's (or a person's) text, with the owner's street — and the whole saved
 * address when it is written out — replaced by `[home address]`.
 *
 * Case-insensitive, and any run of whitespace in the saved value matches any run in the text, so
 * "123  placeholder ST", "123 Placeholder St" pasted across a line break, and a tab between words
 * are all caught (design Review Focus 4). City and ZIP alone stay: they are what the model itself
 * is allowed to know (Q1a). No location, or a location with no street, leaves the text unchanged;
 * a non-string is returned as it is. NEVER THROWS.
 *
 * @param {unknown} input the text about to be stored or sent
 * @param {{street?: string, city?: string, region?: string, postal?: string}|null} loc the saved location
 * @returns {unknown} the redacted text (or the input, unchanged)
 */
export function redactHome(input, loc) {
  if (typeof input !== "string" || input === "") return input;
  let out = input;
  for (const pattern of addressPatterns(loc)) {
    out = replaceEvery(out, pattern, HOME_LOCATION_PLACEHOLDER);
  }
  return out;
}

/**
 * Does this value — a tool call's args, a card's fields, a payload — carry the owner's street?
 *
 * A deep scan of the strings inside objects and arrays (keys included: an address can be a key),
 * bounded at HOME_SCAN_MAX_DEPTH and HOME_SCAN_MAX_NODES. PAST EITHER BOUND THE ANSWER IS `true`: a
 * value too big or too deep to finish reading is refused, not stored (fail closed). Cycles are
 * visited once. The same matching as `redactHome`, so "123  placeholder ST" answers yes. No
 * location, or no street in it, means nothing can carry it: `false`.
 *
 * @param {unknown} value
 * @param {{street?: string, city?: string, region?: string, postal?: string}|null} loc
 * @returns {boolean}
 */
export function carriesHome(value, loc) {
  // The STREET is what identifies the home; the city and ZIP alone are not the secret (Q1a).
  // BOTH street forms count: as saved (its unit included) and the building part alone, so a
  // dropped or moved unit cannot walk the address past the deep scan.
  const streets = streetPatterns(text(loc && loc.street));
  if (!streets.length) return false;
  const carries = (s) => streets.some((pattern) => pattern.test(s));
  const seen = new Set();
  let nodes = 0;
  const scan = (node, depth) => {
    if (depth > HOME_SCAN_MAX_DEPTH || nodes >= HOME_SCAN_MAX_NODES) return true; // too big/deep: fail closed
    nodes += 1;
    if (typeof node === "string") return carries(node);
    if (node === null || typeof node !== "object") return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some((item) => scan(item, depth + 1));
    return Object.entries(node).some(([key, item]) => carries(key) || scan(item, depth + 1));
  };
  return scan(value, 0);
}

/**
 * Install this store into the bot-loadable seam (`servers/shared/home-guard.js`) for THIS process:
 * the gateway calls it once at boot, before any route can write a model's text. Each call reads the
 * file fresh — never cached — and a missing or faulty location means no redaction and no refusal.
 *
 * @param {{crowHome?: string|(() => string)}} [opts] the instance's home
 * @returns {boolean} true when this call installed the guard
 */
export function installHomeGuardSeam({ crowHome } = {}) {
  return installHomeGuard({
    redact: (input) => {
      const result = readHomeLocation({ crowHome });
      return result.location ? redactHome(input, result.location) : input;
    },
    carries: (value) => {
      const result = readHomeLocation({ crowHome });
      return result.location ? carriesHome(value, result.location) : false;
    },
  });
}

// ─── the triggers (design §2 I5) and the context line (§2, §4) ──────────────

/**
 * The design's §2 I5 trigger list, EXACTLY: these phrases fire, and nothing else does. `local` and
 * `home` are deliberately absent as bare words — they count only inside the qualified phrases
 * below — so "local model" and "home server" never bring the owner's location into a prompt.
 */
const PLACE_PHRASES = Object.freeze([
  "near me",
  "nearby",
  "closest",
  "nearest",
  "around here",
  "in my area",
  "how far",
  "directions to",
  "weather",
  "local news",
  "local weather",
  "near home",
  "from home",
  "my home",
]);

/** The words that ask for distance or directions: only these get the full street address. */
const DISTANCE_PHRASES = Object.freeze(["how far", "directions to", "distance to", "route to"]);

/**
 * One regex for a phrase list: whole words (`\b`), any run of whitespace between the phrase's own
 * words, case-insensitive — so "NEAR   me" fires and "nearbyness" does not.
 */
function phraseRegex(phrases) {
  const alternatives = phrases.map((phrase) => phrase
    .split(/\s+/)
    .map((word) => word.replace(REGEX_SPECIALS, "\\$&"))
    .join("\\s+"));
  return new RegExp(`\\b(?:${alternatives.join("|")})\\b`, "i");
}

const PLACE_RE = phraseRegex(PLACE_PHRASES);
const DISTANCE_RE = phraseRegex(DISTANCE_PHRASES);

/**
 * The owner's own words: any line beginning with `[Crow]` is dropped. Callers pass the owner's
 * typed text without those lines already; stripping here too is the belt to that suspenders, so a
 * model-written "what's nearby" can never be the reason a location is put into a prompt.
 */
function ownerWords(input) {
  if (typeof input !== "string") return "";
  if (!input.includes("[Crow]")) return input;
  return input.split(/\r?\n/).filter((line) => !/^\s*\[Crow\]/.test(line)).join("\n");
}

/** Does the owner's text mention a place? The §2 I5 list, whole words, case-insensitive. */
export function mentionsPlace(input) {
  const words = ownerWords(input);
  return words === "" ? false : PLACE_RE.test(words);
}

/** Do the owner's words ask for distance or directions (`how far`, `directions to`, ...)? */
export function asksDistance(input) {
  const words = ownerWords(input);
  return words === "" ? false : DISTANCE_RE.test(words);
}

/** §4: what the model is told when nothing usable is saved. It asks; it never guesses. */
export const NO_HOME_LOCATION_LINE =
  "[Home] No home location is saved. Ask the owner once for a city or ZIP; do not guess a place.";

/**
 * The one line a model gets about the owner's home, or null when this text is not about a place.
 *
 * `result` is what `readHomeLocation` returned — `{location}`, `{missing:true}` or `{fault}` — so
 * this function reads no file and can be called for a turn with no lookups at all. A `{missing}`
 * or `{fault}` result yields the §4 line; the fault's CODE is for the caller's log line, never for
 * the model, and never for this string.
 *
 * @param {{location?: object, missing?: true, fault?: string}} result
 * @param {string} text the owner's own typed text (no `[Crow]` lines)
 * @returns {string|null}
 */
export function homeContext(result, text) {
  if (!mentionsPlace(text)) return null;
  const location = result && !result.missing && !result.fault ? result.location : null;
  if (!location) return NO_HOME_LOCATION_LINE;
  const place = asksDistance(text) ? fullAddress(location) : cityAndPostal(location);
  if (!place) return NO_HOME_LOCATION_LINE;
  return `[Home] The owner's home location: ${place}.`;
}