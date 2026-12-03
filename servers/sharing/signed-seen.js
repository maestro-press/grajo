/**
 * Crow Sharing — the SIGNED-SEEN pin (host-side, outside crow.db).
 *
 * An invite and an acceptance can each arrive in two forms: signed (`sv: 1` on
 * an invite, `sigv: 1` + `sig` on an acceptance), or in the older unsigned form
 * that carries nothing a recipient can check. Once this Crow has seen a sender's
 * SIGNED invite or acceptance, the unsigned form for that same Crow ID is
 * refused: a sender that can sign does not lose that ability, so an unsigned
 * message claiming to be them was made by someone else.
 *
 * The record is `<CROW_HOME>/secrets/sharing-signed-seen.json`,
 * `{ v: 1, seen: { "<crowId>": <firstSeenMs> } }`, kept through the shared host
 * ledger engine (hardened read, cross-process lock, atomic 0600 write). It lives
 * in `secrets/` rather than crow.db because crow.db is bound read-write into
 * contained bots, and a loosened pin is exactly what a downgrade needs.
 *
 * FAILURE RULES. An unreadable, unsafe or unparsable file reads as "nothing is
 * pinned" with one warn line — losing the pin must never block pairing. A write
 * that cannot land logs one warn line and leaves the pairing as it is. Neither
 * line names a sender, a key or a path.
 */
import { join } from "node:path";

import { resolveCrowHome } from "../shared/crow-home.js";
import { readLedgerFile, updateLedger } from "../shared/host-ledger.js";

/** The file name, under `<CROW_HOME>/secrets/`. */
export const SIGNED_SEEN_FILE = "sharing-signed-seen.json";

/** A pin file only ever holds Crow IDs, so it stays small. */
const MAX_BYTES = 1024 * 1024;

/** The Crow IDs this file may key on (no whitespace, no control characters). */
const CROW_ID_TEXT = /^[A-Za-z0-9:_@.-]{1,120}$/;

/** The pin file's path for this instance. */
export function signedSeenPath(env = process.env) {
  return join(resolveCrowHome(env), "secrets", SIGNED_SEEN_FILE);
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The `seen` map from a stored document. Only a well-formed Crow ID with a
 * positive first-seen time survives, and the map has no prototype, so a stored
 * key can never resolve onto Object.prototype.
 */
function seenOf(doc) {
  const seen = Object.create(null);
  if (!isObject(doc) || !isObject(doc.seen)) return seen;
  for (const [crowId, at] of Object.entries(doc.seen)) {
    if (!CROW_ID_TEXT.test(crowId)) continue;
    const ms = Number(at);
    if (Number.isFinite(ms) && ms > 0) seen[crowId] = ms;
  }
  return seen;
}

/**
 * Read the pin file. A missing file is an empty set; a file that cannot be read
 * as a private regular file of ours (unreadable, a symlink, a wrong mode, past
 * the size cap, not JSON) is an empty set too, with one warn line.
 */
export function readSignedSeen(env = process.env) {
  try {
    const st = readLedgerFile(signedSeenPath(env), { label: "sharing signed-seen pin", maxBytes: MAX_BYTES });
    if (st.unsafe || st.corrupt) {
      console.warn("[sharing] signed-seen pin unreadable — treating no sender as pinned");
      return Object.create(null);
    }
    if (!st.exists) return Object.create(null);
    return seenOf(st.doc);
  } catch {
    console.warn("[sharing] signed-seen pin unreadable — treating no sender as pinned");
    return Object.create(null);
  }
}

/** Is this Crow ID pinned as one we have only ever seen signing? */
export function isSignedIdentitySeen(crowId, env = process.env) {
  if (typeof crowId !== "string" || !CROW_ID_TEXT.test(crowId)) return false;
  return Object.prototype.hasOwnProperty.call(readSignedSeen(env), crowId);
}

/**
 * Record a Crow ID whose signed invite or acceptance was accepted. Best effort:
 * a pin file that cannot be written is one warn line, never a failed pairing.
 */
export function recordSignedIdentitySeen(crowId, env = process.env) {
  if (typeof crowId !== "string" || !CROW_ID_TEXT.test(crowId)) return;
  try {
    updateLedger(signedSeenPath(env), (state) => {
      if (Object.prototype.hasOwnProperty.call(state.seen, crowId)) return { write: false };
      state.seen[crowId] = Date.now();
      return { doc: { v: 1, seen: state.seen } };
    }, {
      label: "sharing signed-seen pin",
      allowCreate: true,
      maxBytes: MAX_BYTES,
      parse: (doc) => ({ state: { seen: seenOf(doc) } }),
    });
  } catch {
    console.warn("[sharing] signed-seen pin not recorded — the pin file could not be written");
  }
}