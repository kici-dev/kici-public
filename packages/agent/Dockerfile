# DHI base-image registry prefix. The default, `dhi.io`, pulls the upstream
# Docker Hardened Image verbatim; a build that pulls the base images from its
# own mirror overrides it with `--build-arg DHI_PREFIX=<registry>/dhi`. Declared before
# the first FROM so this one global ARG resolves every `FROM ${DHI_PREFIX}/…`
# stage below (standard Docker global-ARG semantics).
ARG DHI_PREFIX=dhi.io

# Stage 1: Build (on the -dev variant — keeps apt + shell + corepack so we
# can install/compile/rebuild oxc-transform in the usual pnpm flow). DHI
# ships ca-certificates by default, so no apt-get for certs is needed.
FROM ${DHI_PREFIX}/node:24.22.3-0-debian13-dev@sha256:9354eb131b6856f43fc9c7eba8cb54f5d0200fe7fbf5495bf6065be8a4a43e3b AS builder
WORKDIR /app

# Enable pnpm. Pin 11.28.6 to match the runtime stage (see below): the same
# pnpm builds our bundle and installs customer .kici/ deps.
# The DHI node:24.16.0-0-debian13-dev base ships a bundled corepack whose
# extracted shims under /usr/lib/nodejs/corepack/dist/*.js land without the
# executable bit, so the /usr/bin/pnpm symlink fails with exit 126
# ("Permission denied") when invoked directly. Restore +x after activation.
# Retry corepack prepare: the pnpm tarball download (fetchUrlStream) can fail on
# a transient registry hiccup, which would otherwise fail the whole image build.
# COREPACK_HOME matches the runtime stage, where the cache location matters.
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable \
  && { n=0; until corepack prepare pnpm@11.28.6 --activate; do \
         n=$((n+1)); [ "$n" -ge 5 ] && { echo "corepack prepare pnpm failed after $n attempts" >&2; exit 1; }; \
         echo "corepack prepare pnpm failed (attempt $n), retrying in 5s..." >&2; sleep 5; \
       done; } \
  && chmod a+x /usr/lib/nodejs/corepack/dist/*.js

# Copy workspace configuration and root package files
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml .npmrc ./
# pnpm reads every patch listed under patchedDependencies on install, so the
# patches must be in place before the first `pnpm install`.
COPY patches/ patches/

# Throttle pnpm's network concurrency for the in-container installs below. The
# build resolves dependencies from npmjs through the host's resolver; pnpm's
# supply-chain verification + tarball download otherwise bursts the default 16
# concurrent requests, which overwhelms a stub resolver under load (EAI_AGAIN)
# and wedges the build. A modest concurrency keeps every fetch reliable; the
# extra fetch-retries absorb transient resolver hiccups. Scoped to the
# container build — the host's own .npmrc is unchanged.
RUN printf '\nnetwork-concurrency=6\nfetch-retries=6\nfetch-timeout=120000\n' >> .npmrc

# Route the in-container install through an npm pull-through cache when the
# build passes KICI_NPM_REGISTRY (e.g. http://registry.example.com:4873/).
# Empty — the default — leaves the default registry as npmjs, unchanged. A
# scope route in the copied .npmrc still applies; this routes every other
# package through the cache, so cached tarballs are served from its disk
# instead of re-downloaded from npmjs on every build-layer cache miss.
ARG KICI_NPM_REGISTRY=
RUN if [ -n "$KICI_NPM_REGISTRY" ]; then \
      printf '\nregistry=%s\n' "$KICI_NPM_REGISTRY" >> .npmrc; \
    fi

# Copy package.json files for dependency resolution
# Agent depends on: @kici-dev/shared, @kici-dev/engine, @kici-dev/sdk
# (@kici-dev/shared and @kici-dev/sdk depend on @kici-dev/core)
COPY packages/agent/package.json packages/agent/
COPY packages/core/package.json packages/core/
COPY packages/shared/package.json packages/shared/
COPY packages/engine/package.json packages/engine/
COPY packages/sdk/package.json packages/sdk/

# Install dependencies (including dev dependencies for build)
# --filter . includes root devDeps (rolldown, typescript) needed by
# scripts/build-ts.mjs — still used at build time to compile .ts sources in
# shared/engine/sdk/agent into dist/, even though runtime uses the oxc-transform
# loader hook and no longer bundles workflows.
RUN pnpm install --frozen-lockfile --filter @kici-dev/agent... --filter .

# Copy build scripts and source code for all four packages
COPY scripts/build-ts.mjs scripts/build-service.mjs scripts/
# The whole directory, not the one helper the build scripts import today: a file
# list here rots silently, and the build only fails once it is already running.
COPY scripts/lib/ scripts/lib/
COPY packages/core/ packages/core/
COPY packages/shared/ packages/shared/
COPY packages/engine/ packages/engine/
COPY packages/sdk/ packages/sdk/
COPY packages/agent/ packages/agent/

# Build packages in dependency order
RUN pnpm -C packages/core build && \
    pnpm -C packages/shared build && \
    pnpm -C packages/engine build && \
    pnpm -C packages/sdk build && \
    pnpm -C packages/agent build

# Re-install production-only deps so the runtime stage's copy carries no
# devDependencies. `pnpm prune --prod` does NOT recurse across workspace
# packages — a recursive `pnpm install --prod` is the canonical path.
# `--config.confirm-modules-purge=false` bypasses pnpm 11+'s interactive
# confirmation when the install prunes the existing tree (no TTY during
# `podman build`).
RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
      --config.confirm-modules-purge=false \
      --filter @kici-dev/agent...

# Set up oxc-transform's native N-API binding used by
# `@kici-dev/shared/ts-loader-hook`. `oxc-transform` is a direct dep of
# `@kici-dev/shared`, so rebuild it from shared's install location.
RUN cd packages/shared && pnpm rebuild oxc-transform

# Verify the ts-loader-hook resolves + its transformer is callable (must be
# pre-baked into the image). Running from packages/shared because
# `oxc-transform` is a direct dep there, not of packages/agent.
RUN cd packages/shared && node --input-type=module -e "import('oxc-transform').then(m => { if (typeof m.transformSync !== 'function') process.exit(1); })"

# Scrub build-time config out of the layer the runtime stage copies. `.npmrc`
# names an internal registry over plain HTTP, and the root `package.json` is
# the private monorepo manifest — `kici.development: true`, the full private
# dependency list. Both landed in the published images, so any `pnpm` / `npm` /
# `npx` run with the app directory as cwd resolved `@kici-dev/*` over that
# internal hostname, and anything reading `kici.development` flipped a
# production image into dev mode. Placed after the last step that needs either
# file; nothing past this point installs or resolves.
RUN rm -f .npmrc \
  && node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));fs.writeFileSync('package.json',JSON.stringify({name:p.name,version:p.version,private:true,type:'module'},null,2)+'\n')"

# Stage 2: Runtime
# Agent runtime dependencies:
# - git: repository cloning
# - bash: step execution via zx (Debian's /bin/sh is dash, so explicitly install bash)
# - curl: a network fetcher every generic-init / setup script reasonably expects
#   (e.g. `curl -fsSL https://mise.run | sh` to provision a toolchain before steps)
# - gzip + xz-utils: decompressors `tar -xz` / `tar -xJ` shell out to. The DHI
#   base ships `tar` but not the codec binaries, so a setup script that fetches
#   a `.tar.gz` / `.tar.xz` toolchain (mise's installer extracts a gzip tarball)
#   fails with `gzip: Cannot exec: No such file or directory` before any step.
# - iptables: MMDS metadata block when running as root
# - tini: PID 1 of the agent container (see the ENTRYPOINT below)
# - node: runtime + child process spawning (base image)
# - npm: .kici/ dependency installation for npm projects (ships with node)
# - pnpm: .kici/ dependency installation for pnpm-workspace repos (activated
#   below via corepack; >= 11.1.2 is required so a workspace with a
#   minimumReleaseAge soak does not throw ERR_PNPM_MISSING_TIME)
# - yarn: .kici/ dependency installation for yarn projects (classic + berry).
#   Classic is the baked 1.22.22 (frozen final v1, activated below via corepack;
#   it never needs a bump). Berry (v2+) is per-repo version-pinned via the repo's
#   `packageManager` field; corepack auto-fetches that version on demand at
#   install time (no baked berry version possible), so the agent needs network
#   egress when installing a berry project's deps. The fetched version lands in
#   the agent user's own corepack cache, or next to the baked ones in
#   /opt/corepack for a process that inherits the agent's COREPACK_HOME.
# - @kici-dev/shared/ts-loader-hook: TS transform on import (uses oxc-transform,
#   a native N-API binding; pre-baked in the builder stage and copied verbatim)
# Optional host-level tools (not included, operator installs): bwrap, docker/podman.
#
# Runtime base is the -dev variant: the agent needs apt-installed host tools
# (git/bash/iptables), and a job installs more Debian packages with apt.
# ca-certificates ships with the DHI base, so it isn't installed here.
FROM ${DHI_PREFIX}/node:24.22.3-0-debian13-dev@sha256:9354eb131b6856f43fc9c7eba8cb54f5d0200fe7fbf5495bf6065be8a4a43e3b

# Install the CI userland: what the agent needs (listed above), then the
# baseline a CI job expects on a Debian host — ps, hostname, ip, ping, unzip,
# zstd, jq, file, less, rsync and sudo. Compilers, python3, editors and the ssh
# client are left out; a job installs them with apt. The ssh client stays out
# because its trixie build carries a CRITICAL advisory with no trixie fix.
#
# perl stays. Debian's git declares `Depends: perl, liberror-perl`, and apt
# refuses every install while an installed package has an unmet dependency —
# APT::Get::Fix-Broken and `apt-get install -f <pkg>` do not change that with
# the apt 3 solver. An image without perl leaves a job unable to install
# anything. The perl packages are named on the install line so that apt moves
# them to DHI's newest rebuild: the base tag keeps the build it was made with,
# and apt leaves an installed package alone unless it is named. Their SBOM stubs
# go for the reason given for libcurl below.
#
# curl and libcurl4t64 are installed as an explicitly matched pair, and the
# `--allow-downgrades` this needs is NOT a security downgrade.
#
# The DHI base ships its own rebuild of the library — `libcurl4t64` at
# `8.14.1-2+deb13u4+dhi0` — while Debian's `curl` depends on
# `libcurl4t64 (= <curl's own version>)` exactly. apt orders the `+dhi0` suffix
# above the plain Debian version, so installing curl implies a downgrade of the
# library and apt refuses the whole transaction with "held broken packages".
# Without this the image does not build at all.
#
# It is the same source at the same patch level, not an older one: the DHI
# package declares `Source: curl`, `Version: 8.14.1-2+deb13u4+dhi0` — a rebuild
# of Debian's `8.14.1-2+deb13u4`, where `deb13u4` IS the security revision. So
# this swaps who built the library, not which CVEs are fixed in it. Every other
# package on this line already comes from Debian too.
#
# The version is derived rather than pinned: Debian's curl declares
# `Depends: libcurl4t64 (= ${binary:Version})`, so the pair always moves
# together and the next security update needs no edit here. A hardcoded version
# would instead go stale and either break the build again or hold the library
# back at a patch level Debian has moved past.
#
# The `rm` of the libcurl SBOM stub below: apt records the replacement in the
# real dpkg database,
# but the DHI base's distroless SBOM stub under /var/lib/dpkg/status.d/ is not
# dpkg-managed and keeps claiming `+dhi0`. Left in place, the image advertises a
# library it does not contain and OSV-Scanner reports every curl CVE twice —
# once against the library that is installed, once against a phantom.
#
# libncursesw6 and libtinfo6 are a matched pair for the same reason. The base
# ships `libtinfo6` at `6.5+20250216-2+dhi4`, which the DHI apt repository no
# longer carries: it republished the same `Source: ncurses` build as
# `6.5+20250216-2+deb13u0+dhi4`. procps depends on libncursesw6, which depends
# on libtinfo6 at exactly its own version. apt orders `+deb13u0+dhi4` below
# `+dhi4`, so the install implies a downgrade and apt refuses it. Both sides are
# DHI's fourth rebuild of Debian's `6.5+20250216-2`, so the downgrade changes no
# patch level. The version comes from libncursesw6's candidate, for the reason
# given for curl, and the SBOM stub is removed for the reason given for libcurl.
#
# pam-auth-update writes /etc/pam.d/common-*. The DHI base carries
# libpam-runtime without having run its postinst, so the files are missing and
# every sudo call aborts with "unable to initialize PAM". `--force` is needed
# because the missing files read as local edits.
#
# The `which` alternatives link: debianutils ships /usr/bin/which.debianutils,
# but the base never ran the postinst that links /usr/bin/which to it.
#
# passwd provides groupadd, which the DHI base does not ship.
#
# Passwordless sudo goes to the `kici-sudo` group, not to `node`. The container
# scaler adds that group (AGENT_SUDO_GROUP_GID in
# packages/orchestrator/src/scaler/container-hostconfig.ts) only to the
# containers it starts from this image, and each of those runs one job. A
# long-lived container someone runs from this image has no sudo unless it is
# started with `--group-add 1990`.
#
# apt retries a 5xx 3 times by default, with backoff (1s, 2s, 4s): too short for
# a mirror outage. 6 retries keep trying for about a minute.
RUN apt-get -o Acquire::Retries=6 update \
  && CURL_VER="$(apt-cache policy curl | awk '/Candidate:/{print $2}')" \
  && { [ -n "$CURL_VER" ] && [ "$CURL_VER" != '(none)' ]; } \
  && NCURSES_VER="$(apt-cache policy libncursesw6 | awk '/Candidate:/{print $2}')" \
  && { [ -n "$NCURSES_VER" ] && [ "$NCURSES_VER" != '(none)' ]; } \
  && apt-get -o Acquire::Retries=6 install -y --no-install-recommends --allow-downgrades \
       git bash "curl=$CURL_VER" "libcurl4t64=$CURL_VER" gzip xz-utils iptables tini \
       "libncursesw6=$NCURSES_VER" "libtinfo6=$NCURSES_VER" \
       procps hostname iproute2 iputils-ping unzip zstd jq file less rsync sudo passwd \
       perl perl-base perl-modules-5.40 libperl5.40 \
  && rm -f /var/lib/dpkg/status.d/libcurl4t64 /var/lib/dpkg/status.d/libtinfo6 \
       /var/lib/dpkg/status.d/perl /var/lib/dpkg/status.d/perl-base \
       /var/lib/dpkg/status.d/perl-modules-5.40 /var/lib/dpkg/status.d/libperl5.40 \
  && DEBIAN_FRONTEND=noninteractive pam-auth-update --package --force \
  && update-alternatives --install /usr/bin/which which /usr/bin/which.debianutils 0 \
  && groupadd --system --gid 1990 kici-sudo \
  && printf '%%kici-sudo ALL=(ALL:ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/kici-sudo \
  && chmod 0440 /etc/sudoers.d/kici-sudo \
  && visudo -cf /etc/sudoers.d/kici-sudo \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system --add safe.directory '*'

# Activate pnpm + yarn for installing customer .kici/ deps in pnpm-workspace and
# yarn-classic repos. corepack ships with the Node base; the pnpm pin matches the
# builder stage. yarn 1.22.22 is the frozen final v1 release.
# The DHI node:24.16.0-0-debian13-dev base ships a bundled corepack whose
# extracted shims under /usr/lib/nodejs/corepack/dist/*.js land without the
# executable bit, so the /usr/bin/{pnpm,yarn} symlinks fail with exit 126
# ("Permission denied") when invoked directly. Restore +x after activation.
# Retry each corepack prepare: the tarball download (fetchUrlStream) can fail on
# a transient registry hiccup, which would otherwise fail the whole image build.
#
# The baked versions live in /opt/corepack, owned by root, so the agent (uid
# 1000 `node`) finds them without a download and can never modify them. The
# agent's host install runs /opt/corepack/v1/pnpm/11.28.6 directly and checks no
# hash, so the `node` user must not be able to write those files. The three
# directories that hold versions are sticky and world-writable (1777) on
# purpose: a repository that pins another version (yarn berry, another pnpm)
# must keep working, so corepack must be able to add that version there. The
# sticky bit keeps the pinned files root-owned: `node` cannot rename or remove
# root's entries.
# COREPACK_DEFAULT_TO_LATEST=0 stops corepack from rewriting the root-owned
# lastKnownGood.json after it adds a newer version of the same major.
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable \
  && { n=0; until corepack prepare pnpm@11.28.6 --activate; do \
         n=$((n+1)); [ "$n" -ge 5 ] && { echo "corepack prepare pnpm failed after $n attempts" >&2; exit 1; }; \
         echo "corepack prepare pnpm failed (attempt $n), retrying in 5s..." >&2; sleep 5; \
       done; } \
  && { n=0; until corepack prepare yarn@1.22.22 --activate; do \
         n=$((n+1)); [ "$n" -ge 5 ] && { echo "corepack prepare yarn failed after $n attempts" >&2; exit 1; }; \
         echo "corepack prepare yarn failed (attempt $n), retrying in 5s..." >&2; sleep 5; \
       done; } \
  && chmod a+x /usr/lib/nodejs/corepack/dist/*.js \
  && chown -R root:root "$COREPACK_HOME" \
  && chmod -R u=rwX,go=rX "$COREPACK_HOME" \
  && chmod 1777 "$COREPACK_HOME/v1" "$COREPACK_HOME/v1/pnpm" "$COREPACK_HOME/v1/yarn" \
  && test -f "$COREPACK_HOME/v1/pnpm/11.28.6/bin/pnpm.cjs"
ENV COREPACK_DEFAULT_TO_LATEST=0

# KiCI-provisioned portable Node runtime, mounted read-only into a job's own
# container at /opt/kici/node.
#
# It must be the OFFICIAL nodejs.org build rather than this image's own node.
# The base image's node is dynamically linked against THIS image's glibc, while
# the runtime gets injected into an ARBITRARY customer image whose glibc may be
# older. The official Linux builds target glibc 2.17, which is what lets one
# binary run across the range of images a customer might reasonably name — and
# it avoids the `GLIBC_2.28 not found` failure that is the most-reported bug of
# the equivalent GitHub Actions mechanism.
#
# Version matches the base image's node so the image carries one Node version
# (`pnpm node-version:check` enforces it).
# Both digests are the upstream SHASUMS256.txt values, verified at build time —
# an unverified tarball here would execute in every customer job container.
# The download retries on any error, like the corepack steps above: a single
# dropped TLS handshake must not fail the whole image build.
ARG KICI_RUNTIME_NODE_VERSION=24.22.3
ARG KICI_RUNTIME_NODE_SHA256_X64=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
ARG KICI_RUNTIME_NODE_SHA256_ARM64=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c
RUN set -eu; \
  arch="$(dpkg --print-architecture)"; \
  case "$arch" in \
    amd64) nodearch=x64; sha="$KICI_RUNTIME_NODE_SHA256_X64" ;; \
    arm64) nodearch=arm64; sha="$KICI_RUNTIME_NODE_SHA256_ARM64" ;; \
    *) echo "unsupported architecture for the KiCI runtime: $arch" >&2; exit 1 ;; \
  esac; \
  tarball="node-v${KICI_RUNTIME_NODE_VERSION}-linux-${nodearch}.tar.xz"; \
  curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "/tmp/$tarball" \
    "https://nodejs.org/dist/v${KICI_RUNTIME_NODE_VERSION}/$tarball"; \
  echo "$sha  /tmp/$tarball" | sha256sum -c -; \
  mkdir -p /opt/kici/node; \
  tar -xJf "/tmp/$tarball" -C /opt/kici/node --strip-components=1; \
  rm -f "/tmp/$tarball"; \
  chown node:node /opt/kici; \
  chown -R node:node /opt/kici/node; \
  /opt/kici/node/bin/node --version

# tini, PID 1 of the agent: Node never reaps a process it did not spawn, so an
# agent running as PID 1 keeps every orphan a step leaves as a zombie, and a
# killed step's process group reads as alive. The entrypoint runs the agent
# under the package's tini. The static build is copied into the runtime tree,
# because the scalers start an agent inside a job's own image from that tree,
# and the image is not required to ship an init or a matching libc. The label
# tells the scalers this tree carries it.
RUN install -d -o root -g root -m 0755 /opt/kici/bin \
  && install -o root -g root -m 0755 /usr/bin/tini-static /opt/kici/bin/tini \
  && /usr/bin/tini --version && /opt/kici/bin/tini --version
LABEL kici.runtime.init="tini"

# Copy the pruned workspace (prod node_modules + pre-rebuilt oxc-transform
# native binding + dist artifacts) from the builder, straight into the runtime
# tree so /opt/kici is SELF-CONTAINED.
#
# The scaler materializes /opt/kici into a named volume and mounts that volume —
# and only that volume — into a job's own container. Anything the agent needs to
# run therefore has to live under /opt/kici: with node alone in there, the agent
# entrypoint resolves to a path that does not exist inside the job container.
#
# The agent's own container runs from this same tree (WORKDIR below), so the one
# copy serves both. A separate /app copy would be byte-identical, and it would
# land in a layer that can never cache-hit — its input changes on every build.
COPY --from=builder --chown=node:node /app /opt/kici/app

# Set after the COPY on purpose: a WORKDIR here would create /opt/kici/app as
# root, and a COPY into an existing directory leaves that directory's own
# ownership alone — so the tree would be node-owned inside a root-owned root,
# which the agent cannot write to.
WORKDIR /opt/kici/app

# Run as non-root user
USER node

# Expose health endpoint port (default 8080)
EXPOSE 8080

# tini forwards SIGTERM and SIGUSR1 to the agent. `-s` keeps it a reaper when
# something else is PID 1, such as `docker run --init`.
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "packages/agent/dist/server.js"]
