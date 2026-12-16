# Manual relay recovery checks

These checks are only for developers in Codex Cloud. Use a trusted Linux checkout with Node 24, the repository toolchain and Chromium. Install workspace dependencies as usual, then build the CLI and relay from the same commit. The adapter uses the built private owner channel. Do not run it from unreviewed code or put this suite into CI or CD.

```sh
pnpm exec turbo run build --filter=./apps/cli --filter=./apps/relay --filter=./packages/internal/ui/connect
cd .codex/skills/hobo-relay-recovery
TMPDIR=/dev/shm node manual/adapter.mts
node --test manual/recovery.mts
```

Use a private temporary directory outside any Git worktree. The provider emulation constructs its own encrypted profiles, signed checkout fixtures and one-use grants. It must report zero sign-in prompts. Check both successful readback and response loss after a write. The recovery tests cover all ten-entry masks, crash recovery, cancellation, backoff and approval expiry.

The manual harness can repair the hosted Infisical folder only with an existing matching token session, a trusted binding or authorized discovery, and an existing, scoped one-use writer grant. It must never issue replacement identities, collect a provider password, write to another store or substitute a deployment token for a configuration credential. Bitwarden installations require the separate continuously available, deployment-pinned owner host in the relay and CLI guides. This private portal does not publish a production reader.
