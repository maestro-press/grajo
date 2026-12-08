// #61 PR 2 prep: a held row is a hint, the mail SERVER is the evidence. `verifyHeldInbound` re-reads a
// `held` mail_bot_inbound row's message from the account's IMAP INBOX before anything may answer it:
// the folder's UIDVALIDITY, the UID, the exact Message-ID, exactly one From (the address any answer
// may go to; never Reply-To), the gateway address in To/Cc, the server's INTERNALDATE, and the
// receiving provider's Authentication-Results (DMARC pass for the From domain, from the authserv-id
// the verified bot definition names). Everything in crow.db (the held row, mail_messages,
// mail_folders) is writable by a contained bot, so each of those is only where to look.
// It sends nothing and changes no row: claiming and replying are the door's (PR 2) work.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "crow-mail-held-verify-"));
const MASTER = join(root, "master", "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { verifyHeldInbound, verifyServerMessage, trustedDmarcPass, HELD_MAX_AGE_MS } =
  await import("../servers/gateway/mail/bot-watch/held-verify.js");
const { mailGatewaysOf } = await import("../servers/gateway/mail/bot-watch/gateway-def.js");

const ON = { CROW_MAIL: "1", CROW_MAIL_BOT_WATCH: "1" };
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const MIN = 60 * 1000;
const ACCOUNT = "acct-1";
const BOT_ADDR = "crow+helper@example.test";
const FRIEND = "friend@friends.test";
const STRANGER = "stranger@else.test";
const AUTHSERV = "mx.provider.test";
const UIDV = 777;
const OK = async () => ({ ok: true, reason: "mac" });

const open = [];
after(() => {
  for (const c of open) { try { c.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
});

let n = 0;
async function scratch() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const file = join(dir, "crow.db");
  copyFileSync(MASTER, file);
  process.env.CROW_TASKS_DB_PATH = join(dir, "tasks.db");
  const db = createDbClient(file);
  open.push(db);
  await db.execute({
    sql: `INSERT INTO mail_accounts (id, address, label, imap_host, imap_port, smtp_host, smtp_port, created_at, updated_at)
          VALUES (?, 'crow@example.test', 'Crow', 'imap.example.test', 993, 'smtp.example.test', 465, ?, ?)`,
    args: [ACCOUNT, T0, T0],
  });
  await db.execute({ sql: "INSERT INTO mail_folders (account_id, path, name, uid_validity) VALUES (?, 'INBOX', 'Inbox', ?)", args: [ACCOUNT, UIDV] });
  await db.execute({ sql: "INSERT INTO mail_folders (account_id, path, name, special_use, uid_validity) VALUES (?, 'Archive', 'Archive', NULL, ?)", args: [ACCOUNT, UIDV] });
  return db;
}

function gateway(over = {}) {
  return { type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: [FRIEND], authservId: AUTHSERV, ...over };
}

async function bot(db, gateways = [gateway()]) {
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, created_at, updated_at) VALUES ('helper', 'helper', ?, 1, ?, ?)",
    args: [JSON.stringify({ gateways }), T0, T0],
  });
}

/** One held row and its mail_messages row (both bot-writable hints). → the held row's id */
async function held(db, { uid = 41, messageId = "<m41@friends.test>", from = FRIEND, folder = "INBOX", status = "held" } = {}) {
  const fid = Number((await db.execute({ sql: "SELECT id FROM mail_folders WHERE account_id=? AND path=?", args: [ACCOUNT, folder] })).rows[0].id);
  const m = await db.execute({
    sql: `INSERT INTO mail_messages (account_id, folder_id, uid, message_id, subject, from_addr, from_text, to_json, cc_json, to_text, date, body_text)
          VALUES (?, ?, ?, ?, 'hi', ?, ?, ?, '[]', ?, ?, 'body')`,
    args: [ACCOUNT, fid, uid, messageId, from, from, JSON.stringify([{ name: "", address: BOT_ADDR }]), BOT_ADDR, T0],
  });
  const r = await db.execute({
    sql: `INSERT INTO mail_bot_inbound (bot_id, account_id, address, message_id, mail_row_id, from_addr, status, reason, seen_at)
          VALUES ('helper', ?, ?, ?, ?, ?, ?, NULL, ?)`,
    args: [ACCOUNT, BOT_ADDR, messageId, Number(m.lastInsertRowid), from, status, T0],
  });
  return Number(r.lastInsertRowid);
}

const PASS = `${AUTHSERV}; dkim=pass header.i=@friends.test; spf=pass smtp.mailfrom=friends.test; dmarc=pass (p=REJECT) header.from=friends.test`;

/** Raw RFC 5322 bytes as the server would hand them back. `ar` = Authentication-Results values, top first. */
function raw({ from = `Friend <${FRIEND}>`, fromHeaders = null, to = BOT_ADDR, cc = null, messageId = "<m41@friends.test>",
  ar = [PASS], replyTo = null, extra = [] } = {}) {
  const h = [];
  for (const v of ar) h.push(`Authentication-Results: ${v}`);
  for (const f of fromHeaders ?? [from]) h.push(`From: ${f}`);
  h.push(`To: ${to}`);
  if (cc) h.push(`Cc: ${cc}`);
  if (replyTo) h.push(`Reply-To: ${replyTo}`);
  if (messageId != null) h.push(`Message-ID: ${messageId}`);
  h.push("Subject: hello", "Date: Mon, 30 Nov 2026 11:59:00 +0000", ...extra);
  return Buffer.from(h.join("\r\n") + "\r\n\r\nhello bot\r\n");
}

/** A fake IMAP INBOX: uid → {raw, internalDate}. Records every folder it is asked for. */
function server({ uidValidity = UIDV, messages = { 41: { raw: raw(), internalDate: T0 - MIN } }, fail = null } = {}) {
  const seen = [];
  const adapter = {
    async list(folder, opts) {
      seen.push(["list", folder]);
      if (fail) throw fail;
      const items = Object.keys(messages).map(Number)
        .filter((u) => u >= opts.lowUid && u <= opts.highUid)
        .map((u) => ({ uid: u, flags: [], internalDate: messages[u].internalDate, size: messages[u].raw.length }));
      return { uidValidity, uidNext: 1000, items };
    },
    async get(folder, uids) {
      seen.push(["get", folder]);
      if (fail) throw fail;
      return uids.filter((u) => messages[u]).map((u) => ({ uid: u, flags: [], internalDate: messages[u].internalDate, raw: messages[u].raw }));
    },
  };
  return { seen, withAdapter: async (accountId, fn) => { seen.push(["account", accountId]); return fn(adapter); } };
}

function deps(srv, over = {}) {
  return { env: ON, now: () => T0, verify: OK, withAdapter: srv.withAdapter, ...over };
}

async function setup(gateways) {
  const db = await scratch();
  await bot(db, gateways);
  return db;
}

// ---------------------------------------------------------------- the flag and the row

test("flag off: nothing is read from crow.db or the server", async () => {
  const db = { execute() { throw new Error("crow.db was read with the flag off"); } };
  const srv = server();
  for (const env of [{}, { CROW_MAIL: "1" }, { CROW_MAIL_BOT_WATCH: "1" }]) {
    assert.deepEqual(await verifyHeldInbound(db, 1, deps(srv, { env })), { ok: false, code: "flag_off" });
  }
  assert.deepEqual(srv.seen, []);
});

test("a row that is missing or not held is refused before the server is asked", async () => {
  const db = await setup();
  const srv = server();
  assert.equal((await verifyHeldInbound(db, 999, deps(srv))).code, "no_row");
  const refused = await held(db, { status: "refused" });
  assert.equal((await verifyHeldInbound(db, refused, deps(srv))).code, "not_held");
  assert.deepEqual(srv.seen, []);
});

// ---------------------------------------------------------------- the happy path

test("a real held message verifies: the server's From, Message-ID and threading come back, never Reply-To", async () => {
  const db = await setup();
  const id = await held(db);
  const srv = server({ messages: { 41: { raw: raw({ replyTo: "attacker@evil.test" }), internalDate: T0 - MIN } } });
  const out = await verifyHeldInbound(db, id, deps(srv));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.verified.from, FRIEND);
  assert.equal(out.verified.messageId, "<m41@friends.test>");
  assert.equal(out.verified.botId, "helper");
  assert.equal(out.verified.address, BOT_ADDR);
  assert.equal(out.verified.uid, 41);
  assert.equal(out.verified.uidValidity, UIDV);
  assert.equal(JSON.stringify(out).includes("attacker@evil.test"), false, "Reply-To never travels");
  assert.deepEqual(srv.seen.filter(([k]) => k !== "account").map(([, f]) => f), ["INBOX", "INBOX"], "only INBOX is read");
});

test("verifying changes nothing in crow.db (claiming is the door's job)", async () => {
  const db = await setup();
  const id = await held(db);
  const before = (await db.execute("SELECT * FROM mail_bot_inbound")).rows;
  await verifyHeldInbound(db, id, deps(server()));
  assert.deepEqual((await db.execute("SELECT * FROM mail_bot_inbound")).rows, before);
});

// ---------------------------------------------------------------- the definition, re-read

test("the definition is re-verified: an unverified definition, or one without this gateway, refuses", async () => {
  const db = await setup();
  const id = await held(db);
  assert.equal((await verifyHeldInbound(db, id, deps(server(), { verify: async () => ({ ok: false }) }))).code, "def_unverified");
  await db.execute({ sql: "UPDATE pi_bot_defs SET definition = ?", args: [JSON.stringify({ gateways: [gateway({ address: "other@example.test" })] })] });
  assert.equal((await verifyHeldInbound(db, id, deps(server()))).code, "no_gateway");
});

test("the allowlist is the definition's NOW: a sender removed after the hold is refused", async () => {
  const db = await setup();
  const id = await held(db);
  await db.execute({ sql: "UPDATE pi_bot_defs SET definition = ?", args: [JSON.stringify({ gateways: [gateway({ allowlist: [] })] })] });
  const srv = server();
  assert.equal((await verifyHeldInbound(db, id, deps(srv))).code, "sender_not_allowed");
  assert.deepEqual(srv.seen, [], "a sender no longer allowed never costs a server connection");
});

// ---------------------------------------------------------------- the server is the evidence

test("a forged held row whose UID the server does not have is refused", async () => {
  const db = await setup();
  const id = await held(db, { uid: 99 });
  assert.equal((await verifyHeldInbound(db, id, deps(server()))).code, "not_on_server");
});

test("a folder whose UIDVALIDITY moved on is a different mailbox: refused", async () => {
  const db = await setup();
  const id = await held(db);
  assert.equal((await verifyHeldInbound(db, id, deps(server({ uidValidity: UIDV + 1 })))).code, "uidvalidity_changed");
});

test("a held row that is not in INBOX by crow.db's own account is refused, and the server read is always INBOX", async () => {
  const db = await setup();
  const id = await held(db, { folder: "Archive" });
  const srv = server();
  assert.equal((await verifyHeldInbound(db, id, deps(srv))).code, "not_inbox");
  assert.deepEqual(srv.seen, [], "refused before the server is asked");
  // crow.db's spelling of the folder is never sent to the server: the read is the literal INBOX.
  const db2 = await setup();
  const id2 = await held(db2);
  await db2.execute({ sql: "UPDATE mail_folders SET path = 'inbox' WHERE path = 'INBOX'" });
  const srv2 = server();
  assert.equal((await verifyHeldInbound(db2, id2, deps(srv2))).ok, true);
  assert.deepEqual(srv2.seen.filter(([k]) => k !== "account").map(([, f]) => f), ["INBOX", "INBOX"]);
});

test("a real UID pointed at with a forged Message-ID is refused", async () => {
  const db = await setup();
  const id = await held(db, { messageId: "<forged@friends.test>" });
  assert.equal((await verifyHeldInbound(db, id, deps(server()))).code, "message_id_mismatch");
});

test("a server message with no Message-ID, or two, is refused", async () => {
  for (const [r, why] of [[raw({ messageId: null }), "none"], [raw({ extra: ["Message-ID: <m41@friends.test>"] }), "two"]]) {
    const db = await setup();
    const id = await held(db);
    const out = await verifyHeldInbound(db, id, deps(server({ messages: { 41: { raw: r, internalDate: T0 - MIN } } })));
    assert.equal(out.code, "message_id_mismatch", why);
  }
});

test("the server's From must be exactly one clean address", async () => {
  const cases = [
    [raw({ from: `${FRIEND}, ${STRANGER}` }), "two addresses in one From"],
    [raw({ fromHeaders: [`Friend <${FRIEND}>`, `Other <${STRANGER}>`] }), "two From headers"],
    [raw({ fromHeaders: [] }), "no From"],
    [raw({ from: "Friends: friend@friends.test;" }), "a group"],
  ];
  for (const [r, why] of cases) {
    const db = await setup();
    const id = await held(db);
    const out = await verifyHeldInbound(db, id, deps(server({ messages: { 41: { raw: r, internalDate: T0 - MIN } } })));
    assert.equal(out.code, "from_invalid", why);
  }
});

test("any header name with whitespace before the colon refuses the message (a smuggling signal)", async () => {
  const cases = [
    [raw({ extra: [`From : Stranger <${STRANGER}>`] }), "a second From spelled 'From :'"],
    [raw({ extra: ["Message-ID\t: <other@else.test>"] }), "a second Message-ID spelled with a tab"],
    // Planted below a provider that adds no header of its own: trimmed, it would read as the provider's pass.
    [raw({ ar: [], extra: [`Authentication-Results : ${AUTHSERV}; dmarc=pass header.from=friends.test`] }), "a spaced A-R"],
    [raw({ extra: ["X-Anything : harmless?"] }), "any header, not only the checked ones"],
  ];
  for (const [r, why] of cases) {
    const db = await setup();
    const id = await held(db);
    assert.equal((await verifyHeldInbound(db, id, deps(server({ messages: { 41: { raw: r, internalDate: T0 - MIN } } })))).code, "header_malformed", why);
  }
});

test("a held From that differs from the server's From is refused", async () => {
  const db = await setup();
  const id = await held(db);
  const r = raw({ from: `Stranger <${STRANGER}>` });
  const out = await verifyHeldInbound(db, id, deps(server({ messages: { 41: { raw: r, internalDate: T0 - MIN } } })));
  assert.equal(out.code, "from_mismatch");
});

test("the server message must name the gateway address in To or Cc", async () => {
  const db = await setup();
  const id = await held(db);
  const r = raw({ to: "someone@example.test" });
  assert.equal((await verifyHeldInbound(db, id, deps(server({ messages: { 41: { raw: r, internalDate: T0 - MIN } } })))).code, "not_addressed");
  const db2 = await setup();
  const id2 = await held(db2);
  const r2 = raw({ to: "someone@example.test", cc: `Crow <${BOT_ADDR.toUpperCase()}>` });
  assert.equal((await verifyHeldInbound(db2, id2, deps(server({ messages: { 41: { raw: r2, internalDate: T0 - MIN } } })))).ok, true, "Cc counts, case-insensitively");
});

test("age is the SERVER's INTERNALDATE: an old real message is refused however fresh crow.db says it is", async () => {
  const db = await setup();
  const id = await held(db);
  const old = server({ messages: { 41: { raw: raw(), internalDate: T0 - HELD_MAX_AGE_MS - MIN } } });
  assert.equal((await verifyHeldInbound(db, id, deps(old))).code, "too_old");
  const future = server({ messages: { 41: { raw: raw(), internalDate: T0 + 60 * MIN } } });
  assert.equal((await verifyHeldInbound(db, id, deps(future))).code, "too_old", "a date from the future is not fresh either");
});

test("a server that cannot be reached refuses without quoting the error", async () => {
  const db = await setup();
  const id = await held(db);
  const err = new Error("NO [AUTH] friend@friends.test password wrong");
  const out = await verifyHeldInbound(db, id, deps(server({ fail: err })));
  assert.deepEqual(out, { ok: false, code: "server_unavailable" });
});

// ---------------------------------------------------------------- sender authentication

test("no authserv-id in the verified definition: refused (fail closed, nothing to trust)", async () => {
  const g = gateway();
  delete g.authservId;
  const db = await setup([g]);
  const id = await held(db);
  assert.equal((await verifyHeldInbound(db, id, deps(server()))).code, "auth_unconfigured");
});

test("Authentication-Results: only the receiving provider's, topmost, DMARC pass for the From domain", async () => {
  const cases = [
    [[`evil.test; dmarc=pass header.from=friends.test`], "auth_failed", "another authserv-id (sender-planted) is ignored"],
    [[`${AUTHSERV}; dmarc=fail (p=NONE) header.from=friends.test`], "auth_failed", "dmarc fail"],
    [[`${AUTHSERV}; dkim=pass header.i=@friends.test; spf=pass smtp.mailfrom=friends.test`], "auth_failed", "no dmarc result"],
    [[`${AUTHSERV}; dmarc=pass header.from=other.test`], "auth_failed", "pass for another domain"],
    [[`${AUTHSERV}; dmarc=fail header.from=friends.test`, PASS], "auth_failed", "a lower (sender-planted) pass under the provider's fail"],
    [[`${AUTHSERV.toUpperCase()}; DMARC=Pass (p=none) header.from=Friends.Test`], true, "case-insensitive"],
    [[`${AUTHSERV} 1; dmarc=pass header.from=friends.test`], true, "with a version"],
  ];
  for (const [ar, want, why] of cases) {
    const db = await setup();
    const id = await held(db);
    const out = await verifyHeldInbound(db, id, deps(server({ messages: { 41: { raw: raw({ ar }), internalDate: T0 - MIN } } })));
    if (want === true) assert.equal(out.ok, true, `${why}: ${JSON.stringify(out)}`);
    else assert.equal(out.code, want, why);
  }
});

test("trustedDmarcPass reads only the first header with the trusted authserv-id, and ignores comments", () => {
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc=pass (looks good; dmarc=fail) header.from=friends.test`], AUTHSERV, "friends.test"), true);
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc=fail (dmarc=pass header.from=friends.test)`], AUTHSERV, "friends.test"), false);
  assert.equal(trustedDmarcPass([`${AUTHSERV}; none`], AUTHSERV, "friends.test"), false);
  assert.equal(trustedDmarcPass([`${AUTHSERV}; spf=pass smtp.mailfrom=friends.test`, `${AUTHSERV}; dmarc=pass header.from=friends.test`],
    AUTHSERV, "friends.test"), false, "the provider's own (top) header has no DMARC result: a lower one is not read");
  assert.equal(trustedDmarcPass([], AUTHSERV, "friends.test"), false);
});

test("trustedDmarcPass: quoted strings are opaque, so a sender-controlled quoted value cannot plant a result", () => {
  // smtp.mailfrom's local part is the sender's; a provider may quote it into its own header.
  const planted = `${AUTHSERV}; spf=softfail smtp.mailfrom="x; dmarc=pass header.from=friends.test ;"@evil.test; dmarc=fail header.from=friends.test`;
  assert.equal(trustedDmarcPass([planted], AUTHSERV, "friends.test"), false, "the planted ';dmarc=pass' inside quotes is not a result");
  const plantedEsc = `${AUTHSERV}; spf=pass smtp.mailfrom="a\\\"; dmarc=pass header.from=friends.test"@evil.test; dmarc=fail header.from=friends.test`;
  assert.equal(trustedDmarcPass([plantedEsc], AUTHSERV, "friends.test"), false, "an escaped quote does not end the string");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; spf=pass smtp.mailfrom="a\\"; dmarc=pass header.from=friends.test; x=\\"b"@evil.test`], AUTHSERV, "friends.test"),
    false, "an escaped quote keeps the string open: the 'dmarc=pass' inside it is not a result");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc=pass header.from=friends.test; dmarc=fail header.from=friends.test`], AUTHSERV, "friends.test"),
    false, "two dmarc results: refused, not first-wins");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc=pass header.from="friends.test"`], AUTHSERV, "friends.test"), false, "a quoted header.from is not a domain");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc=pass header.from=friends.test smtp.mailfrom="unterminated`], AUTHSERV, "friends.test"),
    false, "an unterminated quote refuses the header");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc=pass header.from=friends.test header.from=evil.test`], AUTHSERV, "friends.test"),
    false, "two header.from properties: refused");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; spf=pass smtp.mailfrom="ok;fine"@friends.test; dmarc=pass header.from=friends.test`], AUTHSERV, "friends.test"),
    true, "a harmless quoted value elsewhere does not spoil a real pass");
  assert.equal(trustedDmarcPass([`${AUTHSERV}; dmarc/1=pass header.from=friends.test`], AUTHSERV, "friends.test"), true, "a method version is allowed");
});

test("verifyServerMessage: the byte checks on their own, for any transport that located the message", async () => {
  const gw = { address: BOT_ADDR, allowlist: [FRIEND], authservId: AUTHSERV };
  const expect = { messageId: "<m41@friends.test>", from: FRIEND, gateway: gw, now: T0 };
  // A transport may hand bytes as a Uint8Array (e.g. decoded from base64url): same answer.
  const ok = await verifyServerMessage({ raw: new Uint8Array(raw()), internalDate: T0 - MIN }, expect);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(Object.keys(ok.message).sort(), ["address", "from", "internalDate", "messageId", "references", "subject"]);
  assert.equal(ok.message.from, FRIEND);
  assert.deepEqual(ok.message.references, ["<m41@friends.test>"]);
  const cases = [
    [{ raw: raw({ messageId: "<other@x>" }), internalDate: T0 }, "message_id_mismatch"],
    [{ raw: raw({ from: STRANGER }), internalDate: T0 }, "from_mismatch"],
    [{ raw: raw({ to: "x@example.test" }), internalDate: T0 }, "not_addressed"],
    [{ raw: raw(), internalDate: "not a time" }, "too_old"],
    [{ raw: raw({ ar: [] }), internalDate: T0 }, "auth_failed"],
    [{ raw: Buffer.alloc(0), internalDate: T0 }, "unparseable"],
    [null, "unparseable"],
  ];
  for (const [msg, code] of cases) assert.equal((await verifyServerMessage(msg, expect)).code, code, code);
  assert.equal((await verifyServerMessage({ raw: raw(), internalDate: T0 }, { ...expect, gateway: { ...gw, authservId: undefined } })).code, "auth_unconfigured");
});

test("mailGatewaysOf keeps a well-formed authservId and refuses a malformed one", () => {
  const ok = mailGatewaysOf({ gateways: [gateway({ authservId: "MX.Provider.test" })] });
  assert.equal(ok.gateways[0].authservId, "mx.provider.test");
  const none = mailGatewaysOf({ gateways: [{ type: "mail", accountId: ACCOUNT, address: BOT_ADDR, allowlist: [] }] });
  assert.equal(Object.hasOwn(none.gateways[0], "authservId"), false, "absent stays absent (PR 1's shape)");
  for (const bad of ["", "has space", "semi;colon", 42, "x".repeat(300)]) {
    const r = mailGatewaysOf({ gateways: [gateway({ authservId: bad })] });
    assert.deepEqual(r.invalid.map((i) => i.reason), ["bad_authserv_id"], String(bad));
  }
});
