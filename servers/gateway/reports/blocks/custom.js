/**
 * The `custom` block: a report's own approved step, run through `custom-step.js`.
 *
 * The block carries `{step: <step key>, params?: object}` and hands the flow's `{items, sections}` to the
 * step as its input. The step's answer decides what this block adds to the flow:
 *   - `{ok: true, output}`: `items` (when present) replaces the flow's items, `sections` is appended, and
 *     `email` (when present) is carried as the run's own mail BODY, narrowed to `{html, text}` (see
 *     A STEP'S SECTIONS, AND ITS `email`). Output items must be an array of plain objects, capped so one
 *     step cannot make a run the size of a database.
 *   - `{ok: false, code, error}`: a source error carrying the step's own `error` text. That text is
 *     already redacted by custom-step.js, and for `step_waiting` it is the one sentence the owner reads.
 *     This block does not throw for it: a throw would replace the sentence with a code word.
 *
 * A STEP'S SECTIONS, AND ITS `email` (M10, security): a custom step is bot-approved code, so whatever it
 * answers with is untrusted text, and this block is the one place it becomes a document section:
 *   - every section's `type` is FORCED to `custom`, so a step cannot file its own words as
 *     `ai_commentary` or `annotate` and change where the document puts them or what the heading says;
 *   - `assets` and `specs` are DROPPED: a section's own file list and its own chart count are claims, and
 *     a step could claim a file the version does not carry or hide a chart from the document's limit;
 *   - `markdown` must be a string, a section carries at most 64 KB of it, and the flow takes at most 20
 *     sections from one step;
 *   - the markdown goes through `neutralizeLinks` against the run's own item URLs, exactly as a model's
 *     commentary does, because nothing about this text is approved, and with `demoteHeadings` on: a step
 *     may not put a heading into the report, however it spells it.
 *   - a section's links may come only from items the flow CARRIED INTO this block (`input.items`). The
 *     items this step returns are its own claim, so they are marked untrusted (untrusted-items.js) and
 *     contribute to no allow-list at all: not this block's, not a later present block's, not the
 *     assembly's. They still flow on and are still shown as data.
 *   - `output.email` is carried as a BODY ONLY: `{html?, text?}`, each (when present) a string within its
 *     own 64 KB cap, and at least one of them non-empty. Every other key (`to`, `subject`, `cc`, ...) is
 *     DROPPED, so a step may never hand the send path its own recipients or its own subject. What this
 *     block carries is not sanitised here: the send path puts it through the same sanitiser and link
 *     neutraliser as any outgoing body, against the run's own items, and the fixed footer goes on after
 *     that. A body that is not that shape is not carried at all: the block answers the advisory note
 *     `custom_email_invalid`, and the run goes on without it.
 *
 * THE TRIGGER IS THE RUN ROW'S (M8, security): `custom-step.js` spends the day's `extra_step_runs` on
 * anything that is not the schedule, so a caller that could name the trigger could spend nothing. The
 * trigger is read from `ctx.run.trigger` (the server-side run row the executor was handed) and from
 * nowhere else. `settings.trigger` is not read, not validated and cannot override it: a recipe that
 * writes `trigger: "schedule"` still counts against the cap on a manual run.
 *
 * THE RUN'S ONE CLAIM IS THE EXECUTOR'S: the run executor (`blocks/run-recipe.js`) builds the claim for
 * the run as a whole and hands it on `ctx.extraStepClaim`, with its own `CLAIMED_BY_EXECUTOR` token on
 * `ctx.extraStepClaimToken` (claim-token.js). Both travel to `custom-step.js`, which claims through that
 * function when the pair is there and takes its own claim otherwise: the claim happens AFTER the step's
 * own approval check, so a step that is still waiting spends nothing, and it happens once for the run,
 * so a credentialed `http_json` block in the same recipe spends nothing more. The token alone is worth
 * nothing: without the function the step takes its own claim, so nothing but the executor can hand a
 * claim away.
 *
 * A STEP'S OWN STATE (step-state.js): a step that compares this run with the last (a diff of this week's
 * listings against last week's) needs what it answered last time, so each custom block has ONE
 * `report_state` key, `step_state:<blockId>` (the block id survives a step revision and keeps two blocks
 * that share a step apart; see step-state.js).
 *   - READ: this block reads the key through the executor's `ctx.getState` and hands it to the step as
 *     `state`, which reaches the step's stdin. Never written is `null`. Every trigger reads.
 *   - WRITE: `output.state` is stored only when ALL hold: the step succeeded; the value is JSON and at
 *     most `MAX_STEP_STATE_BYTES` (1 MB) once serialised; and the run is the SCHEDULED one, judged by
 *     `ctx.run.trigger` (the run row, as for the cap). A preview, a manual run and a bot-requested
 *     preview never write, because a run that consumed the changes without delivering them would make
 *     the next scheduled run miss them. A value that is not JSON or is over the cap is not stored, the
 *     stored value is unchanged and the advisory note `custom_state_invalid` is recorded.
 *     `undefined` (no `state` key) leaves the stored value unchanged; an explicit `null` clears it
 *     (a stored `null` reads back as null). A step runner only accepts an object for `state`, so `null`
 *     reaches here only from a stubbed runner.
 *   - COMMIT: the write goes through the executor's `ctx.writeStepState`, a buffered write that the run
 *     engine applies in its own transaction AFTER delivery and the guarded finish (run.js step 9), only
 *     when the run ends not-failed and delivery did not throw (never for a preview). A run that fails
 *     later (another block's source error, a failed version write, a throwing delivery) therefore stores
 *     nothing. The value is validated on every trigger (a preview shows `custom_state_invalid`). `report_state` is shared,
 *     but the key prefix is reserved: no other block or bot can write it.
 *
 * `custom-step.js` is imported on first use, not at module load: the sandbox runner and the steps
 * module sit behind it, and the registry is loaded by the store on every recipe save of every server.
 */
import { itemLinks } from "../document.js";
import { neutralizeLinks } from "../email/neutralize-links.js";
import { markUntrusted } from "../untrusted-items.js";
import { checkedStateJson, stepStateKey } from "../step-state.js";

const STEP_KEY_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** How many items one step's output may contribute. */
export const MAX_CUSTOM_ITEMS = 5000;

/** How many sections one step's output may contribute, and how many bytes of markdown each may carry. */
export const MAX_CUSTOM_SECTIONS = 20;
export const MAX_SECTION_BYTES = 64 * 1024;

/** How many bytes of a step's own email html and text may carry. Over the cap the body is refused, never
 *  cut: a cut tag is worse than none. */
export const MAX_EMAIL_HTML_BYTES = 64 * 1024;
export const MAX_EMAIL_TEXT_BYTES = 64 * 1024;

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

let customStepModule = null;

function loadCustomStep() {
  if (!customStepModule) customStepModule = import("../custom-step.js");
  return customStepModule;
}

/** `{step, params?}`; a `trigger` key in settings is ignored on purpose (see the header). */
function validate(settings) {
  if (!isPlainObject(settings)) return ["settings"];
  const errors = [];
  if (typeof settings.step !== "string" || !STEP_KEY_RE.test(settings.step)) errors.push("step");
  if (settings.params !== undefined && !isPlainObject(settings.params)) errors.push("params");
  return errors;
}

/** Is this a string of at most `max` utf8 bytes? */
function withinBytes(value, max) {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= max;
}

/**
 * A step's own email as the run may carry it: `{html?, text?}` and NOTHING else.
 *
 * A step is bot-approved code, so its mail fields are untrusted the same way its sections are. The body
 * halves are carried as written (the send path sanitises and neutralises them); every other key is
 * dropped, so a step cannot name its own recipients or its own subject. Each half present must be a
 * string within its cap, and at least one of them must be non-empty: a body over the cap is refused
 * rather than truncated, because a cut tag is worse than none.
 *
 * @param {*} value the step's `output.email`
 * @returns {{html?: string, text?: string}|null} the body, or null when it is not one this may carry
 */
function emailOf(value) {
  if (!isPlainObject(value)) return null;
  if (value.html !== undefined && !withinBytes(value.html, MAX_EMAIL_HTML_BYTES)) return null;
  if (value.text !== undefined && !withinBytes(value.text, MAX_EMAIL_TEXT_BYTES)) return null;
  const out = {};
  if (value.html !== undefined) out.html = value.html;
  if (value.text !== undefined) out.text = value.text;
  const carries = (out.html !== undefined && out.html !== "")
    || (out.text !== undefined && out.text !== "");
  return carries ? out : null;
}

/** A string cut to at most `max` utf8 bytes, never in the middle of a character. */
function truncateBytes(text, max) {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= max) return text;
  const cut = buffer.subarray(0, max).toString("utf8");
  return cut.endsWith("\uFFFD") ? cut.slice(0, -1) : cut;
}

/**
 * A step's sections as the document may carry them: `custom`, no files, no chart claim, bounded, and
 * with every URL that the carried items do not name neutralised. See the header's A STEP'S SECTIONS.
 *
 * @param {*[]} sections the step's own list
 * @param {object[]} items the items the flow carried INTO this block (the only source of an allowed link)
 * @param {string} blockId
 * @returns {{type: string, blockId: string, markdown: string}[]}
 * @throws {Error} `bad_output` for a section that is not an object with a string `markdown`
 */
function sanitizeSections(sections, items, blockId) {
  const allowed = itemLinks(items);
  const out = [];
  for (const section of sections) {
    if (out.length >= MAX_CUSTOM_SECTIONS) break;
    if (!isPlainObject(section) || typeof section.markdown !== "string") throw fail("bad_output");
    const markdown = neutralizeLinks(
      truncateBytes(section.markdown, MAX_SECTION_BYTES),
      allowed,
      { demoteHeadings: true },
    );
    out.push({ type: "custom", blockId, markdown });
  }
  return out;
}

async function run(ctx, input) {
  const settings = isPlainObject(ctx.block?.settings) ? ctx.block.settings : {};
  const { runCustomStepForReport } = await loadCustomStep();
  // The step's own stored state: never written reads as null, and so does a run with no state reader.
  const storedState = typeof ctx.getState === "function" && ctx.blockId
    ? await ctx.getState(stepStateKey(ctx.blockId))
    : null;
  const answer = await runCustomStepForReport(ctx.db, ctx.deps ?? {}, {
    report: ctx.report,
    stepKey: settings.step,
    input,
    params: settings.params,
    // M8: the run row's own trigger, never a recipe's word.
    trigger: ctx.run == null ? undefined : ctx.run.trigger,
    // The executor's own claim, as the pair it is: the token and the function it minted for this run.
    // `custom-step.js` honours the pair and nothing else, and an unpaired half is not a pass.
    claimToken: ctx.extraStepClaimToken,
    claimExtraStep: ctx.extraStepClaim,
    state: storedState === undefined ? null : storedState,
  });
  if (answer == null || answer.ok !== true) {
    const message = typeof answer?.error === "string" && answer.error
      ? answer.error
      : (typeof answer?.code === "string" && answer.code ? answer.code : "custom_step_failed");
    return { sourceError: { message } };
  }
  const output = isPlainObject(answer.output) ? answer.output : {};
  const out = {};
  if (output.items !== undefined) {
    if (!Array.isArray(output.items) || !output.items.every(isPlainObject)) throw fail("bad_output");
    out.items = output.items.slice(0, MAX_CUSTOM_ITEMS);
    // A step's own items are marked BEFORE they leave this block: no allow-list in this run is built
    // from their URLs, including one a later block builds (untrusted-items.js).
    markUntrusted(out.items);
  }
  if (output.sections !== undefined) {
    if (!Array.isArray(output.sections)) throw fail("bad_output");
    // Only what the flow carried INTO this block may approve a link: an item this step produced is its
    // own claim about itself, so it is never part of this list.
    const carried = Array.isArray(input?.items) ? input.items : [];
    out.sections = sanitizeSections(output.sections, carried, ctx.blockId);
  }
  if (output.email !== undefined) {
    // A body only, and never a recipient or a subject: see emailOf and the header. A body this refuses
    // is not a failed run: the block says so in one advisory note and the run goes on without it.
    const email = emailOf(output.email);
    if (email) out.email = email;
    else out.warnings = [{ message: "custom_email_invalid" }];
  }
  // A step's own state, stored last so nothing above (a bad section throws) can leave a half-answer
  // behind. See the header's A STEP'S OWN STATE for when it is written.
  // Validated on EVERY trigger (so a preview shows the note), written only on a scheduled run.
  const scheduled = ctx.run != null && ctx.run.trigger === "schedule";
  if (output.state !== undefined) {
    if (checkedStateJson(output.state) === null) {
      out.warnings = [...(out.warnings ?? []), { message: "custom_state_invalid" }];
    } else if (scheduled && typeof ctx.writeStepState === "function") {
      ctx.writeStepState(output.state);
    }
  }
  return out;
}

export const customBlock = Object.freeze({
  type: "custom",
  kind: "custom",
  sourceBearing: true,
  validate,
  run,
});