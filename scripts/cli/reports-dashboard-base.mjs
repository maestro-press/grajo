#!/usr/bin/env node
/**
 * `reports-dashboard-base` — the address a tier `c` recipient's dashboard link in a report email is built
 * on. It lives in <CROW_HOME>/secrets/reports-dashboard-base.json, NOT in crow.db: report mail used to
 * fall back to this instance's own `crow_instances.gateway_url`, a row a contained bot can write, so a
 * bot could point the owner's report links at a host of its choosing.
 *
 * AFTER DEPLOYING THIS CHANGE, the owner runs ONE of these on each instance that mails reports to tier
 * `c` recipients, in that instance's own environment (so CROW_HOME is the gateway's):
 *
 *   node scripts/cli/reports-dashboard-base.mjs set <origin>
 *     e.g. node scripts/cli/reports-dashboard-base.mjs set https://crow.example.ts.net:8444
 *
 * or set `CROW_DASHBOARD_URL` in the gateway's service environment (it wins over this file).
 *
 * IF NEITHER IS SET: report mail still goes to every tier `c` recipient, but with NO link, only the fixed
 * line "Open the report in your Crow dashboard.", and the owner gets one notice per gateway start
 * naming this command. Nothing guesses an address: `crow_instances.gateway_url` and `CROW_GATEWAY_URL`
 * are not used (the latter is the public Funnel origin on a Tailscale install, which answers 404 for
 * `/dashboard`). Tier `a`/`b` links are unaffected (they use `reports-public-origin.mjs`).
 *
 * Usage:
 *   node scripts/cli/reports-dashboard-base.mjs show
 *   node scripts/cli/reports-dashboard-base.mjs set <origin>
 *   node scripts/cli/reports-dashboard-base.mjs clear
 */
import { pathToFileURL } from "node:url";
import {
  REPORTS_DASHBOARD_BASE_FILE, exactDashboardBase, readReportsDashboardBase,
} from "../../servers/shared/reports-link-files.js";
import { makeLinkFileCli } from "./reports-link-files-cli.mjs";

export const main = makeLinkFileCli({
  name: "reports-dashboard-base",
  fileName: REPORTS_DASHBOARD_BASE_FILE,
  key: "base",
  check: exactDashboardBase,
  read: readReportsDashboardBase,
  describe: "an http(s) URL with no trailing slash, query or fragment, e.g. https://crow.example.ts.net:8444",
});

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().then((code) => process.exit(code), (err) => { process.stderr.write(`${err && err.message ? err.message : err}\n`); process.exit(1); });
}
