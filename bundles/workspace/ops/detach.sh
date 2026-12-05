#!/usr/bin/env bash
# Crow Workspace DETACH: stop a SECOND Crow instance from using the Workspace the FIRST one runs — the reverse of
# attach.sh, run on the Crow host:
#     bash <first>/bundles/workspace/ops/detach.sh ~/.crow r4-bot
# It disables the attach bot's account (it does NOT delete it: the files it owns stay until the owner decides) and
# revokes its `crow-workspace-tools-attach` app passwords, so nothing can keep signing in as it, and it removes the
# name from the first instance's WORKSPACE_KNOWN_BOT_USERS (a comment by it is no longer treated as a bot's).
# Like attach.sh it only ever touches an account that is provably that instance's own attach bot: a person, an
# admin and an owner are refused before the first write. Idempotent: every step checks the current state first.
# It prints nothing secret (there is no secret here at all: app passwords cannot be read back).
set -euo pipefail
umask 077

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TOKEN_NAME="crow-workspace-tools-attach"
USER_RE='^[a-z][a-z0-9._-]{1,31}$'

first_get() { local ENV_FILE="$FIRST_ENV"; env_get "$1"; }
abs_dir() { ( cd "$1" 2>/dev/null && pwd -P ) || true; }

# rewrite_env FILE MODE DROP_REGEX: every "^<DROP_REGEX>=" line is removed, the new lines (stdin) are appended, then
# the file is renamed into place — atomic, so a crash never leaves half an .env. Keys not named are kept as they are.
rewrite_env() {
  local file="$1" mode="$2" drop="$3" dir tmp
  dir="$(dirname "$file")"; mkdir -p "$dir"
  [ -f "$file" ] || : > "$file"
  tmp="$(mktemp "$dir/.env.XXXXXX")"
  { grep -vE "^($drop)=" "$file" || true; cat; } > "$tmp"
  chmod "$mode" "$tmp"; mv "$tmp" "$file"
}

[ "$#" -eq 2 ] || die "usage: bash detach.sh <FIRST_CROW_HOME> <BOT_USER> (e.g. detach.sh ~/.crow r4-bot)"
FIRST_HOME_ARG="$1"; BOT_USER="$2"

step "checking the first instance"
FIRST_HOME="$(abs_dir "$FIRST_HOME_ARG")"
[ -n "$FIRST_HOME" ] || die "'$FIRST_HOME_ARG' is not a readable directory (the FIRST instance's CROW_HOME)"
FIRST_BUNDLE="$FIRST_HOME/bundles/workspace"
FIRST_ENV="$FIRST_BUNDLE/.env"
[ -f "$FIRST_ENV" ] || die "no Workspace .env at $FIRST_ENV (this is the Crow that runs Crow Workspace)"
[[ "$BOT_USER" =~ $USER_RE ]] || die "'$BOT_USER' is not a valid Nextcloud user name (2-32 lowercase letters, digits, dots, dashes or underscores, starting with a letter)"
[ "$BOT_USER" != "crow-bot" ] || die "crow-bot is the first instance's own bot; detach is for an ATTACHED instance's bot (to use Workspace on this Crow, use it directly)"
FIRST_ADMIN="$(first_get WORKSPACE_ADMIN_USER)"; FIRST_ADMIN="${FIRST_ADMIN:-admin}"
[ "$BOT_USER" != "$FIRST_ADMIN" ] || die "'$BOT_USER' is the first instance's admin login; detach never touches it"
FIRST_OWNERS="$(first_get WORKSPACE_OWNER_UIDS)"; FIRST_OWNERS="${FIRST_OWNERS:-$FIRST_ADMIN}"
case ",$(printf '%s' "$FIRST_OWNERS" | tr -d ' \t')," in
  *",$BOT_USER,"*) die "'$BOT_USER' is the first instance's owner account (WORKSPACE_OWNER_UIDS); detach never touches it" ;;
esac
BOT_GROUP="$BOT_USER-group"
log "first instance: $FIRST_HOME (compose project ${WORKSPACE_COMPOSE_PROJECT:-crow-workspace})"

# Every occ call below goes through the FIRST instance's compose project: that is the only one serving Workspace.
BUNDLE_DIR="$FIRST_BUNDLE"
ENV_FILE="$FIRST_ENV"

step "checking the account"
# The same rule attach.sh applies (attach_account_kind, lib.sh): only an account whose groups are exactly
# {<user>-group} (or the legacy pair with crow-bots) is an attach bot. Anything else — a person, an admin, an owner,
# another Crow's bot — is refused before the first write, and the account stays exactly as it is.
if ! occ user:info "$BOT_USER" >/dev/null 2>&1; then
  die "there is no account '$BOT_USER' on the first instance: nothing to detach. Check the name (attach.sh prints the one it created)"
fi
KIND_RC=0
occ user:info "$BOT_USER" --output=json 2>/dev/null | attach_account_kind "$BOT_GROUP" || KIND_RC=$?
case "$KIND_RC" in
  0) log "$BOT_USER: an attach bot (its only group is $BOT_GROUP)" ;;
  3) die "'$BOT_USER' is an administrator of the first instance's Nextcloud; detach never touches an admin account" ;;
  2) die "could not read the groups of the account '$BOT_USER' (occ or python3 failed). Nothing was changed; fix the first instance's Nextcloud, then re-run" ;;
  *) die "'$BOT_USER' exists on the first instance but is not an attach bot (its groups are not just $BOT_GROUP). detach never touches a person's account" ;;
esac

step "revoking the app passwords"
# Every token of this name goes: an attached instance mints one per attach run, and a stale one would keep its
# access. Tokens with other names (the first instance's own crow-workspace-tools) are left alone.
for id in $(occ user:auth-tokens:list "$BOT_USER" --output=json 2>/dev/null | python3 -c '
import json, sys
try: d = json.load(sys.stdin)
except Exception: d = []
print(" ".join(str(t["id"]) for t in d if isinstance(t, dict) and t.get("name") == sys.argv[1]))' "$TOKEN_NAME"); do
  occ user:auth-tokens:delete "$BOT_USER" "$id" >/dev/null
  log "$BOT_USER: app password revoked (token $id)"
done

step "disabling the account"
# Disable, never delete: the files this account owns stay in the first instance's storage until the owner decides
# what to do with them (removing the account would take them along).
occ user:disable "$BOT_USER" >/dev/null
log "$BOT_USER: account disabled (not deleted: its files stay until you decide)"

step "unlisting the bot on the first instance"
KNOWN="$(first_get WORKSPACE_KNOWN_BOT_USERS)"
CURRENT="$(printf '%s' "$KNOWN" | tr ',' '\n' | awk '{ gsub(/^[ \t]+|[ \t]+$/, "") } NF && !seen[$0]++')"
NEW="$(printf '%s\n' "$CURRENT" | awk -v u="$BOT_USER" 'NF && $0 != u && !seen[$0]++' | paste -sd, -)"
if [ "$NEW" = "$CURRENT" ]; then
  log "known bots: $BOT_USER was not listed on the first instance"
else
  FIRST_MODE="$(stat -c '%a' "$FIRST_ENV" 2>/dev/null || echo 600)"
  printf 'WORKSPACE_KNOWN_BOT_USERS=%s\n' "$NEW" | rewrite_env "$FIRST_ENV" "$FIRST_MODE" "WORKSPACE_KNOWN_BOT_USERS"
  log "known bots: $BOT_USER removed on the first instance"
fi

log "done. The attaching Crow's tools can no longer sign in as $BOT_USER. Restart its gateway once its .env is cleaned up."