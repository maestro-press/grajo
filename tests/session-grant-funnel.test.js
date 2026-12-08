/**
 * #95 PR 1 — `/session/*` is NEVER a public (Funnel) surface (design §9.5).
 *
 * Two layers, both asserted here against the REAL middleware and the REAL allowlist:
 *   1. `PUBLIC_FUNNEL_PREFIXES` has no `/session` entry by any spelling, so the global
 *      `rejectFunneledMiddleware` answers 403 to a Funnel-marked request before anything else runs —
 *      including with `CROW_DASHBOARD_PUBLIC=true`, which opens the dashboard, not this.
 *   2. The agent-chain middleware itself refuses a Funnel-marked request (belt and braces), so a
 *      future mount cannot open the path by accident.
 *
 * A live gateway's own stack is covered by `tests/auth-network.test.js`, which is run with this PR.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";

const { rejectFunneledMiddleware, PUBLIC_FUNNEL_PREFIXES, isFunnelPublicPath, effectiveFunnelPrefixes } =
  await import("../servers/gateway/funnel.js");
const { sessionGrantAuthMiddleware } = await import("../servers/gateway/session-grant-auth.js");

const SESSION_PATHS = [
  "/session",
  "/session/memory/mcp",
  "/session/projects/mcp",
  "/session/board/mcp",
  "/session/artifacts/mcp",
  "/session/router/mcp",
  "/session/memory/sse",
  "/session/memory/messages",
  "/session/memory/mcp/",
];

/** The real Funnel middleware in front of the real admission chain, on a throwaway port. */
async function startServer() {
  const app = express();
  app.use(express.json());
  app.use(rejectFunneledMiddleware());
  app.use(sessionGrantAuthMiddleware({ createDb: () => null }));
  app.all(/^\/session(\/|$)/, (_req, res) => res.status(200).json({ reached: true }));
  const server = createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

test("funnel: no /session path is in the public allowlist, by any spelling", () => {
  for (const path of SESSION_PATHS) {
    assert.equal(isFunnelPublicPath(path), false, `${path} is not public`);
    assert.ok(!PUBLIC_FUNNEL_PREFIXES.some((p) => path.startsWith(p)), `${path} matches no public prefix`);
    assert.ok(!effectiveFunnelPrefixes().some((p) => path === p || path.startsWith(p)), `${path} is not in the effective list`);
  }
  assert.ok(!PUBLIC_FUNNEL_PREFIXES.some((p) => "/session".startsWith(p)), "/session itself is not public");
});

test("funnel: rejectFunneledMiddleware refuses /session/* with the Funnel header, before the admission chain", async () => {
  const server = await startServer();
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of SESSION_PATHS) {
      const funneled = await fetch(base + path, { headers: { "Tailscale-Funnel-Request": "?1" } });
      assert.equal(funneled.status, 403, `${path} is refused over Funnel`);
      // Without the header the request reaches the admission chain, which refuses it (no grant
      // presented) with its own fixed body — never a 403 from the Funnel layer.
      const plain = await fetch(base + path);
      assert.equal(plain.status, 401, `${path} reaches the admission chain without the header`);
      assert.deepEqual(await plain.json(), { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });
    }
  } finally {
    server.close();
  }
});

test("funnel: CROW_DASHBOARD_PUBLIC does not expose /session/* — the admission chain still refuses", async () => {
  // `CROW_DASHBOARD_PUBLIC=true` is the operator's one switch that moves the Funnel middleware out of
  // the way for the whole gateway. The grant surface does not depend on that layer: a Funnel request
  // is never a DIRECT loopback socket, so the admission chain answers its own 401 whatever the switch
  // says. This pins that second layer.
  const before = process.env.CROW_DASHBOARD_PUBLIC;
  process.env.CROW_DASHBOARD_PUBLIC = "true";
  const server = await startServer();
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of ["/session/memory/mcp", "/session/router/mcp"]) {
      const funneled = await fetch(base + path, { headers: { "Tailscale-Funnel-Request": "?1" } });
      assert.equal(funneled.status, 401, `${path} is still refused when the dashboard is public`);
      assert.deepEqual(await funneled.json(), { jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });
    }
  } finally {
    server.close();
    if (before === undefined) delete process.env.CROW_DASHBOARD_PUBLIC;
    else process.env.CROW_DASHBOARD_PUBLIC = before;
  }
});