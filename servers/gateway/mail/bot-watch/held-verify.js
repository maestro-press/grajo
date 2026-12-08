/**
 * #61 PR 2 prep: a `held` mail_bot_inbound row is a HINT; the mail server is the evidence.
 *
 * Everything the bot mail watch (watch.js) reads and writes is in crow.db: the held row, the
 * mail_messages row it points at, and mail_folders' UIDVALIDITY. A contained bot can write crow.db,
 * so it can forge a whole "inbound message from an allowlisted sender". Before anything answers a
 * held row (the PR 2 reply door, or a staged reply), `verifyHeldInbound` re-reads that message from
 * the account's IMAP server and checks, in this order:
 *
 *  1. the gateway env flag (never crow.db), then the held row (status `held`);
 *  2. the bot definition, re-verified through the bot-def MAC, still carrying this account+address,
 *     and its allowlist as it is NOW (the hold's verdict is not reused);
 *  3. crow.db's own copy says INBOX, and its folder's UIDVALIDITY and the UID are where to look. The
 *     server read is always the literal `INBOX` (RFC 3501's one fixed name), never a crow.db path;
 *  4. the server: the INBOX's UIDVALIDITY equals the hint (else `uidvalidity_changed`: those UIDs name
 *     other messages), and the UID exists;
 *  5. the server's bytes: exactly one Message-ID, equal to the held one; exactly one From header with
 *     exactly one clean address, equal to the held From and on the allowlist; the gateway address in
 *     To or Cc; not mail from the gateway address itself;
 *  6. the server's INTERNALDATE no older than HELD_MAX_AGE_MS and not from the future (crow.db's date is
 *     not consulted: a bot could point a fresh-looking row at an old real message);
 *  7. sender authentication: the FIRST Authentication-Results header carrying the authserv-id the
 *     verified definition names (RFC 8601: the receiving provider strips copies of its own id that
 *     arrive with the message, and adds its own on top) says `dmarc=pass` for the From's domain. No
 *     authserv-id in the definition is `auth_unconfigured`: fail closed, there is nothing to trust.
 *
 * The answer carries the server's From (the only address a reply may go to; Reply-To is never read),
 * the Message-ID and References for threading, and the UIDVALIDITY/UID it checked. It never sends,
 * never changes a row and never logs or returns a server error's text (it can quote the account).
 */
import PostalMime from "postal-mime";
import { verifyBotDef } from "../../../shared/bot-def-mac.js";
import { parseAddressListDetailed } from "../../staged/canonical.js";
import { botWatchEnabled } from "../flag.js";
import { MAX_RAW_BYTES } from "../parse.js";
import { mailGatewaysOf, normalAddress } from "./gateway-def.js";

/** The oldest server INTERNALDATE a reply may answer: the watch's own lookback (2 days). */
export const HELD_MAX_AGE_MS = 2 * 24 * 3600 * 1000;
/** How far in the future a server clock may put a message before it is not believed. */
export const HELD_FUTURE_SKEW_MS = 15 * 60 * 1000;
/** The one folder a held message may be in, by RFC 3501's fixed name. */
const INBOX = "INBOX";

const refuse = (code) => ({ ok: false, code });

async function defaultWithAdapter(accountId, fn) {
  const { reportsAdapterFor } = await import("../../boot/mail-boot.js");
  return reportsAdapterFor({ id: accountId }, fn);
}

/** The single `<id>` of a Message-ID header value, or null. */
function oneMessageId(value) {
  const m = /^\s*(<[^<>\s]+>)\s*$/.exec(String(value ?? ""));
  return m ? m[1] : null;
}

/**
 * An Authentication-Results value as RFC 8601 sees it: resinfo groups split on `;`, each a list of
 * whitespace-separated tokens. Quoted strings (with backslash escapes) and comments are OPAQUE: a `;`,
 * a space or a `dmarc=pass` inside one is never a separator or a result. That matters because parts
 * of the provider's own header come from the sender (smtp.mailfrom's local part can be quoted). A
 * comment is dropped; a quoted string stays inside its token and marks it `quoted`. An unterminated
 * quote or comment answers null: the header is refused, never guessed at.
 * @returns {Array<Array<{text: string, quoted: boolean}>>|null}
 */
export function lexAuthResults(value) {
  const text = String(value ?? "");
  const groups = [[]];
  let token = null;
  const end = () => { if (token) { groups[groups.length - 1].push(token); token = null; } };
  const add = (c, quoted = false) => {
    if (!token) token = { text: "", quoted: false };
    token.text += c;
    if (quoted) token.quoted = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      add(c, true);
      let closed = false;
      for (i++; i < text.length; i++) {
        const q = text[i];
        if (q === "\\") { if (i + 1 >= text.length) return null; add(q + text[++i], true); continue; }
        add(q, true);
        if (q === '"') { closed = true; break; }
      }
      if (!closed) return null;
      continue;
    }
    if (c === "(") {
      let depth = 1;
      for (i++; i < text.length && depth > 0; i++) {
        const q = text[i];
        if (q === "\\") { i++; continue; }
        if (q === "(") depth++;
        else if (q === ")") depth--;
      }
      if (depth !== 0) return null;
      i--;
      end();
      continue;
    }
    if (c === ")") return null;
    if (c === ";") { end(); groups.push([]); continue; }
    if (/\s/.test(c)) { end(); continue; }
    add(c);
  }
  end();
  return groups;
}

/** RFC 5322 comments removed (nesting-aware, quoted strings kept): used for the From group check. */
function stripComments(text) {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && i + 1 < text.length) { if (depth === 0) out += c + text[i + 1]; i++; continue; }
    if (depth === 0 && c === '"') { quoted = !quoted; out += c; continue; }
    if (!quoted && c === "(") { depth++; continue; }
    if (!quoted && c === ")" && depth > 0) { depth--; continue; }
    if (depth === 0) out += c;
  }
  return out;
}

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const DMARC_METHOD_RE = /^dmarc(?:\/\d+)?=([a-z]+)$/;

/**
 * Does the first Authentication-Results value whose authserv-id is `authservId` carry exactly one
 * `dmarc` result, `pass`, with exactly one unquoted `header.from=<fromDomain>`? `values` are the header
 * values, top first. Any doubt (no such header, a lexing failure, two dmarc results, two header.from,
 * a quoted value where a domain belongs) answers false.
 */
export function trustedDmarcPass(values, authservId, fromDomain) {
  const want = String(authservId || "").toLowerCase();
  const domain = String(fromDomain || "").toLowerCase();
  if (!want || !DOMAIN_RE.test(domain)) return false;
  for (const value of values || []) {
    const groups = lexAuthResults(value);
    if (!groups || !groups[0] || !groups[0][0]) {
      // Unreadable: it may or may not be the provider's. If it could be, refuse rather than skip it.
      if (String(value ?? "").trim().toLowerCase().startsWith(want)) return false;
      continue;
    }
    const head = groups[0][0];
    if (head.quoted || head.text.toLowerCase() !== want) continue;
    // The provider's own (topmost) header decides, pass or not.
    const dmarc = groups.slice(1).filter((g) => g[0] && !g[0].quoted && DMARC_METHOD_RE.test(g[0].text.toLowerCase()));
    if (dmarc.length !== 1) return false;
    const [method, ...props] = dmarc[0];
    if (DMARC_METHOD_RE.exec(method.text.toLowerCase())[1] !== "pass") return false;
    const froms = props.filter((t) => t.text.toLowerCase().startsWith("header.from="));
    if (froms.length !== 1 || froms[0].quoted) return false;
    return froms[0].text.toLowerCase() === `header.from=${domain}`;
  }
  return false;
}

/**
 * @param {object} db crow.db client
 * @param {number} inboundId mail_bot_inbound.id
 * @param {{env?: object, now?: () => number, verify?: (row: object) => Promise<{ok: boolean}>,
 *          verifyOpts?: object, withAdapter?: (accountId: string, fn: Function) => Promise<any>}} [deps]
 * @returns {Promise<{ok: true, verified: object} | {ok: false, code: string}>}
 */
export async function verifyHeldInbound(db, inboundId, deps = {}) {
  const env = deps.env ?? process.env;
  if (!botWatchEnabled(env)) return refuse("flag_off");
  const now = (deps.now ?? Date.now)();
  const verify = deps.verify ?? ((row) => verifyBotDef(row, { db, ...(deps.verifyOpts || {}) }));
  const withAdapter = deps.withAdapter ?? defaultWithAdapter;

  // 1. The held row (a hint).
  const row = (await db.execute({
    sql: "SELECT bot_id, account_id, address, message_id, mail_row_id, from_addr, status FROM mail_bot_inbound WHERE id = ?",
    args: [inboundId],
  })).rows[0];
  if (!row) return refuse("no_row");
  if (row.status !== "held") return refuse("not_held");
  const botId = String(row.bot_id);
  const accountId = String(row.account_id);
  const address = normalAddress(row.address);
  const heldFrom = normalAddress(row.from_addr);
  const heldMessageId = oneMessageId(row.message_id);
  if (!address || !heldFrom || !heldMessageId) return refuse("no_row");

  // 2. The definition, re-verified, and the gateway as it is now.
  const def = (await db.execute({
    sql: "SELECT bot_id, definition, enabled, project_id, def_mac, def_generation FROM pi_bot_defs WHERE bot_id = ?",
    args: [botId],
  })).rows[0];
  if (!def || Number(def.enabled) !== 1) return refuse("def_unverified");
  let verdict;
  try { verdict = await verify(def); } catch { verdict = null; }
  if (!verdict || verdict.ok !== true) return refuse("def_unverified");
  let definition;
  try { definition = JSON.parse(def.definition); } catch { return refuse("def_unverified"); }
  const gw = mailGatewaysOf(definition).gateways.find((g) => g.accountId === accountId && g.address === address);
  if (!gw) return refuse("no_gateway");
  if (!gw.allowlist.includes(heldFrom)) return refuse("sender_not_allowed");

  // 3. crow.db's copy: where to look.
  const local = (await db.execute({
    sql: `SELECT m.uid, f.path, f.uid_validity FROM mail_messages m JOIN mail_folders f ON f.id = m.folder_id
          WHERE m.id = ? AND m.account_id = ?`,
    args: [row.mail_row_id, accountId],
  })).rows[0];
  if (!local) return refuse("no_local_copy");
  if (String(local.path).toUpperCase() !== INBOX) return refuse("not_inbox");
  const uid = Number(local.uid);
  const expectedUidValidity = Number(local.uid_validity);
  if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(expectedUidValidity) || expectedUidValidity < 1) {
    return refuse("no_local_copy");
  }

  // 4. The server.
  let fetched;
  try {
    fetched = await withAdapter(accountId, async (adapter) => {
      const listing = await adapter.list(INBOX, { lowUid: uid, highUid: uid });
      if (Number(listing?.uidValidity) !== expectedUidValidity) return { code: "uidvalidity_changed" };
      if (!Array.isArray(listing.items) || !listing.items.some((i) => Number(i.uid) === uid)) return { code: "not_on_server" };
      const got = await adapter.get(INBOX, [uid]);
      const message = Array.isArray(got) ? got.find((m) => Number(m.uid) === uid) : null;
      if (!message) return { code: "not_on_server" };
      return { message };
    });
  } catch {
    return refuse("server_unavailable");
  }
  if (!fetched || fetched.code) return refuse(fetched?.code || "server_unavailable");
  const checked = await verifyServerMessage(fetched.message, { messageId: heldMessageId, from: heldFrom, gateway: gw, now });
  if (!checked.ok) return checked;
  return {
    ok: true,
    verified: { botId, accountId, address, ...checked.message, uid, uidValidity: expectedUidValidity },
  };
}

/**
 * Steps 5-7 on a message a server handed back, whatever the transport that located it (IMAP today; a
 * Gmail API locator would hand the same `{raw, internalDate}`): exactly one Message-ID equal to
 * `messageId`; exactly one From with one clean address, equal to `from`, on the gateway's allowlist and
 * not the gateway address; the gateway address in To or Cc; `internalDate` (the SERVER's, epoch ms)
 * within the age window; and the provider's topmost Authentication-Results saying DMARC pass for the
 * From domain under the gateway's `authservId`.
 * @param {{raw: Buffer|Uint8Array, internalDate: number}} message
 * @param {{messageId: string, from: string, gateway: {address: string, allowlist: string[], authservId?: string}, now: number}} expect
 * @returns {Promise<{ok: true, message: {address: string, from: string, messageId: string, references: string[],
 *          subject: string, internalDate: number}} | {ok: false, code: string}>}
 */
export async function verifyServerMessage(message, { messageId: heldMessageId, from: heldFrom, gateway: gw, now }) {
  const raw = message?.raw;
  const internalDate = message?.internalDate;
  const address = gw.address;
  if (!raw || raw.length === 0 || raw.length > MAX_RAW_BYTES) return refuse("unparseable");

  // 5. The server's bytes.
  let email;
  try { email = await PostalMime.parse(raw); } catch { return refuse("unparseable"); }
  const headers = Array.isArray(email.headers) ? email.headers : [];
  // A header name with whitespace before its colon ("From :", "Authentication-Results\t:") is obsolete
  // syntax that readers disagree on: one honours it as From, another ignores it. Trimming it would let a
  // sender-planted spaced Authentication-Results read as the provider's; ignoring it would let a spaced
  // second From pass unseen. So the whole message is refused (a security review of #244's M3 fix).
  if (headers.some((h) => !h || String(h.key ?? "") !== String(h.key ?? "").trim())) return refuse("header_malformed");
  const all = (key) => headers.filter((h) => h.key === key).map((h) => String(h.value ?? ""));

  const ids = all("message-id");
  if (ids.length !== 1 || oneMessageId(ids[0]) !== heldMessageId) return refuse("message_id_mismatch");

  const froms = all("from");
  if (froms.length !== 1) return refuse("from_invalid");
  const parsedFrom = parseAddressListDetailed(froms[0]);
  if (parsedFrom.invalid.length !== 0 || parsedFrom.addresses.length !== 1 || /[:;]/.test(stripComments(froms[0]).replace(/"[^"]*"/g, ""))) {
    return refuse("from_invalid");
  }
  const from = parsedFrom.addresses[0];
  if (from !== heldFrom) return refuse("from_mismatch");
  if (!gw.allowlist.includes(from)) return refuse("sender_not_allowed");
  if (from === address) return refuse("from_self");

  const recipients = parseAddressListDetailed([...all("to"), ...all("cc")]).addresses;
  if (!recipients.includes(address)) return refuse("not_addressed");

  // 6. Age, by the server's clock.
  const at = Number(internalDate);
  if (!Number.isFinite(at) || at < now - HELD_MAX_AGE_MS || at > now + HELD_FUTURE_SKEW_MS) return refuse("too_old");

  // 7. Sender authentication, from the receiving provider only.
  if (!gw.authservId) return refuse("auth_unconfigured");
  const fromDomain = from.slice(from.lastIndexOf("@") + 1);
  if (!trustedDmarcPass(all("authentication-results"), gw.authservId, fromDomain)) return refuse("auth_failed");

  const references = String(email.references ?? "").match(/<[^<>\s]+>/g) || [];
  return {
    ok: true,
    message: {
      address,
      from,
      messageId: heldMessageId,
      references: [...references.slice(-49), heldMessageId],
      subject: typeof email.subject === "string" ? email.subject.trim() : "",
      internalDate: at,
    },
  };
}
