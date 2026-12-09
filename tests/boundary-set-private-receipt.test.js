// A boundary set's RECEIPT can say its audience is private, and that is the only
// audience this product knows.
//
// Owner rule: subdivision layers from county appraisal districts are OK for PRIVATE household
// reports only, never on a public or a share surface. What this file pins, before any drawing or delivery is
// involved:
//   - `parseProvenance` accepts `audience: "private"` and REFUSES every other value with
//     `boundary_set_mismatch` (an unknown audience is never read as "public"); an absent one is an ordinary
//     set and `loadBoundarySet` hands back exactly what the receipt says;
//   - the owner CLI's `--private` writes it, and `list`/`show` name it, while a set WITHOUT it prints exactly
//     what those two commands always printed;
//   - `deliveryCanMintPublicLink` (reports/private-layers.js) is the one judgement the block, go-live and the
//     publish share: a public `/r/` link is possible only on a mail mode this product builds at a tier below
//     `c`, and anything unreadable answers YES (fail closed);
//   - `boundarySetAudience`/`privateSetInRecipe` read the receipt and nothing else: a missing receipt is not
//     private (the set cannot be drawn), a receipt that is there and cannot be read IS private, and a recipe
//     with no readable project folder makes every set it names private.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-"));
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
mkdirSync(process.env.CROW_HOME, { recursive: true });

const FIXTURES = new URL("./fixtures/boundaries/", import.meta.url).pathname;

const { boundaryDirFor, loadBoundarySet, parseProvenance } = await import("../servers/shared/boundary-sets.js");
const { main: boundarySetCli } = await import("../scripts/cli/boundary-set.mjs");
const {
  LINK_CAPABLE_DELIVERY_MODES, PRIVATE_LAYER, PRIVATE_LAYER_PUBLIC_LINK, PRIVATE_LAYER_REFUSED,
  PRIVATE_TOMBSTONE_FILENAME, boundarySetAudience, deliveryCanMintPublicLink, isPrivateBoundarySet,
  layeredMapSetIds, privateSetInRecipe, privateTombstoneDocument, readPrivateTombstones, sealedSetAudience,
} = await import("../servers/gateway/reports/private-layers.js");

const ID = "choropleth-3";
const RECEIPT = JSON.parse(readFileSync(join(FIXTURES, "choropleth-3.provenance.json"), "utf8"));
const COLLECTION = readFileSync(join(FIXTURES, "choropleth-3.geojson"), "utf8");

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A fresh folder holding the fixture pair, with the receipt this test composed. */
function setDir(receipt = RECEIPT) {
  const dir = mkdtempSync(join(root, "set-"));
  writeFileSync(join(dir, `${ID}.provenance.json`), JSON.stringify(receipt), "utf8");
  writeFileSync(join(dir, `${ID}.geojson`), COLLECTION, "utf8");
  return dir;
}

/** The code word a refusal carries; the message is the code, so no filesystem or JSON text leaks. */
function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    assert.equal(err.message, err.code, "a refusal's message is its own code word");
    return err.code;
  }
  return null;
}

/* ------------------------------------------------------------------ the receipt field */

test("a receipt may say audience private, and loadBoundarySet hands it back", () => {
  const parsed = parseProvenance(JSON.stringify({ ...RECEIPT, audience: "private" }), ID);
  assert.equal(parsed.audience, "private");
  const set = loadBoundarySet(setDir({ ...RECEIPT, audience: "private" }), ID);
  assert.equal(set.audience, "private");
  assert.equal(set.featureCount, 3, "nothing else about the set changed");
});

test("an ordinary receipt carries no audience, and every other value is refused", () => {
  assert.equal(parseProvenance(JSON.stringify(RECEIPT), ID).audience, null);
  assert.equal(loadBoundarySet(setDir(), ID).audience, null, "a set without it is unchanged");
  for (const bad of ["public", "", "Private", "PRIVATE", "private ", "household", true, 1, null, [], {}]) {
    assert.equal(
      codeOf(() => parseProvenance(JSON.stringify({ ...RECEIPT, audience: bad }), ID)),
      "boundary_set_mismatch",
      `audience ${JSON.stringify(bad)} is refused, never read as public`,
    );
  }
  // And the set itself proves it through the loader a report uses.
  for (const bad of ["public", null]) {
    assert.equal(
      codeOf(() => loadBoundarySet(setDir({ ...RECEIPT, audience: bad }), ID)),
      "boundary_set_mismatch",
    );
  }
});

/* ------------------------------------------------------------------ the owner CLI */

/** Run the CLI with captured output. */
async function cli(...argv) {
  const stdout = { text: "", write(chunk) { this.text += chunk; return true; } };
  const stderr = { text: "", write(chunk) { this.text += chunk; return true; } };
  const code = await boundarySetCli({ argv, stdout, stderr });
  return { code, out: stdout.text, err: stderr.text };
}

test("--private writes the audience, and list and show name it", async () => {
  const source = join(FIXTURES, "choropleth-3.geojson");
  const added = await cli(
    "add", "24", source, "--id", "subdivisions-mcad", "--title", "MCAD subdivisions",
    "--source", "Example appraisal district, Subdivisions layer", "--licence", "terms not stated",
    "--join-key", "region_id", "--retrieved", "2026-12-07", "--private",
  );
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^added subdivisions-mcad: 3 features, 15 points, simplified at 0\.001, private in /);
  const receipt = JSON.parse(readFileSync(join(boundaryDirFor(24), "subdivisions-mcad.provenance.json"), "utf8"));
  assert.equal(receipt.audience, "private", "the receipt on disk is what a report later reads");

  const listed = await cli("list", "24");
  assert.match(listed.out, /^subdivisions-mcad {2}3 features {2}MCAD subdivisions {2}\(terms not stated, retrieved 2026-12-07\) {2}private$/m);

  const shown = await cli("show", "24", "subdivisions-mcad");
  assert.match(shown.out, /^audience: {3}private$/m);

  // A set added WITHOUT the flag is untouched: no audience in the receipt, no word on either line.
  const plain = await cli(
    "add", "24", source, "--id", "districts-plain", "--title", "Plain districts",
    "--source", "Example bureau", "--licence", "unverified", "--join-key", "region_id",
  );
  assert.equal(plain.code, 0, plain.err);
  assert.doesNotMatch(plain.out, /, private in /);
  assert.equal(
    Object.hasOwn(JSON.parse(readFileSync(join(boundaryDirFor(24), "districts-plain.provenance.json"), "utf8")), "audience"),
    false,
    "a set nobody marked private carries no audience key at all",
  );
  const listedPlain = await cli("list", "24");
  assert.ok(!/districts-plain .*private/.test(listedPlain.out));
  const shownPlain = await cli("show", "24", "districts-plain");
  assert.doesNotMatch(shownPlain.out, /audience:/);
});

/* ---------------------------------------------------- can this delivery mint a public link? */

test("the public-link judgement: a mail mode below tier c, and nothing else", () => {
  assert.deepEqual([...LINK_CAPABLE_DELIVERY_MODES], ["email_full", "email_link", "both"]);
  const row = (delivery_mode, comment_tier_default) => ({ delivery_mode, comment_tier_default });

  // Every mailing mode at the two public tiers can mint one.
  for (const mode of LINK_CAPABLE_DELIVERY_MODES) {
    for (const tier of ["a", "b"]) {
      assert.equal(deliveryCanMintPublicLink(row(mode, tier)), true, `${mode}/${tier}`);
    }
    // Tier `c` is the owner's own dashboard page: no public token.
    assert.equal(deliveryCanMintPublicLink(row(mode, "c")), false, `${mode}/c`);
  }
  // The modes that mail nobody never mint one.
  for (const mode of ["crow_only", "dashboard"]) {
    assert.equal(deliveryCanMintPublicLink(row(mode, "a")), false, mode);
  }
  // A VERIFIED live set is read in its own spelling.
  assert.equal(deliveryCanMintPublicLink({ deliveryMode: "email_link", commentTierDefault: "b" }), true);
  assert.equal(deliveryCanMintPublicLink({ deliveryMode: "email_full", commentTierDefault: "c" }), false);

  // FAIL CLOSED: an unknown mode, an unknown or empty tier, and nothing at all are all "a link is possible".
  for (const subject of [
    row("", "c"), row("weekly", "c"), row(undefined, "c"), null, undefined, {}, "email_link",
    row("email_full", ""), row("email_full", undefined), row("email_full", "d"), row("email_full", "C"),
  ]) {
    assert.equal(deliveryCanMintPublicLink(subject), true, JSON.stringify(subject));
  }
});

/* ----------------------------------------------------- the receipt read go-live and the publish share */

test("a set's audience is read from the receipt and from nothing else", () => {
  const privateDir = setDir({ ...RECEIPT, audience: "private" });
  assert.equal(boundarySetAudience(privateDir, ID), "private");
  assert.equal(isPrivateBoundarySet(privateDir, ID), true);
  assert.equal(boundarySetAudience(setDir(), ID), null, "an ordinary set");
  assert.equal(isPrivateBoundarySet(setDir(), ID), false);

  // A set that is not there cannot be drawn, so it is not private.
  const empty = mkdtempSync(join(root, "empty-"));
  assert.equal(boundarySetAudience(empty, ID), null);
  // ... but a receipt that IS there and cannot be read is private: nothing here can prove otherwise.
  const outside = join(root, "outside.json");
  writeFileSync(outside, JSON.stringify({ ...RECEIPT, audience: "private" }), "utf8");
  const linked = mkdtempSync(join(root, "linked-"));
  symlinkSync(outside, join(linked, `${ID}.provenance.json`));
  assert.equal(boundarySetAudience(linked, ID), "private", "a symlink out of the folder proves nothing");
  writeFileSync(join(setDir(), "unused"), "");
  const broken = mkdtempSync(join(root, "broken-"));
  writeFileSync(join(broken, `${ID}.provenance.json`), "not json", "utf8");
  assert.equal(boundarySetAudience(broken, ID), "private", "an unparsable receipt is private");
  // An id that is not a set id is never a path, and never "public".
  assert.equal(boundarySetAudience(privateDir, "../etc"), "private");
});

test("a recipe's layered_map set ids, and which of them is private", () => {
  const recipe = {
    blocks: [
      { id: "src", type: "http_json", settings: { boundarySet: "not-a-layer" } },
      {
        id: "m1",
        type: "layered_map",
        settings: {
          title: "Map",
          layers: [
            { boundarySet: "districts", style: "dashed", label: "Districts" },
            { boundarySet: "subdivisions-mcad", style: "outline", label: "Subdivisions" },
            { boundarySet: "districts", style: "hatch", label: "Again" },
            { boundarySet: "../escape", style: "hatch", label: "Bad" },
            { style: "hatch", label: "No set" },
          ],
        },
      },
      { id: "m2", type: "layered_map", settings: { title: "Grouped", groupBy: { field: "zip", frameSet: "zips" } } },
      { id: "c1", type: "choropleth", settings: { boundarySet: "not-in-this-scan" } },
    ],
  };
  assert.deepEqual(layeredMapSetIds(recipe), ["districts", "subdivisions-mcad", "zips"]);
  assert.deepEqual(layeredMapSetIds(null), []);
  assert.deepEqual(layeredMapSetIds({ blocks: "nope" }), []);

  const dir = mkdtempSync(join(root, "recipe-"));
  writeFileSync(join(dir, "districts.provenance.json"), JSON.stringify({ ...RECEIPT, id: "districts" }), "utf8");
  copyFileSync(join(FIXTURES, "choropleth-3.geojson"), join(dir, "districts.geojson"));
  writeFileSync(
    join(dir, "subdivisions-mcad.provenance.json"),
    JSON.stringify({ ...RECEIPT, id: "subdivisions-mcad", audience: "private" }),
    "utf8",
  );
  copyFileSync(join(FIXTURES, "choropleth-3.geojson"), join(dir, "subdivisions-mcad.geojson"));

  assert.equal(privateSetInRecipe(recipe, dir), "subdivisions-mcad");
  // Nothing private in a recipe that names only ordinary sets, and a set that is not there is not private.
  const ordinary = { blocks: [{ id: "m1", type: "layered_map", settings: { layers: [{ boundarySet: "districts" }] } }] };
  assert.equal(privateSetInRecipe(ordinary, dir), null);
  assert.equal(privateSetInRecipe({ blocks: [{ id: "m1", type: "layered_map", settings: { layers: [{ boundarySet: "absent" }] } }] }, dir), null);
  // No readable project folder: every set the recipe names is private (fail closed).
  assert.equal(privateSetInRecipe(recipe, null), "districts");
});

test("the codes this feature exports are the ones the product's other layers name", () => {
  assert.equal(PRIVATE_LAYER_PUBLIC_LINK, "private_layer_public_link");
  assert.equal(PRIVATE_LAYER_REFUSED, "private_layer_refused");
  assert.equal(PRIVATE_LAYER, "private_layer");
});

/* -------------------------------------------------------------- tombstoned ids (removed while private) */

test("a tombstoned id is private, and a tombstone file that cannot be read makes every id private", () => {
  const dir = setDir();
  assert.equal(boundarySetAudience(dir, ID), null, "an ordinary set, and no tombstone file at all");
  assert.deepEqual(readPrivateTombstones(dir), { ids: [], broken: false });

  writeFileSync(join(dir, PRIVATE_TOMBSTONE_FILENAME), privateTombstoneDocument([ID, ID, "not an id"]), "utf8");
  assert.deepEqual(readPrivateTombstones(dir), { ids: [ID], broken: false }, "sorted, deduplicated, ids only");
  assert.equal(boundarySetAudience(dir, ID), "private", "the receipt on disk says nothing private any more");
  assert.equal(isPrivateBoundarySet(dir, ID), true);
  assert.equal(boundarySetAudience(dir, "another"), null, "it is about THAT id only");

  // A file that is THERE and cannot be used is fail closed: nothing can say which ids were private, so all are.
  writeFileSync(join(dir, PRIVATE_TOMBSTONE_FILENAME), "not json", "utf8");
  assert.equal(readPrivateTombstones(dir).broken, true);
  assert.equal(boundarySetAudience(dir, ID), "private");
  assert.equal(boundarySetAudience(dir, "another"), "private");
  // ... and so is one whose shape is not the one this module writes.
  for (const bad of ["[]", "{}", JSON.stringify({ v: 2, ids: [] }), JSON.stringify({ v: 1, ids: ["../etc"] })]) {
    writeFileSync(join(dir, PRIVATE_TOMBSTONE_FILENAME), bad, "utf8");
    assert.equal(readPrivateTombstones(dir).broken, true, bad);
  }
  rmSync(join(dir, PRIVATE_TOMBSTONE_FILENAME), { force: true });
  assert.equal(boundarySetAudience(dir, ID), null, "with the file gone, nothing is remembered");
});

test("a SEALED set id is judged strictly: private, unreadable, tombstoned or unknown all refuse", () => {
  const dir = setDir();
  assert.equal(sealedSetAudience(dir, ID), null, "an ordinary set whose receipt is right here");
  // A set nothing can account for: the run sealed an id that has no receipt and no tombstone.
  assert.equal(sealedSetAudience(dir, "never-added"), "unknown");
  // Its receipt now says private.
  const privateDir = setDir({ ...RECEIPT, audience: "private" });
  assert.equal(sealedSetAudience(privateDir, ID), "private");
  // Its receipt cannot be read.
  const brokenDir = mkdtempSync(join(root, "sealed-broken-"));
  writeFileSync(join(brokenDir, `${ID}.provenance.json`), "not json", "utf8");
  assert.equal(sealedSetAudience(brokenDir, ID), "private");
  // The id was removed while it was private: the tombstone is the only record left.
  writeFileSync(join(dir, PRIVATE_TOMBSTONE_FILENAME), privateTombstoneDocument([ID]), "utf8");
  assert.equal(sealedSetAudience(dir, ID), "private");
  rmSync(join(dir, PRIVATE_TOMBSTONE_FILENAME), { force: true });
  // No project folder at all (a report with no project): every sealed id refuses.
  assert.equal(sealedSetAudience(null, ID), "private");
  assert.equal(sealedSetAudience("", ID), "private");
});