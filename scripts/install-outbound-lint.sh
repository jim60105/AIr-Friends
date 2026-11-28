#!/bin/sh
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
PATH=/usr/bin:/bin
export PATH

TARGET=/opt/air/outbound-lint
SCRIPT_FILES='
writing-style-guideline/scripts/lint.sh
chinese-content-writing-guideline/scripts/lint.sh
chinese-traditional-conversion/scripts/convert.py
'
DATA_FILES='
chinese-traditional-conversion/assets/char_map.json
chinese-traditional-conversion/assets/ambiguous_chars.json
chinese-traditional-conversion/assets/term_map.json
chinese-traditional-conversion/assets/naer_terms.json
'

die() {
  echo "install-outbound-lint: $*" >&2
  exit 1
}

if [ "$(id -u)" -ne 0 ]; then
  echo "install-outbound-lint: must run as root (native deployment provisioning)." >&2
  echo "Without host root, run the stock AIr-Friends application image instead;" >&2
  echo "it already contains this protected installation. See" >&2
  echo "docs/admin/deployment-modes.md for the rootless container setup." >&2
  exit 1
fi

[ $# -eq 1 ] || die "usage: sh scripts/install-outbound-lint.sh ABSOLUTE_RELEASE_CHECKOUT"
SOURCE=$1
case "$SOURCE" in
  /*) ;;
  *) die "the release checkout argument must be an absolute path" ;;
esac
[ -d "$SOURCE" ] || die "release checkout is not a directory: $SOURCE"

# Existing ancestors must be root-owned, non-symlinked directories that the
# runtime user cannot replace. Missing ancestors are provisioned below.
check_ancestor() {
  [ ! -L "$1" ] || die "unsafe symlinked ancestor: $1"
  [ -e "$1" ] || return 1
  [ -d "$1" ] || die "ancestor is not a directory: $1"
  owner=$(stat -c '%u' "$1")
  mode=$(stat -c '%a' "$1")
  [ "$owner" = 0 ] || die "ancestor is not root-owned: $1"
  [ $((0$mode & 022)) -eq 0 ] || die "ancestor is group/other writable: $1"
  return 0
}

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
  owner=$(stat -c '%u' "$TARGET")
  [ "$owner" = 0 ] || die "installation path is not root-owned: $TARGET"
fi

STAGING=''
OLD=''
LOCK=/opt/air/.outbound-lint.lock
cleanup() {
  if [ -n "$STAGING" ] && [ -d "$STAGING" ]; then
    rm -rf "$STAGING" || true
  fi
  if [ -n "$OLD" ] && [ -d "$OLD" ] && [ ! -e "$TARGET" ]; then
    if mv -T "$OLD" "$TARGET"; then
      OLD=''
    else
      echo "install-outbound-lint: previous installation remains at $OLD; restore it manually" >&2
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

echo "$SCRIPT_FILES" | while IFS= read -r file; do
  [ -n "$file" ] || continue
  src="$SOURCE/skills/$file"
  [ -f "$src" ] && [ ! -L "$src" ] || die "missing or unsafe release source: $src"
  install -m 0555 -o 0 -g 0 "$src" "$STAGING/$file"
done

echo "$DATA_FILES" | while IFS= read -r file; do
  [ -n "$file" ] || continue
  src="$SOURCE/skills/$file"
  [ -f "$src" ] && [ ! -L "$src" ] || die "missing or unsafe release source: $src"
  install -m 0444 -o 0 -g 0 "$src" "$STAGING/$file"
done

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
      echo "install-outbound-lint: restore failed; previous tree is at $OLD" >&2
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

echo "installed protected outbound-lint checkers at $TARGET"
echo "restart the service to load the new installation"
