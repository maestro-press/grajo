/**
 * The gateway-side creator of an add-on's OWNER-ONLY state folders (OWNER_ONLY_STATE_DIRS in
 * addon-doors.js: pm-workspace's send ledger folder today).
 *
 * The add-on itself never creates one: a walled copy whose folder was missing would get no bind
 * and write into a throwaway folder inside its sandbox, so its daily cap would reset on every
 * spawn. The gateway makes it (0700, this user's, a real directory) before it plans the owner's
 * wall or starts the unwalled owner copy (proxy.js spawnWalledAddonChild), and the dashboard's
 * routes call the same helper before they run the add-on's code in the gateway process.
 *
 * Never throws: a folder that is a symlink, not a directory, or another user's is reported and
 * left alone, and the add-on then refuses to send (it checks the folder itself).
 */
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ADDON_STATE_DIRS, OWNER_ONLY_STATE_DIRS } from "./addon-doors.js";

/** Make `path` a 0700 directory of this user if it is absent. Returns { ok, reason }. */
export function ensureOwnerStateDir(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (err) {
    if (err?.code !== "EEXIST") return { ok: false, reason: "could not be created" };
  }
  let st;
  try { st = lstatSync(path); } catch { return { ok: false, reason: "could not be read" }; }
  if (st.isSymbolicLink()) return { ok: false, reason: "is a symlink" };
  if (!st.isDirectory()) return { ok: false, reason: "is not a directory" };
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return { ok: false, reason: "belongs to another user" };
  if ((st.mode & 0o777) !== 0o700) {
    try { chmodSync(path, 0o700); } catch { return { ok: false, reason: "could not be made private" }; }
  }
  return { ok: true };
}

/** Create every owner-only state folder add-on `id` declares under `crowHome`. Logs a fixed line per failure. */
export function ensureOwnerStateDirs(id, crowHome) {
  const names = Object.prototype.hasOwnProperty.call(ADDON_STATE_DIRS, id) ? ADDON_STATE_DIRS[id] : [];
  const out = [];
  for (const name of names) {
    if (!OWNER_ONLY_STATE_DIRS.includes(name)) continue;
    const r = ensureOwnerStateDir(join(crowHome, name));
    if (!r.ok) console.warn(`[addon-state] ${id}: the state folder ${name} ${r.reason}; the add-on will not use it`);
    out.push({ name, ...r });
  }
  return out;
}
