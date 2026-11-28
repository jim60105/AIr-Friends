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
# Create the trusted, root-owned, read-only Bun config file used by the skill
# shebang (`--config=/opt/air/skill-bunfig.toml`). Idempotent: rerunning it
# leaves the same empty 0444 root-owned file in place.
#
# This host is unprivileged by design: when the script is not already root it
# refuses with the rootless-container instructions instead of elevating.
set -eu

readonly CONFIG_DIR=/opt/air
readonly CONFIG_FILE="$CONFIG_DIR/skill-bunfig.toml"

main() {
  if [ "$(id -u)" -ne 0 ]; then
    printf 'install-skill-bunfig: must run as root (this host is unprivileged by design).\n' >&2
    printf 'Run it inside a rootless container, e.g.:\n' >&2
    # shellcheck disable=SC2016 # printed for the operator, not expanded here
    printf '%s %s\n' \
      '  podman run --rm -v "$PWD:/src:Z" -w /src' \
      'docker.io/oven/bun:1.4.4-debian sh scripts/install-skill-bunfig.sh' >&2
    exit 1
  fi

  install -d -m 0755 -o root -g root "$CONFIG_DIR"
  install -m 0444 -o root -g root /dev/null "$CONFIG_FILE"
  stat -c '%U:%G %a %s' "$CONFIG_FILE"
}

main "$@"
