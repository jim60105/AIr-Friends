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
# Install the protected outbound-lint built-ins for a native Linux deployment.
#
# The daemon executes these checkers only from /opt/air/outbound-lint, never
# from the agent-writable skill tree. Run this as root from a checkout of the
# matching release while the service is stopped, then restart the service:
#
#   sudo sh scripts/install-outbound-lint.sh "$PWD"
#
# The single argument is the absolute path of that release checkout, read only
# as a source. There is no destination override. A developer without host root
# can run the stock rootless container instead (see docs/extending/contributing.md).
#
# Preparation happens in a fresh root-only sibling directory. Only a complete
# tree is published; an incomplete run leaves any previous installation in
# place, and a failed publication restores it.
set -eu
export PATH=/usr/bin:/bin

readonly TARGET=/opt/air/outbound-lint
readonly LOCK=/opt/air/.outbound-lint.lock
readonly SCRIPT_FILES='
writing-style-guideline/scripts/lint.sh
chinese-content-writing-guideline/scripts/lint.sh
chinese-traditional-conversion/scripts/convert.py
'
readonly DATA_FILES='
chinese-traditional-conversion/assets/char_map.json
chinese-traditional-conversion/assets/ambiguous_chars.json
chinese-traditional-conversion/assets/term_map.json
chinese-traditional-conversion/assets/naer_terms.json
'

# Publication state shared with the EXIT trap, so neither may be localized.
STAGING=''
OLD=''

die() {
  printf 'install-outbound-lint: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [ -n "$STAGING" ] && [ -d "$STAGING" ]; then
    rm -rf "$STAGING" || true
  fi
  if [ -n "$OLD" ] && [ -d "$OLD" ] && [ ! -e "$TARGET" ]; then
    if mv -T "$OLD" "$TARGET"; then
      OLD=''
    else
      printf 'install-outbound-lint: previous installation remains at %s; restore it manually\n' \
        "$OLD" >&2
    fi
  fi
  if [ -d "$LOCK" ]; then
    rmdir "$LOCK" 2>/dev/null || true
  fi
}

on_signal() {
  cleanup
  exit 1
}

# Existing ancestors must be root-owned, non-symlinked directories that the
# runtime user cannot replace. Missing ancestors are provisioned by main().
check_ancestor() {
  [ ! -L "$1" ] || die "unsafe symlinked ancestor: $1"
  [ -e "$1" ] || return 1
  [ -d "$1" ] || die "ancestor is not a directory: $1"
  ancestor_owner=$(stat -c '%u' "$1")
  ancestor_mode=$(stat -c '%a' "$1")
  [ "$ancestor_owner" = 0 ] || die "ancestor is not root-owned: $1"
  [ $((0$ancestor_mode & 022)) -eq 0 ] || die "ancestor is group/other writable: $1"
  return 0
}

# install_files <mode> <newline-separated relative paths>
install_files() {
  install_mode="$1"
  install_list="$2"
  printf '%s\n' "$install_list" | while IFS= read -r install_file; do
    [ -n "$install_file" ] || continue
    install_src="$SOURCE/skills/$install_file"
    [ -f "$install_src" ] && [ ! -L "$install_src" ] ||
      die "missing or unsafe release source: $install_src"
    install -m "$install_mode" -o 0 -g 0 "$install_src" "$STAGING/$install_file"
  done
}

main() {
  if [ "$(id -u)" -ne 0 ]; then
    printf 'install-outbound-lint: must run as root (native deployment provisioning).\n' >&2
    printf 'Without host root, run the stock AIr-Friends application image instead;\n' >&2
    printf 'it already contains this protected installation. See\n' >&2
    printf 'docs/admin/deployment-modes.md for the rootless container setup.\n' >&2
    exit 1
  fi

  [ $# -eq 1 ] || die "usage: sh scripts/install-outbound-lint.sh ABSOLUTE_RELEASE_CHECKOUT"
  SOURCE=$1
  case "$SOURCE" in
    /*) ;;
    *) die "the release checkout argument must be an absolute path" ;;
  esac
  [ -d "$SOURCE" ] || die "release checkout is not a directory: $SOURCE"

  check_ancestor / || die "the filesystem root is writable by group or others"
  if ! check_ancestor /opt; then
    install -d -m 755 -o 0 -g 0 /opt
  fi
  if ! check_ancestor /opt/air; then
    install -d -m 755 -o 0 -g 0 /opt/air
  fi

  [ ! -L "$TARGET" ] || die "refusing to replace symlinked installation: $TARGET"
  if [ -e "$TARGET" ]; then
    [ -d "$TARGET" ] || die "installation path is not a directory: $TARGET"
    target_owner=$(stat -c '%u' "$TARGET")
    [ "$target_owner" = 0 ] || die "installation path is not root-owned: $TARGET"
  fi

  trap cleanup EXIT
  trap on_signal HUP INT TERM

  if ! mkdir -m 700 "$LOCK" 2>/dev/null; then
    die "another installation is running or left a lock: $LOCK"
  fi

  STAGING=$(mktemp -d /opt/air/.outbound-lint.XXXXXX)
  [ -d "$STAGING" ] || die "could not create a root-only staging directory"
  chmod 700 "$STAGING"

  install -d -m 755 -o 0 -g 0 \
    "$STAGING/writing-style-guideline" \
    "$STAGING/writing-style-guideline/scripts" \
    "$STAGING/chinese-content-writing-guideline" \
    "$STAGING/chinese-content-writing-guideline/scripts" \
    "$STAGING/chinese-traditional-conversion" \
    "$STAGING/chinese-traditional-conversion/scripts" \
    "$STAGING/chinese-traditional-conversion/assets"

  install_files 0555 "$SCRIPT_FILES"
  install_files 0444 "$DATA_FILES"

  # Publish the complete tree. The service must already be stopped so no check
  # can read the old tree after it is moved aside. The completed staging root is
  # made traversable for the runtime user only now, while it is still private.
  chmod 755 "$STAGING"
  if [ -e "$TARGET" ]; then
    OLD="$TARGET.old.$$"
    [ ! -e "$OLD" ] && [ ! -L "$OLD" ] ||
      die "refusing to overwrite a leftover publication directory: $OLD"
    mv -T "$TARGET" "$OLD" || die "could not move the previous installation aside"
  fi
  if ! mv -T "$STAGING" "$TARGET"; then
    if [ -n "$OLD" ]; then
      if mv -T "$OLD" "$TARGET"; then
        OLD=''
      else
        printf 'install-outbound-lint: restore failed; previous tree is at %s\n' "$OLD" >&2
      fi
    fi
    die "could not publish the complete installation"
  fi
  STAGING=''

  if [ -n "$OLD" ]; then
    rm -rf -- "$OLD" ||
      die "published successfully but could not remove the previous installation: $OLD"
    OLD=''
  fi

  printf 'installed protected outbound-lint checkers at %s\n' "$TARGET"
  printf 'restart the service to load the new installation\n'
}

main "$@"
