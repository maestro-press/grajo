#!/usr/bin/env node
/**
 * `report-private-release` — the host-side way to allow or withdraw a report's private map layers.
 *
 * A boundary set can be marked private in its receipt (`servers/shared/boundary-sets.js` `audience`), and a
 * report that draws one may leave Crow only on the owner's own choice, for one destination and one recipe
 * revision (`servers/gateway/reports/private-release.js`). The owner's page
 * `/dashboard/reports/<id>/private-layers` is the same choice in the dashboard; this CLI is the way in from a
 * shell, and the way to withdraw a release when the page is not at hand.
 *
 * Usage (in this instance's own environment, so CROW_HOME is the gateway's):
 *   node scripts/cli/report-private-release.mjs list <report-id>
 *   node scripts/cli/report-private-release.mjs allow <report-id> <destination> <recipe-rev> [--confirm <digest>]
 *   node scripts/cli/report-private-release.mjs withdraw <report-id> <destination> <recipe-rev>
 *
 * TWO STEPS FOR `allow`, because the layers leave Crow and cannot be taken back. The first run derives the
 * tuple, prints the layer titles and the destination in words, and prints the digest of EXACTLY what it would
 * allow — and writes NOTHING. The second run, with `--confirm <digest>`, re-derives the same tuple and refuses
 * a digest that no longer matches (the "changed while you looked" sentence) BEFORE any write. That is the same
 * two-step shape `scripts/cli/bot-schedules.mjs --approve` uses.
 *
 * Destinations: `email_full`, `share_link`, `publish`, `blog`, `bot:<id>`, `grant:<id>`. A project in the
 * owner's private-only list is refused: nothing is written and nothing is ever covered for it.
 *
 * RUN AS THE OWNER: the database's own owner, refused otherwise (a sudo run leaves root-owned -wal/-shm files
 * behind). Like every other report CLI, it opens crow.db read-write only for the release row and never writes
 * a report row.
 */
import { statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createDbClient } from "../../servers/db.js";
import { fill, t } from "../../servers/gateway/dashboard/shared/i18n.js";
import { safeText } from "../../servers/shared/sync-outbox-review.js";
import { getReport } from "../../servers/gateway/reports/store.js";
import { destinationName } from "../../servers/gateway/reports/private-layer-notices.js";
import {
  CONTENT_CHANGED_TEXT, RELEASE_LEDGER_FULL_TEXT, RELEASE_LEDGER_UNUSABLE_TEXT,
} from "../../servers/gateway/reports/private-layer-api-copy.js";
import {
  RELEASE_DESTINATIONS, isReleaseDestination, listReleases, privateRevisionLayers, releaseChoiceDigest,
  releaseScope, withdrawRelease, writeRelease,
} from "../../servers/gateway/reports/private-release.js";
import { reportIsPrivate } from "../../servers/gateway/reports/private-only.js";

const USAGE = `Usage:
  node scripts/cli/report-private-release.mjs list <report-id>
  node scripts/cli/report-private-release.mjs allow <report-id> <destination> <recipe-rev> [--confirm <digest>]
  node scripts/cli/report-private-release.mjs withdraw <report-id> <destination> <recipe-rev>

destinations: ${RELEASE_DESTINATIONS.join(", ")}, bot:<id>, grant:<id>`;

const REPORT_ID_RE = /^rpt-[0-9a-f]{16}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

/** One owner line: the approved EN sentence, with its values filled in. */
function line(key, params) {
  return fill(t(key, "en"), params);
}

/** The layer titles a release names, as printable text (a receipt's title is file text, never a prompt). */
function layerTitles(layers) {
  return (Array.isArray(layers) ? layers : [])
    .map((layer) => safeText(layer && layer.title ? layer.title : (layer && layer.id ? layer.id : "")))
    .filter(Boolean)
    .join(", ");
}

/** A destination as the approved short name (plan list A), never as a bare code. */
function destinationWords(destination) {
  return destinationName(destination, "en");
}

function databasePathOf(env) {
  return env.CROW_DB_PATH || null;
}

/**
 * Run the CLI. `uid` is a test seam (defaults to `process.getuid()`, or null on a platform without it, where
 * the owner check is skipped). Returns the exit code: 0 ok, 1 refused or bad input, 2 nothing to show.
 */
export async function main({
  argv = process.argv.slice(2), env = process.env, uid = typeof process.getuid === "function" ? process.getuid() : null,
  stdout = process.stdout, stderr = process.stderr, createDb = createDbClient,
} = {}) {
  const out = (text) => stdout.write(text);
  const fail = (text) => { stderr.write(`${text}\n`); return 1; };
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }
  const [verb, reportArg, destinationArg, revArg, ...rest] = argv;
  if (!verb || !reportArg) return fail(USAGE);
  if (!REPORT_ID_RE.test(reportArg)) return fail(`not a report id: ${safeText(reportArg)}\n${USAGE}`);
  // `--confirm <digest>`: the digest is a VALUE, never a flag that stands alone.
  let digestArg = null;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] !== "--confirm") return fail(`unknown option: ${safeText(rest[i])}\n${USAGE}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) return fail(USAGE);
    if (digestArg != null) return fail(USAGE);
    digestArg = value;
    i += 1;
  }
  if (digestArg != null && !DIGEST_RE.test(digestArg)) return fail(USAGE);

  // The owner's own run: a database this user does not own is not one this CLI writes.
  const dbPath = databasePathOf(env);
  if (dbPath) {
    let owner;
    try { owner = statSync(dbPath).uid; } catch { return fail(`cannot read the database at ${dbPath}`); }
    if (uid === null) stderr.write("note: the database owner check was skipped on this platform (no process.getuid)\n");
    else if (uid !== owner) {
      return fail(`refusing: run this as the owner of ${dbPath} (uid ${owner}), not uid ${uid} (a sudo run would leave root-owned -wal/-shm files)`);
    }
  }

  const db = createDb();
  try {
    const report = await getReport(db, reportArg);
    if (!report) return fail(`no report ${reportArg}`);

    if (verb === "list" && destinationArg === undefined) {
      const listed = await listReleases(db, { report });
      if (listed.fault) return fail(RELEASE_LEDGER_UNUSABLE_TEXT);
      if (!listed.entries.length) { out(`${t("projectReports.privateLayers.listEmpty", "en")}\n`); return 0; }
      for (const entry of listed.entries) {
        const titles = layerTitles(entry.layers);
        out(`${destinationWords(entry.destination)}  `
          + `${t(entry.state === "live" && entry.verified
            ? "projectReports.privateLayers.inForce" : "projectReports.privateLayers.notInForce", "en")}  `
          + `${fill(t("projectReports.steps.rev", "en"), { n: entry.recipeRev })}`
          + `${titles ? `  ${titles}` : ""}`
          + `${entry.at ? `  ${new Date(entry.at).toISOString()}` : ""}\n`);
      }
      return 0;
    }

    if (verb === "allow" || verb === "withdraw") {
      const destination = String(destinationArg || "");
      const rev = releaseScope(revArg);
      if (!isReleaseDestination(destination) || !rev) return fail(USAGE);
      if (verb === "withdraw") {
        await withdrawRelease(db, { reportId: report.id, destination, recipeRev: rev, actor: { kind: "owner" } });
        out(`${line("projectReports.privateLayers.cliWithdrew", {
          destination: destinationWords(destination), report: reportArg,
        })}\n`);
        return 0;
      }
      // ALLOW. The tuple is derived here exactly as the page and go-live derive it, so the revision that is
      // released is the one the report draws, with the receipts as they stand now.
      if (await reportIsPrivate(db, report)) return fail(t("projectReports.privateLayers.privateOnly", "en"));
      // A ledger nobody can read is refused BEFORE anything is derived or printed: nothing is ever allowed
      // over it, and the owner is told to restore it rather than shown a yes that cannot be written.
      if ((await listReleases(db, { report })).fault) return fail(RELEASE_LEDGER_UNUSABLE_TEXT);
      const drawn = await privateRevisionLayers(db, { report });
      if (!drawn) {
        return fail(`Nothing was allowed: this report draws no private map layer at revision ${rev}.`);
      }
      if (String(drawn.recipeRev) !== rev) {
        return fail(`Nothing was allowed: this report draws private map layers at revision ${drawn.recipeRev}, not ${rev}.`);
      }
      if (drawn.unreleasable) {
        return fail("Nothing was allowed: a private layer this report draws has no readable record, so there is nothing to pin.");
      }
      const titles = layerTitles(drawn.layers);
      const tuple = {
        layers: drawn.layers,
        destinations: [destination],
        recipeRev: drawn.recipeRev,
        setIds: drawn.setIds,
        setDigests: drawn.setDigests,
      };
      const digest = releaseChoiceDigest(tuple);
      if (digestArg == null) {
        // THE FIRST RUN WRITES NOTHING. It prints what would leave Crow and the digest of exactly that.
        return fail(`This would let these private map layers leave Crow for ${destinationWords(destination)}`
          + ` at revision ${rev}: ${titles}. To allow it, run the same command again with --confirm ${digest}.`);
      }
      if (digestArg !== digest) {
        return fail(CONTENT_CHANGED_TEXT);
      }
      await writeRelease(db, {
        report,
        destination,
        recipeRev: drawn.recipeRev,
        setIds: drawn.setIds,
        setDigests: drawn.setDigests,
        actor: { kind: "owner" },
      });
      out(`${line("projectReports.privateLayers.cliAllowed", {
        destination: destinationWords(destination), report: reportArg, rev: drawn.recipeRev, layers: titles,
      })}\n`);
      return 0;
    }

    return fail(USAGE);
  } catch (err) {
    const code = err != null && typeof err.code === "string" ? err.code : "";
    if (code === "private_only_project") return fail(t("projectReports.privateLayers.privateOnly", "en"));
    if (code === "release_ledger_unusable") return fail(RELEASE_LEDGER_UNUSABLE_TEXT);
    if (code === "release_ledger_full") return fail(RELEASE_LEDGER_FULL_TEXT);
    return fail(`could not do that (${code || (err && err.message) || "error"})`);
  } finally {
    try { db.close?.(); } catch { /* already closed */ }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().then((code) => process.exit(code), (err) => {
    process.stderr.write(`${err && err.message ? err.message : err}\n`);
    process.exit(1);
  });
}