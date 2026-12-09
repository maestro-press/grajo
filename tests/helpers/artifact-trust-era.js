// Tests that seed raw (unrecorded) clean artifact_versions / artifacts rows run in a home that
// predates the artifact trust record: the host-side era marker says "pre-era", so the DB columns
// still decide. Tests ABOUT the record (artifact-trust-*.test.js) make their own setup and never use
// this. Same shape as writeBotDefEraState in servers/shared/bot-def-mac.js.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function markPreEra(crowHome) {
  const secrets = join(crowHome, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(secrets, "artifact-trust-era.json"),
    JSON.stringify({ v: 1, state: "pre-era", at: new Date().toISOString() }) + "\n",
    { mode: 0o600 },
  );
}