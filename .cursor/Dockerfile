# syntax=docker/dockerfile:1.19
# Cursor Cloud Agent image for HoBo.
# Node base + mise (project tools) + optional Grok/Kimi CLIs.
# Do not COPY the repo; Cursor checks it out separately.
FROM node:24-bookworm

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git \
    curl \
    ca-certificates \
    build-essential \
  && rm -rf /var/lib/apt/lists/*

ENV PATH="/root/.local/bin:/usr/local/bin:${PATH}"
ARG MISE_VERSION=2026.12.15
ARG MISE_INSTALLER_SHA256=b2a3af04fb22e1f0f299c92032f24980e8bfd34b0db96c295606dcfd2b0122d6
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then export CURL_CA_BUNDLE=/run/secrets/proxy_ca; fi; \
    curl -fsSL --retry 3 --retry-all-errors -o /tmp/mise-install.sh "https://mise.jdx.dev/v${MISE_VERSION}/install.sh" \
  && printf '%s  %s\n' "${MISE_INSTALLER_SHA256}" /tmp/mise-install.sh | sha256sum -c - \
  && MISE_VERSION="v${MISE_VERSION}" sh /tmp/mise-install.sh \
  && install -m 0755 /root/.local/bin/mise /usr/local/bin/mise \
  && rm -f /tmp/mise-install.sh /root/.local/bin/mise

# Grok Build CLI (tier-1 coding agent).
ARG GROK_VERSION=1.0.112
ARG GROK_SHA256_X64=ceafd11e39f97a608b7ff467bc7830a4f2102ae5ca2465445f032c12e2233145
ARG GROK_SHA256_ARM64=9c6df4f65f27989298260b52bc206404472b2b878b803cf094115fbac07b9d27
ARG TARGETARCH
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then export CURL_CA_BUNDLE=/run/secrets/proxy_ca; fi; \
    set -eux \
  && case "${TARGETARCH}" in \
    amd64) grok_arch="x86_64"; grok_sha256="${GROK_SHA256_X64}" ;; \
    arm64) grok_arch="aarch64"; grok_sha256="${GROK_SHA256_ARM64}" ;; \
    *) printf '%s\n' "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
  esac \
  && curl -fsSL --retry 3 --retry-all-errors -o /tmp/grok "https://x.ai/cli/grok-${GROK_VERSION}-linux-${grok_arch}" \
  && printf '%s  %s\n' "${grok_sha256}" /tmp/grok | sha256sum -c - \
  && install -m 0755 /tmp/grok /usr/local/bin/grok \
  && rm -f /tmp/grok \
  && /usr/local/bin/grok --version

# Kimi Code CLI (tier-2 fallback when the Grok weekly limit is exceeded).
ARG KIMI_CODE_VERSION=2.1.1
RUN --mount=type=cache,id=hobo-cursor-npm,target=/root/.npm \
    --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    npm install -g "@moonshot-ai/kimi-code@${KIMI_CODE_VERSION}" \
  && kimi --version

USER node
ENV PATH="/home/node/.local/bin:${PATH}"
ARG T3_VERSION=0.1.15
ARG T3_RUNTIME_SHA256_X64=ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4
ARG T3_RUNTIME_SHA256_ARM64=e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015
ARG TARGETARCH
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then export CURL_CA_BUNDLE=/run/secrets/proxy_ca; fi; \
    set -eux \
	&& case "${TARGETARCH}" in \
		amd64) t3_asset="linux-x64"; t3_sha256="${T3_RUNTIME_SHA256_X64}" ;; \
		arm64) t3_asset="linux-arm64"; t3_sha256="${T3_RUNTIME_SHA256_ARM64}" ;; \
		*) printf '%s\n' "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
	esac \
	&& mkdir -p "/home/node/vendor-cache/v${T3_VERSION}" \
	&& archive="t3-${T3_VERSION}-${t3_asset}.tar.gz" \
	&& curl -fsSL -o "/home/node/vendor-cache/v${T3_VERSION}/${archive}" \
		"https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/${archive}" \
	&& printf '%s  %s\n' "${t3_sha256}" \
		"/home/node/vendor-cache/v${T3_VERSION}/${archive}" \
	| sha256sum -c -
