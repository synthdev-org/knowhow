#!/bin/sh
# knowhow-axi installer. Detects OS/arch, downloads the matching binary and
# SHA256SUMS from a release base URL, verifies the checksum, and only then
# installs. Refuses (non-zero exit, nothing installed) on any mismatch.
#
# Env: KNOWHOW_AXI_BASE_URL     where SHA256SUMS and knowhow-axi-<os>-<arch> live
#                               (the server fills in a default when configured)
#      KNOWHOW_AXI_INSTALL_DIR  default $HOME/.local/bin
#      KNOWHOW_AXI_ALLOW_INSECURE=1  permit http:// (local testing only)
#
# The checksum file comes from the same origin as the binary: it catches
# corruption and partial tampering, not a compromised release host.
set -eu

die() { echo "knowhow-axi install: $*" >&2; exit 1; }

BASE=${KNOWHOW_AXI_BASE_URL:-__KNOWHOW_AXI_BASE_URL__}
case $BASE in
  ''|__KNOWHOW_AXI_BASE*) die "no release base URL; set KNOWHOW_AXI_BASE_URL" ;;
esac
BASE=${BASE%/}
case $BASE in
  https://*) ;;
  http://*) [ "${KNOWHOW_AXI_ALLOW_INSECURE:-}" = 1 ] || die "refusing http:// base URL (set KNOWHOW_AXI_ALLOW_INSECURE=1 to override)" ;;
  *) die "base URL must start with https://" ;;
esac

case $(uname -s) in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "unsupported OS $(uname -s) (Linux and macOS only)" ;;
esac
case $(uname -m) in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "unsupported CPU $(uname -m) (x64 and arm64 only)" ;;
esac
asset=knowhow-axi-$os-$arch

# An https base never follows a redirect down to http.
case $BASE in https://*) curl_proto="--proto-redir =https"; wget_proto="--https-only" ;; *) curl_proto=""; wget_proto="" ;; esac
fetch() { # url dest
  # shellcheck disable=SC2086
  if command -v curl >/dev/null 2>&1; then curl -fsSL $curl_proto -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q $wget_proto -O "$2" "$1"
  else die "need curl or wget"; fi
}
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  else die "need sha256sum or shasum"; fi
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# A bare INT/TERM trap would return to the script; exit so the EXIT trap cleans up and nothing half-installs.
trap 'exit 130' INT
trap 'exit 143' TERM

fetch "$BASE/SHA256SUMS" "$tmp/SHA256SUMS" || die "could not download $BASE/SHA256SUMS"
fetch "$BASE/$asset" "$tmp/$asset" || die "could not download $BASE/$asset"

# Exact filename match: "<hex>  <name>" (sha256sum text mode) or "<hex> *<name>".
want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")
[ -n "$want" ] || die "$asset is not listed in SHA256SUMS"
got=$(sha256 "$tmp/$asset")
[ "$got" = "$want" ] || die "checksum mismatch for $asset (expected $want, got $got); nothing installed"

dir=${KNOWHOW_AXI_INSTALL_DIR:-${HOME:?set HOME or KNOWHOW_AXI_INSTALL_DIR}/.local/bin}
mkdir -p "$dir"
# The staging file lives next to the target; remove it too if cp or mv is interrupted or fails.
trap 'rm -rf "$tmp" "$dir/.knowhow-axi.$$"' EXIT
chmod +x "$tmp/$asset"
# Same-directory rename keeps the final move atomic.
cp "$tmp/$asset" "$dir/.knowhow-axi.$$"
mv "$dir/.knowhow-axi.$$" "$dir/knowhow-axi"
echo "installed $dir/knowhow-axi ($asset)"
case ":$PATH:" in *":$dir:"*) ;; *) echo "note: $dir is not on your PATH; add it, or the knowhow-axi agent hooks cannot run" >&2 ;; esac
