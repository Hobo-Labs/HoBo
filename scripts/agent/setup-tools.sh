#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1

usage() {
  cat <<'EOF'
Usage: bash scripts/agent/setup-tools.sh [options]

Install/configure coding-agent tools for this repo (progressive layers).

Options:
  --common-only          Common/devcontainer-safe layer only
  --agent NAME           Show settings for: claude-code | cursor | codex | copilot
  --agents a,b           Show settings for a comma-separated agent list
  --no-gbrain            Skip gbrain (zero-key path; recommended first run)
  --no-skillopt          Skip microsoft/SkillOpt install
  -h, --help             Show this help and exit 0 (no install)

Examples:
  bash scripts/agent/setup-tools.sh --common-only --no-gbrain
  bash scripts/agent/setup-tools.sh --agent codex --no-gbrain

Keys / egress: AUTH.md
Narrative:     docs/development/agent-tooling.md
At-a-glance:   AGENTS.md
MCP launchers (fail-closed): scripts/agent/mcp-{serena,headroom,gbrain}.sh
Verify:        pnpm run doctor  (includes agent-tooling checks)
EOF
}

WANT_GBRAIN=1
WANT_SKILLOPT=1
COMMON_ONLY=0
AGENT_FILTER="claude-code,cursor,codex,copilot"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --no-gbrain) WANT_GBRAIN=0 ;;
    --no-skillopt) WANT_SKILLOPT=0 ;;
    --common-only) COMMON_ONLY=1; AGENT_FILTER="" ;;
    --agent|--agents)
      opt="$1"
      shift
      [ "$#" -gt 0 ] || { echo "missing value for $opt" >&2; usage >&2; exit 2; }
      AGENT_FILTER="$1"
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
want_agent() { case ",$AGENT_FILTER," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

say "Probing runtimes"
for c in node npx pnpm python3 pip3 uv cargo gh curl tar brew serena headroom rtk tgrep skillopt-train skillopt-sleep bun claude codex copilot; do
  if have "$c"; then echo "  ok   $c"; else echo "  MISS $c"; fi
done


say "Search tools (microsoft/tgrep + ast-grep) -> common/devcontainer layer"
if have tgrep; then
  echo "  tgrep present ($(tgrep --version 2>/dev/null || echo '?'))"
elif have gh && have tar; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) TGREP_TARGET="x86_64-unknown-linux-musl" ;;
    Linux-aarch64|Linux-arm64) TGREP_TARGET="aarch64-unknown-linux-musl" ;;
    Darwin-x86_64) TGREP_TARGET="x86_64-apple-darwin" ;;
    Darwin-arm64) TGREP_TARGET="aarch64-apple-darwin" ;;
    *) TGREP_TARGET="" ;;
  esac
  if [ -n "$TGREP_TARGET" ]; then
    mkdir -p "$HOME/.local/bin" /tmp/tgrep-dl
    rm -f /tmp/tgrep-dl/tgrep-*.tar.gz
    gh release download --repo microsoft/tgrep --pattern "*${TGREP_TARGET}*.tar.gz" -D /tmp/tgrep-dl \
      && tar -xzf /tmp/tgrep-dl/tgrep-*.tar.gz -C "$HOME/.local/bin" \
      && echo "  installed tgrep release to $HOME/.local/bin" || echo "  tgrep release install FAILED"
  else
    echo "  SKIP: unsupported tgrep release platform $(uname -s)-$(uname -m)"
  fi
elif have cargo; then
  cargo install --git https://github.com/microsoft/tgrep.git --locked tgrep-cli \
    && echo "  installed tgrep via cargo" || echo "  tgrep install FAILED"
else echo "  SKIP: gh/tar or cargo missing for tgrep"; fi
if have pnpm; then
  pnpm exec ast-grep --version >/dev/null 2>&1 && echo "  ast-grep verified via pnpm" || echo "  ast-grep unavailable; run pnpm install"
else echo "  SKIP: pnpm missing for ast-grep verification"; fi


say "GitHub Stacked PRs (github/gh-stack) -> gh CLI extension"
if have gh; then
  if grep -qE '[[:space:]]stack[[:space:]]|gh stack|github/gh-stack' <<<"$(gh extension list 2>/dev/null)"; then
    gh extension upgrade stack 2>/dev/null \
      && echo "  gh-stack present/upgraded ($(gh stack --version 2>/dev/null || echo '?'))" \
      || echo "  gh-stack present (upgrade skipped)"
  else
    gh extension install github/gh-stack \
      && echo "  installed github/gh-stack" \
      || echo "  gh-stack install FAILED"
  fi
  if [ -e .git ] || git rev-parse --git-dir >/dev/null 2>&1; then
    if git config --local rerere.enabled true 2>/dev/null; then
      echo "  local rerere.enabled=true"
    fi
    if git config --local remote.pushDefault origin 2>/dev/null; then
      echo "  local remote.pushDefault=origin"
    fi
  fi
  echo "  Docs: https://gh.io/stacks  | agent skill: .agents/skills/gh-stack + sdlc stacked-prs"
else
  echo "  SKIP: gh missing — install GitHub CLI then re-run"
fi

say "RTK (rtk-ai/rtk) -> token-compressing command proxy"
if have rtk; then
  echo "  rtk present ($(rtk --version 2>/dev/null || echo '?'))"
elif have brew; then
  brew install rtk && echo "  installed ($(rtk --version 2>/dev/null || echo '?'))" || echo "  rtk brew install FAILED"
elif have cargo; then
  cargo install --git https://github.com/rtk-ai/rtk \
    && echo "  installed rtk via cargo" || echo "  rtk cargo install FAILED"
else echo "  SKIP: brew or cargo missing for rtk"; fi

say "Serena (oraios/serena) -> uv tool + shared MCP wrapper"
if have serena; then
  echo "  serena present ($(serena --version 2>/dev/null || echo '?')) — skip reinstall"
elif have uv; then
  uv tool install -p 3.13 serena-agent \
    && echo "  installed ($(command -v serena >/dev/null && serena --version 2>/dev/null || echo '?'))" || echo "  FAILED"
elif have python3; then
  python3 -m pip install --user uv 2>/dev/null \
    || python3 -m pip install --user --break-system-packages uv
  "$HOME/.local/bin/uv" tool install -p 3.13 serena-agent \
    && echo "  installed ($(command -v serena >/dev/null && serena --version 2>/dev/null || echo '?'))" || echo "  FAILED"
else echo "  SKIP: uv/python3 missing"; fi

say "headroom (chopratejas/headroom) -> pip + MCP server"
if have headroom; then
  echo "  headroom present ($(headroom --version 2>/dev/null || echo '?')) — skip reinstall"
elif have python3; then
  python3 -m pip install --user "headroom-ai[mcp]" 2>/dev/null \
    || python3 -m pip install --user --break-system-packages "headroom-ai[mcp]" \
    && echo "  installed ($(headroom --version 2>/dev/null || echo '?'))" || echo "  FAILED"
else echo "  SKIP: python3 missing"; fi

if [ "$WANT_SKILLOPT" = "1" ]; then
  say "SkillOpt (microsoft/SkillOpt) -> install CLI/runtime"
  SKILLOPT_SPEC="${SKILLOPT_SPEC:-git+https://github.com/microsoft/SkillOpt.git}"
  if have python3; then
    python3 -m pip install --user "$SKILLOPT_SPEC" 2>/dev/null \
      || python3 -m pip install --user --break-system-packages "$SKILLOPT_SPEC" \
      && echo "  installed skillopt" || echo "  FAILED"
    skillopt-train --help >/dev/null 2>&1 && echo "  verified skillopt-train" || echo "  skillopt-train not on PATH; add $HOME/.local/bin"
    skillopt-sleep --help >/dev/null 2>&1 && echo "  verified skillopt-sleep" || echo "  skillopt-sleep not on PATH; add $HOME/.local/bin"
  else echo "  SKIP: python3 missing"; fi
else
  say "SkillOpt — skipped (--no-skillopt)"
fi

if [ "$WANT_GBRAIN" = "1" ]; then
  say "gbrain (garrytan/gbrain) -> bun install"
  if have bun; then
    bun install -g github:garrytan/gbrain && echo "  installed ($(gbrain --version 2>/dev/null || echo '?'))" || echo "  FAILED"
    echo "  NEXT (manual): run 'gbrain init --pglite'; choose local Ollama or an API-key provider."
    echo "  NOTE: API-key providers receive embedding/query text (cost + egress); local Ollama does not."
  else echo "  SKIP: bun missing — install Bun first or rerun with --no-gbrain"; fi
else
  say "gbrain — skipped (--no-gbrain)"
fi

say "Shared MCP config"
echo "  Claude Code: ./.mcp.json (auto-discovered)."
echo "  Cursor:      ./.cursor/mcp.json."
echo "  Codex:       trust this checkout to load .codex/config.toml."

if [ "$COMMON_ONLY" = "1" ]; then
  say "Agent configuration summary skipped (--common-only)"
  echo "  Next: rerun with --agent claude-code|cursor|codex|copilot when you know which client to configure."
  say "Done"
  echo "Ensure these are on PATH: $HOME/.local/bin (rtk/headroom/uv/serena/skillopt), $HOME/.bun/bin (gbrain)."
  echo "Keys / egress: AUTH.md  |  narrative: docs/development/agent-tooling.md  |  table: AGENTS.md"
  exit 0
fi

say "Project configuration"
want_agent claude-code && echo "  Claude Code: .claude/settings.json and .mcp.json"
want_agent cursor && echo "  Cursor: .cursor/hooks.json and .cursor/mcp.json"
want_agent codex && echo "  Codex: .codex/hooks.json and .codex/config.toml"
want_agent copilot && echo "  Copilot: .vscode/mcp.json"
echo "  Optional user skills and integrations: https://github.com/Hobo-Labs/dotfiles"

say "Done"
echo "Ensure these are on PATH: $HOME/.local/bin (rtk/headroom/uv/serena/skillopt), $HOME/.bun/bin (gbrain)."
echo "Keys / egress: AUTH.md  |  narrative: docs/development/agent-tooling.md  |  table: AGENTS.md"
echo "Optional gbrain MCP uses scripts/agent/mcp-gbrain.sh (fails closed with remediation when binary/key missing)."
