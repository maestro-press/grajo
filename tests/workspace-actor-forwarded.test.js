/**
 * #95 PR 2 (lane B MED-1b) — THE WORKSPACE SERVER NEVER TREATS A FORWARDED ACTOR AS THE OWNER.
 *
 * `bundles/workspace/server/actor.js` `resolveActor` used to answer `null` for every forwarded `_meta`
 * actor kind it did not model. `null` means "this process carries no actor" — the owner's own add-on
 * child, which `mayQueue` deliberately lets QUEUE a change and which `authorFor` renders as "Crow". So
 * a connected session's forwarded `{kind:"grant"}`, an `agent`, an `unknown`, a malformed marker —
 * even a marker CLAIMING `owner` — would have inherited the owner's own-child meaning: a queued write,
 * authored as "Crow".
 *
 * The rule pinned here is Studio's OTHER_AUTHOR pattern: any forwarded actor kind other than `bot` or
 * `peer` is a NON-owner (`kind: "other"`), so `mayQueue` refuses it and nothing is authored as "Crow".
 * `null` stays reserved for a process with no actor at all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const { resolveActor, mayQueue, authorFor } = await import("../bundles/workspace/server/actor.js");

const withMeta = (m) => ({ _meta: { "crow/actor": m } });

test("MED-1b: a forwarded GRANT is a non-owner: it resolves to an actor, never to null", () => {
  const actor = resolveActor({}, withMeta({ kind: "grant", id: "sg_abcdefghijklmnopqrstuv", projectId: 3, label: "capstone" }));
  assert.notEqual(actor, null, "NOT the owner's own-child null");
  assert.equal(typeof actor, "object");
  assert.notEqual(actor.kind, "owner");
  assert.equal(mayQueue(actor), false, "so it may not queue a change");
  const who = authorFor(actor);
  assert.notEqual(who.author, "Crow", "and it is never authored as Crow");
  assert.equal(who.author, "Unknown caller");
});

test("MED-1b: EVERY other forwarded kind is a non-owner (agent, unknown, a malformed marker, even a claim of owner)", () => {
  for (const m of [
    { kind: "grant", id: "g" },
    { kind: "agent", id: "claude-code" },
    { kind: "unknown" },
    { kind: "contact", id: "c" },
    { kind: "session" },
    { kind: "owner", name: "alex" },
    { kind: "something-new" },
    "not-an-object",
    42,
  ]) {
    const actor = resolveActor({}, withMeta(m));
    assert.notEqual(actor, null, `${JSON.stringify(m)} does not become the owner's own-child null`);
    assert.equal(actor.kind, "other", `${JSON.stringify(m)} is OTHER_ACTOR`);
    assert.equal(mayQueue(actor), false, `${JSON.stringify(m)} may not queue`);
    assert.notEqual(authorFor(actor).author, "Crow", `${JSON.stringify(m)} is never authored as Crow`);
  }
});

test("MED-1b: a forwarded owner ENV is untouched, and bot / peer forwards keep their behaviour", () => {
  // No actor on the request at all: the owner's own child (unchanged — null, queueing allowed).
  assert.equal(resolveActor({}, undefined), null);
  assert.equal(mayQueue(resolveActor({}, undefined)), true);
  assert.equal(authorFor(resolveActor({}, undefined)).author, "Crow");
  // The explicit owner actor (the gateway's Quick edit path) is still the owner.
  const explicit = resolveActor({ CROW_ACTOR_KIND: "owner", CROW_OWNER_NAME: "alex" });
  assert.equal(explicit.kind, "owner");
  assert.equal(mayQueue(explicit), true);
  assert.equal(authorFor(explicit).author, "alex");

  // A forwarded (local) bot keeps its identity; a forwarded peer keeps the peer form.
  const bot = resolveActor({}, withMeta({ kind: "bot", id: "researcher", name: "Researcher" }));
  assert.equal(bot.kind, "bot");
  assert.equal(mayQueue(bot), false);
  assert.equal(authorFor(bot).author, "Researcher (bot)");
  const peer = resolveActor({}, withMeta({ kind: "peer", instance: "peer-1", from: "peer" }));
  assert.equal(peer.kind, "peer");
  assert.equal(mayQueue(peer), false);
});

test("MED-1b: the workspace manifest was bumped for this bundle change (and the registry agrees)", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "bundles", "workspace", "manifest.json"), "utf8"));
  const registry = JSON.parse(readFileSync(join(ROOT, "registry", "add-ons.json"), "utf8"));
  const entry = (registry["add-ons"] || []).find((a) => a.id === "workspace");
  assert.ok(entry, "the registry lists workspace");
  assert.equal(entry.version, manifest.version, "registry and manifest agree (build-registry --check)");
  assert.notEqual(manifest.version, "0.5.0", "the version moved past the one that shipped the old actor rule");
});