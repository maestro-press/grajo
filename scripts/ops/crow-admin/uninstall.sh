#!/usr/bin/env bash
# Remove crow-admin's host files (spec #41, Task 3).
#
#   sudo bash scripts/ops/crow-admin/uninstall.sh
#
# Run it as root in a window. It stops and removes crow-admin.socket and
# crow-admin@.service, /usr/local/libexec/crow-admin and /etc/crow/admin (the
# policy ceiling and the admin key with it). It keeps /var/lib/crow-admin: that is
# the audit state — the used-request ledger and the admin code ledger — and losing
# it would let an old approval be used again.
set -euo pipefail

helper_target=/usr/local/libexec/crow-admin
etc_dir=/etc/crow/admin
state_dir=/var/lib/crow-admin
unit_dir=/etc/systemd/system
socket_unit=crow-admin.socket
service_unit=crow-admin@.service

fail() { printf 'crow-admin: %s\n' "$*" >&2; exit 1; }

[[ "$(id -u)" == 0 ]] || fail 'run as root'

# An instance exits by itself once its connection closes, so stopping the socket
# is enough. A re-run on a box that never had it installed is not an error.
systemctl disable --now "$socket_unit" 2>/dev/null || true
rm -f "${unit_dir:?}/${socket_unit:?}" "${unit_dir:?}/${service_unit:?}"
rm -f "${helper_target:?}"
rm -rf "${etc_dir:?}"
systemctl daemon-reload 2>/dev/null || true

printf 'crow-admin: stopped and removed %s and %s\n' "$socket_unit" "$service_unit"
printf 'crow-admin: removed %s and %s\n' "$helper_target" "$etc_dir"
printf 'crow-admin: kept %s (the audit state)\n' "$state_dir"