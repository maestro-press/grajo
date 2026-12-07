/**
 * The Crow Mail flag. Until it is "1", nothing mail-related is reachable: every /dashboard/mail/api
 * route answers 404, the sync supervisor does not start, and no nav entry appears. Read per use.
 */
export function mailEnabled(env = process.env) {
  return env.CROW_MAIL === "1";
}
/**
 * The bot mail watch's flag (#61 PR 1): CROW_MAIL=1 AND CROW_MAIL_BOT_WATCH=1, both exactly "1". It is
 * read from the gateway's environment (<CROW_HOME>/.env), which a contained bot cannot reach, and
 * NEVER from crow.db, which a contained bot can write: a bot must not be able to switch on the watch
 * that feeds it mail. Off by default. Read per use.
 */
export function botWatchEnabled(env = process.env) {
  return mailEnabled(env) && env.CROW_MAIL_BOT_WATCH === "1";
}
