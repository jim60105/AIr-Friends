#!/bin/sh
# Copyright (C) 2026 Jim Chen <Jim@ChenJ.im>, licensed under GPL-3.0-or-later
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program.  If not, see <https://www.gnu.org/licenses/>.
# ==================================================================
#
# scripts/omp/bundle-omp-extension.sh — wrapper for the trusted-extension
# bundler (OpenSpec `package-pinned-omp-runtime` D5; native-loadable bundle
# retarget by `package-bun-compatible-omp-extension`; Bun bundling by
# `bundle-omp-extension-with-bun`). The bundler logic lives in
# bundle-extension.ts beside this script; this wrapper invokes it and
# normalizes the output modes.
#
# Usage:
#   bundle-omp-extension.sh <src-root> <extension-target>
#
# The single generated artifact is <extension-target>/index.js. In the image
# build: src-root=/build-src, extension-target=/opt/air/omp/extension, run as
# ROOT before `USER $UID`. Development launch builds the SAME artifact
# contract at build/omp-extension/index.js (bun run bundle:omp-extension
# routes here; src-root/target are the repo checkout and its build dir).

set -eu

main() {
  src="${1:?usage: bundle-omp-extension.sh <src-root> <extension-target>}"
  target="${2:?usage: bundle-omp-extension.sh <src-root> <extension-target>}"

  if ! command -v bun >/dev/null 2>&1; then
    printf 'bundle-omp-extension.sh requires bun\n' >&2
    exit 1
  fi

  here="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"

  bun run --no-env-file "${here}/bundle-extension.ts" "${src}" "${target}"

  # Deterministic output modes (dirs 0755, files 0644) when run as root, so the
  # generated tree never depends on the invoking umask. The IMAGE does not keep
  # these modes: the Containerfile's post-COPY directory step re-owns and
  # re-modes the installed tree to the deployment's ordinary $UID:0 + 775
  # convention, which supersedes any ownership policy this script might imply.
  # (Non-root replay — the packaging unit test runs this script to prove the
  # bundle — skips chown.)
  if [ "$(id -u)" = "0" ]; then
    chown -R 0:0 "${target}"
  fi
  find "${target}" -type d -exec chmod 0755 {} +
  find "${target}" -type f -exec chmod 0644 {} +

  printf 'trusted-extension native-loadable bundle generated under %s\n' "${target}"
}

main "$@"
