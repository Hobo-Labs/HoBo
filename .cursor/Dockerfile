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
RUN curl -fsSL https://mise.run | sh

# Grok Build CLI (tier-1 coding agent).
ENV GROK_BIN_DIR=/usr/local/bin
RUN curl -fsSL https://x.ai/cli/install.sh | bash \
  && /usr/local/bin/grok --version

# Kimi Code CLI (tier-2 fallback when the Grok weekly limit is exceeded).
ARG KIMI_CODE_VERSION=2.1.1
RUN npm install -g "@moonshot-ai/kimi-code@${KIMI_CODE_VERSION}" \
  && kimi --version

USER node
ENV PATH="/home/node/.local/bin:${PATH}"
RUN curl -fsSL https://mise.run | sh

ARG T3_VERSION=0.1.15
ARG T3_RUNTIME_SHA256=e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015
RUN set -eux \
	&& mkdir -p "/home/node/vendor-cache/v${T3_VERSION}" \
	&& curl -fsSL -o "/home/node/vendor-cache/v${T3_VERSION}/t3-${T3_VERSION}-linux-arm64.tar.gz" \
		"https://github.com/pingdotgg/t3code/releases/download/v${T3_VERSION}/t3-${T3_VERSION}-linux-arm64.tar.gz" \
	&& printf '%s  %s\n' "${T3_RUNTIME_SHA256}" \
		"/home/node/vendor-cache/v${T3_VERSION}/t3-${T3_VERSION}-linux-arm64.tar.gz" \
	| sha256sum -c -
