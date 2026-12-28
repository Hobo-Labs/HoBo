# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2

ARG MISE_VERSION=2026.12.15
ARG MISE_INSTALLER_SHA256=b2a3af04fb22e1f0f299c92032f24980e8bfd34b0db96c295606dcfd2b0122d6
RUN --mount=type=bind,from=node,source=/usr/local,target=/node \
    --mount=type=secret,id=workspace_ca \
    --mount=type=secret,id=proxy_ca \
    set -eu; \
    if [ -s /run/secrets/workspace_ca ]; then \
      openssl x509 -in /run/secrets/workspace_ca -out /usr/local/share/ca-certificates/workspace.crt; \
      update-ca-certificates; \
    fi; \
    if [ -s /run/secrets/proxy_ca ]; then export CURL_CA_BUNDLE=/run/secrets/proxy_ca; fi; \
    mkdir -p /etc/docker; \
    printf '%s\n' '{"features":{"containerd-snapshotter":false}}' > /etc/docker/daemon.json; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git openssh-client procps unzip xz-utils \
      libicu72 liblttng-ust1 libkrb5-3 libssl3 zlib1g util-linux; \
    rm -rf /var/lib/apt/lists/*; \
    cp -a /node/bin/. /usr/local/bin/; \
    cp -a /node/lib/node_modules /usr/local/lib/; \
    useradd --create-home --uid 1000 --shell /bin/bash node; \
    curl -fsSL --retry 3 --retry-all-errors -o /tmp/mise-install.sh "https://mise.jdx.dev/v${MISE_VERSION}/install.sh"; \
    printf '%s  %s\n' "${MISE_INSTALLER_SHA256}" /tmp/mise-install.sh | sha256sum -c -; \
    MISE_VERSION="v${MISE_VERSION}" MISE_INSTALL_PATH=/usr/local/bin/mise sh /tmp/mise-install.sh; \
    rm -f /tmp/mise-install.sh; \
    mise --version; node --version; npm --version; python --version
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
