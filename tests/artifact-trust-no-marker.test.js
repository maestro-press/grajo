/**
 * Lane B hole 1 rev 3b: a home with NO era marker is POST-ERA (fail closed).
 *
 * The boot converter is the only thing that records existing clean rows, and it writes
 * `secrets/artifact-trust-era.json`. Before that marker exists, the store may still have rows the DB
 * columns call clean (`untrusted_input=0`, `trust_cleared_at` set, `title_tainted=0`) — a bot could
 * have written them, so they prove nothing. This file builds a home WITHOUT the marker, seeds exactly
 * such a row with NO host record, and checks one read path per family:
 *
 *   mcp            — the version and title read tainted (what `artifact_get` returns)
 *   publish        — no approved version is served, and publish refuses (`not_approved`)
 *   upload         — the next uploaded version inherits the unproven parent's taint
 *   make-previews  — the current version is not eligible for a preview
 *
 * No record module is imported here on purpose: an uninstalled record can prove nothing, and an
 * absent marker means the record decides (never the bot-writable columns).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbClient } from "../servers/db.js";
import { markdownBlocks } from "../servers/blog/renderer.js";
import { initArtifactsTables } from "../bundles/artifacts/server/init-tables.js";
import { createLocalBlobStore } from "../bundles/artifacts/server/blob-store.js";
import * as store from "../bundles/artifacts/server/store.js";
import * as previews from "../servers/gateway/make/previews.js";

const saved = { CROW_HOME: process.env.CROW_HOME, CROW_DATA_DIR: process.env.CROW_DATA_DIR };
const homes = [];
const deps = { markdownBlocks };
const OWNER = { kind: "session" };

after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/** A fresh CROW_HOME with its own crow.db and NO artifact-trust era marker. */
async function newHome(label) {
  const home = mkdtempSync(join(tmpdir(), `artifact-no-marker-${label}-`));
  homes.push(home);
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  mkdirSync(join(home, "data"), { recursive: true });
  const db = createDbClient(join(home, "crow.db"));
  await initArtifactsTables(db);
  return { home, db, blobs: createLocalBlobStore(join(home, "blobs")) };
}

/**
 * A row the DB columns call clean and the host record has never seen: the exact forgery the record
 * closes. `files_json` is a real manifest so the predicate has an identity to ask about.
 */
async function seedDbCleanVersion(db, id, title) {
  const filesJson = JSON.stringify([{ path: "index.html", key: "a".repeat(64), contentType: "text/html", size: 3 }]);
  const hash = "b".repeat(64);
  await db.execute({
    sql: "INSERT INTO artifacts (id,title,type,current_version,title_tainted,received) VALUES (?,?,'page',1,0,0)",
    args: [id, title],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id,n,state,files_json,source_json,size,content_hash,made_by,untrusted_input)
          VALUES (?,1,'current',?,'{}',3,?,'user',0)`,
    args: [id, filesJson, hash],
  });
  return { filesJson, hash };
}

async function close(h) {
  try { h.db.close(); } catch { /* closed */ }
}

test("mcp family: a DB-clean version with no host record reads TAINTED (version and title)", async () => {
  const id = "art_nomarker_mcp";
  const h = await newHome("mcp");
  try {
    await seedDbCleanVersion(h.db, id, "Clean-looking title");
    const v = await store.getVersion(h.db, id, 1);
    assert.equal(Number(v.untrusted_input), 0, "the column claims clean (the forgery)");
    assert.equal(store.isTainted(v), true, "with no record — and no marker — the version is tainted");
    assert.equal(store.isTitleTainted(await store.getArtifact(h.db, id)), true, "and so is the title");
    assert.equal(await store.newestApprovedVersion(h.db, id), null, "nothing is served as approved");
  } finally {
    await close(h);
  }
});

test("publish family: no approved version exists, so publish refuses and writes nothing", async () => {
  const id = "art_nomarker_pub";
  const h = await newHome("publish");
  try {
    await seedDbCleanVersion(h.db, id, "Publishable-looking");
    assert.equal(await store.newestApprovedVersion(h.db, id), null);
    await assert.rejects(
      store.publishArtifact(h.db, { artifactId: id, target: "app", version: "latest", actor: OWNER }),
      (e) => e.code === "not_approved",
    );
    const row = (await h.db.execute({ sql: "SELECT published_version, published_mode FROM artifacts WHERE id=?", args: [id] })).rows[0];
    assert.deepEqual({ ...row }, { published_version: null, published_mode: null }, "nothing was published");
  } finally {
    await close(h);
  }
});

test("upload family: a version committed on top of the unproven parent inherits its taint", async () => {
  const id = "art_nomarker_upl";
  const h = await newHome("upload");
  try {
    await seedDbCleanVersion(h.db, id, "Upload base");
    const made = await store.addVersion(h.db, h.blobs, {
      artifactId: id, source: { html: "<p>v2</p>" }, actor: OWNER, baseVersion: 1,
    }, deps);
    assert.equal(made.untrusted, true, "the parent is not proven clean, so the upload is tainted");
    const row = await store.getVersion(h.db, id, made.n);
    assert.equal(store.isTainted(row), true);
    assert.equal(await store.newestApprovedVersion(h.db, id), null, "and it is not served as approved");
  } finally {
    await close(h);
  }
});

test("make-previews family: the unproven current version is never preview-eligible", async () => {
  const id = "art_nomarker_prev";
  const h = await newHome("previews");
  try {
    await seedDbCleanVersion(h.db, id, "Preview-looking");
    const { art, version } = await previews.loadPreviewRows(h.db, id);
    assert.deepEqual(previews.previewEligible(art, version), { ok: false, reason: "untrusted" });
  } finally {
    await close(h);
  }
});