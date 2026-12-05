/**
 * Crow Tax — the upload-and-confirm import flow, shared by the panel and the MCP tools.
 *
 * Three steps, always in this order:
 *   1. previewImport  reads a file or a typed 1099 entry and works out what saving it would do,
 *                     by running the ledger's own store in dry-run mode. It WRITES NOTHING: the
 *                     parsed rows wait in memory under a preview number, for 30 minutes.
 *   2. confirmImport  saves what the preview showed (plus the choices the person made on it).
 *   3. cancelImport   throws the preview away. Nothing was ever written, so nothing is undone.
 *
 * Everything a person is shown is built here as plain sentences (`review`), so the panel and
 * the tools say the same words and neither prints a record as it is stored.
 *
 * Household and owner checks: every entry point names a household (or a return, whose own
 * household is used) and refuses an account that is not that household's, an owner that is
 * not the account's, and a preview that belongs to another household.
 *
 * Whose rows these are: the account the file is imported into. Held rows are not stored
 * anywhere (a held row is a row Crow chose NOT to write); they are shown with a choice on the
 * review screen, and a row the person leaves alone stays out of the ledger.
 */
import { randomBytes, randomUUID } from "node:crypto";

import { DEFAULT_HOUSEHOLD, LedgerValidationError, validateRecord } from "../engine/ledger-schema.js";
import { ImportRefusedError } from "../engine/importers/common.js";
import { importCoinbaseEngineFills } from "../engine/importers/coinbase-engine-fills.js";
import { importCoinbaseHistory } from "../engine/importers/coinbase-history.js";
import { tradeKeyOf } from "../engine/importers/duplicates.js";
import {
  ingest1099Pdf, parse1099B, parse1099DA, parse1099Summary, parse1099Text,
} from "../engine/ingest/form1099-b-da.js";
import { openReturnResult, readVerifiedReturn } from "./at-rest.js";
import {
  addHeldRecords, getRecord, ledgerDigest, ledgerFingerprint, planThenWrite, readLedger, recalculateNeeded,
  moveAnswer, setLotBasis, storeImportedRecords, upsertKeepingBasis, upsertRecord,
} from "./ledger-db.js";

/* ------------------------------------------------------------------ plain words */

/** What a person sees for each kind of file or entry, in the order the page lists them. */
export const SOURCE_LABELS = Object.freeze({
  "coinbase-history": "Coinbase transaction history (a CSV file)",
  "coinbase-fills": "Coinbase trading-engine fills (a CSV file)",
  "1099-b": "Form 1099-B (type in the boxes)",
  "1099-da": "Form 1099-DA (type in the boxes)",
  "1099-summary": "Form 1099 box totals (type in the totals)",
  "1099-statement": "Form 1099 statement (a PDF, or its text pasted in)",
});

const TYPE_TEXT = Object.freeze({
  taxable: "Regular (taxable) account",
  ira: "Retirement (IRA)",
  roth_ira: "Retirement (Roth IRA)",
  employer_plan: "Retirement (employer plan)",
});
const OWNER_TEXT = Object.freeze({ taxpayer: "Taxpayer", spouse: "Spouse", joint: "Joint" });
const OWNER_WORD = Object.freeze({ taxpayer: "taxpayer", spouse: "spouse", joint: "joint owners" });

export const typeText = (type) => TYPE_TEXT[type] ?? "Account";
export const ownerText = (owner) => OWNER_TEXT[owner] ?? "Taxpayer";

/** The choices a person has on a held row, as the words on the screen. */
export const HELD_OPTIONS = Object.freeze({
  add_anyway: "Add it anyway",
  add_separate: "Add as a separate sale",
  correction: "This corrects an earlier entry",
  move: "Move it here",
  leave: "Leave it where it is",
  skip: "Leave it out",
});
/** The ways to settle a Send or a Receive, as the words on the screen. */
export const CLASSIFY_OPTIONS = Object.freeze({
  self_transfer: "Move between my own accounts",
  spend: "I spent it (a purchase or a payment)",
  gift: "It was a gift to me",
  unknown_basis: "Cost not known yet",
  skip: "Decide later",
});

const money = (value) => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const unitsText = (value) => String(Number(Number(value).toFixed(8)));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

/** One stored or staged record as a sentence. Never the record itself. */
export function describeRecord(kind, record, { accountNames = new Map() } = {}) {
  const asset = record.asset ?? record.description ?? "an asset";
  const amountOf = (value, missing) => (isNumber(value) ? ` for ${money(value)}` : ` (${missing})`);
  let text;
  if (kind === "lots") {
    const what = `${unitsText(record.units)} ${asset}`;
    const date = record.acquiredAt;
    switch (record.acquisitionType) {
      case "reward":
      case "airdrop":
        text = `Received ${what} as a reward on ${date}${isNumber(record.cost) ? `, worth ${money(record.cost)}` : ""}`;
        break;
      case "gift":
        text = `Received ${what} as a gift on ${date}`;
        break;
      case "inheritance":
        text = `Inherited ${what} on ${date}`;
        break;
      case "transfer_in":
        text = `Received ${what} on ${date}${isNumber(record.cost) ? ` for ${money(record.cost)}` : ""}`;
        break;
      default:
        text = `Bought ${what} on ${date}${amountOf(record.cost, "cost not known yet")}`;
    }
  } else if (kind === "dispositions") {
    if (record.isSummary === true) {
      const year = String(record.disposedAt ?? "").slice(0, 4);
      const box = record.form8949Code ?? "";
      text = `Box ${box} total for ${year}: ${isNumber(record.proceeds) ? `proceeds of ${money(record.proceeds)}` : "proceeds not given"}`
        + `${record.transactions ? ` (${plural(record.transactions, "sale", "sales")})` : ""}`;
    } else {
      const what = `${isNumber(record.units) ? `${unitsText(record.units)} ` : ""}${asset}`;
      const verb = { crypto_to_crypto: "Swapped", spend: "Spent", fee_payment: "Paid a fee with", stablecoin_redemption: "Redeemed" }[record.type] ?? "Sold";
      text = `${verb} ${what} on ${record.disposedAt}${amountOf(record.proceeds, "the amount is not on the file")}`;
      if (record.reportedForm && record.reportedForm !== "none") {
        text += ` (reported on Form ${record.reportedForm}${record.box && record.box !== "unknown" ? `, box ${record.box}` : ""})`;
      }
    }
  } else if (kind === "income_items") {
    const label = { staking: "Staking income", reward: "Reward income", interest: "Interest", dividend: "Dividend" }[record.kind] ?? "Income";
    text = `${label}${record.asset ? ` in ${record.asset}` : ""} of ${money(record.amount)} on ${record.receivedAt}`;
  } else if (kind === "transfers") {
    const from = accountNames.get(record.fromAccountId) ?? "one of your accounts";
    const to = accountNames.get(record.toAccountId) ?? "another of your accounts";
    text = `Moved ${unitsText(record.units)} ${record.asset} from ${from} to ${to} on ${record.transferredAt}`;
  } else {
    text = "A record";
  }
  if (record.corrected === true) text += ". This corrects an earlier entry";
  return text;
}

/** The plain sentence for an importer note that is written as a code. */
const plainReason = (reason) => (reason === "proceeds_missing" ? "the proceeds of this sale are not on the file" : String(reason));

/* ------------------------------------------------------------------ the checks */

const refuse = (message) => ({ ok: false, message });

/**
 * The household a request is about. A return names its own household; a household named
 * beside it has to be the same one. Without a return, the household has to be named (or the
 * caller says the default one is fine, as the panel does on a single-user install).
 *
 * A return's household comes from the row's own seal (`readVerifiedReturn`, `keyring`), never
 * from the column: a household moved by hand would otherwise read another household's ledger.
 * With no keyring in hand a sealed row cannot be checked and the request is refused.
 */
export async function resolveHousehold(db, { returnId, householdId, allowDefault = false, keyring = null } = {}) {
  const asked = householdId === undefined || householdId === null || String(householdId).trim() === "" ? null : String(householdId).trim();
  if (returnId) {
    const verified = await readVerifiedReturn(db, keyring, returnId);
    if (!verified) return refuse(`Return ${returnId} not found.`);
    const own = verified.householdId;
    if (asked && asked !== own) {
      return refuse("That return belongs to a different household than the one you named, so nothing was done.");
    }
    return { ok: true, householdId: own };
  }
  if (asked) return { ok: true, householdId: asked };
  if (allowDefault) return { ok: true, householdId: DEFAULT_HOUSEHOLD };
  return refuse("Tell me which household this is for: give a return number (its household is used) or the household's name.");
}

/**
 * An account named by its id, or by its name when no id matches (a chat names accounts in
 * words). Returns { account } or { problem } in words: a name two accounts share (say, one for
 * each owner) is never guessed. `owner`, when given, settles it.
 */
function accountRef(accounts, ref, owner) {
  const text = String(ref ?? "").trim();
  const byId = accounts.find((a) => a.id === text);
  if (byId) return { account: byId };
  const named = accounts.filter((a) => text !== "" && String(a.name).trim().toLowerCase() === text.toLowerCase());
  const narrowed = owner ? named.filter((a) => a.owner === owner) : named;
  if (narrowed.length > 1) {
    return { problem: `More than one account is called "${named[0].name}". Say whose it is (taxpayer, spouse or joint), or use the account's own number.` };
  }
  return { account: narrowed[0] ?? named[0] ?? null };
}

/** The account must be one of this household's, and, when an owner is named, that owner's. */
async function checkAccount(db, keyring, householdId, accountId, owner) {
  const own = (await readLedger(db, keyring, { householdId })).accounts;
  const found = accountRef(own, accountId, owner);
  if (found.problem) return refuse(`${found.problem} Nothing was imported.`);
  const account = found.account;
  if (!account) {
    return refuse("That account is not one of this household's accounts, so nothing was imported.");
  }
  if (owner !== undefined && owner !== null && owner !== "" && account.owner !== owner) {
    return refuse(`That account belongs to the ${OWNER_WORD[account.owner] ?? account.owner}, not the ${OWNER_WORD[owner] ?? owner}, so nothing was imported.`);
  }
  return { ok: true, account };
}

/* --------------------------------------------------------------------- accounts */

/** Add an account (a regular one, an IRA, a spouse's) to a household. */
export async function addAccount(db, keyring, { householdId, name, accountType, owner, custodian, closed = false } = {}) {
  try {
    const existing = await readLedger(db, keyring, { householdId });
    const taken = existing.accounts.find((a) => String(a.name).trim().toLowerCase() === String(name ?? "").trim().toLowerCase() && a.owner === owner);
    if (taken) return refuse(`This household already has an account called "${taken.name}" for the ${OWNER_WORD[owner] ?? owner}, so nothing was added.`);
    const made = await upsertRecord(db, keyring, "accounts", {
      householdId, source: "manual-entry", sourceRowId: `account-${randomUUID()}`,
      name, accountType, owner, ...(custodian ? { custodian } : {}), closed: closed === true,
    });
    return { ok: true, id: made.id, message: `Added the account "${name}" (${typeText(accountType)}, ${ownerText(owner)}).` };
  } catch (err) {
    if (err instanceof LedgerValidationError) return refuse(`${err.message} Nothing was added.`);
    throw err;
  }
}

/* ----------------------------------------------------------------------- staging */

const STAGE_MINUTES = 30;
const STAGE_MAX = 25;
const STAGE_PER_HOUSEHOLD = 5;
/** previews waiting for a confirm: previewId → what was parsed. In memory only. */
const staged = new Map();

function stage(entry) {
  const now = Date.now();
  for (const [id, item] of staged) if (now - item.createdAt > STAGE_MINUTES * 60_000) staged.delete(id);
  // A busy household drops its own oldest previews, never another household's.
  const mine = [...staged].filter(([, item]) => item.householdId === entry.householdId);
  for (const [id] of mine.slice(0, Math.max(0, mine.length - STAGE_PER_HOUSEHOLD + 1))) staged.delete(id);
  while (staged.size >= STAGE_MAX) staged.delete(staged.keys().next().value);
  const id = randomBytes(16).toString("hex");
  staged.set(id, { ...entry, createdAt: now });
  return id;
}

/** The review of a preview that is still waiting (for the page to draw), or null. */
export function stagedReview(importId, householdId) {
  const waiting = staged.get(String(importId ?? ""));
  if (!waiting || (householdId && waiting.householdId !== householdId)) return null;
  return waiting.review;
}

/** The newest preview a household has waiting, so the page never needs the number in its address. */
export function latestPreview(householdId) {
  const mine = [...staged].filter(([, item]) => item.householdId === householdId);
  const last = mine[mine.length - 1];
  return last ? { importId: last[0], review: last[1].review } : null;
}

/** Throw a waiting preview away. Nothing was written, so there is nothing to undo. */
export async function cancelImport(importId, householdId) {
  const waiting = staged.get(String(importId ?? ""));
  if (waiting && householdId && String(householdId) !== waiting.householdId) {
    return refuse("That preview belongs to a different household, so nothing was changed.");
  }
  staged.delete(String(importId ?? ""));
  return { ok: true, message: waiting ? "Cancelled. Nothing was saved." : "That preview was already gone. Nothing was saved." };
}

const recordKey = (kind, record) => `${kind}|${record.source}|${record.sourceRowId}`;

/* ------------------------------------------------------------------------ parsing */

const normalizeSource = (source) => String(source ?? "").trim().toLowerCase().replace(/_/g, "-");

const NOTHING_GIVEN = "There is nothing to read yet: choose a file, or fill in the form. Nothing was imported.";

/** Run the right reader. Returns the importer's result; throws ImportRefusedError in plain words. */
async function parse(source, { text, entry, pdf, corrected, accountId, existing }) {
  switch (source) {
    case "coinbase-history":
      if (!text) throw new ImportRefusedError(NOTHING_GIVEN);
      return importCoinbaseHistory(text, { accountId });
    case "coinbase-fills":
      if (!text) throw new ImportRefusedError(NOTHING_GIVEN);
      return importCoinbaseEngineFills(text, { accountId });
    case "1099-b":
    case "1099-da":
    case "1099-summary": {
      if (!entry || typeof entry !== "object") throw new ImportRefusedError(NOTHING_GIVEN);
      const marked = corrected ? { ...entry, corrected: true } : entry;
      if (source === "1099-summary") return parse1099Summary(marked, { accountId, existing });
      return (source === "1099-b" ? parse1099B : parse1099DA)(marked, { accountId, existing });
    }
    case "1099-statement": {
      let result;
      if (pdf) result = await ingest1099Pdf(pdf, { accountId, existing });
      else if (text) result = parse1099Text(text, { accountId, existing });
      else throw new ImportRefusedError(NOTHING_GIVEN);
      if (result.refused) throw new ImportRefusedError(result.message);
      // The statement readers take no CORRECTED option: the mark goes on each row here.
      if (corrected) for (const entryRow of result.records) entryRow.record.corrected = true;
      return result;
    }
    default:
      throw new ImportRefusedError("Crow does not know that kind of file. Choose one from the list. Nothing was imported.");
  }
}

/** Whether a row handed back for classification is one a person can classify. */
function classifiable(row) {
  return /^(send|receive|deposit|withdrawal)$/i.test(String(row.type ?? ""))
    && typeof row.date === "string" && typeof row.asset === "string" && row.asset !== ""
    && isNumber(row.units) && row.units > 0 && (row.direction === "in" || row.direction === "out");
}

const classifyRowText = (row) => `${row.direction === "out" ? "Sent" : "Received"} ${unitsText(row.units)} ${row.asset} on ${row.date}`
  + `${isNumber(row.value) ? ` (about ${money(Math.abs(row.value))})` : ""}`;

/* ------------------------------------------------------------------------ preview */

/**
 * Read a file or an entry and say what saving it would do. Writes nothing.
 *
 * @param {object} p
 * @param {string} p.householdId   the household (already resolved by the caller)
 * @param {string} p.accountId     the account every row is filed under
 * @param {string} p.source        one of SOURCE_LABELS (dashes or underscores)
 * @param {string} [p.text]        CSV or pasted statement text
 * @param {object} [p.entry]       a typed 1099 entry (guided entry by box)
 * @param {Buffer} [p.pdf]         a statement PDF
 * @param {boolean} [p.corrected]  "this corrects an earlier entry" (1099 sources)
 * @param {string} [p.owner]       whose account this should be (checked against the account)
 */
export async function previewImport(db, keyring, { householdId, accountId, source, text, entry, pdf, corrected = false, owner } = {}) {
  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  const checked = await checkAccount(db, keyring, household, accountId, owner);
  if (!checked.ok) return checked;
  accountId = checked.account.id;
  const kindOfFile = normalizeSource(source);
  if (!SOURCE_LABELS[kindOfFile]) return refuse("Crow does not know that kind of file. Choose one from the list. Nothing was imported.");

  const fingerprint = await ledgerFingerprint(db, household);
  const ledger = await readLedger(db, keyring, { householdId: household });
  let result;
  try {
    result = await parse(kindOfFile, { text, entry, pdf, corrected, accountId, existing: ledger.dispositions });
  } catch (err) {
    if (err instanceof ImportRefusedError) return refuse(err.message);
    throw err;
  }

  // A row the ledger would refuse is set aside here, in words, so the save itself cannot fail half way.
  const notes = [];
  const records = [];
  for (const item of result.records) {
    try {
      validateRecord(item.kind, item.record);
      records.push(item);
    } catch (err) {
      if (!(err instanceof LedgerValidationError)) throw err;
      notes.push({ text: `${describeRecord(item.kind, item.record)} could not be read: ${err.message} It was left out.` });
    }
  }
  // A saved row this file would move to another account is listed, and left alone unless the person says so.
  const accountNamesById = new Map(ledger.accounts.map((a) => [a.id, a.name]));
  const FIELD_OF = { lots: "lots", dispositions: "dispositions", income_items: "incomeItems" };
  const movedItems = new Map();
  const movedAnswers = new Map();
  const planned = [];
  for (const item of records) {
    const stored = ledger[FIELD_OF[item.kind]]?.find((row) => row.source === item.record.source && String(row.sourceRowId) === String(item.record.sourceRowId));
    if (stored?.accountId && item.record.accountId && stored.accountId !== item.record.accountId) movedItems.set(recordKey(item.kind, item.record), { item, stored });
    else planned.push(item);
  }
  const byKey = new Map(records.map((item) => [recordKey(item.kind, item.record), item]));

  const plan = await storeImportedRecords(db, keyring, { householdId: household, records: planned, dryRun: true });
  const accountNames = new Map(ledger.accounts.map((a) => [a.id, a.name]));
  const textOf = (kind, key) => describeRecord(kind, byKey.get(key)?.record ?? {}, { accountNames });

  const willWrite = plan.written.map((w) => {
    const key = `${w.kind}|${w.source}|${w.sourceRowId}`;
    const item = byKey.get(key);
    return { key, kind: w.kind, isNew: w.created === true, text: item ? describeRecord(w.kind, item.record, { accountNames }) : "A record" };
  });

  const keptBasis = plan.keptBasis.map((k) => ({
    text: `Crow keeps the cost you typed for the ${unitsText(k.units)} ${k.asset} bought on ${k.acquiredAt}: ${money(k.yourCost)} `
      + `(the file says ${isNumber(k.fileCost) ? money(k.fileCost) : "nothing about the cost"}).`,
  }));
  const keptKeys = new Set(plan.keptBasis.map((k) => `lots|${k.source}|${k.sourceRowId}`));

  const heldPerTrade = new Map();
  for (const d of plan.duplicates) {
    const trade = byKey.get(`${d.kind}|${d.source}|${d.sourceRowId}`);
    if (trade) heldPerTrade.set(tradeKeyOf(trade.record), (heldPerTrade.get(tradeKeyOf(trade.record)) ?? 0) + 1);
  }
  const duplicates = plan.duplicates.map((d) => {
    const key = `${d.kind}|${d.source}|${d.sourceRowId}`;
    const parts = heldPerTrade.get(tradeKeyOf(byKey.get(key)?.record ?? {})) ?? 1;
    const correction = d.matchedSource === d.source && d.matchedSourceRowId === d.sourceRowId;
    const options = correction
      ? ["correction", "add_separate", "skip"]
      : ["add_anyway", "add_separate", "skip"];
    return {
      key, text: `${textOf(d.kind, key)}${parts > 1 && !correction ? ` (one of ${parts} parts of a trade: adding it adds the whole trade)` : ""}`,
      reason: d.reason, isCorrection: correction,
      options: options.map((value) => ({ value, label: HELD_OPTIONS[value] })),
    };
  });
  const moved = [...movedItems].map(([key, { item, stored }]) => ({
    key, text: describeRecord(item.kind, item.record, { accountNames }),
    reason: `Already saved under "${accountNamesById.get(stored.accountId) ?? "another account"}". Importing this file here would move it to "${accountNamesById.get(item.record.accountId) ?? "this account"}".`,
    options: ["leave", "move"].map((value) => ({ value, label: HELD_OPTIONS[value] })),
  }));
  const alreadyStored = plan.alreadyStored.map((a) => {
    const key = `${a.kind}|${a.source}|${a.sourceRowId}`;
    return {
      key, text: textOf(a.kind, key), reason: a.reason,
      options: ["skip", "add_separate"].map((value) => ({ value, label: HELD_OPTIONS[value] })),
    };
  });
  const replaced = plan.replaced.map((r) => ({
    key: `${r.kind}|${r.source}|${r.sourceRowId}`,
    text: textOf(r.kind, `${r.kind}|${r.source}|${r.sourceRowId}`),
    reason: r.reason,
  }));

  // Rows that make no tax figure on their own wait for the person's say-so.
  const classifyRows = new Map();
  const needsClassification = [];
  // A row the person already answered (its answer is stored under the row's own id) is not asked again.
  // The answers are kept per account, so the same file imported into another account asks again.
  const answered = new Set([...ledger.lots, ...ledger.dispositions, ...ledger.transfers]
    .filter((r) => String(r.sourceRowId).endsWith(`:class@${accountId}`)).map((r) => `${r.source}|${r.sourceRowId}`));
  const alreadyAnswered = [];
  // An answer given under another account for the same row: listed, with a choice, not asked again.
  const answeredElsewhere = new Map();
  for (const kind of ["lots", "dispositions", "transfers"]) {
    for (const r of ledger[kind]) {
      const found = /^(.*):class@(.+)$/.exec(String(r.sourceRowId));
      if (found && found[2] !== accountId && r.source === result.source) answeredElsewhere.set(found[1], { kind, stored: r, fromAccountId: found[2] });
    }
  }
  for (const row of result.needsClassification) {
    const elsewhere = answeredElsewhere.get(String(row.sourceRowId));
    if (elsewhere && !answered.has(`${result.source}|${classAnswerId(row, accountId)}`) && classifiable(row)) {
      const key = `answer|${elsewhere.kind}|${elsewhere.stored.source}|${elsewhere.stored.sourceRowId}`;
      movedAnswers.set(key, { ...elsewhere, newSourceRowId: classAnswerId(row, accountId), toAccountId: accountId });
      moved.push({
        key, text: `${classifyRowText(row)} (you answered this one before)`,
        reason: `You already answered this under "${accountNamesById.get(elsewhere.fromAccountId) ?? "another account"}". Importing this file here would move that answer to "${accountNamesById.get(accountId) ?? "this account"}".`,
        options: ["leave", "move"].map((value) => ({ value, label: HELD_OPTIONS[value] })),
      });
      continue;
    }
    if (answered.has(`${result.source}|${classAnswerId(row, accountId)}`)) {
      alreadyAnswered.push({ text: `${classifyRowText(row)}: you already answered this one for this account, so it was left as it is.` });
      continue;
    }
    if (classifiable(row)) {
      const key = String(row.sourceRowId);
      classifyRows.set(key, row);
      const incoming = row.direction === "in";
      needsClassification.push({
        key, direction: row.direction, text: classifyRowText(row), reason: row.reason,
        otherAccountLabel: incoming ? "Where did it come from?" : "Where did you send it?",
        options: (incoming ? ["self_transfer", "gift", "unknown_basis", "skip"] : ["self_transfer", "spend", "skip"])
          .map((value) => ({ value, label: CLASSIFY_OPTIONS[value] })),
      });
    } else {
      notes.push({ text: `${row.rowNumber ? `Row ${row.rowNumber}: ` : ""}${row.reason}` });
    }
  }

  // A purchase with no cost asks for it right here, unless the person's own figure is kept.
  const needsBasis = willWrite
    .filter((w) => w.kind === "lots" && byKey.get(w.key)?.record.needsBasis === true && !keptKeys.has(w.key))
    .map((w) => ({ key: w.key, text: w.text, isGift: byKey.get(w.key)?.record.acquisitionType === "gift" }));

  // Every note a reader attached to a row, once each.
  const seen = new Set();
  const note = (about, reason) => {
    const line = `${about}: ${plainReason(reason)}`;
    if (!seen.has(line)) { seen.add(line); notes.push({ text: line }); }
  };
  for (const item of records) {
    const about = describeRecord(item.kind, item.record, { accountNames });
    for (const reason of item.record.needsReview ?? []) note(about, reason);
    for (const reason of item.record.checkBeforeFiling ?? []) note(about, reason);
  }
  for (const skipped of result.skipped ?? []) notes.push({ text: `Row ${skipped.rowNumber}: ${skipped.reason}` });

  // Short numbers for the rows that take an answer, so a chat can say "number 2" and never a key.
  const refs = new Map();
  for (const row of [...duplicates, ...moved, ...alreadyStored, ...needsClassification, ...needsBasis]) {
    row.ref = refs.size + 1;
    refs.set(row.ref, row.key);
  }

  const counts = {
    purchases: willWrite.filter((w) => w.isNew && w.kind === "lots").length,
    sales: willWrite.filter((w) => w.isNew && w.kind === "dispositions").length,
    income: willWrite.filter((w) => w.isNew && w.kind === "income_items").length,
    held: duplicates.length,
    alreadyStored: alreadyStored.length,
    replaced: replaced.length,
    needsClassification: needsClassification.length,
    needsBasis: needsBasis.length,
  };
  const parts = [
    counts.purchases && plural(counts.purchases, "purchase", "purchases"),
    counts.sales && plural(counts.sales, "sale", "sales"),
    counts.income && plural(counts.income, "income item", "income items"),
  ].filter(Boolean);
  const review = {
    source: SOURCE_LABELS[kindOfFile],
    headline: `${parts.length > 0 ? `If you save this, Crow will record ${parts.join(", ")}.` : "There is nothing new to save in this file."} Nothing has been saved yet: look it over, then choose Save these or Cancel.`,
    counts, willWrite, duplicates, moved, replaced, alreadyStored, alreadyAnswered, needsClassification, needsBasis, keptYourBasis: keptBasis, notes,
  };

  const importId = stage({
    householdId: household, accountId, source: kindOfFile, records: planned, movedItems: new Map([...movedItems].map(([k, v]) => [k, v.item])), movedAnswers, classifyRows, refs,
    importSource: result.source, review, fingerprint,
    needsBasisKeys: new Set(needsBasis.map((b) => b.key)),
  });
  return { ok: true, importId, review };
}

/* ------------------------------------------------------------------------ confirm */

/** The form a browser posts (held:<key>, classify:<key>, other:<key>, value:<key>, basis:<key>) as choices. */
export function choicesFromForm(body = {}) {
  const choices = { addAnyway: [], addSeparate: [], corrections: [], moves: [], classify: {}, basis: {} };
  const dollars = (text) => {
    const cleaned = String(text ?? "").replace(/[$,\s]/g, "");
    return cleaned === "" ? null : Number(cleaned);
  };
  for (const [name, raw] of Object.entries(body)) {
    const value = Array.isArray(raw) ? raw[raw.length - 1] : raw;
    const at = name.indexOf(":");
    if (at < 0) continue;
    const field = name.slice(0, at);
    const key = name.slice(at + 1);
    if (field === "held") {
      if (value === "add_anyway") choices.addAnyway.push(key);
      else if (value === "add_separate") choices.addSeparate.push(key);
      else if (value === "correction") choices.corrections.push(key);
      else if (value === "move") choices.moves.push(key);
    } else if (field === "classify" && value && value !== "skip") {
      choices.classify[key] = { ...(choices.classify[key] ?? {}), choice: String(value) };
    } else if (field === "other" && value) {
      choices.classify[key] = { ...(choices.classify[key] ?? {}), otherAccountId: String(value) };
    } else if (field === "value" && String(value ?? "").trim() !== "") {
      choices.classify[key] = { ...(choices.classify[key] ?? {}), proceeds: dollars(value) };
    } else if (field === "basis" && String(value ?? "").trim() !== "") {
      choices.basis[key] = dollars(value);
    }
  }
  // A "other account" typed beside a row that was never classified is not a classification.
  for (const [key, entry] of Object.entries(choices.classify)) if (!entry.choice) delete choices.classify[key];
  return choices;
}

/**
 * A chat's answers, given by the short numbers on the preview, as the choices confirmImport takes.
 * Returns { choices } or { problem } in words.
 */
export function choicesFromRefs(importId, given = {}) {
  const waiting = staged.get(String(importId ?? ""));
  if (!waiting) return { choices: {} };
  const missing = (ref) => ({ problem: `There is no number ${ref} on this preview, so nothing was saved.` });
  const choices = { addAnyway: [], addSeparate: [], corrections: [], moves: [], classify: {}, basis: {} };
  const keyOf = (ref) => waiting.refs.get(Number(ref));
  for (const [list, into] of [[given.addAnyway, choices.addAnyway], [given.addSeparate, choices.addSeparate], [given.corrections, choices.corrections], [given.moves, choices.moves]]) {
    for (const ref of list ?? []) {
      if (!keyOf(ref)) return missing(ref);
      into.push(keyOf(ref));
    }
  }
  for (const item of given.classify ?? []) {
    if (!keyOf(item.ref)) return missing(item.ref);
    choices.classify[keyOf(item.ref)] = { choice: item.choice, otherAccountId: item.otherAccount, proceeds: item.worth };
  }
  for (const item of given.basis ?? []) {
    if (!keyOf(item.ref)) return missing(item.ref);
    choices.basis[keyOf(item.ref)] = item.cost;
  }
  return { choices };
}

/**
 * A typed 1099 from the page's form fields (one row, or one line of box totals), as the entry
 * the 1099 readers take. A field left empty is left out, never sent as zero.
 */
export function entryFromForm(source, body = {}) {
  const field = (name) => {
    const raw = Array.isArray(body[name]) ? body[name][body[name].length - 1] : body[name];
    const text = String(raw ?? "").trim();
    return text === "" ? undefined : text;
  };
  const yesNo = (name) => ({ yes: true, no: false }[String(field(name) ?? "").toLowerCase()]);
  const year = field("form_tax_year");
  const common = { taxYear: year === undefined ? undefined : Number(year), payer: field("form_payer") };
  if (normalizeSource(source) === "1099-summary") {
    const count = field("box_count");
    return {
      ...common, form: field("form"),
      boxes: [{
        code: field("box_code"), proceeds: field("box_proceeds"), basis: field("box_basis"),
        washDisallowed: field("box_wash"), transactions: count === undefined ? undefined : Number(count),
      }],
    };
  }
  const row = {
    symbol: field("row_description"), units: field("row_units"), acquired: field("row_acquired"), sold: field("row_sold"),
    proceeds: field("row_proceeds"), basis: field("row_basis"), washDisallowed: field("row_wash"),
    term: field("row_term"), basisReported: yesNo("row_basis_reported"),
  };
  for (const key of Object.keys(row)) if (row[key] === undefined) delete row[key];
  return { ...common, rows: Object.keys(row).length > 0 ? [row] : [] };
}

/** The id an answer to a Send or a Receive is stored under: the row's own, for one account. */
const classAnswerId = (row, accountId) => `${row.sourceRowId}:class@${accountId}`;

/** The ledger records one classified Send or Receive makes, or a plain refusal. */
function classifiedRecords(stagedImport, row, picked, accountIds) {
  const source = stagedImport.importSource;
  const base = { source, sourceRowId: classAnswerId(row, stagedImport.accountId) };
  const out = row.direction === "out";
  const common = { accountId: stagedImport.accountId, assetClass: "digital_asset", asset: row.asset, units: row.units };
  switch (picked.choice) {
    case "self_transfer": {
      const found = accountRef(accountIds, picked.otherAccountId);
      if (found.problem) return { problem: `${classifyRowText(row)}: ${found.problem}` };
      const other = found.account?.id;
      if (!other || other === stagedImport.accountId) {
        return { problem: `${classifyRowText(row)}: choose a different account of this household for the other side of the move. That account is not one of this household's accounts, or it is the account you are importing into.` };
      }
      return { records: [{ kind: "transfers", record: {
        ...base, fromAccountId: out ? stagedImport.accountId : other, toAccountId: out ? other : stagedImport.accountId,
        asset: row.asset, units: row.units, transferredAt: row.date,
      } }] };
    }
    case "spend": {
      if (!out) return { problem: `${classifyRowText(row)}: a Receive cannot be a purchase or a payment you made.` };
      const worth = isNumber(picked.proceeds) ? picked.proceeds : (isNumber(row.value) ? Math.abs(row.value) : null);
      if (worth === null || worth < 0) return { problem: `${classifyRowText(row)}: type what it was worth in dollars when you spent it.` };
      return { records: [{ kind: "dispositions", record: {
        ...base, ...common, disposedAt: row.date, proceeds: worth, fees: 0, box: "unknown", reportedForm: "none", type: "spend",
      } }] };
    }
    case "gift":
    case "unknown_basis": {
      if (out) return { problem: `${classifyRowText(row)}: a Send cannot be a gift or a purchase to you. Choose another answer.` };
      return { records: [{ kind: "lots", record: {
        ...base, ...common, acquiredAt: row.date, fees: 0, needsBasis: true, covered: false,
        acquisitionType: picked.choice === "gift" ? "gift" : "transfer_in",
      } }] };
    }
    default:
      return { problem: `${classifyRowText(row)}: that is not one of the answers on the screen.` };
  }
}

/**
 * Save what a preview showed, with the choices the person made on it.
 *
 * Everything that can be checked is checked before the first write, so a choice that cannot
 * be honoured refuses the whole confirm and nothing is written.
 *
 * @param {object} p
 * @param {string} p.importId
 * @param {string} [p.householdId] when given, has to be the preview's household
 * @param {object} [p.choices] { addAnyway, addSeparate, corrections: [key], classify: {key: {choice, otherAccountId, proceeds}}, basis: {key: dollars} }
 */
export async function confirmImport(db, keyring, { importId, householdId, choices = {}, onPhase = null, onStatement = null } = {}) {
  const waiting = staged.get(String(importId ?? ""));
  if (!waiting) {
    return refuse("This preview is no longer waiting (it was cancelled, already saved, or it expired). Upload the file again. Nothing was saved.");
  }
  if (householdId && String(householdId) !== waiting.householdId) {
    return refuse("That preview belongs to a different household, so nothing was saved.");
  }
  // Two confirms of one preview: the second is told the first has it, not that nothing was saved.
  if (waiting.saving) return refuse("This preview was already saved (or is being saved right now), so nothing more was done.");
  waiting.saving = true;
  let done;
  try {
    // Planned first (every read, seal and check, on a copy), then written once, all or nothing.
    done = await planThenWrite(db, keyring, {
      householdId: waiting.householdId, expectFingerprint: waiting.fingerprint, onStatement,
      plan: (scratch) => saveWaiting(scratch, keyring, waiting, String(importId), choices, onPhase),
    });
  } catch (err) {
    waiting.saving = false;
    console.warn(`[tax] an import could not be saved: ${err?.message ?? err}`);
    return refuse("Something went wrong while saving, so nothing was saved. Your preview is still here: try Save these again.");
  }
  if (done.stale) {
    // A preview that can only ever be refused is not left on the page with a Save button.
    staged.delete(String(importId));
    return refuse("Your investments have changed since this preview was made, so what it showed may no longer be right. Nothing was saved. Look at the file again.");
  }
  if (done.result.ok) staged.delete(String(importId)); else waiting.saving = false;
  return done.result;
}

/** The checks and the writes of one confirm, run against the plan's copy of the ledger. */
async function saveWaiting(db, keyring, waiting, importId, choices, onPhase) {
  const phase = async (name) => { if (onPhase) await onPhase(name); };
  const household = waiting.householdId;
  const addAnyway = new Set(choices.addAnyway ?? []);
  const addSeparate = new Set(choices.addSeparate ?? []);
  const corrections = new Set(choices.corrections ?? []);
  const moves = new Set(choices.moves ?? []);
  const classify = choices.classify ?? {};
  const basis = choices.basis ?? {};
  for (const key of moves) {
    if (!waiting.movedItems.has(key) && !waiting.movedAnswers.has(key)) return refuse("One of the rows you chose to move is not in this preview, so nothing was saved. Upload the file again.");
  }
  const moving = [...waiting.movedItems].filter(([key]) => moves.has(key)).map(([, item]) => item);

  // ---- checks first: nothing is written until every choice is known to be honourable
  const ledgerBefore = await readLedger(db, keyring, { householdId: household });
  const classifiedItems = [];
  const movingAnswers = [...waiting.movedAnswers].filter(([key]) => moves.has(key)).map(([, answer]) => answer);
  for (const [key, picked] of Object.entries(classify)) {
    const row = waiting.classifyRows.get(key);
    if (!row) return refuse("One of the rows you answered is not in this preview, so nothing was saved. Upload the file again.");
    const made = classifiedRecords(waiting, row, picked ?? {}, ledgerBefore.accounts);
    if (made.problem) return refuse(`${made.problem} Nothing was saved.`);
    for (const item of made.records) {
      try { validateRecord(item.kind, item.record); } catch (err) {
        if (err instanceof LedgerValidationError) return refuse(`${classifyRowText(row)}: ${err.message} Nothing was saved.`);
        throw err;
      }
      classifiedItems.push(item);
    }
  }
  const byKey = new Map([...waiting.records, ...moving].map((item) => [recordKey(item.kind, item.record), item]));
  for (const [key, cost] of Object.entries(basis)) {
    if (!byKey.has(key) || byKey.get(key).kind !== "lots") return refuse("One of the costs you typed is not for a purchase in this preview, so nothing was saved.");
    if (!waiting.needsBasisKeys.has(key)) return refuse("One of the costs you typed is for a purchase that does not need a cost, so nothing was saved.");
    if (!isNumber(cost) || cost < 0) return refuse("A cost has to be a number of dollars, and not below zero. Nothing was saved.");
    if (byKey.get(key).record.acquisitionType === "gift") return refuse(GIFT_BASIS_MESSAGE);
  }

  // ---- the save
  const records = [...waiting.records, ...moving].map((item) => (corrections.has(recordKey(item.kind, item.record))
    ? { kind: item.kind, record: { ...item.record, corrected: true } }
    : item));
  const stored = await storeImportedRecords(db, keyring, { householdId: household, records });
  await phase("stored");

  // Rows the person asked to add after all: the held duplicates, and a trade's other legs with them.
  const keyOfRow = (d) => `${d.kind}|${d.source}|${d.sourceRowId}`;
  const isChangedRepeat = (d) => d.matchedSource === d.source && d.matchedSourceRowId === d.sourceRowId;
  const modeOf = (key) => (addAnyway.has(key) ? "anyway" : (addSeparate.has(key) ? "separate" : null));
  const held = [...stored.duplicates, ...stored.alreadyStored];
  const modeOfTrade = new Map();
  for (const d of held) {
    const item = byKey.get(keyOfRow(d));
    const mode = modeOf(keyOfRow(d));
    if (item && mode && !isChangedRepeat(d)) modeOfTrade.set(tradeKeyOf(item.record), mode);
  }
  const extra = [];
  const taken = new Set();
  for (const d of held) {
    const key = keyOfRow(d);
    const item = byKey.get(key);
    if (!item) continue;
    // A held row that is a changed repeat of a stored row can only be added as a separate sale.
    const mode = isChangedRepeat(d) ? (addSeparate.has(key) ? "separate" : null) : (modeOf(key) ?? modeOfTrade.get(tradeKeyOf(item.record)) ?? null);
    if (mode) { taken.add(key); extra.push({ kind: item.kind, record: item.record, mode }); }
  }
  const added = extra.length > 0
    ? await addHeldRecords(db, keyring, { householdId: household, entries: extra, separateTag: importId.slice(0, 8) })
    : { written: [] };
  await phase("held");

  for (const item of classifiedItems) await upsertKeepingBasis(db, keyring, item.kind, { householdId: household, ...item.record });
  for (const answer of movingAnswers) {
    const done = await moveAnswer(db, keyring, {
      householdId: household, kind: answer.kind, id: answer.stored.id, fromAccountId: answer.fromAccountId,
      toAccountId: answer.toAccountId, newSourceRowId: answer.newSourceRowId,
    });
    if (!done.ok) return refuse(`${done.message} Nothing was saved.`);
  }
  await phase("classified");

  // A cost typed on the review screen goes onto the lot the import just stored.
  if (Object.keys(basis).length > 0) {
    const lots = (await readLedger(db, keyring, { householdId: household })).lots;
    for (const [key, cost] of Object.entries(basis)) {
      const item = byKey.get(key);
      const lot = lots.find((l) => l.source === item.record.source && String(l.sourceRowId) === String(item.record.sourceRowId));
      if (!lot) continue; // held back: it has no lot yet, so there is nothing to put a cost on
      await setLotBasis(db, keyring, { householdId: household, lotId: lot.id, cost });
    }
  }
  await phase("basis");

  const made = (kind) => [...stored.written, ...added.written].filter((w) => w.kind === kind && w.created !== false).length;
  const parts = [
    made("lots") && plural(made("lots"), "purchase", "purchases"),
    made("dispositions") && plural(made("dispositions"), "sale", "sales"),
    made("income_items") && plural(made("income_items"), "income item", "income items"),
    classifiedItems.length && plural(classifiedItems.length, "row you classified", "rows you classified"),
    (moving.length + movingAnswers.length) && `${moving.length + movingAnswers.length} ${moving.length + movingAnswers.length === 1 ? "row" : "rows"} moved`,
  ].filter(Boolean);
  const left = [];
  const stillHeld = stored.duplicates.filter((d) => !taken.has(keyOfRow(d))).length;
  if (stillHeld > 0) left.push(`${plural(stillHeld, "row was", "rows were")} held back as likely repeats and not added`);
  const stillBasis = (await readLedger(db, keyring, { householdId: household })).lots.filter((l) => l.needsBasis === true).length;
  if (stillBasis > 0) left.push(`${plural(stillBasis, "purchase still needs", "purchases still need")} a cost`);
  const message = `Saved${parts.length > 0 ? `: ${parts.join(", ")}` : " (nothing new was added)"}.`
    + (stored.replaced.length > 0 ? ` ${plural(stored.replaced.length, "sale was", "sales were")} replaced by the broker's own form.` : "")
    + (left.length > 0 ? ` ${left.join("; ")}.` : "");
  return { ok: true, message, counts: { replaced: stored.replaced.length, held: stillHeld, needsBasis: stillBasis } };
}

const GIFT_BASIS_MESSAGE = "This lot was a gift to you. A gift needs two figures, the giver's cost and what it was worth on the day it was given, "
  + "and this screen cannot take those yet. Nothing was changed.";

/** Fix the basis of one lot by hand. A gift needs more than a cost, so it is refused in words. */
export async function fixBasis(db, keyring, { householdId, lotId, cost, note } = {}) {
  const lot = typeof lotId === "string" && lotId !== "" ? await getRecord(db, keyring, "lots", lotId) : null;
  if (lot && lot.householdId === householdId && lot.acquisitionType === "gift") return refuse(GIFT_BASIS_MESSAGE);
  const done = await setLotBasis(db, keyring, { householdId, lotId, cost, note });
  if (!done.ok) return done;
  return { ok: true, id: done.id, message: `The cost of this lot is now ${money(cost)}. Imports will not change it.` };
}

/* --------------------------------------------------------------------- status view */

/** What is in the ledger, what needs a cost, and which saved returns are out of date. */
export async function reviewLedger(db, keyring, { householdId } = {}) {
  const household = String(householdId ?? "").trim() || DEFAULT_HOUSEHOLD;
  const ledger = await readLedger(db, keyring, { householdId: household });
  const accountNames = new Map(ledger.accounts.map((a) => [a.id, a.name]));
  const accounts = ledger.accounts.map((a) => ({
    id: a.id, name: a.name, typeText: typeText(a.accountType), ownerText: ownerText(a.owner),
    custodian: a.custodian ?? "", closed: a.closed === true,
    lotCount: ledger.lots.filter((l) => l.accountId === a.id).length,
  }));
  const needsBasis = ledger.lots.filter((l) => l.needsBasis === true).map((l) => ({
    id: l.id, key: l.id, isGift: l.acquisitionType === "gift",
    text: `${describeRecord("lots", l, { accountNames })}${accountNames.get(l.accountId) ? ` in ${accountNames.get(l.accountId)}` : ""}`,
  }));
  const flagged = ledger.dispositions.filter((d) => Array.isArray(d.needsReview) && d.needsReview.length > 0).map((d) => ({
    text: `${describeRecord("dispositions", d, { accountNames })}: ${plainReason(d.needsReview[0])}`,
  }));

  // A saved return worked out from an older ledger says so. The list is filtered by the raw
  // columns, but no row is used until its own seal says which household and status it has: a
  // row whose household or status was changed by hand is skipped, and the page says so.
  const stale = [];
  let unchecked = 0;
  try {
    const listed = (await db.execute({
      sql: "SELECT id FROM tax_returns WHERE household_id = ? AND status != 'purged'",
      args: [household],
    })).rows;
    for (const entry of listed) {
      let verified;
      try {
        verified = await readVerifiedReturn(db, keyring, entry.id, ["tax_year", "data", "result"]);
      } catch {
        unchecked += 1;
        continue;
      }
      if (!verified || verified.householdId !== household) {
        unchecked += 1;
        continue;
      }
      const row = verified.row;
      if (!row.result) continue;
      // A result that does not belong to the data saved beside it is not read as one: the
      // page says nothing about it rather than a figure nobody can call current.
      let result;
      try {
        result = await openReturnResult(keyring, row);
      } catch {
        continue;
      }
      if (!result) continue;
      const digest = await ledgerDigest(db, keyring, household, Number(row.tax_year));
      if (recalculateNeeded(result, digest) === true) {
        stale.push({ text: `Your ${row.tax_year} return was worked out before the latest changes to your investments. Work it out again to be sure it matches.` });
      }
    }
  } catch { /* no return table or no household column: nothing to say */ }
  if (unchecked > 0) {
    stale.push({
      text: unchecked === 1
        ? "One saved return could not be checked against its own record, so nothing is said here about whether it is out of date."
        : `${unchecked} saved returns could not be checked against their own records, so nothing is said here about whether they are out of date.`,
    });
  }

  const counts = {
    accounts: ledger.accounts.length, purchases: ledger.lots.length, sales: ledger.dispositions.length,
    income: ledger.incomeItems.length, moves: ledger.transfers.length, needsBasis: needsBasis.length,
  };
  const headline = counts.accounts === 0
    ? "No investment accounts yet. Add an account, then upload a file."
    : `${plural(counts.accounts, "account", "accounts")}, ${plural(counts.purchases, "purchase", "purchases")}, ${plural(counts.sales, "sale", "sales")}`
      + `${counts.income ? `, ${plural(counts.income, "income item", "income items")}` : ""}. `
      + `${counts.needsBasis > 0 ? `${plural(counts.needsBasis, "purchase needs", "purchases need")} a cost.` : "Nothing needs a cost."}`;
  return { headline, counts, accounts, needsBasis, needsReview: flagged, held: [], stale };
}

/* ------------------------------------------------------------------ plain text out */

/** A preview as plain text for a chat answer: the same words the page shows. */
export function describeReview(review) {
  const lines = [review.headline, ""];
  const section = (title, rows, render = (row) => row.text) => {
    if (!rows || rows.length === 0) return;
    lines.push(`${title}:`, ...rows.map((row) => `  - ${row.ref ? `[${row.ref}] ` : ""}${render(row)}`), "");
  };
  section("What will be saved", review.willWrite);
  section("Held back as likely repeats (say \"add it anyway\" for any that are really separate)", review.duplicates, (r) => `${r.text}. ${r.reason}${r.isCorrection ? " If this corrects an earlier entry, give its number in corrections when you confirm." : ""}`);
  section("Already saved under another account (left there unless you say \"move it here\")", review.moved, (r) => `${r.text}. ${r.reason}`);
  section("Replaced by the broker's own form", review.replaced, (r) => `${r.text}. ${r.reason}`);
  section("Already saved from this form", review.alreadyStored, (r) => `${r.text}. ${r.reason}`);
  section("Answers you already gave", review.alreadyAnswered);
  section("Needs your answer (a move between your own accounts, a purchase, or a gift)", review.needsClassification, (r) => `${r.text}. ${r.reason}`);
  section("Needs a cost", review.needsBasis, (r) => `${r.text}${r.isGift ? " (a gift needs the giver's cost and its value on the day it was given)" : ""}`);
  section("Your own cost is kept", review.keptYourBasis);
  section("Worth a look", review.notes);
  return lines.join("\n").trim();
}

/** The status view as plain text. */
export function describeStatus(status) {
  const lines = [status.headline, ""];
  if (status.accounts.length > 0) {
    lines.push("Accounts:", ...status.accounts.map((a) => `  - ${a.name}: ${a.typeText}, ${a.ownerText}${a.closed ? ", closed" : ""}`), "");
  }
  if (status.needsBasis.length > 0) {
    lines.push("Needs a cost:", ...status.needsBasis.map((b) => `  - ${b.text}${b.isGift ? " (a gift needs the giver's cost and its value on the day it was given)" : ""}`), "");
  }
  if (status.needsReview.length > 0) lines.push("Worth a look:", ...status.needsReview.map((n) => `  - ${n.text}`), "");
  if (status.stale.length > 0) lines.push("Out of date:", ...status.stale.map((n) => `  - ${n.text}`), "");
  return lines.join("\n").trim();
}
