/**
 * K5 queue STOPGAP (owner's decision): only a change this process can PROVE it queued replays.
 *
 * Queued rows live in `workspace_pending_changes`, in crow.db, which a contained bot can WRITE. Replay used to trust
 * the row's `tool`/`args_json`/`precondition_json`/`actor_json`, so a bot could forge a row — or rewrite one — to act
 * as the owner or as a person (an `actor_json` of `{"kind":"owner"}` proves nothing on its own). Every row is now
 * sealed at enqueue with `<CROW_HOME>/secrets/workspace-queue.key` (queue/seal.js) and verified before ANY apply, and
 * a bot or a peer may not queue at all.
 *
 * ROUND 2 (owner's decision): the KEY is the gate, not the actor's kind. A contained bot's sandbox is never bound
 * `<CROW_HOME>/secrets`, so no bot can read the queue key and no bot can seal a row that replays; the in-process
 * actor can only ever ADD a refusal. So the owner's own gateway-side add-on child — which carries no actor env at all,
 * so `resolveActor` gives `null` — queues and seals exactly like the explicit `{kind:"owner"}` actor, while a bot or a
 * peer (env or `_meta`, local or a paired instance's), and an unknown kind, are refused. `actor_json` is stored as it
 * always was (null stays null, so its author stays "Crow" in a closed-out comment), and the seal covers it. At replay
 * (queue/seal.js `sealOk`) a row whose `actor_json` kind is bot or peer is refused even when its seal verifies.
 *
 * Pinned here: the seal is written and the row replays; a bot or peer call is refused with the EXISTING open-document
 * refusal and writes no row; a forged row, a rewritten row, a copied seal and a key that is missing or unsafe are
 * refused `unsealed` and never touch the file; the live offer and claim gate the same way.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import express from "express";
import { startFakeNextcloud } from "./helpers/workspace-fake-nextcloud.js";
import { connectWorkspace } from "./helpers/workspace-client.js";

const FIX = join(import.meta.dirname, "fixtures", "workspace");
const ROOT = join(import.meta.dirname, "..");
const HANK = { kind: "bot", id: "hank", name: "hank" };
const ACTOR_ENV = ["CROW_ACTOR_KIND", "CROW_ACTOR_BOT_ID", "CROW_ACTOR_BOT_NAME", "CROW_OWNER_NAME"];

let fake, call, close, client, home, db, Q, S, W, getConfig;
before(async () => {
  fake = await startFakeNextcloud(); fake.addFolder("S", { owner: "admin" });
  ({ call, close, client, home } = await connectWorkspace(fake));
  // F1: an explicit db path inside the scratch home, with the real schema (notifications…) from scripts/init-db.js
  const dbPath = join(home, "data", "crow.db");
  execFileSync(process.execPath, [join(ROOT, "scripts", "init-db.js")], { cwd: ROOT, env: { ...process.env, CROW_HOME: home, CROW_DATA_DIR: join(home, "data"), CROW_DB_PATH: dbPath, CROW_DISABLE_NOSTR: "1", CROW_DISABLE_INSTANCE_SYNC: "1" }, stdio: "pipe" });
  db = await (await import("../bundles/workspace/server/db.js")).openWorkspaceDb(dbPath);
  Q = await import("../bundles/workspace/server/queue/store.js");
  S = await import("../bundles/workspace/server/queue/seal.js");
  W = await import("../bundles/workspace/server/queue/worker.js");
  ({ getConfig } = await import("../bundles/workspace/server/config.js"));
});
after(async () => { await close(); fake.close(); });

const put = (n) => fake.addFile(`S/${n}`, readFileSync(join(FIX, "oo-rich.docx")), { owner: "admin" });
const open = (n, users = ["admin"]) => fake.openInEditor(`S/${n}`, users, { releaseAfterMs: 10 ** 9 });
const closeSession = (n, key) => { fake.node(`S/${n}`).lock = null; fake.state.sessions.delete(key); };
const tick = () => W.makeTick({ db, getConfig, clock: { now: () => Date.now(), sleep: async () => {} } })();
const rowOf = (id) => Q.get(db, id);
const status = async (id) => (await call("ws_change_status", { change_id: id })).data;
const md = async (p) => (await call("ws_docs_read", { path: p })).data.markdown;
const countRows = async (path) => Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM workspace_pending_changes WHERE path=?", args: [path] })).rows[0].n);
/**
 * Seal a stored row exactly as the gateway would have (used to build a row that WAS validly sealed): the enqueue seal
 * over its columns, and — since ROUND 6 the gateway seals a row at ENQUEUE too — the state seal over the state columns
 * it carries, at the generation the gateway-held record holds for it.
 */
const sealStored = async (id) => {
  const row = await rowOf(id);
  const seal = S.sealFor(row);
  const generation = G.generationOf(String(id)) ?? 0;
  await db.execute({ sql: "UPDATE workspace_pending_changes SET seal=?, state_seal=? WHERE id=?", args: [seal, S.stateSealFor({ ...row, seal }, {}, { generation }), id] });
  return rowOf(id);
};
/** A gateway-run bot/peer call: the actor rides on the request's _meta (never on the tool arguments). */
const callAs = async (name, args, actor) => JSON.parse((await client.callTool({ name, arguments: args, _meta: { "crow/actor": actor } })).content[0].text);
/** Run `fn` as a caller with NO actor at all (neither bot nor owner). */
async function asNobody(fn) {
  const saved = Object.fromEntries(ACTOR_ENV.map((k) => [k, process.env[k]]));
  for (const k of ACTOR_ENV) delete process.env[k];
  try { return await fn(); } finally { for (const k of ACTOR_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const keyPath = () => S.queueKeyPath(home);
const keyText = () => readFileSync(keyPath(), "utf8");
const restoreKey = (text) => { try { unlinkSync(keyPath()); } catch { /* absent */ } writeFileSync(keyPath(), text, { mode: 0o600 }); };

/**
 * Record a pending row for `file` the way a bot with write access to crow.db would: queue a REAL change first (so
 * every column is exactly what the tools write), cancel it, then re-insert the same columns under a new id with
 * `patch` applied — the bot's own hand on the row.
 */
async function cloneRow(file, newId, patch = {}) {
  const key = open(file);
  const q = await call("ws_docs_find_replace", { path: `S/${file}`, find: "Tortillas", replace: "Totopos" });
  assert.equal(q.data?.queued, true, JSON.stringify(q));
  assert.equal((await call("ws_cancel_change", { change_id: q.data.change_id })).data.state, "cancelled");
  const src = await rowOf(q.data.change_id);
  const val = (col) => (Object.hasOwn(patch, col) ? patch[col] : src[col]);
  await db.execute({
    sql: `INSERT INTO workspace_pending_changes (id,file_id,path,seq,doc_key,tool,args_json,precondition_json,state,open_by_json,requested_by,actor_json,seal,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,'pending','[]',?,?,?,?,?)`,
    args: [newId, src.file_id, src.path, Number(src.seq) + 50, src.doc_key, val("tool"), val("args_json"), src.precondition_json,
      src.requested_by, val("actor_json"), val("seal"), Date.now(), Date.now()],
  });
  return { key, id: newId, path: src.path };
}

test("owner call on an open doc → queued WITH a seal, and the row applies at close", async () => {
  put("s1.docx"); const key = open("s1.docx");
  const r = await call("ws_docs_find_replace", { path: "S/s1.docx", find: "Tortillas", replace: "Totopos" });
  assert.equal(r.success, true, JSON.stringify(r)); assert.equal(r.data.queued, true);
  const row = await rowOf(r.data.change_id);
  assert.match(String(row.seal), /^[0-9a-f]{64}$/, "the row carries a seal");
  assert.equal(JSON.parse(row.actor_json).kind, "owner");
  assert.equal(S.sealOk(row), true, "and it verifies against the instance key");
  // the key file the gateway creates: 32 bytes of hex, 0600, inside the 0700 secrets directory
  assert.equal(readFileSync(keyPath()).length, 64);
  assert.equal(statSync(keyPath()).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "secrets")).mode & 0o777, 0o700);
  closeSession("s1.docx", key);
  await tick();
  assert.equal((await status(r.data.change_id)).state, "applied_close");
  assert.match(await md("S/s1.docx"), /Totopos/);
});

test("the key is created once and never overwritten", () => {
  const before = keyText();
  assert.deepEqual(S.ensureQueueKey(), { created: false }, "an existing key is left alone");
  assert.equal(keyText(), before);
});

test("a bot or a peer is refused at enqueue with the existing open-document refusal — no row", async () => {
  put("s2.docx"); open("s2.docx", ["alex"]);
  const n0 = await countRows("S/s2.docx");
  for (const actor of [HANK, { kind: "peer", instance: "inst-a-1a2b3c4d", from: "wren" }]) {
    const r = await callAs("ws_docs_find_replace", { path: "S/s2.docx", find: "Tortillas", replace: "Totopos" }, actor);
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, "open_in_editor", JSON.stringify(r));
    assert.equal(r.error, 'Alex has "s2.docx" open in the editor.'); // the verbatim refusal (write-protocol.js)
  }
  assert.equal(await countRows("S/s2.docx"), n0, "nothing was queued");
  // ROUND 2: a caller with NO actor at all is the gateway's OWN owner child and now queues (the key is the gate — see
  // "an actor-less call ... queues and seals" below). Cancelled here so the rest of this test reads as before.
  const none = await asNobody(() => call("ws_docs_find_replace", { path: "S/s2.docx", find: "Tortillas", replace: "Totopos" }));
  assert.equal(none.data?.queued, true, JSON.stringify(none));
  assert.equal((await call("ws_cancel_change", { change_id: none.data.change_id })).data.state, "cancelled");
  const nQueued = await countRows("S/s2.docx");
  assert.equal(nQueued, n0 + 1, "exactly one row, and it was cancelled");
  // a person's manual lock answers with ITS own sentence, also verbatim
  fake.addFile("S/s2b.docx", readFileSync(join(FIX, "oo-rich.docx")), { owner: "admin", lock: { type: 0, owner: "alex", displayName: "Alex" } });
  const p = await callAs("ws_docs_append", { path: "S/s2b.docx", markdown: "x" }, HANK);
  assert.equal(p.code, "locked_by_person", JSON.stringify(p));
  assert.equal(p.error, 'Alex locked "s2b.docx" in Workspace. Ask them to unlock it, or try later.');
  assert.equal(await countRows("S/s2b.docx"), 0);
  // store.enqueue refuses a non-owner actor outright, even if a caller bypasses the provider
  await assert.rejects(() => Q.enqueue(db, { fileId: fake.node("S/s2.docx").fileId, path: "S/s2.docx", tool: "ws_docs_append", args: {}, precondition: null, actor: HANK }), { code: "queue_unsealable" });
  // an unknown actor kind may not queue either (only null and "owner" do)
  await assert.rejects(() => Q.enqueue(db, { fileId: fake.node("S/s2.docx").fileId, path: "S/s2.docx", tool: "ws_docs_append", args: {}, precondition: null, actor: { kind: "wizard", id: "x" } }), { code: "queue_unsealable" });
  assert.equal(await countRows("S/s2.docx"), nQueued);
  // and the owner still queues on the very same open file
  const ok = await call("ws_docs_find_replace", { path: "S/s2.docx", find: "Tortillas", replace: "Totopos" });
  assert.equal(ok.data.queued, true, JSON.stringify(ok));
  await call("ws_cancel_change", { change_id: ok.data.change_id });
});

test("a forged row (owner actor_json, no seal) never applies: failed `unsealed`, file unchanged", async () => {
  put("s3.docx");
  const { key, id } = await cloneRow("s3.docx", "pc_forged00001", { seal: null });
  assert.equal((await rowOf(id)).seal, null);
  closeSession("s3.docx", key);
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed"); assert.equal(s.reason, "unsealed");
  assert.doesNotMatch(await md("S/s3.docx"), /Totopos/, "the forged change never reached the file");
});

test("an owner row rewritten after sealing (args_json, tool or actor_json) is refused `unsealed`", async () => {
  const cases = [
    ["s4a.docx", "args_json", (row) => JSON.stringify({ ...JSON.parse(row.args_json), replace: "Tostadas" })],
    ["s4b.docx", "tool", () => "ws_docs_append"],
    ["s4c.docx", "actor_json", () => JSON.stringify(HANK)],
  ];
  for (const [i, [name, col, forged]] of cases.entries()) {
    put(name);
    const { key, id } = await cloneRow(name, `pc_tamper000${i}`);
    assert.equal(S.sealOk(await sealStored(id)), true, `${col}: the row was validly sealed first`);
    await db.execute({ sql: `UPDATE workspace_pending_changes SET ${col}=? WHERE id=?`, args: [forged(await rowOf(id)), id] });
    closeSession(name, key);
    await tick();
    const s = await status(id);
    assert.equal(s.state, "failed", `${col}: ${JSON.stringify(s)}`);
    assert.equal(s.reason, "unsealed", col);
    assert.doesNotMatch(await md(`S/${name}`), /Totopos/, `${col}: the file is untouched`);
  }
});

test("a seal copied from another row is refused on the row it was copied to", async () => {
  put("s5a.docx"); put("s5b.docx");
  const a = await cloneRow("s5a.docx", "pc_copied0001");
  const b = await cloneRow("s5b.docx", "pc_copied0002");
  await sealStored(a.id); const sealedB = await sealStored(b.id);
  await db.execute({ sql: "UPDATE workspace_pending_changes SET seal=? WHERE id=?", args: [sealedB.seal, a.id] });
  closeSession("s5a.docx", a.key); closeSession("s5b.docx", b.key);
  await tick();
  const sa = await status(a.id);
  assert.equal(sa.state, "failed"); assert.equal(sa.reason, "unsealed", "the row id is inside the seal, so a copy never verifies");
  assert.doesNotMatch(await md("S/s5a.docx"), /Totopos/);
  assert.equal((await status(b.id)).state, "applied_close", "the row the seal belongs to still applies");
  assert.match(await md("S/s5b.docx"), /Totopos/);
});

test("a key this process cannot read: the owner call refuses instead of queueing, and a sealed row no longer replays", async () => {
  put("s6.docx"); const key = open("s6.docx");
  const queued = await call("ws_docs_find_replace", { path: "S/s6.docx", find: "Tortillas", replace: "Totopos" });
  assert.equal(queued.data.queued, true, JSON.stringify(queued));
  const text = keyText();
  unlinkSync(keyPath());
  try {
    const n0 = await countRows("S/s6.docx");
    const r = await call("ws_docs_append", { path: "S/s6.docx", markdown: "Sin llave." });
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, "open_in_editor", "the same refusal any write that is not queued gets");
    assert.equal(await countRows("S/s6.docx"), n0, "no unsealed row was written");
    // a row sealed earlier cannot be verified without the key either: it is refused, never applied
    closeSession("s6.docx", key);
    await tick();
    const s = await status(queued.data.change_id);
    assert.equal(s.state, "failed"); assert.equal(s.reason, "unsealed");
    assert.doesNotMatch(await md("S/s6.docx"), /Totopos/);
  } finally { restoreKey(text); }
});

test("an unsafe key file (group/other bits, or a symlink) is treated as unreadable: refuse, never use it", async () => {
  put("s7.docx"); open("s7.docx");
  const text = keyText();
  try {
    chmodSync(keyPath(), 0o644);
    const r = await call("ws_docs_append", { path: "S/s7.docx", markdown: "Modo." });
    assert.equal(r.code, "open_in_editor", JSON.stringify(r));
    assert.equal(await countRows("S/s7.docx"), 0, "nothing was queued");
    assert.equal(S.sealOk({ id: "pc_x", file_id: 1, path: "S/s7.docx", seq: 1, tool: "ws_docs_append", args_json: "{}", actor_json: JSON.stringify({ kind: "owner", name: "" }), seal: "0".repeat(64) }), false);
    // a symlink at the key path (even to a perfectly good key file) is refused, never followed
    unlinkSync(keyPath());
    const real = join(home, "secrets", "elsewhere.key");
    writeFileSync(real, text, { mode: 0o600 });
    symlinkSync(real, keyPath());
    const s = await call("ws_docs_append", { path: "S/s7.docx", markdown: "Enlace." });
    assert.equal(s.code, "open_in_editor", JSON.stringify(s));
    assert.equal(await countRows("S/s7.docx"), 0);
  } finally { try { unlinkSync(keyPath()); } catch { /* absent */ } restoreKey(text); }
});

test("live path: an unsealed row is never offered nor claimed; the very same row sealed is offered", async () => {
  put("s8.docx"); const key = open("s8.docx");
  const { id } = await cloneRow("s8.docx", "pc_liveforged1", { seal: null });
  const { liveRouter } = await import("../bundles/workspace/server/live/routes-live.js");
  const app = express();
  app.use("/api/workspace/live/v1", liveRouter({ Router: express.Router, json: express.json, db, getConfig, clock: { now: () => Date.now() } }));
  const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const sign = (payload) => { const h = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}`; return `${h}.${createHmac("sha256", "jwt").update(h).digest("base64url")}`; };
  const jwt = sign({ document: { key, permissions: { edit: true } }, editorConfig: { user: { id: "ocinst_admin", name: "admin" } }, exp: Math.floor(Date.now() / 1000) + 3600 });
  const get = () => fetch(`${base}/api/workspace/live/v1/pending?key=${key}&pv=0.2.0`, { headers: { Authorization: `Bearer ${jwt}` } });
  const claim = () => fetch(`${base}/api/workspace/live/v1/claim`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt}` }, body: JSON.stringify({ change_id: id, pv: "0.2.0" }) });
  try {
    const offered = await get();
    assert.equal(offered.status, 200);
    assert.deepEqual(await offered.json(), [], "an unsealed row is never handed to the editor");
    assert.equal((await claim()).status, 409, "and never claimed");
    assert.equal((await rowOf(id)).state, "pending", "the claim changed nothing");
    // the same row, sealed with the instance key: offered and claimable — so the gate is exactly the seal
    await sealStored(id);
    const list = await (await get()).json();
    assert.deepEqual(list.map((x) => x.change_id), [id]);
    assert.equal((await claim()).status, 200);
  } finally { server.close(); }
});

test("ws_undo_last_change on a forged row is `bad_version_id` (a row the tools did not seal was not issued by Crow)", async () => {
  put("s9.docx");
  const { key, id } = await cloneRow("s9.docx", "pc_forgedundo", { seal: null });
  await db.execute({ sql: "UPDATE workspace_pending_changes SET state='applied_live', inverse_json=? WHERE id=?", args: [JSON.stringify([{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas" } }]), id] });
  const u = await call("ws_undo_last_change", { path: "S/s9.docx", version_id: id });
  assert.equal(u.success, false, JSON.stringify(u));
  assert.equal(u.code, "bad_version_id", JSON.stringify(u));
  const rows = Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM workspace_pending_changes WHERE path='S/s9.docx'", args: [] })).rows[0].n);
  assert.equal(rows, 2, "no inverse row was queued (the cancelled source and the forged row only)");
  closeSession("s9.docx", key);
});

/* ── ROUND 2: the KEY is the gate, not the actor's kind ──────────────────────────────────────────────────────
 * In production the owner reaches the Workspace tools through the GATEWAY's own add-on child, which carries no
 * actor env (no CROW_ACTOR_KIND, no _meta), so `resolveActor` gives null. Only scripts/generate-mcp-config.js ever
 * sets an owner actor. Requiring {kind:"owner"} therefore made queueing dead for the owner himself. Instead: a write
 * may be queued (and sealed) when the in-process actor is NOT a bot and NOT a peer — null included — AND the key is
 * readable, because a contained bot's sandbox never has `<CROW_HOME>/secrets` bound and so can never seal a row. */

/** Run `fn` with exactly these env vars set (the actor env a pi bot's stdio server — or nobody — carries). */
async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) process.env[k] = v;
  try { return await fn(); } finally { for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

test("an actor-less call (the gateway's own owner child) queues and seals with the key readable, replays at close, and its author is still 'Crow'", async () => {
  put("q1.docx"); const key = open("q1.docx");
  const r = await asNobody(() => call("ws_docs_add_comment", { path: "S/q1.docx", content: "Sin actor.", quoted_text: "Tortillas" }));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.data.queued, true, JSON.stringify(r));
  const row = await rowOf(r.data.change_id);
  assert.equal(row.actor_json, "null", "the actor is stored as it always was: null stays null");
  assert.match(String(row.seal), /^[0-9a-f]{64}$/, "the row carries a seal");
  assert.equal(S.sealOk(row), true, "a null-actor row verifies against the instance key");
  closeSession("q1.docx", key);
  await tick();
  assert.equal((await status(r.data.change_id)).state, "applied_close");
  const list = (await call("ws_docs_list_comments", { path: "S/q1.docx" })).data.comments;
  assert.equal(list.at(-1)?.content, "Sin actor.");
  assert.equal(list.at(-1)?.author, "Crow", "a null actor still authors as 'Crow', exactly as before");
});

test("an actor-less call with the key missing is REFUSED with the existing open-document refusal — no row", async () => {
  put("q2.docx"); open("q2.docx", ["alex"]);
  const text = keyText(); unlinkSync(keyPath());
  try {
    const r = await asNobody(() => call("ws_docs_append", { path: "S/q2.docx", markdown: "Sin llave." }));
    assert.equal(r.success, false, JSON.stringify(r));
    assert.equal(r.code, "open_in_editor", JSON.stringify(r));
    assert.equal(r.error, 'Alex has "q2.docx" open in the editor.');
    assert.equal(await countRows("S/q2.docx"), 0, "no unsealed row was written: the key is the gate");
  } finally { restoreKey(text); }
});

test("a _meta bot and a _meta peer are refused even with the key readable — no row", async () => {
  put("q3.docx"); open("q3.docx", ["alex"]);
  const actors = [HANK, { kind: "bot", id: "wren@inst-b-1a2b3c4d", name: "wren", instance: "inst-b-1a2b3c4d", from: "wren" }, { kind: "peer", instance: "inst-a-1a2b3c4d", from: "wren" }];
  for (const actor of actors) {
    const r = await callAs("ws_docs_find_replace", { path: "S/q3.docx", find: "Tortillas", replace: "Totopos" }, actor);
    assert.equal(r.success, false, `${actor.kind}: ${JSON.stringify(r)}`);
    assert.equal(r.code, "open_in_editor", `${actor.kind}: ${JSON.stringify(r)}`);
    assert.equal(r.error, 'Alex has "q3.docx" open in the editor.');
  }
  assert.equal(await countRows("S/q3.docx"), 0, "nothing was queued");
  // the same open file, from the gateway's own child (no actor): queued, so the refusals above are about the actor
  const ok = await asNobody(() => call("ws_docs_find_replace", { path: "S/q3.docx", find: "Tortillas", replace: "Totopos" }));
  assert.equal(ok.data?.queued, true, JSON.stringify(ok));
  await call("ws_cancel_change", { change_id: ok.data.change_id });
});

test("an env bot is refused even with the key readable — no row", async () => {
  put("q4.docx"); open("q4.docx", ["alex"]);
  const r = await withEnv({ CROW_ACTOR_KIND: "bot", CROW_ACTOR_BOT_ID: "hank", CROW_ACTOR_BOT_NAME: "hank" },
    () => call("ws_docs_append", { path: "S/q4.docx", markdown: "Soy un bot." }));
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.code, "open_in_editor", JSON.stringify(r));
  assert.equal(r.error, 'Alex has "q4.docx" open in the editor.');
  assert.equal(await countRows("S/q4.docx"), 0, "nothing was queued");
});

test("a row sealed with a bot or a peer actor_json is refused at replay even though its seal verifies", async () => {
  const cases = [["q5a.docx", "pc_botsealed1", HANK], ["q5b.docx", "pc_peersealed", { kind: "peer", instance: "inst-a-1a2b3c4d", from: "wren" }]];
  for (const [name, newId, actor] of cases) {
    put(name);
    const { key, id } = await cloneRow(name, newId, { actor_json: JSON.stringify(actor) });
    // built by calling the seal function DIRECTLY: the HMAC is recomputed over this exact row, so the seal really does
    // verify — the refusal can only come from the actor rule (defense in depth), never from a broken seal.
    const sealed = await sealStored(id);
    assert.equal(sealed.seal, S.sealFor(sealed), `${actor.kind}: the seal is the correct HMAC for this row`);
    assert.equal(S.sealOk(sealed), false, `${actor.kind}: a bot/peer actor_json never verifies`);
    closeSession(name, key);
    await tick();
    const s = await status(id);
    assert.equal(s.state, "failed", `${actor.kind}: ${JSON.stringify(s)}`);
    assert.equal(s.reason, "unsealed", actor.kind);
    assert.doesNotMatch(await md(`S/${name}`), /Totopos/, `${actor.kind}: the file is untouched`);
  }
});

/* ── ROUND 3: undo trusts only SEALED state, and a terminal row can never be rolled back ─────────────────────
 * Two gaps an automated security review found in rounds 1–2:
 *  1. Undo read `inverse_json` (and `version_id`) straight from the row and enqueued a NEW, freshly sealed OWNER row
 *     from it — so a bot that PLANTED a value in those columns laundered it into an owner instruction with a valid
 *     seal. Those columns are now covered by a second, STATE seal (`state_seal`: state + version_id + inverse_json +
 *     result_json, same key), written by the key holder on every post-enqueue write, and undo verifies it first.
 *  2. A bot could copy a terminal row's state back to `pending` (with or without an OLDER, validly sealed state) and
 *     have it applied a second time. The gateway now keeps <CROW_HOME>/secrets/workspace-queue-terminal.json (0600,
 *     written atomically BEFORE the row moves, never writable by a bot) and every claim / offer / apply refuses a
 *     recorded id, whatever the `state` column says; an unreadable record closes the queue entirely.
 * Pinned here: a planted `inverse_json` and a planted `version_id` are never laundered into a queued owner change; a
 * rolled-back applied row is never re-applied, even with a perfectly replayed older state seal; an unsafe or missing
 * terminal record refuses claims, offers and applies; the record prunes past retention; and the normal flows
 * (queue → apply → undo, and live claim → ack → verify) still work. */

const T = await import("../bundles/workspace/server/queue/terminal.js");
const { findReplace } = await import("../bundles/workspace/server/ooxml/docx-edit.js");
const { openDocx } = await import("../bundles/workspace/server/ooxml/docx-model.js");

/** What ONLYOFFICE's own save does: new bytes, new etag (the live edit really lands in the file). */
const editorSave = async (path, fn) => {
  const d = openDocx(fake.node(path).bytes); fn(d);
  fake.node(path).bytes = Buffer.from(d.pkg.save()); fake.node(path).etag = `"editor-${Math.random()}"`;
};
/** Simulate the live plugin through the queue's own transitions (as tests/workspace-queue.test.js does): claim, then ack. */
const liveApplied = async (id, inverse) => {
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin" }), true);
  assert.equal(await Q.cas(db, id, "claimed_live", "applied_live", { inverse_json: inverse ? JSON.stringify(inverse) : null }), true);
};
const terminalPath = () => T.terminalRecordPath(home);
const totalPuts = () => fake.calls.filter((c) => c.method === "PUT").length;
const occurrences = (text, needle) => String(text).split(needle).length - 1;

/** A live plugin endpoint for this db/file (same shape as the live test above): offers and claims only. */
async function liveFor(key) {
  const { liveRouter } = await import("../bundles/workspace/server/live/routes-live.js");
  const app = express();
  app.use("/api/workspace/live/v1", liveRouter({ Router: express.Router, json: express.json, db, getConfig, clock: { now: () => Date.now() } }));
  const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const sign = (payload) => { const h = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}`; return `${h}.${createHmac("sha256", "jwt").update(h).digest("base64url")}`; };
  const jwt = sign({ document: { key, permissions: { edit: true } }, editorConfig: { user: { id: "ocinst_admin", name: "admin" } }, exp: Math.floor(Date.now() / 1000) + 3600 });
  const headers = { Authorization: `Bearer ${jwt}` };
  return {
    close: () => server.close(),
    offer: async () => { const r = await fetch(`${base}/api/workspace/live/v1/pending?key=${key}&pv=0.2.0`, { headers }); assert.equal(r.status, 200, "the token is valid, so the answer is about the row"); return r.json(); },
    claim: async (id) => (await fetch(`${base}/api/workspace/live/v1/claim`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ change_id: id, pv: "0.2.0" }) })).status,
  };
}

test("R3: a planted inverse_json on an applied, sealed row is never laundered into a queued owner change", async () => {
  put("t1.docx"); const key = open("t1.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/t1.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  await liveApplied(id, [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]);
  const sealed = await rowOf(id);
  assert.equal(typeof sealed.state_seal, "string", "the live ack seals the state it wrote");
  assert.equal(S.stateSealOk(sealed), true, "and the seal verifies");
  await editorSave("S/t1.docx", (d) => findReplace(d, [{ find: "Tortillas", replace: "Totopos" }]));
  const n0 = await countRows("S/t1.docx");
  // the bot's own hand on the row: an inverse Crow would happily enqueue (allowed tool, same file) — only the seal says no
  await db.execute({ sql: "UPDATE workspace_pending_changes SET inverse_json=? WHERE id=?", args: [JSON.stringify([{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Cebollas", expect_count: 1 } }]), id] });
  assert.equal(S.stateSealOk(await rowOf(id)), false, "the planted value breaks the state seal");
  const u = await call("ws_undo_last_change", { path: "S/t1.docx", version_id: id });
  assert.equal(u.success, false, JSON.stringify(u));
  assert.equal(u.code, "undo_via_versions", JSON.stringify(u));
  assert.equal(await countRows("S/t1.docx"), n0, "no inverse row was queued from the planted value");
  assert.equal((await rowOf(id)).state, "applied_live", "the applied row is left as it was");
  closeSession("t1.docx", key);
});

test("R3: a planted version_id on an applied row is refused — no version restore", async () => {
  put("t2.docx");
  const k1 = open("t2.docx");
  const a = (await call("ws_docs_find_replace", { path: "S/t2.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  closeSession("t2.docx", k1); await tick();
  const k2 = open("t2.docx");
  const b = (await call("ws_docs_find_replace", { path: "S/t2.docx", find: "Totopos", replace: "Tostadas" })).data.change_id;
  closeSession("t2.docx", k2); await tick();
  const rowA = await rowOf(a), rowB = await rowOf(b);
  assert.equal(rowA.state, "applied_close"); assert.equal(rowB.state, "applied_close");
  assert.equal(S.stateSealOk(rowB), true, "the close-time apply sealed the state it wrote");
  assert.notEqual(rowA.version_id, rowB.version_id, "each apply has its own undo id");
  // the bot points B's undo at A's version — a REAL version of this file, which would wipe both edits
  await db.execute({ sql: "UPDATE workspace_pending_changes SET version_id=? WHERE id=?", args: [rowA.version_id, b] });
  assert.equal(S.stateSealOk(await rowOf(b)), false, "the planted undo id breaks the state seal");
  const before = totalPuts();
  const u = await call("ws_undo_last_change", { path: "S/t2.docx", version_id: b });
  assert.equal(u.success, false, JSON.stringify(u));
  assert.ok(["undo_via_versions", "bad_version_id"].includes(u.code), JSON.stringify(u));
  assert.equal(totalPuts(), before, "no restore was written");
  const text = await md("S/t2.docx");
  assert.match(text, /Tostadas/, "both edits are still in the file");
  assert.doesNotMatch(text, /Tortillas/, "nothing was restored behind the person's back");
});

test("R3: an applied row rolled back to pending — stale seal, no seal, or an OLDER valid one — is never re-applied", async () => {
  put("t3.docx");
  const key = open("t3.docx");
  const id = (await call("ws_docs_append", { path: "S/t3.docx", markdown: "Rollback." })).data.change_id;
  // a live claim that applied NOTHING puts the row back to pending with a VALID pending state seal: the older seal a
  // rollback replays. `applied.executed_nothing` is the ack's own "applied_nothing: true" path in routes-live.js.
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin" }), true);
  assert.equal(await Q.cas(db, id, "claimed_live", "pending", { lease_until: null, lease_owner: null, result_json: JSON.stringify({ live_failed: "error" }) }), true);
  const pendingEra = await rowOf(id);
  assert.equal(S.stateSealOk(pendingEra), true, "the ack-failure path sealed the pending state it restored");
  closeSession("t3.docx", key);
  await tick();
  const applied = await rowOf(id);
  assert.equal(applied.state, "applied_close", JSON.stringify(applied));
  assert.equal(S.stateSealOk(applied), true, "the apply re-sealed");
  const once = occurrences(await md("S/t3.docx"), "Rollback.");
  assert.equal(once, 1, "the change is in the file exactly once");
  assert.equal(T.readTerminalRecord(home).ids.has(id), true, "the terminal record holds the applied id");
  const tries = [
    ["its own (now stale) state seal", { state_seal: applied.state_seal, result_json: applied.result_json, version_id: applied.version_id }],
    ["no state seal at all", { state_seal: null, result_json: applied.result_json, version_id: applied.version_id }],
    ["an OLDER, validly sealed pending state", { state_seal: pendingEra.state_seal, result_json: pendingEra.result_json, version_id: pendingEra.version_id }],
  ];
  for (const [what, patch] of tries) {
    await db.execute({ sql: "UPDATE workspace_pending_changes SET state='pending', state_seal=?, result_json=?, version_id=? WHERE id=?", args: [patch.state_seal, patch.result_json, patch.version_id, id] });
    if (patch.state_seal === pendingEra.state_seal) assert.equal(S.stateSealOk(await rowOf(id)), true, `${what}: the replayed state seal really does verify`);
    await tick();
    const s = await status(id);
    assert.equal(s.state, "failed", `${what}: ${JSON.stringify(s)}`);
    assert.equal(s.reason, "unsealed", what);
    assert.equal(occurrences(await md("S/t3.docx"), "Rollback."), once, `${what}: never applied a second time`);
  }
});

test("R3: an unsafe or missing terminal record closes the queue — nothing is offered, claimed or applied", async () => {
  const rec = terminalPath();
  put("t4.docx");
  const key = open("t4.docx");
  const id = (await call("ws_docs_append", { path: "S/t4.docx", markdown: "Con registro." })).data.change_id;
  const before = await md("S/t4.docx");
  assert.equal(statSync(rec).mode & 0o777, 0o600, "the gateway creates the record 0600 inside the 0700 secrets directory");
  assert.equal(statSync(join(home, "secrets")).mode & 0o777, 0o700);
  assert.equal(T.readTerminalRecord(home).ok, true);
  const live = await liveFor(key);
  try {
    // (1) a record other users can read is not trusted: no offer, no claim, no apply
    chmodSync(rec, 0o644);
    assert.deepEqual(await live.offer(), [], "no offer while the terminal record is untrusted");
    assert.equal(await live.claim(id), 409, "no claim either");
    assert.equal((await rowOf(id)).state, "pending", "and the refused claim changed nothing");
    closeSession("t4.docx", key);
    await tick();
    assert.equal((await rowOf(id)).state, "pending", "no apply while the terminal record is untrusted");
    assert.equal(await md("S/t4.docx"), before, "nothing was written");
    // (2) no record at all: the same refusal (a bot cannot reach it, but a same-uid process could delete it)
    chmodSync(rec, 0o600); unlinkSync(rec);
    const key2 = open("t4.docx");
    const live2 = await liveFor(key2);
    try {
      assert.deepEqual(await live2.offer(), [], "a missing record is not 'no terminals'");
      assert.equal(await live2.claim(id), 409);
    } finally { live2.close(); }
    closeSession("t4.docx", key2);
    await tick();
    assert.equal((await rowOf(id)).state, "pending", "a missing record closes the queue too");
  } finally {
    live.close();
    try { chmodSync(rec, 0o600); } catch { /* absent */ }
    S.ensureQueueKey(); // what the gateway does at boot: create the key and the terminal record if they are not there
  }
  await tick();
  assert.equal((await status(id)).state, "applied_close", "with the record back, the change applies at close");
  assert.equal(T.readTerminalRecord(home).ids.has(id), true, "and the apply recorded its terminal id");
});

test("R3: the terminal record prunes past the queue's retention plus a day, and keeps recent ids", async () => {
  assert.equal(T.TERMINAL_RETENTION_MS, Q.EXPIRY_MS + 86400e3, "retention follows the queue's own expiry constant");
  const at = Date.now();
  const old = { id: "pc_oldterminal01", at: at - T.TERMINAL_RETENTION_MS - 60000 };
  const recent = { id: "pc_recentterm001", at: at - 60000 };
  const fresh = "pc_freshterm0001";
  T.noteTerminal(old.id, { at: old.at });
  T.noteTerminal(recent.id, { at: recent.at });
  T.noteTerminal(fresh, { at }); // every write prunes
  const ids = T.readTerminalRecord(home).ids;
  assert.equal(ids.has(old.id), false, "an id past retention is dropped");
  assert.equal(ids.has(recent.id), true, "a recent one is kept");
  assert.equal(ids.has(fresh), true, "and so is the one just written");
  T.clearTerminal(fresh);
  assert.equal(T.readTerminalRecord(home).ids.has(fresh), false, "clearTerminal drops one (the quick-edit reopen path)");
  T.clearTerminal(recent.id);
});

test("R3: the normal flows still work — owner queue → apply at close → undo, and live claim → ack → verify", async () => {
  put("t5.docx"); const key = open("t5.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/t5.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  assert.equal(typeof (await rowOf(id)).state_seal, "string", "a freshly enqueued row carries its enqueue-time state seal (ROUND 6: there is no 'untouched, exactly as enqueued' branch any more)");
  assert.equal(S.sealedGeneration(await rowOf(id)), 0, "and that seal states generation 0");
  closeSession("t5.docx", key);
  await tick();
  assert.equal((await status(id)).state, "applied_close");
  assert.equal(S.stateSealOk(await rowOf(id)), true, "the apply sealed the state it wrote");
  const u = await call("ws_undo_last_change", { path: "S/t5.docx", version_id: id });
  assert.equal(u.success, true, JSON.stringify(u));
  const back = await md("S/t5.docx");
  assert.match(back, /Tortillas/, "the version undo put the text back");
  assert.doesNotMatch(back, /Totopos/);

  put("t6.docx"); const key6 = open("t6.docx");
  const id6 = (await call("ws_docs_find_replace", { path: "S/t6.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  const inverse = [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }];
  await liveApplied(id6, inverse);
  assert.equal((await status(id6)).state, "applied_live");
  assert.equal(S.stateSealOk(await rowOf(id6)), true, "the live ack sealed inverse_json");
  await editorSave("S/t6.docx", (d) => findReplace(d, [{ find: "Tortillas", replace: "Totopos" }]));
  closeSession("t6.docx", key6);
  await tick();
  assert.equal((await status(id6)).verified, true, "the saved file verifies the live change");
  assert.equal(S.stateSealOk(await rowOf(id6)), true, "and verify re-seals");
  const u6 = await call("ws_undo_last_change", { path: "S/t6.docx", version_id: id6 });
  assert.equal(u6.success, true, JSON.stringify(u6)); assert.equal(u6.data.queued, true);
  assert.equal(typeof (await rowOf(u6.data.change_id)).state_seal, "string", "a queued inverse carries its own enqueue-time state seal");
  assert.equal(S.sealedGeneration(await rowOf(u6.data.change_id)), 0, "and it starts at generation 0");
  await tick();
  assert.equal((await status(u6.data.change_id)).state, "applied_close");
  assert.match(await md("S/t6.docx"), /Tortillas/, "the queued inverse took the live edit back out");
});

/* ── ROUND 4: verify, then re-seal ──────────────────────────────────────────────────────────────────────────
 * The root bug a review found in rounds 1–3: the KEY HOLDER re-sealed rows it had never verified, so bot-written data
 * was laundered into a valid seal through Crow's own key. Two end-to-end bypasses were verified:
 *
 *  B1  `setPath` re-sealed EVERY row of a file_id. A bot inserted its own unsealed row for a real file_id with a path
 *      that sorts first and does not exist, so the close-time worker stat'ed that path, found the file by id and asked
 *      `setPath` to fix the paths — which sealed the bot's row. It sorted before the owner's row and ran its args.
 *  B2  a bot set `inverse_json` on an applied, sealed row and NULLed `state_seal`. The absent seal was read as
 *      "untouched since enqueue", so `verifyLive` did not refuse, `markVerified` RE-SEALED the planted value and undo
 *      turned it into a freshly sealed owner change.
 *
 * The rule now (queue/seal.js `verifyRow`, the ONLY judgement of a stored row): the enqueue seal verifies over the
 * stored columns; the state seal verifies over the current post-enqueue columns AND the current enqueue seal; OR, with
 * no state seal, the row is EXACTLY as enqueued (pending, claim_count/verified 0, every other post-enqueue column NULL).
 * Every key-holder write (`cas`, `sealColumns`, `markVerified`, `recoverStranded`, `setPath`, `claimUndo`,
 * `releaseUndo`) judges the row it read BEFORE computing a seal, and a row that fails is refused — moved to `failed`
 * with reason `unsealed`, its id recorded terminal, and never re-sealed — while the UPDATE also pins the exact seal and
 * state seal it verified. `created_at` (the row's age) and `requested_by` joined the enqueue seal; `claim_count`,
 * `verified`, the lease columns and `open_by_json` joined the state seal; the label versions are new, so no old seal can
 * verify under the new inputs. Pinned here: both bypasses, one refusal per write site, the age rule (S1), the claim
 * count (S2), and that the ordinary flows still work.
 */

/** Insert a row the way a bot with crow.db write access would: every column its own hand, no seal of ours. */
const botRow = async ({ id, fileId, path, seq, tool, args, precondition = null, actorJson = null }) => db.execute({
  sql: `INSERT INTO workspace_pending_changes (id,file_id,path,seq,doc_key,tool,args_json,precondition_json,state,open_by_json,requested_by,actor_json,seal,created_at,updated_at)
    VALUES (?,?,?,?,NULL,?,?,?,'pending','[]','bot',?,NULL,?,?)`,
  args: [id, Number(fileId), path, Number(seq), tool, JSON.stringify(args), JSON.stringify(precondition), actorJson, Date.now(), Date.now()],
});
const reasonOf = (row) => { try { return JSON.parse(row.result_json || "{}").reason; } catch { return null; } };

/** Assert one key-holder write REFUSED the row: false back, nothing re-sealed, `failed: unsealed`, id recorded terminal. */
async function refusedWrite(what, id, wrote) {
  assert.equal(await wrote, false, `${what}: the write is refused`);
  const row = await rowOf(id);
  assert.equal(row.state, "failed", `${what}: ${JSON.stringify(row)}`);
  assert.equal(reasonOf(row), "unsealed", what);
  assert.equal(T.readTerminalRecord(home).ids.has(String(id)), true, `${what}: the id is recorded terminal`);
  return row;
}

test("R4/B1: a bot's unsealed row for a real file_id, with a path that sorts first and does not exist, is never sealed by setPath", async () => {
  put("u1.docx");
  const key = open("u1.docx"); // admin has it open, so the owner's write queues instead of landing
  const owner = await call("ws_docs_find_replace", { path: "S/u1.docx", find: "Tortillas", replace: "Totopos" });
  assert.equal(owner.data?.queued, true, JSON.stringify(owner));
  const src = await rowOf(owner.data.change_id);
  const forged = "pc_botpath00001";
  // the bot's row: the SAME file_id, a path that sorts BEFORE the real one and does not exist, its own args for the real
  // file (so they would run against it), a copied precondition, and no seal — nothing here the worker can verify
  await botRow({ id: forged, fileId: src.file_id, path: "A/gone.docx", seq: 0, tool: "ws_docs_find_replace",
    args: { path: "S/u1.docx", find: "Tortillas", replace: "BOT" }, precondition: JSON.parse(src.precondition_json) });
  closeSession("u1.docx", key);
  // the tick stats MIN(path) = "A/gone.docx", gets not_found, finds the file again by id and calls setPath
  await tick();
  const row = await rowOf(forged);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal((await status(forged)).reason, "unsealed");
  assert.equal(S.sealOk(row), false, "setPath never gave the bot's row a valid seal");
  assert.equal(S.verifyRow(row).ok, false, "and it never will: the refusal is what is sealed");
  const text = await md("S/u1.docx");
  assert.match(text, /Totopos/, "the owner's own row on that file still applies normally");
  assert.doesNotMatch(text, /BOT/, "the bot's args never ran");
  assert.equal((await status(owner.data.change_id)).state, "applied_close");
});

test("R4/B2: a state seal dropped off an applied_live row is never re-sealed — verifyLive and markVerified refuse, undo goes via versions", async () => {
  put("u2.docx");
  const key = open("u2.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/u2.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  await liveApplied(id, [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]);
  assert.equal(S.stateSealOk(await rowOf(id)), true, "the live ack sealed the state it wrote");
  await editorSave("S/u2.docx", (d) => findReplace(d, [{ find: "Tortillas", replace: "Totopos" }]));
  // the bot's own hand: a planted inverse plus a NULLed state seal (which used to read as "untouched since enqueue")
  await db.execute({ sql: "UPDATE workspace_pending_changes SET inverse_json=?, state_seal=NULL WHERE id=?", args: [JSON.stringify([{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "CEBOLLAS", expect_count: 1 } }]), id] });
  const planted = await rowOf(id);
  assert.equal(S.verifyRow(planted).ok, false, "an applied row with no state seal does not verify");
  // undo BEFORE anything re-seals: the row relates to a change Crow cannot prove, so it answers through versions
  const n0 = await countRows("S/u2.docx");
  const u = await call("ws_undo_last_change", { path: "S/u2.docx", version_id: id });
  assert.equal(u.success, false, JSON.stringify(u));
  assert.equal(u.code, "undo_via_versions", JSON.stringify(u));
  assert.equal(await countRows("S/u2.docx"), n0, "no inverse row was queued from the planted value");
  // verifyLive refuses the row even though the saved file DOES hold the real edit
  const { verifyLive } = await import("../bundles/workspace/server/queue/apply.js");
  const out = await verifyLive(db, await rowOf(id), fake.node("S/u2.docx").bytes);
  assert.equal(out.state, "failed", JSON.stringify(out));
  assert.equal(out.reason, "unsealed");
  const after = await rowOf(id);
  assert.equal(after.state, "failed");
  assert.equal(Number(after.verified), 0, "never marked verified");
  assert.equal(S.stateSealOk({ ...after, state: "applied_live" }), false, "no seal was ever written over the planted content as applied");
  assert.equal(await Q.markVerified(db, id), false, "markVerified does not re-seal it either");
  closeSession("u2.docx", key);
  await tick();
  assert.equal((await rowOf(id)).state, "failed");
  const text = await md("S/u2.docx");
  assert.match(text, /Totopos/);
  assert.doesNotMatch(text, /CEBOLLAS/, "the planted inverse never reached the file");
  assert.equal(occurrences(text, "Totopos"), 1, "never applied a second time");
});

test("R4/write site: cas refuses a row rewritten after enqueue instead of re-sealing it", async () => {
  put("u3.docx");
  const key = open("u3.docx");
  const id = (await call("ws_docs_append", { path: "S/u3.docx", markdown: "Uno." })).data.change_id;
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin" }), true);
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "the claim sealed what it wrote");
  await db.execute({ sql: "UPDATE workspace_pending_changes SET claim_count=7 WHERE id=?", args: [id] }); // one post-enqueue column
  const row = await refusedWrite("cas", id, Q.cas(db, id, "claimed_live", "applied_live", { inverse_json: JSON.stringify([{ tool: "ws_docs_append", args: {} }]) }));
  assert.equal(row.inverse_json, null, "the transition it wanted to make never happened");
  assert.equal(S.stateSealOk({ ...row, state: "claimed_live", claim_count: 7 }), false, "no seal was written over the rewritten row");
  closeSession("u3.docx", key);
  await tick();
  assert.doesNotMatch(await md("S/u3.docx"), /Uno\./, "nothing was applied");
});

test("R4/write site: sealColumns refuses a row rewritten after enqueue instead of re-sealing it", async () => {
  put("u4.docx");
  const key = open("u4.docx");
  const id = (await call("ws_docs_append", { path: "S/u4.docx", markdown: "Dos." })).data.change_id;
  await liveApplied(id, null);
  await db.execute({ sql: "UPDATE workspace_pending_changes SET claim_count=2 WHERE id=?", args: [id] }); // one post-enqueue column
  const row = await refusedWrite("sealColumns", id, Q.sealColumns(db, id, { result_json: JSON.stringify({ live_by: "eve", undone_by: "pending" }) }));
  assert.equal(JSON.parse(row.result_json).undone_by, undefined, "the columns it wanted to write never landed");
  assert.equal(S.stateSealOk({ ...row, state: "applied_live", claim_count: 2 }), false, "no seal was written over the rewritten row");
});

test("R4/write site: claimUndo refuses a row rewritten after enqueue instead of re-sealing it", async () => {
  put("u5.docx");
  const key = open("u5.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/u5.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  await liveApplied(id, [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]);
  await db.execute({ sql: "UPDATE workspace_pending_changes SET open_by_json=? WHERE id=?", args: [JSON.stringify(["eve"]), id] }); // one post-enqueue column
  const row = await refusedWrite("claimUndo", id, Q.claimUndo(db, id, "pending"));
  assert.equal(JSON.parse(row.result_json).undone_by, undefined, "no undo claim was written");
  closeSession("u5.docx", key);
});

test("R4/write site: releaseUndo refuses a row rewritten after enqueue instead of re-sealing it", async () => {
  put("u6.docx");
  const key = open("u6.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/u6.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  await liveApplied(id, [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]);
  assert.equal(await Q.claimUndo(db, id, "pending"), true);
  await db.execute({ sql: "UPDATE workspace_pending_changes SET verified=1 WHERE id=?", args: [id] }); // one post-enqueue column
  const row = await refusedWrite("releaseUndo", id, Q.releaseUndo(db, id, "pending"));
  assert.equal(JSON.parse(row.result_json).undone_by, "pending", "the claim was not given back");
  closeSession("u6.docx", key);
});

test("R4/write site: recoverStranded refuses a rewritten stranded row (failed, never unknown_after_claim)", async () => {
  put("u7.docx");
  const n = fake.node("S/u7.docx");
  const row = await Q.enqueue(db, { fileId: n.fileId, path: "S/u7.docx", tool: "ws_docs_append", args: { path: "S/u7.docx", markdown: "Stranded." }, precondition: null, actor: { kind: "owner", name: "" } });
  assert.equal(await Q.cas(db, row.id, "pending", "applying_close", { lease_owner: "applier-B", lease_until: Date.now() - 1 }), true);
  assert.equal(S.verifyRow(await rowOf(row.id)).ok, true, "a key-holder write seals what it wrote, leases included");
  await db.execute({ sql: "UPDATE workspace_pending_changes SET claim_count=3 WHERE id=?", args: [row.id] }); // one post-enqueue column
  const took = await W.recoverStranded(db, Date.now());
  assert.deepEqual(took.map(String), [String(row.id)], "the row is taken (it can never be claimed or applied again)");
  await refusedWrite("recoverStranded", row.id, Promise.resolve(false));
  assert.doesNotMatch(await md("S/u7.docx"), /Stranded\./, "never applied");
});

test("R4/S1: an applied row rolled back to pending with a fresh created_at and no state seal is refused (its age is sealed)", async () => {
  put("u8.docx");
  const key = open("u8.docx");
  const id = (await call("ws_docs_append", { path: "S/u8.docx", markdown: "Una vez." })).data.change_id;
  closeSession("u8.docx", key);
  await tick();
  assert.equal((await status(id)).state, "applied_close");
  const once = occurrences(await md("S/u8.docx"), "Una vez.");
  assert.equal(once, 1);
  // its terminal id is gone (pruned past the record's retention), so the row's own SEALED AGE is what has to catch a
  // rollback: the bot puts the row back to pending and rewrites created_at so it is not over the queue's retention
  assert.equal(T.clearTerminal(id).ok, true);
  await db.execute({ sql: "UPDATE workspace_pending_changes SET state='pending', state_seal=NULL, created_at=?, updated_at=? WHERE id=?", args: [Date.now(), Date.now(), id] });
  const rolled = await rowOf(id);
  assert.equal(S.sealOk(rolled), false, "created_at is inside the enqueue seal, so a rewritten age never verifies");
  assert.equal(S.verifyRow(rolled).ok, false);
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.reason, "unsealed");
  assert.equal(occurrences(await md("S/u8.docx"), "Una vez."), once, "never applied a second time");
});

test("R4/S1: a row whose SEALED created_at is past the queue's retention is expired at the close-time sweep and refused live", async () => {
  put("u9.docx");
  const key = open("u9.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/u9.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  const old = Date.now() - Q.EXPIRY_MS - 60000;
  // a row the KEY HOLDER seals with an age past retention: the age is genuine and inside the seal, so every gate refuses it
  await db.execute({ sql: "UPDATE workspace_pending_changes SET created_at=?, updated_at=? WHERE id=?", args: [old, old, id] });
  const sealed = await sealStored(id);
  assert.equal(S.sealOk(sealed), true, "the seal over that age is genuine");
  assert.deepEqual(S.verifyRow(sealed), { ok: false, reason: "unsealed", aged: true });
  const live = await liveFor(key);
  try {
    assert.deepEqual(await live.offer(), [], "never offered to the editor");
    assert.equal(await live.claim(id), 409, "never claimed");
  } finally { live.close(); }
  closeSession("u9.docx", key);
  await tick();
  const s = await status(id);
  assert.equal(s.state, "expired", JSON.stringify(s));
  assert.doesNotMatch(await md("S/u9.docx"), /Totopos/);
});

test("R4/S2: resetting claim_count on a rolled-back live row is refused at /pending and /claim (the counter is sealed)", async () => {
  put("u10.docx");
  const key = open("u10.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/u10.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  // the plugin claimed it and reported applied_nothing: back to pending, claim_count 1, with a valid pending state seal
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 }), true);
  assert.equal(await Q.cas(db, id, "claimed_live", "pending", { lease_until: null, lease_owner: null, result_json: JSON.stringify({ live_failed: "error" }) }), true);
  assert.equal(Number((await rowOf(id)).claim_count), 1);
  const live = await liveFor(key);
  try {
    assert.deepEqual((await live.offer()).map((x) => x.change_id), [], "a row already claimed once is not offered live again");
    // the bot resets the counter (claim_count is inside the state seal now)
    await db.execute({ sql: "UPDATE workspace_pending_changes SET claim_count=0 WHERE id=?", args: [id] });
    assert.equal(S.verifyRow(await rowOf(id)).ok, false, "claim_count is sealed");
    assert.deepEqual(await live.offer(), [], "and a row with a rewritten counter is never offered");
    assert.equal(await live.claim(id), 409, "nor claimed");
  } finally { live.close(); }
  const row = await rowOf(id);
  assert.equal(row.state, "pending", "the refused offer and claim wrote nothing");
  assert.equal(Number(row.claim_count), 0);
  closeSession("u10.docx", key);
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.reason, "unsealed");
  assert.doesNotMatch(await md("S/u10.docx"), /Totopos/);
});

test("R4 normal: owner queue → apply → undo, live claim → ack → verify → undo, and a rename keeps a genuine row applying", async () => {
  put("u11.docx");
  const key = open("u11.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/u11.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "a freshly enqueued row verifies (its state seal is the generation-0 one, not 'no state seal yet')");
  closeSession("u11.docx", key);
  await tick();
  assert.equal((await status(id)).state, "applied_close");
  assert.match(await md("S/u11.docx"), /Totopos/);
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "and the applied row verifies under its state seal");
  const u1 = await call("ws_undo_last_change", { path: "S/u11.docx", version_id: id });
  assert.equal(u1.success, true, JSON.stringify(u1));
  assert.match(await md("S/u11.docx"), /Tortillas/);
  assert.doesNotMatch(await md("S/u11.docx"), /Totopos/);

  put("u12.docx");
  const k2 = open("u12.docx");
  const id2 = (await call("ws_docs_find_replace", { path: "S/u12.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  await liveApplied(id2, [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]);
  await editorSave("S/u12.docx", (d) => findReplace(d, [{ find: "Tortillas", replace: "Totopos" }]));
  closeSession("u12.docx", k2);
  await tick();
  assert.equal((await status(id2)).verified, true, "the saved file verifies the live change");
  assert.equal(S.verifyRow(await rowOf(id2)).ok, true, "and verify re-seals a row that verifies");
  const u2 = await call("ws_undo_last_change", { path: "S/u12.docx", version_id: id2 });
  assert.equal(u2.data?.queued, true, JSON.stringify(u2));
  await tick();
  assert.equal((await status(u2.data.change_id)).state, "applied_close");
  assert.match(await md("S/u12.docx"), /Tortillas/, "the queued inverse took the live edit out");

  put("u13.docx");
  const k3 = open("u13.docx");
  const id3 = (await call("ws_docs_find_replace", { path: "S/u13.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  closeSession("u13.docx", k3);
  const ren = await call("ws_drive_rename", { path: "S/u13.docx", new_name: "u13-renamed.docx" });
  assert.equal(ren.success, true, JSON.stringify(ren));
  const before = fake.node("S/u13-renamed.docx").bytes;
  await tick(); // the queued row's path is gone → found again by id → setPath re-seals a row that VERIFIES
  const moved = await rowOf(id3);
  assert.equal(moved.path, "S/u13-renamed.docx", "setPath kept the genuine row in step");
  assert.equal(S.verifyRow(moved).ok, true, "and re-sealed it over the NEW path (the new enqueue seal is inside the state seal)");
  // the row's own args still name the OLD path, so the tool finds nothing: that is a normal target_changed, NOT a seal
  // refusal (the point of the contrast with B1: a genuine row is re-sealed and runs, a bot's row is refused)
  const s3 = await status(id3);
  assert.equal(s3.state, "failed", JSON.stringify(s3));
  assert.equal(s3.reason, "target_changed", "the row itself was never in doubt");
  assert.equal(fake.node("S/u13-renamed.docx").bytes, before, "nothing was written to the renamed file");
});

/* ── ROUND 5: the owner-approved wording, and an over-age row is EXPIRED, not "unconfirmed" ────────────────────
 * Item 1: the `unsealed` failure notice must read EXACTLY the owner-approved sentence (the notice adds its own final
 * period), so a change Crow could not confirm never says anything nobody approved.
 * Item 3: the age rule is split off from the seal rule. A row whose SEALS VERIFY and whose sealed `created_at` is past
 * the queue's retention is the owner's own change that simply waited too long, so it ends `expired` with the existing
 * 7-day notice — recorded terminal first, so it is never offered, claimed or applied again — and it never reads as
 * "Crow could not confirm". A row whose `created_at` a bot rewrote breaks the enqueue seal, so THAT one is `unsealed`.
 * A bot that writes `pending` back over an expired row breaks the state seal too: still `unsealed`, still never applied. */

const notifCount = async () => Number((await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })).rows[0].n);
const notifsSince = async (n0) => (await db.execute({ sql: "SELECT title, body FROM notifications ORDER BY id" })).rows.slice(Number(n0));

test("R5: an `unsealed` refusal notifies the owner in exactly the approved words", async () => {
  put("v1.docx");
  const { key, id } = await cloneRow("v1.docx", "pc_unsealedwrd1", { seal: null }); // the row Crow cannot confirm
  closeSession("v1.docx", key);
  const n0 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.reason, "unsealed");
  const fresh = await notifsSince(n0);
  const n = fresh.find((x) => /v1\.docx could not be applied/.test(x.title));
  assert.ok(n, JSON.stringify(fresh));
  assert.equal(n.body, "Reason: Crow could not confirm this change came from you, so it did not apply it.");
  assert.doesNotMatch(await md("S/v1.docx"), /Totopos/, "nothing was written");
});

test("R5: a sealed owner row older than retention ends `expired` with the 7-day notice — never applied, never 'unconfirmed'", async () => {
  put("v2.docx");
  const key = open("v2.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/v2.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  const old = Date.now() - Q.EXPIRY_MS - 60000;
  await db.execute({ sql: "UPDATE workspace_pending_changes SET created_at=?, updated_at=? WHERE id=?", args: [old, old, id] });
  const sealed = await sealStored(id); // a row the KEY HOLDER sealed with a genuine, old age inside the seal
  assert.equal(S.sealOk(sealed), true, "the seal over that age is genuine");
  const verdict = S.verifyRow(sealed);
  assert.equal(verdict.ok, false, "past retention, so it is not applicable");
  assert.equal(verdict.aged, true, "but the seals VERIFY: only the row's age failed, not its provenance");
  closeSession("v2.docx", key);
  const n0 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "expired", JSON.stringify(s));
  const fresh = await notifsSince(n0);
  const n = fresh.find((x) => /v2\.docx expired/.test(x.title));
  assert.ok(n, JSON.stringify(fresh));
  assert.equal(n.body, "It waited 7 days without the file being closed, so it was dropped.");
  assert.equal(fresh.some((x) => /could not confirm/.test(x.body)), false, "never the unsealed wording");
  assert.doesNotMatch(await md("S/v2.docx"), /Totopos/, "never applied");
  assert.equal(T.readTerminalRecord(home).ids.has(id), true, "recorded terminal, so it can never be offered or applied again");
  // replay protection still holds: a bot writing `pending` back over the expired row breaks the state seal → unsealed
  await db.execute({ sql: "UPDATE workspace_pending_changes SET state='pending' WHERE id=?", args: [id] });
  await tick();
  const back = await status(id);
  assert.equal(back.state, "failed", JSON.stringify(back)); assert.equal(back.reason, "unsealed");
  assert.doesNotMatch(await md("S/v2.docx"), /Totopos/, "never applied, even after the rollback");
});

test("R5: a `created_at` a bot rewrote breaks the enqueue seal — `unsealed`, never `expired`", async () => {
  put("v3.docx");
  const key = open("v3.docx");
  const id = (await call("ws_docs_append", { path: "S/v3.docx", markdown: "Fecha falsa." })).data.change_id;
  const old = Date.now() - Q.EXPIRY_MS - 60000;
  await db.execute({ sql: "UPDATE workspace_pending_changes SET created_at=? WHERE id=?", args: [old, id] });
  assert.equal(S.sealOk(await rowOf(id)), false, "created_at is inside the enqueue seal");
  assert.equal(S.verifyRow(await rowOf(id)).aged, false, "a forged age is a seal failure, never 'old but genuine'");
  closeSession("v3.docx", key);
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.reason, "unsealed");
  assert.doesNotMatch(await md("S/v3.docx"), /Fecha falsa\./, "never applied");
});

/* ── ROUND 6: a per-row GENERATION the bot cannot rewind ──────────────────────────────────────────────────────
 * The last replay gap in the stopgap. Rounds 1–5 seal the columns and record terminal ids, but `verifyRow` accepted a
 * row with NO state seal when it was "exactly as enqueued". A bot could take a row that had LEFT `pending` without
 * reaching a terminal state (`claimed_live`: the editor may already have applied it; `applying_close`;
 * `unknown_after_claim`), reset every post-enqueue column to its INSERT value and NULL `state_seal` — and the row was
 * offered and applied AGAIN. The terminal record cannot help: the row never ended. A state seal written at enqueue is
 * not enough either, because the bot can copy that first seal back (a replay of an earlier VALID state).
 *
 * So the gateway keeps a TRANSITION COUNTER per row it holds outside crow.db, beside the terminal record:
 *
 *   <CROW_HOME>/secrets/workspace-queue-generations.json   `{version, entries: {<id>: {generation, at}}}`
 *
 * A row starts at generation 0 at enqueue (no entry needed) and EVERY key-holder transition increments it in that
 * record BEFORE the row UPDATE; the generation is inside the STATE seal (`<generation>:<hmac>`, label state-v3), a
 * state seal is written AT ENQUEUE (generation 0) too, and `verifyRow` now always requires one: the sealed generation
 * must equal the record's current one for that id, and a missing entry reads as 0. A row whose seal is BEHIND the
 * record (a crash between the bump and the UPDATE, or a bot's rolled-back copy) is refused — there is deliberately no
 * "stored + 1 is also fine" recovery, which would reopen the rewind. The age rule runs BEFORE the generation is
 * consulted, so a pruned entry can never re-accept an old row. Reads and writes follow the queue key's owner-file rules
 * (0700 directory, O_NOFOLLOW, 0600, atomic temp+fsync+rename) and a read-bump-write holds a cross-process O_EXCL lock
 * with stale-lock recovery, because enqueue/undo run in the Workspace MCP child while the worker runs in the gateway.
 * Pinned here: every rewound state this round found, the legitimate ways back to `pending`, an unreadable record, the
 * crash mid-transition, the pruned entry, and that the ordinary flows still work. */

const G = await import("../bundles/workspace/server/queue/generations.js");
const fsx = await import("node:fs");
const genPath = () => G.generationRecordPath(home);
const genOf = (id) => G.generationOf(String(id));
/** The bot's own hand on a row: put it back to EXACTLY the shape the enqueue INSERT wrote, with `stateSeal` on it. */
async function rewindToEnqueueShape(id, stateSeal) {
  await db.execute({
    sql: `UPDATE workspace_pending_changes SET state='pending', claim_count=0, verified=0, version_id=NULL, inverse_json=NULL,
      result_json=NULL, lease_until=NULL, lease_owner=NULL, state_seal=? WHERE id=?`,
    args: [stateSeal ?? null, String(id)],
  });
  return rowOf(id);
}

/* The gap itself: a row that LEFT pending but never ended, reset to the enqueue shape. */
for (const [what, to] of [
  ["claimed_live", (db, id) => Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 })],
  ["applying_close", (db, id) => Q.cas(db, id, "pending", "applying_close", { lease_owner: "applier", lease_until: Date.now() + 600000 })],
  ["unknown_after_claim", async (db, id) => (await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 }))
    && Q.cas(db, id, "claimed_live", "unknown_after_claim", { lease_until: null, lease_owner: null })],
]) {
  test(`R6: a ${what} row rewound to the exact enqueue shape — NULL state seal OR the enqueue-time one — is never offered, claimed or applied`, async () => {
    put(`w_${what}.docx`);
    const key = open(`w_${what}.docx`);
    const id = (await call("ws_docs_append", { path: `S/w_${what}.docx`, markdown: "Dos veces." })).data.change_id;
    const atEnqueue = await rowOf(id);
    assert.equal(typeof atEnqueue.state_seal, "string", "a row is sealed AT ENQUEUE (generation 0)");
    assert.equal(genOf(id), 0, "a fresh row's generation is 0 (no entry needed)");
    assert.equal(await to(db, id), true, `the row leaves pending for ${to}`);
    assert.equal(genOf(id), what === "unknown_after_claim" ? 2 : 1, "every key-holder transition bumped the gateway-held generation");
    const live = await liveFor(key);
    try {
      for (const [name, stateSeal] of [["no state seal at all", null], ["the row's own enqueue-time seal", atEnqueue.state_seal]]) {
        const row = await rewindToEnqueueShape(id, stateSeal);
        // this is the shape the old "exactly as enqueued" branch accepted: nothing post-enqueue survives
        assert.equal(row.state, "pending"); assert.equal(Number(row.claim_count), 0); assert.equal(row.state_seal ?? null, stateSeal ?? null);
        assert.equal(S.sealOk(row), true, `${name}: the enqueue seal still verifies (no sealed column was touched)`);
        if (stateSeal) assert.equal(S.stateSealOk(row, home, { generation: 0 }), true, `${name}: the copied seal really is the generation-0 seal`);
        assert.equal(S.verifyRow(row).ok, false, `${name}: still refused — its generation is behind the record, or missing`);
        assert.deepEqual(await live.offer(), [], `${name}: never offered`);
        assert.equal(await live.claim(id), 409, `${name}: never claimed`);
      }
    } finally { live.close(); }
    closeSession(`w_${what}.docx`, key);
    const n0 = await notifCount();
    await tick();
    const s = await status(id);
    assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.reason, "unsealed");
    const fresh = await notifsSince(n0);
    assert.equal(fresh.filter((x) => new RegExp(`w_${what}\\.docx could not be applied`).test(x.title)).length, 1, "one visible refusal");
    assert.doesNotMatch(await md(`S/w_${what}.docx`), /Dos veces\./, "never applied, not even a second time");
  });
}

test("R6: the legitimate ways back to `pending` still work — a live ack-failed release, and the Quick edit repend", async () => {
  // (1) the plugin claimed it, applied NOTHING, and said so: back to pending (routes-live.js `applied_nothing: true`)
  put("w4.docx"); const key = open("w4.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/w4.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 }), true);
  assert.equal(await Q.cas(db, id, "claimed_live", "pending", { lease_until: null, lease_owner: null, result_json: JSON.stringify({ live_failed: "error" }) }), true);
  assert.equal(genOf(id), 2, "the release bumped the generation too");
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "a released row verifies under the generation it now holds");
  closeSession("w4.docx", key);
  await tick();
  assert.equal((await status(id)).state, "applied_close", "and still applies at close");
  assert.match(await md("S/w4.docx"), /Totopos/);
  // (2) the Quick edit repend: cancelled → pending (quick/actions.js `repend`)
  put("w5.docx"); const k2 = open("w5.docx");
  const id2 = (await call("ws_docs_find_replace", { path: "S/w5.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  assert.equal((await call("ws_cancel_change", { change_id: id2 })).data.state, "cancelled");
  assert.equal(T.readTerminalRecord(home).ids.has(id2), true, "a cancelled row is recorded terminal");
  assert.equal(await Q.cas(db, id2, "cancelled", "pending"), true, "the repend re-opens it");
  assert.equal(T.readTerminalRecord(home).ids.has(id2), false, "and drops the terminal id again");
  assert.equal(S.verifyRow(await rowOf(id2)).ok, true, "a repended row verifies");
  closeSession("w5.docx", k2);
  await tick();
  assert.equal((await status(id2)).state, "applied_close");
  assert.match(await md("S/w5.docx"), /Totopos/);
});

test("R6: an unreadable, unsafe or corrupt generation record closes claims and applies (fail closed)", async () => {
  put("w6.docx"); const key = open("w6.docx");
  const id = (await call("ws_docs_append", { path: "S/w6.docx", markdown: "Con registro." })).data.change_id;
  const rec = genPath();
  assert.equal(statSync(rec).mode & 0o777, 0o600, "the gateway creates the record 0600 inside the 0700 secrets directory");
  assert.equal(G.readGenerationRecord(home).ok, true);
  const live = await liveFor(key);
  try {
    // (1) a record other users can read is not trusted
    chmodSync(rec, 0o644);
    assert.deepEqual(await live.offer(), [], "no offer while the generation record is untrusted");
    assert.equal(await live.claim(id), 409, "no claim either");
    assert.equal((await rowOf(id)).state, "pending", "the refused claim changed nothing");
    // (2) a corrupt record is a fault, never "generation 0 for everything"
    chmodSync(rec, 0o600); writeFileSync(rec, "{not json", { mode: 0o600 });
    assert.deepEqual(await live.offer(), []);
    assert.equal(await live.claim(id), 409);
    // (3) missing: the gateway creates it at boot, so a missing one is not "nothing was ever transitioned"
    unlinkSync(rec);
    assert.deepEqual(await live.offer(), []);
    assert.equal(await live.claim(id), 409);
  } finally { live.close(); }
  closeSession("w6.docx", key);
  await tick();
  assert.equal((await rowOf(id)).state, "pending", "nothing is applied (or quietly failed) on a record Crow cannot read");
  assert.doesNotMatch(await md("S/w6.docx"), /Con registro\./);
  // the gateway's boot step puts the record back: the queued change then applies normally
  S.ensureQueueKey();
  assert.equal(G.readGenerationRecord(home).ok, true);
  await tick();
  assert.equal((await status(id)).state, "applied_close");
  assert.match(await md("S/w6.docx"), /Con registro\./);
});

test("R7: a transition whose row UPDATE LANDED but whose generation was never recorded ends as ONE visible `failed` row (never stuck)", async () => {
  put("w7.docx"); const key = open("w7.docx");
  const id = (await call("ws_docs_append", { path: "S/w7.docx", markdown: "Se cayó." })).data.change_id;
  assert.equal(S.verifyRow(await rowOf(id)).ok, true);
  assert.equal(genOf(id), 0, "a freshly enqueued row is at generation 0 (no entry needed)");
  // THE CRASH POINT (ROUND 7's accepted, visible failure): the transition's row UPDATE RAN AND LANDED — the row carries
  // the state seal it computed at g+1 — and the process died BEFORE the generation record was written. The record is
  // therefore still at g, and nothing papers that over: there is no "the seal is one ahead, that is fine" rule.
  const pre = await rowOf(id);
  const crashed = genOf(id) + 1;
  const crashedSeal = S.stateSealFor(pre, {}, { generation: crashed });
  const upd = await db.execute({ sql: "UPDATE workspace_pending_changes SET state_seal=?, updated_at=? WHERE id=? AND state IS ? AND seal IS ? AND state_seal IS ?", args: [crashedSeal, Date.now(), id, pre.state, pre.seal, pre.state_seal] });
  assert.equal(upd.rowsAffected, 1, "the UPDATE landed: the row is sealed at g+1");
  assert.equal(genOf(id), crashed - 1, "and the record was never written, so it still holds g");
  assert.equal(S.sealedGeneration(await rowOf(id)), crashed, "the row's seal is one AHEAD of the record");
  assert.equal((await rowOf(id)).state, "pending", "the row itself never moved, so the worker's next tick meets it");
  const verdict = S.verifyRow(await rowOf(id));
  assert.equal(verdict.ok, false, "its seal is ahead of the record, so it is refused");
  assert.equal(verdict.aged, false, "and it is a seal refusal, not an age one (no 'stored + 1 is fine' recovery)");
  closeSession("w7.docx", key);
  const n0 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.reason, "unsealed");
  const fresh = await notifsSince(n0);
  const n = fresh.find((x) => /w7\.docx could not be applied/.test(x.title));
  assert.ok(n, JSON.stringify(fresh));
  assert.equal(n.body, "Reason: Crow could not confirm this change came from you, so it did not apply it.", "the usual failed-change bell");
  assert.equal(fresh.filter((x) => /w7\.docx/.test(x.title)).length, 1, "exactly one notification — the refusal is visible, not silent");
  assert.equal(T.readTerminalRecord(home).ids.has(id), true, "recorded terminal, so it can never come back");
  assert.doesNotMatch(await md("S/w7.docx"), /Se cayó\./, "never applied");
  await tick(); // the refusal is sealed: a second tick is a no-op, not a loop of bumps
  assert.equal((await status(id)).state, "failed");
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "the failed write itself carries a state seal at the generation it wrote");
});

test("R6: an over-age row whose generation entry was PRUNED is expired — the age rule runs before the generation is consulted", async () => {
  put("w8.docx"); const key = open("w8.docx");
  const id = (await call("ws_docs_append", { path: "S/w8.docx", markdown: "Vieja." })).data.change_id;
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 }), true);
  assert.equal(await Q.cas(db, id, "claimed_live", "pending", { lease_until: null, lease_owner: null }), true);
  const gen = genOf(id);
  assert.equal(gen, 2);
  // the KEY HOLDER seals the row with a genuine, OLD age — the state seal at the generation the row holds
  const old = Date.now() - Q.EXPIRY_MS - 60000;
  const agedRow = { ...(await rowOf(id)), created_at: old, updated_at: old };
  const seal = S.sealFor(agedRow);
  const state_seal = S.stateSealFor({ ...agedRow, seal }, {}, { generation: gen });
  await db.execute({ sql: "UPDATE workspace_pending_changes SET created_at=?, updated_at=?, seal=?, state_seal=? WHERE id=?", args: [old, old, seal, state_seal, id] });
  assert.equal(S.sealOk(await rowOf(id)), true, "the enqueue seal over that age is genuine");
  assert.deepEqual(S.verifyRow(await rowOf(id)), { ok: false, reason: "unsealed", aged: true });
  // …and then the record's entry for it is past the terminal record's own retention: any write prunes it
  const prunedAt = Date.now() - T.TERMINAL_RETENTION_MS - 60000;
  writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: { [id]: { generation: gen, at: prunedAt } } }), { mode: 0o600 });
  assert.equal(G.bumpGeneration("pc_prunetrigger01").ok, true, "a write prunes");
  assert.equal(genOf(id), 0, "the entry is gone, so the generation reads as 0");
  const after = S.verifyRow(await rowOf(id));
  assert.equal(after.ok, false, "an old row is NEVER re-accepted by the pruned entry reading 0");
  assert.equal(after.aged, true, "the age rule answers first: Crow's own change, simply too old");
  closeSession("w8.docx", key);
  const n0 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "expired", JSON.stringify(s));
  assert.equal((await notifsSince(n0)).some((x) => /could not confirm/.test(x.body)), false, "never the unsealed wording");
  assert.doesNotMatch(await md("S/w8.docx"), /Vieja\./, "never applied");
});

test("R6: generation entries prune at the terminal record's retention point, and a bump is never lost in-process", async () => {
  assert.equal(G.GENERATION_RETENTION_MS, T.TERMINAL_RETENTION_MS, "one retention point for both records");
  const id = "pc_genprune0001";
  const at = Date.now();
  writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: {
    [id]: { generation: 3, at: at - G.GENERATION_RETENTION_MS - 60000 },
    pc_genrecent001: { generation: 1, at: at - 60000 },
  } }), { mode: 0o600 });
  assert.equal(G.bumpGeneration("pc_genprune0002").ok, true, "every write prunes");
  const after = G.readGenerationRecord(home).generations;
  assert.equal(after[id], undefined, "an entry past retention is dropped");
  assert.equal(after.pc_genrecent001?.generation, 1, "a recent one is kept");
  assert.equal(G.generationOf("pc_genprune0002"), 1);
  // in-process: the read-bump-write critical section is synchronous, so concurrent callers cannot interleave
  const many = "pc_geninflight1";
  await Promise.all(Array.from({ length: 20 }, () => Promise.resolve().then(() => G.bumpGeneration(many))));
  assert.equal(G.generationOf(many), 20, "twenty bumps, twenty increments");
});

test("R6: two PROCESSES bumping the record lose no increment, and an abandoned lock is taken over instead of closing the queue", async () => {
  const { spawn } = await import("node:child_process");
  const shared = "pc_concsame0001";
  writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: {} }), { mode: 0o600 });
  const script = `
    const { bumpGeneration } = await import(${JSON.stringify(new URL("../bundles/workspace/server/queue/generations.js", import.meta.url).href)});
    const [own, shared, n] = [process.argv[1], process.argv[2], Number(process.argv[3])];
    for (let i = 0; i < n; i += 1) {
      if (!bumpGeneration(own).ok) { console.error("own bump failed"); process.exit(1); }
      if (!bumpGeneration(shared).ok) { console.error("shared bump failed"); process.exit(1); }
    }
  `;
  const run = (own) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, own, shared, "15"], { env: { ...process.env, CROW_HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
    let err = ""; child.stderr.on("data", (b) => { err += b; });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${own} exited ${code}: ${err.slice(0, 300)}`))));
  });
  await Promise.all([run("pc_concsame0002"), run("pc_concsame0003")]);
  assert.equal(G.generationOf(shared), 30, "every bump of the SAME id from both processes landed");
  assert.equal(G.generationOf("pc_concsame0002"), 15, "and so did every bump of a different id");
  assert.equal(G.generationOf("pc_concsame0003"), 15);
  assert.equal(fsx.existsSync(`${genPath()}.lock`), false, "the lock is released");
  // a FRESH lock another writer holds: a bump retries briefly and then fails closed (it never writes without the lock)
  writeFileSync(`${genPath()}.lock`, JSON.stringify({ pid: 1 }), { mode: 0o600 });
  const t0 = Date.now();
  const blocked = G.bumpGeneration(shared);
  assert.equal(blocked.ok, false, "a held lock fails the bump instead of writing unguarded");
  assert.ok(Date.now() - t0 >= 500, "and it retried first");
  // an ABANDONED lock (the writer died) is taken over: the queue does not stay closed
  const old = new Date(Date.now() - 10 * 60000);
  fsx.utimesSync(`${genPath()}.lock`, old, old);
  const taken = G.bumpGeneration(shared);
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.equal(G.generationOf(shared), 31, "the takeover serialised the bump, it did not lose or repeat it");
  assert.equal(fsx.existsSync(`${genPath()}.lock`), false);
});

test("R6 normal: queue → apply → undo, live claim → ack → verify, and a rename all still work under the generation rule", async () => {
  put("w9.docx"); const key = open("w9.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/w9.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  const fresh = await rowOf(id);
  assert.equal(typeof fresh.state_seal, "string", "the enqueue writes a state seal (generation 0)");
  assert.equal(S.verifyRow(fresh).ok, true, "a freshly enqueued row verifies");
  closeSession("w9.docx", key);
  await tick();
  assert.equal((await status(id)).state, "applied_close");
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "the applied row verifies at the generation the apply wrote");
  const u = await call("ws_undo_last_change", { path: "S/w9.docx", version_id: id });
  assert.equal(u.success, true, JSON.stringify(u));
  assert.match(await md("S/w9.docx"), /Tortillas/);

  put("w10.docx"); const k2 = open("w10.docx");
  const id2 = (await call("ws_docs_find_replace", { path: "S/w10.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  await liveApplied(id2, [{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]);
  await editorSave("S/w10.docx", (d) => findReplace(d, [{ find: "Tortillas", replace: "Totopos" }]));
  closeSession("w10.docx", k2);
  await tick();
  assert.equal((await status(id2)).verified, true, "the saved file verifies the live change");
  assert.equal(S.verifyRow(await rowOf(id2)).ok, true);

  put("w11.docx"); const k3 = open("w11.docx");
  const id3 = (await call("ws_docs_find_replace", { path: "S/w11.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  closeSession("w11.docx", k3);
  const ren = await call("ws_drive_rename", { path: "S/w11.docx", new_name: "w11-renamed.docx" });
  assert.equal(ren.success, true, JSON.stringify(ren));
  await tick();
  const moved = await rowOf(id3);
  assert.equal(moved.path, "S/w11-renamed.docx", "setPath kept the genuine row in step");
  assert.equal(S.verifyRow(moved).ok, true, "and re-sealed it at a NEW generation (the rename is a key-holder transition)");
  assert.equal(genOf(id3) >= 1, true, "the rename bumped the generation before its UPDATE");
});

/* ── ROUND 7: the generation and the row UPDATE are ONE committed transition ─────────────────────────────────
 * Round 6's known limit: the cross-process lock covered the generation BUMP, not the row UPDATE that follows it. Two
 * writers on one row could fall into that window — A took generation 1, B took 2 (so the record said 2), A's UPDATE
 * landed sealed at 1 and B's UPDATE was a no-op — and the OWNER's genuine row was then refused `failed: unsealed`,
 * because its seal was behind a record nothing had moved. A race must never drop a real change, so
 * `withGenerationBump` (queue/generations.js) holds the lock, hands the caller g+1, lets it run its ONE UPDATE, and
 * writes g+1 to the record ONLY when that UPDATE changed exactly one row: a lost CAS writes nothing (the generation
 * stays g, so the row that did move still verifies), a throw writes nothing (and rethrows). The crash rule keeps its
 * direction and moves its point — the record is written AFTER a successful UPDATE, so a crash in between leaves the row
 * sealed at g+1 and the record at g, which is refused visibly as `failed: unsealed` with the usual bell (pinned above).
 * Everything that is slow stays outside the lock: no network, no tool run, no file read beyond the record itself — only
 * the SQLite UPDATE runs inside it. */

test("R7: two writers racing on one row — the winner's row verifies and replays, the loser spends no generation, and nothing is refused", async () => {
  put("x1.docx"); const key = open("x1.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/x1.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  assert.equal(genOf(id), 0, "a fresh row starts at generation 0");
  assert.equal(S.verifyRow(await rowOf(id)).ok, true);
  // TWO STORE INSTANCES (a second module instance of the same store, sharing this process's db and generation record)
  // claim the same row in the same tick: the gateway worker and the Workspace MCP child in one process.
  const Q2 = await import("../bundles/workspace/server/queue/store.js?instance=2");
  const lease = () => ({ lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 });
  const [a, b] = await Promise.all([
    Q.cas(db, id, "pending", "claimed_live", lease()),
    Q2.cas(db, id, "pending", "claimed_live", lease()),
  ]);
  assert.equal([a, b].filter(Boolean).length, 1, `exactly one writer won (${JSON.stringify([a, b])})`);
  const raced = await rowOf(id);
  assert.equal(raced.state, "claimed_live", JSON.stringify(raced));
  assert.equal(genOf(id), 1, "ONE effective transition, ONE generation: the loser's attempt wrote nothing to the record");
  assert.equal(S.sealedGeneration(raced), 1, "and the winner's row is sealed at the generation the record holds");
  assert.equal(S.verifyRow(raced).ok, true, "the winner's row verifies — nothing was refused for having raced");
  assert.equal(fsx.existsSync(`${genPath()}.lock`), false, "the lock is released");
  // …and it replays normally: the plugin acks it, the saved file verifies it
  assert.equal(await Q.cas(db, id, "claimed_live", "applied_live", { lease_until: null, lease_owner: null, inverse_json: JSON.stringify([{ tool: "ws_docs_find_replace", args: { find: "Totopos", replace: "Tortillas", expect_count: 1 } }]) }), true);
  await editorSave("S/x1.docx", (d) => findReplace(d, [{ find: "Tortillas", replace: "Totopos" }]));
  closeSession("x1.docx", key);
  await tick();
  assert.equal((await status(id)).verified, true, "the winner replays right through: the saved file verifies the live change");
  assert.equal(S.verifyRow(await rowOf(id)).ok, true);
  assert.equal((await rowOf(id)).state, "applied_live", "never refused");

  // THE TRUE INTERLEAVING, deterministically: a writer whose READ happened before the winner's UPDATE, so its
  // transition runs against seals that no longer describe the row. That is the store's own one step
  // (`withGenerationBump`), so its answer is the one a real loser gets — 0 rows changed, and the record must NOT move.
  put("x2.docx"); const key2 = open("x2.docx");
  const id2 = (await call("ws_docs_append", { path: "S/x2.docx", markdown: "Carrera." })).data.change_id;
  const loserSaw = await rowOf(id2); // the loser's read: pending, sealed at generation 0
  assert.equal(await Q.cas(db, id2, "pending", "claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 }), true, "the winner's transition lands first");
  assert.equal(genOf(id2), 1);
  const loser = await G.withGenerationBump(id2, async (generation) => {
    const state_seal = S.stateSealFor(loserSaw, { state: "claimed_live", lease_owner: "applier-B", lease_until: Date.now() + 120000, claim_count: 1 }, { generation });
    const res = await db.execute({ sql: "UPDATE workspace_pending_changes SET state='claimed_live', lease_owner=?, lease_until=?, claim_count=1, state_seal=? WHERE id=? AND state IS ? AND seal IS ? AND state_seal IS ?", args: ["applier-B", Date.now() + 120000, state_seal, id2, loserSaw.state, loserSaw.seal, loserSaw.state_seal] });
    return res.rowsAffected === 1;
  });
  assert.deepEqual({ ok: loser.ok, committed: loser.committed }, { ok: true, committed: false }, JSON.stringify(loser));
  assert.equal(loser.generation, 1, "the loser is told the generation still current, not the one it wanted to write");
  assert.equal(genOf(id2), 1, "the record did not move: it still describes the transition that DID land");
  const winnerRow = await rowOf(id2);
  assert.equal(winnerRow.lease_owner, "plugin", "the loser's UPDATE was the no-op its pinned seals made it");
  assert.equal(S.verifyRow(winnerRow).ok, true, "so the winner's row still verifies — that is exactly the race round 7 closes");
  assert.equal(genOf(id2), S.sealedGeneration(winnerRow), "the record and the row agree");
  assert.equal((await status(id2)).state, "claimed_live", "and nothing was refused");
  // a transition whose body THROWS writes nothing either — no generation is spent on an attempt that failed
  const beforeThrow = genOf(id2);
  await assert.rejects(() => G.withGenerationBump(id2, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(genOf(id2), beforeThrow, "a thrown transition spends no generation");
  assert.equal(fsx.existsSync(`${genPath()}.lock`), false, "and it still releases the lock");
  closeSession("x2.docx", key2);
});

/* ── ROUND 8 (security review of round 7): two ways the ONE committed step could still lose a real transition ─────
 *
 * F1 — the generation check ran OUTSIDE the lock. `verifyRow` compares the row's sealed generation with the record with
 * no lock held; only afterwards does the write take the lock and run an UPDATE pinning the seals it verified. So:
 *   1. process 1 verifies row R (sealed at generation g);
 *   2. process 2 legitimately moves R on (the record is now g+1);
 *   3. a bot copies R's old columns AND seals back — exactly the pre-image process 1 verified;
 *   4. process 1 takes the lock, and its pinned seals now match the bot's copy, so its UPDATE applies on top of the
 *      rolled-back row and writes g+2: process 2's transition is silently undone and the replayed state is verifiable
 *      again.
 * The generation is therefore compared WITH THE LOCK HELD, against the generation sealed in the row the caller verified:
 * `withGenerationBump(id, fn, { expectedGeneration })`, handed over by `store.js` `keyHolderWrite` from `seal.js`
 * `sealedGeneration(row)` at every one of the nine write sites. The one exception is `refuseRow`: the row it judges does
 * NOT verify by definition (a bot can write any number into a seal it cannot sign), so it hands over the record's
 * current generation instead — what that write pins is that the record has not moved since it read it, so an unverifiable
 * row is still ended visibly instead of sitting in the queue forever. A record AHEAD of the expectation means
 * nothing is called and nothing is written; the caller treats it exactly like a lost CAS, so whatever the bot left
 * behind stays refused (and is then refused VISIBLY by the queue's ordinary `failed: unsealed` path) and the record
 * keeps the transition that did land.
 *
 * F2 — lock takeover lost a record update. A section that outlives `LOCK_STALE_MS` has its lock taken over, and both
 * writers then wrote the WHOLE record from their own earlier read, so one could roll another id's generation BACK —
 * which makes an older seal valid again. Three rules now: (a) right before the write the record is re-read and ONLY this
 * row's entry changes (plus the prune); (b) a section whose lock file is no longer the inode its own descriptor was
 * opened on writes nothing at all — the row UPDATE has already happened there, so that is the ACCEPTED, visible crash
 * path (the row is sealed at g+1, the record says g, and the row is refused `failed: unsealed` with its bell), never a
 * record written over another writer's; and (c) the stale window is 120 s — four times crow.db's 30 s `busy_timeout`,
 * the longest thing a live section can wait on — so a live section is never mistaken for a dead writer. The release is
 * guarded the same way: a section that lost its lock must not delete the taker's file (that would let a third writer in
 * while the taker is still writing, which is the same lost update). */

test("R8/F1: a write whose verified row is BEHIND the record writes nothing — process 2's transition is never silently undone", async () => {
  put("y2.docx"); const key = open("y2.docx");
  const id = (await call("ws_docs_find_replace", { path: "S/y2.docx", find: "Tortillas", replace: "Totopos" })).data.change_id;
  // 1. process 1's read and verify, both OUTSIDE the lock: the row is pending, sealed at generation 0
  const verified = await rowOf(id);
  assert.equal(S.verifyRow(verified).ok, true, "the row process 1 verified is genuine");
  assert.equal(S.sealedGeneration(verified), 0, "and it states generation 0");
  // 2. process 2 makes a LEGITIMATE transition on that same row (a live claim): the record moves to 1
  const lease2 = { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 };
  assert.equal(await Q.cas(db, id, "pending", "claimed_live", lease2), true);
  assert.equal(genOf(id), 1, "process 2's transition is the record's truth now");
  assert.equal(S.verifyRow(await rowOf(id)).ok, true, "and its row verifies at that generation");
  // 3. a bot copies process 1's old columns AND seals back — exactly the pre-image process 1 verified
  const rolled = await rewindToEnqueueShape(id, verified.state_seal);
  assert.equal(rolled.seal, verified.seal, "the bot's copy carries the very seals process 1 pinned");
  assert.equal(rolled.state_seal, verified.state_seal);
  assert.equal(S.sealOk(rolled), true, "which are genuine: the enqueue seal still verifies");
  assert.equal(S.verifyRow(rolled).ok, false, "but the generation rule refuses it OUTSIDE the lock, which is not enough");
  // 4. process 1's ONE write, built exactly as store.js `keyHolderWrite` builds it: `withGenerationBump`, the row the
  //    caller verified as the expectation, and one UPDATE pinning the seals that row carried. Those pins now match the
  //    bot's copy, so nothing but the generation expectation can stop the write.
  const n0 = await notifCount();
  let ran = false;
  const out = await G.withGenerationBump(id, async (generation) => {
    ran = true;
    const state_seal = S.stateSealFor(verified, { state: "claimed_live", ...lease2, lease_owner: "applier-B" }, { generation });
    const res = await db.execute({
      sql: `UPDATE workspace_pending_changes SET state='claimed_live', lease_until=?, lease_owner=?, claim_count=1, state_seal=?
        WHERE id=? AND state IS ? AND seal IS ? AND state_seal IS ?`,
      args: [lease2.lease_until, "applier-B", state_seal, id, verified.state, verified.seal, verified.state_seal],
    });
    return res.rowsAffected === 1;
  }, { expectedGeneration: S.sealedGeneration(verified) });
  assert.equal(ran, false, "the transition body never ran: nothing was sealed and nothing was written");
  assert.deepEqual({ ok: out.ok, committed: out.committed }, { ok: true, committed: false }, JSON.stringify(out));
  assert.equal(out.generation, 1, "it is told the generation the record still holds, not the one it wanted");
  const after = await rowOf(id);
  assert.equal(after.lease_owner, null, "no lease was written");
  assert.equal(after.state_seal, verified.state_seal, "process 1 re-sealed nothing");
  assert.equal(S.verifyRow(after).ok, false, "the row is still the bot's copy: refused, never rewound into a verifiable state");
  assert.equal(genOf(id), 1, "the record still holds process 2's transition, and no generation was spent on the stale write");
  assert.equal(T.readTerminalRecord(home).ids.has(String(id)), false, "nothing was recorded terminal for a transition that never happened");
  assert.equal(await notifCount(), n0, "and no bell rang for it");
  // the ending is the queue's ordinary one, and it is VISIBLE: the next tick meets the rolled-back row and refuses it
  closeSession("y2.docx", key);
  const n1 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "failed", JSON.stringify(s));
  assert.equal(s.reason, "unsealed", "the refusal is visible, not a silent rewind");
  assert.equal((await notifsSince(n1)).filter((x) => /y2\.docx could not be applied/.test(x.title)).length, 1, "one visible refusal");
  assert.doesNotMatch(await md("S/y2.docx"), /Totopos/, "the replayed change never reached the file");
});

test("R8/F1: every key-holder write site hands over the row it verified, so the generation is judged under the lock", () => {
  const src = readFileSync(join(ROOT, "bundles", "workspace", "server", "queue", "store.js"), "utf8");
  const sites = src.match(/keyHolderWrite\(row, async \(generation\) => \{/g) ?? [];
  assert.equal(sites.length, 9, `the nine verify-then-reseal write sites (found ${sites.length})`);
  assert.equal(/keyHolderWrite\((row\.id|id),/.test(src), false, "no site writes without naming the row it verified");
  assert.match(src, /async function keyHolderWrite\(row, fn, expectedGeneration = sealedGeneration\(row\)\)/, "the expected generation is the one sealed in the verified row");
  assert.equal((src.match(/generationOf\(String\(row\.id\)\)/g) ?? []).length, 1, "only the one refusal site (a row that cannot verify) falls back to the record's current generation");
});

test("R8/F2: a writer whose lock was taken over mid-section writes nothing — the other writer's entry and untouched entries survive", async () => {
  const untouched = "pc_r8untouched1", otherId = "pc_r8otherwrit1", mine = "pc_r8takenover1";
  const at = Date.now();
  writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: { [untouched]: { generation: 5, at } } }), { mode: 0o600 });
  const out = await G.withGenerationBump(mine, async () => {
    // ANOTHER WRITER TAKES THIS SECTION'S LOCK OVER: the takeover unlinks this writer's lock file and the taker creates
    // its own (a different inode) — which is exactly what this section then sees at the path.
    unlinkSync(`${genPath()}.lock`);
    writeFileSync(`${genPath()}.lock`, JSON.stringify({ pid: 424242 }), { mode: 0o600 });
    // …and its record write, which the section that lost the lock must never roll back
    writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: { [untouched]: { generation: 5, at }, [otherId]: { generation: 7, at } } }), { mode: 0o600 });
    return true;
  });
  assert.deepEqual({ ok: out.ok, committed: out.committed }, { ok: false, committed: true }, JSON.stringify(out));
  assert.match(String(out.reason), /taken over/, "the section says why nothing was recorded");
  const rec = G.readGenerationRecord(home).generations;
  assert.equal(rec[mine], undefined, "this writer wrote nothing: its entry is absent");
  assert.equal(G.generationOf(otherId), 7, "the writer that took the lock over keeps its entry");
  assert.equal(G.generationOf(untouched), 5, "and every untouched entry survives");
  assert.equal(fsx.existsSync(`${genPath()}.lock`), true, "the section that lost its lock did NOT delete the taker's lock");
  unlinkSync(`${genPath()}.lock`); // the taker releases it
  assert.equal(fsx.existsSync(`${genPath()}.lock`), false);
});

test("R8/F2: the write re-reads the record, so an entry another writer added mid-section is kept (and pruning still happens)", async () => {
  const mine = "pc_r8reread0001", added = "pc_r8addedmid01", old = "pc_r8oldentry001";
  const at = Date.now();
  writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: { [old]: { generation: 9, at: at - G.GENERATION_RETENTION_MS - 60000 } } }), { mode: 0o600 });
  const out = await G.withGenerationBump(mine, async () => {
    // another writer's entry appears while this section is in flight (its own locked write, completed)
    writeFileSync(genPath(), JSON.stringify({ version: G.GENERATION_VERSION, entries: {
      [old]: { generation: 9, at: at - G.GENERATION_RETENTION_MS - 60000 },
      [added]: { generation: 3, at },
    } }), { mode: 0o600 });
    return true;
  });
  assert.deepEqual({ ok: out.ok, committed: out.committed }, { ok: true, committed: true }, JSON.stringify(out));
  assert.equal(G.generationOf(mine), 1, "this row's own entry landed");
  assert.equal(G.generationOf(added), 3, "the entry that appeared mid-section was NOT dropped by the write-back");
  assert.equal(G.readGenerationRecord(home).generations[old], undefined, "an entry past retention is still pruned");
  assert.equal(fsx.existsSync(`${genPath()}.lock`), false, "the lock is released");
});

test("R8/F2: the stale window is longer than anything a live section can wait on (crow.db's 30 s busy_timeout)", () => {
  const dbsrc = readFileSync(join(ROOT, "servers", "db.js"), "utf8");
  assert.match(dbsrc, /busy_timeout = 30000/, "the wait a live section's one UPDATE can sit in");
  assert.equal(G.LOCK_STALE_MS, 120 * 1000, "F2(c): 120 s, four times that busy timeout");
  assert.ok(G.LOCK_STALE_MS >= 4 * 30000);
});

/* ── ROUND 9 (security review of round 8): an aged row a bot copies back is ENDED, never left stuck ────────────
 * Round 8 closed the rewind by pinning, under the lock, the generation sealed in the row the caller VERIFIED. `expireRow`
 * inherited that default — and an AGED row is precisely the row whose seal may sit BEHIND the record: the age rule in
 * `verifyRow` answers before the generation is consulted, so `aged: true` says nothing about the generation at all. A
 * bot that copies an earlier row's columns AND seals back therefore leaves a row that verifies as aged while the record
 * has moved on. Expiring it then pinned the row's sealed generation, `withGenerationBump` saw the record AHEAD, and
 * committed nothing: no terminal id, no wall-clock end, no notice — the row stayed `pending` and was retried on every
 * pass, forever (the age sweep in queue/store.js `expireOld`, and every apply attempt, meeting the same silent no-op).
 * So `expireRow` now pins the record's CURRENT generation, exactly as `refuseRow` does: the lock check only guards the
 * record moving during this write, and the row is ended `expired` with the usual notice and a fresh state seal at the
 * next generation, whatever its own seal said. WHICH rows expire versus refuse is unchanged (the routing in `refuseRow`
 * and `cas` is untouched) — a row that `refuseRow` would refuse (`aged: false`) still goes there. */

test("R9: an aged row a bot copies back (sealed at an earlier generation) ends `expired` once, never stuck in the queue", async () => {
  put("z1.docx");
  const key = open("z1.docx");
  const id = (await call("ws_docs_append", { path: "S/z1.docx", markdown: "Replay." })).data.change_id;
  // the earlier state the bot will copy back: the row the KEY HOLDER sealed over a genuine, OLD age, at generation 0
  const old = Date.now() - Q.EXPIRY_MS - 60000;
  await db.execute({ sql: "UPDATE workspace_pending_changes SET created_at=?, updated_at=? WHERE id=?", args: [old, old, id] });
  const earlier = await sealStored(id);
  assert.equal(S.sealOk(earlier), true, "the seal over that age is genuine");
  assert.equal(S.sealedGeneration(earlier), 0, "and it states generation 0");
  assert.deepEqual(S.verifyRow(earlier), { ok: false, reason: "unsealed", aged: true }, "the age rule answers first, without consulting the record");
  // the RECORD moves on — the row advances twice, exactly as a live claim and the release an `applied_nothing` ack
  // leaves behind write it (the store's own one committed step, built here so the fixture never depends on the gate
  // under test). The claim attempt cannot go through `cas` for this row: an AGED row that reaches `cas` is expired on
  // the spot (`refuseRow` → `expireRow`), which is the routing this fix leaves alone.
  const advance = (to, patch, updated_at) => G.withGenerationBump(id, async (generation) => {
    const cur = await rowOf(id);
    const state_seal = S.stateSealFor(cur, { state: to, ...patch }, { generation });
    const res = await db.execute({
      sql: "UPDATE workspace_pending_changes SET state=?, lease_owner=?, lease_until=?, claim_count=?, state_seal=?, updated_at=? WHERE id=? AND state IS ? AND seal IS ? AND state_seal IS ?",
      args: [to, patch.lease_owner ?? null, patch.lease_until ?? null, Number(patch.claim_count ?? 0), state_seal, updated_at, id, cur.state, cur.seal, cur.state_seal],
    });
    return res.rowsAffected === 1;
  });
  const up1 = await advance("claimed_live", { lease_until: Date.now() + 60000, lease_owner: "plugin", claim_count: 1 }, Date.now());
  assert.deepEqual({ ok: up1.ok, committed: up1.committed }, { ok: true, committed: true }, JSON.stringify(up1));
  assert.equal(genOf(id), 1, "the claim took generation 1");
  assert.equal(S.stateSealOk(await rowOf(id)), true, "and sealed the state it wrote");
  const up2 = await advance("pending", { lease_owner: null, lease_until: null, claim_count: 1 }, Date.now());
  assert.deepEqual({ ok: up2.ok, committed: up2.committed }, { ok: true, committed: true }, JSON.stringify(up2));
  assert.equal(genOf(id), 2, "the record is now g+2, two generations ahead of the seals the bot kept");
  assert.equal(S.stateSealOk(await rowOf(id)), true, "the release sealed the pending state it restored");
  // the bot copies the earlier columns AND seals back: the row is pending again, at generation 0, and still old
  const copied = await rewindToEnqueueShape(id, earlier.state_seal);
  assert.equal(copied.seal, earlier.seal, "the copy carries the very enqueue seal the bot kept");
  assert.equal(S.sealOk(copied), true, "which still verifies (no sealed column was rewritten)");
  assert.deepEqual(S.verifyRow(copied), { ok: false, reason: "unsealed", aged: true }, "and it is AGED — not merely 'a stale seal'");
  closeSession("z1.docx", key);
  const n0 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "expired", `the aged row is ENDED, not left in the queue: ${JSON.stringify(s)}`);
  const fresh = await notifsSince(n0);
  const notices = fresh.filter((x) => /z1\.docx expired/.test(x.title));
  assert.equal(notices.length, 1, `exactly one expiry notice: ${JSON.stringify(fresh)}`);
  assert.equal(notices[0].body, "It waited 7 days without the file being closed, so it was dropped.", "the usual 7-day wording");
  assert.equal(fresh.some((x) => /could not confirm/.test(x.body)), false, "never the unsealed wording");
  assert.equal(T.readTerminalRecord(home).ids.has(id), true, "recorded terminal, so it can never be offered, claimed or applied");
  const ended = await rowOf(id);
  assert.equal(genOf(id), S.sealedGeneration(ended), "the expiry is sealed at the generation the record now holds");
  assert.equal(S.sealOk(ended), true, "the enqueue seal still verifies on the expired row");
  assert.equal(S.stateSealOk(ended), true, "and the expiry's own state seal verifies over the state it stored");
  assert.equal(ended.state, "expired");
  assert.deepEqual(S.verifyRow(ended), { ok: false, reason: "unsealed", aged: true }, "the age rule still answers for it (it IS old) — which is why the seals, not `ok`, are what a final state proves");
  assert.doesNotMatch(await md("S/z1.docx"), /Replay\./, "never applied");
  // a second pass does nothing at all: no second notice, and no generation spent on a row that already ended
  const gens = genOf(id); const n1 = await notifCount();
  await tick();
  assert.equal((await rowOf(id)).state, "expired", "still expired");
  assert.equal(genOf(id), gens, "no generation was spent on the second pass");
  assert.equal(await notifCount(), n1, "and no second notice rang");
});

test("R9: a genuine aged row still expires exactly as before — one pass, one notice, and nothing on a second pass", async () => {
  put("z2.docx");
  const key = open("z2.docx");
  const id = (await call("ws_docs_append", { path: "S/z2.docx", markdown: "Vieja." })).data.change_id;
  const old = Date.now() - Q.EXPIRY_MS - 60000;
  await db.execute({ sql: "UPDATE workspace_pending_changes SET created_at=?, updated_at=? WHERE id=?", args: [old, old, id] });
  const sealed = await sealStored(id); // the KEY HOLDER seals the row with a genuine, old age: record and row agree
  assert.equal(S.sealOk(sealed), true, "the seal over that age is genuine");
  assert.equal(genOf(id), S.sealedGeneration(sealed), "nothing moved on this row: it sits at the generation the record holds");
  assert.deepEqual(S.verifyRow(sealed), { ok: false, reason: "unsealed", aged: true }, "aged, not 'unconfirmed'");
  closeSession("z2.docx", key);
  const n0 = await notifCount();
  await tick();
  const s = await status(id);
  assert.equal(s.state, "expired", JSON.stringify(s));
  const fresh = await notifsSince(n0);
  const notices = fresh.filter((x) => /z2\.docx expired/.test(x.title));
  assert.equal(notices.length, 1, `exactly one expiry notice: ${JSON.stringify(fresh)}`);
  assert.equal(notices[0].body, "It waited 7 days without the file being closed, so it was dropped.");
  assert.equal(genOf(id), 1, "one transition: the expiry took the row's next generation");
  const ended = await rowOf(id);
  assert.equal(S.sealedGeneration(ended), 1, "the row is sealed at that generation");
  assert.equal(S.sealOk(ended), true, "the enqueue seal still verifies");
  assert.equal(S.stateSealOk(ended), true, "and the expired state it stored is sealed");
  assert.doesNotMatch(await md("S/z2.docx"), /Vieja\./, "never applied");
  const n1 = await notifCount();
  await tick();
  assert.equal((await rowOf(id)).state, "expired", "still expired");
  assert.equal(await notifCount(), n1, "a second pass rings nothing");
});