import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRambleServer } from "./server.js";
import { initRambleTables } from "./init-tables.js";
import { createDbClient } from "./db.js";
import { appImport } from "./app-root.js";

const db = createDbClient();
await initRambleTables(db);

// The queue door's writer (F1 §2.3): Ramble's stdio server has no live sync manager, so its writes
// are queued for the gateway's drain — as SEALED rows. The seal lives in the core app
// (`appImport`, the same seam this bundle already uses to reach servers/shared/sync-emit.js) and
// installs ONLY when `secrets/sync-outbox.key` is really here (32 bytes, 0600, in this user's 0700
// `secrets/`); it never creates one — only the gateway derives it. With no key nothing is installed
// and the queue door writes nothing, rather than an unsealed row.
//
// Never fatal: a Ramble that cannot seal must still serve its boards and lookups.
try {
  const { maybeInstallHostOutboxSeal } = await appImport("servers/shared/sync-outbox-seam.js");
  await maybeInstallHostOutboxSeal();
} catch (err) {
  console.warn(`[ramble] sync outbox seal unavailable (${err?.message ?? err}); queued sync changes stay local`);
}

const server = createRambleServer(db, { instructions: "Ramble: proximity marks + caws." });
await server.connect(new StdioServerTransport());
