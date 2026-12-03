// Tests that seed raw (unsealed) bot_jobs rows in their OWN home run it as one that predates job
// sealing (S26): the host-side era record says "pre-era" (same shape as writeBotJobEraState in
// servers/shared/bot-job-seal.js). Sealed rows are still checked in full. Tests ABOUT job sealing
// (bot-job-*.test.js) make their own era setup and never use this.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function markBotJobPreEra(crowHome) {
  const secrets = join(crowHome, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(secrets, "bot-job-era.json"),
    JSON.stringify({ v: 1, state: "pre-era", at: new Date().toISOString() }) + "\n",
    { mode: 0o600 },
  );
  // Raw bot-cron schedule rows too (S26 round 5): such a test predates schedule sealing as well.
  // bot-schedule-seal.test.js removes this file again for its own era setup.
  markBotSchedulePreEra(crowHome);
}

/** A home whose raw bot-cron schedule rows predate schedule sealing (S26 round 5). */
export function markBotSchedulePreEra(crowHome) {
  const secrets = join(crowHome, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(secrets, "bot-schedule-era.json"),
    JSON.stringify({ v: 1, state: "pre-era", at: new Date().toISOString() }) + "\n",
    { mode: 0o600 },
  );
}
