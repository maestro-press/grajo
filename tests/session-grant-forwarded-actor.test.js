/**
 * #95 PR 2 (lane B MED-1a) — A FORWARDED GRANT IS A NON-OWNER, BOT-BOUND ACTOR EVERYWHERE.
 *
 * The per-grant router (`servers/gateway/session-grant-router.js` `grantMeta`) forwards
 * `_meta["crow/actor"] = {kind:"grant", id, projectId, label}` to the server it calls. Before this
 * test's rule, `resolveCallActor` knew only two `_meta` shapes (a bot, everything-else-UNKNOWN), so a
 * forwarded `grant`:
 *
 *   - fell through the grant BASE branch (the called server's own base is the owner's, or none), and
 *   - resolved to `UNKNOWN` — which `boundByBotRules` does NOT bind, so the share gate handed it the
 *     operator's own-client rule.
 *
 * The rule pinned here: a forwarded grant resolves to a FROZEN grant-shaped actor that
 * `boundByBotRules` binds (no owner, no shares, home = its projectId only when the id is
 * well-formed; otherwise UNKNOWN-but-bound), and it never resolves to the base actor (the operator)
 * and never to an unbound `unknown`. A grant BASE still returns first, and a peer still returns
 * UNKNOWN (unchanged).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const actor = await import("../servers/research/actor.js");
const scope = await import("../servers/shared/project-share-scope.js");

const GRANT_ID = "sg_abcdefghijklmnopqrstuv";
const PROJECT = 11;
const OTHER_PROJECT = 12;

/** The shape the router forwards (`grantMeta`). */
const grantMeta = (over = {}) => ({ kind: "grant", id: GRANT_ID, projectId: PROJECT, label: "capstone session", ...over });
const withMeta = (m) => ({ _meta: { "crow/actor": m } });

/** A db-shaped stub: `project_spaces` answers for the two fixture projects only. */
function fakeDb(projects = [PROJECT, OTHER_PROJECT]) {
  return {
    async execute(query) {
      const text = String(query && typeof query === "object" ? query.sql : query);
      const args = (query && typeof query === "object" ? query.args : []) || [];
      if (/FROM\s+project_spaces/i.test(text)) {
        const id = Number(args[0]);
        return { rows: projects.includes(id) ? [{ id }] : [] };
      }
      return { rows: [], rowsAffected: 0 };
    },
  };
}

test("MED-1a: a forwarded grant resolves to the FROZEN grant actor, never the base (owner) actor", () => {
  const resolved = actor.resolveCallActor(actor.OWNER, withMeta(grantMeta()));
  assert.deepEqual(resolved, { kind: "grant", id: GRANT_ID, projectId: PROJECT, label: "capstone session" });
  assert.equal(Object.isFrozen(resolved), true, "frozen, so nothing can widen it after the fact");
  assert.notEqual(resolved.kind, "owner");
  assert.equal(actor.isOwner(resolved), false, "a grant is never the operator");
  assert.equal(actor.isGrant(resolved), true);
  assert.equal(scope.boundByBotRules(resolved), true, "bound by the bot rules -> the share gate scopes it");

  // The same marker over an UNKNOWN base (and over no base) still yields the grant.
  for (const base of [actor.UNKNOWN, undefined]) {
    assert.equal(actor.resolveCallActor(base, withMeta(grantMeta())).kind, "grant");
  }
  // A BOT base still wins: a granted server built for a bot must not be widened into a grant by a `_meta`
  // marker (the per-grant router targets the owner's own mounts, whose base is the owner or unknown).
  assert.deepEqual(actor.resolveCallActor({ kind: "bot", id: "researcher" }, withMeta(grantMeta())),
    { kind: "bot", id: "researcher" });
});

test("MED-1a: a forwarded grant may only NARROW the OWNER base — every other base keeps no project", () => {
  // The per-grant router's path: owner -> ONE project. The project is kept, and it is never the owner.
  const ownerBase = actor.resolveCallActor(actor.OWNER, withMeta(grantMeta()));
  assert.equal(ownerBase.kind, "grant");
  assert.equal(ownerBase.projectId, PROJECT, "the owner base is narrowed to the grant's one project");

  // An UNKNOWN base (a `--no-auth` mount) gains NO project from the marker: keeping it would be a
  // widening, so the answer is the bound, project-less grant (`UNKNOWN_FORWARDED_GRANT`).
  const onUnknown = actor.resolveCallActor(actor.UNKNOWN, withMeta(grantMeta()));
  assert.equal(onUnknown.kind, "grant", "still grant-shaped, so the bot rules still bind it");
  assert.equal(onUnknown.projectId, null, "an unknown base is never re-widened to the grant's project");
  assert.equal(actor.isOwner(onUnknown), false);
  assert.equal(scope.boundByBotRules(onUnknown), true);

  // A base a request HEADER already narrowed to a bot is not re-pointed at the grant's project either:
  // the header narrowing already happened, so the grant can only leave it with no project at all.
  const onHeaderBot = actor.resolveCallActor(actor.OWNER, {
    requestInfo: { headers: { "x-crow-actor-kind": "bot", "x-crow-actor-id": "researcher" } },
    _meta: { "crow/actor": grantMeta() },
  });
  assert.equal(onHeaderBot.kind, "grant");
  assert.equal(onHeaderBot.projectId, null, "a header-narrowed bot is never re-widened by a _meta grant");
  assert.equal(scope.boundByBotRules(onHeaderBot), true);

  // `isOwner` is the rule, and the legacy `session` spelling IS the operator: narrowed like the owner.
  assert.equal(actor.resolveCallActor({ kind: "session" }, withMeta(grantMeta())).projectId, PROJECT);
});

test("MED-1a: a forwarded grant is attributed to grant:<id> in labels and audit rows, never as the owner", () => {
  const resolved = actor.resolveCallActor(actor.OWNER, withMeta(grantMeta()));
  assert.equal(actor.actorLabel(resolved), `grant:${GRANT_ID}`);
  const row = actor.auditActor(resolved);
  assert.equal(row.actor_type, "local", "the audit column's CHECK allows no grant kind; the id carries it");
  assert.equal(row.actor_id, `grant:${GRANT_ID}`);
  assert.notEqual(row.actor_id, null, "never the operator's own audit id");
});

test("MED-1a: only kind, id, project and label travel — nothing else can ride a forwarded grant", () => {
  const resolved = actor.resolveCallActor(actor.OWNER, withMeta(grantMeta({
    operatorVoice: true, botSession: true, id: GRANT_ID, extra: "ignored",
  })));
  assert.deepEqual(Object.keys(resolved).sort(), ["id", "kind", "label", "projectId"]);
  assert.equal(resolved.operatorVoice, undefined);
  assert.equal(resolved.botSession, undefined);
  assert.equal(scope.isOperatorVoice(resolved), false);
});

test("MED-1a: an unusable forwarded grant is UNKNOWN-but-BOUND (frozen, no project), never the own-client base", () => {
  const cases = [
    { why: "no id at all", meta: grantMeta({ id: undefined }) },
    { why: "an empty id", meta: grantMeta({ id: "" }) },
    { why: "an id that is not a plain actor id", meta: grantMeta({ id: "grant id with spaces" }) },
  ];
  for (const { why, meta } of cases) {
    const resolved = actor.resolveCallActor(actor.OWNER, withMeta(meta));
    assert.equal(resolved.kind, "grant", `${why}: still grant-shaped`);
    assert.notEqual(resolved.kind, "unknown", `${why}: an unbound unknown is NOT acceptable`);
    assert.equal(actor.isOwner(resolved), false, `${why}: never the operator`);
    assert.equal(scope.boundByBotRules(resolved), true, `${why}: bound by the bot rules`);
    assert.equal(resolved.projectId, null, `${why}: no project`);
    assert.equal(Object.isFrozen(resolved), true);
  }
  // A project that is not a positive safe integer is dropped, and the grant still binds.
  for (const bad of [0, -3, "abc", null, 1.5]) {
    const resolved = actor.resolveCallActor(actor.OWNER, withMeta(grantMeta({ projectId: bad })));
    assert.equal(resolved.projectId, null, `projectId ${String(bad)} is dropped`);
    assert.equal(scope.boundByBotRules(resolved), true);
  }
});

test("MED-1a: the share gate is SCOPED for a forwarded grant (own project only, no shares, no owner verbs)", async () => {
  const db = fakeDb();
  const gate = scope.makeShareGate(db, "crow_search_memories", {
    baseActor: actor.OWNER,               // the operator's own base: the forwarded grant must NOT inherit it
    extra: withMeta(grantMeta()),
  });
  assert.equal(gate.actor.kind, "grant", "the gate resolved the forwarded grant");

  // Its own project: allowed.
  const own = await gate.check(PROJECT, {});
  assert.equal(own.isError, undefined, JSON.stringify(own));
  assert.equal(own.projectId, PROJECT);

  // Another project: refused, with the not-a-share refusal (never a pass).
  const other = await gate.check(OTHER_PROJECT, {});
  assert.equal(other.isError, true, "another project is refused");
  assert.match(other.content[0].text, /No share grants/);

  // An omitted project is HOME (never the global scope), and a write with no project still lands home.
  const home = await gate.check(undefined, {});
  assert.equal(home.projectId, PROJECT);
  assert.equal((await gate.readScope()).homeProjectId, PROJECT);
  assert.deepEqual(await gate.writeProject(undefined), { projectId: PROJECT });

  // Owner-only tools are refused outright.
  const ownerOnly = await gate.check(PROJECT, {});
  assert.equal(ownerOnly.isError, undefined);
  const ownerVerb = scope.makeShareGate(db, "crow_create_project", {
    baseActor: actor.OWNER, extra: withMeta(grantMeta()),
  });
  const refused = await ownerVerb.check(PROJECT, {});
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /for the owner only/);
});

test("MED-1a: an unusable forwarded grant gets NO project from the share gate (reads match nothing, writes refused)", async () => {
  const db = fakeDb();
  const gate = scope.makeShareGate(db, "crow_search_memories", {
    baseActor: actor.OWNER, extra: withMeta(grantMeta({ id: "" })),
  });
  assert.equal(gate.actor.kind, "grant");
  const named = await gate.check(PROJECT, {});
  assert.equal(named.isError, true, "a named project is refused");
  const read = await gate.check(undefined, {});
  assert.equal(read.projectId, null, "an omitted project resolves to no project");
  assert.deepEqual(await gate.readScope(), { homeProjectId: null }, "so a read matches nothing");
  const write = await gate.writeProject(undefined);
  assert.equal(write.refused, true, "and a write is refused");
});

test("MED-1a: a grant BASE still returns first, and a peer still resolves to UNKNOWN (unchanged)", () => {
  const base = actor.grantActor({ id: GRANT_ID, projectId: PROJECT, label: "base" });
  // Even a per-call bot marker cannot replace the frozen base.
  const fromBotMeta = actor.resolveCallActor(base, withMeta({ kind: "bot", id: "researcher" }));
  assert.equal(fromBotMeta, base, "the base actor is returned as-is");
  assert.equal(fromBotMeta.projectId, PROJECT);

  // A peer is refused before `_meta` is even read.
  const peerExtra = { authInfo: { token: "peer-instance" }, _meta: { "crow/actor": grantMeta() } };
  assert.deepEqual(actor.resolveCallActor(actor.OWNER, peerExtra), actor.UNKNOWN);
  assert.deepEqual(actor.resolveCallActor(actor.UNKNOWN, peerExtra), actor.UNKNOWN);

  // And a `_meta` the caller cannot use still fails closed to UNKNOWN (not the base).
  assert.deepEqual(actor.resolveCallActor(actor.OWNER, withMeta({ kind: "peer" })), actor.UNKNOWN);
  assert.deepEqual(actor.resolveCallActor(actor.OWNER, withMeta({ kind: "agent" })), actor.UNKNOWN);
});