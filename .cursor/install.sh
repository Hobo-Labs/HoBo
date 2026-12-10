#!/usr/bin/env bash
# Idempotent Cursor Cloud Agent bootstrap (see .cursor/environment.json). No secrets; no daemons.
set -euo pipefail

if ! bash scripts/dev/bootstrap.sh --skip-dotfiles; then
	printf '%s\n' "bootstrap-dev failed; fix mise/network then rerun"
fi

# Grok subscription auth lives in Hobo-Labs/dotfiles; optional local helper when seed is linked.
if command -v hobo-grok-auth >/dev/null 2>&1; then
	hobo-grok-auth || printf '%s\n' "grok subscription auth skipped"
fi

command -v grok >/dev/null 2>&1 && grok --version || printf '%s\n' "grok: not on PATH"

if ! pnpm run install:check; then
	printf '%s\n' "dependency install failed; rerun inside the agent"
fi

INSTALL_DEST="${HOME}/.local/bin" bash .github/actions/install-sjq/install-pinned-sjq.sh \
	|| printf '%s\n' "pinned sjq install skipped (arch/network)"

if [[ -x /cursor/stores/bot/t3-babysit/bootstrap.sh ]]; then
	if ! bash /cursor/stores/bot/t3-babysit/bootstrap.sh --install-only; then
		printf '%s\n' "bot t3-babysit bootstrap: install-only failed (non-fatal for cloud image)"
	fi
fi
