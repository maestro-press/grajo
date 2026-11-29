#!/usr/bin/env bash
# Pinned brave-search install (see docs/developers/brave-search-pin.md).
#
#   sudo <root-owned copy>/scripts/ops/brave-pin/install.sh [--tarballs <dir>]
#   sudo <root-owned copy>/scripts/ops/brave-pin/install.sh --verify
#
# Installs exactly @modelcontextprotocol/server-brave-search 0.6.2 plus its locked dependencies
# (scripts/ops/brave-pin/package-lock.json) to /usr/local/lib/crow-mcp/brave-search-0.6.2/,
# root:root, dirs 0755, files 0644, with MANIFEST.sha256. Every tarball comes from
# https://registry.npmjs.org/ (or an offline copy given with --tarballs) and must match the lock's
# sha512 integrity, and the manifest of the built tree must equal the checked-in MANIFEST.sha256
# (whose sha256 is the reviewed BRAVE_PIN_MANIFEST_SHA256); nothing is installed otherwise. No npm,
# no install scripts. Tarballs are staged in a fresh 0700 dir the helper makes under /root. The
# previous install is kept as <target>.prev. --verify compares the installed manifest with the
# constant, re-hashes and re-checks the tree, and never writes. Run it as root in a registered
# window, from a root-owned copy of the repo files (docs/developers/brave-search-pin.md).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
helper="$here/pin-install.mjs"
node_bin="${NODE_BIN:-$(command -v node || true)}"

usage() { echo "usage: $0 [--tarballs <dir>] | --verify" >&2; exit 2; }

[[ -n "$node_bin" && -x "$node_bin" ]] || { echo "brave-pin: node not found (set NODE_BIN)" >&2; exit 2; }
if [[ $# -eq 1 && "$1" == "--verify" ]]; then mode=verify
elif [[ $# -eq 0 ]]; then mode=install
elif [[ $# -eq 2 && "$1" == "--tarballs" ]]; then mode=install
else usage
fi
if [[ "$(id -u)" != "0" ]]; then echo "brave-pin: run as root" >&2; exit 2; fi
umask 022

# The helper runs with no loader settings from the caller's environment.
run() { env -u NODE_OPTIONS -u NODE_PATH -u NODE_EXTRA_CA_CERTS -u OPENSSL_CONF -u NODE_TLS_REJECT_UNAUTHORIZED "$node_bin" "$helper" "$@"; }

if [[ "$mode" == "verify" ]]; then
  run verify
  exit 0
fi
run install "$@"
run verify
