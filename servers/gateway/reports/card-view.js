/**
 * The report card's one read: everything a report's card in a Perch chat draws, in one JSON object.
 *
 * WHAT THIS IS: the owner's view of one report in a chat, built from ONE owner-only call. The card is
 * drawn from this answer and from nothing else, so it carries the FULL settings of everything the card
 * offers to act on: a bot's pending free change with both sides' settings, and the head settings of
 * every draft source waiting for an OK. A card that showed a summary and applied something else would
 * put a one-tap approval over content the owner never saw.
 *
 * WHAT IT NEVER CARRIES: a seal, a nonce, a token or a secret. Every list here is one of the reports
 * modules' own views (approvals.js, steps.js, source-approvals.js, run.js), and each of those drops its
 * seals and nonces; the credential view names a keychain row and its rule, never a value. This module
 * reads no seal column and writes nothing at all: it is a reader, and it never writes a `report_state`
 * key.
 *
 * BOUNDS: at most 20 recipients, 20 steps, 20 hosts, 20 credential bindings and 40 changes, and a
 * settings object over 16 KB of JSON is replaced by `{_truncated: true}`, with its `settingsHash` kept
 * on a source entry and `truncated: true` added to the entry: a settings object too large to show is
 * one the card must not offer to approve either.
 *
 * `changes` is the head-against-sealed diff of a LIVE report, whatever `pending_free_change` says: a bot
 * can write a revision straight into bot-writable `crow.db` without setting any column, so the flag is
 * never what this read leans on. It compares the head revision with the revision the seal names and
 * carries each side's whole settings object so the owner reads exactly what the head holds — which is
 * both what a one-tap Apply would put under their approval and what an owner save would write over.
 * Three shapes of entry:
 *   - a block that was added, changed or removed, matched by block id (`blockId`, `type`, `kind`,
 *     `change`) with both sides' whole settings;
 *   - a RECIPE-LEVEL key that differs (`blockId: null`, `type: "recipe"`), one entry per top-level key
 *     other than `blocks` (`emptyText` and anything a later save adds), each side's value written as a
 *     one-key object so the card prints it with the same `key: value` lines it prints settings with;
 *   - a reordering of the block ids the two revisions have in common (`blockId: null`,
 *     `type: "order"`), with each side's id order under `{order: [ids]}`.
 * When either revision cannot be read or parsed, `changes` is empty and the answer also carries
 * `changesUnreadable: true`, so the card can say so rather than offer Apply on a diff it cannot show.
 *
 * WHAT AN APPLY IS BOUND TO: `computeReportChanges` answers the WHOLE diff, the head revision it was
 * computed from and `changesHash`, a sha256 over the canonical JSON of every entry (each side's
 * settings) plus both revisions AND both revisions' own stored `recipe_hash`. The hashes are folded in
 * on purpose: a save can differ in something no entry spells out, and a difference the card does not
 * show must still move the digest. `POST /:id/apply` recomputes that diff and refuses unless the
 * caller sends back exactly this `headRev` and `changesHash`, so a tap applies what the card showed
 * and never a save that landed after it. The card lists at most 40 entries: when the diff has more,
 * or one entry's settings is over the 16 KB bound, it also carries `changesTruncated: true`, and Apply
 * is refused on it, because the hash is always the digest of the full diff and never of the cut list.
 *
 * `deps` is the approvals seam the routes already build (loadSeed, registry, getSchedule) plus one
 * optional reader:
 *   - `getAccount(db, accountId)`: the Crow Mail account row a report's sender names. The default is
 *     mail/store/accounts.js's own reader.
 *
 * THE DIFF ITSELF LIVES IN `recipe-diff.js`, not here: the owner's save gate in approvals.js decides on
 * the same diff, and this module imports approvals (so the diff could not live here and be read from
 * there without a cycle). `computeReportChanges` below is this module's own gate over it.
 */
import { isLive, listRecipients, liveSetFor } from "./approvals.js";
import { getAccount } from "../mail/store/accounts.js";
import { listRuns } from "./run.js";
import { boundedSettings, blocksById, changesHashOf, recipeDiffOf, revisionOf, text } from "./recipe-diff.js";
import { listDraftSources } from "./source-approvals.js";
import { HOST_APPROVAL_LINE, listCredentials, listHosts, listStepsForPage, stepDiff } from "./steps.js";
import { getState } from "./store.js";

/** Re-exported: a reader of a card's digest has always found it here, and the diff module is the one
 *  place it is computed. */
export { changesHashOf };

/** How many rows of each list a card carries. The diff's own cap (`MAX_CHANGES`) is the diff module's. */
const MAX_RECIPIENTS = 20;
const MAX_STEPS = 20;
const MAX_HOSTS = 20;
const MAX_CREDENTIALS = 20;

/** The two recipient states the card shows: a person the owner has to decide about, and one decided. */
const VISIBLE_RECIPIENT_STATES = Object.freeze(["proposed", "approved"]);

/** The one state a step, a host or a credential binding is listed in. */
const PROPOSED = "proposed";

/** The `report_state` key a proposed schedule lives under (`{cron, tz}`). */
const SCHEDULE_PROPOSAL_KEY = "schedule_proposal";

/** How many runs the preview lookup reads through (`listRuns`' own page is smaller). */
const PREVIEW_RUN_PAGE = 200;

/** The account transport word that makes a sender a reports-only Google account. */
const GOOGLE_REPORTS_TRANSPORT = "gmail_api";

/* --------------------------------------------------------------------- recipe blocks */

/** The blocks of one saved revision, or null when the revision cannot be read as a recipe. */
async function blocksOf(db, reportId, rev) {
  const revision = await revisionOf(db, reportId, rev);
  return revision == null ? null : revision.blocks;
}

/* -------------------------------------------------------------------------- the parts */

/** The sender account a report names, or null when it names none (or the row cannot be read). */
async function senderOf(db, deps, report) {
  const accountId = text(report?.sender_account_id);
  if (!accountId) return null;
  const reader = typeof deps?.getAccount === "function" ? deps.getAccount : getAccount;
  let account = null;
  try {
    account = await reader(db, accountId);
  } catch {
    account = null;
  }
  if (account == null || typeof account !== "object") return null;
  const address = text(account.address);
  if (!address) return null;
  return {
    accountId,
    address,
    // The column a reports-only Google account is marked with may not exist on this schema: a row that
    // carries no transport is an ordinary Crow Mail account.
    kind: account.transport === GOOGLE_REPORTS_TRANSPORT ? "google_reports" : "crow_mail",
  };
}

/**
 * The report's own enabled schedule row, as the live set reads it: `deps.getSchedule` when the caller
 * injected one, otherwise the live set's own resolved `cron`/`tz`. Null when the report has no enabled
 * schedule (or none that resolves).
 */
async function scheduleOf(db, deps, report) {
  try {
    if (typeof deps?.getSchedule === "function") {
      const row = await deps.getSchedule(db, report);
      const cron = row == null ? "" : text(row.cron).trim();
      if (!cron) return null;
      return { cron, tz: text(row.tz) };
    }
    const live = await liveSetFor(db, deps, report);
    if (!text(live.cron)) return null;
    return { cron: text(live.cron), tz: text(live.tz) };
  } catch {
    return null;
  }
}

/** The `{cron, tz}` a bot proposed, or null. Only the two strings are read out of the state value. */
async function scheduleProposalOf(db, reportId) {
  let value;
  try {
    value = await getState(db, reportId, SCHEDULE_PROPOSAL_KEY);
  } catch {
    return null;
  }
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const cron = typeof value.cron === "string" ? value.cron : "";
  if (!cron) return null;
  return { cron, tz: typeof value.tz === "string" ? value.tz : "" };
}

/**
 * The newest preview run of this report, and whether it is of the head revision: `current` is true
 * only when that run finished `ok` or `empty` at the revision the report holds now.
 */
async function previewOf(db, reportId, headRev) {
  let runs = [];
  try {
    runs = await listRuns(db, reportId, { limit: PREVIEW_RUN_PAGE });
  } catch {
    return null;
  }
  const run = runs.find((row) => row != null && row.trigger === "preview");
  if (!run) return null;
  const recipeRev = run.recipeRev == null ? null : Number(run.recipeRev);
  const finished = run.status === "ok" || run.status === "empty";
  return {
    runId: run.id,
    status: run.status,
    recipeRev: Number.isFinite(recipeRev) ? recipeRev : null,
    current: finished && recipeRev === headRev,
  };
}

/**
 * The head revision's source-shaped blocks whose source approval does not hold, each with its FULL
 * head settings: what the card's "Approve source" tap is about.
 */
async function sourcesOf(db, deps, report) {
  let listed;
  try {
    listed = await listDraftSources(db, deps, report.id);
  } catch {
    return [];
  }
  const waiting = listed.filter((row) => row != null && row.approved !== true);
  if (!waiting.length) return [];
  const byId = blocksById(await blocksOf(db, report.id, Number(report.recipe_rev)) ?? []);
  const out = [];
  for (const row of waiting) {
    const block = byId.get(row.blockId);
    if (block == null) continue;
    const { value, truncated } = boundedSettings(block.settings);
    const entry = {
      blockId: row.blockId,
      type: text(row.type),
      settingsHash: row.settingsHash == null ? null : text(row.settingsHash),
      settings: value,
    };
    if (truncated) entry.truncated = true;
    out.push(entry);
  }
  return out;
}

/** The people the owner has been asked about, or has approved, on this report. */
async function recipientsOf(db, deps, report) {
  let rows;
  try {
    rows = await listRecipients(db, report.id, deps);
  } catch {
    return [];
  }
  const out = [];
  for (const row of rows) {
    if (row == null || !VISIBLE_RECIPIENT_STATES.includes(row.state)) continue;
    out.push({
      id: text(row.id),
      address: text(row.address),
      displayName: row.displayName == null ? null : text(row.displayName),
      commentTier: row.commentTier == null ? null : text(row.commentTier),
      state: row.state,
      proposedBy: text(row.proposedBy),
    });
    if (out.length >= MAX_RECIPIENTS) break;
  }
  return out;
}

/** One step's files as the card carries them: the per-file line diff of the proposal. */
function diffFilesOf(diff) {
  const files = Array.isArray(diff?.files) ? diff.files : [];
  return files.map((file) => ({
    path: text(file?.path),
    status: text(file?.status),
    added: Number(file?.added) || 0,
    removed: Number(file?.removed) || 0,
    lines: (Array.isArray(file?.lines) ? file.lines : []).map((line) => ({
      op: text(line?.op),
      text: text(line?.text),
    })),
  }));
}

/** Every step key whose newest revision is still waiting for the owner, with its diff. */
async function stepsOf(db, deps, report) {
  let rows;
  try {
    rows = await listStepsForPage(db, report.id, deps);
  } catch {
    return [];
  }
  const out = [];
  for (const row of rows) {
    if (row == null || row.state !== PROPOSED) continue;
    if (out.length >= MAX_STEPS) break;
    let files = [];
    try {
      files = diffFilesOf(await stepDiff(db, report.id, row.stepKey, row.rev));
    } catch {
      files = [];
    }
    out.push({
      stepKey: text(row.stepKey),
      rev: Number(row.rev),
      language: text(row.language),
      entry: text(row.entry),
      bundleHash: row.bundleHash == null ? null : text(row.bundleHash),
      proposedBy: text(row.proposedBy),
      files,
    });
  }
  return out;
}

/** The sites waiting for an OK, each with the sentence the owner is shown beside the tap. */
async function hostsOf(db, deps, report) {
  let rows;
  try {
    rows = await listHosts(db, report.id, deps);
  } catch {
    return [];
  }
  const out = [];
  for (const row of rows) {
    if (row == null || row.state !== PROPOSED) continue;
    out.push({ host: text(row.host), notice: HOST_APPROVAL_LINE });
    if (out.length >= MAX_HOSTS) break;
  }
  return out;
}

/** The credential bindings waiting for an OK: the keychain reference and the rule, never a secret. */
async function credentialsOf(db, deps, report) {
  let rows;
  try {
    rows = await listCredentials(db, report.id, deps);
  } catch {
    return [];
  }
  const out = [];
  for (const row of rows) {
    if (row == null || row.state !== PROPOSED) continue;
    out.push({
      host: text(row.host),
      connectionUuid: text(row.connectionUuid),
      injectHash: row.injectHash == null ? null : text(row.injectHash),
      inject: row.inject == null ? null : row.inject,
    });
    if (out.length >= MAX_CREDENTIALS) break;
  }
  return out;
}

/**
 * One report's pending change: the WHOLE diff between its head revision and the revision its live seal
 * names (blocks, recipe-level keys and the block order), the digest over that diff, and whether it is a
 * diff a card can carry.
 *
 * THE ONE DIFF, for every reader that has to decide on it: the same `recipeDiffOf` the owner save's gate
 * and the Apply route ask (`recipe-diff.js`), computed from the head and the sealed revision ONLY. It is
 * deliberately NOT gated on `pending_free_change`: a bot can write a revision straight into bot-writable
 * `crow.db` without setting any column, and the page must still show the change and hand the owner the
 * digest the save gate will check.
 *
 * A report with nothing sealed (a draft, or one whose `live_rev` is unset) has no revision to compare with,
 * so its diff is empty and nothing is pending: there is nothing to review and no save to hold back.
 *
 * `unreadable` means either revision could not be read or parsed: there is no diff to show, and Apply
 * is refused on it. `truncated` means the diff has more entries than a card lists, or one entry's
 * settings is larger than the bound: the card lists what fits and Apply is refused, because
 * `changesHash` is the digest of the whole diff and never of the list a card shows.
 *
 * @param {object} db
 * @param {object} report a `reports` row
 * @param {object} [deps] the approvals seam (`registry`, and whatever `isLive` reads)
 * @param {boolean|null} [live] the report's liveness as `isLive` answered it, when the caller has it
 * @returns {Promise<{changes: Array<object>, truncated: boolean, unreadable: boolean, headRev: number,
 *   changesHash: string}>}
 */
export async function computeReportChanges(db, report, deps = null, live = null) {
  const headNumber = Number(report?.recipe_rev);
  const liveNumber = report?.live_rev == null ? null : Number(report.live_rev);
  const headRev = Number.isFinite(headNumber) ? headNumber : 0;
  const liveRev = Number.isFinite(liveNumber) ? liveNumber : null;
  const empty = (unreadable) => ({
    changes: [],
    truncated: false,
    unreadable,
    headRev,
    changesHash: changesHashOf(headRev, liveRev, []),
  });
  // Nothing is sealed, so there is nothing the head could have moved away from.
  if (!Number.isInteger(liveRev) || liveRev < 1) return empty(false);
  const reportIsLive = live == null ? await isLive(db, deps, report) : live === true;
  if (!reportIsLive) return empty(false);
  return recipeDiffOf(db, report, deps == null ? undefined : deps.registry);
}

/* --------------------------------------------------------------------------- the card */

/**
 * The whole card for one report, from one read.
 *
 * @param {object} db
 * @param {object} [deps] the approvals seam; `getAccount` may be injected
 * @param {object} report a `reports` row
 * @returns {Promise<object>} the card, JSON-safe, with no seal, nonce, token or secret in it
 */
export async function buildReportCardView(db, deps, report) {
  if (report == null || typeof report !== "object" || !text(report.id)) {
    const err = new Error("not_found");
    err.code = "not_found";
    throw err;
  }
  const headRev = Number(report.recipe_rev);
  const liveRev = report.live_rev == null ? null : Number(report.live_rev);
  const live = await isLive(db, deps, report);
  const card = {
    report: {
      id: text(report.id),
      title: text(report.title),
      status: text(report.status),
      live,
      pauseReason: report.pause_reason == null ? null : text(report.pause_reason),
      recipeRev: Number.isFinite(headRev) ? headRev : 0,
      liveRev: Number.isFinite(liveRev) ? liveRev : null,
      pendingFreeChange: Number(report.pending_free_change) === 1,
      deliveryMode: text(report.delivery_mode),
    },
    sender: await senderOf(db, deps, report),
    schedule: await scheduleOf(db, deps, report),
    scheduleProposal: await scheduleProposalOf(db, report.id),
    preview: await previewOf(db, report.id, Number.isFinite(headRev) ? headRev : 0),
    changes: [],
    sources: await sourcesOf(db, deps, report),
    recipients: await recipientsOf(db, deps, report),
    steps: await stepsOf(db, deps, report),
    hosts: await hostsOf(db, deps, report),
    credentials: await credentialsOf(db, deps, report),
  };
  const change = await computeReportChanges(db, report, deps, live);
  card.changes = change.changes;
  card.headRev = change.headRev;
  card.changesHash = change.changesHash;
  if (change.unreadable) card.changesUnreadable = true;
  if (change.truncated) card.changesTruncated = true;
  return card;
}

export default buildReportCardView;