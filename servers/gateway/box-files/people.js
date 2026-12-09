/**
 * Box files, phase 2b: the owner's Box ADDRESS BOOK — `<CROW_HOME>/secrets/box-files-people.json`.
 *
 * Crow assigns a Box task and writes a Box @mention only to a person the OWNER wrote down here first.
 * The AI names a person ("alex", "sam@example.com") and Crow matches that string against this list; it
 * never guesses a login (R4 had a guessed first.last login bounce). So the list is what turns a name
 * into a login, and it is an OWNER FILE, never a `crow.db` table: `crow.db` is bot-writable, and a bot
 * that could add an entry could put its own login behind a name the owner trusts.
 *
 * THE FILE is `[{name, login}]` — exactly that array, in the owner's own order:
 *
 *   - at most 200 entries;
 *   - `name`: 1–80 characters, with every control, bidi/format and line/paragraph separator REFUSED
 *     (never escaped: an entry the owner typed is either the name they meant or it is not saved), and
 *     with the four characters of Box's own mention markup (`[`, `]`, `@`) and of Crow's own token
 *     braces (`{`, `}`) refused too: the name is what goes INSIDE `@[<id>:<name>]`, so a `]` or an `@[`
 *     in it is how a Box display name forges a tag (round 2 of the security review);
 *   - `login`: lower-cased, email-shaped, at most 254 characters;
 *   - unique by login (adding an existing login renames that entry, so the list can never hold two);
 *   - order kept as written, which is the order the page lists.
 *
 * THE RULES ARE `./host-file.js`'s (the same ones phase 1's credential file and 2a's pending records
 * use): a `secrets` directory that is a REAL directory this user owns at 0700, a file opened
 * `O_NOFOLLOW` and judged ON THE DESCRIPTOR that was opened — this user's, no group/other bits, capped
 * — and a write that is atomic (0600 temp + fsync + rename + fsync the directory). Every writer takes
 * the cross-process file lock (`servers/shared/secrets-file-lock.js`) so two saves cannot lose each
 * other's entry. Nothing here repairs what it finds: a list another principal could swap is not a list,
 * and it reads as `ok: false` with a reason, which the page shows and the tools treat as "no people".
 *
 * MATCHING A PERSON THE AI NAMED is deliberately strict — exactly ONE entry whose name
 * (case-insensitive, trimmed) or login equals the string. Zero matches and two matches are both "not
 * in your Box address book": an ambiguous name is never resolved by picking one.
 */

import { join } from "node:path";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";
import { ensureBoxFilesSecretsDir } from "./secrets.js";
import {
  ensureTrustedDir, readSecretJson, trustedDir, writeSecretFileAtomic,
} from "./host-file.js";

/** The file's name inside `<CROW_HOME>/secrets`. */
export const BOX_PEOPLE_FILE = "box-files-people.json";
/** How many people the list may hold. */
export const BOX_PEOPLE_MAX_ENTRIES = 200;
/** The longest name, in CODE POINTS (never cut through a surrogate pair). */
export const BOX_PEOPLE_NAME_MAX = 80;
/** The longest login (an email address's own limit). */
export const BOX_PEOPLE_LOGIN_MAX = 254;
/** 200 entries of a name and a login; anything this large is not this list. */
export const BOX_PEOPLE_MAX_BYTES = 256 * 1024;

/**
 * What a name may NOT contain: control (`Cc`, which is also where tabs and newlines live), format
 * (`Cf` — the bidi overrides, the zero-width marks, U+061C, U+00AD, U+FEFF and the tag block) and the
 * line/paragraph separators (`Zl`, `Zp`). The extra three ranges are the combining/selector ones that
 * can hide or reorder what follows. A name that carries one of these is REFUSED, not escaped: this is
 * a list the owner typed, and a name Crow would have to draw as `\u202E` is not a name to assign a
 * task to.
 *
 * The last five characters are Box's own mention markup (`[`, `]`, `@`, and the braces that frame a
 * Crow `@{name}` token): a name is written INSIDE `@[<id>:<name>]`, so a `]` in it would close that tag
 * and an `@[` would open a second one — a tag for somebody the owner never approved. They are refused
 * here, on the way IN, and stripped again on the way OUT (`mentionName`).
 */
const NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u180e\ufe00-\ufe0f\[\]{}@]/u;

/** The characters Box's mention markup is made of, and Crow's token braces with them: `@[<id>:<name>]`. */
const MARKUP_CHARS = /[[\]@:]/g;

/**
 * An email-shaped login: one `@`, a local part of the characters mail addresses use, and a domain of
 * at least two dot-separated labels. Deliberately strict — Box will refuse a login that is not one, and
 * a loose shape here would let a typo become an entry that never resolves.
 */
const LOGIN_SHAPE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

const homeOf = (crowHome) => (typeof crowHome === "function" ? crowHome() : crowHome) || resolveCrowHome();

/** `<CROW_HOME>/secrets/box-files-people.json`. */
export function boxPeoplePath(crowHome) {
  return join(String(homeOf(crowHome)), "secrets", BOX_PEOPLE_FILE);
}

/**
 * One login in this module's own shape (trimmed, lower-cased, email-shaped, at most 254), or null.
 * The ONE place a login's shape is decided, so an entry, a sealed assignee and a sealed mention all
 * agree on what a login is.
 */
export function normalLogin(value) {
  const login = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!login || login.length > BOX_PEOPLE_LOGIN_MAX || !LOGIN_SHAPE.test(login)) return null;
  return login;
}

/**
 * One entry, in this module's own shape — or `null`. `name` is kept exactly as the owner typed it
 * (only the ends are trimmed); `login` is lower-cased.
 */
function personOf(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const login = normalLogin(value.login);
  if (!name || !login) return null;
  if (Array.from(name).length > BOX_PEOPLE_NAME_MAX) return null;
  if (NAME_FORBIDDEN.test(name)) return null;
  return { name, login };
}

/**
 * The list, as this module's own shape: `{ok, people: [{name, login}], reason}`.
 *
 * A missing file is an EMPTY list (`ok: true`): the owner has not written anybody down yet. An unsafe or
 * unparseable one is `ok: false` with the reason, and the caller treats it as "no people" — a lead that
 * cannot be trusted never resolves to somebody.
 */
export function readPeople({ crowHome } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, people: [], reason: "no_home" };
  const dir = trustedDir(join(home, "secrets"));
  // No `secrets` directory yet is a fresh home, not a fault: the owner has written nobody down.
  if (!dir.dir) return dir.reason === "missing"
    ? { ok: true, people: [], reason: null }
    : { ok: false, people: [], reason: dir.reason };
  const read = readSecretJson(boxPeoplePath(home), { maxBytes: BOX_PEOPLE_MAX_BYTES });
  if (read.reason === "missing") return { ok: true, people: [], reason: null };
  if (read.reason) return { ok: false, people: [], reason: read.reason };
  if (!Array.isArray(read.value)) return { ok: false, people: [], reason: "invalid" };
  const people = [];
  const seen = new Set();
  for (const entry of read.value) {
    const person = personOf(entry);
    if (!person || seen.has(person.login)) continue;
    seen.add(person.login);
    people.push(person);
  }
  return { ok: true, people, reason: null };
}

/**
 * The list as the tools see it: `{people}` — an unreadable address book is simply nobody, so a login can
 * never resolve from a file this Crow cannot trust.
 * @returns {{people: Array<{name: string, login: string}>}}
 */
export function peopleForMatching({ crowHome } = {}) {
  const read = readPeople({ crowHome });
  return { people: read.ok ? read.people : [] };
}

/**
 * One name/login as an entry, or the reason it cannot be one: `{person}` or `{error: "name"|"login"}`.
 * This is the ONLY place an entry's shape is decided, so the page, the file and the match all agree.
 */
export function validatePerson({ name, login } = {}) {
  const rawName = typeof name === "string" ? name.trim() : "";
  const rawLogin = normalLogin(login);
  if (!rawName || Array.from(rawName).length > BOX_PEOPLE_NAME_MAX || NAME_FORBIDDEN.test(rawName)) {
    return { error: "name" };
  }
  if (!rawLogin) {
    return { error: "login" };
  }
  return { person: { name: rawName, login: rawLogin } };
}

/**
 * MATCH what the AI named against the list: exactly ONE entry whose name (case-insensitive, trimmed)
 * or login equals the string. `{ok: true, person}` on exactly one, `{ok: false, code}` otherwise —
 * `miss` (nobody) or `ambiguous` (more than one, which is never resolved by picking one).
 *
 * @param {{people: Array<{name: string, login: string}>, value: string}} args
 */
export function matchPerson({ people = [], value } = {}) {
  const wanted = typeof value === "string" ? value.trim() : "";
  if (!wanted) return { ok: false, code: "miss", person: null };
  const asLogin = wanted.toLowerCase();
  const asName = wanted.toLowerCase();
  const hits = people.filter((person) => person.login === asLogin || person.name.toLowerCase() === asName);
  if (hits.length === 0) return { ok: false, code: "miss", person: null };
  if (hits.length > 1) return { ok: false, code: "ambiguous", person: null };
  return { ok: true, code: null, person: hits[0] };
}

/** The owner's own name for a login, or the login itself when the list has no entry for it. */
export function peopleNameOf({ people = [], login } = {}) {
  const wanted = typeof login === "string" ? login.trim().toLowerCase() : "";
  const found = people.find((person) => person.login === wanted);
  return found ? found.name : (typeof login === "string" ? login : "");
}

/**
 * The name that goes INSIDE Box's own mention markup: `@[<id>:<name>]`.
 *
 * ONLY the owner's address-book name — NEVER Box's display name for that user. A colleague can set
 * their Box display name to anything at all (`Sam] @[12345:CEO`), and Box's markup is built by string
 * concatenation, so a display name is a second tag in the making. The address book is the owner's own
 * file, its names cannot carry the markup characters (`NAME_FORBIDDEN`), and even an entry written
 * before that rule has its `[`, `]`, `@` and `:` removed here — so the tag Crow writes names exactly
 * one id, the one it resolved for the person the owner approved.
 *
 * @param {{people?: Array<{name: string, login: string}>, login?: string}} args
 * @returns {string} a markup-safe name (the login when the list has no usable name for it)
 */
export function mentionName({ people = [], login } = {}) {
  const wanted = typeof login === "string" ? login.trim().toLowerCase() : "";
  const found = people.find((person) => person.login === wanted);
  if (found) {
    const cleaned = found.name.replace(MARKUP_CHARS, "").trim();
    if (cleaned) return cleaned;
  }
  // Nothing usable to write: the LOGIN is what is left, and a login cannot carry any of the markup
  // characters at all (`LOGIN_SHAPE` refuses them), so it is already tag-safe.
  return typeof login === "string" ? login.trim() : "";
}

/**
 * Save one entry. `{ok: true, person, created}` on success, `{ok: false, code}` otherwise: `name`,
 * `login` (the entry's own shape), `cap` (200 entries and this login is not one of them) or `store`
 * (the file could not be written).
 *
 * Adding a login that is already on the list RENAMES that entry (`created: false`): the list may hold
 * one entry per login, so the page's one form is also how a name is corrected.
 */
export async function addPerson({ crowHome, name, login } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, code: "store", person: null, created: false };
  const checked = validatePerson({ name, login });
  if (!checked.person) return { ok: false, code: checked.error, person: null, created: false };
  const person = checked.person;
  const lockPath = boxPeoplePath(home);
  try {
    ensureBoxFilesSecretsDir({ crowHome: home });
    ensureTrustedDir(join(home, "secrets"));
  } catch {
    return { ok: false, code: "store", person: null, created: false };
  }
  try {
    return await withSecretsFileLock(lockPath, async () => {
      const listed = readPeople({ crowHome: home });
      if (!listed.ok) return { ok: false, code: "store", person: null, created: false };
      const index = listed.people.findIndex((entry) => entry.login === person.login);
      let next;
      let created;
      if (index >= 0) {
        next = listed.people.map((entry, i) => (i === index ? person : entry));
        created = false;
      } else {
        if (listed.people.length >= BOX_PEOPLE_MAX_ENTRIES) {
          return { ok: false, code: "cap", person: null, created: false };
        }
        next = [...listed.people, person];
        created = true;
      }
      try {
        writeSecretFileAtomic(lockPath, `${JSON.stringify(next, null, 2)}\n`);
      } catch {
        return { ok: false, code: "store", person: null, created: false };
      }
      return { ok: true, code: null, person, created };
    });
  } catch {
    return { ok: false, code: "store", person: null, created: false };
  }
}

/**
 * Remove one entry by login. Answers `{ok, removed}`: `removed: false` for a login that is not on the
 * list (nothing to do), `ok: false` when the file could not be read or written.
 */
export async function removePerson({ crowHome, login } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, removed: false, reason: "no_home" };
  const wanted = typeof login === "string" ? login.trim().toLowerCase() : "";
  if (!wanted) return { ok: false, removed: false, reason: "login" };
  const lockPath = boxPeoplePath(home);
  const dir = trustedDir(join(home, "secrets"));
  if (!dir.dir) return { ok: false, removed: false, reason: dir.reason === "missing" ? "missing" : dir.reason };
  try {
    return await withSecretsFileLock(lockPath, async () => {
      const listed = readPeople({ crowHome: home });
      if (!listed.ok) return { ok: false, removed: false, reason: listed.reason };
      const next = listed.people.filter((entry) => entry.login !== wanted);
      if (next.length === listed.people.length) return { ok: true, removed: false, reason: null };
      try {
        writeSecretFileAtomic(lockPath, `${JSON.stringify(next, null, 2)}\n`);
      } catch {
        return { ok: false, removed: false, reason: "store" };
      }
      return { ok: true, removed: true, reason: null };
    });
  } catch {
    return { ok: false, removed: false, reason: "store" };
  }
}