#!/usr/bin/env node
/**
 * `boundary-set` — the owner's own boundary sets: add one, list them, show one, remove one.
 *
 * A boundary set is the pair of files a `choropleth` report block draws (`servers/shared/boundary-sets.js`):
 *
 *   <data-dir>/projects/<projectId>/boundaries/<id>.geojson
 *   <data-dir>/projects/<projectId>/boundaries/<id>.provenance.json
 *
 * Nothing here is in the repo and nothing is fetched: the GeoJSON is a file the owner already has, and the
 * receipt records where it came from as WORDS (publisher and layer), the licence as the owner knows it (the
 * literal `unverified` is a perfectly good licence until it is checked), and the date it was retrieved.
 *
 * `add` simplifies the file (Ramer-Douglas-Peucker at `--precision` degrees, 0.001 by default: about 111 m)
 * and writes both files 0644. A ring the tolerance would
 * leave with fewer than four positions is refused rather than written as a shape with no area. An existing
 * set is never overwritten without `--replace`, and nothing is written until the new pair has been checked
 * back through the same loader a report uses.
 *
 * `--private` writes `audience: "private"` into the receipt (`servers/shared/boundary-sets.js`): a set whose
 * terms allow it in the owner's own household reports only, never on a public or shared surface. `list`
 * names such a set `private` on its line and `show` prints an `audience:` line, so the owner can see which
 * sets carry it.
 *
 * A SET MARKED PRIVATE IS LOOKED FOR IN WHAT IS ALREADY PUBLISHED. A receipt can be replaced under a set that
 * was ordinary until now (`add … --private --replace`), and a dashboard that was published back to the blog
 * before that still draws it on a public page. So an `add` WITH `--private` also names every published blog
 * post whose dashboard recipe draws that set, and one line telling the owner to unpublish them. It is
 * read-only: the blog's `blog_posts` rows and the conversion ledger (`<CROW_HOME>/secrets/
 * case-study-conversion.json`, the file `scripts/data-dashboard/apply-case-studies.mjs` writes) are only read,
 * and nothing here changes a post. With no such post, nothing extra is printed.
 *
 * REMOVING ONE DOES NOT UNMAKE IT. `remove` deletes the two files, and the receipt is the only thing that said
 * the set was private — so a run that drew it years ago would read as ordinary on the next judgement. So a set
 * removed while its receipt says private gets a TOMBSTONE: its id is recorded in
 * `<boundaries>/.private-tombstones.json` (`servers/gateway/reports/private-layers.js` reads it, and a
 * tombstoned id counts as private in every judgement), and the one line this prints says so. The owner clears
 * it only by deliberately adding that id again WITHOUT `--private`: a REPLACE without `--private` is the owner
 * making the set public, so it writes no tombstone, and an `add` of a tombstoned id without the flag clears
 * the mark (and prints that it did).
 *
 * Usage (run in this instance's own environment, with the gateway's CROW_DATA_DIR):
 *   node scripts/cli/boundary-set.mjs list <projectId>
 *   node scripts/cli/boundary-set.mjs show <projectId> <id>
 *   node scripts/cli/boundary-set.mjs add <projectId> <file.geojson> --id <id> --title <title>
 *        --source <publisher and layer> --licence <licence> [--join-key <property>]
 *        [--retrieved YYYY-MM-DD] [--precision 0.001] [--private] [--replace]
 *   node scripts/cli/boundary-set.mjs remove <projectId> <id>
 */
import Database from "better-sqlite3";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BOUNDARY_SET_ID_RE, MAX_BOUNDARY_BYTES, MAX_PROVENANCE_BYTES, boundaryDirFor, boundaryFileNames,
  geometryPointCount, isBoundarySetId, loadBoundarySet, parseGeoJson, simplifyCollection,
} from "../../servers/shared/boundary-sets.js";
import { resolveDbPath } from "../../servers/db.js";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";
import { readLedgerFile } from "../../servers/shared/host-ledger.js";
import {
  PRIVATE_TOMBSTONE_FILENAME, isPrivateBoundarySet, privateTombstoneDocument, readPrivateTombstones,
  recipeSetIdsInOrder,
} from "../../servers/gateway/reports/private-layers.js";

const USAGE = `Usage:
  node scripts/cli/boundary-set.mjs list <projectId>
  node scripts/cli/boundary-set.mjs show <projectId> <id>
  node scripts/cli/boundary-set.mjs add <projectId> <file.geojson> --id <id> --title <title>
       --source <publisher and layer> --licence <licence> [--join-key <property>]
       [--retrieved YYYY-MM-DD] [--precision 0.001] [--private] [--replace]
       (adding a removed set again WITHOUT --private clears the earlier private mark on that id)
  node scripts/cli/boundary-set.mjs remove <projectId> <id>
       (a set removed while its receipt says private keeps that mark: its id stays refused in every
        report that ever drew it, until you add it again without --private)`;

/** The tolerance `add` simplifies at when `--precision` names none: about 111 m, a usual export value. */
const DEFAULT_PRECISION = 0.001;

/**
 * The conversion ledger `scripts/data-dashboard/apply-case-studies.mjs` records each converted dashboard in
 * (`<CROW_HOME>/secrets/case-study-conversion.json`). Read through the shared hardened ledger reader: a
 * missing file is a first run, and a corrupt one is left alone.
 */
const CONVERSION_LEDGER = join("secrets", "case-study-conversion.json");

/** Today, as the receipt's `retrieved` when the owner names no date. */
function today() {
  return new Date().toISOString().slice(0, 10);
}

/** A project id as the folder path uses it: digits only, so no id can walk out of the data dir. */
function projectIdOf(value) {
  const text = String(value == null ? "" : value);
  return /^\d+$/.test(text) ? Number(text) : null;
}

/** One command line split into its positional words and its `--name value` / bare `--name` flags. */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const bare = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      bare.add(name);
      continue;
    }
    flags[name] = next;
    index += 1;
  }
  return { positional, flags, bare };
}

/** Write one file in the folder: 0644, through a temporary name, so a half-written set is never loaded. */
function writeFileAtomic(dir, name, bytes) {
  const target = join(dir, name);
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  try { unlinkSync(tmp); } catch { /* nothing left over */ }
  const fd = openSync(tmp, "wx", 0o644);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
}

/**
 * The tombstone record one project keeps (`private-layers.js` reads it): the ids of sets that were REMOVED
 * while their receipt said private, written in the one shape that reader accepts, atomically and 0644.
 */
function writeTombstones(dir, ids) {
  writeFileAtomic(dir, PRIVATE_TOMBSTONE_FILENAME, Buffer.from(privateTombstoneDocument(ids), "utf8"));
}

/**
 * Remember that one id was private: `"written"`, `"present"` (it already is), or `"broken"` when the file
 * that is there cannot be read — which is never overwritten, because overwriting it would forget the ids it
 * holds (every set in the project is refused while the file is unreadable, which is the fail-closed answer).
 */
function rememberPrivate(dir, id) {
  const current = readPrivateTombstones(dir);
  if (current.broken) return "broken";
  if (current.ids.includes(id)) return "present";
  writeTombstones(dir, [...current.ids, id]);
  return "written";
}

/**
 * Forget one id's private mark (the owner added it again WITHOUT `--private`): `"cleared"`, `"absent"` (there
 * was no mark), or `"broken"` (nothing was written).
 */
function forgetPrivate(dir, id) {
  const current = readPrivateTombstones(dir);
  if (current.broken) return "broken";
  if (!current.ids.includes(id)) return "absent";
  writeTombstones(dir, current.ids.filter((entry) => entry !== id));
  return "cleared";
}

/** `add`: simplify the file, compose the receipt, check the pair, then write both. */
function add({ projectId, file, flags, bare, stdout, stderr }) {
  const id = flags.id;
  if (!isBoundarySetId(id)) {
    return `that is not a boundary set id: use lower case letters, digits and hyphens, starting with a letter (${BOUNDARY_SET_ID_RE})\n`;
  }
  for (const required of ["id", "title", "source", "licence", "join-key"]) {
    if (!flags[required]) return `--${required} is required${required === "join-key" ? ": the feature property that names a region" : ""}\n`;
  }
  const joinKey = flags["join-key"];
  const retrieved = flags.retrieved || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(retrieved)) return `--retrieved must be YYYY-MM-DD\n`;
  const precision = flags.precision === undefined ? DEFAULT_PRECISION : Number(flags.precision);
  if (!(Number.isFinite(precision) && precision > 0)) return `--precision must be a number above zero\n`;

  const dir = boundaryDirFor(projectId);
  const names = boundaryFileNames(id);
  if (!bare.has("replace") && (existsSync(join(dir, names.geojson)) || existsSync(join(dir, names.provenance)))) {
    return `boundary set ${id} already exists in ${dir}: pass --replace to overwrite it\n`;
  }

  let raw;
  try {
    raw = readFileSync(file);
  } catch {
    return `cannot read ${file}\n`;
  }
  if (raw.length > MAX_BOUNDARY_BYTES) {
    return `${file} is larger than the ${MAX_BOUNDARY_BYTES}-byte limit for a boundary set\n`;
  }
  let collection;
  try {
    collection = JSON.parse(raw.toString("utf8"));
  } catch {
    return `${file} is not JSON\n`;
  }
  let simplified;
  try {
    simplified = simplifyCollection(collection, precision);
  } catch (err) {
    const code = err && err.code ? err.code : "bad_shape";
    return code === "ring_emptied"
      ? `simplifying at ${precision} would leave a ring with fewer than four points: use a smaller --precision\n`
      : `${file} is not a FeatureCollection of polygons (${code})\n`;
  }

  const receipt = {
    id,
    title: flags.title,
    source: flags.source,
    licence: flags.licence,
    retrieved,
    joinKey,
    features: simplified.features.length,
    properties: [...new Set(simplified.features.flatMap((feature) => Object.keys(feature.properties || {})))],
    precision,
  };
  // `--private`: the set's terms allow the owner's own household reports only. The key is written only when
  // the owner asks for it, so a set WITHOUT it keeps the receipt it always had (`boundary-sets.js`).
  if (bare.has("private")) receipt.audience = "private";
  const receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  if (receiptBytes.length > MAX_PROVENANCE_BYTES) return `the receipt is larger than ${MAX_PROVENANCE_BYTES} bytes\n`;
  const geojsonBytes = Buffer.from(JSON.stringify(simplified), "utf8");
  if (geojsonBytes.length > MAX_BOUNDARY_BYTES) {
    return `the simplified set is still larger than ${MAX_BOUNDARY_BYTES} bytes\n`;
  }

  // Check the pair the way a report will read it BEFORE anything is written: the same loader.
  let points = 0;
  try {
    const features = parseGeoJson(geojsonBytes, receipt);
    for (const feature of features) points += geometryPointCount(feature.geometry);
  } catch (err) {
    const code = err && err.code ? err.code : "bad_shape";
    return code === "boundary_set_mismatch"
      ? `every feature needs a non-empty "${joinKey}" property, and no two may share one\n`
      : `${file} is not a usable boundary set (${code})\n`;
  }

  mkdirSync(dir, { recursive: true });
  writeFileAtomic(dir, names.provenance, receiptBytes);
  writeFileAtomic(dir, names.geojson, geojsonBytes);
  let checked;
  try {
    checked = loadBoundarySet(dir, id);
  } catch (err) {
    return `the set was written but does not load (${err && err.code ? err.code : "read_failed"})\n`;
  }
  stdout.write(`added ${id}: ${checked.featureCount} features, ${points} points, simplified at ${precision}`
    + `${checked.audience === "private" ? ", private" : ""} in ${dir}\n`);
  // A TOMBSTONE remembers a set that was REMOVED while it was private, so a run that drew it years ago stays
  // refused (`private-layers.js`). Adding that id again WITHOUT `--private` is the owner deliberately making it
  // ordinary: the mark is cleared, and this line says so. Adding it WITH `--private` keeps the mark (the set is
  // private again, which is what the marker says), and a plain `add --replace` over an ordinary set writes no
  // tombstone at all.
  if (checked.audience !== "private") {
    const cleared = forgetPrivate(dir, id);
    if (cleared === "cleared") {
      stdout.write(`cleared the earlier private mark on ${id}: it is an ordinary set again\n`);
    } else if (cleared === "broken") {
      stderr.write(`could not clear the earlier private mark on ${id}: ${PRIVATE_TOMBSTONE_FILENAME} cannot be`
        + " read, so every boundary set in this project counts as private until an owner repairs it\n");
    }
  }
  // A set the owner has just marked private may ALREADY be on a public page: name every published blog post
  // whose dashboard recipe draws it, and tell the owner to unpublish them. Read-only, and silent when there is
  // nothing to say (the ordinary case: a set added private the first time).
  if (checked.audience === "private") {
    const { posts, fault } = publishedPostsDrawing(projectId, id);
    for (const post of posts) stdout.write(describePost(post, id));
    if (posts.length) stdout.write(`${unpublishHint(posts.length)}\n`);
    if (fault) stderr.write(`could not check which published blog posts draw ${id} (${fault}):`
      + " review the blog before you rely on this set staying private.\n");
  }
  return 0;
}

/** The one line telling the owner to take the named posts off the blog (one post or several). */
function unpublishHint(count) {
  const one = count === 1;
  return `Unpublish ${one ? "it" : "them"}, or publish ${one ? "it" : "them"} again from a dashboard that`
    + " does not draw the set: a private set may not appear on a public page.";
}

/**
 * One row of crow.db, printable: a title or a slug is BOT-WRITABLE text, so anything outside printable ASCII
 * is escaped rather than shown (an escape sequence in a blog title must not reach the owner's terminal).
 */
function printable(value) {
  return String(value == null ? "" : value).replace(/[^\x20-\x7e]/gu, (c) => {
    const cp = c.codePointAt(0);
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
  });
}

/** One published post's line: `published blog post 12 "Title" (slug) draws <set id>`. */
function describePost(post, setId) {
  return `published blog post ${Number(post.id)} "${printable(post.title)}" (${printable(post.slug)})`
    + ` draws ${printable(setId)}\n`;
}

/**
 * The PUBLISHED blog posts whose dashboard recipes name one boundary set, read-only.
 *
 * A dashboard becomes a blog post through the case-study conversion ledger: each ledger entry names the
 * dashboard it created (`reportId`) for one study (`studyId`), and a study's post is
 * `data_case_studies.blog_post_id`. So a post is named here when its study's dashboard is in THIS project's
 * folder, its saved recipe names the set, and the post is `published` — the only status that puts a page on
 * the public web. Nothing is opened for writing: crow.db is opened `readonly`, and the ledger file is read
 * through the shared hardened reader.
 *
 * `fault` is set when something could not be read (a database or ledger that is there and unusable), so the
 * caller can say it could not check rather than implying there is nothing to find. A missing crow.db or a
 * missing ledger is not a fault: there is simply nothing published from a dashboard.
 *
 * @param {number} projectId the project the set's folder belongs to
 * @param {string} setId a boundary set id
 * @returns {{posts: {id: number, slug: string, title: string}[], fault: string|null}}
 */
function publishedPostsDrawing(projectId, setId) {
  let db = null;
  try {
    const dbPath = resolveDbPath();
    if (!existsSync(dbPath)) return { posts: [], fault: null };
    let read;
    try {
      read = readLedgerFile(join(resolveCrowHome(), CONVERSION_LEDGER), { label: "case-study conversion ledger" });
    } catch {
      return { posts: [], fault: "the conversion ledger" };
    }
    if (!read.exists) return { posts: [], fault: null };
    if (read.corrupt || read.unsafe) return { posts: [], fault: "the conversion ledger" };
    const studies = read.doc != null && typeof read.doc === "object" ? read.doc.studies : null;
    if (studies == null || typeof studies !== "object") return { posts: [], fault: "the conversion ledger" };

    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const entry = db.prepare("SELECT project_id, recipe_json FROM reports WHERE id = ?");
    const published = db.prepare(`SELECT b.id AS id, b.slug AS slug, b.title AS title
                                    FROM data_case_studies s JOIN blog_posts b ON b.id = s.blog_post_id
                                   WHERE s.id = ? AND b.status = 'published'`);
    const posts = [];
    const seen = new Set();
    for (const value of Object.values(studies)) {
      const reportId = value != null && typeof value === "object" ? value.reportId : null;
      const studyId = Number(value != null && typeof value === "object" ? value.studyId : NaN);
      if (typeof reportId !== "string" || !reportId || !Number.isSafeInteger(studyId)) continue;
      let report;
      try {
        report = entry.get(reportId);
      } catch {
        return { posts, fault: "this crow.db" };
      }
      if (!report || Number(report.project_id) !== projectId) continue;
      let recipe = null;
      try {
        recipe = JSON.parse(String(report.recipe_json || ""));
      } catch {
        recipe = null;
      }
      if (recipe == null || typeof recipe !== "object" || !recipeSetIdsInOrder(recipe).includes(setId)) continue;
      let post = null;
      try {
        post = published.get(studyId);
      } catch {
        // No blog tables on this instance: nothing was published from it.
        post = null;
      }
      if (!post || seen.has(Number(post.id))) continue;
      seen.add(Number(post.id));
      posts.push({ id: Number(post.id), slug: post.slug, title: post.title });
    }
    return { posts, fault: null };
  } catch {
    return { posts: [], fault: "this crow.db" };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

export async function main({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr } = {}) {
  const out = (text) => stdout.write(text);
  const fail = (text) => { stderr.write(text); return 1; };
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }

  const [verb, ...rest] = argv;
  const { positional, flags, bare } = parseArgs(rest);
  const projectId = projectIdOf(positional[0]);
  if (projectId === null) return fail(`needs a numeric project id\n${USAGE}\n`);
  const dir = boundaryDirFor(projectId);

  if (verb === "list") {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      out(`no boundary sets in ${dir}\n`);
      return 0;
    }
    const ids = names
      .filter((name) => name.endsWith(".provenance.json"))
      .map((name) => name.slice(0, -".provenance.json".length))
      .filter((id) => isBoundarySetId(id))
      .sort();
    if (!ids.length) out(`no boundary sets in ${dir}\n`);
    for (const id of ids) {
      try {
        const set = loadBoundarySet(dir, id);
        out(`${set.id}  ${set.featureCount} features  ${set.title}  (${set.licence}, retrieved ${set.retrieved})`
          + `${set.audience === "private" ? "  private" : ""}\n`);
      } catch (err) {
        out(`${id}  UNUSABLE (${err && err.code ? err.code : "read_failed"})\n`);
      }
    }
    return 0;
  }

  if (verb === "show") {
    const id = positional[1];
    if (!isBoundarySetId(id)) return fail(`that is not a boundary set id\n${USAGE}\n`);
    let set;
    try {
      set = loadBoundarySet(dir, id);
    } catch (err) {
      return fail(`cannot load ${id}: ${err && err.code ? err.code : "read_failed"}\n`);
    }
    out(`id:         ${set.id}\n`);
    out(`title:      ${set.title}\n`);
    out(`source:     ${set.source}\n`);
    out(`licence:    ${set.licence}\n`);
    out(`retrieved:  ${set.retrieved}\n`);
    // The audience line appears only for a private set: an ordinary set's `show` output is unchanged.
    if (set.audience === "private") out("audience:   private\n");
    out(`join key:   ${set.joinKey}\n`);
    out(`features:   ${set.featureCount}\n`);
    if (set.precision) out(`precision:  ${set.precision}\n`);
    if (set.properties && set.properties.length) out(`properties: ${set.properties.join(", ")}\n`);
    let points = 0;
    for (const feature of set.features) points += geometryPointCount(feature.geometry);
    out(`points:     ${points}\n`);
    out(`folder:     ${dir}\n`);
    return 0;
  }

  if (verb === "add") {
    const file = positional[1];
    if (!file) return fail(`add needs a GeoJSON file\n${USAGE}\n`);
    const answer = add({ projectId, file, flags, bare, stdout, stderr });
    if (typeof answer === "string") return fail(answer);
    return answer;
  }

  if (verb === "remove") {
    const id = positional[1];
    if (!isBoundarySetId(id)) return fail(`that is not a boundary set id\n${USAGE}\n`);
    // Was it private? The receipt is the ONLY record of that, and removing the set takes it away, so the
    // answer is taken before anything is deleted.
    const wasPrivate = isPrivateBoundarySet(dir, id);
    const names = boundaryFileNames(id);
    let removed = 0;
    for (const name of [names.provenance, names.geojson]) {
      try {
        unlinkSync(join(dir, name));
        removed += 1;
      } catch {
        // Already gone: removing a set twice is not an error.
      }
    }
    out(removed ? `removed ${id}\n` : `no boundary set ${id} in ${dir}\n`);
    // REMOVING A PRIVATE SET DOES NOT UNMAKE IT: its id is recorded, so every report that ever drew it stays
    // refused until the owner deliberately adds it again without `--private`.
    if (removed && wasPrivate) {
      const kept = rememberPrivate(dir, id);
      if (kept === "broken") {
        stderr.write(`could not record that ${id} was private: ${PRIVATE_TOMBSTONE_FILENAME} cannot be read,`
          + " so every boundary set in this project counts as private until an owner repairs it\n");
      } else {
        out(`recorded that ${id} was private: reports that already drew it stay refused`
          + " until you add it again without --private\n");
      }
    }
    return 0;
  }

  return fail(`${verb ? `unknown command "${verb}"` : "needs a command"}\n${USAGE}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main();
}