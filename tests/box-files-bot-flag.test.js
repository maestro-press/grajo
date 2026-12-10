/**
 * Box phase 3, part 1: the rollout flag and the `box_files` definition key.
 *
 * `CROW_BOT_BOX_FILES` (off by default) AND the bot's own MAC'd grant, exactly like the core doors
 * and the add-on broker. The key is `box_files: { grant: true, folders: ["<id>", …] }` at the top
 * level of the definition:
 *
 *   - at most 20 folder ids, numeric, never "0" (Box's root is never a bot's folder);
 *   - un-granting clears the folders; re-granting starts again with none;
 *   - the Bot Builder saves it, and only from a password owner session;
 *   - the wizard never creates it, every partial writer keeps it, a full-form replace writes only
 *     what it is given, a History restore leaves it live and a skill-review spawn never carries it;
 *   - a paired peer cannot patch it, and the reapprove CLI flags it as an authority field.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dirname, "..");

async function flagModule() {
  return import("../servers/shared/box-files-bot-flag.js");
}

test("the flag module is a leaf: no imports at all, so every reader sees one rule", () => {
  const src = readFileSync(join(REPO, "servers/shared/box-files-bot-flag.js"), "utf8");
  assert.equal(/^\s*import\s/m.test(src), false, "box-files-bot-flag.js imports nothing");
  assert.equal(/require\(/.test(src), false, "box-files-bot-flag.js requires nothing");
});

test("the env flag is off unless explicitly on", async () => {
  const M = await flagModule();
  assert.equal(M.BOX_FILES_BOT_ENV, "CROW_BOT_BOX_FILES");
  assert.equal(M.boxFilesBotFlagOn({}), false);
  assert.equal(M.boxFilesBotFlagOn({ CROW_BOT_BOX_FILES: "" }), false);
  assert.equal(M.boxFilesBotFlagOn({ CROW_BOT_BOX_FILES: "0" }), false);
  assert.equal(M.boxFilesBotFlagOn({ CROW_BOT_BOX_FILES: "off" }), false);
  for (const on of ["1", "true", "on", "yes", " TRUE "]) {
    assert.equal(M.boxFilesBotFlagOn({ CROW_BOT_BOX_FILES: on }), true, on);
  }
});

test("the grant is strictly true, and the folders are Box ids", async () => {
  const M = await flagModule();
  assert.equal(M.BOX_FILES_DEF_KEY, "box_files");
  assert.equal(M.BOX_FILES_MAX_FOLDERS, 20);
  assert.equal(M.boxFilesGranted({ box_files: { grant: true } }), true);
  for (const v of [undefined, {}, { box_files: 1 }, { box_files: { grant: "true" } }, { box_files: { grant: 1 } }, { box_files: [] }]) {
    assert.equal(M.boxFilesGranted(v), false, JSON.stringify(v));
  }
  assert.deepEqual(M.boxFilesFolders({ box_files: { grant: true, folders: ["4242", "99"] } }), ["4242", "99"]);
  // numeric, never "0", never junk, deduplicated, in the owner's order
  assert.deepEqual(
    M.boxFilesFolders({ box_files: { grant: true, folders: ["4242", "0", "abc", 77, "4242", "007", "-1", "9"] } }),
    ["4242", "77", "9"],
  );
  // a grant that is off has no folders at all
  assert.deepEqual(M.boxFilesFolders({ box_files: { grant: false, folders: ["4242"] } }), []);
  assert.equal(M.boxFilesFolders(undefined).length, 0);
  // the cap is enforced on read too
  const many = Array.from({ length: 30 }, (_, i) => String(1000 + i));
  assert.equal(M.boxFilesFolders({ box_files: { grant: true, folders: many } }).length, 20);
});

test("both halves are required before a bot's Box is on", async () => {
  const M = await flagModule();
  const granted = { box_files: { grant: true, folders: ["4242"] } };
  assert.equal(M.boxFilesRequested(granted, { CROW_BOT_BOX_FILES: "1" }), true);
  assert.equal(M.boxFilesRequested(granted, {}), false);
  assert.equal(M.boxFilesRequested({}, { CROW_BOT_BOX_FILES: "1" }), false);
});

test("normalizeBoxFilesGrant: un-granting clears the folders, re-granting starts with none", async () => {
  const M = await flagModule();
  assert.deepEqual(M.normalizeBoxFilesGrant({ grant: false, folders: ["4242", "99"] }), { grant: false, folders: [] });
  assert.deepEqual(M.normalizeBoxFilesGrant({ grant: false }), { grant: false, folders: [] });
  assert.deepEqual(M.normalizeBoxFilesGrant({ grant: true, folders: ["4242", "0", "x"] }), { grant: true, folders: ["4242"] });
  assert.deepEqual(M.normalizeBoxFilesGrant({ grant: true }), { grant: true, folders: [] });
  assert.deepEqual(M.normalizeBoxFilesGrant(undefined), { grant: false, folders: [] });
});

/* --------------------------------------------------------------- the writers */

test("the wizard never creates the key", () => {
  for (const rel of ["servers/gateway/dashboard/panels/bot-builder/wizard.js", "servers/gateway/dashboard/panels/bot-builder/templates.js"]) {
    const src = readFileSync(join(REPO, rel), "utf8");
    assert.equal(src.includes("box_files"), false, `${rel} never writes box_files`);
  }
});

test("a partial save keeps a stored grant's folders untouched", async () => {
  const { saveBasics, saveAbilities } = await import("../servers/gateway/dashboard/panels/bot-builder/save-handlers.js");
  const { changeTracker } = await import("../servers/gateway/dashboard/panels/bot-builder/ui.js");
  const stored = { box_files: { grant: true, folders: ["4242"] }, system_prompt: "x", tools: {} };
  const def = JSON.parse(JSON.stringify(stored));
  await saveBasics(def, { display_name: "Keeper" }, { lang: "en", changed: changeTracker({}) });
  assert.deepEqual(def.box_files, { grant: true, folders: ["4242"] }, "Basics keeps it");
  const def2 = JSON.parse(JSON.stringify(stored));
  await saveAbilities(def2, {}, { lang: "en", changed: changeTracker({}), crowHome: join(REPO, ".tmp-no-home") });
  assert.deepEqual(def2.box_files, { grant: true, folders: ["4242"] }, "Abilities with no Box fields keeps it");
});

test("the Abilities save writes the grant only from a password owner session", async () => {
  const { applyBoxFilesGrant } = await import("../servers/gateway/dashboard/panels/bot-builder/save-handlers.js");
  const stored = { box_files: { grant: true, folders: ["4242"] } };

  // A non-owner session posts the whole form: the stored value is restored, nothing widens.
  const notOwner = { ...stored, box_files: undefined };
  delete notOwner.box_files;
  applyBoxFilesGrant(notOwner, { box_files_rendered: "1", box_files_grant: "on", box_folder_99: "on" }, { ownerLocal: false, stored: stored.box_files });
  assert.deepEqual(notOwner.box_files, { grant: true, folders: ["4242"] });

  // The owner unticking the box clears the grant AND the folders.
  const off = { box_files: { grant: true, folders: ["4242"] } };
  applyBoxFilesGrant(off, { box_files_rendered: "1" }, { ownerLocal: true, stored: stored.box_files });
  assert.deepEqual(off.box_files, { grant: false, folders: [] });

  // The owner ticking it keeps the ticked folders (rendered ones they leave unticked go).
  const on = { box_files: { grant: true, folders: ["4242", "77"] } };
  applyBoxFilesGrant(on, {
    box_files_rendered: "1", box_files_grant: "on", box_folders_rendered: "99,4242,77", box_folder_99: "on",
  }, { ownerLocal: true, stored: stored.box_files });
  assert.deepEqual(on.box_files, { grant: true, folders: ["99"] });

  // A save that did not render the control touches nothing at all.
  const untouched = {};
  applyBoxFilesGrant(untouched, {}, { ownerLocal: true, stored: stored.box_files });
  assert.equal("box_files" in untouched, false);

  // The folders cap is enforced by the writer, not only by the page.
  const many = { box_files: { grant: true, folders: [] } };
  const rendered = Array.from({ length: 30 }, (_, i) => String(1000 + i));
  applyBoxFilesGrant(many, {
    box_files_rendered: "1", box_files_grant: "on",
    box_folders_rendered: rendered.join(","),
    ...Object.fromEntries(rendered.map((id) => [`box_folder_${id}`, "on"])),
  }, { ownerLocal: true, stored: stored.box_files });
  assert.equal(many.box_files.folders.length, 20);
});

test("the tab save only lets a password owner session write it", () => {
  const src = readFileSync(join(REPO, "servers/gateway/dashboard/panels/bot-builder/api-handlers.js"), "utf8");
  assert.match(src, /isLocalPasswordSessionOn/);
  assert.match(src, /applyBoxFilesGrant/);
  assert.match(src, /ownerLocal/, "the save computes the owner-session verdict");
});

test("a History restore leaves it live, a peer cannot patch it, a review spawn never carries it", async () => {
  const { BOT_DEFINITION_KEYS } = await import("../servers/shared/history/covered.js");
  assert.equal(BOT_DEFINITION_KEYS.includes("box_files"), false, "not a history-captured key");

  const { PATCHABLE_FIELDS, applyPeerPatch } = await import("../servers/gateway/bot-federation.js");
  assert.equal(PATCHABLE_FIELDS.includes("box_files"), false, "a paired peer can never set the grant");
  assert.throws(() => applyPeerPatch({ system_prompt: "x" }, { box_files: { grant: true, folders: [] } }), /not patchable/);
  assert.throws(() => applyPeerPatch({ box_files: { grant: true, folders: ["1"] } }, { "box_files.grant": false }), /not patchable/);

  const { SECURITY_FIELDS } = await import("../scripts/cli/bot-def-reapprove.mjs");
  assert.ok(SECURITY_FIELDS.includes("box_files"), "the reapprove CLI flags it as an authority field");

  const { buildReviewDef } = await import("../scripts/pi-bots/skill_review.mjs");
  const review = buildReviewDef({ box_files: { grant: true, folders: ["4242"] }, spawn_env: { A: "1" } }, "/r");
  assert.equal("box_files" in review, false, "a skill-review spawn never carries the grant");
});