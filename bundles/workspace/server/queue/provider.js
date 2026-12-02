/**
 * The K5 queue descriptor for withFileWrite/withFileRestore/undoFileChange (installed with setQueueProvider in
 * createWorkspaceServer; Quick edit in the gateway passes it directly). When the write meets a lock it records a
 * pending change with a precondition snapshot of the SAVED file and the current ONLYOFFICE document key.
 *
 * STOPGAP (owner's decision until a sealed gateway queue exists): the KEY is the gate, not the actor's kind. The row is
 * sealed with <CROW_HOME>/secrets/workspace-queue.key (queue/seal.js) and every apply verifies that seal, so a row a bot
 * wrote or rewrote in bot-writable crow.db can never replay — and a bot never holds the key (a contained bot's sandbox is
 * never bound `<CROW_HOME>/secrets`). A caller that is a bot or a peer (env or `_meta`, local or a paired instance's), or
 * an unknown kind, may therefore not queue at all: the write is refused with exactly the refusal the write protocol
 * already gives for an open document that is not queued (open_in_editor / locked_by_person), and no row is written. A
 * process that cannot read the key (a walled MCP child, a missing or unsafe key file) refuses the same way instead of
 * queueing something that could never be applied. An actor-less caller (the gateway's OWN add-on child, which carries no
 * actor env and is the owner at the keyboard) queues and seals exactly like the explicit owner actor.
 *
 * ROUND 3: the enqueue seal covers what was QUEUED; a second, state seal covers what a row BECAME (state, version_id,
 * inverse_json, result_json), and the gateway-held terminal record (queue/terminal.js) covers a replay of an earlier,
 * genuinely sealed state. A queued row is therefore claimed and applied only while its state seal verifies (when it has
 * one) and its id is not recorded terminal; undo verifies the state seal before it reads either undo column.
 */
import { getConfig } from "../config.js";
import { workspaceDb, openWorkspaceDb } from "../db.js";
import { getFile } from "../nc/dav.js";
import { splitPath } from "../nc/paths.js";
import { docSession } from "../nc/onlyoffice.js";
import { MAX_EDIT_BYTES, lockRefusal } from "../write-protocol.js";
import { mayQueue } from "../actor.js";
import { enqueue } from "./store.js";
import { isUnsealable } from "./seal.js";
import { snapshot, QUEUEABLE, liveEligible } from "./conditions.js";
import { notifyChange } from "./notify.js";

const DROP = new Set(["if_open", "wait_s"]);
/**
 * The owner's actor for the gateway's OWN Quick edit path (a dashboard session + CSRF, panel/routes.js): it never
 * carries an in-process `__actor`, and it runs as nobody but the owner. It is passed explicitly by quick/actions.js —
 * never read from a row, a request body or an MCP argument.
 */
const QUICK_EDIT_ACTOR = Object.freeze({ kind: "owner", name: "" });

/**
 * requestedBy: "bot" (MCP tools) | "quick_edit" (its close-time version label stays "Quick edit: …").
 * owner: true only for the gateway's dashboard Quick edit path (see QUICK_EDIT_ACTOR).
 */
export function queueDescriptor(tool, args, { requestedBy = "bot", owner = false } = {}) {
  if (!QUEUEABLE.has(tool)) return null;
  return {
    // `saved` ({bytes, mtime}): a caller that already read the saved file to check it (Quick edit's guard) passes
    // those bytes, so the snapshot is taken from exactly what was checked — no second read for a save to slip into.
    enqueue: async ({ entry, lock, saved = null }) => {
      const actor = args.__actor ?? (owner ? QUICK_EDIT_ACTOR : null);
      if (!mayQueue(actor)) throw lockRefusal(lock); // a bot or a peer never waits in the queue (the seal key is the gate)
      const cfg = getConfig(); const db = workspaceDb() || await openWorkspaceDb();
      const { bytes, mtime } = saved || await getFile(cfg, splitPath(entry.path), { maxBytes: MAX_EDIT_BYTES });
      const clean = Object.fromEntries(Object.entries(args).filter(([k]) => !DROP.has(k)));
      const snap = snapshot(tool, clean, bytes); // the tool's own error (bad_range, heading_not_found…) surfaces now, not at close
      const precondition = { ...(snap || {}), base_version: String(mtime) };
      const key = lock.key || (await docSession(cfg, entry.fileId).then((s) => s.key, () => null));
      const openBy = lock.data?.open_by || [];
      const lockType = lock.data?.lock_type || null;
      let row;
      try {
        // the row is sealed here (see queue/store.js + queue/seal.js); no key → nothing is queued
        row = await enqueue(db, { fileId: entry.fileId, path: entry.path, key, tool, args: clean, precondition, openBy, requestedBy, actor });
      } catch (e) {
        if (!isUnsealable(e)) throw e;
        console.warn(`[workspace-queue] refused to queue a change that cannot be sealed (${e.reason})`);
        throw lockRefusal(lock); // the same refusal an open document that is not queued gets
      }
      await notifyChange(db, row, "queued");
      const live = lockType === "editor" && liveEligible(tool, clean, precondition);
      const who = openBy.join(", ") || "Someone";
      return {
        queued: true, change_id: row.id, path: entry.path, file_id: entry.fileId, open_by: openBy, lock_type: lockType,
        apply: live ? "live_or_on_close" : "on_close",
        message: lockType === "person"
          ? `${who} locked "${entry.name}". Crow's change is waiting and will be applied after it is unlocked.`
          : `${who} has "${entry.name}" open. Crow's change is waiting and will appear ${live ? "in their editor, or " : ""}when it is closed.`,
      };
    },
  };
}