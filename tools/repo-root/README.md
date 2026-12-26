# @hobo/repo-root

Finds the HoBo repository root and the tools pinned there, for tests and
tooling that read repository files outside their own package.

A path such as `new URL("../../../../.tools/cue", import.meta.url)` counts
directory levels from the file to the root. When the package moves, the count
is wrong and the path names a directory that does not exist. CI hid exactly
that for five packages (#5088, #5091, #5093, #5095, #5097): it sets
`HOBO_CUE_BIN`, so it never ran the broken fallback. `repoRoot` finds the root
by walking up to `pnpm-workspace.yaml`, so the path stays right wherever the
package lives.

| Export | What |
|---|---|
| `repoRoot(from)` | The directory holding `pnpm-workspace.yaml`, walking up from `from` (a file URL such as `import.meta.url`, a file path, or a directory). Throws when there is none. |
| `repoPath(from, ...segments)` | `join(repoRoot(from), ...segments)`. |
| `cueBinary(env?, root?)` | The pinned cue (`CUE_VERSION`): `HOBO_CUE_BIN` when set, else `.tools/cue/<version>/cue` under the root, else `cue` on `PATH`. Each candidate must print `cue version v0.18.1`; anything else throws with the remedy, never a silent default. |
| `WORKSPACE_MARKER`, `CUE_VERSION` | The marker file and the pinned cue version. |

```ts
import { cueBinary, repoPath } from "@hobo/repo-root";

const schema = repoPath(import.meta.url, "packages", "core", "data-models", "x.cue");
spawnSync(cueBinary(), ["vet", "-c", schema, record]);
```

`test/cue-binary.test.ts` resolves cue with `HOBO_CUE_BIN` unset, so every CI
run exercises the fallback developers use.

## Gates

TypeScript (`tsrs`), the package's Vitest suite, and CUE/protobuf for the
`ResolvedTool` record in `data-models/`. The pact in `contracts/` records that
the package owns no service boundary.

`pnpm --filter @hobo/repo-root run typecheck` checks `src/`, then `src/` and `test/`
together (`tsconfig.test.json`).
