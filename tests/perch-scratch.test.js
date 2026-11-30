/**
 * 23b (Perch half): servers/gateway/perch-scratch.js — the scratch folder's
 * creation, link refusal, removal, the gateway-owned registry, the boot sweep
 * and the bounded size walk. Pure file-system work in a temp dir; the sweep's
 * DB is a fake with one execute().
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureScratch, removeScratch, removeScratchFor, removeScratchForBot, sweepScratch, scratchUsage, scratchOver,
  scratchPromptText, SCRATCH_WARN_TEXT, SWEEP_MIN_AGE_MS,
} from "../servers/gateway/perch-scratch.js";

const root = mkdtempSync(join(tmpdir(), "perch-scratch-"));
after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

let n = 0;
function world() {
  const home = join(root, "home" + (++n));
  const sessionDir = join(root, "world" + n);
  mkdirSync(home, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  return { home, sessionDir };
}
const SID = "perchlive-0a1b2c3d";
const SID2 = "perchlive-11111111";
const SID3 = "perchlive-22222222";
const SID4 = "perchlive-33333333";

function age(home, bot, sid) {
  const old = (Date.now() - SWEEP_MIN_AGE_MS - 60_000) / 1000;
  utimesSync(join(home, "perch-scratch", bot, sid + ".json"), old, old);
}
function fakeDb(rows) {
  return {
    calls: 0,
    async execute({ args }) { this.calls++; const r = rows[args[0]]; return { rows: r ? [r] : [] }; },
  };
}

test("ensureScratch makes a mode-700 folder at <sessionDir>/.pi/scratch/<sid> and records it", () => {
  const { home, sessionDir } = world();
  const r = ensureScratch(sessionDir, SID, { crowHome: home, botId: "b1" });
  assert.equal(r.path, join(sessionDir, ".pi", "scratch", SID));
  const st = lstatSync(r.path);
  assert.ok(st.isDirectory());
  assert.equal(st.mode & 0o777, 0o700);
  assert.ok(existsSync(join(home, "perch-scratch", "b1", SID + ".json")));
  // Idempotent: a wake keeps what is there.
  writeFileSync(join(r.path, "keep.txt"), "x");
  ensureScratch(sessionDir, SID, { crowHome: home, botId: "b1" });
  assert.ok(existsSync(join(r.path, "keep.txt")));
});

test("bad ids are refused", () => {
  const { home, sessionDir } = world();
  assert.throws(() => ensureScratch(sessionDir, "../x", { crowHome: home, botId: "b1" }), (e) => e.code === "bad_id");
  assert.throws(() => ensureScratch("relative/dir", SID), (e) => e.code === "bad_id");
  assert.throws(() => ensureScratch(sessionDir, SID, { crowHome: home, botId: "../evil" }), (e) => e.code === "bad_id");
});

test("a symlink planted at .pi/scratch is refused and nothing is made through it", () => {
  const { home, sessionDir } = world();
  const target = mkdtempSync(join(root, "target-"));
  mkdirSync(join(sessionDir, ".pi"));
  symlinkSync(target, join(sessionDir, ".pi", "scratch"));
  assert.throws(() => ensureScratch(sessionDir, SID, { crowHome: home, botId: "b1" }), (e) => e.code === "unsafe_directory");
  assert.deepEqual(readdirSync(target), []);
  assert.equal(removeScratch(sessionDir, SID), false, "removal never goes through the link");
  assert.ok(lstatSync(join(sessionDir, ".pi", "scratch")).isSymbolicLink());
});

test("a symlink planted at <sid> is refused, and removal leaves the link and its target alone", () => {
  const { home, sessionDir } = world();
  const target = mkdtempSync(join(root, "target-"));
  writeFileSync(join(target, "precious"), "x");
  mkdirSync(join(sessionDir, ".pi", "scratch"), { recursive: true });
  symlinkSync(target, join(sessionDir, ".pi", "scratch", SID));
  assert.throws(() => ensureScratch(sessionDir, SID, { crowHome: home, botId: "b1" }), (e) => e.code === "unsafe_directory");
  assert.equal(removeScratch(sessionDir, SID), false);
  assert.ok(existsSync(join(target, "precious")));
});

test("removeScratch removes the folder without following a link inside it", () => {
  const { sessionDir } = world();
  const { path } = ensureScratch(sessionDir, SID);
  const target = mkdtempSync(join(root, "target-"));
  writeFileSync(join(target, "precious"), "x");
  symlinkSync(target, join(path, "link"));
  mkdirSync(join(path, "sub"));
  writeFileSync(join(path, "sub", "f"), "y");
  assert.equal(removeScratch(sessionDir, SID), true);
  assert.ok(!existsSync(path));
  assert.ok(existsSync(join(target, "precious")), "a link inside is removed, never followed");
});

test("removeScratchFor works from the record; removeScratchForBot removes every recorded folder", () => {
  const { home, sessionDir } = world();
  ensureScratch(sessionDir, SID, { crowHome: home, botId: "b2" });
  ensureScratch(sessionDir, SID2, { crowHome: home, botId: "b2" });
  assert.equal(removeScratchFor(home, "b2", SID), true);
  assert.ok(!existsSync(join(sessionDir, ".pi", "scratch", SID)));
  assert.ok(!existsSync(join(home, "perch-scratch", "b2", SID + ".json")));
  assert.equal(removeScratchFor(home, "b2", SID), false, "nothing recorded any more");
  assert.equal(removeScratchForBot(home, "b2"), 1);
  assert.ok(!existsSync(join(sessionDir, ".pi", "scratch", SID2)));
});

test("the sweep removes stopped, archived and row-less folders only; live, held and young ones stay", async () => {
  const { home, sessionDir } = world();
  for (const sid of [SID, SID2, SID3, SID4, "perchlive-44444444", "perchlive-55555555"]) {
    ensureScratch(sessionDir, sid, { crowHome: home, botId: "b3" });
    if (sid !== "perchlive-55555555") age(home, "b3", sid);
  }
  // A folder the gateway never recorded (the bot made it) is not the sweep's.
  mkdirSync(join(sessionDir, ".pi", "scratch", "perchlive-66666666"));
  const db = fakeDb({
    [SID]: { status: "stopped", archived_at: null },
    [SID2]: { status: "waiting-user", archived_at: "2026-11-29T00:00:00Z" },
    // SID3: no row at all
    [SID4]: { status: "waiting-user", archived_at: null },                     // live
    "perchlive-44444444": { status: "stopped", archived_at: null },             // held by the engine
    "perchlive-55555555": { status: "stopped", archived_at: null },             // too young
  });
  const logs = [];
  const r = await sweepScratch({ crowHome: home, db, isLive: (sid) => sid === "perchlive-44444444", log: (m) => logs.push(m) });
  assert.equal(r.removed, 3);
  const left = readdirSync(join(sessionDir, ".pi", "scratch")).sort();
  assert.deepEqual(left, [SID4, "perchlive-44444444", "perchlive-55555555", "perchlive-66666666"]);
  assert.deepEqual(logs, ["[perch] scratch sweep removed 3 folder(s)"]);
});

test("the sweep removes nothing when the session rows cannot be read", async () => {
  const { home, sessionDir } = world();
  ensureScratch(sessionDir, SID, { crowHome: home, botId: "b4" });
  age(home, "b4", SID);
  const db = { async execute() { throw new Error("db down"); } };
  const r = await sweepScratch({ crowHome: home, db, log: () => {} });
  assert.equal(r.removed, 0);
  assert.equal(r.skipped, true);
  assert.ok(existsSync(join(sessionDir, ".pi", "scratch", SID)));
});

test("the sweep never follows a link swapped in after the record was made", async () => {
  const { home, sessionDir } = world();
  ensureScratch(sessionDir, SID, { crowHome: home, botId: "b5" });
  age(home, "b5", SID);
  const target = mkdtempSync(join(root, "target-"));
  writeFileSync(join(target, "precious"), "x");
  rmSync(join(sessionDir, ".pi", "scratch", SID), { recursive: true });
  symlinkSync(target, join(sessionDir, ".pi", "scratch", SID));
  const r = await sweepScratch({ crowHome: home, db: fakeDb({}), log: () => {} });
  assert.equal(r.removed, 0);
  assert.ok(existsSync(join(target, "precious")));
  assert.ok(lstatSync(join(sessionDir, ".pi", "scratch", SID)).isSymbolicLink());
});

test("scratchUsage: lstat-only, bounded by entries and bytes, links never followed", async () => {
  const { sessionDir } = world();
  const { path } = ensureScratch(sessionDir, SID);
  writeFileSync(join(path, "a"), "12345");
  mkdirSync(join(path, "d"));
  writeFileSync(join(path, "d", "b"), "123");
  // A link to a huge file outside is counted as one entry, never its size.
  const outside = mkdtempSync(join(root, "big-"));
  writeFileSync(join(outside, "huge"), "");
  truncateSync(join(outside, "huge"), 2 * 1024 * 1024 * 1024);
  symlinkSync(join(outside, "huge"), join(path, "link"));
  const u = await scratchUsage(path);
  assert.deepEqual(u, { bytes: 8, entries: 4, capped: false });
  assert.equal(scratchOver(u), false);
  const e = await scratchUsage(path, { maxEntries: 2 });
  assert.equal(e.capped, true);
  assert.equal(scratchOver(e), true, "capped counts as over");
  const b = await scratchUsage(path, { limitBytes: 4 });
  assert.equal(b.capped, true);
  writeFileSync(join(path, "big"), "");
  truncateSync(join(path, "big"), 513 * 1024 * 1024);
  assert.equal(scratchOver(await scratchUsage(path)), true);
  assert.deepEqual(await scratchUsage(join(path, "missing")), { bytes: 0, entries: 0, capped: false });
});

test("scratchPromptText names both folders, and the warning only when over", () => {
  assert.equal(scratchPromptText("/w/.pi/scratch/s", "/w/outputs/s"),
    "Scratch folder for your own working files (the owner does not see these): /w/.pi/scratch/s. Put anything the owner should see in /w/outputs/s.");
  assert.ok(scratchPromptText("/a", "/b", { over: true }).endsWith("\n" + SCRATCH_WARN_TEXT));
});

test("runPerchScratchSweep (boot): sweeps with its own db client, closes it, never throws", async () => {
  const { runPerchScratchSweep } = await import("../servers/gateway/boot/post-listen.js");
  const { home, sessionDir } = world();
  ensureScratch(sessionDir, SID, { crowHome: home, botId: "b6" });
  ensureScratch(sessionDir, SID2, { crowHome: home, botId: "b6" });
  age(home, "b6", SID);
  age(home, "b6", SID2);
  let closed = 0;
  const db = Object.assign(fakeDb({ [SID]: { status: "stopped", archived_at: null } }), { close() { closed++; } });
  const removed = await runPerchScratchSweep({ dbFactory: () => db, crowHome: home, isLive: (sid) => sid === SID2 });
  assert.equal(removed, 1);
  assert.equal(closed, 1);
  assert.ok(existsSync(join(sessionDir, ".pi", "scratch", SID2)), "a session the engine holds is never swept");
  assert.equal(await runPerchScratchSweep({ dbFactory: () => { throw new Error("no db"); }, crowHome: home }), 0);
});

// ── review round 2 ─────────────────────────────────────────────────────────

test("I3: a walk root that is a link (or not a directory) reads as empty, never walked", async () => {
  const { sessionDir } = world();
  const target = mkdtempSync(join(root, "big-"));
  writeFileSync(join(target, "f"), "x".repeat(100));
  const link = join(sessionDir, "linkroot");
  symlinkSync(target, link);
  assert.deepEqual(await scratchUsage(link), { bytes: 0, entries: 0, capped: false });
  writeFileSync(join(sessionDir, "plain"), "abc");
  assert.deepEqual(await scratchUsage(join(sessionDir, "plain")), { bytes: 0, entries: 0, capped: false });
});

test("I2: the entry cap applies inside one big directory", async () => {
  const { sessionDir } = world();
  const { path } = ensureScratch(sessionDir, SID);
  for (let i = 0; i < 60; i++) writeFileSync(join(path, "f" + i), "");
  const u = await scratchUsage(path, { maxEntries: 5 });
  assert.equal(u.entries, 5);
  assert.equal(u.capped, true);
});

test("I4a: the record is written before the folder, and removed when the folder cannot be made", () => {
  const { home, sessionDir } = world();
  const target = mkdtempSync(join(root, "target-"));
  mkdirSync(join(sessionDir, ".pi", "scratch"), { recursive: true });
  symlinkSync(target, join(sessionDir, ".pi", "scratch", SID));
  assert.throws(() => ensureScratch(sessionDir, SID, { crowHome: home, botId: "r1" }), (e) => e.code === "unsafe_directory");
  assert.ok(!existsSync(join(home, "perch-scratch", "r1", SID + ".json")), "no record outlives a failed folder");
});

test("I4b: a moved world removes the old folder (through the checked path) before re-recording", () => {
  const { home, sessionDir: oldDir } = world();
  const { sessionDir: newDir } = world();
  ensureScratch(oldDir, SID, { crowHome: home, botId: "mover" });
  writeFileSync(join(oldDir, ".pi", "scratch", SID, "old.txt"), "x");
  ensureScratch(newDir, SID, { crowHome: home, botId: "mover" });
  assert.ok(!existsSync(join(oldDir, ".pi", "scratch", SID)), "the old folder is gone");
  assert.ok(existsSync(join(newDir, ".pi", "scratch", SID)));
  assert.equal(removeScratchFor(home, "mover", SID), true, "the record now names the new world");
  assert.ok(!existsSync(join(newDir, ".pi", "scratch", SID)));
});

test("M3: a symlinked Crow home turns scratch off with ONE log line", async () => {
  const { _resetScratchWarningsForTest } = await import("../servers/gateway/perch-scratch.js");
  _resetScratchWarningsForTest();
  const { home, sessionDir } = world();
  const linkedHome = join(root, "linked-home-" + n);
  symlinkSync(home, linkedHome);
  const logs = [];
  for (const sid of [SID, SID2]) {
    assert.throws(() => ensureScratch(sessionDir, sid, { crowHome: linkedHome, botId: "lk", log: (m) => logs.push(m) }), (e) => e.code === "unsafe_directory");
  }
  assert.deepEqual(logs, ["[perch] scratch folders are off: the Crow home is a symlink"]);
  assert.ok(!existsSync(join(sessionDir, ".pi", "scratch", SID)), "no folder without a record");
});

test("removeScratchForBot leaves a running session's folder for its stop", () => {
  const { home, sessionDir } = world();
  ensureScratch(sessionDir, SID, { crowHome: home, botId: "del" });
  ensureScratch(sessionDir, SID2, { crowHome: home, botId: "del" });
  assert.equal(removeScratchForBot(home, "del", { isRunning: (sid) => sid === SID2 }), 1);
  assert.ok(!existsSync(join(sessionDir, ".pi", "scratch", SID)));
  assert.ok(existsSync(join(sessionDir, ".pi", "scratch", SID2)));
  assert.ok(existsSync(join(home, "perch-scratch", "del", SID2 + ".json")), "its record stays for the stop or the sweep");
});

test("M4: the sweep against a REAL bot_sessions table (repo init-db)", async () => {
  const { execFileSync } = await import("node:child_process");
  const Database = (await import("better-sqlite3")).default;
  const dataDir = mkdtempSync(join(root, "data-"));
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dataDir }, stdio: "pipe", cwd: new URL("..", import.meta.url).pathname,
  });
  const raw = new Database(join(dataDir, "crow.db"));
  const ins = raw.prepare("INSERT INTO bot_sessions (bot_id,gateway_type,gateway_thread_id,kind,status,control,archived_at) VALUES (?,?,?,?,?,?,?)");
  ins.run("rb", "perch", SID, "perch-live", "stopped", "run", null);
  ins.run("rb", "perch", SID2, "perch-live", "waiting-user", "run", "2026-11-29T00:00:00Z");
  ins.run("rb", "perch", SID3, "perch-live", "waiting-user", "run", null);
  // An older stopped row for SID3 does not decide: the newest row does.
  ins.run("rb", "perch", SID4, "perch-live", "stopped", "run", null);
  ins.run("rb", "perch", SID4, "perch-live", "active", "run", null);
  // A non-Perch row with the same thread id is not a Perch session.
  ins.run("rb", "gmail", "perchlive-44444444", "channel", "active", "run", null);
  const db = {
    async execute({ sql, args }) { return { rows: raw.prepare(sql).all(...args) }; },
  };
  const { home, sessionDir } = world();
  for (const sid of [SID, SID2, SID3, SID4, "perchlive-44444444"]) {
    ensureScratch(sessionDir, sid, { crowHome: home, botId: "rb" });
    age(home, "rb", sid);
  }
  const r = await sweepScratch({ crowHome: home, db, log: () => {} });
  raw.close();
  assert.equal(r.removed, 3, JSON.stringify(r));
  assert.deepEqual(readdirSync(join(sessionDir, ".pi", "scratch")).sort(), [SID3, SID4]);
});

test("the in-use probe: the engine registers it at load; bot delete never imports the engine", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../servers/gateway/dashboard/panels/bot-builder/delete-bot.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /perch-interactive/, "importing the engine installs the process-wide bot-def store");
  const { scratchInUseNow, setScratchInUseProbe } = await import("../servers/gateway/perch-scratch.js");
  // The engine's own probe first (it is registered once, at the engine module's load).
  const eng = await import("../servers/gateway/perch-interactive.js");
  eng._setInteractiveEngineForTest({ scratchInUse: (sid) => sid === SID });
  try {
    assert.equal(scratchInUseNow(SID), true, "the engine registered itself at load");
    assert.equal(scratchInUseNow(SID2), false);
  } finally { eng._resetInteractiveEngineForTest(); }
  assert.equal(scratchInUseNow(SID), false, "no resident engine: nothing runs");
  // Then the probe's own rules (this replaces the engine's probe for the rest of this file).
  setScratchInUseProbe(null);
  assert.equal(scratchInUseNow(SID), false, "no probe: nothing runs");
  setScratchInUseProbe(() => { throw new Error("x"); });
  assert.equal(scratchInUseNow(SID), true, "a probe that fails counts as running (keep the folder)");
  setScratchInUseProbe(null);
});
