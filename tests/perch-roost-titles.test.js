/**
 * GET /dashboard/perch-api/roost: every unlabeled session it returns carries
 * `firstMessage` — the first message of its pi transcript — so a card can read
 * its title (label, else first message, else "Untitled session";
 * shared/session-cards.js). Owner report (phone screenshots, 2026-10-30): most
 * sessions read "Untitled session" while their transcripts did hold a message.
 *
 * Harness mirrors tests/roost-strip-data.test.js: a real init-db'd scratch
 * crow.db (CROW_DATA_DIR, so nothing can touch a real ~/.crow), an ephemeral
 * express server and a fake `interactiveEngine` seam — no pi is ever spawned.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "roost-titles-"));
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = join(dir, "home");
delete process.env.CROW_DB_PATH;

const DB_FILE = join(dir, "crow.db");
const REPO = new URL("..", import.meta.url).pathname;

const raw = () => new Database(DB_FILE);

/** A pi session file whose first user message is `text`. */
function transcript(sessionId, text) {
  const sdir = join(dir, "sessions-" + sessionId);
  mkdirSync(sdir, { recursive: true });
  const file = join(sdir, "2026-10-29T10-00-00-000Z_" + sessionId + ".jsonl");
  writeFileSync(file, [
    JSON.stringify({ type: "session", id: sessionId }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "[Dates] today is Thursday\n" + text }] } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } }),
  ].join("\n") + "\n");
  return sdir;
}

const PERCH_BOT = { gateways: [{ type: "perch" }], models: { default: "local/qwen" } };

// The engine's fixture: one session per bot.
const ENGINE_SESSIONS = [
  { sessionId: "live-unnamed", botId: "filer", state: "hibernating", pendingUi: null, cardId: null },
  { sessionId: "live-named", botId: "filer", state: "hibernating", pendingUi: null, cardId: null },
  { sessionId: "live-nofile", botId: "filer", state: "hibernating", pendingUi: null, cardId: null },
];

let server, base;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir },
    stdio: "pipe",
    cwd: REPO,
  });

  const c = raw();
  c.prepare("INSERT OR REPLACE INTO pi_bot_defs (bot_id, display_name, definition, enabled) VALUES (?,?,?,1)")
    .run("filer", "Filer", JSON.stringify(PERCH_BOT));
  const ins = c.prepare(
    "INSERT INTO bot_sessions (bot_id,gateway_type,gateway_thread_id,kind,status,label,pi_session_dir,pi_session_id,archived_at) VALUES (?,?,?,?,?,?,?,?,?)"
  );
  ins.run("filer", "perch", "live-unnamed", "perch-live", "waiting-user", null,
    transcript("live-unnamed", "Book the dolphin tour for Saturday"), "live-unnamed", null);
  ins.run("filer", "perch", "live-named", "perch-live", "waiting-user", "Plan the garden beds",
    transcript("live-named", "SOMETHING THE TITLE MUST NEVER SEE"), "live-named", null);
  // No transcript file at all: nothing to read, so no title beyond "Untitled session".
  ins.run("filer", "perch", "live-nofile", "perch-live", "waiting-user", null, null, null, null);
  // Archived: one unnamed (its transcript is the card's title), one named.
  ins.run("filer", "perch", "arch-unnamed", "perch-live", "waiting-user", null,
    transcript("arch-unnamed", "Ask the vet about the limp"), "arch-unnamed", "2026-10-20T12:00:00.000Z");
  ins.run("filer", "perch", "arch-named", "perch-live", "waiting-user", "Put away",
    transcript("arch-named", "SOMETHING THE TITLE MUST NEVER SEE"), "arch-named", "2026-10-19T12:00:00.000Z");
  c.close();

  const { default: perchApiRouter } = await import("../servers/gateway/routes/perch.js");
  const { default: express } = await import("express");
  const app = express();
  app.use(perchApiRouter((req, res, next) => next(), {
    interactiveEngine: () => ({ list: async () => ENGINE_SESSIONS }),
  }));
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = "http://127.0.0.1:" + server.address().port + "/dashboard/perch-api";
});

after(() => {
  if (server) server.close();
  rmSync(dir, { recursive: true, force: true });
});

const getJson = async (path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => null) };
};

test("GET /roost gives an unnamed live session its transcript's first message as the card's title", async () => {
  const { status, body } = await getJson("/roost");
  assert.equal(status, 200);
  const sessions = Object.fromEntries(body.birds.flatMap((b) => b.sessions).map((s) => [s.sessionId, s]));
  assert.equal(sessions["live-unnamed"].label, null, "an unnamed session has no label");
  assert.equal(sessions["live-unnamed"].firstMessage, "Book the dolphin tour for Saturday",
    "the [Dates] line is stripped and the rest is the card's title");
  assert.equal(sessions["live-named"].firstMessage, null, "a named session is never read");
  assert.equal(sessions["live-nofile"].firstMessage, null, "no transcript: nothing to read (the card reads Untitled session)");
});

test("GET /roost gives an unnamed ARCHIVED session its first message too", async () => {
  const { status, body } = await getJson("/roost");
  assert.equal(status, 200);
  const archived = Object.fromEntries(body.archived.map((a) => [a.sessionId, a]));
  assert.equal(archived["arch-unnamed"].label, null);
  assert.equal(archived["arch-unnamed"].firstMessage, "Ask the vet about the limp",
    "the Archived list's cards read the same title rule");
  assert.equal(archived["arch-named"].firstMessage, null, "a named archived session is never read");
});