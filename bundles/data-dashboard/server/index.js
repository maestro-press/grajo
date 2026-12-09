#!/usr/bin/env node

/**
 * Data Dashboard — stdio transport entry point.
 *
 * The app's actor helpers are injected here, from the app root (this bundle runs from its installed
 * copy, where `servers/…` never resolves): the server reads its caller from the process environment
 * with `actorFromEnv` and narrows it per call with `resolveCallActor`. Only the gateway's own spawn
 * marks itself `CROW_ACTOR_KIND=owner`; a bot's spawn carries the bot, and a copy started by hand is
 * unidentified and therefore not the owner.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appImport } from "./app-root.js";
import { createDataDashboardServer } from "./server.js";

const actor = await appImport("servers/research/actor.js");
const server = await createDataDashboardServer(undefined, { actor });
const transport = new StdioServerTransport();
await server.connect(transport);