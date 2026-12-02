/**
 * The add-on model door's LABEL: the owner-approved line a granted add-on shows
 * for the host that is Crow's own model door.
 *
 * A walled add-on the owner granted (`modelOps: { <id>: { embeddings:
 * "<provider>/<model>" } }` in <CROW_HOME>/addon-walls.json) reaches the gateway
 * port as its embeddings host. That host used to read as a plain local service
 * ("reach <label> on this computer"); the owner approved naming the granted
 * model instead:
 *
 *   EN  use Crow's {model} model to index text
 *   ES  usar el modelo {model} de Crow para indexar texto
 *
 * `{model}` is the grant's part after the provider (the whole value when the
 * grant carries no `/`). Without a grant, or for any other host, nothing changes.
 *
 * Scratch dirs throughout: nothing here reads or writes a real ~/.crow.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { deriveProfile, profileFor } from "../scripts/addon-sandbox/profile.mjs";
import { labelPhrase, sandboxLine } from "../scripts/addon-sandbox/words.mjs";
import { createWallContext } from "../scripts/addon-sandbox/gateway-wall.mjs";
import { addonWallsPath } from "../servers/shared/addon-walls-file.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const T = realpathSync(mkdtempSync(join(tmpdir(), "crow-addon-model-door-label-")));
after(() => rmSync(T, { recursive: true, force: true }));
let seq = 0;
const freshDir = (name) => { const d = join(T, `${name}-${++seq}`); mkdirSync(d, { recursive: true }); return d; };

const MODEL = "qwen3-embedding";
const GRANT = `crow-embed/${MODEL}`;
const EN = `use Crow's ${MODEL} model to index text`;
const ES = `usar el modelo ${MODEL} de Crow para indexar texto`;
const GATEWAY_PORT = 3001;
const EMBED_HOST = `http://127.0.0.1:${GATEWAY_PORT}`;

/** A checkout shape `profileFor` can read: the past-defaults table, and one bundle. */
function appRootWith(id) {
  const root = freshDir("app");
  mkdirSync(join(root, "registry"), { recursive: true });
  writeFileSync(join(root, "registry", "addon-past-defaults.json"), JSON.stringify({ version: 1, defaults: {} }));
  mkdirSync(join(root, "bundles", id), { recursive: true });
  writeFileSync(join(root, "bundles", id, "manifest.json"), JSON.stringify({
    id,
    name: id,
    description: "a fixture add-on",
    type: "mcp-server",
    category: "testing",
    version: "1.0.0",
    server: { command: "node", args: [] },
    // The owner's embeddings address: the one field the profile reads as a host.
    env_vars: [{ name: "EMBED_HOST", label: "Embeddings address" }],
  }));
  return root;
}

/** The bundles folder `profileFor` reads the policy from (the repo-copy shape). */
function bundlesDirFor(id) {
  return join(appRootWith(id), "bundles");
}

/** The entry mcp-addons.json holds after the owner typed the gateway door in. */
const entryWith = (host) => ({ command: "node", env: { EMBED_HOST: host }, ownerSet: ["EMBED_HOST"] });

/** A quiet `deps`: no docker, no tailscale, no interfaces, and a recording spawn wrapper. */
function wallContextWith({ id, crowHome, appRoot, dataDir, calls }) {
  const EMPTY_VIEW = { snapshot: async () => ({ publishes: [], containers: [], subnets: [], addonProjects: new Map() }) };
  return createWallContext({
    crowHome,
    appRoot,
    dataDir,
    home: freshDir("home"),
    nodeBin: process.execPath,
    gatewayPort: GATEWAY_PORT,
    gatewayEnv: {},
    deps: {
      dockerView: () => EMPTY_VIEW,
      tailscaleStatus: async () => null,
      interfaces: () => ({}),
      wrapAddonSpawn: async (o) => {
        calls.push(o);
        return { walled: true, tier: "walled", cmd: "/usr/bin/bwrap", args: [], env: {}, stdioExtra: [], cleanup: () => {} };
      },
    },
  });
}

/** A crow home whose addon-walls.json grants `id` the embeddings op (or holds nothing). */
function crowHomeWith(id, grant) {
  const home = freshDir("crow-home");
  writeFileSync(addonWallsPath(home), JSON.stringify(grant ? { modelOps: { [id]: { embeddings: grant } } } : {}));
  return home;
}

// ---- the words -------------------------------------------------------------

test("the model-door part is exactly the two approved strings", () => {
  assert.deepEqual(labelPhrase({ kind: "model-door", model: MODEL }), [EN, ES]);
  assert.equal(labelPhrase({ kind: "model-door", model: MODEL })[0], "use Crow's qwen3-embedding model to index text");
  assert.equal(labelPhrase({ kind: "model-door", model: MODEL })[1], "usar el modelo qwen3-embedding de Crow para indexar texto");
  // The part names a model, and only a model: no host, no port, no address words.
  for (const phrase of labelPhrase({ kind: "model-door", model: MODEL })) {
    assert.doesNotMatch(phrase, /on this computer|en este equipo/);
    assert.doesNotMatch(phrase, /:\d+/);
  }
});

// ---- the profile -----------------------------------------------------------

test("a grant whose EMBED_HOST is the gateway port: the label names the model, not a local host", () => {
  const id = "kb-granted";
  const appBundlesDir = bundlesDirFor(id);
  const profile = profileFor({
    id,
    entry: entryWith(EMBED_HOST),
    appBundlesDir,
    installedBundlesDir: join(T, "no-installed-bundles"),
    gatewayPort: GATEWAY_PORT,
    modelOps: { embeddings: GRANT },
  });

  assert.deepEqual(profile.labelParts.map((p) => p.kind), ["internet", "model-door", "own-folder"]);
  assert.deepEqual(profile.labelParts[1], { kind: "model-door", model: MODEL });
  assert.equal(profile.network.hosts.length, 1, "the wall itself is unchanged: the host is still listed");
  assert.equal(profile.network.hosts[0].port, GATEWAY_PORT);

  assert.ok(profile.label.en.includes(EN), profile.label.en.join(" | "));
  assert.ok(profile.label.es.includes(ES), profile.label.es.join(" | "));

  const line = sandboxLine(profile, "en");
  assert.ok(line.includes(EN), line);
  assert.equal(line.includes("on this computer"), false, "no local-host phrase for that host");
});

test("no grant: the line is the old local-host one, unchanged", () => {
  const id = "kb-plain";
  const appBundlesDir = bundlesDirFor(id);
  for (const modelOps of [null, {}, { embeddings: "" }, { embeddings: 42 }, { other: GRANT }]) {
    const profile = profileFor({
      id,
      entry: entryWith(EMBED_HOST),
      appBundlesDir,
      installedBundlesDir: join(T, "no-installed-bundles"),
      gatewayPort: GATEWAY_PORT,
      modelOps,
    });
    assert.deepEqual(profile.labelParts.map((p) => p.kind), ["internet", "local-host", "own-folder"], JSON.stringify(modelOps));
    assert.deepEqual(profile.labelParts[1], { kind: "local-host", label: `127.0.0.1:${GATEWAY_PORT}`, host: "127.0.0.1", port: GATEWAY_PORT });
    assert.ok(sandboxLine(profile, "en").includes(`reach 127.0.0.1:${GATEWAY_PORT} on this computer`));
    assert.equal(sandboxLine(profile, "en").includes("model to index text"), false);
  }
});

test("a grant for a host that is NOT this gateway's door keeps the local-host line", () => {
  const id = "kb-other-port";
  const appBundlesDir = bundlesDirFor(id);
  const profile = profileFor({
    id,
    entry: entryWith("http://127.0.0.1:8899"),
    appBundlesDir,
    installedBundlesDir: join(T, "no-installed-bundles"),
    gatewayPort: GATEWAY_PORT,
    modelOps: { embeddings: GRANT },
  });
  assert.deepEqual(profile.labelParts.map((p) => p.kind), ["internet", "local-host", "own-folder"]);
  assert.ok(sandboxLine(profile, "en").includes("reach 127.0.0.1:8899 on this computer"));
  assert.equal(sandboxLine(profile, "en").includes("model to index text"), false);

  // And a grant with no gateway port to compare against (no wall: the install modal's
  // manifest-only profile) never invents a model-door part either.
  const noPort = profileFor({
    id,
    entry: entryWith(EMBED_HOST),
    appBundlesDir,
    installedBundlesDir: join(T, "no-installed-bundles"),
    modelOps: { embeddings: GRANT },
  });
  assert.deepEqual(noPort.labelParts.map((p) => p.kind), ["internet", "local-host", "own-folder"]);
});

test("a grant with no `/` uses the whole value as {model}", () => {
  const id = "kb-whole";
  const appBundlesDir = bundlesDirFor(id);
  const profile = deriveProfile(
    JSON.parse(JSON.stringify({ id, server: { command: "node", args: [] }, env_vars: [{ name: "EMBED_HOST" }] })),
    entryWith(EMBED_HOST),
    { source: "repo", gatewayPort: GATEWAY_PORT, modelOps: { embeddings: "embed-mini" } },
  );
  assert.deepEqual(profile.labelParts.find((p) => p.kind === "model-door"), { kind: "model-door", model: "embed-mini" });
  assert.ok(sandboxLine(profile, "en").includes("use Crow's embed-mini model to index text"));

  // The provider part is never shown: `<provider>/<model>` labels the model only.
  const provider = profileFor({
    id, entry: entryWith(EMBED_HOST), appBundlesDir, installedBundlesDir: join(T, "no-installed-bundles"),
    gatewayPort: GATEWAY_PORT, modelOps: { embeddings: GRANT },
  });
  assert.equal(sandboxLine(provider, "en").includes("crow-embed"), false);
});

test("the Spanish line carries the approved Spanish phrase", () => {
  const id = "kb-es";
  const appBundlesDir = bundlesDirFor(id);
  const profile = profileFor({
    id, entry: entryWith(EMBED_HOST), appBundlesDir, installedBundlesDir: join(T, "no-installed-bundles"),
    gatewayPort: GATEWAY_PORT, modelOps: { embeddings: GRANT },
  });
  const es = sandboxLine(profile, "es");
  assert.ok(es.includes(ES), es);
  assert.ok(es.startsWith("Este complemento puede: "), es);
  assert.equal(es.includes("en este equipo"), false);
  assert.equal(es.includes("model to index text"), false);
});

// ---- the live grant reaches the wall, from addon-walls.json -----------------

test("startAddonWall reads the grant from addon-walls.json and the wall's own profile carries the model-door label", async () => {
  const id = "kb-live";
  const appRoot = appRootWith(id);
  const calls = [];
  const ctx = wallContextWith({ id, crowHome: crowHomeWith(id, GRANT), appRoot, dataDir: freshDir("data"), calls });

  await ctx.startAddonWall({ id, entry: entryWith(EMBED_HOST), command: "node", args: [], kind: "addon" });
  assert.equal(calls.length, 1);
  const wallProfile = calls[0].profile;
  assert.deepEqual(wallProfile.labelParts.find((p) => p.kind === "model-door"), { kind: "model-door", model: MODEL });
  assert.ok(wallProfile.label.en.includes(EN), wallProfile.label.en.join(" | "));
  assert.equal(sandboxLine(wallProfile, "en").includes("on this computer"), false);
});

test("startAddonWall without a grant, and a prepare run, keep the old local-host label", async () => {
  const id = "kb-live-plain";
  const appRoot = appRootWith(id);

  const ungranted = [];
  const plain = wallContextWith({ id, crowHome: crowHomeWith(id, null), appRoot, dataDir: freshDir("data"), calls: ungranted });
  await plain.startAddonWall({ id, entry: entryWith(EMBED_HOST), command: "node", args: [], kind: "addon" });
  assert.deepEqual(ungranted[0].profile.labelParts.map((p) => p.kind), ["internet", "local-host", "own-folder"]);
  assert.ok(sandboxLine(ungranted[0].profile, "en").includes(`reach 127.0.0.1:${GATEWAY_PORT} on this computer`));

  // A prepare (warmup) run never opens the model door, so its label says nothing about it.
  const warm = [];
  const preparing = wallContextWith({ id, crowHome: crowHomeWith(id, GRANT), appRoot, dataDir: freshDir("data"), calls: warm });
  await preparing.startAddonWall({ id, entry: entryWith(EMBED_HOST), command: "node", args: [], kind: "addon", purpose: "warmup", warmupHosts: [] });
  assert.equal(warm.length, 1);
  assert.deepEqual(warm[0].profile.labelParts.map((p) => p.kind), ["internet", "local-host", "own-folder"]);
});

test("the generated registry profiles never carry a model-door part (a grant is per instance)", () => {
  // The registry build passes no modelOps and no gateway port, so every committed
  // profile is manifest-only: no grant can reach it.
  const { profiles } = JSON.parse(readFileSync(join(REPO, "registry", "addon-profiles.json"), "utf8"));
  assert.ok(Object.keys(profiles).length > 0);
  for (const [id, profile] of Object.entries(profiles)) {
    assert.equal(profile.labelParts.some((p) => p.kind === "model-door"), false, `${id}: a generated profile holds no grant`);
  }
});

// ---- the second surface: the install modal's own line ----------------------
//
// `addonWallConsentFields` (`servers/gateway/routes/bundles.js`) derives the same
// profile the detail modal does, and now passes the same two values: this
// gateway's own port and the owner's model-op grant, read through the ONE shared
// helper (`modelOpsFor`, `dashboard/shared/addon-wall-details.js`).
//
// Its profile is MANIFEST-ONLY (`entry: {}`), so the one host it can ever name is
// a manifest DEFAULT — and `deriveProfile` refuses a default that names Crow's
// own gateway port. That refusal is the observable effect of passing the port,
// and it is pinned below. A grant on its own changes nothing on this surface: a
// manifest-only profile has no owner-set host for it to relabel, so the model
// phrase cannot appear here (asserted, rather than assumed).

const CONSENT_GRANTED = "kb-consent-granted";
const CONSENT_PLAIN = "kb-consent-plain";
const CONSENT_DOOR = "kb-consent-door";
const WALLED_ENV = Object.freeze({ CROW_ADDON_WALLS_DEFAULT: "walled" });
const SANDBOXED = Object.freeze({ ok: true, pidns: true, bwrap: "/usr/bin/bwrap", setpriv: null, reason: null, pidReason: null });

/** One fixture add-on: a manifest DEFAULT host, published by its own compose file. */
function writeConsentBundle(bundlesDir, id, defaultHost, port) {
  const dir = join(bundlesDir, id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: id,
    description: "a fixture add-on",
    type: "mcp-server",
    category: "testing",
    version: "1.0.0",
    server: { command: "node", args: [] },
    // The one field the profile reads as a host. A DEFAULT, never an owner value.
    env_vars: [{ name: "EMBED_HOST", label: "Embeddings address", default: defaultHost }],
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "docker-compose.yml"),
    `services:\n  app:\n    image: example/app\n    ports:\n      - "127.0.0.1:${port}:${port}"\n`);
  return manifest;
}

// The consent path resolves CROW_HOME once, at import: this scratch home (which
// grants ONE add-on the embeddings op) is set before the router is loaded.
const CONSENT_HOME = crowHomeWith(CONSENT_GRANTED, GRANT);
const PREV_CROW_HOME = process.env.CROW_HOME;
const PREV_PORT = process.env.PORT;
process.env.CROW_HOME = CONSENT_HOME;
const B = await import("../servers/gateway/routes/bundles.js");
const { addonWallConsentFields } = B;
const { modelOpsFor } = await import("../servers/gateway/dashboard/shared/addon-wall-details.js");
const { gatewayListenPort } = await import("../servers/gateway/listen-port.js");

const GW_PORT = gatewayListenPort();
// A port that is never this gateway's, so a grant has a neighbour to not apply to.
const OTHER_PORT = GW_PORT === 8899 ? 8897 : 8899;
const CONSENT_BUNDLES = join(freshDir("consent-app"), "bundles");
const CONSENT_MANIFESTS = {
  [CONSENT_GRANTED]: writeConsentBundle(CONSENT_BUNDLES, CONSENT_GRANTED, `http://127.0.0.1:${OTHER_PORT}`, OTHER_PORT),
  [CONSENT_PLAIN]: writeConsentBundle(CONSENT_BUNDLES, CONSENT_PLAIN, `http://127.0.0.1:${OTHER_PORT}`, OTHER_PORT),
  [CONSENT_DOOR]: writeConsentBundle(CONSENT_BUNDLES, CONSENT_DOOR, `http://127.0.0.1:${GW_PORT}`, GW_PORT),
};
B._setAppBundlesForTest(CONSENT_BUNDLES);

after(() => {
  B._setAppBundlesForTest(null);
  if (PREV_CROW_HOME === undefined) delete process.env.CROW_HOME; else process.env.CROW_HOME = PREV_CROW_HOME;
  if (PREV_PORT === undefined) delete process.env.PORT; else process.env.PORT = PREV_PORT;
});

/** The install modal's line for one fixture add-on (walls on here, so it opens "This add-on can:"). */
const consentLine = (id) => addonWallConsentFields(id, CONSENT_MANIFESTS[id], WALLED_ENV, { probe: SANDBOXED }).sandbox_line;

/** Write one Crow home's addon-walls.json verbatim (a broken file is a case under test). */
function homeWithRawWalls(body) {
  const home = freshDir("consent-walls-home");
  if (body !== null) writeFileSync(addonWallsPath(home), body);
  return home;
}

test("the one grant reader both surfaces use (modelOpsFor) reads addon-walls.json and fails closed", () => {
  const granted = homeWithRawWalls(JSON.stringify({ modelOps: { [CONSENT_GRANTED]: { embeddings: GRANT } } }));
  assert.deepEqual(modelOpsFor(granted, CONSENT_GRANTED), { embeddings: GRANT });
  // The value `profileFor` labels from: nothing else in the grant table leaks in.
  assert.deepEqual(Object.keys(modelOpsFor(granted, CONSENT_GRANTED)), ["embeddings"]);

  // A grant for a DIFFERENT add-on id is no grant for this one.
  assert.equal(modelOpsFor(granted, "kb-someone-else"), null);
  // No file at all.
  assert.equal(modelOpsFor(homeWithRawWalls(null), CONSENT_GRANTED), null);
  // A file that exists but does not parse (fail closed, never a guess).
  assert.equal(modelOpsFor(homeWithRawWalls("{ not json"), CONSENT_GRANTED), null);
  // An op table of the wrong shape, and a key that is not an op this door has.
  const odd = homeWithRawWalls(JSON.stringify({ modelOps: { [CONSENT_GRANTED]: { embeddings: 42 }, other: { translate: GRANT } } }));
  assert.equal(modelOpsFor(odd, CONSENT_GRANTED), null);
  assert.equal(modelOpsFor(odd, "other"), null);
});

test("addonWallConsentFields: a grant for THIS add-on leaves the manifest-only line alone", () => {
  // The home grants CONSENT_GRANTED (CONSENT_HOME above) and this bundle's manifest
  // default names a port that is not Crow's door: the old local-host line stays.
  const line = consentLine(CONSENT_GRANTED);
  assert.ok(line.en.startsWith("This add-on can: "), line.en);
  assert.ok(line.en.includes(`reach 127.0.0.1:${OTHER_PORT} on this computer`), line.en);
  assert.equal(line.en.includes("model to index text"), false, line.en);
  assert.ok(line.es.includes(`acceder a 127.0.0.1:${OTHER_PORT} en este equipo`), line.es);
});

test("addonWallConsentFields: a grant for a DIFFERENT add-on id is the same old line", () => {
  // Same home (it grants CONSENT_GRANTED only); this bundle is not the one granted.
  const other = consentLine(CONSENT_PLAIN);
  assert.ok(other.en.includes(`reach 127.0.0.1:${OTHER_PORT} on this computer`), other.en);
  assert.equal(other.en.includes("model to index text"), false, other.en);
});

test("addonWallConsentFields: an unparseable addon-walls.json is the old line, never a grant", () => {
  const path = addonWallsPath(CONSENT_HOME);
  const good = readFileSync(path, "utf8");
  assert.ok(good.includes(GRANT), "the fixture home really does hold a grant first");
  try {
    writeFileSync(path, "{ this file does not parse");
    const line = consentLine(CONSENT_GRANTED);
    assert.ok(line.en.includes(`reach 127.0.0.1:${OTHER_PORT} on this computer`), line.en);
    assert.equal(line.en.includes("model to index text"), false, line.en);
  } finally {
    writeFileSync(path, good);
  }
});

test("addonWallConsentFields: the line sees this gateway's own port, as the detail modal does", () => {
  const manifest = CONSENT_MANIFESTS[CONSENT_DOOR];

  // The manifest default names Crow's own door (this gateway's port, published by the
  // fixture's compose): the profile refuses it, so the line never claims a plain
  // local service on the gateway port.
  const atDoor = addonWallConsentFields(CONSENT_DOOR, manifest, WALLED_ENV, { probe: SANDBOXED }).sandbox_line;
  assert.equal(atDoor.en.includes(`127.0.0.1:${GW_PORT}`), false, atDoor.en);
  assert.ok(atDoor.en.includes("reach the address you enter below"), atDoor.en);

  // The same default, with the gateway on another port: it is not Crow's door, so the
  // old local-host line is back, port and all.
  const port = process.env.PORT;
  process.env.PORT = String(GW_PORT + 1);
  try {
    assert.notEqual(gatewayListenPort(), GW_PORT);
    const away = addonWallConsentFields(CONSENT_DOOR, manifest, WALLED_ENV, { probe: SANDBOXED }).sandbox_line;
    assert.ok(away.en.includes(`reach 127.0.0.1:${GW_PORT} on this computer`), away.en);
  } finally {
    if (port === undefined) delete process.env.PORT; else process.env.PORT = port;
  }
});