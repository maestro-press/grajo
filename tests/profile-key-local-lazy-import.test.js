/**
 * Device-local profile keys: servers/sharing/instance-sync.js (which a bot process
 * loads for its pure helpers) and the stdio outbox door (servers/shared/sync-emit.js)
 * must not STATICALLY reach the keychain, the key box or the profile-key helper. The
 * strip and the restore they use live in the dependency-free
 * servers/shared/profile-key-settings.js.
 *
 * The walk follows static `import … from`, `export … from` and bare `import "x"` of
 * relative specifiers (a dynamic `import()` is deliberately not followed), transitively.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const FORBIDDEN = [
  "servers/gateway/ai/profile-keys.js",
  "servers/gateway/keychain/provider-key-box.js",
  "servers/gateway/keychain/key.js",
  "servers/gateway/keychain/profile-keys-install.js",
];

function staticSpecifiers(src) {
  const out = [];
  const re = /^\s*(?:import|export)\s[^;]*?\sfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;
  for (const m of src.matchAll(re)) out.push(m[1] ?? m[2]);
  return out;
}

function resolveRel(spec, from) {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(from), spec);
  for (const c of [base, `${base}.js`, `${base}.mjs`, join(base, "index.js")]) {
    try { if (statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}

function staticClosure(entry) {
  const seen = new Map([[entry, [relative(ROOT, entry)]]]);
  const queue = [entry];
  while (queue.length) {
    const f = queue.shift();
    for (const spec of staticSpecifiers(readFileSync(f, "utf8"))) {
      const t = resolveRel(spec, f);
      if (!t || seen.has(t)) continue;
      seen.set(t, [...seen.get(f), relative(ROOT, t)]);
      queue.push(t);
    }
  }
  return seen;
}

for (const entry of ["servers/sharing/instance-sync.js", "servers/shared/sync-emit.js"]) {
  test(`${entry} reaches none of the keychain / key box / profile-key helper modules statically`, () => {
    const closure = staticClosure(join(ROOT, entry));
    assert.ok(closure.size > 5, "the walk really followed imports");
    assert.ok(closure.has(join(ROOT, "servers/shared/profile-key-settings.js")), "it does use the pure strip module");
    for (const f of FORBIDDEN) {
      const chain = closure.get(join(ROOT, f));
      assert.equal(chain, undefined, `${f} is statically reachable: ${chain?.join(" -> ")}`);
    }
  });
}

test("the strip/restore module imports only the endpoint normalizer instance-sync already uses", () => {
  const src = readFileSync(join(ROOT, "servers/shared/profile-key-settings.js"), "utf8");
  assert.deepEqual(staticSpecifiers(src), ["./provider-endpoint.js"]);
  assert.match(readFileSync(join(ROOT, "servers/sharing/instance-sync.js"), "utf8"), /from "\.\.\/shared\/provider-endpoint\.js"/);
  assert.equal(/\bimport\s*\(/.test(src), false, "not even a dynamic import");
});

test("control: the walk DOES find the crypto modules from the gateway's keyring install", () => {
  const closure = staticClosure(join(ROOT, "servers/gateway/keychain/profile-keys-install.js"));
  assert.ok(closure.has(join(ROOT, "servers/gateway/ai/profile-keys.js")));
  assert.ok(closure.has(join(ROOT, "servers/gateway/keychain/provider-key-box.js")));
  assert.ok(closure.has(join(ROOT, "servers/gateway/keychain/key.js")));
});

test("the retired transit box is gone and nothing imports it", () => {
  assert.throws(() => statSync(join(ROOT, "servers/gateway/keychain/profile-key-transport.js")));
});
