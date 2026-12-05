#!/usr/bin/env node
/**
 * `reports-public-origin` — the origin a report's public `/r/<token>` link is built on (tier `a`/`b`
 * recipients). It lives in <CROW_HOME>/secrets/reports-public-origin.json, NOT in crow.db: a contained bot
 * can write crow.db, and a bot that chose this origin would choose where every public link in the
 * owner's report mail points. A `reports.public_origin` row in `dashboard_settings` is ignored.
 *
 * Usage (in this instance's own environment, so CROW_HOME is the gateway's):
 *   node scripts/cli/reports-public-origin.mjs show
 *   node scripts/cli/reports-public-origin.mjs set https://reports.example.com
 *   node scripts/cli/reports-public-origin.mjs clear
 */
import { pathToFileURL } from "node:url";
import {
  REPORTS_PUBLIC_ORIGIN_FILE, exactHttpsOrigin, readReportsPublicOrigin,
} from "../../servers/shared/reports-link-files.js";
import { makeLinkFileCli } from "./reports-link-files-cli.mjs";

export const main = makeLinkFileCli({
  name: "reports-public-origin",
  fileName: REPORTS_PUBLIC_ORIGIN_FILE,
  key: "origin",
  check: exactHttpsOrigin,
  read: readReportsPublicOrigin,
  describe: "an exact https origin, e.g. https://reports.example.com (no path, no trailing slash)",
});

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().then((code) => process.exit(code), (err) => { process.stderr.write(`${err && err.message ? err.message : err}\n`); process.exit(1); });
}
