/**
 * The `http_csv` block: one CSV document from one host the owner approved, read as items (the first
 * row names the fields). It is `http_json` for a site that serves CSV, and every guard is that block's
 * own, imported and not copied: the host is checked before the request and on every redirect hop, the
 * host the response really came from is checked again, a private address is refused, and the body is
 * capped. It has NO credential setting: an unknown key is refused at validate.
 *
 * A response whose content type says JSON or HTML is `bad_response` (a login page or an error page that
 * happens to parse as a one-column CSV must not become items). CSV, plain text, octet-stream or no type
 * at all are read.
 *
 * Its items are the approved source's, not a custom step's, so they are trusted: `itemLinks` reads every
 * string field, whatever the column is called.
 */

import { itemsOfCsv } from "./csv.js";
import {
  approvedHostRule,
  bodyTextOf,
  fetchErrorCode,
  fetchSourceBytes,
  httpUrlOf,
  isPlainObject,
  redactWith,
  sourceHostApproved,
  text,
  userAgentOk,
} from "./http-json.js";

const SETTING_KEYS = new Set(["url", "method", "userAgent"]);

/** Content types that are clearly not CSV. */
const NOT_CSV_TYPE = /(?:^|[/+])(?:json|html|xhtml\+xml)\b/i;

function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const errors = [];
  for (const key of Object.keys(settings)) {
    if (!SETTING_KEYS.has(key)) errors.push(key);
  }
  if (!httpUrlOf(settings.url)) errors.push("url");
  if (settings.method !== undefined && settings.method !== "GET") errors.push("method");
  if (settings.userAgent !== undefined && !userAgentOk(settings.userAgent)) errors.push("userAgent");
  return errors;
}

async function run(ctx, input) {
  const settings = isPlainObject(ctx.block?.settings) ? ctx.block.settings : {};
  const refuse = (code) => ({ sourceError: { message: redactWith(code, []) } });

  const url = httpUrlOf(settings.url);
  if (!url) return refuse("bad_settings");
  if (settings.method !== undefined && settings.method !== "GET") return refuse("bad_method");
  // A setting this block does not have is never read, whatever a stored recipe carries.
  if (Object.keys(settings).some((key) => !SETTING_KEYS.has(key))) return refuse("bad_settings");

  const hostOk = await approvedHostRule(ctx);
  if (!hostOk(url)) return refuse("host_unapproved");

  const userAgent = typeof settings.userAgent === "string" ? settings.userAgent : "";
  if (settings.userAgent !== undefined && !userAgentOk(settings.userAgent)) return refuse("bad_settings");

  let response;
  try {
    response = await fetchSourceBytes(ctx, url.href, {
      accept: "text/csv, text/plain;q=0.9, */*;q=0.5",
      ...(userAgent ? { headers: { "User-Agent": userAgent } } : {}),
      onHop: hostOk,
    });
  } catch (err) {
    return refuse(fetchErrorCode(err));
  }

  const status = Number(response?.http_status);
  if (!Number.isFinite(status) || status < 200 || status >= 300) return refuse("http_error");

  const finalUrl = httpUrlOf(text(response?.final_url));
  if (!finalUrl || !(await sourceHostApproved(ctx, finalUrl))) return refuse("host_unapproved");

  if (NOT_CSV_TYPE.test(text(response?.content_type))) return refuse("bad_response");

  const body = bodyTextOf(response);
  if (!body) return refuse("bad_response");

  try {
    return { items: itemsOfCsv(body) };
  } catch (err) {
    return refuse(err && typeof err.code === "string" ? err.code : "bad_csv");
  }
}

export const httpCsvBlock = Object.freeze({
  type: "http_csv",
  kind: "source",
  sourceBearing: true,
  validate,
  run,
});
