## Summary

-

## Package scope

- Workspace path (or repository-only) and reason for any shared files:
- Stack order and immediate base (link dependent PRs, if any):
- [ ] This PR has one independently testable purpose and changes at most one workspace package. Cross-package features use a PR stack.

## Documentation

- [ ] README/proof docs updated, or not needed because:
- [ ] If code/tooling changed, `npm run docs:freshness` passes.
- [ ] If package implementation changed, `npm run architecture:guard` passes with PACT/protobuf/CUE/parse/event evidence.
- [ ] If public CLI examples changed, `npm run docs:cli-lint` passes.
- [ ] If docs changed, `npm run docs:links` passes.

## Production observation

- [ ] Not needed: this change adds or alters no channel between two deployed components.
- [ ] A channel between two deployed components is added or altered, and one production observation of it carrying a value is linked here (a run, a log line, a status read): <!-- link --> . Until it is, the change is built, not done (AGENTS.md "Channels between deployed components need one production observation").

## Testing

- [ ] `npm run architecture:guard`
- [ ] `npm test`
- [ ] `npm run docs:cli-lint`
- [ ] `npm run docs:links`
- [ ] `npm run docs:coverage`
- [ ] `npm run docs:freshness`
- [ ] `node scripts/checks/sdk-contracts.ts`

## Notes / limitations

-
