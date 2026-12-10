#!/usr/bin/env bash
# Idempotent Cursor Cloud Agent bootstrap (see .cursor/environment.json). No secrets; no daemons.
set -euo pipefail

T3_STORE=/cursor/stores/bot
T3_BOOTSTRAP="$T3_STORE/t3-babysit/bootstrap.sh"
if [[ -d "$T3_STORE" && ! -x "$T3_BOOTSTRAP" ]]; then
	printf '%s\n' "t3-babysit bootstrap is missing or not executable; fix the bot store before coding" >&2
	exit 1
fi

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

if [[ -d "$T3_STORE" ]]; then
	if ! bash "$T3_BOOTSTRAP" --install-only; then
		printf '%s\n' "t3-babysit bootstrap failed; fix vendor/auth before coding" >&2
		exit 1
	fi
else
	printf '%s\n' "bot store is not mounted; rerun the installer after it is available" >&2
fi
