#!/usr/bin/env bash
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  build-essential git openssh-client procps unzip libicu72 liblttng-ust1 \
  libkrb5-3 libssl3 zlib1g util-linux
rm -rf /var/lib/apt/lists/*

python3 -m venv /opt/pipx
/opt/pipx/bin/pip install --disable-pip-version-check --no-cache-dir pipx==1.22.0 uv==0.14.0
ln -s /opt/pipx/bin/{pipx,uv,uvx} /usr/local/bin/
export PIPX_HOME=/usr/local/py-utils PIPX_BIN_DIR=/usr/local/py-utils/bin
export UV_SYSTEM_CERTS=true UV_CACHE_DIR=/tmp/uv-tools
for tool in flake8==7.5.0 autopep8==2.4.0 black==26.12.0 yapf==0.43.0 \
  mypy==2.5.0 pydocstyle==6.3.0 pycodestyle==2.15.0 bandit==1.9.4 \
  pipenv==2026.19.0 virtualenv==21.19.0 pytest==9.2.0 pylint==4.2.1; do
  pipx install --backend uv --python /usr/local/bin/python3 "$tool"
done
rm -rf "$UV_CACHE_DIR"
chown -R node:node "$PIPX_HOME"
