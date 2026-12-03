/**
 * TEST-ONLY sealed outbox writer (F1 §2.3/§2.4).
 *
 * Since T4 the queue path (`emitOrQueue`) never INSERTs a `sync_outbox` row of its own: it asks the
 * host-only seal (`servers/shared/sync-outbox-seal.js`, reached through the import-free seam
 * `servers/shared/sync-outbox-seam.js`) to seal one under `K_sync`, with its lifecycle in the host
 * ledger under `secrets/`. A process without the derived key therefore queues NOTHING, which is the
 * right answer for a contained bot and the wrong answer for a test that wants to observe a queued row.
 *
 * So a test installs a REAL seal over a REAL scratch Crow home: `secrets/` (0700, this user's) with a
 * 32-byte `sync-outbox.key` (0600), exactly the shape the gateway's boot writes. Nothing here mints a
 * master key or reaches `~/.crow` — the home is a fresh temp dir, and `CROW_HOME` is pointed at it for
 * the duration (the seal resolves `secrets/` from the env at call time, like every other per-instance
 * file).
 *
 * `highWater` seeds the ledger's `hw.<table>` marks. A host writer for one of the five integer-id
 * tables takes its id from `allocateId`, which refuses while a table's mark is unset (the boot
 * converter seeds it on a real box), so a test that writes memories/research_notes must seed them.
 *
 * Usage:
 *   const sealed = await installSealedOutbox({ label: "my-test", highWater: { memories: 1000 } });
 *   test.after(() => sealed.cleanup());
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  SYNC_ID_ABSOLUTE_MAX, SYNC_ID_RANGE_STEP, SYNC_ID_TABLES,
  clearSyncOutboxSeal, maybeInstallHostOutboxSeal, setOutboxHighWaterSealed,
} from "../../servers/shared/sync-outbox-seam.js";

/** `secrets/` at 0700 and a 32-byte `sync-outbox.key` at 0600 under `home`. Returns the key path. */
export function writeSealedOutboxKey(home, key = randomBytes(32)) {
  const secrets = join(home, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  chmodSync(secrets, 0o700);
  const keyPath = join(secrets, "sync-outbox.key");
  writeFileSync(keyPath, Buffer.from(key), { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  return keyPath;
}

/** Run `fn` with CROW_HOME pointed at `home` (restored afterwards). */
async function withHome(home, fn) {
  const prev = process.env.CROW_HOME;
  process.env.CROW_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = prev;
  }
}

/**
 * The default high-water marks: every one of the five integer-id tables seeded at the top of its
 * legal range, so ANY id `[1, 2^40]` is in range.
 *
 * A real box seeds each mark at `min(MAX(id), 2^40)` (the boot converter), which a fixture cannot
 * know. Fixtures are not where the rule is tested — `tests/sync-outbox-id-range.test.js` seeds
 * exactly the marks it needs — so the default is "the ledger has been seeded, and nothing is
 * blocked", the state a live box is in.
 */
export function defaultHighWater() {
  const wide = SYNC_ID_ABSOLUTE_MAX - SYNC_ID_RANGE_STEP;
  return Object.fromEntries(SYNC_ID_TABLES.map((table) => [table, wide]));
}

/**
 * Mark the era `converted` (the boot converter's own last step), so a fixture's drain is allowed to
 * judge rows. Written directly: the era record is one small JSON file in the 0700 secrets dir, and a
 * fixture must not need the host seal module to write it.
 */
export function writeConvertedEra(home) {
  const path = join(home, "secrets", "sync-outbox-era.json");
  writeFileSync(path, JSON.stringify({ v: 1, state: "converted", at: new Date().toISOString() }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * Seed the ledger's high-water marks for `home` (creating the ledger file if it is the first write —
 * allowed while the era record is absent, which is every test home).
 *
 * @param {string} home
 * @param {Record<string, number>} highWater e.g. `{ memories: 1000, research_notes: 40 }`
 * @returns {Promise<Record<string, number>>} the effective marks
 */
export async function seedHighWaterMarks(home, highWater = {}) {
  if (!highWater || Object.keys(highWater).length === 0) return {};
  return withHome(home, () => {
    const out = {};
    for (const [table, value] of Object.entries(highWater)) out[table] = setOutboxHighWaterSealed(table, value);
    return out;
  });
}

/**
 * Create a sealed Crow home WITHOUT installing the seal in this process — for a CHILD process (a
 * stdio entry that installs its own seal from this home) or a target home poked by a CLI.
 *
 * @param {string} home absolute path
 * @param {{highWater?: Record<string, number>, ensureSeal?: boolean, seedDefaults?: boolean, key?: Buffer}} [opts]
 *   `ensureSeal` (default true) installs the seal too; pass false when another sealed home is already
 *   installed here. `seedDefaults` (default true) fills the five tables' marks with
 *   `defaultHighWater()`; the tables named in `highWater` keep their explicit value. `key` reuses a
 *   key another home already holds — what a CHILD process needs, so the row it seals verifies in the
 *   parent (the derived key is per Crow home, but a fixture's child shares one Crow's secrets).
 */
export async function createSealedOutboxHome(home, { highWater = {}, ensureSeal = true, seedDefaults = true, key = null } = {}) {
  writeSealedOutboxKey(home, key || randomBytes(32));
  if (ensureSeal) {
    await withHome(home, async () => {
      const installed = await maybeInstallHostOutboxSeal();
      if (!installed) throw new Error(`sealed-outbox: the seal did not install over ${home}`);
    });
  }
  const marks = await seedHighWaterMarks(home, seedDefaults ? { ...defaultHighWater(), ...highWater } : highWater);
  writeConvertedEra(home);
  return { home, marks };
}

/**
 * Install a real seal in THIS process over a fresh scratch Crow home.
 *
 * @param {{label?: string, highWater?: Record<string, number>, home?: string, seedDefaults?: boolean}} [opts]
 * @returns {Promise<{home: string, keyPath: string, ledgerPath: string, seed: (marks: Record<string, number>) => Promise<Record<string, number>>, cleanup: () => void}>}
 */
export async function installSealedOutbox({ label = "sealed-outbox", highWater = {}, home = null, seedDefaults = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `crow-${label}-`));
  const crowHome = home || join(dir, "home");
  const keyPath = writeSealedOutboxKey(crowHome);

  const prevHome = process.env.CROW_HOME;
  process.env.CROW_HOME = crowHome;
  const installed = await maybeInstallHostOutboxSeal();
  if (!installed) {
    if (prevHome === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`sealed-outbox: the seal did not install over ${crowHome}`);
  }
  const ledgerPath = join(crowHome, "secrets", "sync-outbox-generations.json");
  const marks = await seedHighWaterMarks(crowHome, seedDefaults ? { ...defaultHighWater(), ...highWater } : highWater);
  // The era record is the converter's own last step (§2.7): without it a drain HOLDS everything.
  writeConvertedEra(crowHome);

  return {
    home: crowHome,
    keyPath,
    ledgerPath,
    marks,
    seed: (next) => seedHighWaterMarks(crowHome, next),
    cleanup() {
      clearSyncOutboxSeal();
      if (prevHome === undefined) delete process.env.CROW_HOME;
      else process.env.CROW_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}