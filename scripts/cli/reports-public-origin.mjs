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
 *   node scripts/cli/reports-public-origin.mjs set https://new.example.com --yes   (replaces an address already set)
 *   node scripts/cli/reports-public-origin.mjs check
 *   node scripts/cli/reports-public-origin.mjs clear
 *
 * `set` on an address that is already there prints the old one and refuses without `--yes` (one line,
 * exit 1, nothing written): replacing it repoints every link the next report mail carries, so the old
 * value has to be on screen before it goes.
 *
 * `check` is the SAME function the owner's settings block ("Settings → Remote tool exposure → Public
 * report links", `servers/gateway/dashboard/settings/sections/remote-exposure.js`) runs
 * (`servers/gateway/reports/public-link-check.js`): it probes the STORED address at `<origin>/r/<43 A>`,
 * `<origin>/` and `<origin>/dashboard`, and prints the one approved EN sentence for the outcome. It exits
 * 0 only on `ok`. It takes no address argument, for the same reason the page's Check takes none: the probe
 * must not become a port and banner scanner. `set`/`clear` write through the SAME shared writer the
 * settings block uses (`servers/shared/reports-link-files.js`).
 *
 * NOT RATE LIMITED ACROSS RUNS: `check` takes the Check limiter under its own key, but that counter lives
 * in this process's memory only, so every `check` run starts from zero and is never refused with "too
 * many checks". Nothing is stored on disk for it (a second file to keep in step is not worth it); the
 * budget exists for the page, whose process is long-lived.
 */
import { pathToFileURL } from "node:url";
import {
  REPORTS_PUBLIC_ORIGIN_FILE, exactHttpsOrigin, readReportsPublicOrigin,
} from "../../servers/shared/reports-link-files.js";
import {
  CHECK_SENTENCE_KEYS, fillAddress, publicReportLinksStrings,
} from "../../servers/shared/reports-public-links-strings.js";
import { CHECK_CODES, checkPublicLinkOrigin, takeCheckSlot } from "../../servers/gateway/reports/public-link-check.js";
import { makeLinkFileCli } from "./reports-link-files-cli.mjs";

/** One outcome as the approved EN sentence (`invalid_address` is the "bad address" line). */
function sentenceFor(code) {
  const strings = publicReportLinksStrings("en");
  const key = CHECK_SENTENCE_KEYS[code];
  return key ? strings[key] : strings.badAddress;
}

/**
 * `check`: no argument, the stored address only, the EN sentence on the right stream, exit 0 only on `ok`.
 * It takes the same limiter as the page under its own key, but the counter is in this process's memory,
 * so a separate `check` run is never rate limited (see the header).
 */
async function runCheck({ home, argv, out, fail, usage }) {
  if (argv.length) return fail(usage);
  if (!takeCheckSlot("cli")) return fail(sentenceFor(CHECK_CODES.tooMany));
  const state = readReportsPublicOrigin({ crowHome: home, warn: () => {} });
  if (state.fault || !state.value) return fail(sentenceFor(CHECK_CODES.invalid));
  const code = await checkPublicLinkOrigin(state.value);
  const sentence = sentenceFor(code);
  if (code === CHECK_CODES.ok) {
    out(`${fillAddress(sentence, state.value)}\n`);
    return 0;
  }
  return fail(sentence);
}

export const main = makeLinkFileCli({
  name: "reports-public-origin",
  fileName: REPORTS_PUBLIC_ORIGIN_FILE,
  key: "origin",
  check: exactHttpsOrigin,
  read: readReportsPublicOrigin,
  describe: "an exact https origin, e.g. https://reports.example.com (no path, no trailing slash)",
  extraVerbs: {
    name: "check",
    usage: "\n  node scripts/cli/reports-public-origin.mjs check   (tests the stored address, the owner page's own Check)",
    run: runCheck,
  },
});

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().then((code) => process.exit(code), (err) => { process.stderr.write(`${err && err.message ? err.message : err}\n`); process.exit(1); });
}