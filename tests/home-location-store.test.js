/**
 * The HOME LOCATION store — `<CROW_HOME>/secrets/home-location.json`, the owner's street, city,
 * region and postal code, read by the gateway only (For You's weather falls back to the home city
 * when the owner has saved none).
 *
 * WHY the file and not a setting: `crow.db` is bound read-write into every contained bot, so a
 * home address stored there is a value a bot could rewrite. The secrets directory is never bound
 * into a sandbox, and this reader judges the FILE the way the bot storage key does: the directory
 * must be a real (not symlinked) directory this user alone owns at mode 0700, and the file must be
 * a regular file this user alone can read, reached without a symlink, and small — every check on
 * the descriptor that was opened, never a check-then-use gap.
 *
 * What this suite pins:
 *   1. the read rules: a symlinked file, a group-readable file, a loose or symlinked secrets dir,
 *      an oversized file, non-JSON and a wrong-shaped object are each a FAULT CODE, and a fault
 *      carries no file content (the address never leaves in the error);
 *   2. absent (file or directory) is its own normal answer, `{missing:true}`;
 *   3. the write validation: a control character in any field, neither city nor postal, and an
 *      over-long street are refused before anything is written;
 *   4. round trips: a city-only and a postal-only location survive write -> read;
 *   5. after a write the file is 0600, the secrets dir was created 0700 if it was absent, and no
 *      temp file is left behind;
 *   6. clear removes the file, and is fine to run twice;
 *   7. the two join helpers (fullAddress, cityAndPostal) on a full, a no-street, a city-only and a
 *      postal-only location.
 *
 * Scratch only: every path here is inside this test's temp dir.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
  HOME_LOCATION_FILE, HOME_LOCATION_MAX_BYTES,
  readHomeLocation, writeHomeLocation, clearHomeLocation, fullAddress, cityAndPostal, homeLocationPath,
} from "../servers/shared/home-location.js";

const T = mkdtempSync(join(tmpdir(), "home-location-"));
after(() => { try { rmSync(T, { recursive: true, force: true }); } catch { /* best effort */ } });

/** The one fixture address this suite uses. */
const PLACE = Object.freeze({ street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" });

const mk = (p) => { mkdirSync(p, { recursive: true }); return p; };
/**
 * The instance's secrets dir, at the mode the reader demands. mkdirSync's mode is masked by the
 * umask, so it is set explicitly: every fixture must be a directory this user alone owns.
 */
function mkSecrets(home, mode = 0o700) {
  const dir = mk(join(home, "secrets"));
  chmodSync(dir, mode);
  return dir;
}
/** A crow home whose secrets dir holds `body`, mode 0600 unless `mode` says otherwise. */
function homeWith(body, { mode = 0o600, secretsMode = 0o700 } = {}) {
  const home = mk(join(T, "home-" + randomUUID()));
  mkSecrets(home, secretsMode);
  const path = homeLocationPath(home);
  writeFileSync(path, typeof body === "string" ? body : `${JSON.stringify(body, null, 2)}\n`);
  chmodSync(path, mode);
  return { home, path };
}
const record = (over = {}) => ({ v: 1, ...PLACE, updated_at: "2026-01-01T00:00:00.000Z", ...over });

// ─── 1. the read rules: a fault code, never the content ────────────────────

test("a valid file yields the four fields, trimmed, and nothing else", () => {
  const { home } = homeWith(record({ street: `  ${PLACE.street}  `, city: `  ${PLACE.city} ` }));
  assert.deepEqual(readHomeLocation({ crowHome: home }), {
    location: { street: PLACE.street, city: PLACE.city, region: PLACE.region, postal: PLACE.postal },
  });
});

test("a symlinked file is refused", () => {
  const { home, path } = homeWith(record());
  const target = join(home, "secrets", "elsewhere.json");
  writeFileSync(target, `${JSON.stringify(record())}\n`, { mode: 0o600 });
  chmodSync(target, 0o600);
  rmSync(path);
  symlinkSync(target, path);
  assert.deepEqual(readHomeLocation({ crowHome: home }), { fault: "symlink" });
});

test("a file readable by the group is refused", () => {
  const { home } = homeWith(record(), { mode: 0o640 });
  assert.deepEqual(readHomeLocation({ crowHome: home }), { fault: "file_mode" });
});

test("the secrets dir is judged first: 0750 is dir_mode, a symlink is symlink, a file is not_dir", () => {
  const loose = homeWith(record(), { secretsMode: 0o750 });
  assert.deepEqual(readHomeLocation({ crowHome: loose.home }), { fault: "dir_mode" });

  const linked = homeWith(record());
  const real = join(linked.home, "secrets-real");
  renameSync(join(linked.home, "secrets"), real);
  symlinkSync(real, join(linked.home, "secrets"));
  assert.deepEqual(readHomeLocation({ crowHome: linked.home }), { fault: "symlink" });

  const notADir = mk(join(T, "home-secrets-is-a-file-" + randomUUID()));
  writeFileSync(join(notADir, "secrets"), "not a directory\n");
  assert.deepEqual(readHomeLocation({ crowHome: notADir }), { fault: "not_dir" });
});

test("a file over the size cap is refused before it is parsed", () => {
  const { home } = homeWith("x".repeat(HOME_LOCATION_MAX_BYTES + 904));
  assert.deepEqual(readHomeLocation({ crowHome: home }), { fault: "too_big" });
});

test("non-JSON is bad_json, and an object of the wrong shape is bad_shape", () => {
  assert.deepEqual(readHomeLocation({ crowHome: homeWith("not json").home }), { fault: "bad_json" });
  assert.deepEqual(readHomeLocation({ crowHome: homeWith({}).home }), { fault: "bad_shape" });
  // A shape that has the fields but no city and no postal is not a usable location.
  assert.deepEqual(readHomeLocation({ crowHome: homeWith({ v: 1, street: PLACE.street }).home }), { fault: "bad_shape" });
});

test("a fault result never carries the address", () => {
  // The street is there, the CITY carries a control character: the fault names the shape only.
  const { home } = homeWith(record({ city: `${PLACE.city}\n` }));
  const r = readHomeLocation({ crowHome: home });
  assert.deepEqual(r, { fault: "bad_shape" });
  const text = JSON.stringify(r);
  for (const part of [PLACE.street, "Placeholder", "Exampletown"]) {
    assert.equal(text.includes(part), false, "the fault result carries no value: " + part);
  }
});

// ─── 2. absent is a normal state ───────────────────────────────────────────

test("no file — or no secrets directory at all — is missing, not a fault", () => {
  const noFile = mk(join(T, "home-without-the-file-" + randomUUID()));
  mkSecrets(noFile);
  assert.deepEqual(readHomeLocation({ crowHome: noFile }), { missing: true });
  const noDir = mk(join(T, "home-without-secrets-" + randomUUID()));
  assert.deepEqual(readHomeLocation({ crowHome: noDir }), { missing: true });
});

// ─── 3. the write validation ───────────────────────────────────────────────

test("a control character in any field is refused as control_chars, and nothing is written", () => {
  for (const [label, fields] of [
    ["a newline in the street", { ...PLACE, street: `${PLACE.street}\n` }],
    ["a bell in the city", { ...PLACE, city: `${PLACE.city}\u0007` }],
    ["a DEL in the region", { ...PLACE, region: "E\u007fX" }],
  ]) {
    const home = mk(join(T, "home-refused-" + randomUUID()));
    assert.throws(() => writeHomeLocation({ crowHome: home }, fields), (err) => {
      assert.equal(err.code, "HomeLocationInvalid", label);
      assert.equal(err.reason, "control_chars", label);
      return true;
    }, label);
    assert.equal(existsSync(homeLocationPath(home)), false, label + ": no file");
  }
});

test("neither city nor postal is need_city_or_postal", () => {
  const home = mk(join(T, "home-nothing-" + randomUUID()));
  for (const fields of [
    { street: PLACE.street, region: PLACE.region },
    { street: PLACE.street, city: "   ", region: PLACE.region, postal: "" },
  ]) {
    assert.throws(() => writeHomeLocation({ crowHome: home }, fields), (err) => {
      assert.equal(err.code, "HomeLocationInvalid");
      assert.equal(err.reason, "need_city_or_postal");
      return true;
    });
  }
});

test("a 201-character street is too_long, while 200 characters is fine", () => {
  const home = mk(join(T, "home-long-" + randomUUID()));
  assert.throws(() => writeHomeLocation({ crowHome: home }, { ...PLACE, street: "x".repeat(201) }), (err) => {
    assert.equal(err.code, "HomeLocationInvalid");
    assert.equal(err.reason, "too_long");
    return true;
  });
  writeHomeLocation({ crowHome: home }, { ...PLACE, street: "x".repeat(200) });
  assert.equal(readHomeLocation({ crowHome: home }).location.street.length, 200);
});

// ─── 4. round trips ────────────────────────────────────────────────────────

test("a city-only location round-trips", () => {
  const home = mk(join(T, "home-city-" + randomUUID()));
  writeHomeLocation({ crowHome: home }, { city: PLACE.city });
  assert.deepEqual(readHomeLocation({ crowHome: home }), {
    location: { street: "", city: PLACE.city, region: "", postal: "" },
  });
});

test("a postal-only location round-trips", () => {
  const home = mk(join(T, "home-postal-" + randomUUID()));
  writeHomeLocation({ crowHome: home }, { postal: PLACE.postal });
  assert.deepEqual(readHomeLocation({ crowHome: home }), {
    location: { street: "", city: "", region: "", postal: PLACE.postal },
  });
});

test("the file is written with a version and a timestamp, and a rewrite replaces it", () => {
  const home = mk(join(T, "home-rewrite-" + randomUUID()));
  writeHomeLocation({ crowHome: home }, PLACE);
  const raw = JSON.parse(readFileSync(homeLocationPath(home), "utf8"));
  assert.equal(raw.v, 1);
  assert.match(String(raw.updated_at), /^\d{4}-\d{2}-\d{2}T/);
  writeHomeLocation({ crowHome: home }, { city: PLACE.city });
  assert.deepEqual(readHomeLocation({ crowHome: home }).location, {
    street: "", city: PLACE.city, region: "", postal: "",
  });
});

// ─── 5. what a write leaves behind ─────────────────────────────────────────

test("after a write the file is 0600, the new secrets dir is 0700, and no temp file is left", () => {
  const home = mk(join(T, "home-fresh-" + randomUUID()));
  writeHomeLocation({ crowHome: home }, PLACE);
  const dir = join(home, "secrets");
  assert.equal(statSync(dir).mode & 0o777, 0o700, "the secrets dir is created owner-only");
  assert.equal(statSync(homeLocationPath(home)).mode & 0o777, 0o600, "the file is 0600");
  const leftovers = readdirSync(dir).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "no temp file survives the rename");
  assert.deepEqual(readdirSync(dir), [HOME_LOCATION_FILE], "only the file is in the directory");
});

test("a secrets dir that fails the checks is refused, never repaired", () => {
  const { home } = homeWith(record(), { secretsMode: 0o750 });
  assert.throws(() => writeHomeLocation({ crowHome: home }, PLACE), (err) => {
    assert.equal(err.fault, "dir_mode");
    return true;
  });
  assert.equal(statSync(join(home, "secrets")).mode & 0o777, 0o750, "the loose dir was left as it was");
});

// ─── 6. clear ──────────────────────────────────────────────────────────────

test("clear removes the file, and running it twice is fine", () => {
  const home = mk(join(T, "home-clear-" + randomUUID()));
  writeHomeLocation({ crowHome: home }, PLACE);
  assert.equal(clearHomeLocation({ crowHome: home }), true);
  assert.equal(existsSync(homeLocationPath(home)), false);
  assert.deepEqual(readHomeLocation({ crowHome: home }), { missing: true });
  assert.equal(clearHomeLocation({ crowHome: home }), false, "nothing to remove the second time");
});

// ─── 7. the join helpers ───────────────────────────────────────────────────

test("fullAddress joins the non-empty parts with their separators", () => {
  assert.equal(fullAddress(PLACE), "123 Placeholder St, Exampletown, EX 00000");
  assert.equal(fullAddress({ city: PLACE.city, region: PLACE.region, postal: PLACE.postal }), "Exampletown, EX 00000");
  assert.equal(fullAddress({ city: PLACE.city }), "Exampletown");
  assert.equal(fullAddress({ postal: PLACE.postal }), "00000");
});

test("cityAndPostal is the same join without the street", () => {
  assert.equal(cityAndPostal(PLACE), "Exampletown, EX 00000");
  assert.equal(cityAndPostal({ street: PLACE.street, city: PLACE.city }), "Exampletown");
  assert.equal(cityAndPostal({ street: PLACE.street, postal: PLACE.postal }), "00000");
  assert.equal(cityAndPostal({ street: PLACE.street, region: PLACE.region }), "EX");
  assert.equal(cityAndPostal({}), "");
});