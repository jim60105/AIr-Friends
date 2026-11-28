# syntax=docker/dockerfile:1
# Target platform must be declared before stages for --platform support
ARG BUILDPLATFORM
ARG UID=1000
ARG VERSION=EDGE
ARG RELEASE=0

########################################
# Base stage
# Official Bun Debian image (`oven/bun:1.4.4-debian`), pinned by digest; the
# application runtime base. 1.4.2 is not usable: a GC during `spawnSync` drops
# the child-exit event (oven-sh/bun#47257), which hangs `bun test --isolate` in
# the image smoke run. Never pin the base below 1.4.4.
########################################
FROM docker.io/oven/bun@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS base

# The base image already ships a `bun` account at UID 1000 (gid 1000) and runs
# as root until switched, so no `useradd` runs anywhere in this file. `USER
# $UID` selects that account numerically, and the final stage points HOME at
# /home/air, which it creates owned by $UID:0.

# RUN mount cache for multi-arch: https://github.com/docker/buildx/issues/549#issuecomment-1788297892
ARG TARGETARCH
ARG TARGETVARIANT

RUN --mount=type=cache,id=apt-$TARGETARCH$TARGETVARIANT,sharing=locked,target=/var/cache/apt \
    --mount=type=cache,id=aptlists-$TARGETARCH$TARGETVARIANT,sharing=locked,target=/var/lib/apt/lists \
    apt-get update && apt-get install -y --no-install-recommends \
    git \
    curl wget ca-certificates \
    build-essential ripgrep jq moreutils strace \
    zip file tree bc xz-utils \
    python3 python3-pip python-is-python3 \
    ffmpeg 7zip poppler-utils imagemagick exiftool \
     util-linux bubblewrap \
     procps \
     pandoc

# Node.js runtime for the two `npx`/`npm` consumers in this image: the daemon's
# external-skill installer (`src/core/skill-installer.ts`, External Skill
# Auto-Installation) and the build-time `npm install -g agent-browser` step
# below.
#
# Installed from the OFFICIAL Node.js tarball with per-arch SHA-256 verification
# instead of the base distribution's `nodejs`/`npm` packages. On Debian 13 those
# resolve to Node 20.19.2, which is too old for both consumers:
#   - the `skills` CLI the installer drives declares `engines.node >= 22.20.0`
#     and imports `glob` from `node:fs/promises` (exported only from Node 22),
#     so every configured external skill died at import with
#       SyntaxError: The requested module 'fs/promises' does not provide an export named 'glob'
#   - the global `agent-browser` package declares `engines.node >= 24.0.0`
# The pinned LTS line (24.x, Active LTS) satisfies every Node consumer here, and
# the tarball install keeps the swap off the moving Debian package. The verified
# digest is fail-closed: a moved upstream tarball aborts the build before install.
# Bump deliberately and recompute BOTH digests against the real assets; verify with:
#   curl -fsSL https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz | sha256sum
ARG NODE_VERSION=24.22.0
ARG NODE_SHA256_X64=cc2f601cee82d9a5a233302fe307abc600727035fd7d2c3a3571755989e95008
ARG NODE_SHA256_ARM64=fef00bb4d36e1c50104a9775a10359beee98f162b4104dd12472c75065c6a143
# Map Docker TARGETARCH to Node.js naming convention
# TARGETARCH: amd64 -> x64, arm64 -> arm64
RUN case "${TARGETARCH}" in \
      amd64) NODE_ARCH="x64"; NODE_SHA256="${NODE_SHA256_X64}" ;; \
      arm64) NODE_ARCH="arm64"; NODE_SHA256="${NODE_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" && exit 1 ;; \
    esac && \
    curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 900 --connect-timeout 30 --max-time 900 \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
    -o /tmp/node.tar.xz && \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner && \
    rm -f /tmp/node.tar.xz && \
    node --version && npm --version

########################################
# Headless browser unpack stage
########################################
# The browser that `agent-browser` drives is resolved from the LATEST
# `@sparticuz/chromium` release on every build: browser freshness is
# intentional, so nothing here is version-pinned. The release pack embeds its
# version in the asset name, so the tag is resolved first; the pack is then
# verified against the digest the release publishes before it is unpacked.
FROM base AS chromium-unpacker

ARG TARGETARCH
ARG VERSION
ARG RELEASE

# Content pin for the packaged MIT license: the browser floats, the license
# text does not.
ARG CHROMIUM_LICENSE_SHA256=3569040c1b042820ece7d85760a7f12b4ce8e66fa5b10f44252a923a46af5e2b

COPY --link --chown=0:0 --chmod=0755 scripts/browser/ /scripts/browser/

# The release metadata is resolved in its OWN layer so the publishing token is
# confined to a step that runs no downloaded code: the unpack step below
# downloads, digest-verifies and EXECUTES the browser, so a token there would be
# readable by an upstream binary. The mount is optional, so a token-less local
# build still resolves through the anonymous quota.
#
# `--build-identity` invalidates these layers for every real image build (CI
# varies `RELEASE`), so the release is re-resolved instead of reusing an older
# browser layer. A local rebuild that wants a newer browser must pass a
# changing `RELEASE` or bypass the cache for this stage.
RUN --mount=type=secret,id=github_token,required=false \
    /scripts/browser/unpack-chromium.sh resolve \
      --build-identity "${VERSION:-EDGE}-${RELEASE:-0}" \
      --output /chromium-meta

RUN /scripts/browser/unpack-chromium.sh \
      --release-json /chromium-meta/release.json \
      --arch "${TARGETARCH}" \
      --license-sha256 "${CHROMIUM_LICENSE_SHA256}" \
      --build-identity "${VERSION:-EDGE}-${RELEASE:-0}" \
      --output /chromium

########################################
# Opencode unpack stage
########################################
FROM base AS opencode-unpacker

ARG TARGETARCH

# Pinned OpenCode version and per-arch SHA-256 checksums (Design Decision 4).
# The ACP permission request shape changed in v1.17.13; tracking `releases/latest`
# silently broke the permission gate when OpenCode upgraded. Bump deliberately and
# re-verify the request shape + checksums. Verify with:
#   curl -fsSL https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${OC_ARCH}.tar.gz | sha256sum
ARG OPENCODE_VERSION=1.18.21
ARG OPENCODE_SHA256_X64=d910c3ed7613bb5791a328904615d41cc25b7d3a6b470e3199ab0426a995b38a
ARG OPENCODE_SHA256_ARM64=d30d2cba74617f4e7b96e25563c9572ffe453f9eae70fc0df16286813537ee72

WORKDIR /opencode

# Map Docker TARGETARCH to OpenCode CLI naming convention
# TARGETARCH: amd64 -> x64, arm64 -> arm64
RUN case "${TARGETARCH}" in \
      amd64) OC_ARCH="x64"; OC_SHA256="${OPENCODE_SHA256_X64}" ;; \
      arm64) OC_ARCH="arm64"; OC_SHA256="${OPENCODE_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" && exit 1 ;; \
    esac && \
    curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 900 --connect-timeout 30 --max-time 900 \
    "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${OC_ARCH}.tar.gz" \
    -o /tmp/opencode.tar.gz && \
    echo "${OC_SHA256}  /tmp/opencode.tar.gz" | sha256sum -c - && \
    tar -xzf /tmp/opencode.tar.gz -C /opencode && \
    rm -f /tmp/opencode.tar.gz

########################################
# Production dependency stage
# Frozen production install, consumed by the runtime image
########################################
FROM base AS deps

WORKDIR /app

# The jieba native binding is a production dependency (`@node-rs/jieba` in
# package.json), so the runtime image gets it from this tree. A lock mismatch
# fails the build here instead of resolving a different graph later.
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile --production

########################################
# Build stage
# Frozen full install plus sources, used to bundle the OMP extension and to
# prepare the OMP native cache. Never published as the runtime image.
########################################
FROM base AS build

WORKDIR /app

COPY package.json bun.lock bunfig.toml tsconfig.json ./
RUN bun install --frozen-lockfile

COPY src/ ./src/
COPY assets/ ./assets/

# Owned-tree build scripts (root-owned read-only; never in the runtime image).
# They stay a SIBLING of `src/` because `bundle-extension.ts` and
# `bundle-declaration.ts` import `../../src/...`, and module specifiers resolve
# against the importing file's own URL — a relocated copy looks for `/opt/src`
# and the build fails. Copied AFTER the dependency install so editing a packaging
# script cannot invalidate the cached dependency layer. `bun build` uses the
# `bun.lock`-installed `node_modules` above and fetches no build backend.
COPY --link --chown=0:0 --chmod=0755 scripts/omp/ ./scripts/omp/

########################################
# OMP unpack stage
# Official `omp` executable + notices, pinned by exact tag + per-arch SHA-256,
# mirroring the opencode-unpacker pattern (design §12, docs/agent/acp-engine.md).
########################################
FROM base AS omp-unpacker

ARG TARGETARCH

# Pinned OMP version and per-arch SHA-256 checksums. The ACP contract shape the
# adapter consumes is pinned to v18.6.1; tracking a moving tag would let an
# upstream release silently change it. Bump deliberately and recompute ALL four
# digests (executable x64/arm64 + LICENSE + THIRD-PARTY-NOTICES) against the
# real assets before merging. The digests below are transcribed from the
# approved design table; this change performs NO download — the first real-asset
# verification is the user-owned image build (design §15), where a mismatch
# fails the build closed at the checksum step (never installs). Verify with:
#   curl -fsSL https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/omp-linux-${OMP_ARCH} | sha256sum
ARG OMP_VERSION=18.6.1
ARG OMP_SHA256_X64=c92a6846d02984e84f07c6362d18add3783f528f494ffcf1e0f26e594f327463
ARG OMP_SHA256_ARM64=cb7815330bb117877e4e133562ea82e3001ee470e47393552507b5a7f0407f4a
# Official release notices from the SAME exact tag, verified before install and
# installed under /licenses/omp/ (new subdir; the project's own /licenses/LICENSE
# is untouched).
ARG OMP_LICENSE_SHA256=16c45f9d667442781f03fa198914cc39abcaa48ec5ed8f644643e554ca2fbf63
ARG OMP_NOTICES_SHA256=d0c2e7c05bb4d755044b13fa560be58d01ab7c980b87892400a979397e569a8b

WORKDIR /omp

# Map Docker TARGETARCH to OMP asset naming convention
# TARGETARCH: amd64 -> x64, arm64 -> arm64 (anything else fails the build naming it)
RUN case "${TARGETARCH}" in \
      amd64) OMP_ARCH="x64"; OMP_SHA256="${OMP_SHA256_X64}" ;; \
      arm64) OMP_ARCH="arm64"; OMP_SHA256="${OMP_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" && exit 1 ;; \
    esac && \
    mkdir -p /omp/out /omp/licenses && \
    # Deterministic release-download URLs for the exact tag: v18.6.1 publishes
    # plain `omp-linux-x64` / `omp-linux-arm64`, LICENSE and
    # THIRD-PARTY-NOTICES.txt names. This host is not the rate-limited
    # api.github.com endpoint, so the build does not depend on an
    # unauthenticated release-listing request. The pinned digests remain the
    # fail-closed content check: a moved or tampered asset fails sha256sum.
    asset_url="https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/omp-linux-${OMP_ARCH}" && \
    license_url="https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/LICENSE" && \
    notices_url="https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/THIRD-PARTY-NOTICES.txt" && \
    echo "downloading pinned OMP executable: ${asset_url}" && \
    curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 900 --connect-timeout 30 --max-time 900 \
      "${asset_url}" -o /tmp/omp.bin && \
    curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 900 --connect-timeout 30 --max-time 900 \
      "${license_url}" -o /tmp/LICENSE && \
    curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 900 --connect-timeout 30 --max-time 900 \
      "${notices_url}" -o /tmp/THIRD-PARTY-NOTICES.txt && \
    # Fail closed: every checksum verifies BEFORE any install/COPY consumption.
    echo "${OMP_SHA256}  /tmp/omp.bin" | sha256sum -c - && \
    echo "${OMP_LICENSE_SHA256}  /tmp/LICENSE" | sha256sum -c - && \
    echo "${OMP_NOTICES_SHA256}  /tmp/THIRD-PARTY-NOTICES.txt" | sha256sum -c - && \
    # The next step RUNS this executable in-stage (the native-runtime preparation drives a
    # real, bounded `omp acp` initialize against it), but the download arrives mode 0644 and
    # `mv` preserves that mode. The final stage's `COPY --chmod=775` is what the DEPLOYED
    # runtime gets; this bit is what makes the in-stage preparation possible at all. Placed
    # after the checksum line above so unverified bytes are never marked executable.
    chmod 755 /tmp/omp.bin && \
    mv /tmp/omp.bin /omp/out/omp && \
    mv /tmp/LICENSE /omp/licenses/LICENSE && \
    mv /tmp/THIRD-PARTY-NOTICES.txt /omp/licenses/THIRD-PARTY-NOTICES.txt

# Prepare the ONE shared OMP native runtime payload from the SAME checksum-verified
# executable (design D1; `bun run prepare:omp-natives` is the same entry) and publish it
# at the image layout the launch resolver reads (`src/utils/omp-native-cache.ts`).
# Ordered AFTER the checksum step above and handed that stage's OMP_SHA256 explicitly, so
# the executable pin and the cache identity cannot drift. The entry runs the pinned
# executable's real, bounded ACP initialization in a throwaway HOME/cwd/XDG and publishes
# ONLY the native subtree plus its sidecar manifest — probe databases, HOME and sessions are
# discarded. The `--mount` reuses the build stage's root-owned copy of the committed entry
# and its sources, whose `node_modules` is the product of `bun install --frozen-lockfile`,
# so the mount stays read-only and lock drift fails at that install layer. The Bun runtime
# is already part of the base image, so no JavaScript runtime is installed by this step.
# A separate layer keeps preparation re-runnable without touching the verified
# executable/notices install above, and any change to the entry or its sources invalidates
# exactly this layer. Packaged as root here; the final stage installs the result under the
# ordinary $UID:0 + 775 convention.
RUN --mount=type=bind,from=build,src=/app,target=/build-src \
    case "${TARGETARCH}" in \
      amd64) OMP_PLATFORM="linux-x64"; OMP_SHA256="${OMP_SHA256_X64}" ;; \
      arm64) OMP_PLATFORM="linux-arm64"; OMP_SHA256="${OMP_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" && exit 1 ;; \
    esac && \
    bun run --no-env-file \
    /build-src/scripts/omp/prepare-native-cache.ts \
    --executable /omp/out/omp \
    --cache-root /opt/air/omp/native-cache \
    --platform "${OMP_PLATFORM}" \
    --executable-sha256 "${OMP_SHA256}" && \
    # Fail closed on the published layout the launch resolver expects: exactly this
    # platform's payload directory plus its sidecar manifest.
    test -f "/opt/air/omp/native-cache/${OMP_PLATFORM}/native-manifest.json" && \
    test -d "/opt/air/omp/native-cache/${OMP_PLATFORM}/natives/${OMP_VERSION}"

########################################
# Final stage
########################################
FROM base AS final

# RUN mount cache for multi-arch: https://github.com/docker/buildx/issues/549#issuecomment-1788297892
ARG BUILDPLATFORM
ARG TARGETARCH
ARG TARGETVARIANT

ARG UID

ARG NODE_ENV=production
ENV NODE_ENV=$NODE_ENV

# Copy license file (OpenShift Policy)
COPY --link --chown=$UID:0 --chmod=775 LICENSE /licenses/LICENSE

# Get Dumb Init
# Pinned release + per-arch SHA-256, verified BEFORE install exactly like the
# OpenCode and OMP assets: this binary is PID 1 for every container start, so a
# moved upstream tag or a tampered download must fail the build instead of
# shipping. Bump deliberately and recompute BOTH digests; verify with:
#   curl -fsSL "https://github.com/Yelp/dumb-init/releases/download/v${DUMBINIT_VERSION}/dumb-init_${DUMBINIT_VERSION}_${DUMBINIT_ARCH}" | sha256sum
ARG DUMBINIT_VERSION=1.2.5
ARG DUMBINIT_SHA256_X64=e874b55f3279ca41415d290c512a7ba9d08f98041b28ae7c2acb19a545f1c4df
ARG DUMBINIT_SHA256_ARM64=b7d648f97154a99c539b63c55979cd29f005f88430fb383007fe3458340b795e
# Map Docker TARGETARCH to dumb-init naming convention
# TARGETARCH: amd64 -> x86_64, arm64 -> aarch64
RUN case "${TARGETARCH}" in \
      amd64) DUMBINIT_ARCH="x86_64"; DUMBINIT_SHA256="${DUMBINIT_SHA256_X64}" ;; \
      arm64) DUMBINIT_ARCH="aarch64"; DUMBINIT_SHA256="${DUMBINIT_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" && exit 1 ;; \
    esac && \
    curl -fsSL --retry 10 --retry-delay 5 --retry-all-errors --retry-max-time 900 --connect-timeout 30 --max-time 900 \
    "https://github.com/Yelp/dumb-init/releases/download/v${DUMBINIT_VERSION}/dumb-init_${DUMBINIT_VERSION}_${DUMBINIT_ARCH}" \
    -o /usr/local/bin/dumb-init && \
    echo "${DUMBINIT_SHA256}  /usr/local/bin/dumb-init" | sha256sum -c - && \
    chmod 755 /usr/local/bin/dumb-init && \
    chown $UID:0 /usr/local/bin/dumb-init

# Copy the frozen production dependency tree from the deps stage. Bun resolves
# every runtime import from this tree; there is no separate module cache.
COPY --link --chown=$UID:0 --chmod=775 --from=deps /app/node_modules /app/node_modules

# Get agent-browser
RUN npm install -g agent-browser && \
    npm cache clean --force

# Headless browser OS dependencies. Explicit and minimal: the packaged binary
# links `libnss3`/`libnspr4`/`libexpat1` directly and needs fontconfig plus
# freetype for text rendering, while the font packages preserve the coverage
# the previous browser-testing framework's resolved layer supplied (including
# the CJK family used by screenshots). No framework resolves this list.
RUN --mount=type=cache,id=apt-$TARGETARCH$TARGETVARIANT,sharing=locked,target=/var/cache/apt \
    --mount=type=cache,id=aptlists-$TARGETARCH$TARGETVARIANT,sharing=locked,target=/var/lib/apt/lists \
    apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libnspr4 libexpat1 libfontconfig1 libfreetype6 \
    fonts-liberation fonts-unifont fonts-noto-color-emoji \
    fonts-wqy-zenhei fonts-ipafont-gothic fonts-tlwg-loma-otf fonts-freefont-ttf

# Install the packaged headless browser. `agent-browser` resolves it through
# its own discovery order (install cache, then system PATH), which is why the
# contracted name is `chromium` in the already read-only `/usr/local/bin`.
COPY --link --chown=$UID:0 --chmod=775 --from=chromium-unpacker /chromium/chromium /usr/local/bin/chromium
COPY --link --chown=$UID:0 --chmod=775 --from=chromium-unpacker /chromium/LICENSE /licenses/chromium/LICENSE

# Copy Agents CLI binary
COPY --link --chown=$UID:0 --chmod=775 --from=opencode-unpacker /opencode/opencode /usr/local/bin/opencode

# Copy the official OMP executable, following the same $UID:0 + 775 install
# convention as the OpenCode binary above. The runtime needs the exec bit; the
# install location is a deployment path, not an ownership authority.
# No-new-Bun rule: the official executable is self-contained; no OMP step
# installs a JavaScript/Bun runtime or speculative helper packages (the pinned
# Bun base is the image's only such dependency and is not modified by these
# steps).
COPY --link --chown=$UID:0 --chmod=775 --from=omp-unpacker /omp/out/omp /usr/local/bin/omp

# Copy official OMP notices (checksum-verified in the unpacker stage above)
# under the image's third-party license location, following the normal
# $UID:0 + 775 license-packaging convention used for the project LICENSE.
COPY --link --chown=$UID:0 --chmod=775 --from=omp-unpacker /omp/licenses/LICENSE /licenses/omp/LICENSE
COPY --link --chown=$UID:0 --chmod=775 --from=omp-unpacker /omp/licenses/THIRD-PARTY-NOTICES.txt /licenses/omp/THIRD-PARTY-NOTICES.txt

# Copy the prepared shared native runtime payload (extracted by the pinned, checksum-
# verified executable in the unpacker stage above) to the same absolute image path the
# launch resolver reads (`src/utils/omp-native-cache.ts`), under the ordinary $UID:0 + 775
# install convention. Exactly ONE `{platform}` subtree is present, because the unpacker
# stage prepared only its own target platform: the executable, LICENSE and
# THIRD-PARTY-NOTICES installs above are unchanged.
COPY --link --chown=$UID:0 --chmod=775 --from=omp-unpacker /opt/air/omp/native-cache /opt/air/omp/native-cache

# Copy OpenCode configuration
COPY --link --chown=$UID:0 --chmod=775 agent-config/opencode.json /home/air/.config/opencode/opencode.json

# Authored deny-all OpenCode intent profile (`email-opencode-intent-profile`).
# Installed at its OWN deployment path instead of beside the deployed global
# configuration above: the engine merges every document in that directory, so a
# second file there would silently change ORDINARY launches. The profile's
# factory resolves exactly this installed path (falling back to the
# development-tree spelling outside an image) and injects the document through
# OPENCODE_CONFIG_CONTENT. The ordinary configuration above stays
# byte-identical; directory modes are prepared in the post-COPY directory step
# below, like every other linked copy in this stage.
COPY --link --chown=$UID:0 --chmod=775 agent-config/email-intent-opencode.json /opt/air/opencode/config/email-intent-opencode.json

# Authored native OMP model configuration. Native OMP reads `models.yml` from
# `getAgentDir()/models.yml` (config HOME), so the authored provider header is
# installed at the NATIVE config path instead of a second overlay tree,
# following the project's ordinary $UID:0 + 775 install convention.
COPY --link --chown=$UID:0 --chmod=775 agent-config/omp/models.yml /home/air/.omp/agent/models.yml

# Copy application files
# `tsconfig.json` carries the path aliases (`@utils/*`, `@acp/*`, …) Bun resolves
# at run time; `bunfig.toml` holds the registry scope and test-root settings.
COPY --link --chown=$UID:0 --chmod=775 package.json bun.lock bunfig.toml tsconfig.json /app/
COPY --link --chown=$UID:0 --chmod=775 config.example.yaml /app/config.yaml
COPY --link --chown=$UID:0 --chmod=775 src/ /app/src/
COPY --link --chown=$UID:0 --chmod=775 assets/ /app/assets/
# Copy default prompts (can be overridden by mounting custom prompts to /app/prompts)
COPY --link --chown=$UID:0 --chmod=775 prompts/ /app/prompts/

# Copy skills to ~/.agents/skills/ for personal skills
COPY --link --chown=$UID:0 --chmod=775 skills/ /home/air/.agents/skills/

# The COPY above is the image's ONLY skill tree (`collapse-skill-packaging-to-
# one-tree`): both agent types resolve that one path through `AGENT_SKILLS_DIR`
# and external runtime installs publish into it, so no second, separately
# staged skill root is installed anywhere.

# Protected outbound-lint installation. These bytes come from the tracked
# sources above, but the daemon executes them only from this root-owned path;
# the agent-writable skill tree is never an authority. File modes are fixed in
# the post-COPY directory step below, after every linked copy in this stage.
COPY --link --chown=0:0 --chmod=0555 \
    skills/writing-style-guideline/scripts/lint.sh \
    /opt/air/outbound-lint/writing-style-guideline/scripts/lint.sh
COPY --link --chown=0:0 --chmod=0555 \
    skills/chinese-content-writing-guideline/scripts/lint.sh \
    /opt/air/outbound-lint/chinese-content-writing-guideline/scripts/lint.sh
COPY --link --chown=0:0 --chmod=0555 \
    skills/chinese-traditional-conversion/scripts/convert.py \
    /opt/air/outbound-lint/chinese-traditional-conversion/scripts/convert.py
COPY --link --chown=0:0 --chmod=0444 \
    skills/chinese-traditional-conversion/assets/char_map.json \
    skills/chinese-traditional-conversion/assets/ambiguous_chars.json \
    skills/chinese-traditional-conversion/assets/term_map.json \
    skills/chinese-traditional-conversion/assets/naer_terms.json \
    /opt/air/outbound-lint/chinese-traditional-conversion/assets/

# Authored OMP mode settings and prompt artifact, installed at the stable
# /opt/air/omp deployment paths under the project's ordinary $UID:0 + 775
# convention (the same convention as agent-config/opencode.json). Directory
# modes are prepared in the post-COPY directory step below: a `COPY --link`
# lands as an independent layer that recreates its destination's parent
# directories, so preparing them here would be discarded.
# Content-faithful install: the settings/prompt content lands byte-identical
# from these authored paths; the extension-tree step below installs the
# GENERATED native-loadable bundle — a deterministic transformation of
# canonical source plus frozen-lock dependencies (package-bun-compatible-
# omp-extension). No independently edited or augmented content exists either
# way, and the build synthesizes or rewrites no OMP YAML.
COPY --link --chown=$UID:0 --chmod=775 agent-config/omp/restricted.yml /opt/air/omp/config/restricted.yml
COPY --link --chown=$UID:0 --chmod=775 agent-config/omp/native-yolo.yml /opt/air/omp/config/native-yolo.yml
# INTERNAL email-intent profile settings (`email-omp-intent-profile`): the
# authored DENY-ALL native document the intent launch selects with `--config`.
# It lands beside the two ordinary mode documents, never in the native config
# home (`~/.omp/agent`), so no ordinary launch ever discovers it.
COPY --link --chown=$UID:0 --chmod=775 agent-config/omp/email-intent.yml /opt/air/omp/config/email-intent.yml
# Row-8 prompt mapping: the SYSTEM.md prompt artifact installs under its
# contracted name; operator prompt mounts keep their existing semantics and
# are never relocated (src/utils/omp-paths.ts resolveOmpSystemPromptPath).
COPY --link --chown=$UID:0 --chmod=775 prompts/system_prompt_override.md /opt/air/omp/prompt/SYSTEM.md

# Trusted-extension tree: build the native-loadable ESM bundle (the single
# generated index.js) from the committed canonical sources and frozen lock and
# install it at the stable extension path. Runs as ROOT (before USER $UID)
# reading the root-owned build-stage copy of the committed sources (/build-src
# — a bind mount of the build stage's /app, NOT the agent-writable /app/src 775
# copy), so nothing consumed into the tree comes from agent-modifiable bytes
# during the build. The bundler verifies `/build-src/bun.lock` and
# `/build-src/node_modules` exist, which the build stage produced with
# `bun install --frozen-lockfile`.
RUN --mount=type=bind,from=build,src=/app,target=/build-src \
    /build-src/scripts/omp/bundle-omp-extension.sh /build-src /opt/air/omp/extension

# Set up directories with proper permissions.
# OpenShift compatibility: root group (GID 0) for arbitrary UID support.
#
# THIS RUN MUST FOLLOW EVERY `COPY --link` IN THIS STAGE. A linked copy lands as
# an independent layer that re-creates the destination's PARENT directories as
# plain 0755 entries owned by that copy's `--chown`, discarding modes prepared
# earlier — verified under rootless podman, where /app and /home/air came back
# 0755 while the non-parent /app/data kept 0775. A linked copy
# added after this RUN silently resets /app to 0755 again.
# Deliberately NOT declared here, and therefore left at 0755: /home/air/.config
# (the 775 entry below is its `opencode` child) and /home/air/.agents /
# /home/air/.agents/skills (the packaged personal-skill tree).
RUN install -d -m 775 -o $UID -g 0 /app && \
    install -d -m 775 -o $UID -g 0 /app/data && \
    install -d -m 775 -o $UID -g 0 /licenses && \
    install -d -m 775 -o $UID -g 0 /licenses/omp && \
    install -d -m 775 -o $UID -g 0 /licenses/chromium && \
    install -d -m 775 -o $UID -g 0 /home/air/ && \
    # Native OMP config HOME (`~/.omp/agent`): holds the authored models.yml
    # installed above and the native auth/session side files.
    install -d -m 775 -o $UID -g 0 /home/air/.omp/agent && \
    install -d -m 775 -o $UID -g 0 /home/air/.local && \
    install -d -m 775 -o $UID -g 0 /home/air/.local/bin && \
    install -d -m 775 -o $UID -g 0 /home/air/.local/share/opencode && \
    install -d -m 775 -o $UID -g 0 /home/air/.config/opencode && \
    # OpenCode intent-profile deployment tree (`email-opencode-intent-profile`):
    # holds the authored deny-all document installed above and nothing else.
    install -d -m 775 -o $UID -g 0 /opt/air/opencode && \
    install -d -m 775 -o $UID -g 0 /opt/air/opencode/config && \
    install -d -m 775 -o $UID -g 0 /home/air/.cache && \
    install -d -m 775 -o $UID -g 0 /home/air/.agent-browser && \
    # OMP artifact destinations (mode settings, prompt artifact, generated
    # extension bundle, prepared shared native cache). Prepared AFTER every
    # linked copy above — including the FILES in them, which is why the
    # generated tree is re-owned and re-moded here: the build-time bundler and
    # the native-cache preparation run as root while the deployment convention
    # is $UID:0 + 775. Only these named paths get 775; the `/opt` and
    # `/opt/air` ancestors are created by the linked copies as $UID:0 0755 and
    # are set back to root-owned 0755 by the final two commands of this RUN.
    install -d -m 775 -o $UID -g 0 /opt/air/omp && \
    install -d -m 775 -o $UID -g 0 /opt/air/omp/config && \
    install -d -m 775 -o $UID -g 0 /opt/air/omp/prompt && \
    install -d -m 775 -o $UID -g 0 /opt/air/omp/extension && \
    install -d -m 775 -o $UID -g 0 /opt/air/omp/native-cache && \
    chown -R $UID:0 /opt/air/omp && \
    find /opt/air/omp -type d -exec chmod 775 {} + && \
    find /opt/air/omp -type f -exec chmod 775 {} + && \
    # Root-owned and NOT group-writable, unlike the $UID:0 entries above: this
    # is the SHARED binary directory both agents and dumb-init live in, and the
    # declaration exists to stop linked-copy parent-directory drift (an
    # un-declared parent takes the owner of whichever linked copy touched it
    # last). It is not an OMP-artifact protection property.
    install -d -m 755 -o 0 -g 0 /usr/local /usr/local/bin && \
    # Root-owned and NOT writable by $UID: the agent itself runs as $UID, so a
    # $UID-owned /opt/air would let it replace the trusted skill config. The
    # empty 0444 file is the skill shebang's `--config` target (design §4.4);
    # a missing file must stop the skill, so it ships in the image.
    # The outbound-lint directories are root-owned 0755 with 0555 scripts and
    # 0444 data, so the runtime user can read and execute but never replace a
    # built-in or its containing directory.
    install -d -m 755 -o 0 -g 0 /opt/air/outbound-lint \
        /opt/air/outbound-lint/writing-style-guideline \
        /opt/air/outbound-lint/writing-style-guideline/scripts \
        /opt/air/outbound-lint/chinese-content-writing-guideline \
        /opt/air/outbound-lint/chinese-content-writing-guideline/scripts \
        /opt/air/outbound-lint/chinese-traditional-conversion \
        /opt/air/outbound-lint/chinese-traditional-conversion/scripts \
        /opt/air/outbound-lint/chinese-traditional-conversion/assets && \
    chmod 555 /opt/air/outbound-lint/writing-style-guideline/scripts/lint.sh \
        /opt/air/outbound-lint/chinese-content-writing-guideline/scripts/lint.sh \
        /opt/air/outbound-lint/chinese-traditional-conversion/scripts/convert.py && \
    chmod 444 /opt/air/outbound-lint/chinese-traditional-conversion/assets/*.json && \
    install -d -m 755 -o 0 -g 0 /opt /opt/air && \
    install -m 444 -o 0 -g 0 /dev/null /opt/air/skill-bunfig.toml

# Set HOME environment variable for agent skills discovery
ENV HOME=/home/air

# Stock-image OpenCode installed-root declaration (`unify-omp-skill-root-resolution`
# D1): the shipped config names the SAME tree the COPY above installs and the
# resolver canonicalizes, so a stock image matches the Helm default instead of
# silently resolving `skills` against the working directory. Development default
# (`skills`) stays unchanged.
ENV AGENT_SKILLS_DIR=/home/air/.agents/skills

ENV PATH="/home/air/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

WORKDIR /app

# Volume for persistent data (workspaces and memory)
VOLUME ["/app/data"]
# Volume for custom prompts (optional, defaults to bundled prompts)
VOLUME ["/app/prompts"]

# Expose dashboard port
EXPOSE 8090

# Switch to non-privileged user
USER $UID

# Fail-closed browser acceptance: with the image's own OS dependency set the
# installed browser must start headless and serve DevTools, the path
# `agent-browser` drives. The check script is bind-mounted from the unpacker
# stage so it is never installed into the runtime image. This is the one RUN
# that intentionally follows `USER` so the check runs as the runtime user.
RUN --mount=type=bind,from=chromium-unpacker,src=/scripts/browser,target=/browser-scripts,readonly \
    /browser-scripts/verify-chromium.sh /usr/local/bin/chromium

# Signal handling
STOPSIGNAL SIGTERM

# Use dumb-init as PID 1 for proper signal handling
ENTRYPOINT ["dumb-init", "--"]

# Default command to run the chatbot
CMD ["bun", "run", "--no-env-file", "--config=/app/bunfig.toml", "src/main.ts"]

ARG VERSION
ARG RELEASE
LABEL name="jim60105/AIr-Friends" \
    # Author for AIr-Friends
    vendor="Jim Chen" \
    # Maintainer for this docker image
    maintainer="Jim Chen" \
    # Containerfile source repository
    url="https://github.com/jim60105/AIr-Friends" \
    version=${VERSION} \
    # This should be a number, incremented with each change
    release=${RELEASE} \
    io.k8s.display-name="AIr-Friends" \
    summary="AIr-Friends - Your AIr friends custom chatbot with integrated shell and skills." \
    description="Your AIr friends custom chatbot with integrated shell and skills. Powered by ACP AI agents, it remembers conversations across channels while keeping your data organized in isolated workspaces."
