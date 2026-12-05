/**
 * The `http_csv` block: one CSV document from one host the owner approved, read as items (the first
 * row names the fields). It is `http_json` for a site that serves CSV, and every guard is that block's
 * own, imported and not copied: the host is checked before the request and on every redirect hop, the
 * host the response really came from is checked again, a private address is refused, and the body is
 * capped.
 *
 * CREDENTIAL (optional `credential: {host}`, the same setting and the same code as `http_json`: the
 * validation, the host/port/path/method rule, the secret read at call time, the user-agent conflict, the
 * day's extra-step claim, the narrowed redirect chain and the echo check are all imported from
 * http-json.js). The secret goes to the approved host only: on the first hop, never on a cross-origin
 * redirect, and a body (raw text or parsed rows) that carries it in any spelling is `credential_echoed`
 * with no items. Every answer is scrubbed of it, so it is never in an error, a log or a row. `credential`
 * together with `tiles` is a settings error (`credential.tiles`) in v1: a tile URL rewrites the query a
 * query-style secret rides on. The setting is inside the owner's sealed source hash like every other.
 *
 * A response whose content type says JSON or HTML is `bad_response` (a login page or an error page that
 * happens to parse as a one-column CSV must not become items). CSV, plain text, octet-stream or no type
 * at all are read.
 *
 * TILES (optional `tiles`, with optional `dedupeColumn`): one block fetches a map area as several
 * bounding-box requests, because the upstream caps one response at TILE_CAP_ROWS rows. `tiles` is a
 * non-empty array of at most MAX_TILES objects with exactly min_lat, max_lat, min_long, max_long (finite
 * numbers, in range, min < max). Each tile URL is the base `url` with ONLY those four query parameters
 * set (the base must not already carry them); `tileUrlMatchesBase` re-checks that before any fetch. Tiles
 * are fetched one at a time, at least TILE_GAP_MS between the starts of consecutive requests (the
 * `ctx.tileClock` seam `{now, sleep}` replaces the real clock in tests), each through the same host
 * checks as a single fetch. ANY failed tile fails the whole block (a partial area is never reported as
 * complete), and the bytes of all tiles together stay within the single-fetch cap (`too_large`). Items
 * are the tiles' rows in tile order; with `dedupeColumn` the first row per non-empty value of that column
 * wins (rows with an empty value are kept). A tile that returns TILE_CAP_ROWS rows or more adds the
 * warning `tile_capped:<index>`: the area may be cut off there. `tiles` is part of the settings the
 * owner's source approval hashes, so a changed coordinate needs a new approval.
 *
 * Its items are the approved source's, not a custom step's, so they are trusted: `itemLinks` reads every
 * string field, whatever the column is called.
 */

import { itemsOfCsv } from "./csv.js";
import {
  approvedHostRule,
  bodyTextOf,
  carriesSecret,
  carriesSecretIn,
  credentialErrors,
  credentialHopRule,
  echoFormsOf,
  fetchErrorCode,
  fetchSourceBytes,
  httpUrlOf,
  isPlainObject,
  MAX_RESPONSE_BYTES,
  prepareCredential,
  minIntervalOk,
  notePacedFinalHost,
  PACING_TOTAL_WAIT_MS,
  paceHost,
  REQUEST_TIMEOUT_MS,
  redactWith,
  sourceHostApproved,
  text,
  userAgentOk,
} from "./http-json.js";

const SETTING_KEYS = new Set(["url", "method", "userAgent", "credential", "tiles", "dedupeColumn", "minIntervalMs"]);

export const MAX_TILES = 64;
export const TILE_GAP_MS = 1000;
export const TILE_CAP_ROWS = 350;
/** The whole tiles fetch, gaps included. */
export const TILE_BLOCK_DEADLINE_MS = 120000;
/** Mirrors run-recipe.js MAX_ITEMS: the run keeps no more than this many items from one block. */
const MAX_ITEMS = 5000;
const TILE_KEYS = ["min_lat", "max_lat", "min_long", "max_long"];

const realClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function tilesOk(tiles) {
  if (!Array.isArray(tiles) || tiles.length < 1 || tiles.length > MAX_TILES) return false;
  return tiles.every((tile) => {
    if (!isPlainObject(tile)) return false;
    const keys = Object.keys(tile);
    if (keys.length !== TILE_KEYS.length || !TILE_KEYS.every((k) => keys.includes(k))) return false;
    if (!TILE_KEYS.every((k) => typeof tile[k] === "number" && Number.isFinite(tile[k]))) return false;
    const inRange = (v, lim) => v >= -lim && v <= lim;
    return inRange(tile.min_lat, 90) && inRange(tile.max_lat, 90) && inRange(tile.min_long, 180)
      && inRange(tile.max_long, 180)
      // compared as SENT (4 decimals): a span that rounds to nothing is not a box
      && Number(tile.min_lat.toFixed(4)) < Number(tile.max_lat.toFixed(4))
      && Number(tile.min_long.toFixed(4)) < Number(tile.max_long.toFixed(4));
  });
}

/**
 * Tiles paced wider than the tile gap would spend more than the run's whole pacing budget: refuse it at
 * save instead of failing the block at run time. `tiles x max(0, minIntervalMs - TILE_GAP_MS)` is the bound.
 */
function tilePacingTooLong(settings) {
  return Array.isArray(settings.tiles) && Number.isFinite(settings.minIntervalMs)
    && settings.tiles.length * Math.max(0, settings.minIntervalMs - TILE_GAP_MS) > PACING_TOTAL_WAIT_MS;
}

function dedupeColumnOk(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 64
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

/** The settings the tiles feature adds, as a list of the offending keys (empty when fine). */
function tileErrors(settings, baseUrl) {
  const errors = [];
  if (settings.tiles !== undefined) {
    if (!tilesOk(settings.tiles)) errors.push("tiles");
    else if (baseUrl && TILE_KEYS.some((k) => baseUrl.searchParams.has(k))) errors.push("url");
  }
  if (settings.dedupeColumn !== undefined
    && (settings.tiles === undefined || !dedupeColumnOk(settings.dedupeColumn))) errors.push("dedupeColumn");
  return errors;
}

const TILE_VALUE = "-?\\d+\\.\\d{4}";
const TILE_TAIL = new RegExp(
  `^${TILE_KEYS.map((k) => `${k}=${TILE_VALUE}`).join("&")}$`,
);

/**
 * The base URL's own text with the four bounding-box pairs appended: the base `search` is kept byte for
 * byte (no re-encoding), then `&` (or `?` when the base has no query), then the pairs, then the hash.
 */
export function tileUrlOf(baseUrl, tile) {
  const before = baseUrl.href.slice(0, baseUrl.href.length - baseUrl.hash.length);
  const sep = baseUrl.search ? "&" : (before.endsWith("?") ? "" : "?");
  const pairs = TILE_KEYS.map((key) => `${key}=${tile[key].toFixed(4)}`).join("&");
  return new URL(`${before}${sep}${pairs}${baseUrl.hash}`);
}

/**
 * True when `tileUrl` is `baseUrl` with exactly the four bounding-box pairs added: the same origin, path,
 * credentials and hash, and a `search` that STARTS WITH the base's raw `search` exactly, followed only by
 * the four key=value pairs, each once.
 */
export function tileUrlMatchesBase(baseUrl, tileUrl) {
  if (!(baseUrl instanceof URL) || !(tileUrl instanceof URL)) return false;
  if (baseUrl.origin !== tileUrl.origin || baseUrl.pathname !== tileUrl.pathname) return false;
  if (baseUrl.username !== tileUrl.username || baseUrl.password !== tileUrl.password) return false;
  if (baseUrl.hash !== tileUrl.hash) return false;
  if (TILE_KEYS.some((key) => baseUrl.searchParams.has(key))) return false;
  if (!tileUrl.search.startsWith(baseUrl.search)) return false;
  let tail = tileUrl.search.slice(baseUrl.search.length);
  if (baseUrl.search) {
    if (!tail.startsWith("&")) return false;
    tail = tail.slice(1);
  } else if (tail.startsWith("?")) {
    tail = tail.slice(1);
  }
  return TILE_TAIL.test(tail);
}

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
  if (settings.credential !== undefined) {
    errors.push(...credentialErrors(settings.credential));
    if (settings.tiles !== undefined) errors.push("credential.tiles");
  }
  if (settings.minIntervalMs !== undefined && !minIntervalOk(settings.minIntervalMs)
    || tilePacingTooLong(settings)) errors.push("minIntervalMs");
  for (const key of tileErrors(settings, httpUrlOf(settings.url))) if (!errors.includes(key)) errors.push(key);
  return errors;
}

async function run(ctx, input) {
  const settings = isPlainObject(ctx.block?.settings) ? ctx.block.settings : {};
  const secrets = [];
  const refuse = (code) => ({ sourceError: { message: redactWith(code, secrets) } });

  const url = httpUrlOf(settings.url);
  if (!url) return refuse("bad_settings");
  if (settings.method !== undefined && settings.method !== "GET") return refuse("bad_method");
  // A setting this block does not have is never read, whatever a stored recipe carries.
  if (Object.keys(settings).some((key) => !SETTING_KEYS.has(key))) return refuse("bad_settings");

  const hostOk = await approvedHostRule(ctx);
  if (!hostOk(url)) return refuse("host_unapproved");

  const userAgent = typeof settings.userAgent === "string" ? settings.userAgent : "";
  if (settings.userAgent !== undefined && !userAgentOk(settings.userAgent)) return refuse("bad_settings");

  if (tileErrors(settings, url).length) return refuse("bad_settings");
  if (settings.credential !== undefined && settings.tiles !== undefined) return refuse("bad_settings");
  if (settings.minIntervalMs !== undefined && (!minIntervalOk(settings.minIntervalMs) || tilePacingTooLong(settings))) {
    return refuse("bad_settings");
  }

  const tiles = settings.tiles;
  const tileUrls = tiles === undefined ? [url] : tiles.map((tile) => tileUrlOf(url, tile));
  if (tiles !== undefined && !tileUrls.every((tileUrl) => tileUrlMatchesBase(url, tileUrl))) {
    return refuse("bad_settings");
  }
  for (const tileUrl of tileUrls) if (!hostOk(tileUrl)) return refuse("host_unapproved");

  // A test's fake clock counts only under the run engine's `testSeams` flag, like `testFetch`.
  const seam = ctx.deps?.testSeams === true ? ctx.deps.tileClock : null;
  const clock = seam && typeof seam.now === "function" && typeof seam.sleep === "function" ? seam : realClock;
  const deadline = clock.now() + TILE_BLOCK_DEADLINE_MS;
  // A credential naming another host is refused for free, before any wait.
  if (settings.credential !== undefined
    && (!isPlainObject(settings.credential) || settings.credential.host !== url.hostname.replace(/^\[|\]$/g, ""))) {
    return refuse("credential_not_allowed");
  }
  // The first request is paced BEFORE prepareCredential, which takes the extra-step claim: a block the
  // run's wait budget refuses spends nothing. (A credentialed block has no tiles, so this is its only request.)
  if (!(await paceHost(ctx, url.hostname.replace(/^\[|\]$/g, ""), settings.minIntervalMs, clock))) return refuse("pacing_limit");

  // The credential, resolved once and on the first request only (no tiles can follow it, see above).
  let requestUrl = null;
  let headers = null;
  let credential = null;
  if (settings.credential !== undefined) {
    const prepared = await prepareCredential(ctx, settings, url, userAgent, secrets, hostOk);
    if (prepared.code) return refuse(prepared.code);
    // A credential rides exactly one request: the one URL, never a tile URL (fail closed).
    if (tiles !== undefined || tileUrls.length !== 1) return refuse("bad_settings");
    ({ credential, headers, requestUrl } = prepared);
  }
  if (userAgent) headers = { ...(headers || {}), "User-Agent": userAgent };
  const echoed = echoFormsOf(credential);
  const onHop = credentialHopRule(hostOk, url, credential);

  const items = [];
  const warnings = [];
  const seenValues = new Set();
  let totalBytes = 0;
  let lastStart = null;
  let truncated = false;

  for (let index = 0; index < tileUrls.length; index += 1) {
    if (lastStart !== null) {
      const wait = lastStart + TILE_GAP_MS - clock.now();
      if (wait > 0) await clock.sleep(wait);
    }
    // The per-host gap (`minIntervalMs`, and the earlier blocks of this run) comes after the tile gap and
    // before the deadline check, so both sleeps count against the block's deadline; a tile that cannot
    // start in time fails the block. Tile 0 was paced above, before the credential step.
    if (index > 0 && !(await paceHost(ctx, url.hostname.replace(/^\[|\]$/g, ""), settings.minIntervalMs, clock))) {
      return refuse("pacing_limit");
    }
    if (tiles !== undefined && deadline - clock.now() <= 0) return refuse("fetch_failed");
    lastStart = clock.now();

    let response;
    try {
      response = await fetchSourceBytes(ctx, tiles === undefined && requestUrl ? String(requestUrl.href ?? requestUrl) : tileUrls[index].href, {
        accept: "text/csv, text/plain;q=0.9, */*;q=0.5",
        ...(headers ? { headers } : {}),
        onHop,
        ...(tiles !== undefined ? { timeoutMs: Math.min(REQUEST_TIMEOUT_MS, deadline - clock.now()) } : {}),
      });
    } catch (err) {
      return refuse(fetchErrorCode(err));
    }

    const status = Number(response?.http_status);
    if (status === 429) return refuse("rate_limited");
    if (!Number.isFinite(status) || status < 200 || status >= 300) return refuse("http_error");

    const finalUrl = httpUrlOf(text(response?.final_url));
    if (!finalUrl || !(await sourceHostApproved(ctx, finalUrl))) return refuse("host_unapproved");
    notePacedFinalHost(ctx, finalUrl, url.hostname);

    if (NOT_CSV_TYPE.test(text(response?.content_type))) return refuse("bad_response");

    if (tiles !== undefined) {
      const buf = response?.buffer;
      totalBytes += typeof buf === "string" ? Buffer.byteLength(buf) : (buf?.length ?? 0);
      if (totalBytes > MAX_RESPONSE_BYTES) return refuse("too_large");
    }

    const body = bodyTextOf(response);
    if (!body) return refuse("bad_response");
    if (carriesSecret(body, echoed)) return refuse("credential_echoed");

    let rows;
    try {
      rows = itemsOfCsv(body);
    } catch (err) {
      return refuse(err && typeof err.code === "string" ? err.code : "bad_csv");
    }
    // The same check against what the CSV parses to: a quoted cell unescapes `""`, which the raw text does not show.
    if (echoed.length && carriesSecretIn(rows, echoed)) return refuse("credential_echoed");
    if (tiles === undefined) return { items: rows };

    if (rows.length >= TILE_CAP_ROWS) warnings.push({ code: `tile_capped:${index}` });
    for (const row of rows) {
      if (items.length >= MAX_ITEMS) { truncated = true; break; }
      if (settings.dedupeColumn !== undefined) {
        const value = row[settings.dedupeColumn];
        if (typeof value === "string" && value !== "") {
          if (seenValues.has(value)) continue;
          seenValues.add(value);
        }
      }
      items.push(row);
    }
    if (items.length >= MAX_ITEMS) {
      if (index < tileUrls.length - 1) truncated = true;
      break;
    }
  }
  if (truncated) warnings.push({ code: "items_truncated" });
  return warnings.length ? { items, warnings } : { items };
}

export const httpCsvBlock = Object.freeze({
  type: "http_csv",
  kind: "source",
  sourceBearing: true,
  validate,
  run,
});
