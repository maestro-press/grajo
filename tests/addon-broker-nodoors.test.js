/**
 * D3b final review I1: a broker child never gets an add-on door token. The kiosk, studio and browser
 * profiles carry their door set by default; a broker spawn of one of them must mint nothing (one
 * hash per add-on id: a mint would REPLACE the owner's live child's token, and the bot child's exit
 * would clear it), and its env carries no CROW_ADDON_DOOR* name.
 *
 * Pure: `createWallContext` over a scratch layout, the REAL `wrapAddonSpawn` behind the wall's
 * spawn seam with a fake probe/plan (no bwrap, no docker).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWallContext } from "../scripts/addon-sandbox/gateway-wall.mjs";
import { wrapAddonSpawn } from "../scripts/addon-sandbox/spawn.mjs";
import { clearAddonDoorToken, mintAddonDoorToken, validateAddonDoorToken } from "../servers/shared/addon-doors.js";

const T = realpathSync(mkdtempSync(join(tmpdir(), "addon-broker-nodoors-")));
after(() => rmSync(T, { recursive: true, force: true }));

const ID = "kiosk";
const DOOR = ["POST", "/api/kiosk/internal/announce"];

function layout() {
  const home = join(T, "home");
  const crowHome = join(home, ".crow");
  const dataDir = join(crowHome, "data");
  const appRoot = join(T, "app");
  mkdirSync(join(dataDir, ID), { recursive: true, mode: 0o700 });
  mkdirSync(join(appRoot, "registry"), { recursive: true });
  writeFileSync(join(appRoot, "registry", "addon-past-defaults.json"), JSON.stringify({ version: 1, defaults: {} }));
  mkdirSync(join(appRoot, "bundles", ID), { recursive: true });
  writeFileSync(join(appRoot, "bundles", ID, "manifest.json"), JSON.stringify({
    id: ID, name: ID, description: "a fixture add-on", type: "mcp-server", category: "testing", version: "1.0.0",
    server: { command: "node", args: [] },
  }));
  return { home, crowHome, dataDir, appRoot };
}

function contextWith(mints) {
  const { home, crowHome, dataDir, appRoot } = layout();
  const seen = [];
  const ctx = createWallContext({
    crowHome, appRoot, dataDir, home, nodeBin: process.execPath, gatewayPort: 3001, gatewayEnv: {},
    deps: {
      dockerView: () => ({ snapshot: async () => ({ publishes: [], containers: [], subnets: [], addonProjects: new Map() }) }),
      tailscaleStatus: async () => null,
      interfaces: () => ({}),
      wrapAddonSpawn: (o) => {
        seen.push(o);
        return wrapAddonSpawn({
          ...o,
          deps: {
            probe: () => ({ ok: true, pidns: true, bwrap: "/usr/bin/bwrap" }),
            buildPlan: () => ({ args: [], fds: [], env: {}, unsetEnv: [], refused: [] }),
            seccompSupported: () => false,
            mintToken: (id) => { mints.push(id); return mintAddonDoorToken(id); },
          },
        });
      },
    },
  });
  return { ctx, seen };
}

test("control: an owner start of a door add-on mints its door token", async () => {
  const mints = [];
  const { ctx, seen } = contextWith(mints);
  const wall = await ctx.startAddonWall({ id: ID, entry: { command: "node", args: [] }, command: "node", args: [], kind: "addon" });
  try {
    assert.deepEqual(seen[0].profile.doors, [ID], "the fixture profile really carries the door set");
    assert.deepEqual(mints, [ID]);
    assert.equal(wall.env.CROW_ADDON_DOOR_TOKEN_FILE, "/run/crow-addon/door-token");
  } finally { wall.cleanup(); }
});

test("a broker spawn of a door add-on mints nothing, leaves the owner's token valid, and has no CROW_ADDON_DOOR* env", async () => {
  const owner = mintAddonDoorToken(ID);
  try {
    assert.equal(validateAddonDoorToken(owner, ID, ...DOOR), true, "control: the owner's token is live");
    const mints = [];
    const { ctx, seen } = contextWith(mints);
    const wall = await ctx.startAddonWall({
      id: ID, entry: { command: "node", args: [] }, command: "node", args: [], kind: "addon",
      dataSubdir: "bots/0123456789abcdef", noDb: true, noStorage: true, stripActor: true,
      baseEnv: { CROW_ADDON_DOOR_TOKEN_FILE: "/x", CROW_ADDON_DOOR_URL: "http://x" },
    });
    try {
      assert.deepEqual(seen[0].profile.doors, [], "the broker child's profile has no doors");
      assert.deepEqual(mints, [], "nothing minted");
      assert.equal(validateAddonDoorToken(owner, ID, ...DOOR), true, "the owner's token is still the live one");
      assert.deepEqual(Object.keys(wall.env).filter((k) => k.startsWith("CROW_ADDON_DOOR")), []);
    } finally { wall.cleanup(); }
    assert.equal(validateAddonDoorToken(owner, ID, ...DOOR), true, "the broker child's cleanup clears nothing");
  } finally { clearAddonDoorToken(ID, owner); }
});
