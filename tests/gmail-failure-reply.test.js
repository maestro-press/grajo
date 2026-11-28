// One automatic "couldn't answer, send it again" reply per Gmail thread when a
// bot's turn fails. Drives runBridgeTick through its existing seams.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { runBridgeTick } from "../scripts/pi-bots/bridge_tick_lib.mjs";
import { recordFailureReply, claimFailureReply, claimPathFor, FAILURE_REPLY_EN, FAILURE_REPLY_ES } from "../scripts/pi-bots/failure-replies.mjs";

const EN = "Sorry, something went wrong on my end and I couldn't answer this message, so please send it again in a little while.";
const ES = "Lo siento, algo falló de mi parte y no pude responder este mensaje, así que por favor envíalo de nuevo en un rato.";
const SENDER = "owner.person@example.com";
const ALIAS = "kh+mb@example.com";
const DISTINCT = "DISTINCT-ERR-7731";
const engineOk = () => ({ cliPath: "/fake/pi/dist/cli.js", source: "env" });

function scratch(label, { language, allow = [SENDER] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `crow-gfr-${label}-`));
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe" });
  after(() => rmSync(dir, { recursive: true, force: true }));
  const d = new Database(join(dir, "crow.db"));
  d.prepare("INSERT INTO dashboard_settings (key, value) VALUES ('feature_flags', ?)").run(JSON.stringify({ bot_runtime: true }));
  if (language) d.prepare("INSERT INTO dashboard_settings (key, value) VALUES ('language', ?)").run(language);
  d.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES (?,?,?,1)")
    .run("mailbot", "mailbot", JSON.stringify({ gateways: [{ type: "gmail", address: ALIAS, allowlist: allow }] }));
  d.close();
  return dir;
}

function gioFor(sent, { id = "m1", idField = "id", code = 0, date = new Date(Date.now() + 60000).toUTCString(), throwOnReply = false } = {}) {
  const thread = { messages: [{ [idField]: id, to: ALIAS, from: `Owner <${SENDER}>`, subject: "hello", body_text: "hi", date }] };
  return async (args) => {
    if (args[0] === "search") return { code: 0, out: "RESULT " + JSON.stringify({ threads: [{ id: "th1" }] }), err: "" };
    if (args[0] === "thread") return { code: 0, out: "RESULT " + JSON.stringify(thread), err: "" };
    if (args[0] === "reply") { sent.push(args); if (throwOnReply) throw new Error("send-boom"); return { code, out: "", err: "" }; }
    return { code: 0, out: "", err: "" };
  };
}

async function tick(dir, home, opts) {
  const prev = { h: process.env.CROW_HOME, d: process.env.CROW_DATA_DIR, p: process.env.CROW_DB_PATH };
  delete process.env.CROW_DB_PATH; process.env.CROW_DATA_DIR = dir; process.env.CROW_HOME = home;
  try { return await runBridgeTick({ _resolvePiCli: engineOk, log: () => {}, ...opts }); }
  finally {
    for (const [k, v] of [["CROW_HOME", prev.h], ["CROW_DATA_DIR", prev.d], ["CROW_DB_PATH", prev.p]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}
function homeDir(label) {
  const h = mkdtempSync(join(tmpdir(), `crow-gfr-home-${label}-`));
  after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}
const errTurn = async () => ({ action: "error", error: DISTINCT });
const throwTurn = async () => { throw new Error(DISTINCT); };
const stateFile = (h) => join(h, "pi-bots", "failure-replies.json");

test("sentences are the approved text", () => {
  assert.equal(FAILURE_REPLY_EN, EN);
  assert.equal(FAILURE_REPLY_ES, ES);
});

test("turn-error sends exactly one EN reply with the right headers", async () => {
  const dir = scratch("te"), home = homeDir("te"), sent = [];
  const r = await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent.length, 1);
  const a = sent[0];
  assert.equal(a[a.indexOf("--to") + 1], SENDER);
  assert.equal(a[a.indexOf("--reply-to") + 1], ALIAS);
  assert.equal(a[a.indexOf("--thread") + 1], "th1");
  assert.equal(a[a.indexOf("--subject") + 1], "Re: hello");
  assert.equal(a[a.indexOf("--body") + 1], EN);
  assert.deepEqual(r.failures, [{ bot_id: "mailbot", thread_id: "th1", kind: "turn-error" }]);
});

test("exception sends the same reply", async () => {
  const dir = scratch("ex"), home = homeDir("ex"), sent = [];
  const r = await tick(dir, home, { _gio: gioFor(sent), _handleInbound: throwTurn });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][sent[0].indexOf("--body") + 1], EN);
  assert.deepEqual(r.failures, [{ bot_id: "mailbot", thread_id: "th1", kind: "exception" }]);
  assert.equal(r.errors.length, 1);
});

test("language es sends the Spanish sentence", async () => {
  const dir = scratch("es", { language: "es" }), home = homeDir("es"), sent = [];
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent[0][sent[0].indexOf("--body") + 1], ES);
});

test("the same inbound failing on a second tick sends nothing more", async () => {
  const dir = scratch("same"), home = homeDir("same"), sent = [];
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent.length, 1);
});

test("a new inbound within 24h is capped; after 24h one more is sent", async () => {
  const dir = scratch("cap"), home = homeDir("cap"), sent = [];
  const t0 = Date.now();
  await tick(dir, home, { _gio: gioFor(sent, { id: "m1" }), _handleInbound: errTurn, _now: () => t0 });
  await tick(dir, home, { _gio: gioFor(sent, { id: "m2" }), _handleInbound: errTurn, _now: () => t0 + 23 * 3600e3 });
  assert.equal(sent.length, 1);
  await tick(dir, home, { _gio: gioFor(sent, { id: "m3" }), _handleInbound: errTurn, _now: () => t0 + 25 * 3600e3 });
  assert.equal(sent.length, 2);
});

test("a successful turn sends no apology", async () => {
  const dir = scratch("ok"), home = homeDir("ok"), sent = [];
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: async () => ({ action: "asked" }) });
  assert.equal(sent.length, 0);
});

test("a sender outside the allowlist gets no apology and no turn", async () => {
  const dir = scratch("al", { allow: ["someone.else@example.com"] }), home = homeDir("al"), sent = [];
  let turns = 0;
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: async () => { turns++; return { action: "error" }; } });
  assert.equal(sent.length, 0);
  assert.equal(turns, 0);
});

test("a throwing apology send never breaks the tick or the failure report", async () => {
  const dir = scratch("sb"), home = homeDir("sb"), sent = [];
  const r = await tick(dir, home, { _gio: gioFor(sent, { throwOnReply: true }), _handleInbound: errTurn });
  assert.equal(r.ok, true);
  assert.deepEqual(r.failures, [{ bot_id: "mailbot", thread_id: "th1", kind: "turn-error" }]);
  assert.equal(r.errors.length, 0);
});

test("the body never carries the error text", async () => {
  const dir = scratch("nb"), home = homeDir("nb"), sent = [];
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: throwTurn });
  assert.equal(JSON.stringify(sent).includes(DISTINCT), false);
});

test("state file is 0600 in a 0700 dir", async () => {
  const dir = scratch("md"), home = homeDir("md"), sent = [];
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(statSync(stateFile(home)).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "pi-bots")).mode & 0o777, 0o700);
});

test("a corrupt state file reads as empty (first run), one send", async () => {
  const dir = scratch("bad"), home = homeDir("bad"), sent = [];
  mkdirSync(join(home, "pi-bots"), { recursive: true });
  writeFileSync(stateFile(home), "{not json");
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent.length, 1);
});

test("no apology when handleInbound already replied during the turn (error turn and exception)", async () => {
  for (const turn of [
    async ({ sendReply }) => { await sendReply("(bridge error: x)"); return { action: "error" }; },
    async ({ sendReply }) => { await sendReply("(bridge error: x)"); throw new Error("late"); },
  ]) {
    const dir = scratch("rp"), home = homeDir("rp"), sent = [];
    await tick(dir, home, { _gio: gioFor(sent), _handleInbound: turn });
    assert.equal(sent.length, 1, "only the bot's own reply");
    assert.equal(sent[0][sent[0].indexOf("--body") + 1], "(bridge error: x)");
  }
});

test("a message carrying only message_id is keyed by it (second tick, new date, no resend)", async () => {
  const dir = scratch("mid"), home = homeDir("mid"), sent = [];
  await tick(dir, home, { _gio: gioFor(sent, { id: "gm-1", idField: "message_id" }), _handleInbound: errTurn });
  await tick(dir, home, { _gio: gioFor(sent, { id: "gm-1", idField: "message_id", date: new Date(Date.now() + 120000).toUTCString() }), _handleInbound: errTurn });
  assert.equal(sent.length, 1);
  const s = JSON.parse(readFileSync(stateFile(home), "utf8"));
  assert.ok(Object.keys(s.entries).some((k) => k.endsWith("|gm-1")));
});

test("the exit code of the apology send is logged (ids and code only)", async () => {
  const dir = scratch("code"), home = homeDir("code"), sent = [], lines = [];
  await tick(dir, home, { _gio: gioFor(sent, { code: 7 }), _handleInbound: errTurn, log: (m) => lines.push(m) });
  const l = lines.find((m) => m.includes("failure reply") && m.includes("code="));
  assert.ok(l && l.includes("code=7") && !l.includes(DISTINCT) && !l.includes(SENDER));
});

test("a pre-existing claim (another process won) means no send", async () => {
  const home = homeDir("cl"), prev = process.env.CROW_HOME; process.env.CROW_HOME = home;
  try {
    const key = { botId: "b", threadId: "t", messageId: "m", now: Date.now() };
    assert.equal(claimFailureReply(key).ok, true);
    unlinkSync(stateFile(home)); // the record is gone, only the claims remain
    assert.equal(claimFailureReply(key).ok, false);
    assert.equal(claimFailureReply({ ...key, messageId: "m2" }).ok, false, "thread claim still held");
  } finally { if (prev === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = prev; }
});

test("a pre-created message claim blocks the send through the tick", async () => {
  const dir = scratch("pc"), home = homeDir("pc"), sent = [];
  const prev = process.env.CROW_HOME; process.env.CROW_HOME = home;
  try {
    mkdirSync(join(home, "pi-bots", "claims"), { recursive: true, mode: 0o700 });
    writeFileSync(claimPathFor("m|mailbot|th1|m1"), "");
  } finally { if (prev === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = prev; }
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent.length, 0);
});

test("a symlinked pi-bots dir means no send and a logged line", async () => {
  const dir = scratch("sd"), home = homeDir("sd"), sent = [], lines = [];
  const elsewhere = homeDir("sd-else");
  symlinkSync(elsewhere, join(home, "pi-bots"));
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn, log: (m) => lines.push(m) });
  assert.equal(sent.length, 0);
  assert.ok(lines.some((m) => m.includes("failure reply not sent") && m.includes("th1")));
  assert.equal(existsSync(join(elsewhere, "failure-replies.json")), false);
});

test("a symlinked record file means no send", async () => {
  const dir = scratch("sf"), home = homeDir("sf"), sent = [];
  const elsewhere = homeDir("sf-else");
  mkdirSync(join(home, "pi-bots"), { mode: 0o700 });
  writeFileSync(join(elsewhere, "target.json"), "{}");
  symlinkSync(join(elsewhere, "target.json"), stateFile(home));
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent.length, 0);
  assert.equal(readFileSync(join(elsewhere, "target.json"), "utf8"), "{}");
});

test("fail closed: a record that cannot be written means no send", async () => {
  const dir = scratch("fc"), home = homeDir("fc"), sent = [];
  mkdirSync(join(home, "pi-bots", "failure-replies.json"), { recursive: true, mode: 0o700 }); // a directory where the file should be
  await tick(dir, home, { _gio: gioFor(sent), _handleInbound: errTurn });
  assert.equal(sent.length, 0);
});

test("pruning drops entries older than 3 days; cap keeps 500", () => {
  const home = homeDir("pr");
  const prev = process.env.CROW_HOME; process.env.CROW_HOME = home;
  try {
    const t0 = Date.now();
    recordFailureReply({ botId: "b", threadId: "old", messageId: "x", now: t0 - 4 * 86400e3 });
    recordFailureReply({ botId: "b", threadId: "new", messageId: "y", now: t0 });
    let s = JSON.parse(readFileSync(stateFile(home), "utf8"));
    assert.equal(Object.keys(s.entries).some((k) => k.includes("old")), false);
    assert.equal(Object.keys(s.entries).some((k) => k.includes("new")), true);
    for (let i = 0; i < 600; i++) recordFailureReply({ botId: "b", threadId: "t" + i, messageId: "m", now: t0 + i });
    s = JSON.parse(readFileSync(stateFile(home), "utf8"));
    assert.ok(Object.keys(s.entries).length <= 500);
    assert.ok(Object.keys(s.entries).some((k) => k.includes("t599")), "newest kept");
  } finally { if (prev === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = prev; }
});
