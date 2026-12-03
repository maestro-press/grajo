#!/usr/bin/env node

/**
 * Crow Sharing MCP Server — stdio transport
 *
 * Provides P2P sharing, messaging, and collaboration backed by
 * Hyperswarm, Hypercore, and Nostr.
 * For HTTP transport, see servers/gateway/index.js.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createSharingServer } from "./server.js";
import { createDbClient, verifyDb } from "../db.js";
import { generateInstructions } from "../shared/instructions.js";
import { stdioCompanionEnv } from "./instance-sync.js";
import { maybeInstallHostOutboxSeal } from "../shared/sync-outbox-seam.js";

// The queue door's writer (F1 §2.3): this owner-side stdio process queues its sync changes as SEALED
// rows. `maybeInstallHostOutboxSeal` installs the seal only when `secrets/sync-outbox.key` is really
// here (32 bytes, 0600, in this user's 0700 `secrets/`) and never creates one — only the gateway
// derives it. With no key nothing is installed and the queue door writes nothing (never an unsealed
// row); a bot's sandboxed child never gets past the probe.
try {
  await maybeInstallHostOutboxSeal();
} catch { /* fail closed: an uninstalled seal writes nothing */ }

// Companion-process sync gate: this stdio entry must never own the
// instance-sync Hypercore feeds (the primary gateway does). Applied to
// process.env before any manager construction; see stdioCompanionEnv for the
// doctrine and the explicit =0 override.
const gatedEnv = stdioCompanionEnv(process.env);
if (gatedEnv.CROW_DISABLE_INSTANCE_SYNC === undefined) {
  delete process.env.CROW_DISABLE_INSTANCE_SYNC;
} else {
  process.env.CROW_DISABLE_INSTANCE_SYNC = gatedEnv.CROW_DISABLE_INSTANCE_SYNC;
}

try {
  await verifyDb(createDbClient());
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const instructions = await generateInstructions({ deviceId: process.env.CROW_DEVICE_ID });
const server = createSharingServer(undefined, { instructions });
const transport = new StdioServerTransport();
await server.connect(transport);
