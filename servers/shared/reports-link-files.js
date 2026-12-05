/**
 * The two addresses a report mail's links are built on, as owner files (never crow.db):
 *
 *   <CROW_HOME>/secrets/reports-public-origin.json   {"origin": "https://reports.example.com"}
 *     the origin a tier `a`/`b` recipient's public `/r/<token>` link is built on;
 *   <CROW_HOME>/secrets/reports-dashboard-base.json  {"base": "https://crow.example.ts.net:8444"}
 *     the base a tier `c` recipient's dashboard run-page link is built on, when the operator's
 *     `CROW_DASHBOARD_URL` is not set.
 *
 * WHY NOT crow.db: both used to be read from rows a contained bot can write (`dashboard_settings`
 * `reports.public_origin`, and this instance's own `crow_instances.gateway_url`), so a bot could point
 * every link in the owner's report mail at its own host. Each file is written by its owner CLI
 * (`scripts/cli/reports-public-origin.mjs`, `scripts/cli/reports-dashboard-base.mjs`) and read with the
 * private-list reader's checks (`readOwnerSecretText`). A missing file is "not set"; an unusable one is
 * also "not set", with one warning per process. HOST-SIDE, dependency-free.
 */
import { readOwnerSecretText } from "./reports-private-scope.js";

export const REPORTS_PUBLIC_ORIGIN_FILE = "reports-public-origin.json";
export const REPORTS_DASHBOARD_BASE_FILE = "reports-dashboard-base.json";
const MAX_BYTES = 4096;

/**
 * `value` when it is EXACTLY an https origin (scheme, host, optional port; no path, no trailing slash, no
 * query, no fragment, no credentials), else null.
 */
export function exactHttpsOrigin(value) {
  if (typeof value !== "string" || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin === value ? value : null;
}

/**
 * `value` when it is exactly a dashboard base: an http(s) URL with a host and an optional path, no
 * trailing slash, no query, no fragment, no credentials. Else null.
 */
export function exactDashboardBase(value) {
  if (typeof value !== "string" || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const normal = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  return normal === value ? value : null;
}

const warned = new Set();

function warnOnce(name, message, warn) {
  if (warned.has(name)) return;
  warned.add(name);
  (warn || ((m) => console.warn(m)))(message);
}

function readValue({ crowHome, fileName, key, check, warn }) {
  let home;
  try {
    home = typeof crowHome === "function" ? crowHome() : crowHome;
  } catch {
    home = null;
  }
  const file = readOwnerSecretText(home, fileName, MAX_BYTES);
  if (file.missing) return { value: null, fault: null };
  let fault = file.fault;
  let value = null;
  if (!fault) {
    try {
      const parsed = JSON.parse(file.raw);
      value = parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? check(parsed[key]) : null;
      if (value == null) fault = `its "${key}" is not an exact address`;
    } catch {
      fault = "it is not valid JSON";
    }
  }
  if (fault) {
    warnOnce(fileName, `[reports] ${fileName} is unusable (${fault}); it is treated as not set`, warn);
    return { value: null, fault };
  }
  return { value, fault: null };
}

/** The owner's public report origin, or null. @returns {{value: string|null, fault: string|null}} */
export function readReportsPublicOrigin({ crowHome, warn } = {}) {
  return readValue({ crowHome, fileName: REPORTS_PUBLIC_ORIGIN_FILE, key: "origin", check: exactHttpsOrigin, warn });
}

/** The owner's dashboard link base, or null. @returns {{value: string|null, fault: string|null}} */
export function readReportsDashboardBase({ crowHome, warn } = {}) {
  return readValue({ crowHome, fileName: REPORTS_DASHBOARD_BASE_FILE, key: "base", check: exactDashboardBase, warn });
}

/** Test seam: forget which warnings were shown. */
export function resetReportsLinkFileWarnings() {
  warned.clear();
}
