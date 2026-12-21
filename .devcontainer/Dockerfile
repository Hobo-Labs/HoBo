# syntax=docker/dockerfile:1
# Digest pinned for reproducible devcontainer builds (Node 24 + corepack in post-create).
FROM mcr.microsoft.com/devcontainers/javascript-node:24-bookworm@sha256:3c8ce4987c62687416c86d803e2bef2a193ed25b370ed4378992c3b154dd65d5 AS base

FROM base AS tools
USER node
ARG MISE_VERSION=2026.10.25
ARG MISE_INSTALLER_SHA256=61cb4d61d523a90fc9c479891897f8d0bbf0f622bd909119c06d32cd2202a414
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then export CURL_CA_BUNDLE=/run/secrets/proxy_ca; fi; \
    curl -fsSL --retry 3 --retry-all-errors -o /tmp/mise-install.sh "https://mise.jdx.dev/v${MISE_VERSION}/install.sh" \
  && printf '%s  %s\n' "${MISE_INSTALLER_SHA256}" /tmp/mise-install.sh | sha256sum -c - \
  && MISE_VERSION="v${MISE_VERSION}" sh /tmp/mise-install.sh \
  && rm -f /tmp/mise-install.sh

FROM base
USER root
# Official Actions runner runtime dependencies; no runtime sudo/install step.
RUN --mount=type=secret,id=proxy_ca \
    if [ -f /run/secrets/proxy_ca ]; then \
      printf 'Acquire::https::CaInfo "/run/secrets/proxy_ca";\n' > /etc/apt/apt.conf.d/99-build-proxy-ca; \
    fi \
    && apt-get update && apt-get install -y --no-install-recommends \
    libicu72 liblttng-ust1 libkrb5-3 libssl3 zlib1g util-linux \
    && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99-build-proxy-ca
USER node
COPY --link --from=tools --chown=1000:1000 /home/node/.local/bin/ /home/node/.local/bin/
ENV PATH="/home/node/.local/bin:${PATH}"
