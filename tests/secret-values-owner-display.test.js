/**
 * The DISPLAY mask has OWNERS (servers/shared/secret-values.js).
 *
 * The display set is per process and never written to disk, so the one thing it must survive is
 * this process RE-PRIMING it: every secret submit and every services save re-collects the
 * keychain-derived values and calls `primeSecretValues`, which replaces that keychain set in full.
 * A value a component recorded for its own owner (Box's rotating pair, the Box client secret) must
 * come through that untouched — otherwise the owner's Box tokens stop being masked the moment they
 * save any secret anywhere.
 *
 * `replace` belongs to the same owner: a rotation lets go of the values IT recorded, never of
 * another owner's (the Box pair must not drop the keychain's values, or the reverse).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "crow-secret-display-owner-"));
after(() => rmScratch(root));
/** A scratch Crow home: getSecretValues reads (and may create) its secrets dir, never the real one. */
const env = { CROW_HOME: join(root, "home") };

const SV = await import("../servers/shared/secret-values.js");

const BOX_ACCESS = "box-access-token-0001";
const BOX_REFRESH = "box-refresh-token-0001";
const KEYCHAIN = "keychain-fake-value-0001";

test("a display value survives a later keychain prime, which replaces the keychain set in full", () => {
  SV.recordDisplaySecretValues([BOX_ACCESS, BOX_REFRESH], { owner: "box-files" });
  assert.ok(SV.getSecretValues({ env }).includes(BOX_ACCESS), "the recorded value is masked at once");

  // A secret submit / services save re-primes this process from the collected keychain set.
  SV.primeSecretValues([KEYCHAIN], [KEYCHAIN]);
  const values = SV.getSecretValues({ env });
  assert.ok(values.includes(BOX_ACCESS), "the Box access token is still masked after a re-prime");
  assert.ok(values.includes(BOX_REFRESH), "and the Box refresh token");
  assert.ok(values.includes(KEYCHAIN), "and the newly primed keychain value is masked too");
});

test("replace drops only the owner's own values, never another owner's", () => {
  const A = "box-files-rotation";
  const B = "another-owner";
  const A_OLD = "owner-a-value-old-01";
  const A_NEW = "owner-a-value-new-02";
  const B_ONE = "owner-b-value-one-03";

  SV.recordDisplaySecretValues([A_OLD], { owner: A });
  SV.recordDisplaySecretValues([B_ONE], { owner: B });
  let values = SV.getSecretValues({ env });
  assert.ok(values.includes(A_OLD) && values.includes(B_ONE), "both owners are masked");

  // A rotates: it lets go of its own retired value and, defensively, names B's value too.
  SV.recordDisplaySecretValues([A_NEW], { owner: A, replace: [A_OLD, B_ONE] });
  values = SV.getSecretValues({ env });
  assert.ok(!values.includes(A_OLD), "the owner's own retired value is dropped");
  assert.ok(values.includes(A_NEW), "the value that replaced it is held");
  assert.ok(values.includes(B_ONE), "another owner's value is never dropped by a replace");

  // The same again, with nothing new: only what A itself holds may go.
  SV.recordDisplaySecretValues([], { owner: A, replace: [B_ONE] });
  values = SV.getSecretValues({ env });
  assert.ok(values.includes(B_ONE), "B's value is still masked");
  assert.ok(values.includes(A_NEW), "and a value A did not name in replace stays");

  // B rotating lets go of its own value, and nothing of A's.
  SV.recordDisplaySecretValues([], { owner: B, replace: [B_ONE] });
  values = SV.getSecretValues({ env });
  assert.ok(!values.includes(B_ONE), "B's own retired value is dropped");
  assert.ok(values.includes(A_NEW), "A's value is untouched");
});