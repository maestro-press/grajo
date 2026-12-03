/**
 * invite-signature-banner — the ONE invite refusal with owner-approved copy
 * reaches the dashboard in the owner's language.
 *
 * The sharing tool wraps the refusal ("Failed to accept invite: …"), so the
 * banner matches the refusal by substring. Every other invite error keeps
 * reaching the owner exactly as it arrived (raw), which is what these tests
 * pin as much as the translation itself.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { INVITE_SIGNATURE_INVALID } from "../servers/sharing/identity.js";
import { translations } from "../servers/gateway/dashboard/shared/i18n.js";
import { renderContactList } from "../servers/gateway/dashboard/panels/contacts/html.js";
import { buildMessagesHTML } from "../servers/gateway/dashboard/panels/messages/html.js";
import { handleContactAction } from "../servers/gateway/dashboard/panels/contacts/api-handlers.js";
import { handlePostAction } from "../servers/gateway/dashboard/panels/messages/api-handlers.js";

// The two approved strings — verbatim, and the only new copy this adds.
const EN = "Invite code signature is missing or invalid";
const ES = "La firma del código de invitación falta o no es válida";

// What the tool actually hands the panel for this failure (see
// servers/sharing/tools/contacts.js crow_accept_invite's catch).
const TOOL_TEXT = `Failed to accept invite: ${INVITE_SIGNATURE_INVALID}`;
// Any other invite failure, untouched by this change.
const OTHER = "Invite code has expired";

function fakeRes() {
  return {
    _r: null,
    headersSent: false,
    redirectAfterPost(p) { this._r = p; this.headersSent = true; return true; },
  };
}

function fakeDb() {
  return {
    async execute(q) {
      const sql = typeof q === "string" ? q : q.sql;
      if (/SELECT id FROM contacts WHERE crow_id/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
}

function errorClient(text) {
  return async () => ({
    callTool: async () => ({ isError: true, content: [{ type: "text", text }] }),
    close: async () => {},
  });
}

/** Run the contacts accept action and render its banner in `lang`. */
async function contactsBanner(text, lang) {
  const db = fakeDb();
  const req = { method: "POST", body: { action: "accept_invite", invite_code: "crow:abcdefghij.p.s" } };
  const result = await handleContactAction(req, db, { sharingClientFactory: errorClient(text) });
  return renderContactList([], [], {}, lang, { inviteError: result.inviteError });
}

/** Run the messages accept action and render its banner in `lang`. */
async function messagesBanner(text, lang) {
  const db = fakeDb();
  const res = fakeRes();
  const req = { method: "POST", body: { action: "accept_invite", invite_code: "crow:abcdefghij.p.s" } };
  await handlePostAction(req, res, { db, sharingClientFactory: errorClient(text) });
  return buildMessagesHTML({
    items: [], totalUnread: 0, aiConfigured: false, storageAvailable: false,
    inviteResult: null, inviteError: req._inviteError || null, lang,
    botInvite: null, requests: [], csrf: "", inviteShare: null,
    personInvite: null, shortCodeShare: null,
    botDirectory: { groups: [], total: 0, notAddedCount: 0 },
  });
}

test("the approved key exists with exactly the approved EN and ES text", () => {
  const entry = translations["contacts.inviteSignatureInvalid"];
  assert.ok(entry, "contacts.inviteSignatureInvalid is in the i18n table");
  assert.equal(entry.en, EN);
  assert.equal(entry.es, ES);
});

test("contacts banner: lang es shows the approved Spanish text", async () => {
  const html = await contactsBanner(TOOL_TEXT, "es");
  assert.ok(html.includes(ES), "approved Spanish string rendered");
  assert.ok(!html.includes(INVITE_SIGNATURE_INVALID), "the raw English refusal is not shown");
});

test("contacts banner: lang en shows the approved English text", async () => {
  const html = await contactsBanner(TOOL_TEXT, "en");
  assert.ok(html.includes(EN), "approved English string rendered");
});

test("contacts banner: an unrelated invite error is unchanged in both languages", async () => {
  for (const lang of ["en", "es"]) {
    const html = await contactsBanner(OTHER, lang);
    assert.ok(html.includes(OTHER), `raw error kept (${lang})`);
    assert.ok(!html.includes(EN) && !html.includes(ES), `no substitute copy (${lang})`);
  }
});

test("contacts banner: a tool text that IS the refusal (no prefix) is localized too", async () => {
  const html = await contactsBanner(INVITE_SIGNATURE_INVALID, "es");
  assert.ok(html.includes(ES));
});

test("messages banner: lang es shows the approved Spanish text", async () => {
  const html = await messagesBanner(TOOL_TEXT, "es");
  assert.ok(html.includes(ES), "approved Spanish string rendered");
  assert.ok(!html.includes(INVITE_SIGNATURE_INVALID), "the raw English refusal is not shown");
});

test("messages banner: lang en shows the approved English text", async () => {
  const html = await messagesBanner(TOOL_TEXT, "en");
  assert.ok(html.includes(EN), "approved English string rendered");
});

test("messages banner: an unrelated invite error is unchanged in both languages", async () => {
  for (const lang of ["en", "es"]) {
    const html = await messagesBanner(OTHER, lang);
    assert.ok(html.includes(OTHER), `raw error kept (${lang})`);
    assert.ok(!html.includes(EN) && !html.includes(ES), `no substitute copy (${lang})`);
  }
});

test("messages banner: a tool text that IS the refusal (no prefix) is localized too", async () => {
  const html = await messagesBanner(INVITE_SIGNATURE_INVALID, "es");
  assert.ok(html.includes(ES));
});