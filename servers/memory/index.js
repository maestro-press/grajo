#!/usr/bin/env node

/**
 * Crow Persistent Memory MCP Server — stdio transport
 *
 * Provides searchable, context-aware persistent memory backed by SQLite.
 * For HTTP transport, see servers/gateway/index.js.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMemoryServer } from "./server.js";
import { createDbClient, verifyDb } from "../db.js";
import { generateInstructions } from "../shared/instructions.js";
import { maybeInstallHostOutboxSeal } from "../shared/sync-outbox-seam.js";

// The queue door's writer (F1 §2.3): `emitOrQueue` queues this process's sync changes as SEALED rows,
// so the seal must be installed before any tool can write. `maybeInstallHostOutboxSeal` installs it
// ONLY when `secrets/sync-outbox.key` is really here (a 32-byte 0600 file in this user's 0700
// `secrets/`); with no key — a contained bot's child, whose secrets dir is masked — nothing is
// installed and the queue door writes NOTHING rather than an unsealed row. It never creates a key:
// only the gateway derives one.
try {
  await maybeInstallHostOutboxSeal();
} catch { /* fail closed: an uninstalled seal writes nothing */ }

try {
  await verifyDb(createDbClient());
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const instructions = await generateInstructions({ deviceId: process.env.CROW_DEVICE_ID });
const server = createMemoryServer(undefined, { instructions });
const transport = new StdioServerTransport();
await server.connect(transport);
