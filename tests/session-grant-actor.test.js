/**
 * #95 PR 1 — the GRANT ACTOR (design §5 "Actor", R1–R3).
 *
 *   - a grant's base actor is `{kind:"grant", id, projectId, label}` and is NEVER `session` (R1);
 *   - `resolveCallActor` returns it FIRST, before any `x-crow-actor-*` header or `_meta` (R2), so an
 *     `unknown` or a `bot/<id>` a call sends cannot narrow it away;
 *   - `isOwner` is POSITIVE: true only for the kinds that mean the operator, false for every kind it
 *     does not know (R3);
 *   - a grant is scoped LIKE A BOT by the share gate: its own project, no shares, owner-only tools
 *     refused — and its home project comes from the verified grant, never from `pi_bot_defs`.
 *
 * The owner's own behaviour is asserted unchanged alongside each rule.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const {
  OWNER, UNKNOWN, isOwner, isGrant, grantActor, resolveCallActor, forwardActorMeta,
  actorLabel, auditActor, actorFromEnv,
} = await import("../servers/research/actor.js");
const { boundByBotRules, decideProjectAccess, operatorVoiceActor } = await import(
  "../servers/shared/project-share-scope.js"
);

const GRANT_PROJECT = 42;

test("isOwner is POSITIVE: only the kinds that mean the operator are the owner", () => {
  assert.equal(isOwner(OWNER), true, "the owner kind");
  assert.equal(isOwner({ kind: "session" }), true, "the legacy owner spelling internal callers still use");
  for (const kind of ["grant", "bot", "agent", "contact", "peer", "unknown", "unattributed", "system", "human", "", "weird-new-kind"]) {
    assert.equal(isOwner({ kind }), false, `kind ${JSON.stringify(kind)} is NOT the owner`);
  }
  assert.equal(isOwner(null), false);
  assert.equal(isOwner(undefined), false);
  assert.equal(isOwner({}), false, "no kind at all is not the owner");
  assert.equal(isOwner("owner"), false, "a bare string is not an actor");
  // The voice executor is a bot with operator scope: still not `isOwner` (its own rule decides).
  assert.equal(isOwner(operatorVoiceActor()), false);
});

test("the grant actor is frozen, carries its project, and is never `session`", () => {
  const actor = grantActor({ id: "sg_" + "a".repeat(22), projectId: GRANT_PROJECT, label: "capstone" });
  assert.deepEqual({ ...actor }, { kind: "grant", id: "sg_" + "a".repeat(22), projectId: GRANT_PROJECT, label: "capstone" });
  assert.equal(Object.isFrozen(actor), true);
  assert.notEqual(actor.kind, "session", "R1: the kind `session` is never used for a connected session");
  assert.equal(isGrant(actor), true);
  assert.equal(isGrant({ kind: "session", id: "x" }), false, "`session` is not a grant");
  assert.equal(isGrant({ kind: "grant" }), false, "a grant needs an id");
});

test("resolveCallActor returns the GRANT first — an `unknown` or a `bot/<id>` header/_meta cannot narrow it", () => {
  const actor = grantActor({ id: "sg_" + "b".repeat(22), projectId: GRANT_PROJECT, label: "capstone" });

  const viaBotHeader = resolveCallActor(actor, {
    requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "someone-else" } },
  });
  assert.equal(viaBotHeader, actor, "the very same frozen base actor comes back");

  const viaUnknownMeta = resolveCallActor(actor, { _meta: { "crow/actor": { kind: "unknown" } } });
  assert.equal(viaUnknownMeta, actor);

  const viaBotMeta = resolveCallActor(actor, { _meta: { "crow/actor": { kind: "bot", id: "someone-else" } } });
  assert.equal(viaBotMeta, actor);

  // A peer marker cannot narrow it either.
  assert.equal(resolveCallActor(actor, { authInfo: { token: "peer-instance" } }), actor);

  // Owner calls behave EXACTLY as today: the owner base is narrowed by a header, a bot base stays.
  assert.deepEqual(resolveCallActor(OWNER, { _meta: { "crow/actor": { kind: "bot", id: "b1" } } }), { kind: "bot", id: "b1" });
  assert.deepEqual(resolveCallActor(OWNER, { requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "b1" } } }), { kind: "bot", id: "b1" });
  assert.deepEqual(resolveCallActor(OWNER, {}), OWNER);
  const botBase = { kind: "bot", id: "b2" };
  assert.deepEqual(resolveCallActor(botBase, { _meta: { "crow/actor": { kind: "bot", id: "other" } } }), botBase, "a bot base is immune too");
  assert.deepEqual(resolveCallActor(UNKNOWN, {}), UNKNOWN);
  // A forwarded grant is not a bot marker: nothing of the grant travels through forwardActorMeta.
  assert.deepEqual(forwardActorMeta({ requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "b1" } } }),
    { _meta: { "crow/actor": { kind: "bot", id: "b1" } } });
});

test("actorLabel and auditActor name a grant, and the operator/bot answers are unchanged", () => {
  assert.equal(actorLabel(OWNER), "owner");
  assert.equal(actorLabel({ kind: "bot", id: "b1" }), "bot:b1");
  assert.equal(actorLabel({ kind: "grant", id: "sg_x" }), "grant:sg_x");
  assert.equal(actorLabel(UNKNOWN), null);
  assert.equal(actorLabel({ kind: "agent", id: "a" }), null);

  assert.deepEqual(auditActor(OWNER), { actor_type: "local", actor_id: null });
  assert.deepEqual(auditActor({ kind: "bot", id: "b1" }), { actor_type: "bot", actor_id: "b1" });
  assert.deepEqual(auditActor(UNKNOWN), { actor_type: "local", actor_id: "unknown" });
  assert.deepEqual(auditActor({ kind: "grant", id: "sg_x" }), { actor_type: "local", actor_id: "grant:sg_x" },
    "the audit column's CHECK allows no grant kind, so the grant id is carried in actor_id");
  assert.deepEqual(auditActor(actorFromEnv({ CROW_ACTOR_KIND: "owner" })), { actor_type: "local", actor_id: null },
    "the env's owner is still the owner");
});

/** A db that answers `project_spaces` and REFUSES to be asked about `pi_bot_defs`. */
function fakeDb(activeProjectId = GRANT_PROJECT) {
  const asked = [];
  return {
    asked,
    async execute(query) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const params = (query && typeof query === "object" ? query.args : []) || [];
      asked.push(text);
      if (/pi_bot_defs/.test(text)) throw new Error("a grant's home project must never come from pi_bot_defs");
      if (/FROM\s+project_spaces/i.test(text)) {
        return { rows: Number(params[0]) === activeProjectId ? [{ id: Number(params[0]) }] : [] };
      }
      return { rows: [] };
    },
  };
}

test("a grant is scoped like a bot: its own project, no shares, owner-only tools refused", async () => {
  const actor = grantActor({ id: "sg_" + "c".repeat(22), projectId: GRANT_PROJECT, label: "capstone" });
  const db = fakeDb();
  assert.equal(boundByBotRules(actor), true, "the bot rules bind a grant");
  assert.equal(boundByBotRules(OWNER), false, "and never the operator");
  assert.equal(boundByBotRules(operatorVoiceActor()), false);

  const home = await decideProjectAccess(db, actor, { tool: "crow_search_memories", projectId: GRANT_PROJECT });
  assert.equal(home.allowed, true, "the grant's own project is allowed");
  assert.equal(home.projectId, GRANT_PROJECT);

  const other = await decideProjectAccess(db, actor, { tool: "crow_search_memories", projectId: 999 });
  assert.equal(other.allowed, false, "no share covers another project in v1");
  assert.equal(other.code, "no_share");

  const ownerOnly = await decideProjectAccess(db, actor, { tool: "crow_create_project" });
  assert.equal(ownerOnly.allowed, false);
  assert.equal(ownerOnly.code, "owner_only");

  const omitted = await decideProjectAccess(db, actor, { tool: "crow_store_memory" });
  assert.equal(omitted.allowed, true, "an omitted project means the grant's project");
  assert.equal(omitted.projectId, GRANT_PROJECT);

  assert.equal(db.asked.some((sql) => /pi_bot_defs/.test(sql)), false,
    "the grant's home project came from the grant, never from pi_bot_defs");

  // The operator is untouched: every tool, every project, no refusal.
  for (const tool of ["crow_search_memories", "crow_create_project", "crow_dream"]) {
    const allowed = await decideProjectAccess(db, OWNER, { tool, projectId: 999 });
    assert.equal(allowed.allowed, true, `the owner keeps ${tool}`);
  }
  // A grant whose project was archived has no home project, so a write is refused instead of landing.
  const archived = fakeDb(-1);
  const noHome = await decideProjectAccess(archived, actor, { tool: "crow_store_memory" });
  assert.equal(noHome.allowed, false, "an inactive project leaves the grant nowhere to write");
});