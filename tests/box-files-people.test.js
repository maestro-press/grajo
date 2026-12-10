/**
 * Box files, phase 2b: the owner's BOX ADDRESS BOOK
 * (`servers/gateway/box-files/people.js`, `servers/gateway/routes/box-files-people.js`).
 *
 * Crow assigns a Box task and writes a Box @mention only to somebody the OWNER wrote down first, so this
 * file pins the three things that make that true:
 *
 *   1. THE FILE (`<CROW_HOME>/secrets/box-files-people.json`) is read under 2a's `host-file.js` rules —
 *      a real 0700 `secrets` directory, a file opened `O_NOFOLLOW` and judged on the descriptor — and
 *      its entries are `{name, login}`: 200 at most, a name of 1–80 characters with control and bidi
 *      characters REFUSED (never escaped), a lower-cased email-shaped login, one entry per login.
 *   2. THE PAGE (`/dashboard/box-files/people`) is the owner's own: the dashboard session, the CSRF rail,
 *      an explicit Funnel refusal and an explicit relayed-socket refusal, exactly as 2a's approval page.
 *   3. THE LOGIN IS CHECKED WITH BOX when an entry is saved: an exact match saves it, "no match" refuses
 *      it with the approved sentence, and a 403/404/failure SAVES IT UNVERIFIED with one log line and no
 *      new owner text (a non-admin Box account cannot list users, so the check is one Crow cannot make —
 *      not proof that the owner's colleague does not exist).
 *
 * Matching is strict on purpose: exactly ONE entry whose name (case-insensitive, trimmed) or login
 * equals what the AI named. Nobody, or two people, is "not in your Box address book" — never a guess.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";
import { csrfTokenFor } from "./helpers/csrf-token.mjs";

const root = mkdtempSync(join(tmpdir(), "box-files-people-"));
after(() => rmScratch(root));

const { default: express } = await import("express");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const {
  BOX_FILES_PEOPLE_COPY, BOX_FILES_PEOPLE_PATH, boxFilesPeopleRouter, checkLoginWithBox,
} = await import("../servers/gateway/routes/box-files-people.js");
const P = await import("../servers/gateway/box-files/people.js");

const RELAY_SOURCE_V4 = "127.0.77.1";
const COPY = BOX_FILES_PEOPLE_COPY;
const servers = [];
let n = 0;

after(() => { for (const s of servers) s.close(); });

/* ------------------------------------------------------------------ fixtures */

/** A fresh Crow home with a 0700 `secrets` directory. */
function makeHome() {
  const home = join(root, `h${(n += 1)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  return home;
}

/** Write the address book file directly (mode 0600 unless a test says otherwise). */
function writeBook(home, people, { mode = 0o600 } = {}) {
  const path = P.boxPeoplePath(home);
  writeFileSync(path, `${JSON.stringify(people, null, 2)}\n`, { mode });
  chmodSync(path, mode);
  return path;
}

const ALEX = { name: "Alex Smith", login: "alex@example.com" };
const SAM = { name: "Sam", login: "sam@example.com" };
const SAM_TWO = { name: "Sam", login: "sam.two@example.com" };

/** A fake Box that answers the ONE call the page makes when an entry is saved. */
function fakeBox({ status = 200, entries = [], throwError = null } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (throwError) throw throwError;
    if (status !== 200) return new Response(JSON.stringify({ code: "refused" }), { status });
    return new Response(JSON.stringify({ entries }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { impl, calls };
}

/** One listening dashboard stand-in: the real CSRF rail, then the real people router. */
async function startWorld({ home, box = fakeBox(), ownerCheck = async () => true } = {}) {
  const lines = [];
  const log = { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) };
  const client = { boxFetch: box.impl };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  };
  const dash = express.Router();
  dash.use("/dashboard", csrfMiddleware);
  dash.use(boxFilesPeopleRouter(sessionGate, {
    crowHome: home,
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck,
    client,
    log,
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { port: server.address().port, box, lines, home };
}

function call(world, method, path, {
  body, token = "session-a", csrf = true, headers = {}, localAddress, cookie = true,
} = {}) {
  const form = body === undefined ? null : (typeof body === "string" ? body : new URLSearchParams(body).toString());
  const h = { host: `127.0.0.1:${world.port}`, ...headers };
  if (form !== null) {
    h["content-type"] = "application/x-www-form-urlencoded";
    h["content-length"] = Buffer.byteLength(form);
  }
  if (cookie && token) h.cookie = `crow_session=${token}`;
  if (cookie && token && csrf && form !== null) {
    const params = new URLSearchParams(form);
    params.set("_csrf", csrf === true ? csrfTokenFor(token) : String(csrf));
    const withToken = params.toString();
    h["content-length"] = Buffer.byteLength(withToken);
    return send(world, method, path, h, withToken, localAddress);
  }
  return send(world, method, path, h, form, localAddress);
}

function send(world, method, path, headers, payload, localAddress) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: world.port, method, path, headers, agent: false,
      ...(localAddress ? { localAddress } : {}),
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text, location: res.headers.location }));
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

const get = (world, path, opts) => call(world, "GET", path, opts);
const post = (world, path, body = {}, opts) => call(world, "POST", path, { body, ...opts });

/* -------------------------------------------------------------- the storage */

test("a missing list is an empty one, and the file is a plain [{name, login}] array", async () => {
  const home = makeHome();
  const empty = P.readPeople({ crowHome: home });
  assert.deepEqual(empty, { ok: true, people: [], reason: null }, "no file yet: nobody, and no error");

  const added = await P.addPerson({ crowHome: home, name: "Alex Smith", login: "Alex@Example.com " });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.deepEqual(added.person, ALEX, "the login is lower-cased and both ends trimmed");

  const raw = JSON.parse(readFileSync(P.boxPeoplePath(home), "utf8"));
  assert.deepEqual(raw, [ALEX], "the file holds the array, in the owner's order");
  const st = (await import("node:fs")).statSync(P.boxPeoplePath(home), { throwIfNoEntry: false });
  assert.equal(Number(st.mode) & 0o777, 0o600, "the file is owner-only");
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [ALEX]);
});

test("a file another principal could have written is not a list: mode and symlink are refused", async () => {
  const home = makeHome();
  writeBook(home, [ALEX], { mode: 0o644 });
  const loose = P.readPeople({ crowHome: home });
  assert.equal(loose.ok, false);
  assert.equal(loose.reason, "unsafe_file", "a group/other-readable file is refused, not repaired");
  assert.deepEqual(loose.people, []);
  assert.deepEqual(P.peopleForMatching({ crowHome: home }), { people: [] }, "an untrusted list resolves nobody");

  const other = makeHome();
  writeBook(other, [SAM]);
  const linked = makeHome();
  symlinkSync(P.boxPeoplePath(other), P.boxPeoplePath(linked));
  const read = P.readPeople({ crowHome: linked });
  assert.equal(read.ok, false, "a symlinked list is refused");
  assert.deepEqual(read.people, []);
});

test("the list holds 200 entries at most, and one entry per login", async () => {
  const home = makeHome();
  const full = Array.from({ length: P.BOX_PEOPLE_MAX_ENTRIES }, (_unused, i) => ({
    name: `Person ${i}`, login: `person${i}@example.com`,
  }));
  writeBook(home, full);
  assert.equal(P.readPeople({ crowHome: home }).people.length, P.BOX_PEOPLE_MAX_ENTRIES);

  const over = await P.addPerson({ crowHome: home, name: "One too many", login: "extra@example.com" });
  assert.equal(over.ok, false);
  assert.equal(over.code, "cap");
  assert.equal(P.readPeople({ crowHome: home }).people.length, P.BOX_PEOPLE_MAX_ENTRIES, "nothing was written");

  // A login already on the list RENAMES that entry: the list can never hold two, and the page's one form
  // is also how a name is corrected.
  const small = makeHome();
  await P.addPerson({ crowHome: small, name: "Alex", login: "alex@example.com" });
  const renamed = await P.addPerson({ crowHome: small, name: "Alex Smith", login: "ALEX@example.com" });
  assert.equal(renamed.ok, true);
  assert.equal(renamed.created, false);
  const people = P.readPeople({ crowHome: small }).people;
  assert.equal(people.length, 1);
  assert.deepEqual(people[0], ALEX);
});

test("a name with a control or bidi character, a too-long name and a login that is not one are refused", async () => {
  const home = makeHome();
  const bad = [
    [{ name: `Alex\u202ESmith`, login: "alex@example.com" }, "name", "a bidi override"],
    [{ name: "Alex\u200B", login: "alex@example.com" }, "name", "a zero-width space"],
    [{ name: "Alex\u0007", login: "alex@example.com" }, "name", "a control character"],
    [{ name: "   ", login: "alex@example.com" }, "name", "an empty name"],
    [{ name: "A".repeat(P.BOX_PEOPLE_NAME_MAX + 1), login: "alex@example.com" }, "name", "a name past 80"],
    [{ name: "Alex", login: "not-an-email" }, "login", "a login with no @"],
    [{ name: "Alex", login: "alex@example" }, "login", "a login with no dot in the domain"],
    [{ name: "Alex", login: `${"a".repeat(250)}@example.com` }, "login", "a login past 254"],
  ];
  for (const [entry, code, label] of bad) {
    const added = await P.addPerson({ crowHome: home, ...entry });
    assert.equal(added.ok, false, label);
    assert.equal(added.code, code, label);
  }
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [], "nothing invalid was ever saved");

  // 80 characters exactly is fine, and astral characters count as ONE each.
  const eighty = "😀".repeat(P.BOX_PEOPLE_NAME_MAX);
  const ok = await P.addPerson({ crowHome: home, name: eighty, login: "alex@example.com" });
  assert.equal(ok.ok, true, "a name of 80 code points is saved");
});

test("remove takes exactly one login off the list, and reports whether it did", async () => {
  const home = makeHome();
  await P.addPerson({ crowHome: home, ...ALEX });
  await P.addPerson({ crowHome: home, ...SAM });

  const removed = await P.removePerson({ crowHome: home, login: "ALEX@example.com" });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [SAM]);

  const again = await P.removePerson({ crowHome: home, login: ALEX.login });
  assert.equal(again.ok, true);
  assert.equal(again.removed, false, "removing somebody who is not there changes nothing");
});

/* -------------------------------------------------------------- the matching */

test("a person is matched by exact name or login, and never guessed", () => {
  const people = [ALEX, SAM, SAM_TWO];
  const byName = P.matchPerson({ people, value: "alex smith" });
  assert.equal(byName.ok, true, "the name is matched case-insensitively");
  assert.deepEqual(byName.person, ALEX);

  const byLogin = P.matchPerson({ people, value: " ALEX@Example.com " });
  assert.equal(byLogin.ok, true, "the login is matched case-insensitively, trimmed");
  assert.deepEqual(byLogin.person, ALEX);

  const ambiguous = P.matchPerson({ people, value: "Sam" });
  assert.equal(ambiguous.ok, false, "two entries named Sam are never resolved by picking one");
  assert.equal(ambiguous.code, "ambiguous");
  assert.equal(ambiguous.person, null);

  const miss = P.matchPerson({ people, value: "sam@elsewhere.example" });
  assert.equal(miss.ok, false);
  assert.equal(miss.code, "miss");
  assert.equal(P.matchPerson({ people, value: "" }).code, "miss");

  // A partial name is not a match either: the AI must name somebody the owner wrote down.
  assert.equal(P.matchPerson({ people, value: "Alex" }).code, "miss");
});

/* ------------------------------------------------------------ the owner file */

test("reading the list never needs Box, and an unreadable list is nobody", () => {
  const home = makeHome();
  writeBook(home, "not an array at all");
  const read = P.readPeople({ crowHome: home });
  assert.equal(read.ok, false);
  assert.equal(read.reason, "invalid");
  assert.deepEqual(P.peopleForMatching({ crowHome: home }).people, []);
});

/* ----------------------------------------------------------- the login check */

test("the login check: an exact match, no match, and every answer Crow cannot get", async () => {
  const match = await checkLoginWithBox({
    client: { boxFetch: fakeBox({ entries: [{ login: "alex@example.com", name: "Alex Smith" }] }).impl },
    login: "Alex@Example.com",
  });
  assert.deepEqual(match, { verdict: "match", reason: null });

  const unknown = await checkLoginWithBox({ client: { boxFetch: fakeBox({ entries: [] }).impl }, login: "alex@example.com" });
  assert.equal(unknown.verdict, "unknown", "Box answered, and nobody has that login");

  const near = await checkLoginWithBox({
    client: { boxFetch: fakeBox({ entries: [{ login: "alex.other@example.com", name: "Alex" }] }).impl },
    login: "alex@example.com",
  });
  assert.equal(near.verdict, "unknown", "a partial login match is not a match");

  // A non-admin Box account cannot list users at all (Box answers 403), and 404 is the same for Crow: the
  // check could not be made, so the entry is saved UNVERIFIED rather than refused.
  for (const status of [403, 404, 500]) {
    const refused = await checkLoginWithBox({ client: { boxFetch: fakeBox({ status }).impl }, login: "alex@example.com" });
    assert.equal(refused.verdict, "unverified", `status ${status}`);
  }
  const broken = await checkLoginWithBox({
    client: { boxFetch: fakeBox({ throwError: Object.assign(new Error("down"), { code: "request_failed" }) }).impl },
    login: "alex@example.com",
  });
  assert.deepEqual(broken, { verdict: "unverified", reason: "request_failed" });
});

test("the check calls Box the one way the plan names: filter_term and fields", async () => {
  const box = fakeBox({ entries: [{ login: "alex@example.com", name: "Alex Smith" }] });
  await checkLoginWithBox({ client: { boxFetch: box.impl }, login: "alex@example.com" });
  assert.equal(box.calls.length, 1);
  const url = new URL(box.calls[0].url, "https://api.box.test");
  assert.equal(url.pathname, "/users");
  assert.equal(url.searchParams.get("filter_term"), "alex@example.com");
  assert.equal(url.searchParams.get("fields"), "login,name");
  assert.equal(String(box.calls[0].init.method || "GET").toUpperCase(), "GET");
});

/* ----------------------------------------------------------------- the page */

test("the page shows the approved words, the list, and the Add person and Remove buttons", async () => {
  const home = makeHome();
  writeBook(home, [ALEX]);
  const world = await startWorld({ home });
  const page = await get(world, BOX_FILES_PEOPLE_PATH);
  assert.equal(page.status, 200);
  for (const name of ["title", "help", "nameLabel", "loginLabel", "add", "remove"]) {
    assert.ok(page.text.includes(COPY.en[name]), `the page shows ${name}: ${COPY.en[name]}`);
  }
  assert.ok(page.text.includes("Alex Smith"), "the entry's name");
  assert.ok(page.text.includes("alex@example.com"), "and its login");
  assert.ok(page.text.includes(`action="${BOX_FILES_PEOPLE_PATH}/add"`));
  assert.equal(page.text.includes(`action="${BOX_FILES_PEOPLE_PATH}/remove"`), true);
  // The entry's own text is escaped, never markup.
  const escaped = makeHome();
  writeBook(escaped, [{ name: "<b>Alex</b>", login: "alex@example.com" }]);
  const other = await startWorld({ home: escaped });
  const escapedPage = await get(other, BOX_FILES_PEOPLE_PATH);
  assert.equal(escapedPage.text.includes("<b>Alex</b>"), false, "a name is escaped");
  assert.ok(escapedPage.text.includes("&lt;b&gt;Alex&lt;/b&gt;"));
});

test("only the owner's own session, with the CSRF token, may list or change the book", async () => {
  const home = makeHome();
  writeBook(home, [ALEX]);
  const notOwner = await startWorld({ home, ownerCheck: async () => false });
  for (const res of [
    await get(notOwner, BOX_FILES_PEOPLE_PATH),
    await post(notOwner, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Sam", login: SAM.login }),
    await post(notOwner, `${BOX_FILES_PEOPLE_PATH}/remove`, { login: ALEX.login }),
  ]) {
    assert.equal(res.status, 403, res.text.slice(0, 200));
  }
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [ALEX], "nothing was saved or removed");

  const world = await startWorld({ home });
  assert.equal((await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Sam", login: SAM.login }, { csrf: null })).status, 403);
  assert.equal((await post(world, `${BOX_FILES_PEOPLE_PATH}/remove`, { login: ALEX.login }, { csrf: null })).status, 403);
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [ALEX], "a POST without the token changes nothing");
});

test("a relayed socket and a Funneled request are both refused, even with the public switch on", async () => {
  const home = makeHome();
  writeBook(home, [ALEX]);
  const world = await startWorld({ home });
  const previous = process.env.CROW_DASHBOARD_PUBLIC;
  process.env.CROW_DASHBOARD_PUBLIC = "true";
  try {
    assert.equal((await get(world, BOX_FILES_PEOPLE_PATH, { localAddress: RELAY_SOURCE_V4 })).status, 403);
    assert.equal((await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Sam", login: SAM.login }, { localAddress: RELAY_SOURCE_V4 })).status, 403);
    assert.equal((await get(world, BOX_FILES_PEOPLE_PATH, { headers: { "tailscale-funnel-request": "1" } })).status, 403);
    assert.equal((await post(world, `${BOX_FILES_PEOPLE_PATH}/remove`, { login: ALEX.login }, { headers: { "tailscale-funnel-request": "1" } })).status, 403);
  } finally {
    if (previous === undefined) delete process.env.CROW_DASHBOARD_PUBLIC;
    else process.env.CROW_DASHBOARD_PUBLIC = previous;
  }
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [ALEX]);
});

test("saving an entry Box knows stores it; saving one Box does not know refuses it", async () => {
  const home = makeHome();
  const known = await startWorld({
    home,
    box: fakeBox({ entries: [{ login: "alex@example.com", name: "Alex Smith" }] }),
  });
  const saved = await post(known, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Alex Smith", login: "Alex@Example.com" });
  assert.equal(saved.status, 303, saved.text.slice(0, 300));
  assert.equal(saved.location, BOX_FILES_PEOPLE_PATH);
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [ALEX]);

  const unknown = await startWorld({ home, box: fakeBox({ entries: [] }) });
  const refused = await post(unknown, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Nobody", login: "nobody@example.com" });
  assert.equal(refused.status, 400);
  assert.ok(refused.text.includes(COPY.en.unknownLogin), refused.text.slice(0, 500));
  assert.equal(COPY.es.unknownLogin, "Box no reconoce este usuario.", "the approved Spanish half is the table's");
  assert.deepEqual(
    P.readPeople({ crowHome: home }).people.map((person) => person.login),
    ["alex@example.com"],
    "an unknown login is not saved",
  );
});

test("a 403 from Box saves the entry UNVERIFIED, with one log line and no new owner text", async () => {
  const home = makeHome();
  const world = await startWorld({
    home,
    box: fakeBox({ status: 403, throwError: null }),
  });
  const res = await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Sam", login: SAM.login });
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [SAM], "the entry is saved anyway");
  assert.equal(world.lines.length, 1, `one log line, not a page full: ${JSON.stringify(world.lines)}`);
  assert.match(world.lines[0], /saved unverified/);
  assert.equal(world.lines[0].includes(SAM.login), false, "the line never names the person");

  // And the page says nothing about it: no new owner-facing sentence was invented.
  const page = await get(world, BOX_FILES_PEOPLE_PATH);
  assert.equal(page.text.includes("unverified"), false, "the page carries no such word");
  assert.equal(page.text.includes(COPY.en.unknownLogin), false, "and no refusal either");
});

test("a name or login that cannot be an entry is refused, and the form comes back", async () => {
  const home = makeHome();
  const world = await startWorld({ home, box: fakeBox({ entries: [] }) });
  const badName = await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: `bad\u202Ename`, login: ALEX.login });
  assert.equal(badName.status, 400);
  assert.match(badName.text, /aria-invalid="true"/, "the offending field is marked");
  assert.equal(badName.text.includes(COPY.en.unknownLogin), false, "not the unknown-login sentence");
  const badLogin = await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Alex", login: "not-a-login" });
  assert.equal(badLogin.status, 400);
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [], "nothing was saved");
  assert.deepEqual(world.box.calls, [], "and Box was never asked about a login that is not one");
});

test("remove takes one entry off the list over the page", async () => {
  const home = makeHome();
  writeBook(home, [ALEX, SAM]);
  const world = await startWorld({ home });
  const res = await post(world, `${BOX_FILES_PEOPLE_PATH}/remove`, { login: ALEX.login });
  assert.equal(res.status, 303);
  assert.equal(res.location, BOX_FILES_PEOPLE_PATH);
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [SAM]);
  assert.equal(existsSync(P.boxPeoplePath(home)), true, "the file stays, with the entry that is left");
});

/* ------------------------------------------- a name may not forge Box's mention markup */

/**
 * THE ADDRESS BOOK IS WHAT BUILDS `@[<id>:<name>]`, so a name carrying any part of that markup is how one
 * tag becomes two. Round 2 of the security review: the five characters are refused on the way IN, an
 * entry written before the rule is never usable, and the ONE function that builds the name strips them
 * on the way OUT.
 */
test("a name carrying Box's markup characters is refused, and the markup name strips them anyway", async () => {
  const home = makeHome();
  for (const name of ["a]b", "a[b", "a{b", "a}b", "a@b"]) {
    const added = await P.addPerson({ crowHome: home, name, login: ALEX.login });
    assert.equal(added.ok, false, `a name carrying ${JSON.stringify(name)} is refused`);
    assert.equal(added.code, "name", name);
    assert.deepEqual(P.validatePerson({ name, login: ALEX.login }), { error: "name" }, name);
  }
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [], "nothing invalid was saved");

  // The page's own form answers the same way: 400, the field marked, nothing saved, Box never asked.
  const world = await startWorld({ home, box: fakeBox({ entries: [{ login: ALEX.login, name: "Alexandra Smith" }] }) });
  const refused = await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "a]b", login: ALEX.login });
  assert.equal(refused.status, 400);
  assert.match(refused.text, /aria-invalid="true"/);
  assert.deepEqual(P.readPeople({ crowHome: home }).people, []);
  assert.deepEqual(world.box.calls, [], "an entry that is not one is never sent to Box");

  // An entry written BEFORE the rule (or by hand) is not usable: it never resolves to a person.
  const legacy = makeHome();
  writeBook(legacy, [{ name: "Sam] @[12345:CEO", login: SAM.login }]);
  assert.deepEqual(P.readPeople({ crowHome: legacy }).people, [], "the entry is not a person any more");
  assert.deepEqual(P.peopleForMatching({ crowHome: legacy }), { people: [] }, "and resolves nobody");

  // THE NAME THAT GOES IN THE MARKUP: the address-book name with `[`, `]`, `@` and `:` removed (and the
  // login when nothing usable is left), never Box's display name.
  const people = [{ name: "Sam] @[12345:CEO", login: SAM.login }, { name: "Alex: Smith", login: ALEX.login }];
  assert.equal(P.mentionName({ people, login: SAM.login }), "Sam 12345CEO");
  assert.equal(P.mentionName({ people, login: ALEX.login }), "Alex Smith");
  assert.equal(P.mentionName({ people, login: "nobody@example.com" }), "nobody@example.com", "a login with no entry is its own name");
  // A name made of nothing BUT markup characters leaves nothing: the login is the fallback, so the tag
  // still names somebody real and still carries no bracket.
  assert.equal(P.mentionName({ people: [{ name: "[]@:", login: SAM.login }], login: SAM.login }), SAM.login);
});

/* ------------------------ the button and the refusal the owner approved (round 3) */

/** The two rows the owner approved "as proposed", EN and ES verbatim. */
const APPROVED_PEOPLE = Object.freeze({
  add: { en: "Add person", es: "Agregar persona" },
  invalid: {
    en: "Check the name and the Box login (an email address), then try again. Nothing was saved.",
    es: "Revisa el nombre y el usuario de Box (un correo), y vuelve a intentarlo. No se guardó nada.",
  },
});
/** The generic lines the two rows replace, on THIS page only. */
const GENERIC = Object.freeze({
  save: "Save",
  saveEs: "Guardar",
  badRequest: "That request had a repeated or invalid field, so nothing was changed.",
  badRequestEs: "La solicitud tenía un campo repetido o no válido, así que no se cambió nada.",
});

/** The Spanish dashboard: the same session, with the login pages' language cookie. */
const SPANISH_GET = Object.freeze({ token: null, headers: { cookie: "crow_session=session-a; crow_lang=es" } });
/** A POST that stays in Spanish: the cookie rides on the session token, the CSRF token is the session's. */
const spanishPost = () => ({ token: "session-a; crow_lang=es", csrf: csrfTokenFor("session-a") });

test("the add form's button is 'Add person', EN and ES verbatim, and Remove is unchanged", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  assert.ok(translations["boxFiles.people.add"], "boxFiles.people.add is in the i18n table");
  assert.equal(translations["boxFiles.people.add"].en, APPROVED_PEOPLE.add.en);
  assert.equal(translations["boxFiles.people.add"].es, APPROVED_PEOPLE.add.es);
  assert.equal(COPY.en.add, APPROVED_PEOPLE.add.en, "the page's own table reads that row");
  assert.equal(COPY.es.add, APPROVED_PEOPLE.add.es);

  const home = makeHome();
  writeBook(home, [ALEX]);
  const world = await startWorld({ home });

  const english = await get(world, BOX_FILES_PEOPLE_PATH);
  assert.equal(english.status, 200);
  assert.ok(english.text.includes(`>${APPROVED_PEOPLE.add.en}</button>`), english.text.slice(0, 900));
  assert.equal(english.text.includes(`>${GENERIC.save}</button>`), false, "the generic Save word is gone from this form");
  assert.ok(english.text.includes(`>${COPY.en.remove}</button>`), "the row buttons keep Remove");

  const spanish = await get(world, BOX_FILES_PEOPLE_PATH, SPANISH_GET);
  assert.ok(spanish.text.includes(`>${APPROVED_PEOPLE.add.es}</button>`), spanish.text.slice(0, 900));
  assert.equal(spanish.text.includes(`>${GENERIC.saveEs}</button>`), false);
  assert.ok(spanish.text.includes(`>${COPY.es.remove}</button>`));
  assert.match(spanish.text, /<html lang="es">/);
});

test("an invalid name or login gets its own approved sentence, EN and ES, never the generic one", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  assert.ok(translations["boxFiles.people.invalid"], "boxFiles.people.invalid is in the i18n table");
  assert.equal(translations["boxFiles.people.invalid"].en, APPROVED_PEOPLE.invalid.en);
  assert.equal(translations["boxFiles.people.invalid"].es, APPROVED_PEOPLE.invalid.es);
  assert.equal(COPY.en.invalid, APPROVED_PEOPLE.invalid.en, "the page's own table reads that row");
  assert.equal(COPY.es.invalid, APPROVED_PEOPLE.invalid.es);

  const home = makeHome();
  const world = await startWorld({ home, box: fakeBox({ entries: [] }) });

  // A name that cannot be an entry.
  const badName = await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: `bad\u202Ename`, login: ALEX.login });
  assert.equal(badName.status, 400);
  assert.ok(badName.text.includes(APPROVED_PEOPLE.invalid.en), badName.text.slice(0, 700));
  assert.equal(badName.text.includes(GENERIC.badRequest), false, "not the generic 'a field was invalid' line any more");
  assert.match(badName.text, /aria-invalid="true"/, "the field is still marked");

  // A login that is not one, in Spanish.
  const badLogin = await post(world, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Alex", login: "not-a-login" }, spanishPost());
  assert.equal(badLogin.status, 400);
  assert.ok(badLogin.text.includes(APPROVED_PEOPLE.invalid.es), badLogin.text.slice(0, 700));
  assert.equal(badLogin.text.includes(GENERIC.badRequestEs), false, "not the generic Spanish line either");
  assert.equal(badLogin.text.includes(APPROVED_PEOPLE.invalid.en), false, "and not the English one");
  assert.match(badLogin.text, /aria-invalid="true"/);
  assert.match(badLogin.text, /<html lang="es">/);

  assert.deepEqual(P.readPeople({ crowHome: home }).people, [], "nothing was saved");
  assert.deepEqual(world.box.calls, [], "and Box was never asked about an entry that is not one");
});

/* ------------------------- the owner-only refusal is Crow's own approved line, in the owner's language */

test("a non-owner gets the approved owner-only line, EN and ES, never a hand-written one", async () => {
  const { t } = await import("../servers/gateway/dashboard/shared/i18n.js");
  const home = makeHome();
  writeBook(home, [ALEX]);
  const notOwner = await startWorld({ home, ownerCheck: async () => false });

  const english = await get(notOwner, BOX_FILES_PEOPLE_PATH);
  assert.equal(english.status, 403);
  assert.equal(english.text, t("fixit.flash.ownerOnly", "en"));
  assert.equal(english.text, "Only the owner, signed in on this Crow, can do that.");
  assert.match(String(english.headers["content-type"]), /^text\/plain/);

  const spanish = await get(notOwner, BOX_FILES_PEOPLE_PATH, SPANISH_GET);
  assert.equal(spanish.status, 403);
  assert.equal(spanish.text, t("fixit.flash.ownerOnly", "es"));
  assert.equal(spanish.text, "Solo el propietario, con la sesión iniciada en este Crow, puede hacer eso.");
  assert.equal(spanish.text.includes("Only the owner"), false, "not the English line under a Spanish cookie");

  // The two POSTs answer with the same approved line, and nothing on the list changed.
  const add = await post(notOwner, `${BOX_FILES_PEOPLE_PATH}/add`, { name: "Sam", login: SAM.login });
  assert.equal(add.status, 403);
  assert.equal(add.text, t("fixit.flash.ownerOnly", "en"));
  const remove = await post(notOwner, `${BOX_FILES_PEOPLE_PATH}/remove`, { login: ALEX.login });
  assert.equal(remove.status, 403);
  assert.equal(remove.text, t("fixit.flash.ownerOnly", "en"));
  assert.deepEqual(P.readPeople({ crowHome: home }).people, [ALEX], "nothing was saved or removed");
});

/* ------------------------------------------ phase 4: a page that cannot be drawn */

// The plain-text 500 the address book page answers when it cannot be drawn is the approved EN/ES
// line from ONE i18n key — the same line the Box setup page answers, never a hand-written sentence.
const PAGE_ERROR = Object.freeze({
  en: "Crow could not show the Box page. Try again.",
  es: "Crow no pudo mostrar la página de Box. Vuelve a intentarlo.",
});

/** One dashboard stand-in whose address book cannot be read: `crowHome` itself throws. */
async function startBrokenWorld() {
  const lines = [];
  const log = { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) };
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessionGate = (req, _res, next) => {
    const m = /(?:^|;\s*)crow_session=([^;]+)/.exec(String(req.headers.cookie || ""));
    if (m) req.dashboardSession = m[1];
    next();
  };
  const dash = express.Router();
  dash.use("/dashboard", csrfMiddleware);
  dash.use(boxFilesPeopleRouter(sessionGate, {
    crowHome: () => { throw new Error("the address book renderer failed"); },
    openDb: () => ({ execute: async () => ({ rows: [] }), close() {} }),
    ownerCheck: async () => true,
    client: { boxFetch: async () => new Response("{}", { status: 500 }) },
    log,
  }));
  app.use(dash);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { port: server.address().port, lines };
}

test("an address book page that cannot be drawn answers the approved line, in the owner's language", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  const world = await startBrokenWorld();

  const english = await get(world, BOX_FILES_PEOPLE_PATH);
  assert.equal(english.status, 500);
  assert.equal(english.text, PAGE_ERROR.en, "the approved page-error line, verbatim");
  assert.equal(translations["boxFiles.pageError"].en, PAGE_ERROR.en, "read from the one i18n key");
  assert.equal(english.text.includes("could not draw"), false, "the old invented sentence is gone");

  const spanish = await get(world, BOX_FILES_PEOPLE_PATH, SPANISH_GET);
  assert.equal(spanish.status, 500);
  assert.equal(spanish.text, PAGE_ERROR.es, "the same line, in the owner's language");
  assert.equal(translations["boxFiles.pageError"].es, PAGE_ERROR.es);
  assert.equal(spanish.text.includes("could not draw"), false);

  assert.ok(world.lines.some((line) => line.startsWith("[box-files]")), "the failure is still logged");
});