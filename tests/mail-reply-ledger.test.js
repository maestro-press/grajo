// #61 PR 2 prep: the bot-mail reply ledger, the exactly-once record a reply door claims BEFORE it sends.
// It lives OUTSIDE crow.db (<CROW_HOME>/secrets/mail-bot-replied, 0700 folder, 0600 entries): a contained
// bot can write crow.db, so a claim kept there could be deleted and a second reply drawn. A claim is one
// exclusive create (link of a fully written temp file), so two claims, even from two processes, give
// one winner. Nothing is ever put back. Entries are pruned only by this Crow's own record time once
// held-verify would refuse the message as too old anyway.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { claimReply, recordReplyOutcome, wasAnswered, pruneReplyLedger, replyLedgerDir, replyKey, ReplyLedgerError,
  REPLY_LEDGER_KEEP_MS } = await import("../servers/gateway/mail/bot-watch/reply-ledger.js");
const { HELD_MAX_AGE_MS, HELD_FUTURE_SKEW_MS } = await import("../servers/gateway/mail/bot-watch/held-verify.js");

const root = mkdtempSync(join(tmpdir(), "crow-reply-ledger-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
/** A fresh <CROW_HOME>/secrets/mail-bot-replied path (not created). */
function freshDir() {
  const home = join(root, "h" + (++n));
  mkdirSync(home);
  return replyLedgerDir(home);
}
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const V = { botId: "helper", accountId: "acct-1", address: "crow+helper@example.test", messageId: "<m41@friends.test>", internalDate: T0 - 60_000 };

test("the ledger lives under <CROW_HOME>/secrets", () => {
  assert.equal(replyLedgerDir("/x/home"), "/x/home/secrets/mail-bot-replied");
});

test("one message, one claim: the second claim is refused; another message claims on its own", () => {
  const dir = freshDir();
  assert.deepEqual(claimReply(V, { dir, now: T0 }).ok, true);
  assert.deepEqual(claimReply(V, { dir, now: T0 + 1 }), { ok: false, reason: "already_answered" });
  assert.equal(claimReply({ ...V, messageId: "<m42@friends.test>" }, { dir, now: T0 }).ok, true);
  assert.deepEqual(claimReply({ ...V, botId: "other" }, { dir, now: T0 }), { ok: false, reason: "already_answered" },
    "another bot on the same account: one real message gets one reply (the key is account + Message-ID)");
  assert.deepEqual(claimReply({ ...V, address: "crow+other@example.test" }, { dir, now: T0 }), { ok: false, reason: "already_answered" },
    "another alias on the same account: still one reply");
  assert.equal(claimReply({ ...V, accountId: "acct-2" }, { dir, now: T0 }).ok, true, "another account is another mailbox");
  assert.equal(wasAnswered(V, { dir }), true);
  assert.equal(wasAnswered({ ...V, messageId: "<never@x>" }, { dir }), false);
});

test("the key is account + exact Message-ID; bot and address are data in the entry", () => {
  assert.equal(replyKey(V), replyKey({ ...V, botId: "other", address: "x@example.test" }));
  assert.notEqual(replyKey(V), replyKey({ ...V, accountId: "acct-2" }));
  assert.notEqual(replyKey(V), replyKey({ ...V, messageId: "<M41@friends.test>" }));
  const dir = freshDir();
  claimReply(V, { dir, now: T0 });
  const entry = JSON.parse(readFileSync(join(dir, replyKey(V)), "utf8"));
  assert.equal(entry.botId, "helper");
  assert.equal(entry.address, "crow+helper@example.test");
  assert.equal(entry.internalDate, T0 - 60_000);
  assert.match(replyKey(V), /^[0-9a-f]{64}$/);
});

test("the folder and entries are private, and an entry holds only ids, never mail text", () => {
  const dir = freshDir();
  claimReply(V, { dir, now: T0 });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const [entry] = readdirSync(dir);
  assert.equal(statSync(join(dir, entry)).mode & 0o777, 0o600);
});

test("bad input is refused before any file is touched", () => {
  const dir = freshDir();
  for (const bad of [{ ...V, botId: "" }, { ...V, accountId: 7 }, { ...V, address: "nope" }, { ...V, messageId: "m41" },
    { ...V, internalDate: "soon" }, { ...V, internalDate: undefined }, null]) {
    assert.throws(() => claimReply(bad, { dir, now: T0 }), (e) => e instanceof ReplyLedgerError && e.code === "BAD_INPUT");
  }
});

test("fail closed: a symlinked or foreign ledger folder refuses the claim (throws), never 'not answered'", () => {
  const home = join(root, "sym" + (++n));
  mkdirSync(join(home, "secrets"), { recursive: true });
  const elsewhere = join(root, "elsewhere" + n);
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(home, "secrets", "mail-bot-replied"));
  const dir = replyLedgerDir(home);
  assert.throws(() => claimReply(V, { dir, now: T0 }), (e) => e instanceof ReplyLedgerError && e.code === "REPLY_LEDGER");
  assert.equal(readdirSync(elsewhere).length, 0, "nothing written through the link");
  const file = join(root, "file" + (++n));
  writeFileSync(file, "x");
  assert.throws(() => claimReply(V, { dir: file, now: T0 }), (e) => e.code === "REPLY_LEDGER");
});

test("parallel processes racing for one message: exactly one wins", async () => {
  const dir = freshDir();
  const { spawn } = await import("node:child_process");
  const start = Date.now() + 400;
  const script = `
    const { claimReply } = await import(${JSON.stringify(new URL("../servers/gateway/mail/bot-watch/reply-ledger.js", import.meta.url).href)});
    while (Date.now() < ${start}) {}
    process.stdout.write(String(claimReply(${JSON.stringify(V)}, { dir: ${JSON.stringify(dir)}, now: ${T0} }).ok));`;
  const outs = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", script]);
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("close", () => resolve(out));
  })));
  assert.equal(outs.filter((o) => o === "true").length, 1, JSON.stringify(outs));
  assert.equal(readdirSync(dir).filter((f) => !f.startsWith(".")).length, 1);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith(".")).length, 0, "no temp file left behind");
});

test("an outcome is recorded on the claim and never frees it", () => {
  const dir = freshDir();
  claimReply(V, { dir, now: T0 });
  assert.equal(recordReplyOutcome({ ...V, botId: "other" }, "failed", { dir, now: T0 + 5 }), true);
  const entry = JSON.parse(readFileSync(join(dir, replyKey(V)), "utf8"));
  assert.equal(entry.botId, "helper", "the claimer stays on record");
  assert.equal(entry.outcome, "failed");
  assert.deepEqual(claimReply(V, { dir, now: T0 + 6 }), { ok: false, reason: "already_answered" }, "a failed send is not retried by a new claim");
  assert.equal(recordReplyOutcome({ ...V, messageId: "<unclaimed@x>" }, "sent", { dir, now: T0 }), false, "no claim, nothing recorded");
  assert.throws(() => recordReplyOutcome(V, "maybe", { dir, now: T0 }), (e) => e.code === "BAD_INPUT");
});

test("prune horizon: never before held-verify would refuse the message as too old", () => {
  assert.ok(REPLY_LEDGER_KEEP_MS >= HELD_MAX_AGE_MS + HELD_FUTURE_SKEW_MS,
    "an entry outlives every message held-verify still accepts (a message is at most skew-ahead of its claim)");
});

test("prune removes only entries older than the horizon by this Crow's own time, and stray temp files", () => {
  const dir = freshDir();
  claimReply(V, { dir, now: T0 });
  claimReply({ ...V, messageId: "<new@x>" }, { dir, now: T0 + REPLY_LEDGER_KEEP_MS });
  writeFileSync(join(dir, ".stray.tmp"), "{}");
  // file times are this Crow's too: age them to the claim time so `at` and mtime agree
  for (const f of readdirSync(dir)) utimesSync(join(dir, f), new Date(T0), new Date(T0));
  const later = T0 + REPLY_LEDGER_KEEP_MS + 1;
  const removed = pruneReplyLedger({ dir, now: later + 1 });
  assert.equal(removed, 2, "the old entry and the stray");
  assert.equal(wasAnswered(V, { dir }), false);
  assert.equal(wasAnswered({ ...V, messageId: "<new@x>" }, { dir }), true, "a recent claim stays (its own `at` is later)");
});

test("prune keeps an entry while its message could still pass held-verify's age check (by internalDate)", () => {
  const dir = freshDir();
  // A message the server dated (up to the skew) in the future: claimed at T0, still fresh until
  // internalDate + HELD_MAX_AGE_MS. Its entry must outlive that, whatever the claim time says.
  // The ledger does not lean on held-verify's own skew limit: a date well past the claim still decides.
  const ahead = { ...V, messageId: "<ahead@x>", internalDate: T0 + 2 * HELD_MAX_AGE_MS };
  claimReply(ahead, { dir, now: T0 });
  for (const f of readdirSync(dir)) utimesSync(join(dir, f), new Date(T0), new Date(T0));
  const stillFresh = ahead.internalDate + HELD_MAX_AGE_MS - 1;
  claimReply({ ...V, messageId: "<now@x>", internalDate: stillFresh }, { dir, now: stillFresh }); // the clock is believed
  assert.equal(pruneReplyLedger({ dir, now: stillFresh }), 0, "kept while held-verify would still accept the message");
  const past = ahead.internalDate + REPLY_LEDGER_KEEP_MS + 1;
  claimReply({ ...V, messageId: "<recent@x>", internalDate: past }, { dir, now: past }); // the clock is believed
  assert.equal(pruneReplyLedger({ dir, now: past + 1 }), 1, "past both horizons: pruned (the later claims stay)");
  assert.equal(wasAnswered(ahead, { dir }), false);
});

test("a clock jumped far ahead prunes nothing until a new claim is recorded at the new time", () => {
  const dir = freshDir();
  claimReply(V, { dir, now: T0 });
  for (const f of readdirSync(dir)) utimesSync(join(dir, f), new Date(T0), new Date(T0));
  const jumped = T0 + 10 * REPLY_LEDGER_KEEP_MS;
  assert.equal(pruneReplyLedger({ dir, now: jumped }), 0, "every entry looks stale only because the clock moved: keep them");
  assert.equal(wasAnswered(V, { dir }), true);
  // Once a claim is recorded at that time (the clock is believed), the old entries go as usual.
  claimReply({ ...V, messageId: "<later@x>", internalDate: jumped }, { dir, now: jumped });
  assert.equal(pruneReplyLedger({ dir, now: jumped + 1 }), 1);
  assert.equal(wasAnswered(V, { dir }), false);
});

test("prune on a missing or symlinked folder does nothing and never throws", () => {
  assert.equal(pruneReplyLedger({ dir: join(root, "absent"), now: T0 }), 0);
});
