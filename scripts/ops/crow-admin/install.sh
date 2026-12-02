#!/usr/bin/env bash
# crow-admin's host files (spec #41, Task 3).
#
#   sudo bash scripts/ops/crow-admin/install.sh [--dry-run] [--gateway-user <name>]
#
# Run it as root in a window, from a root-owned copy of the repo. It installs the
# helper at /usr/local/libexec/crow-admin, creates /etc/crow/admin (an empty policy
# ceiling and, on a first install, a fresh "Crow admin" authenticator key) and
# /var/lib/crow-admin (the audit state), renders the two units for this host's
# gateway uid and group, installs and starts crow-admin.socket, and then asks the
# helper for `status` through that socket. It fails unless the helper answers.
#
# --dry-run prints the paths and modes it would write and nothing else: it needs
# no root and runs no command at all.
#
# The authenticator secret is printed ONCE, as an otpauth URI, to the operator's
# terminal (/dev/tty) only: never to stdout, stderr, a file or a log. An existing
# totp.key is never replaced, so a re-run never re-enrols and never reprints. The
# temporary files that hold the secret are overwritten with zeros before they are
# removed, so the bytes do not outlive the run in a throw-away inode.
set -euo pipefail

# The helper's own fixed locations (see crow-admin.py); the units name the first
# and last of them too.
helper_target=/usr/local/libexec/crow-admin
etc_dir=/etc/crow/admin
policy_file=$etc_dir/policy.json
totp_file=$etc_dir/totp.key
state_dir=/var/lib/crow-admin
unit_dir=/etc/systemd/system
socket_unit=crow-admin.socket
service_unit=crow-admin@.service
socket_path=/run/crow-admin/crow-admin.sock
python_bin=/usr/bin/python3

dry_run=0
gateway_user="${CROW_ADMIN_GATEWAY_USER:-${SUDO_USER:-}}"

usage() {
  printf 'usage: %s [--dry-run] [--gateway-user <name>]\n' "${0##*/}" >&2
  exit 2
}

fail() { printf 'crow-admin: %s\n' "$*" >&2; exit 1; }

# A temporary file that held the admin secret: overwrite the bytes in place (same
# inode, no new allocation) before unlinking it.
shred_secret() {
  local path=$1
  if [[ -s "$path" ]]; then
    dd if=/dev/zero of="$path" bs=4096 count=1 conv=notrunc status=none 2>/dev/null || true
  fi
  rm -f "${path:?}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --gateway-user) [[ $# -ge 2 ]] || usage; gateway_user=$2; shift ;;
    *) usage ;;
  esac
  shift
done

# The plan, and nothing else. It prints and returns before any command runs.
if [[ "$dry_run" == 1 ]]; then
  printf 'crow-admin: dry run; nothing is written\n'
  printf '0755 root:root %s\n' "$helper_target"
  printf '0755 root:root %s\n' "$etc_dir"
  printf '0644 root:root %s\n' "$policy_file"
  printf '0600 root:root %s\n' "$totp_file"
  printf '0700 root:root %s\n' "$state_dir"
  printf '0644 root:root %s/%s\n' "$unit_dir" "$socket_unit"
  printf '0644 root:root %s/%s\n' "$unit_dir" "$service_unit"
  exit 0
fi

[[ "$(id -u)" == 0 ]] || fail 'run as root'

# The repo files this script installs, as invoked (never through a relative cd).
here_source="${BASH_SOURCE[0]}"
case "$here_source" in
  */*) here=$(cd "${here_source%/*}" && pwd) ;;
  *) here=$(pwd) ;;
esac
[[ -f "$here/crow-admin.py" && -f "$here/render-units.mjs" ]] || fail "not the crow-admin directory: $here"

[[ -n "$gateway_user" ]] || fail 'no gateway user: pass --gateway-user <name> or run it through sudo'
gateway_uid=$(id -u "$gateway_user") || fail "no such user: $gateway_user"
gateway_group=$(id -gn "$gateway_user") || fail "no group for user: $gateway_user"
[[ "$gateway_uid" != 0 ]] || fail 'the gateway must not run as root'
[[ -x "$python_bin" ]] || fail "no ${python_bin}"
node_bin="${NODE_BIN:-$(command -v node || true)}"
[[ -n "$node_bin" && -x "$node_bin" ]] || fail 'node not found (set NODE_BIN)'

# --- the helper, the directory and the audit state --------------------------
install -d -o root -g root -m 0755 "$etc_dir"
install -d -o root -g root -m 0700 "$state_dir"
install -o root -g root -m 0755 "$here/crow-admin.py" "$helper_target"
printf 'crow-admin: installed %s\n' "$helper_target"

# --- the policy ceiling: an empty one, never over the owner's ----------------
if [[ -e "$policy_file" ]]; then
  printf 'crow-admin: kept the existing %s\n' "$policy_file"
else
  policy_tmp=$(mktemp)
  printf '%s\n' '{"bots":{}}' > "$policy_tmp"
  install -o root -g root -m 0644 "$policy_tmp" "$policy_file"
  rm -f "${policy_tmp:?}"
  printf 'crow-admin: created %s with an empty policy\n' "$policy_file"
fi

# --- the admin key: 20 random bytes, base32, once ---------------------------
if [[ -e "$totp_file" ]]; then
  printf 'crow-admin: kept the existing %s\n' "$totp_file"
else
  # 20 random bytes, base32 (160 bits = exactly 32 characters). Read to a file
  # first: a pipeline here could see a harmless SIGPIPE under `pipefail`.
  random_tmp=$(umask 077; mktemp)
  head -c 20 /dev/urandom > "$random_tmp"
  secret=$(base32 < "$random_tmp")
  shred_secret "$random_tmp"
  [[ "$secret" =~ ^[A-Z2-7]{32}$ ]] || fail 'could not generate the admin key'
  key_tmp=$(umask 077; mktemp)
  (umask 077; printf '%s\n' "$secret" > "$key_tmp")
  install -o root -g root -m 0600 "$key_tmp" "$totp_file"
  shred_secret "$key_tmp"
  uri="otpauth://totp/Crow%20admin?secret=${secret}&issuer=Crow"
  printf 'crow-admin: enrolled the admin key in %s\n' "$totp_file"
  # The terminal only: not stdout, not stderr, not a file, not the journal. fd 9 is
  # opened on /dev/tty, which fails (instead of hanging) when there is no terminal.
  # Only the redirection's own stderr is discarded; the rest of the run keeps its
  # stderr, so `cmd 2>/dev/null` never swallows a failure that follows.
  if { exec 9>/dev/tty; } 2>/dev/null; then
    printf 'crow-admin: add this to your authenticator app as "Crow admin":\n' >&9
    printf '%s\n' "$uri" >&9
    exec 9>&-
  else
    printf 'crow-admin: no terminal here, so the otpauth URI was not printed; the key is in %s\n' "$totp_file" >&2
  fi
  unset secret uri
fi

# --- the units, for this host's gateway uid and group ----------------------
units_tmp=$(mktemp -d)
trap 'rm -rf "${units_tmp:?}"' EXIT
"$node_bin" "$here/render-units.mjs" --gateway-uid "$gateway_uid" --gateway-group "$gateway_group" --out "$units_tmp" > /dev/null
install -o root -g root -m 0644 "$units_tmp/$socket_unit" "$unit_dir/$socket_unit"
install -o root -g root -m 0644 "$units_tmp/$service_unit" "$unit_dir/$service_unit"
printf 'crow-admin: installed %s and %s\n' "$socket_unit" "$service_unit"
systemctl daemon-reload
systemctl enable --now "$socket_unit"

# --- the door answers: one `status` through the socket, or the install failed -
status_ok=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if "$python_bin" -I -S - "$socket_path" <<'CROW_ADMIN_STATUS'
import json, socket, sys

try:
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.settimeout(15)
    connection.connect(sys.argv[1])
    connection.sendall(b'{"v":1,"verb":"status","req":{}}\n')
    data = b""
    while b"\n" not in data:
        chunk = connection.recv(65536)
        if not chunk:
            break
        data += chunk
    answer = json.loads(data.split(b"\n", 1)[0].decode("utf-8"))
except (OSError, ValueError):
    sys.exit(1)
sys.exit(0 if answer.get("ok") is True else 1)
CROW_ADMIN_STATUS
  then
    status_ok=1
    break
  fi
  sleep 1
done
[[ "$status_ok" == 1 ]] || fail "$socket_unit did not answer status (see: journalctl -u 'crow-admin@*')"
printf 'crow-admin: %s answered status\n' "$socket_unit"

# The one thing the operator must know before adding commands: until the gateway's
# approval seal exists (PR 2), nothing binds a request's argv to the code that
# approved it, so an empty policy is the only safe ceiling.
printf 'crow-admin: keep policy.json empty until the gateway approval seal (PR 2) is installed\n'

# The way out of a lockout: five wrong codes stop admin commands for an hour and turn
# the kill switch on. The repair is a direct, root-only run of the helper; it clears
# the lockout only, so the kill switch still has to be turned off with a code.
printf 'crow-admin: if admin codes are locked out, run: sudo python3 -I -S /usr/local/libexec/crow-admin --reset-lockout\n'

