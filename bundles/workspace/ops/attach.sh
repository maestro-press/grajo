#!/usr/bin/env bash
# Crow Workspace ATTACH mode: a SECOND Crow instance on this machine uses the Workspace the FIRST one runs, with its
# own least-privilege Nextcloud user instead of crow-bot. Run it with CROW_HOME set to the ATTACHING instance:
#     CROW_HOME=~/.crow-r4 bash <first>/bundles/workspace/ops/attach.sh ~/.crow r4-bot "50 GB"
# Idempotent: every step checks the current state first, so it is safe to re-run (it replaces the app password).
# Least privilege: the account is a member of ONE group, `<BOT_USER>-group`, and never of the first instance's
# `crow-bots`. Nextcloud user enumeration is limited to the caller's own group (bootstrap.sh sets that), so sharing a
# group would let this bot and the first instance's crow-bot find each other and share each other's files.
# An EXISTING account is only ever taken over when it is provably this instance's own attach bot (its groups are
# exactly `<BOT_USER>-group`, or the legacy pair with `crow-bots`): a person, an admin and an owner are refused
# before the first write — resetting a person's password and minting an app token on their account is never this
# script's business, however convenient the name looks.
# Everything happens through the FIRST instance's running compose project (the only one that serves Workspace).
# Secrets never go in argv and are never printed: the account password travels on stdin to `occ`, and the app
# password is written by the `printf` builtin straight into the attaching instance's .env (mode 600).
# The attaching instance gets NO editor secret and NO admin credential: live co-editing stays on the first instance.
#
# Known limit (I2, a separate owner decision): with `shareapi_restrict_user_enumeration_full_match` (bootstrap.sh
# sets it), an attached bot cannot DISCOVER accounts, but it can still share a file with another account whose exact
# uid it already knows (for example `crow-bot`, or `alice`). Restricting sharing to group members is a Nextcloud
# sharing-policy decision this script deliberately does not change.
set -euo pipefail
umask 077

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TOKEN_NAME="crow-workspace-tools-attach"
USER_RE='^[a-z][a-z0-9._-]{1,31}$'
QUOTA_RE='^[A-Za-z0-9][A-Za-z0-9. ,_-]{0,31}$'
# The same host shape server/config.js (HOST_RE) and bootstrap.sh accept: anything else is not a name this instance
# could ever reach the first instance by, so it is refused here instead of being copied into the attaching .env.
HOST_RE='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'
PORT_RE='^[0-9]{2,5}$'
INSTANCE_ID_RE='^[A-Za-z0-9]{1,64}$'
# The attaching instance's own keys: rewritten from the first instance's values on every run.
MANAGED_KEYS="WORKSPACE_ATTACHED WORKSPACE_BOT_USER WORKSPACE_BOT_APP_PASSWORD WORKSPACE_PUBLIC_HOST WORKSPACE_NC_SERVE_PORT WORKSPACE_NC_INSTANCE_ID WORKSPACE_BOOTSTRAP_DONE"
# The first instance's own secrets. Never copied (the only place they could look like the first instance), and an
# old copy is dropped: an attached instance must not hold the editor secret or any admin credential.
FIRST_ONLY_KEYS="WORKSPACE_ONLYOFFICE_JWT_SECRET WORKSPACE_ADMIN_PASSWORD WORKSPACE_FIRSTRUN_ADMIN_PASSWORD WORKSPACE_DB_ROOT_PASSWORD WORKSPACE_DB_PASSWORD WORKSPACE_REDIS_PASSWORD"

first_get() { local ENV_FILE="$FIRST_ENV"; env_get "$1"; }
abs_dir() { ( cd "$1" 2>/dev/null && pwd -P ) || true; }
key_list() { printf '%s' "$1" | tr ' ' '|'; }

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

[ "$#" -eq 3 ] || die "usage: CROW_HOME=<attaching instance> bash attach.sh <FIRST_CROW_HOME> <BOT_USER> \"<QUOTA>\" (e.g. attach.sh ~/.crow r4-bot \"50 GB\")"
FIRST_HOME_ARG="$1"; BOT_USER="$2"; QUOTA="$3"

step "checking the two instances"
FIRST_HOME="$(abs_dir "$FIRST_HOME_ARG")"
[ -n "$FIRST_HOME" ] || die "'$FIRST_HOME_ARG' is not a readable directory (the FIRST instance's CROW_HOME)"
FIRST_BUNDLE="$FIRST_HOME/bundles/workspace"
FIRST_ENV="$FIRST_BUNDLE/.env"
[ -f "$FIRST_ENV" ] || die "no Workspace .env at $FIRST_ENV (install Crow Workspace on the first instance first)"
[ "$(first_get WORKSPACE_BOOTSTRAP_DONE)" = "1" ] || die "the first instance's Workspace setup has not finished (no WORKSPACE_BOOTSTRAP_DONE=1 in $FIRST_ENV). Run $FIRST_BUNDLE/ops/bootstrap.sh there first"

CROW_HOME_ABS="$(abs_dir "$CROW_HOME")"; CROW_HOME_ABS="${CROW_HOME_ABS:-$CROW_HOME}"
ATT_BUNDLE="$CROW_HOME_ABS/bundles/workspace"
ATT_ENV="$ATT_BUNDLE/.env"
[ "$CROW_HOME_ABS" != "$FIRST_HOME" ] || die "CROW_HOME is the same directory as the first instance ($FIRST_HOME). Set CROW_HOME to the ATTACHING instance, e.g. CROW_HOME=~/.crow-r4"

step "checking the bot user name"
[[ "$BOT_USER" =~ $USER_RE ]] || die "'$BOT_USER' is not a valid Nextcloud user name (2-32 lowercase letters, digits, dots, dashes or underscores, starting with a letter)"
[ "$BOT_USER" != "crow-bot" ] || die "crow-bot is the first instance's bot; this instance needs its own user name"
FIRST_ADMIN="$(first_get WORKSPACE_ADMIN_USER)"; FIRST_ADMIN="${FIRST_ADMIN:-admin}"
[ "$BOT_USER" != "$FIRST_ADMIN" ] || die "'$BOT_USER' is the first instance's admin login; this instance needs a user of its own"
# Never one of the first instance's OWNERS: their accounts are the household's, and an attach bot must never be an
# account a person's comments are attributed to (or one that could be taken over). Checked before the account is
# even looked for, so a name that is an owner is refused whether or not the account exists yet.
FIRST_OWNERS="$(first_get WORKSPACE_OWNER_UIDS)"; FIRST_OWNERS="${FIRST_OWNERS:-$FIRST_ADMIN}"
case ",$(printf '%s' "$FIRST_OWNERS" | tr -d ' \t')," in
  *",$BOT_USER,"*) die "'$BOT_USER' is the first instance's owner account (WORKSPACE_OWNER_UIDS); this instance needs a user of its own" ;;
esac
[[ "$QUOTA" =~ $QUOTA_RE ]] || die "'$QUOTA' is not a quota (e.g. \"50 GB\" or \"unlimited\")"
BOT_GROUP="$BOT_USER-group"

step "checking the first instance's values"
# M7: the values copied into the attaching instance's .env are the ONLY way this instance reaches the first one, so
# they are validated HERE — same shapes server/config.js enforces — before the first write anywhere. A missing or
# invalid value is a refusal, never a silently absent line.
HOST="$(first_get WORKSPACE_PUBLIC_HOST)"
[[ "$HOST" =~ $HOST_RE ]] || die "WORKSPACE_PUBLIC_HOST in the first instance's .env is missing or not a valid host name (lowercase letters, digits, dots and dashes). Fix that line in $FIRST_ENV, then re-run"
NC_PORT="$(first_get WORKSPACE_NC_SERVE_PORT)"; NC_PORT="${NC_PORT:-8456}"   # bootstrap.sh and config.js default it to 8456 too
[[ "$NC_PORT" =~ $PORT_RE ]] || die "WORKSPACE_NC_SERVE_PORT in the first instance's .env is not a port number (2-5 digits). Fix that line in $FIRST_ENV, then re-run"
INSTANCE_ID="$(first_get WORKSPACE_NC_INSTANCE_ID)"
[[ "$INSTANCE_ID" =~ $INSTANCE_ID_RE ]] || die "WORKSPACE_NC_INSTANCE_ID in the first instance's .env is missing or not a Nextcloud instance id (1-64 letters or digits). Run the first instance's bootstrap.sh, then re-run"
log "first instance: $FIRST_HOME (compose project ${WORKSPACE_COMPOSE_PROJECT:-crow-workspace}); attaching instance: $CROW_HOME_ABS"

step "checking the existing account"
# I1: this script replaces the account's password and mints an app token on it, so it may only ever touch an account
# that is provably THIS instance's own attach bot (see attach_account_kind in lib.sh). Every other existing account —
# a person, an admin, an owner, another Crow's bot — is refused here, before the first write, and the script says so
# without echoing anything it read.
if occ user:info "$BOT_USER" >/dev/null 2>&1; then BOT_EXISTS=1; else BOT_EXISTS=0; fi
if [ "$BOT_EXISTS" = 1 ]; then
  KIND_RC=0
  occ user:info "$BOT_USER" --output=json 2>/dev/null | attach_account_kind "$BOT_GROUP" || KIND_RC=$?
  case "$KIND_RC" in
    0) log "$BOT_USER: an existing attach bot (its only group is $BOT_GROUP); its password and app password are replaced" ;;
    3) die "'$BOT_USER' is an administrator of the first instance's Nextcloud. This instance needs a user of its own, never an existing account: choose another name" ;;
    2) die "could not read the groups of the existing account '$BOT_USER' on the first instance (occ or python3 failed). Nothing was changed; fix the first instance's Nextcloud, then re-run" ;;
    *) die "'$BOT_USER' already exists on the first instance and is not an attach bot (its groups are not just $BOT_GROUP). This script never takes over an existing account: choose another name for this instance" ;;
  esac
fi

# Every occ call below goes through the FIRST instance's compose project: that is the only one serving Workspace.
# CROW_HOME stays the ATTACHING instance's home — it is the only .env written besides the known-bots list.
BUNDLE_DIR="$FIRST_BUNDLE"
ENV_FILE="$FIRST_ENV"

step "the group"
occ group:add "$BOT_GROUP" >/dev/null 2>&1 || true
log "$BOT_GROUP: ready (the bot's only group; sharing policy: no public links, never suggested)"

step "the no-public-links exclusion"
# bootstrap.sh excludes crow-bots from public links by group; this bot's own group is added to the same list and every
# existing entry is kept. A value that is empty or unparsable falls back to crow-bots + this group, so crow-bots is
# never dropped. Idempotent: a second run leaves one entry per group.
LINKS_EXCLUDED="$(occ config:app:get core shareapi_allow_links_exclude_groups 2>/dev/null || true)"
NEW_EXCLUDED="$(printf '%s' "$LINKS_EXCLUDED" | python3 -c '
import json, sys
raw = sys.stdin.read().strip()
groups = []
if raw:
    try:
        v = json.loads(raw)
    except Exception:
        v = None
    if isinstance(v, list):
        groups = [g for g in v if isinstance(g, str) and g]
if not groups:
    groups = ["crow-bots"]
wanted = sys.argv[1]
if wanted not in groups:
    groups.append(wanted)
seen = []
for g in groups:
    if g not in seen:
        seen.append(g)
print(json.dumps(seen, separators=(",", ":")))' "$BOT_GROUP")" || die "could not read or build shareapi_allow_links_exclude_groups (python3 failed)"
occ config:app:set core shareapi_allow_links_exclude_groups --value="$NEW_EXCLUDED" >/dev/null
log "no public links: excluded groups $NEW_EXCLUDED"

step "the bot account"
BOT_PW="$(random_pw 40)"
if [ "$BOT_EXISTS" = 0 ]; then
  printf '%s\n' "$BOT_PW" | occ_with_pass user:add --password-from-env --display-name="$BOT_USER" --group "$BOT_GROUP" "$BOT_USER" >/dev/null
  log "$BOT_USER: account created (group $BOT_GROUP only; never an admin)"
else
  printf '%s\n' "$BOT_PW" | occ_with_pass user:resetpassword --password-from-env "$BOT_USER" >/dev/null
  log "$BOT_USER: account present; password reset"
fi
# Membership: exactly this bot's own group. An account an older attach.sh created is also in crow-bots, which would
# let it and the first instance's crow-bot enumerate each other; both calls are idempotent (a user that is not in
# crow-bots makes occ fail, which is ignored).
occ group:removeuser crow-bots "$BOT_USER" >/dev/null 2>&1 || true
occ group:adduser "$BOT_GROUP" "$BOT_USER" >/dev/null 2>&1 || true

step "the storage quota"
occ user:setting "$BOT_USER" files quota "$QUOTA" >/dev/null
log "$BOT_USER: files quota $QUOTA"

step "the app password"
# Exactly one token of this name: the old one is revoked first (an app password cannot be read back).
for id in $(occ user:auth-tokens:list "$BOT_USER" --output=json 2>/dev/null | python3 -c '
import json, sys
try: d = json.load(sys.stdin)
except Exception: d = []
print(" ".join(str(t["id"]) for t in d if isinstance(t, dict) and t.get("name") == sys.argv[1]))' "$TOKEN_NAME"); do
  occ user:auth-tokens:delete "$BOT_USER" "$id" >/dev/null
done
TOKEN="$(printf '%s\n' "$BOT_PW" | occ_with_pass user:auth-tokens:add --password-from-env --name "$TOKEN_NAME" "$BOT_USER" | tail -n 1 | tr -d '\r')"
unset BOT_PW
[[ "$TOKEN" =~ ^[A-Za-z0-9]{72}$ ]] || die "could not mint the $BOT_USER app password (unexpected occ output)"
log "$BOT_USER: app password minted (stored below, mode 600)"

step "listing the new bot on the first instance"
# M6: this lands BEFORE the attaching instance's .env is written. The first instance's comment loop must know this
# instance's bot account (a comment by it is never an @mention), and if the two writes are ever split by a crash the
# safe order is "the first instance knows the bot" — never a bot that can post while its comments read as a person's.
KNOWN="$(first_get WORKSPACE_KNOWN_BOT_USERS)"
CURRENT="$(printf '%s' "$KNOWN" | tr ',' '\n' | awk '{ gsub(/^[ \t]+|[ \t]+$/, "") } NF && !seen[$0]++')"
if grep -qxF -- "$BOT_USER" <<<"$CURRENT"; then
  log "known bots: $BOT_USER already listed on the first instance"
else
  NEW="$( { printf '%s\n' "$CURRENT"; printf '%s\n' "$BOT_USER"; } | awk 'NF && !seen[$0]++' | paste -sd, - )"
  FIRST_MODE="$(stat -c '%a' "$FIRST_ENV" 2>/dev/null || echo 600)"
  printf 'WORKSPACE_KNOWN_BOT_USERS=%s\n' "$NEW" | rewrite_env "$FIRST_ENV" "$FIRST_MODE" "WORKSPACE_KNOWN_BOT_USERS"
  log "known bots: $BOT_USER added on the first instance"
fi

step "writing the attaching instance's .env"
{
  printf 'WORKSPACE_ATTACHED=1\n'
  printf 'WORKSPACE_BOT_USER=%s\n' "$BOT_USER"
  printf 'WORKSPACE_BOT_APP_PASSWORD=%s\n' "$TOKEN"
  printf 'WORKSPACE_PUBLIC_HOST=%s\n' "$HOST"
  printf 'WORKSPACE_NC_SERVE_PORT=%s\n' "$NC_PORT"
  printf 'WORKSPACE_NC_INSTANCE_ID=%s\n' "$INSTANCE_ID"
  printf 'WORKSPACE_BOOTSTRAP_DONE=1\n'
} | rewrite_env "$ATT_ENV" 600 "$(key_list "$MANAGED_KEYS $FIRST_ONLY_KEYS")"
unset TOKEN
log "attached as $BOT_USER to the first instance's Workspace; $ATT_ENV written (mode 600)"

log "done. Restart the Crow gateway of the attaching instance ($CROW_HOME_ABS) so its tools pick up the new .env."