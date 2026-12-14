#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the Arch package (D529) from this checkout in a Linux-native folder and copies it to <repo>/dist/linux.
#   packaging/linux/build-package.sh [--profile FILE]
# Run as a normal user (makepkg refuses root) on Arch, or in the ujwalam-arch WSL distro. Needs base-devel and the
# PKGBUILD's makedepends. --profile: the private-term profile (default <repo>/data/profile.local.json); the staging
# scan fails closed without one. Build folder: ${UJWALAM_PKG_BUILD:-$HOME/build/pkg}. Jobs: UJWALAM_JOBS (default 2).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROFILE="$REPO/data/profile.local.json"
if [ "${1:-}" = "--profile" ]; then PROFILE="$2"; fi
[ -f "$PROFILE" ] || { echo "no private-term profile at $PROFILE (use --profile FILE)"; exit 2; }

WORK="${UJWALAM_PKG_BUILD:-$HOME/build/pkg}"
mkdir -p "$WORK"
cp "$REPO/packaging/linux/PKGBUILD" "$WORK/PKGBUILD"
cd "$WORK"
export UJWALAM_REPO="$REPO" UJWALAM_PROFILE="$PROFILE"
nice -n 19 makepkg -f --cleanbuild --noconfirm
PKG="$(ls -t "$WORK"/ujwalam-*-x86_64.pkg.tar.zst | head -n 1)"
mkdir -p "$REPO/dist/linux"
cp "$PKG" "$REPO/dist/linux/"
echo "package: $REPO/dist/linux/$(basename "$PKG")"
