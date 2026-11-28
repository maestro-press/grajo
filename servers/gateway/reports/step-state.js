/**
 * A custom step's own stored state: the one `report_state` key per custom block, and the rules for it.
 *
 * THE KEY is `step_state:<blockId>`. The block id (not the step key) is the identity because:
 *   - it is stable across a STEP revision: proposing and approving a new revision of the same step key
 *     changes the step's files, not the recipe's block, so the state a diff-style step compares against
 *     survives an approved fix of its own code;
 *   - it is per block, so two custom blocks that run the same step with different params (two cities,
 *     two feeds) each keep their own baseline instead of overwriting one another's.
 *   Renaming a block id in a new recipe revision starts that block from nothing (its old row is left
 *   where it is; the operator CLI can seed the new id).
 *
 * THE KEY IS RESERVED: `step_state:` is in `RESERVED_STATE_PREFIXES` (artifact-bridge.js), so a recipe
 * block's `setState` refuses it and the run engine's apply filter drops it, which means no bot-authored
 * recipe block can plant or rewrite another step's state. The ONE write path is the executor's
 * `writeStepState` (blocks/run-recipe.js), which marks the buffered write with `STEP_STATE_WRITE`, a
 * symbol private to the gateway process; the engine's filter (run.js) lets through only a write that
 * carries it AND names a `step_state:` key. This is a code-path guard, NOT a seal: a contained bot with
 * crow.db write access can insert a `report_state` row directly. That is tolerable because the value only
 * ever reaches the owner-approved, sandboxed step's stdin, and that step already treats its items as
 * untrusted.
 *
 * STATE FOLLOWS THE BLOCK ID: a new recipe revision that points an existing block id at a different step
 * hands that step the old block's state. The owner's own path is the store's `setState` (the
 * operator CLI, scripts/cli/report-step-state.js), which has no reserved-key check.
 *
 * WHEN IT IS WRITTEN (blocks/custom.js): only after a successful step, only for the SCHEDULED run
 * (`ctx.run.trigger`, the server-side run row), only for a value that is JSON and within
 * `MAX_STEP_STATE_BYTES`. The engine applies buffered writes only when the run ends not-failed and is
 * not a preview, and (run.js step 9) only AFTER delivery returned without throwing and the guarded finish
 * landed, in their own transaction.
 */
import { canonicalJson } from "./recipe-hash.js";

export const STEP_STATE_PREFIX = "step_state:";

/** The most canonical-JSON bytes one step's state may carry. Over it the write is refused, never cut. */
export const MAX_STEP_STATE_BYTES = 1024 * 1024;

/** Marks a buffered write that came from the executor's own `writeStepState`. */
export const STEP_STATE_WRITE = Symbol("crow.reports.step-state-write");

/** The `report_state` key for one custom block. */
export function stepStateKey(blockId) {
  return `${STEP_STATE_PREFIX}${blockId}`;
}

/**
 * The canonical JSON text of a state value, or null when it may not be stored (not JSON, or over the cap).
 *
 * @param {*} value
 * @returns {string|null}
 */
export function checkedStateJson(value) {
  if (value === undefined) return null;
  let json;
  try {
    json = canonicalJson(value);
  } catch {
    return null;
  }
  return Buffer.byteLength(json, "utf8") <= MAX_STEP_STATE_BYTES ? json : null;
}

/** Is this buffered write one the executor's own `writeStepState` made? */
export function isStepStateWrite(write) {
  return write != null && typeof write === "object"
    && write[STEP_STATE_WRITE] === true
    && typeof write.key === "string"
    && write.key.startsWith(STEP_STATE_PREFIX)
    && write.key.length > STEP_STATE_PREFIX.length;
}
