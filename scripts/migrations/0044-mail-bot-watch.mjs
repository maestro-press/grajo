// scripts/migrations/0044-mail-bot-watch.mjs
//
// #61 PR 1: the bot mail watch's cursor and inbound tables (MAIL_BOT_WATCH_DDL in
// servers/shared/mail-schema.js; init-db.js builds the same shape on its own rail). LOCAL ONLY: both
// names are in instance-sync's LOCAL_ONLY_TABLES, because they name the user's correspondents.
//
// ADDITIVE, no SCHEMA_GENERATION bump: two new local-only tables and one index, CREATE ... IF NOT EXISTS,
// so a re-run after a partial apply finds what is there and changes nothing.
import Database from "better-sqlite3";
import { MAIL_BOT_WATCH_DDL, MAIL_BOT_WATCH_TABLES } from "../../servers/shared/mail-schema.js";

export const id = "0044-mail-bot-watch";

// rollbackSafe: new local-only tables; older code never selects them.
export const rollbackSafe = true;

export function run({ dbPath, log = () => {} }) {
  const db = new Database(dbPath);
  db.pragma("busy_timeout = 10000");
  try {
    db.exec(MAIL_BOT_WATCH_DDL);
    for (const name of MAIL_BOT_WATCH_TABLES) log(`  ${name}: ensured`);
    return { applied: true, results: MAIL_BOT_WATCH_TABLES.map((name) => `${name}: ensured`) };
  } finally {
    db.close();
  }
}
