---
type: Agent Skill Reference
title: "Repo gates"
description: "Select validation commands from fastest changed-scope checks to final repo gates."
tags: [hobo, repo, gates, validation]
timestamp: 2026-06-30T00:00:00Z
---

# Repo Gates

Failed validation is not a completion state. Fix the failure or report the blocker with evidence.

## Validation Order

1. Changed-file or staged checks.
2. Package or workspace checks.
3. Affected repo checks.
4. Final required gates.

## Pact checks across workspaces

Check [when Pact fits](https://docs.pact.io/getting_started/what_is_pact_good_for).
For owned message boundaries, follow the [Pact JS message guide](https://docs.pact.io/implementation_guides/javascript/docs/messages).
Use independent examples, pass the generated message to the real consumer,
and verify the provider output before removing temporary files in a finally block.
Run `pnpm --filter @hobo/ci-platform-next test` for the [Station example](../../../../apps/ci/platform/test/contracts/defaults.pact.test.ts).
New static `*.pact.json` files fail the guard. Preserve legacy replay coverage
during migration. Keep third-party examples separate from verified contracts.

Run `pnpm --filter @hobo/ci-gh-actions test:pact` with loopback access.
Keep [generated Pact files](https://docs.pact.io/faq#why-are-the-pacts-generated-and-not-static)
out of Git. Run `pnpm run generated:guard` after staging. Share passing output
through the [broker](https://docs.pact.io/getting_started/sharing_pacts).
Local fixture replay alone cannot establish provider compatibility.

## Common Commands

- Single-file / package tests: `pnpm --filter <pkg> exec vitest run <file>`, `pnpm --filter <pkg> test`, `node --test scripts/test/<file>.test.ts`
- Changed / affected test lanes: `pnpm run test:changed`, `pnpm run test:affected`, `pnpm exec turbo run test --filter=./packages/internal/<family>/<member>`
- Staged path: `pnpm run check:relevant:staged`
- Latest-commit path: `pnpm run agent:check`
- Branch path: `pnpm run check:relevant -- --base=origin/main`
- Final PR-base path: `pnpm run agent:check -- --base=origin/main`. For upper layers substitute the parent branch and set `HOBO_ARCHITECTURE_BASE=<parent>` at commit time. Split a `lint:pr-scope` failure into one PR per package layer.
- Technical standards: `pnpm run standards:check -- --base=origin/main`
- Visual tokens: always for visual/UI/TUI/dashboard changes, run impeccable critique/audit, `pnpm run design:lint`, and the affected package's design-lint and rendered-surface tests; do not wait to be asked
- OKF structure: `pnpm run docs:okf`
- Skill validation: no standalone validator ships in-repo; skill integrity is covered by `pnpm run skills:mirror-check` (every `.claude/skills` entry is a symlink to `.agents/skills`) plus `pnpm run docs:okf` for reference bundles.

## Gate Rules

- Do not bypass hooks or use `--no-verify`.
- Always run only tests related to your changes. Never run full-repo sweeps (`pnpm test`, `pnpm run test:unit`, `pnpm run test:all`, `pnpm run check:all`, `pnpm run verify:full`, unfiltered `turbo run test`, or unfiltered root `vitest run`) unless the user explicitly asks for one (`HOBO_ALLOW_BROAD_TESTS=1`). The pre-tool hook (`scripts/agent/session-policy.mts`) refuses broad sweeps by default across Claude Code, Cursor, Codex, and Copilot.
- During a merge (`MERGE_HEAD`), `agent:check --staged` intersects staged diffs across merge parents so merging `origin/main` validates only conflict-resolved or merge-introduced files instead of unrelated upstream commits.
- If a command times out or starts broad work unexpectedly, stop and narrow scope before retrying.
- Use latest-commit or staged validation for small iteration and post-merge repair.
- Run explicit PR-base validation once the implementation is complete and conflicts are resolved.
