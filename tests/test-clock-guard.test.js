/**
 * NO TEST MAY CARRY A CLOCK THE SUITE IS ABOUT TO RUN PAST.
 *
 * `box-files-test-clock-guard.test.js` (from the phase-3 approve time bomb) holds the box-files tests to
 * a far-future `NOW`. The same shape lives well outside `box-files-*`: a file pins an instant to a
 * literal that was "about today" when it was written, derives its fixtures from it, and stops being
 * harmless the moment the real clock walks past — a 7-day TTL, an `expiresAt`, a "review_by" or a
 * staleness sweep then reads its own fixtures as expired, and the test goes red on a DATE instead of on
 * a change.
 *
 * So this guard scans EVERY test file under `tests/` — recursively, any depth, any name ending in
 * `.test.js` — and every helper under `tests/helpers/` (where a fixture clock is often defined), for a
 * TOP-LEVEL pinned instant assigned to a clock-like name, in any of the forms a test actually writes one:
 *
 *   const NOW  = Date.parse("2026-10-26T15:00:00.000Z");
 *   const T0   = new Date("2026-10-26T15:00:00.000Z").getTime();   // .valueOf() too
 *   const T0   = +new Date("2026-10-26T15:00:00.000Z");
 *   const T0   = Date.UTC(2026, 10, 30, 12, 0, 0);
 *   const T0   = 1_767_225_600_000;                                // a bare epoch-ms literal
 *   const T0   = new Date(2026, 9, 5, 12, 0, 0).getTime();         // numeric calendar, LOCAL time
 *   const T0   = new Date(2026, 9, 5, 12, 0, 0).valueOf();         // ... and assigned directly
 *   const NOW  = +new Date(2026, 9, 5, 12, 0, 0);
 *   const NOW  = new Date(2026, 9, 5, 12, 0, 0);
 *
 * The numeric-calendar forms are read in LOCAL time, exactly as JavaScript reads them, while `Date.UTC`
 * is read in UTC — so a pin means the same instant here as it does in the file.
 *
 * Three rules decide a pin, and every one of them is judged against a `now` this file passes in, so the
 * whole scan can be re-run at any clock (see the date-proof self-test at the end):
 *
 *  1. A pin is a RISK when it lands in the window `[now - 45 days, now + 30 days)` — near enough to
 *     today to have been written as "today", near enough that a TTL hours-to-weeks long can reach it.
 *     A pin older than 45 days is a deliberate historical fixture (`1_700_000_000_000` is 2023).
 *  2. A pin AHEAD of that window but before `FAR_EDGE_MS` (2099-01-01) is not safe just because it is
 *     far today: the real clock walks into it, and the day it does the test goes red on a calendar
 *     date. Such a pin is either moved beyond the far edge — `2099-06-01T12:00:00.000Z` is the box
 *     guard's own example, and IS the fix — or its file is reviewed into `FORWARD_PINS`. Flagging it
 *     today is what keeps the suite from acquiring the next time bomb: a red that arrives the moment
 *     the pin is written, never a year later.
 *  3. A pin at or beyond `FAR_EDGE_MS`, or behind the window, passes.
 *
 * Exemptions are REVIEWED, one file per entry. A file in ANY of the three maps below is exempt for ALL
 * of its pins, so an entry is a statement about the file, not about one line:
 *
 *  - `EXCEPTIONS` — pins judged safe because the file hands its pinned clock to everything it calls
 *    (the reason names the seam, and was checked against the receiving module).
 *  - `SHIFT_CHECKED` — risky pins whose seam nobody has traced, but whose file passed lane C's
 *    2026-10-12 full-suite run with `Date` shifted to 2027-01-15 (a preload, every child process
 *    included). Evidence, not an approval.
 *  - `FORWARD_PINS` — pins that are AHEAD of the window today and before the far edge, i.e. the exact
 *    drift rule 2 exists for. Each reason says whether the file injects that clock and names the seam
 *    where it does, or states that the seam is untraced and the 12-10 shift run is the only evidence.
 *    Moving such a pin beyond the far edge is a fix; the entry is then redundant (and harmless — see
 *    the stale rule) and should be deleted on the next review.
 *
 * The stale-entry rule is the SAME for all three maps, and it depends on NO date: an entry is stale only
 * when its file pins no clock this guard can see any more (the pin was deleted or renamed). It used to
 * also call an entry stale when every pin in the file had been moved beyond the far edge — that clause
 * marked a listed forward pin stale TODAY, and any rule keyed on where a pin sits relative to the real
 * clock turns this guard red on a DATE, which is exactly the failure this whole lane exists to prevent.
 * Entries the rules no longer need are named in the run's diagnostics instead, so review debt is still
 * cleared by hand without the suite ever reddening on a calendar.
 *
 * The guard is held to that promise by a self-test that runs the WHOLE scan and judgement over the REAL
 * files of this repo — the same function the main test uses, with `now` injected — at today, +20, +40,
 * +400 and +800 days, and asserts zero failures at every one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far BEHIND the real clock a pinned instant may be before it is judged deliberate history. */
export const RISK_BEHIND_MS = 45 * DAY_MS;

/** How far AHEAD of the real clock a pinned instant must be to be judged out of reach. */
export const RISK_AHEAD_MS = 30 * DAY_MS;

/**
 * The far edge of a fixed pin: a pin at or beyond this is far enough that no test's TTL will ever reach
 * it. A pin before it drifts into the risk window as the real clock moves (rule 2), so it is either a
 * `FORWARD_PINS` entry today or a `2099-06-01T12:00:00.000Z`-shaped fix.
 */
export const FAR_EDGE_MS = Date.parse("2099-01-01T00:00:00Z");

/** The clock-like names a top-level pinned instant is recognised under (matched case-insensitively). */
export const CLOCK_NAMES = Object.freeze(["NOW", "T0", "BASE", "START", "FIXED_NOW", "CLOCK"]);

/**
 * Pins judged SAFE, with the seam that makes them safe. An entry says: this file hands its pinned
 * instant to every call that could look at a clock, so the pin never has to agree with the real one.
 * Each one was checked against the module that receives the clock, not just against the test file.
 */
const EXCEPTIONS = Object.freeze({
  "schedule-box-hold.test.js":
    "injected: every call is `readBoxHold({ now: NOW, path })`, and box-hold.js only ever uses the seam "
    + "(`readBoxHold` → `readReservation({ now })` → `expireCheck(value, now)`); its one clock read is the "
    + "`now = Date.now()` default, which the test never reaches",
  "schedule-box-ledger.test.js":
    "injected: staleness is `isStale(row, NOW)` and every parse is `parseLedger(text, { now: NOW, tz })`; "
    + "box-ledger.js reads no clock at all (no Date.now, no `new Date()`), it takes the instant as an argument",
  "schedule-host-timers.test.js":
    "injected: every call is `readHostTimers({ env, now: NOW })` or `validHostFile(file, { now: NOW })`, "
    + "and host-timers.js threads that `now` through `hostOf`/`validHostFile` into the staleness and cache "
    + "checks; the only real clock left is `budgetClock`, a parse-time budget that decides nothing",
  "widgets-routes.test.js":
    "injected: the whole router is built as `widgetsRouter(stubAuth, { core: fakeCore, now: () => CLOCK.t })` "
    + "with `CLOCK.t = NOW`, and routes/widgets.js has no clock read of its own — every `at` comes from "
    + "`Number(now())`, the hand-off core is the file's fake, and NOW is only fixture data",
});

/** The reason every `SHIFT_CHECKED` entry carries, word for word as lane C set it. */
const SHIFT_REASON = "passed the 12-10 full-suite run with Date shifted to 2027-01-15; its clock seam is not traced";

/**
 * Risky pins whose clock seam nobody has traced, but whose file PASSED lane C's 12-10 full-suite run with
 * `Date` shifted to 2027-01-15 (a preload, every child process included). The value is the review reason,
 * never an approval.
 */
const SHIFT_CHECKED = Object.freeze({
  "bot-classifier-bell.test.js": SHIFT_REASON,
  "bot-job-failure-bell.test.js": SHIFT_REASON,
  "box-schedule-reboot.test.js": SHIFT_REASON,
  "box-schedule-v2.test.js": SHIFT_REASON,
  "box-schedule.test.js": SHIFT_REASON,
  "bundle-first-admin-notice.test.js": SHIFT_REASON,
  "bundle-images-signal.test.js": SHIFT_REASON,
  "bundle-pull-alert.test.js": SHIFT_REASON,
  "for-you-today-calendar-abort.test.js": SHIFT_REASON,
  "mail-bot-watch.test.js": SHIFT_REASON,
  "mail-draft-settings.test.js": SHIFT_REASON,
  "mail-held-verify.test.js": SHIFT_REASON,
  "mail-reply-ledger.test.js": SHIFT_REASON,
  "mail-schedule-sheet.test.js": SHIFT_REASON,
  "media-for-you.test.js": SHIFT_REASON,
  "offsite-backup.test.js": SHIFT_REASON,
  "published-ports-signal.test.js": SHIFT_REASON,
  "satellite-nest-signals.test.js": SHIFT_REASON,
  "satellite-protocol.test.js": SHIFT_REASON,
  "session-cookie-migration.test.js": SHIFT_REASON,
  "system-updates-signal.test.js": SHIFT_REASON,
  "widgets-addons.test.js": SHIFT_REASON,
  "widgets-bird.test.js": SHIFT_REASON,
  "widgets-grid.test.js": SHIFT_REASON,
  "widgets-more.test.js": SHIFT_REASON,
  "widgets-needs-me.test.js": SHIFT_REASON,
  "widgets-page.test.js": SHIFT_REASON,
});

/**
 * Pins that are AHEAD of the risk window today and before `FAR_EDGE_MS` — the forward pins rule 2
 * exists for. Every one of these was read: the reason says whether the file injects that clock (and
 * names the seam), and where the seam is untraced it says so and falls back on lane C's 12-10 shift run.
 * See the header for why a listed file is exempt for all of its pins and why this map, unlike a
 * "moved beyond the far edge" clause, can never mark a listed entry stale on a date.
 */
const FORWARD_PINS = Object.freeze({
  "health-signals.test.js":
    "injected for the sections that read it: the pin is the auto-update section's NOW, and every call that "
    + "touches it passes `{ now: () => NOW }` into `collectHealthSignals` (updates at line 533, privacy at "
    + "821, published ports with no fence snapshot at 1052), with the fixture rows derived from the same "
    + "instant. The backup-freshness tests that failed under the 12-10 Date shift are a DIFFERENT section: "
    + "they write real files and read the real clock themselves (line 121), and never touch NOW",
  "browser-lease.test.js":
    "injected: every lease call takes the instant as an argument (`acquire(dir, bot, { now: T0, ttlMs })`, "
    + "`heartbeat(dir, { now })`, `release(…, { now })`, `takeOperator(dir, { now })`, `beginCall`/"
    + "`endCall`/`renewIfHeld` alike), so the fixture clock and the code under test are the same value; its "
    + "`Date.now()` reads build stale LOCK-FILE mtimes, written and read with the real clock",
  "external-engines-signal.test.js":
    "injected: the cluster is called as `collectHealthSignals(…, { now: at(NOW) })` and the residency "
    + "records carry `nowMs: NOW`, so the reading and the stamped state share one clock. The two sibling "
    + "signals a fixed future clock WOULD break are neutralized at the top of the file (CROW_BACKUP_DIR "
    + "pointed at a nonexistent dir, the tailscale reader stubbed) — the file says so in its own header",
  "health-notify-cycle.test.js":
    "injected: `monitorCycle(lastMap, NOW + 30 * MIN)` drives the cycle and every `recordResidency`/"
    + "`recordExternal` stamps `nowMs: NOW`, one instant for state and reading; backupSignal and "
    + "exposureSignal are neutralized at the top of the file for exactly the reason a fixed future clock "
    + "would need it",
  "kiosk-news.test.js":
    "injected: the source is built as `createNewsSource({ reader, dataDir, now: () => NOW })`, and every "
    + "file mtime it writes is `utimesSync(file, new Date(NOW - 40 * DAY), …)` — the store's clock and its "
    + "fixtures are the same instant, so no real-clock mtime is ever compared to it",
  "llm-door-identity.test.js":
    "injected: a mutable `let now = 1_800_000_000_000` is handed to the router as `nowFn: () => now` and "
    + "advanced by the tests themselves; the file reads no real clock of its own",
  "providers-health-signal.test.js":
    "injected: every reading is `providers({ now: at(NOW + THRESHOLD + MIN) })` and every stamped record "
    + "carries `nowMs: NOW`, so firstOwnedAt/lastReadyAt and the reading are one clock",
  "reminder-action-tokens.test.js":
    "injected: every mint, claim and prune takes the instant (`mintActionToken({ …, now: NOW })`, "
    + "`claimToken({ token, verb, now: NOW + 60_000 })`, `prune({ now: NOW + 20_000 })`); nothing in the "
    + "file reads the real clock",
  "voice-handoff-completion.test.js":
    "injected: one `const now = () => T0` is threaded into the pending store, the handoff store, the "
    + "summary cache, the voice-bot loader and `createHandoffCore`'s `now`; the file contains no "
    + "`Date.now()` or `new Date()` at all",
  "voice-handoff-confirm.test.js":
    "injected: a `clock(start = T0)` fake — with `advance` and a `wait` that only fires when the fake clock "
    + "moves — is handed to the pending store, the handoff store, the summary cache, the voice-bot loader "
    + "and the core's `now`/`wait`; the file contains no `Date.now()` or `new Date()` at all",
  "voice-handoff-status.test.js":
    "injected: a fake clock (`let t = T0`, advanced by the tests) drives the core, and the fixture rows "
    + "are stamped `sqlTime(T0 - 31 * MIN)`; `sqlTime` formats the PINNED instant, never `Date.now()`",
  "voice-handoff-stop.test.js":
    "injected: the same `clock(start = T0)` fake drives the handoff store, the pending store and the "
    + "core's `now`/`wait`; the file contains no `Date.now()` or `new Date()` at all",
  "voice-handoffs-route.test.js":
    "injected: `clock(start = T0)` drives the handoff store and the pending store through the real route. "
    + "Its one real-clock read seeds the test's OWN dashboard OAuth token at `Date.now() + 1 day`, so that "
    + "token stays valid by construction on any date and is never compared to T0",
  "voice-presence.test.js":
    "injected: `opts()` is `{ now: () => T0, wait: async (ms) => … , log }` and every `announce`/turn "
    + "option set goes through it, with surfaces stamped `at: T0 - …`; the `Date.now()` reads measure "
    + "elapsed milliseconds of a retry, not a date",
  "voice-relay-actor.test.js":
    "injected: one `now = () => T0` is threaded into the pending store, the handoff store, the summary "
    + "cache, the voice-bot loader and the core; its one `Date.now()` is a post-title suffix, never a "
    + "time comparison",
  "voice-turn-relay.test.js":
    "injected: one `now = () => T0` is threaded into the pending store, the handoff store, the summary "
    + "cache, the voice-bot loader, the own tools and `createHandoffCore`'s `now`; the file contains no "
    + "`Date.now()` or `new Date()` at all",
  "workspace-comment-shadow-report.test.js":
    "injected: every event and scan is stamped `at: T0 + i` (`logEvent(db, { at, … })`) and the report is "
    + "`shadowReport(db, { sinceMs: 0, nowMs: T0 + 1e6 })`; the file reads no real clock",
  "workspace-comment-watcher.test.js":
    "injected: a `clock = { t: T0, now() { return this.t } }` drives the watcher and the background "
    + "workers take `{ clock: { now: () => T0 } }`, with comment/mtime fixtures stamped from T0; its one "
    + "`Date.now` replacement is a test that saves and restores the real clock itself",
});

/** The three reviewed maps, as one object, so a rule can take them (or a self-test's stand-ins) at once. */
const MAPS = Object.freeze({ exceptions: EXCEPTIONS, shiftChecked: SHIFT_CHECKED, forwardPins: FORWARD_PINS });

/** The full map set, with any subset replaced — a self-test passes its own made-up entries. */
function mapsWith(over = {}) {
  return { ...MAPS, ...over };
}

// ---------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------

/** A TOP-LEVEL `const|let|var <clock-name> = <rhs>`: column 0 is the practical "top level" proxy. */
const DECLARATION = new RegExp(`^(?:const|let|var)\\s+(${CLOCK_NAMES.map((n) => n.replace(/_/g, "\\_")).join("|")})\\s*=\\s*(.+?)\\s*$`, "i");

const DATE_PARSE = /^Date\.parse\(\s*(["'`])([^"'`]+)\1\s*\)$/;
const NEW_DATE_METHOD = /^new Date\(\s*(["'`])([^"'`]+)\1\s*\)\.(?:getTime|valueOf)\(\)$/;
const UNARY_PLUS_NEW_DATE = /^\+\s*new Date\(\s*(["'`])([^"'`]+)\1\s*\)$/;
const DATE_UTC = /^Date\.UTC\(\s*([^()]*?)\s*\)$/;
// The numeric calendar: `new Date(2026, 9, 5, 12, 0, 0)`, read in LOCAL time exactly as JavaScript does.
const NEW_DATE_CALENDAR_METHOD = /^new Date\(\s*([^()]*?)\s*\)\.(?:getTime|valueOf)\(\)$/;
const UNARY_PLUS_NEW_DATE_CALENDAR = /^\+\s*new Date\(\s*([^()]*?)\s*\)$/;
const NEW_DATE_CALENDAR = /^new Date\(\s*([^()]*?)\s*\)$/;
const NUMBER = /^[+-]?\d[\d_]*$/;

/** The right-hand side without its trailing `;` or `// comment`. */
function cleanRhs(raw) {
  return raw.replace(/\/\/.*$/, "").trim().replace(/;$/, "").trim();
}

/** One right-hand side in a recognised form: `{form, date, at}`; `null` when it is not a pinned literal. */
function parseInstant(rhs) {
  const text = cleanRhs(rhs);
  let match;

  if ((match = DATE_PARSE.exec(text))) {
    return { form: "Date.parse", date: match[2], at: Date.parse(match[2]) };
  }
  if ((match = NEW_DATE_METHOD.exec(text))) {
    return { form: "new Date(...).getTime()/valueOf()", date: match[2], at: Date.parse(match[2]) };
  }
  if ((match = UNARY_PLUS_NEW_DATE.exec(text))) {
    return { form: "+new Date(...)", date: match[2], at: Date.parse(match[2]) };
  }
  if ((match = DATE_UTC.exec(text))) {
    const args = literalArgs(match[1], 1);
    // Only a literal argument list can be dated here; `Date.UTC(y, m, d)` is the caller's seam, not a pin.
    if (!args) return null;
    const at = Date.UTC(...args);
    if (!Number.isFinite(at)) return null;
    return { form: "Date.UTC", date: args.join(", "), at };
  }
  // The numeric-calendar forms, all of them LOCAL (JavaScript reads `new Date(y, m, d, …)` that way).
  for (const [form, pattern] of [
    ["new Date(y, m, d).getTime()/valueOf() [local]", NEW_DATE_CALENDAR_METHOD],
    ["+new Date(y, m, d) [local]", UNARY_PLUS_NEW_DATE_CALENDAR],
    ["new Date(y, m, d) [local]", NEW_DATE_CALENDAR],
  ]) {
    if (!(match = pattern.exec(text))) continue;
    // Year and month at least: `new Date(0)` is an epoch constant, and `new Date(y, m, d)` is a seam.
    const args = literalArgs(match[1], 2);
    if (!args) return null;
    const at = new Date(...args).getTime();
    if (!Number.isFinite(at)) return null;
    return { form, date: args.join(", "), at };
  }
  if (NUMBER.test(text)) {
    // Numeric separators are legal in a JavaScript number literal and tests do write them
    // (`1_800_000_000_000` is 2027-01-15), so the separators come out before the digits are counted —
    // and the sign never counts as one, or `-1_800_000_000_000` would read as 14 digits.
    const bare = text.replace(/_/g, "");
    const digits = bare.replace(/^[+-]/, "").length;
    // "A bare epoch-ms number literal": 12-14 digits, so a port, a count or a duration is never a clock.
    if (digits >= 12 && digits <= 14) {
      const at = Number(bare);
      if (Number.isFinite(at)) return { form: "epoch-ms literal", date: bare, at };
    }
  }
  return null;
}

/** A comma-separated argument list of number literals, or `null` when any argument is an expression. */
function literalArgs(list, minimum) {
  const args = String(list).split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (args.length < minimum || !args.every((part) => NUMBER.test(part))) return null;
  return args.map((part) => Number(part.replace(/_/g, "")));
}

/**
 * Every top-level pinned instant in one source text: `[{file, line, name, form, date, at}]`.
 *
 * Exported for the self-test below, which feeds it in-memory sources instead of files on disk.
 */
export function pinnedInstantsIn(source, file = "<memory>") {
  const found = [];
  String(source).split("\n").forEach((line, index) => {
    const declaration = DECLARATION.exec(line);
    if (!declaration) return;
    const parsed = parseInstant(declaration[2]);
    if (!parsed) return;
    found.push({ file, line: index + 1, name: declaration[1], ...parsed });
  });
  return found;
}

/** Is this instant near enough to `now` to have been written as "today"? */
export function isRisky(at, now) {
  if (!Number.isFinite(at)) return false;
  return at >= now - RISK_BEHIND_MS && at < now + RISK_AHEAD_MS;
}

/**
 * Is this instant ahead of the risk window but still inside the far edge — i.e. a fixed clock the real
 * one is going to walk into? Judged BEFORE any clock arrives, so a new pin is refused the day it is
 * written rather than a year later, and never on a date: a pin that crosses the far edge only ever
 * stops being a forward pin.
 */
export function isForwardPin(at, now) {
  if (!Number.isFinite(at)) return false;
  return at >= now + RISK_AHEAD_MS && at < FAR_EDGE_MS;
}

/** The failure text for one risky pin: where, when, and what to do about it. */
export function pinProblem(pin, now) {
  const days = Math.round((pin.at - now) / DAY_MS);
  const when = Number.isFinite(pin.at) ? new Date(pin.at).toISOString() : "an unreadable instant";
  return (
    `${pin.file}:${pin.line}: ${pin.name} = ${pin.form}(${pin.date}) pins ${when}, ${days} days from now — `
    + "a pinned clock this close to today goes stale while the TTLs a test exercises run out. "
    + "Take the clock from Date.now() or inject it everywhere, or use a far-future instant "
    + "(e.g. 2099-06-01T12:00:00.000Z)"
  );
}

/** The failure text for one FORWARD pin: still ahead today, but the real clock is going to reach it. */
export function forwardPinProblem(pin, now) {
  const days = Math.round((pin.at - now) / DAY_MS);
  const when = new Date(pin.at).toISOString();
  return (
    `${pin.file}:${pin.line}: ${pin.name} = ${pin.form}(${pin.date}) pins ${when}, ${days} days from now — `
    + "that is outside the risk window today, but a fixed instant before 2099-01-01 drifts into it as the "
    + "real clock moves, and a test must never go red on a calendar date. Use a far-future instant "
    + "(e.g. 2099-06-01T12:00:00.000Z), or add this file to FORWARD_PINS saying why its clock is safe"
  );
}

// ---------------------------------------------------------------------------------------------
// The suite's own files
// ---------------------------------------------------------------------------------------------

function filesUnder(dir, accept) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      // `fixtures/` holds inputs, not suite files, and `node_modules/` is not ours to guard.
      if (entry.name === "fixtures" || entry.name === "node_modules") continue;
      found.push(...filesUnder(full, accept));
    } else if (entry.isFile() && accept(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

/** Every file this guard reads: every `*.test.js` under `tests/` at any depth, plus every
 *  `.js`/`.mjs` helper under `tests/helpers/` at any depth. */
export function scannedFiles() {
  const testFiles = filesUnder(TESTS_DIR, (name) => /\.test\.js$/.test(name));
  const helpers = filesUnder(join(TESTS_DIR, "helpers"), (name) => /\.(js|mjs)$/.test(name));
  return [...new Set([...testFiles, ...helpers])].sort();
}

/** Every pinned instant this guard can see in the suite: `[{file, line, name, form, date, at}]`. */
export function suiteInstants() {
  const found = [];
  for (const absolute of scannedFiles()) {
    const file = relative(TESTS_DIR, absolute);
    found.push(...pinnedInstantsIn(readFileSync(absolute, "utf8"), file));
  }
  return found;
}

function riskyOf(instants, now) {
  return instants.filter((pin) => isRisky(pin.at, now));
}

function groupedByFile(pins) {
  const byFile = new Map();
  for (const pin of pins) {
    if (!byFile.has(pin.file)) byFile.set(pin.file, []);
    byFile.get(pin.file).push(pin);
  }
  return byFile;
}

// ---------------------------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------------------------

/**
 * The failure list the main rule reports: every pin whose file is not silenced by one of the three maps —
 * first the pins inside the risk window (rule 1), then the pins ahead of it but before the far edge
 * (rule 2, the ones the real clock is walking into).
 */
export function judgedProblems(instants, now, over = {}) {
  const maps = mapsWith(over);
  const problems = [];
  for (const pin of instants) {
    if (isExemptFile(pin.file, maps)) continue;
    if (isRisky(pin.at, now)) problems.push(pinProblem(pin, now));
    else if (isForwardPin(pin.at, now)) problems.push(forwardPinProblem(pin, now));
  }
  return problems;
}

/** Is this file exempt from judgement — listed in any of the three reviewed maps? */
export function isExemptFile(file, maps = MAPS) {
  return maps.exceptions[file] !== undefined
    || maps.shiftChecked[file] !== undefined
    || maps.forwardPins[file] !== undefined;
}

/**
 * The stale-entry rule, shared by all three maps, and DELIBERATELY date-free: an entry is stale only when
 * its file pins no clock this guard can see any more (the pin was deleted or renamed). It takes no `now`
 * — see the header for why a rule keyed on where a pin sits relative to the real clock is exactly the
 * calendar reddening this lane exists to prevent.
 */
function entryProblems(instants, label, entries) {
  const byFile = groupedByFile(instants);
  const problems = [];
  for (const [file, reason] of Object.entries(entries)) {
    if ((byFile.get(file) ?? []).length === 0) {
      problems.push(`${file}: the ${label} is stale: that file pins no clock this guard can see`);
    }
    if (!(typeof reason === "string" && reason.length > 20)) {
      problems.push(`${file}: the ${label} carries no reason`);
    }
  }
  return problems;
}

/** Every reviewed-map entry that is stale or unexplained, for all three maps. */
export function entryRuleProblems(instants, over = {}) {
  const maps = mapsWith(over);
  return [
    ...entryProblems(instants, "exception", maps.exceptions),
    ...entryProblems(instants, "shift-checked entry", maps.shiftChecked),
    ...entryProblems(instants, "forward-pin entry", maps.forwardPins),
  ];
}

/**
 * The WHOLE guard over a set of instants at one clock: the pin judgement plus the map-entry rules. This is
 * the one function the main test runs, and the one the date-proof self-test re-runs at five clocks.
 */
export function guardFailures(instants, now, over = {}) {
  return [...judgedProblems(instants, now, over), ...entryRuleProblems(instants, over)];
}

test("no test file pins a clock the suite is about to run past", (t) => {
  const now = Date.now();
  const instants = suiteInstants();
  const riskyFiles = groupedByFile(riskyOf(instants, now));

  const problems = guardFailures(instants, now);

  // Review debt that no longer needs paying, said out loud rather than left to rot in the maps. These
  // are DIAGNOSTICS on purpose: an entry that stopped doing work must never fail the suite on a date.
  for (const [label, entries] of [
    ["exception", EXCEPTIONS],
    ["shift-checked entry", SHIFT_CHECKED],
    ["forward-pin entry", FORWARD_PINS],
  ]) {
    for (const file of Object.keys(entries).sort()) {
      if ((riskyFiles.get(file) ?? []).length > 0) continue;
      if (label === "forward-pin entry") {
        t.diagnostic(
          `${file}: no pin ahead of the risk window any more — either it has drifted in (the entry is now `
          + "doing its real work) or it was fixed; re-review and delete it when it is redundant",
        );
      } else {
        t.diagnostic(`${file}: nothing inside the risk window any more (aged out, not fixed) — its entry can be deleted`);
      }
    }
  }
  t.diagnostic(
    `scanned ${scannedFiles().length} files, ${instants.length} pinned instants, `
    + `${riskyOf(instants, now).length} inside the risk window, `
    + `${instants.filter((pin) => isForwardPin(pin.at, now)).length} ahead of it`,
  );

  // A scanner that stopped seeing the suite would pass silently; hold it to the suite's real size.
  assert.ok(scannedFiles().length >= 300, `the guard should scan the whole suite, saw ${scannedFiles().length} files`);
  assert.ok(instants.length >= 40, `the guard should see the pinned clocks the suite carries, saw ${instants.length}`);
  assert.deepEqual(problems, []);
});

test("every exception names a file that still pins a clock, and names the seam that makes it safe", () => {
  assert.deepEqual(entryProblems(suiteInstants(), "exception", EXCEPTIONS), []);
  for (const [file, reason] of Object.entries(EXCEPTIONS)) {
    assert.match(reason, /inject|seam/i, `the exception for ${file} must name the seam that makes it safe`);
  }
});

test("every shift-checked entry names a file that still pins a clock", () => {
  assert.deepEqual(entryProblems(suiteInstants(), "shift-checked entry", SHIFT_CHECKED), []);
  for (const [file, reason] of Object.entries(SHIFT_CHECKED)) {
    assert.equal(reason, SHIFT_REASON, `the entry for ${file} must carry lane C's 12-10 reason verbatim`);
  }
});

test("every forward-pin entry names a file that still pins a clock, and says why that clock is safe", () => {
  assert.deepEqual(entryProblems(suiteInstants(), "forward-pin entry", FORWARD_PINS), []);
  for (const [file, reason] of Object.entries(FORWARD_PINS)) {
    assert.match(reason, /inject|seam|clock/i, `the entry for ${file} must say whether the file injects that clock`);
  }
});

// ---------------------------------------------------------------------------------------------
// Self-test: in-memory sources, so the rules above are proven rather than assumed
// ---------------------------------------------------------------------------------------------

/** An in-memory file with one top-level line per entry (column 0, like a real test file). */
function source(...lines) {
  return lines.join("\n");
}

const iso = (at) => new Date(at).toISOString();

test("self-test: every form of a pinned clock is detected", () => {
  const stamp = "2026-10-26T15:00:00.000Z";
  const at = Date.parse(stamp);
  const localCalendar = new Date(2026, 9, 26, 15, 0, 0).getTime();
  const cases = [
    ["Date.parse", source(`const NOW = Date.parse("${stamp}");`), at],
    ["new Date().getTime()", source(`const T0 = new Date("${stamp}").getTime();`), at],
    ["new Date().valueOf()", source(`const BASE = new Date("${stamp}").valueOf();`), at],
    ["+new Date", source(`const START = +new Date("${stamp}");`), at],
    ["Date.UTC", source("const FIXED_NOW = Date.UTC(2026, 9, 26, 15, 0, 0);"), Date.UTC(2026, 9, 26, 15, 0, 0)],
    ["epoch-ms literal", source("const T0 = 1_767_225_600_000;"), 1767225600000],
    ["new Date(y, m, d).getTime() [local]", source("const T0 = new Date(2026, 9, 26, 15, 0, 0).getTime();"), localCalendar],
    ["new Date(y, m, d).valueOf() [local]", source("const BASE = new Date(2026, 9, 26, 15, 0, 0).valueOf();"), localCalendar],
    ["+new Date(y, m, d) [local]", source("const START = +new Date(2026, 9, 26, 15, 0, 0);"), localCalendar],
    ["new Date(y, m, d) assigned [local]", source("const CLOCK = new Date(2026, 9, 26, 15, 0, 0);"), localCalendar],
  ];

  for (const [form, text, expected] of cases) {
    const pins = pinnedInstantsIn(text, `<self-test:${form}>`);
    assert.equal(pins.length, 1, `${form}: expected exactly one pin, got ${JSON.stringify(pins)}`);
    assert.equal(pins[0].at, expected, `${form}: read ${iso(pins[0].at)}, expected ${iso(expected)}`);
    assert.equal(pins[0].line, 1);
  }

  // Case-insensitive names, and every clock-like name this guard claims.
  for (const name of CLOCK_NAMES) {
    for (const spelling of [name, name.toLowerCase()]) {
      const pins = pinnedInstantsIn(source(`const ${spelling} = Date.parse("${stamp}");`), "<self-test:names>");
      assert.equal(pins.length, 1, `${spelling} should be a clock-like name`);
    }
  }
  // A name that only STARTS with one is not a clock, and an indented assignment is not top level.
  assert.deepEqual(pinnedInstantsIn(source(`const STARTED_AT = Date.parse("${stamp}");`)), []);
  assert.deepEqual(pinnedInstantsIn(source(`  const NOW = Date.parse("${stamp}");`)), []);
  // A port, a count or a duration is not an epoch, and a seam is not a pin.
  assert.deepEqual(pinnedInstantsIn(source("const BASE = 48;")), []);
  assert.deepEqual(pinnedInstantsIn(source("const BASE = 3000;")), []);
  assert.deepEqual(pinnedInstantsIn(source("const CLOCK = (epoch) => ({ now: () => epoch });")), []);
  assert.deepEqual(pinnedInstantsIn(source("const NOW = Date.now();")), []);
  assert.deepEqual(pinnedInstantsIn(source("const CLOCK = { t: NOW };")), []);
  assert.deepEqual(pinnedInstantsIn(source("const NOW = Date.UTC(y, m, d);")), []);
  // The numeric calendar is read in LOCAL time, like JavaScript, and needs a literal year AND month.
  assert.equal(
    pinnedInstantsIn(source("const T0 = new Date(2026, 9, 26, 15, 0, 0).getTime();"))[0].at,
    new Date(2026, 9, 26, 15, 0, 0).getTime(),
    "a numeric-calendar pin is the LOCAL instant JavaScript builds",
  );
  assert.deepEqual(pinnedInstantsIn(source("const NOW = new Date();")), []);
  assert.deepEqual(pinnedInstantsIn(source("const NOW = new Date(0);")), []);
  assert.deepEqual(pinnedInstantsIn(source("const T0 = new Date(y, m, d).getTime();")), []);
  assert.deepEqual(pinnedInstantsIn(source("const T0 = new Date(2026, 9, day, 12).getTime();")), []);
  assert.deepEqual(pinnedInstantsIn(source("const T0 = new Date(2026, 9, 5).setHours(12);")), []);
});

test("self-test: an epoch-ms literal is read with or without numeric separators", () => {
  // The real shape this guard missed nothing of, but must never miss: `1_800_000_000_000` is
  // 2027-01-15, and it is written with separators in sixteen files.
  const T = 1800000000000;
  for (const [spelling, expected] of [
    ["1_800_000_000_000", T],
    ["1800000000000", T],
    ["1_767_225_600_000", 1767225600000],
    ["+1_800_000_000_000", T],
    ["-1_800_000_000_000", -T],
    ["1_800_000_000_000;", T],
    ["1_800_000_000_000;   // 2027-01-15T08:00:00.000Z", T],
  ]) {
    const pins = pinnedInstantsIn(source(`const T0 = ${spelling}`), `<self-test:epoch:${spelling}>`);
    assert.equal(pins.length, 1, `${spelling} should be one pin`);
    assert.equal(pins[0].form, "epoch-ms literal", `${spelling} should read as an epoch literal`);
    assert.equal(pins[0].at, expected, `${spelling} should read as ${expected}, read ${pins[0].at}`);
  }
  // Separators do not turn a port, a count or a duration into a clock: the digit COUNT is of the digits.
  for (const notAClock of ["1_234", "1_234_567", "1_234_567_890", "1_234_567_890_123_456"]) {
    assert.deepEqual(pinnedInstantsIn(source(`const BASE = ${notAClock};`)), [], `${notAClock} is not an epoch-ms pin`);
  }
});

test("self-test: the risk window has the right edges", () => {
  // Whole seconds, so an ISO string round-trips exactly and the edges are not a rounding accident.
  const now = Math.floor(Date.now() / 1000) * 1000;
  const pinAt = (offsetDays) => source(`const NOW = Date.parse("${iso(now + offsetDays * DAY_MS)}");`);

  // The four the review named: 29 ahead and 44 behind are risks, 31 ahead and 46 behind are not.
  const riskyDays = [29, 0, -1, -44];
  for (const days of riskyDays) {
    const pins = pinnedInstantsIn(pinAt(days), "<self-test:window>");
    assert.equal(pins.length, 1, `${days} days from now should be one pin`);
    assert.equal(isRisky(pins[0].at, now), true, `${days} days from now is inside the risk window`);
  }
  const safeDays = [31, 365, -46, -365];
  for (const days of safeDays) {
    const pins = pinnedInstantsIn(pinAt(days), "<self-test:window>");
    assert.equal(pins.length, 1, `${days} days from now should be one pin`);
    assert.equal(isRisky(pins[0].at, now), false, `${days} days from now is outside the risk window`);
  }

  // The edges themselves: exactly 45 days behind is still "today", exactly 30 days ahead is out of reach.
  assert.equal(isRisky(now - RISK_BEHIND_MS, now), true, "45 days behind is the near edge, and it is a risk");
  assert.equal(isRisky(now - RISK_BEHIND_MS - 1, now), false, "just older than 45 days passes");
  assert.equal(isRisky(now + RISK_AHEAD_MS, now), false, "30 days ahead is far enough");
  assert.equal(isRisky(now + RISK_AHEAD_MS - 1, now), true, "just under 30 days ahead is a risk");

  const problem = pinProblem(pinnedInstantsIn(pinAt(29), "made-up.test.js")[0], now);
  assert.match(problem, /^made-up\.test\.js:1: /);
  assert.match(problem, /29 days from now/);
  assert.match(problem, /Date\.now\(\) or inject it everywhere/);
  assert.match(problem, /far-future instant/);
});

test("self-test: a pin ahead of the window but before the far edge is a FORWARD pin", () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const pinAt = (offsetDays) => pinnedInstantsIn(
    `const NOW = Date.parse("${iso(now + offsetDays * DAY_MS)}");`,
    "made-up.test.js",
  )[0];

  // Rule 2: still ahead today, still reachable by the real clock, so it needs a reviewed reason NOW —
  // not a red suite the day it lands inside the window.
  for (const days of [30, 31, 63, 100, 365]) {
    const pin = pinAt(days);
    assert.equal(isRisky(pin.at, now), false, `${days} days ahead is outside the risk window`);
    assert.equal(isForwardPin(pin.at, now), true, `${days} days ahead is a forward pin`);
    assert.equal(judgedProblems([pin], now).length, 1, `${days} days ahead must be judged, not waved through`);
    const problem = judgedProblems([pin], now)[0];
    assert.match(problem, /ahead of it|outside the risk window today/, problem);
    assert.match(problem, /FORWARD_PINS/, problem);
    assert.match(problem, /2099-06-01T12:00:00\.000Z/, problem);
  }

  // A pin at or beyond the far edge is the fix, and never needs an entry. Nor does history.
  const farAhead = pinnedInstantsIn('const NOW = Date.parse("2099-06-01T12:00:00.000Z");', "made-up.test.js");
  assert.equal(isForwardPin(farAhead[0].at, now), false, "2099 is beyond the far edge");
  assert.deepEqual(judgedProblems(farAhead, now), [], "a far-future pin needs no entry");
  assert.deepEqual(judgedProblems([pinAt(-365)], now), [], "a historical pin needs no entry");

  // The far edge is exclusive: a pin just below it is still a forward pin, one just at it is not.
  assert.equal(isForwardPin(FAR_EDGE_MS - 1, now), true);
  assert.equal(isForwardPin(FAR_EDGE_MS, now), false);

  // Any of the three maps silences the file, and an entry only silences its OWN file.
  const forward = [pinAt(100)];
  for (const over of [
    { exceptions: { "made-up.test.js": "injected: a seam" } },
    { shiftChecked: { "made-up.test.js": SHIFT_REASON } },
    { forwardPins: { "made-up.test.js": "injected: a seam" } },
  ]) {
    assert.deepEqual(judgedProblems(forward, now, over), [], `a reviewed entry silences ${JSON.stringify(over)}`);
  }
  assert.equal(judgedProblems(forward, now, { forwardPins: { "another.test.js": "injected: a seam" } }).length, 1);
});

test("self-test: an unjudged risky pin fails, and a silenced one does not", () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const risky = pinnedInstantsIn(`const NOW = Date.parse("${iso(now - 10 * DAY_MS)}");`, "made-up.test.js");
  const farAhead = pinnedInstantsIn('const NOW = Date.parse("2099-06-01T12:00:00.000Z");', "made-up.test.js");

  assert.deepEqual(judgedProblems(risky, now).length, 1, "an unjudged risky pin is a problem");
  assert.deepEqual(judgedProblems(risky, now, { exceptions: { "made-up.test.js": "injected: a seam" } }), []);
  assert.deepEqual(judgedProblems(risky, now, { shiftChecked: { "made-up.test.js": SHIFT_REASON } }), []);
  assert.deepEqual(judgedProblems(risky, now, { forwardPins: { "made-up.test.js": "injected: a seam" } }), []);
  // A far-future pin never needs judging, and an entry only silences its OWN file.
  assert.deepEqual(judgedProblems(farAhead, now), []);
  assert.equal(judgedProblems(risky, now, { exceptions: { "another.test.js": "injected: a seam" } }).length, 1);
});

test("self-test: the stale-entry rule depends on no date at all", () => {
  const aheadOfToday = pinnedInstantsIn('const NOW = Date.parse("2027-01-15T08:00:00.000Z");', "listed.test.js");
  const beyondTheFarEdge = pinnedInstantsIn('const NOW = Date.parse("2099-06-01T12:00:00.000Z");', "listed.test.js");
  const agedOut = pinnedInstantsIn('const NOW = Date.parse("2023-01-01T00:00:00.000Z");', "listed.test.js");
  const noPin = pinnedInstantsIn("const NOW = Date.now();", "listed.test.js");
  const reason = "injected: a seam that makes it safe";

  // Each map is exercised alone: the OTHER two are empty, or their real entries would be held to this
  // made-up file set and every one of them would read stale.
  const NO_MAPS = { exceptions: {}, shiftChecked: {}, forwardPins: {} };
  for (const [label, key] of [
    ["exception", "exceptions"],
    ["shift-checked entry", "shiftChecked"],
    ["forward-pin entry", "forwardPins"],
  ]) {
    const over = { ...NO_MAPS, [key]: { "listed.test.js": reason } };
    // The pin a listed file carries may be ahead of today, beyond the far edge (a FIX) or aged out — all
    // three keep the entry live. Only a file that pins NOTHING is stale, which is what keeps this guard
    // off the calendar: no `now` is ever consulted here.
    for (const pins of [aheadOfToday, beyondTheFarEdge, agedOut]) {
      assert.deepEqual(entryRuleProblems(pins, over), [], `${label}: ${pins[0].date} must keep the entry live`);
    }
    assert.equal(entryRuleProblems(noPin, over).length, 1, `${label}: a file that pins nothing is stale`);
    assert.match(entryRuleProblems(noPin, over)[0], /pins no clock/);
    const noReason = { ...NO_MAPS, [key]: { "listed.test.js": "" } };
    assert.equal(entryRuleProblems(aheadOfToday, noReason).length, 1, `${label}: a reason is required`);
    assert.match(entryRuleProblems(aheadOfToday, noReason)[0], /carries no reason/);
  }

  // And it takes no clock at all, so no date can ever change its answer.
  assert.equal(entryRuleProblems.length, 1, "entryRuleProblems(instants, maps?) — it must never take a `now`");
});

test("self-test: the whole guard is date-proof on the REAL suite, at today and up to +800 days", (t) => {
  const instants = suiteInstants();
  const base = Date.now();
  const offsets = [0, 20, 40, 400, 800];

  assert.ok(instants.length >= 40, `the scan must see the suite it is proving, saw ${instants.length} pins`);
  for (const days of offsets) {
    const now = base + days * DAY_MS;
    assert.deepEqual(
      guardFailures(instants, now),
      [],
      `the guard must be green at now + ${days} days (${iso(now)}), against the real files and all three maps`,
    );
  }

  // The offsets are not decorative. +20 days is when the forward pins the repo carries today land inside
  // the risk window, so the green above IS the three maps doing their job: empty `FORWARD_PINS` and this
  // exact run fails. Without this assertion a date-proof test would prove only that nothing changes.
  assert.ok(
    guardFailures(instants, base + 20 * DAY_MS, { forwardPins: {} }).length > 0,
    "with FORWARD_PINS emptied the +20 day run must fail — otherwise this date-proof test proves nothing",
  );
  t.diagnostic(
    `re-ran the whole scan+judgement over ${instants.length} pins from ${scannedFiles().length} real files at `
    + offsets.map((days) => (days === 0 ? "today" : `+${days}d`)).join(", "),
  );
});

/**
 * WHAT THIS GUARD DOES NOT SEE, stated so nobody reads it as complete: every form above is a LITERAL on
 * a top-level clock name. A pin built from a variable or a helper is invisible to it —
 * `const NOW = makeNow()`, `const T0 = startOfLocalDay(new Date(2026, 9, 5))`, `const BASE = TODAY + DAY_MS`,
 * `const NOW = new Date(Date.parse(INPUT))` — because the scanner reads argument lists, not evaluated
 * code, and only at column 0. It is a tripwire for the shape a test actually takes, not a proof: a file
 * that hides its clock behind one indirection still needs a human to judge it, and the `SHIFT_CHECKED`
 * and `FORWARD_PINS` evidence is the other half of the answer.
 *
 * The far edge is 2099-01-01, so a pin listed in `FORWARD_PINS` stays exempt for the rest of the
 * century: the map is a review bucket, not a timer.
 */