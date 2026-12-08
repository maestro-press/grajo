/**
 * #73 part 2 lint: a refusal a model reads should say why and the next step (servers/shared/refusal.js).
 * A `throw new Error(...)` inside an MCP tool handler reaches the model as the tool's text, so a NEW bare
 * throw there fails this test unless its message is built by refusal(), or it is listed with a kind and
 * a reason in tests/fixtures/tool-handler-throws-known.json:
 *   internal  an error propagated from Crow's own code, not a refusal;
 *   upstream  a remote service's failure, reported with its cause;
 *   input     an argument problem whose text already names the fix;
 *   drift     a refusal still to be converted to refusal().
 * An entry that no longer occurs fails too, so a fix removes its entry and the list never goes stale.
 * Scope: throws only. Handlers that RETURN { isError: true } are the larger surface (refusal audit).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolHandlerThrows, siteKey } from "./helpers/tool-handler-throws.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KNOWN = JSON.parse(readFileSync(new URL("./fixtures/tool-handler-throws-known.json", import.meta.url), "utf8")).known;

/** The rule itself, applied to any tree and any known list. */
function check(root, known) {
  const found = toolHandlerThrows(root).filter((x) => !x.helper);
  const listed = new Set(known.map(siteKey));
  const fresh = [...new Set(found.filter((x) => !listed.has(siteKey(x))).map((x) => `${x.file}:${x.line} [${x.tool}] ${x.message}`))];
  const still = new Set(found.map(siteKey));
  const stale = known.filter((k) => !still.has(siteKey(k))).map(siteKey);
  return { fresh, stale };
}

test("every bare throw in a tool handler goes through refusal(), or is listed with a reason", () => {
  const { fresh, stale } = check(ROOT, KNOWN);
  assert.deepEqual(fresh, [], "these tool handlers throw a bare error the model will read. Build the message with " +
    "refusal({ what, why, next, never }) from servers/shared/refusal.js, or list the site in " +
    "tests/fixtures/tool-handler-throws-known.json with its kind and reason");
  assert.deepEqual(stale, [], "these known entries no longer occur: remove them from the fixture");
});

test("each known entry carries a kind and a reason", () => {
  for (const k of KNOWN) {
    assert.ok(["internal", "upstream", "input", "drift"].includes(k.kind), siteKey(k));
    assert.ok(typeof k.reason === "string" && k.reason.trim(), siteKey(k));
  }
});

// ---- the rule on a scratch tree: a new bare throw fails, a fixed one is stale, refusal() passes

const scratch = mkdtempSync(join(tmpdir(), "crow-throw-lint-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const tree = (body) => {
  const dir = join(scratch, String(Math.random()).slice(2));
  mkdirSync(join(dir, "servers", "demo"), { recursive: true });
  writeFileSync(join(dir, "servers", "demo", "server.js"), body);
  return dir;
};

test("the rule: a new bare throw is fresh, a listed one passes, a vanished entry is stale", () => {
  const root = tree(`
    server.tool("demo_get", "d", {}, async ({ id }) => { if (!id) throw new Error("No access."); return {}; });
    server.tool("demo_wrapped", "d", {}, withGate(async () => { throw new TypeError("Nope."); }));
    function helper() { throw new Error("outside any handler"); }
  `);
  const got = check(root, []);
  assert.equal(got.fresh.length, 2, got.fresh.join("\n"));
  assert.match(got.fresh[0], /\[demo_get\] No access\./);
  assert.match(got.fresh[1], /\[demo_wrapped\] Nope\./, "a wrapper call around the handler is still the handler");
  const listed = [
    { file: "servers/demo/server.js", tool: "demo_get", message: "No access." },
    { file: "servers/demo/server.js", tool: "demo_wrapped", message: "Nope." },
    { file: "servers/demo/server.js", tool: "demo_gone", message: "Fixed long ago." },
  ];
  const again = check(root, listed);
  assert.deepEqual(again.fresh, []);
  assert.deepEqual(again.stale, ["servers/demo/server.js | demo_gone | Fixed long ago."]);
});

test("the rule: a throw built by refusal() passes without a listing", () => {
  const root = tree(`
    import { refusal } from "../shared/refusal.js";
    server.registerTool("demo_ok", {}, async () => {
      throw new Error(refusal({ what: "Tool refused", why: "x", next: "y" }));
    });
  `);
  assert.deepEqual(check(root, []), { fresh: [], stale: [] });
});
