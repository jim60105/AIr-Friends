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
# scripts/probe-sandbox-caps.sh
#
# Functional probe for the agent-sandbox capabilities F12 (filesystem confinement) and F14
# (network-namespace isolation) depend on. Run it INSIDE the container to see whether the
# runtime grants the namespace privileges the agent needs, mirroring the checks the daemon
# performs at spawn time (src/acp/sandbox-capabilities.ts).
#
# Usage (mirror the OpenShift restricted-v2 posture that compose.yml uses by default):
#   podman run --rm --user 1000:0 --cap-drop=ALL --security-opt no-new-privileges \
#     air-friends:dev scripts/probe-sandbox-caps.sh
#
# A hardened node that disables unprivileged user namespaces (sysctl
# user.max_user_namespaces=0) will FAIL every probe below; the daemon then fails closed
# rather than spawning the agent unconfined / with open egress.

# No `-e`: every probe is expected to fail on some nodes, and that failure is
# the result being reported rather than a reason to abort.
set -u

ok() { printf '  OK    %s\n' "$1"; }
fail() { printf '  FAIL  %s\n' "$1"; }

main() {
  printf 'kernel: %s\n' "$(uname -r)"
  printf '\n'

  printf '[F14] network-namespace isolation (userns-first)\n'
  if unshare --user --map-root --net true 2>/dev/null; then
    ok "unshare --user --map-root --net"
  else
    fail "unshare --user --map-root --net"
  fi

  printf '[F14] bare unshare --net (expected to FAIL in a non-root container)\n'
  if unshare --net true 2>/dev/null; then
    ok "unshare --net (unexpectedly permitted)"
  else
    fail "unshare --net (expected — needs CAP_SYS_ADMIN in current userns)"
  fi

  printf '[F12] filesystem confinement (bubblewrap)\n'
  if command -v bwrap >/dev/null 2>&1; then
    if bwrap --unshare-user --unshare-pid --proc /proc --dev /dev --ro-bind / / true 2>/dev/null; then
      ok "bwrap mount-namespace confinement"
    else
      fail "bwrap mount-namespace confinement"
    fi
  else
    fail "bwrap not installed"
  fi

  printf '\n'
  printf 'Interpretation:\n'
  printf '  - Both [F14] userns-first AND [F12] bwrap OK  -> confinement + isolation available.\n'
  printf '  - Both FAIL                                    -> unprivileged user namespaces are\n'
  printf '    disabled on this node; the daemon will fail closed. Enable them, or set\n'
  printf '    agent.sandbox.filesystemConfinement:false / agent.sandbox.unrestrictedEgress:true\n'
  printf '    to accept the risk explicitly.\n'
}

main "$@"
