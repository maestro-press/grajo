/**
 * The sync outbox's owner BELLS (F1 §2.5) — the words that turn a sync problem into something the
 * operator can see in the bell, and (for the held class) act on.
 *
 * Four things can go wrong with a queued change, and each has its own sentence:
 *
 *   held     an UNSEALED row: Crow cannot verify who wrote it, so it is never sent. It waits for owner
 *            review (the Fix-it card, `scripts/cli/sync-outbox-review.mjs`) — this is the envelope
 *            the deploy window produces, and the reason nothing is ever purged unseen.
 *   refused  a sealed row whose MAC no longer verifies, or one replayed after it was drained. Crow
 *            refused it; nothing changed on any peer. A FORGED `refused_at` (a row whose ledger entry
 *            is still live) is counted here too.
 *   id-range a sealed row whose item number is outside the high-water window (§2.4 N1): sealed, never
 *            emitted, waiting for the owner's `--raise-hw`.
 *   stuck    a change that has not reached an ARMED peer for more than 10 minutes (I1: liveness comes
 *            from the host ledger, never from `claimed_at`).
 *
 * DEDUPE, WITHOUT A dashbooard_settings KEY. A `sync_outbox_*` setting would sync like any ordinary
 * setting and would need instance-scope registration. Instead the counts live in a HOST file,
 * `<CROW_HOME>/secrets/sync-outbox-bell-state.json` (0600, in the 0700 secrets dir, written through the
 * shared ledger engine): per UTC day and per kind, the set of row ids already counted and whether the
 * bell was already sent. So a row is counted once, a kind rings at most once per 24 h, and the count
 * in the body is "how many rows this kind involved today" — not a number that grows with every pass.
 *
 * A bounded state file: at most `BELL_ID_CAP` ids per kind, oldest dropped. A flood therefore shows as
 * a saturated count, never as a growing file.
 *
 * Never throws into the drain or the boot: a bell that cannot be sent is logged and forgotten.
 */
import { createNotification } from "./notifications.js";
import { updateLedger } from "./host-ledger.js";
import { resolveCrowHome } from "./crow-home.js";
import { join } from "node:path";

/** The state file's name inside `secrets/`. */
export const SYNC_OUTBOX_BELL_STATE_FILENAME = "sync-outbox-bell-state.json";
/** The most row ids kept per kind (and therefore the most one bell can count). */
export const BELL_ID_CAP = 5000;
/** The notification `source` (the row is findable, and the bells stay out of the other kinds' way). */
export const BELL_SOURCE = "sync-outbox";
/** Review lives on the Fix-it page (the card `servers/gateway/fix-it/detectors/sync-outbox-held.js`). */
export const BELL_ACTION_URL = "/dashboard/fix-it";
/** One bell per kind per this window. */
export const BELL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** kind → the i18n body key (§2.5). The title is the same for all of them. */
export const BELL_BODY_KEYS = Object.freeze({
  held: "syncOutbox.heldBody",
  refused: "syncOutbox.refusedBody",
  "id-range": "syncOutbox.idRangeBody",
  stuck: "syncOutbox.stuckBody",
});
/** The `metadata.kind` values this module writes. */
export const BELL_KINDS = Object.freeze([...Object.keys(BELL_BODY_KEYS), "sequence"]);

/** `<secrets>/sync-outbox-bell-state.json` — beside the ledger it describes (never the master). */
export function syncOutboxBellStatePath({ bellStatePath, secretsDir, crowHome } = {}) {
  if (bellStatePath) return bellStatePath;
  return join(secretsDir || join(crowHome || resolveCrowHome(), "secrets"), SYNC_OUTBOX_BELL_STATE_FILENAME);
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The UTC day a `now` belongs to (the day boundary the counts reset on). */
const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

function emptyState(now) {
  return { v: 1, day: dayOf(now), kinds: {}, last_sent: {} };
}

/** This file's schema: unknown shapes are dropped, so a damaged file reads as "nothing counted yet". */
function parseState(doc) {
  if (doc === null) return { state: null };
  const day = typeof doc.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(doc.day) ? doc.day : null;
  if (!day) return { corrupt: true };
  const kinds = {};
  for (const [kind, entry] of Object.entries(doc.kinds && typeof doc.kinds === "object" ? doc.kinds : {})) {
    if (!BELL_KINDS.includes(kind)) continue;
    const ids = Array.isArray(entry?.ids) ? entry.ids.filter((id) => typeof id === "string" && id !== "").slice(-BELL_ID_CAP) : [];
    kinds[kind] = { ids };
  }
  const lastSent = {};
  for (const [kind, at] of Object.entries(doc.last_sent && typeof doc.last_sent === "object" ? doc.last_sent : {})) {
    if (!BELL_KINDS.includes(kind)) continue;
    const ms = Number(at);
    if (Number.isFinite(ms)) lastSent[kind] = ms;
  }
  return { state: { v: 1, day, kinds, last_sent: lastSent } };
}

/** Read + write the state under the shared ledger engine's lock (a rolled-over day starts fresh). */
function updateBellState(path, now, mutate) {
  let result;
  try {
    updateLedger(path, (state) => {
      const base = state && state.day === dayOf(now) ? state : emptyState(now);
      result = mutate(base);
      // Nothing counted, nothing sent: leave the file alone (a quiet drain pass must not write it).
      if (result && result.write === false) return { write: false, value: result.value };
      return { doc: { v: 1, day: base.day, kinds: base.kinds, last_sent: base.last_sent } };
    }, {
      parse: (doc) => {
        if (doc === null) return { state: emptyState(now) };
        const parsed = parseState(doc);
        if (parsed.corrupt) return { corrupt: true };
        return { state: parsed.state };
      },
      allowCreate: true,
      label: "sync outbox bell state",
      maxBytes: 2 * 1024 * 1024,
      codes: {
        unreadable: "SYNC_OUTBOX_BELL_UNREADABLE",
        corrupt: "SYNC_OUTBOX_BELL_CORRUPT",
        missing: "SYNC_OUTBOX_BELL_MISSING",
        locked: "SYNC_OUTBOX_BELL_LOCKED",
      },
    });
  } catch {
    return null;
  }
  return result;
}

async function readLanguage(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
    return rows?.[0]?.value === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/**
 * Ring ONE bell for `kind`, counting `ids` once per day and sending at most once per 24 h.
 *
 * @returns {Promise<{sent: boolean, count: number, reason?: string}>}
 */
async function ringKind(db, kind, ids, { notify, lang, now, params = {}, metadata = {}, titleKey = "syncOutbox.heldTitle", bodyKey, opts = {} } = {}) {
  const list = [...new Set(ids)].filter((id) => typeof id === "string" && id !== "");
  if (list.length === 0) return { sent: false, count: 0, reason: "none" };

  const decision = updateBellState(syncOutboxBellStatePath(opts), now, (state) => {
    const entry = state.kinds[kind] || { ids: [] };
    const seen = new Set(entry.ids);
    const fresh = list.filter((id) => !seen.has(id));
    for (const id of fresh) entry.ids.push(id);
    while (entry.ids.length > BELL_ID_CAP) entry.ids.shift();
    state.kinds[kind] = entry;
    const last = Number(state.last_sent?.[kind] || 0);
    const due = !(last > 0 && now - last < BELL_COOLDOWN_MS);
    if (fresh.length === 0 && !due) return { write: false, value: { count: entry.ids.length, fresh: 0, due: false } };
    if (due && entry.ids.length > 0) state.last_sent[kind] = now;
    return { count: entry.ids.length, fresh: fresh.length, due };
  });
  if (!decision) return { sent: false, count: list.length, reason: "state-unwritable" };
  if (!decision.due || decision.fresh === 0) return { sent: false, count: decision.count, reason: "already" };

  const { t, fill } = await import("../gateway/dashboard/shared/i18n.js");
  const language = lang || (await readLanguage(db));
  try {
    await notify(db, {
      title: t(titleKey, language),
      body: fill(t(bodyKey, language), { count: decision.count, ...params }),
      type: "system",
      source: BELL_SOURCE,
      priority: "high",
      action_url: BELL_ACTION_URL,
      metadata: { kind, count: decision.count, ...metadata },
    });
  } catch (err) {
    return { sent: false, count: decision.count, reason: String(err?.message || err) };
  }
  return { sent: true, count: decision.count };
}

/**
 * Ring every sync-outbox bell that has something to say (§2.5).
 *
 * @param {object} db
 * @param {{held?: string[], refused?: string[], idRange?: string[], stuck?: string[],
 *          notify?: Function, lang?: string, now?: number}} o `notify` is a createNotification-shaped
 *   seam (tests); `now` is the clock seam.
 * @returns {Promise<{sent: number, counts: Record<string, number>}>}
 */
export async function ringSyncOutboxBells(db, {
  held = [], refused = [], idRange = [], stuck = [], notify = createNotification, lang = null, now = Date.now(),
} = {}) {
  const counts = {};
  let sent = 0;
  const jobs = [
    ["held", held],
    ["refused", refused],
    ["id-range", idRange],
    ["stuck", stuck],
  ];
  for (const [kind, ids] of jobs) {
    if (!Array.isArray(ids) || ids.length === 0) continue;
    const res = await ringKind(db, kind, ids, { notify, lang, now, bodyKey: BELL_BODY_KEYS[kind] });
    counts[kind] = res.count;
    if (res.sent) sent += 1;
  }
  return { sent, counts };
}

/**
 * The boot converter's bell: a table whose S28 sequence check FAILED has no high-water mark, so every
 * new item of that kind is refused until the owner repairs it (§2.4).
 *
 * @param {object} db
 * @param {{tables: string[], notify?: Function, lang?: string, now?: number}} o
 */
export async function ringSyncOutboxSequenceBell(db, { tables = [], notify = createNotification, lang = null, now = Date.now() } = {}) {
  const list = (Array.isArray(tables) ? tables : []).filter((t) => typeof t === "string" && t !== "");
  if (list.length === 0) return { sent: false, count: 0, reason: "none" };
  const safe = list.map((t) => t.replace(/[^A-Za-z0-9_]/g, "")).filter(Boolean).sort();
  return ringKind(db, "sequence", safe, {
    notify,
    lang,
    now,
    bodyKey: "syncOutbox.sequenceBody",
    params: { tables: safe.join(", ") },
    metadata: { tables: safe },
  });
}