// Fixture for tests/suite-tmp-leak.test.js. Named *.test.js so run-suite's
// explicit-file mode accepts it, but it lives in tests/fixtures/ so the full
// suite (which lists tests/*.test.js only) never runs it. It leaks on purpose.
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("leak a scratch dir", () => {
  const leaked = mkdtempSync(join(tmpdir(), "leak-probe-"));
  writeFileSync(join(leaked, "x"), "x");
  writeFileSync(process.env.LEAK_PROBE_OUT, JSON.stringify({ leaked, tmp: tmpdir(), scratch: process.env.CROW_SUITE_SCRATCH }));
});
