/**
 * Connect an in-process Workspace MCP server to a fake Nextcloud. Instant clock: sleeps advance a virtual now.
 *
 * The caller is the OWNER by default (`CROW_ACTOR_KIND=owner` + `CROW_OWNER_NAME=Alex`): since the queue stopgap a
 * write that would be queued is refused unless the in-process actor is the owner, and a queued row is sealed with
 * <CROW_HOME>/secrets/workspace-queue.key, which the GATEWAY creates before its queue worker starts (panel/routes.js).
 * This helper does both, so a test's scratch home looks like a running gateway. `actor: null` leaves the actor env
 * alone (a test that pins "no actor"), and every ACTOR_ENV name is cleared first so a stray value from the shell (or
 * an earlier connect) can never decide who a call is.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ACTOR_ENV = ["CROW_ACTOR_KIND", "CROW_ACTOR_BOT_ID", "CROW_ACTOR_BOT_NAME", "CROW_OWNER_NAME"];
const OWNER_ENV = Object.freeze({ CROW_ACTOR_KIND: "owner", CROW_OWNER_NAME: "Alex" });

export async function connectWorkspace(fake, { clock, actor = OWNER_ENV } = {}) {
  const home = mkdtempSync(join(tmpdir(), "ws-tools-"));
  mkdirSync(join(home, "bundles", "workspace"), { recursive: true });
  writeFileSync(join(home, "bundles", "workspace", ".env"),
    "WORKSPACE_BOOTSTRAP_DONE=1\nWORKSPACE_PUBLIC_HOST=crow.test\nWORKSPACE_BOT_APP_PASSWORD=pw-secret-123\nWORKSPACE_ONLYOFFICE_JWT_SECRET=jwt\n", { mode: 0o600 });
  process.env.CROW_HOME = home;
  mkdirSync(join(home, "data"), { recursive: true });
  process.env.CROW_DATA_DIR = join(home, "data");
  process.env.WORKSPACE_NC_INTERNAL_URL = fake.ncUrl;
  process.env.WORKSPACE_OO_INTERNAL_URL = fake.ooUrl;
  for (const k of ACTOR_ENV) delete process.env[k];
  if (actor) Object.assign(process.env, actor);
  // What the gateway does before its queue worker starts: create the queue's seal key once (never overwritten).
  const { ensureQueueKey } = await import("../../bundles/workspace/server/queue/seal.js");
  ensureQueueKey();
  const virtual = clock || (() => { let t = 1_800_000_000_000; return { now: () => t, sleep: async (ms) => { t += ms; fake.advance?.(ms); } }; })();
  const { createWorkspaceServer } = await import("../../bundles/workspace/server/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createWorkspaceServer({ clock: virtual });
  const client = new Client({ name: "ws-test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    return JSON.parse(r.content[0].text);
  };
  return { call, client, clock: virtual, home, close: () => client.close() };
}