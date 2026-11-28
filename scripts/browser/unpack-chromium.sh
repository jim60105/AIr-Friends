#!/usr/bin/env bash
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
# Unpack the newest `@sparticuz/chromium` release into a single headless
# browser executable plus its license, for the container image build.
#
# Usage:
#   unpack-chromium.sh resolve --output <dir> [--build-identity <text>]
#   unpack-chromium.sh --release-json <file> --arch <amd64|arm64> \
#     --output <dir> --license-sha256 <hex> [--build-identity <text>]
#
# The two steps exist so the publishing credential is confined to metadata:
# `resolve` may present a token to the release API and runs no downloaded code.
# The unpack step downloads, digest-verifies, unpacks and EXECUTES the browser,
# so it REFUSES to run whenever a credential is in scope — a compromised
# upstream release could otherwise read the token out of the environment or the
# BuildKit secret mount.
#
# Browser freshness is intentional: the release is resolved at run time and no
# browser version is pinned. Integrity is still enforced — the pack is checked
# against the digest the release publishes for it, and the packaged license is
# checked against `--license-sha256` before either is installed.
#
# `--build-identity` is only echoed. It exists so an unchanged Dockerfile RUN
# re-executes (and re-resolves the release) whenever the image build identity
# changes, instead of silently reusing an older browser layer.
#
# The public release API allows only 60 anonymous requests per hour per IP, and
# shared CI egress exhausts it routinely (a 403 on the first request). `resolve`
# presents a bearer token when one is available: the BuildKit secret mounted at
# /run/secrets/github_token, or a GITHUB_TOKEN environment value. Anonymous
# access still works, so a local build needs no token.
#
# Credential handling: the token is never placed on a command line, is removed
# from this process's environment before any external command starts, and
# reaches curl only through a mode-0600 header file inside the mode-0700 work
# directory, which is deleted before any diagnostic runs and by the EXIT trap.

set -Eeuo pipefail

# Tracing is disabled before the first credential is read: `bash -x` would echo
# the expanded token, and the unpack guard itself inspects GITHUB_TOKEN.
set +x

readonly API_URL="https://api.github.com/repos/Sparticuz/chromium/releases/latest"
readonly RAW_URL="https://raw.githubusercontent.com/Sparticuz/chromium"

# `-q` must come first: it makes curl ignore a user `.curlrc`, which could
# otherwise inject tracing or rewrite the request. Redirects are followed only
# where they are expected (assets), never on the credentialed metadata call.
readonly CURL_ARGS=(
  -q --retry 10 --retry-delay 5 --retry-all-errors
  --retry-max-time 900 --connect-timeout 30 --max-time 900
)

readonly RED=$'\033[0;31m'
readonly RESET=$'\033[0m'

die() {
  echo "${RED}ERROR: $*${RESET}" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: unpack-chromium.sh resolve --output <dir> [--build-identity <text>]
       unpack-chromium.sh --release-json <file> --arch <amd64|arm64> \
         --output <dir> --license-sha256 <hex> [--build-identity <text>]
EOF
}

# Created by main() and read by the EXIT trap, so it may not be localized.
workdir=""

main() {
  local mode="unpack"
  local arch=""
  local output=""
  local license_sha256=""
  local build_identity=""
  local release_json=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
    resolve) mode="resolve" && shift ;;
    --arch) arch="${2:-}" && shift 2 ;;
    --output) output="${2:-}" && shift 2 ;;
    --license-sha256) license_sha256="${2:-}" && shift 2 ;;
    --build-identity) build_identity="${2:-}" && shift 2 ;;
    --release-json) release_json="${2:-}" && shift 2 ;;
    -h | --help) usage && exit 0 ;;
    *) die "unknown argument: $1" ;;
    esac
  done

  [[ -n $output ]] || die "--output is required"

  # Refuse before creating anything or starting any child process: this step runs
  # the downloaded browser, so no credential may be in scope at all.
  if [[ $mode != resolve ]] &&
    [[ -n ${GITHUB_TOKEN:-} || -e /run/secrets/github_token ]]; then
    die "the unpack step must never see a credential
Unset GITHUB_TOKEN and run 'resolve' as a separate step before unpacking."
  fi

  for tool in curl jq tar sha256sum bun; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is required but not installed"
  done

  workdir="$(mktemp -d)"
  trap 'rm -rf -- "$workdir"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  # ---------------------------------------------------------------------------
  # Resolve: authenticated metadata only, no downloaded code runs here.
  # ---------------------------------------------------------------------------

  if [[ $mode == resolve ]]; then
    # The explicit secret mount wins over an ambient variable, so an accidental
    # export can never silently substitute a different credential in CI.
    if [[ -r /run/secrets/github_token ]]; then
      github_token="$(< /run/secrets/github_token)"
    else
      github_token="${GITHUB_TOKEN:-}"
    fi
    # `readonly` keeps later commands from clobbering it.
    readonly github_token="${github_token//[[:space:]]/}"
    # Drop the ambient variable before the first external command, and make sure
    # this copy is never exported to a child either.
    unset GITHUB_TOKEN
    export -n github_token
    mkdir -p "$output"

    auth_args=()
    if [[ -n $github_token ]]; then
      # A space or newline inside the header value makes curl send a malformed
      # request; it is stripped above. The value is passed as a FILE so it never
      # appears in curl's argv (`/proc/<pid>/cmdline`) or in shell history.
      (
        umask 077
        printf 'Authorization: Bearer %s\n' "$github_token" >"$workdir/auth.hdr"
      )
      auth_args=(-H "@${workdir}/auth.hdr")
    fi

    echo "Resolving the latest Chromium release (build ${build_identity:-unknown})"
    if [[ -n $github_token ]]; then
      echo "Presenting a bearer token to the release API (authenticated quota)"
    fi
    # `--fail-with-body` keeps the retry loop for transport and HTTP errors while
    # still writing the response body and headers, so a failure can be explained.
    curl "${CURL_ARGS[@]}" "${auth_args[@]}" -sS --fail-with-body \
      -H "Accept: application/vnd.github+json" \
      -D "$workdir/headers" -o "$workdir/release.json" "$API_URL" || true
    rm -f "${workdir}/auth.hdr"

    status_line="$(grep -a '^HTTP/' "$workdir/headers" | tail -1 || true)"
    # Headers arrive CRLF-terminated with a trailing space after the status code;
    # word-splitting yields `HTTP/2` and the numeric status.
    read -r _ status _ <<< "${status_line//$'\r'/}"
    if [[ $status != "200" ]]; then
      {
        echo "${RED}ERROR: the release API answered ${status:-no-response}: ${API_URL}${RESET}"
        echo "Anonymous GitHub API calls are limited to 60 per hour per IP; pass a"
        echo "token as the github_token build secret (CI) or set GITHUB_TOKEN (local)."
        for header in x-ratelimit-limit x-ratelimit-remaining x-ratelimit-reset \
          retry-after x-github-request-id; do
          line="$(grep -a -i "^${header}:" "$workdir/headers" | tail -1 || true)"
          value="${line#*: }"
          value="${value%$'\r'}"
          if [[ -n $value ]]; then echo "${header}: ${value}"; fi
        done
      } >&2
      exit 1
    fi

    tag="$(jq -r '.tag_name // empty' "$workdir/release.json")"
    [[ -n $tag ]] || die "the release response carries no tag_name"
    install -m 0644 "$workdir/release.json" "$output/release.json"
    echo "Resolved Chromium release ${tag} -> ${output}/release.json"
    exit 0
  fi

  # ---------------------------------------------------------------------------
  # Unpack: anonymous download, digest verification, then the browser runs.
  # ---------------------------------------------------------------------------

  [[ -n $release_json ]] || die "--release-json is required (run 'resolve' first)"
  [[ -f $release_json ]] || die "the resolved release metadata is missing: ${release_json}"
  [[ -n $arch ]] || die "--arch is required"
  [[ -n $license_sha256 ]] || die "--license-sha256 is required"

  case "$arch" in
  amd64) asset_arch="x64" ;;
  arm64) asset_arch="arm64" ;;
  *) die "unsupported architecture: $arch" ;;
  esac

  tag="$(jq -r '.tag_name // empty' "$release_json")"
  [[ -n $tag ]] || die "the release metadata carries no tag_name"
  version="${tag#v}"
  major="${version%%.*}"
  asset="chromium-v${version}-pack.${asset_arch}.tar"

  asset_count="$(jq -r --arg name "$asset" \
    '[.assets[] | select(.name == $name)] | length' "$release_json")"
  [[ $asset_count == 1 ]] ||
    die "expected exactly one release asset named ${asset}, found ${asset_count}"

  asset_digest="$(jq -r --arg name "$asset" \
    '.assets[] | select(.name == $name) | .digest // empty' "$release_json")"
  asset_url="$(jq -r --arg name "$asset" \
    '.assets[] | select(.name == $name) | .browser_download_url' "$release_json")"
  [[ $asset_digest == sha256:* ]] || die "asset ${asset} carries no sha256 digest"
  [[ -n $asset_url ]] || die "asset ${asset} carries no download URL"

  echo "Downloading ${tag} asset ${asset}"
  curl "${CURL_ARGS[@]}" -fsSL "$asset_url" -o "$workdir/pack.tar"
  echo "${asset_digest#sha256:}  ${workdir}/pack.tar" | sha256sum -c -

  mkdir -p "$workdir/pack" "$output"
  tar -xf "$workdir/pack.tar" -C "$workdir/pack"
  [[ -f "$workdir/pack/chromium.br" ]] || die "the pack does not contain chromium.br"

  CHROMIUM_BR="$workdir/pack/chromium.br" CHROMIUM_OUT="$output/chromium" bun -e '
const fs = require("node:fs");
const z = require("node:zlib");
fs.writeFileSync(process.env.CHROMIUM_OUT, z.brotliDecompressSync(fs.readFileSync(process.env.CHROMIUM_BR)), {
  mode: 0o755,
});
'
  chmod 0755 "$output/chromium"

  reported_version="$("$output/chromium" --version)"
  echo "Headless browser ${tag}: ${reported_version}"
  [[ $reported_version == "Chromium ${major}."* ]] ||
    die "browser reports '${reported_version}', which does not match release ${tag}"

  curl "${CURL_ARGS[@]}" -fsSL "${RAW_URL}/${tag}/LICENSE" -o "$output/LICENSE"
  echo "${license_sha256}  ${output}/LICENSE" | sha256sum -c -
}

main "$@"
