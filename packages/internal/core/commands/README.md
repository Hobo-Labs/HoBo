# @hobo/commands

HoBo command-line **shell and command factories** — parser, verb registry,
renderer, dispatch seam, offline `hobo new` scaffolds, and un-injected stub
handlers for the local developer loop.

The **product** `hobo` / `hobo-mcp` binaries ship from **`@hobo/cli`**
(`apps/cli/`), which injects default runtimes so lifecycle verbs run end to
end. This package is the library surface (`dispatchCommand`, `CANONICAL_VERBS`,
command factories). Prefer `@hobo/cli` for end-user CLI use.

Use `createCommandShell` from `@hobo/commands/shell` to supply just the commands
a host needs. It shares dispatch, rendering and the canonical verb registry with
`createHoboCli`. Only `createHoboCli` installs the default command factories.

**Dual-bin / install story:** the composed product bin is `@hobo/cli`. Treat
this package as the shell/factories dependency, not as a second product CLI.

`hobo new my-app --template starter.cli.api` scaffolds the API starter from
the `@hobo/patterns` catalog. The other IDs are `starter.cli.agent` and
`starter.cli.fullstack`. An omitted selector uses
`starter.cli.api`. A short name such as `api` resolves only when one catalog
manifest declares it. Scaffold metadata and receipts always record the full ID.
The scaffold validation tests run the generated project's own `node --test` and
`tsc --noEmit` with a 120-second bound, so a cold CI filesystem does not fail them.

The product `hobo build` produces executable Node bundles, real WASM components,
or complete OCI image archives. It checks codegen freshness first and atomically
replaces artifacts and their manifest after a successful build. Product WASM
builds require the real componentizer toolchain. Product container builds use a
service Dockerfile through Docker Buildx or self-hosted BuildKit
(`HOBO_CONTAINER_BUILDER=buildctl`). Tests that need synthetic
component bytes inject their own `componentize` function.
The build digest test compares `hobo build` with a direct `@hobo/runtime-componentize`
call. That package records the expected digest beside its toolchain pins.

## Yard deployment

A `YardRuntime` passed to `createYardClient`, `createUpCommand` or `createDownCommand`
selects its deployment authority explicitly. Use `deployment: { kind: "cloud" }`
for the gateway and orchestrator, or `deployment: { kind: "cd", cd, buildManifest }`
to promote builds and reconcile a Camp. CD teardown checks for outstanding resources
in the original deployment journal before reporting success.

A budgeted hosting request stays with its hosting supervisor across retries and
teardown, including a restart between taking a financial hold and recording its
reservation. Reconnect that supervisor and use the original budget ID to retry.

## Project id

`hobo up` saves a new project id in `.hobo/project.json` before deployment.
A build that writes a CD delivery manifest also saves the id if it is missing.
Commit that file. The id is random, is not a secret and
says nothing about the folder, the machine or the person.

The id is the deployment id: it keys the deployment record and, with the tenant,
decides which provider resources the project owns. Two projects with the same
folder name never share one. Moving, renaming or cloning a project keeps it.
`plan`, `down`, `status` and the other verbs read the id and never save one; until
it exists they use an `unsaved-…` id that no deployment can be recorded under.

- `HOBO_PROJECT_FILE_INVALID`: the file does not hold an id. HoBo keeps it as it is;
  restore it from version control.
- `HOBO_PROJECT_ID_MISSING`: live resources are recorded under the folder name and
  the project has no id. `up` and `down` change nothing. Run `hobo import`
  if the resources are this project's, or rename the folder if they are not.
  Only an authorized account can see the resource names.
- `HOBO_HOSTING_AUTHORITY_REQUIRED` means the old deployment has a hosting
  budget. Resolve it with the owning supervisor before assigning an id.

A CD grant or trusted publisher that names a project must name this id. The
cost estimate still shows the folder name, as a label only.

## Surface

The [canonical verb list](../../../../docs/reference/cli-verbs.md) comes from
`@hobo/cli-shell`. The registry and [generated agent references](../../../../docs/agent-docs/llms.txt)
follow that list; `scripts/regen-agent-docs.mts` rewrites them under the repository's
`docs/agent-docs`, found with `repoPath` from `@hobo/repo-root`. To check local hosting, run `hobo doctor`. Run `hobo up`
from the Bindle directory to deploy.

Global flags: `--json`, `--camp <camp>`, `--cwd <path>`, `--verbose`, `-q`, `--help`.

An unwired command exits with status 1. Its `--json` response contains
`ok: false`, `status: "not_implemented"`, and `code: "HOBO_CLI_STUB"`.
The composed `hobo doctor --offline --json` command reports the selected local
backend and actionable setup guidance without contacting cloud providers. Use
`hobo --help` to discover the doctor command and other canonical verbs.

Yard desired-state delivery retains resources omitted from a declaration by
default; use `--mode complete` to remove them through the deployment gate.
Broker placement and budgeted hosting refuse an explicit `--mode` until their
execution paths can honor it. `hobo up
--what-if` and `hobo down --what-if` report changes without applying them and
require the current CD Set to have a converged observation. `--dry-run` and
`--preview` are aliases for `--what-if` on these two commands. Revision selectors
and rollback cannot be combined with `--what-if`; rollback restores the prior
Set exactly and cannot be combined with `--mode`.
Both previews compare against one set of recorded resources, read from the
deployment's stream or, for unbudgeted CD delivery, from the converged
observation. `hobo plan` and both previews show an account that may not use the
deployment what they show when nothing is deployed. An account with the same
name from another sign-in issuer is a different account.

When `plan`, `up`, `down` or `dev` succeeds, its message ends with
`Execution: <label>.` and `data.execution` holds the record from
`@hobo/core/execution-evidence`. A plan and every `--what-if` add
"Preview only, nothing changed." before the label. The composition root passes
the record as `execution` to `createPlanCommand`, `createUpCommand` and
`createDownCommand`; without one the output has no label. `dev` reports a
local emulator, or this computer when the component host is `oci`. A hosted plan
without a session is labelled "Needs your account". `withExecution` adds the
same line to a command built elsewhere and leaves refusals and results that
already carry a label unchanged.

An uncertain provider apply returns `needs-human` immediately and does not
route the resource to another provider while reconciliation is required.

Budgeted hosting plans require a trusted Yard binding before reading budget
evidence and reject target selectors that the hosting authority cannot verify.
`up --what-if` uses the same session selection as `up`, including an anonymous
session when `--anonymous` or `--temporary` is selected.

`createPlanCommand` accepts `previewLocalUp` for a host whose `up` runs the
source Bindle on this computer. The plan then shows that preview, or the same
refusal, and estimates costs from the source Bindle. When the preview returns
`undefined`, or a host passes none, the plan places the resources in
`hobo.bindle.json`, or in the compiled source when that file is absent.

`hobo plan` estimates hosting costs when the project has a `hobo.costs.json` file
beside its Bindle. `hobo up --what-if` does too when a deployment runtime is
configured; the preview for the local Yard shows no costs.

```json
{
  "usage": [
    {
      "resource": "web",
      "retainedGib": "0",
      "backupGib": "0",
      "dailyEgressGib": "1",
      "dailyBuildMinutes": "2"
    }
  ],
  "quotes": {
    "region": "west",
    "currency": "USD",
    "minorDigits": 2,
    "accounts": ["owner"],
    "requiredFeatures": [],
    "needsPrivateNetwork": false,
    "cpuMilliPerService": 500,
    "memoryMibPerService": 256,
    "maxFirstMonthCost": "5",
    "terms": [
      {
        "id": "current-host",
        "choice": "stay",
        "source": "https://example.com/pricing",
        "quotedDay": 20810,
        "validUntilDay": 20840,
        "region": "west",
        "currency": "USD",
        "payer": "owner",
        "account": "owner",
        "features": [],
        "privateNetwork": false,
        "maxServices": 1,
        "maxCpuMilli": 1000,
        "maxMemoryMib": 512,
        "serviceDay": "0.2",
        "egressGib": "0",
        "buildMinute": "0",
        "credit": { "asset": "USD", "amount": "8", "expires": 20840 }
      }
    ]
  }
}
```

List every Bindle resource in `usage`. `--region` replaces the region in
`quotes`, so rates for another region are excluded. Days count from 1970-01-01. The text
output shows each option's cost before and after credit, when the credit expires,
the change from current hosting, the cost that remains after a stop, the dated
rate source and the model cost. `--json` returns the same amounts and reason
codes in `data.costs`. A resource without declared usage gives a refused
estimate with no totals, and the plan itself still succeeds. A file that is not
valid stops the command with `HOBO_PLAN_COSTS_INVALID`. The estimate does not
cap an invoice. `monthlyCostAfterCredit(statement)` gives the selected option's
monthly amount once its credit ends, or nothing when the estimate is refused.
The format is described in
[`@hobo/economics-pricing`](../../economics/pricing/README.md).

Each priced option also has an approvable quote in `data.quotes`, keyed by option
id. To compare your bills with the quote you accepted, save it in
`hobo.billing.json` beside the Bindle, with the current billing period and the
charges your provider lists:

```json
{
  "quote": {
    "currency": "USD",
    "minorDigits": 2,
    "window": {
      "start": "2026-12-23T00:00:00Z",
      "end": "2027-01-22T00:00:00Z"
    },
    "resources": [
      { "resource": "hosting", "amount": "6", "stoppedAmount": "0" },
      { "resource": "disk", "amount": "1", "stoppedAmount": "1" }
    ]
  },
  "period": {
    "start": "2026-12-23T00:00:00Z",
    "end": "2027-01-22T00:00:00Z"
  },
  "charges": [],
  "modelUsage": {
    "name": "Nod Usage",
    "url": "https://nod.n8n.io/docs/use/spending/"
  }
}
```

`hobo plan` then shows the monthly projection, the actual charges to date and the
items that are not settled, each in its own section. It gives one renewal
warning with the options to stop or change hosting, and links to the page that
bills model usage. The stopped cost assumes that storage is kept. `hobo down`
removes stored data too, so it is not that stop. `--json` returns the comparison and the cause of each
difference in `data.billing`. A missing bill is shown as unknown. The command
reads only this file: it never contacts the provider's billing, stops the app or
changes its host. Remove account numbers and names from the charges before you
save or share the file. A file that is not valid stops the command with
`HOBO_PLAN_BILLING_INVALID`. The charge fields are defined in
[`billing_record.cue`](../../economics/pricing/data-models/billing_record.cue).

If a provider call may have changed infrastructure, `up` reports
`needs-human` and stops retries or routing to another provider until the
uncertain effect is reconciled. Any existing budget hold remains reserved.
`waiting` means the bounded convergence passes have not completed.

Every flag is declared in [`@hobo/cli-shell`](../cli-shell/README.md):
verb flags in `src/shell-options.ts` and subcommand flags in
`src/subcommands.ts` (`VERB_SUBCOMMANDS`). A handler is a
`CommandModule<"verb">`, so it can read only the flags its verb declares; an
undeclared read does not compile. The shell resolves a subcommand from the
positional words (two words, then one, then the verb's default) and passes the
flags it declares in `flags.subcommandOptions`. Any other flag is refused with the usual
`Unknown option` usage error; `cd` and `incident` accept no other shell
flag beside the global ones. `cd`, `incident` and `serve` run without a Bindle in the working
directory. `@hobo/cli`'s `test/cd-md-examples.test.ts` runs every
`apps/cli/CD.md` example against the built binary. Command overrides
passed to `createHoboCli`, `createCommandShell` and `createCommandRegistry` are
`VerbCommands`, so each one is checked against its own verb; an untyped handler
does not compile there. The registry hands the dispatcher a `RegisteredCommand`.

`hobo ci` shows setup help. `hobo ci enable` (alias `connect`) connects a GitHub
repository; `list`/`ls`, `inspect`, `logs`, `grep`, and `rerun` operate on its
GitHub Actions runs through the GitHub REST API with installation tokens of
HoBo's GitHub App, minted from the owner's store session. `status` inspects
the relay connection. A sole Git remote is selected automatically; pass
`--remote <name>` to select among several. After connection, use `runs-on: hobo`
in an Actions workflow and push a commit. `hobo ci --help` also lists `hobo ci deploy` and its options: the composed product's verb for deploying the hosted relay to Vercel from a git ref (preview by default, `--dry-run` sends nothing); this package only owns its help text and passes its options through to the `ci` command untouched.

CI works in ordinary Git repositories without a Bindle. The shell handles output,
cwd and help flags;
the composed CI handler strictly parses its own setup options. TypeScript and
the shell dispatch contract tests pin this boundary; the existing envelope
protobuf/CUE contracts continue to describe the command output.

This package exposes `dispatchCommand` for MCP parity; the composed MCP binary
ships from `@hobo/cli` (`hobo-mcp`).

When a Yard uses continuous delivery, `hobo down` checks the deployment journal
against the Camp's physical resource inventory. An active resource recorded by a
direct deployment can share its name with a resource created by a different
Set. If the Camp lacks the original resource's physical ID, teardown exits with
`HOBO_TEARDOWN_UNVERIFIED` and lists the affected names in
`data.unverifiedResources`. The same result applies if the deployment journal
still records active resources after the Camp reports convergence. The owning
Yard can complete teardown and record each destruction. A repeated `down` on
an empty estate succeeds.

## Organization catalogs

When the runtime has `catalogs`, `hobo plan` applies the catalogs of the organizations that govern the project, using the signed-in account. It refuses a provider that `hobo up` would refuse, and shows the owner's reason. A resource that already runs stays on its provider unless an owner blocks that provider.

## Usage

Library consumers import from `@hobo/commands`. A caller that only needs the verb
catalogue and the argv parser imports `@hobo/commands/argv` (`CANONICAL_VERBS`,
`parseArgv`), which loads neither the commands nor the compiler.

For a local shell binary without the
composition root, run the built entry with Node (factories may return stubs
until runtimes are injected):

```bash
pnpm exec turbo run build --filter @hobo/commands
node packages/internal/core/commands/dist/bin/hobo.js --help
node packages/internal/core/commands/dist/bin/hobo.js new my-app -t starter.cli.api
```

Product composition (recommended for end-to-end local lane):

```bash
pnpm hobo --help          # root script: builds @hobo/cli on first use
# or: node apps/cli/dist/bin/hobo.js --help
```

**Pre-release:** `@hobo/*` is **not published to npm** as a stable external
install story yet. Prefer the monorepo workspace until publish hygiene lands.
The composed product provides persistent self-hosted local deployments and
explicitly selected live provider paths; see [`apps/cli/README.md`](../../../../apps/cli/README.md).

JSON helpers come from `@hobo/core/json`; the `JsonObject` and `JsonValue` types are imported from the `@hobo/core` root so the bundled CLI SDK declarations name each type once.

## Contracts

- `contracts/cli-command-path.pact.json` — shell ↔ command registry boundary
- `contracts/hobo-new-scaffold.pact.json` — scaffold boundary
- `../app-build/contracts/cli-componentize-boundary.pact.json` — build ↔ componentize boundary

[The application build engine](../app-build/README.md) owns build manifests,
artifact packaging and componentization. Its Protobuf and CUE contracts live
in `../app-build/data-models/`. The CLI parses arguments, renders errors and
hands the resulting artifacts to deployment. The patterns package validates
the generated starter files.

## Executable application generation

The command delegates generation, tree ownership and compiler work to
[@hobo/codegen](../codegen/README.md). The commands SDK keeps the same public
exports and bundles this private workspace.

`hobo codegen` selects the app's source of truth. Explicit
`.hobo/sources/zod/resources.json` metadata uses the recursive schema engine;
ordinary TypeScript applications use their `tsconfig.json` and compiler-resolved
module graph. Canonical `hobo new` projects combine catalog seed regeneration
with the compiler-backed app imprint. Customized starter metadata follows the
actual TypeScript app rather than requiring a fixture-shaped JSON migration.
`hobo stub` and the build freshness gate select the same engine.
A codegen failure, including one raised while selecting the engine such as an
unreadable `tsconfig.json`, is a failed reply with the error's code and a fix
that matches it: drift asks for `hobo codegen` or `hobo stub`, a busy lock asks
to wait for the other run, and a source error names the file to fix.

`hobo dev` serves the checked-in tree and does not regenerate it. When the
project has `.hobo/generated/codegen-manifest.json`, it runs the same comparison
as `hobo codegen --check` before it starts and stops with `HOBO_CODEGEN_DRIFT`
on a stale tree, because an old generated runtime keeps the defects that a newer
HoBo fixed. It waits up to ten seconds for a codegen run that is still writing.
A read-only project starts with a notice that it was not checked. Projects
without that manifest, such as an unchanged starter, start without the check. An
app that was built earlier and is started directly is not checked, so rebuild it
after an upgrade.
The compiler itself loads on first use: modules import TypeScript's types only and reach the API through `typescript` from `../codegen/src/lazy-typescript.ts`, the shared declaration cache is created on first compile, and esbuild is imported only when a build or bundle runs, so commands that never compile anything (including `--help`) do not pay for loading either. The SDK bundle points `ts-autocode-grounding`'s own TypeScript import at the same lazy module.

### TypeScript app imprints and native builds

Compiler-backed imprints preserve imported and nested types, generics,
overloads, class constructors/methods, namespaces and reexports through
`typeof import` bindings. Runtime modules are bundled with the original
TypeScript configuration, including `paths`/`baseUrl` and workspace-local
imports. Generation checks source diagnostics and bundles code without
executing application modules.

The imprint manifest hashes raw bytes for compiler and bundler inputs, including
JSON, binary assets, authored declarations, package metadata and extended
TypeScript configuration. Packaged HTTP deployment checks every remaining input,
including workspace sources, before loading the build. Removing source files
for distribution is supported; changing an available input requires rebuilding.
External input verification stays within the workspace declared by authored
package or pnpm metadata and rejects paths or symlinks escaping that boundary.

Entrypoints come from explicit engine options, package entry/export metadata,
conventional app/index files, or compiler dependency graph roots (including
cycles). Dependencies stay behind their authored exports and lazy imports;
importing the generated client does not eagerly initialize dynamic-only modules.

Generated `app.ts`, `bindings.ts`, trainable registrations and runtime assets
live under `src/_generated/app-imprint`; their manifest lives under
`.hobo/generated/app-imprint`. These narrow ownership boundaries preserve
neighboring generated models. Ambient trainables compose the existing grounding
registrations; `trainableMappings` links erased source declarations to actual
async calls in `app.trainables`. An exported local runtime declaration with no
implementation or executable registration fails generation rather than
producing a missing runtime export.

```bash
hobo codegen
hobo codegen --check
hobo stub --check
hobo build
```

For an app imprint without explicit service declarations, the auto build target
packages a real Node app at `.hobo/build/node-app/app.mjs`, together with its
runtime chunks and assets. Its manifest records hashes for every packaged
file. Standard Node can import `createAppClient()` / `getAppModule(path)` and
call the original application exports; no TypeScript loader or original source
tree is required. Explicit service declarations retain their component/container
build path. An explicit wasm/container request never silently returns Node
output. Build refuses stale codegen and preserves previous output on that
refusal. `packageTypeScriptAppArtifacts` also packages runtime assets beside a
separately compiled imprint client.

The product loader adapts a declared app's exported `api.run` or fetch handler
to the existing Bindle HTTP port. When source is unavailable, it can load the
packaged app after verifying the manifest's artifact hashes and any remaining
source hashes. `hobo up` serves that application persistently; `hobo down`
closes it.

### Nested schema APIs

The metadata engine reads the configured WIT/resource/scope/Bindle sources
(`../codegen/src/types.ts`). Resource schemas support nested objects and arrays,
optional and nullable values, literal/enum values, tuples, records, unions,
intersections, exclusive variants, and references including recursive resource
and named definition graphs. Parsing produces the recursive generated
`CodegenFieldSchema` Protobuf record. Sparse arrays and tuples are rejected before
durable writes, so JSON serialization cannot turn missing elements into invalid
stored values. Unknown schema kinds fail with a source
error instead of becoming an untyped field. WIT marker checks in this metadata
path identify its package/world; the componentizer owns actual WIT/component
compilation.

The generated `api-tree.ts`, `hooks.ts`, `steps.ts`, `workflows.ts` and
`resource-runtime.ts` are implementations. Bindings and provider-option types
represent the same parsed model. The generated runtime accepts the application's
existing core EventStore, writes version-checked resource facts, rebuilds
projections, maintains snapshots, and delivers real subscriptions. Its workflow
adapter uses the existing runtime workflow engine, claims a fresh run before
execution, and resumes committed steps after reopening the durable store.
Retrying a terminal run returns its recorded result without executing it again.

```ts
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import {
  api, createGeneratedRuntime, configureGeneratedRuntime,
} from "./src/_generated/api-tree.js";

const store = createRuntimeLocalEventStore({ dataDir: ".hobo/data" });
const runtime = createGeneratedRuntime({ store, tenant: "local", project: "shop" });
const unconfigure = configureGeneratedRuntime(runtime);
// Use api.resources.<declared-name>.query/get/put/remove/subscribe.
// The host owns its EventStore and authenticated actor/tenant context.
unconfigure();
runtime.close();
store.close();
```

Generated apps using this runtime install `@hobo/core`, the configured runtime
package (default `@hobo/runtime-core`, including its `/replay` export), and the store
adapter they instantiate (for the example, `@hobo/runtime-local`). No hosted
broker or relay is needed. Query/subscription hooks call the configured API;
`registerStep` installs executable implementations with schema-checked inputs
and outputs; `registerWorkflow` accepts an implementation or an ordered step
pipeline. Missing implementations throw before producing a successful result.

### Verification and contracts

The CLI and HOBO Vitest configurations load the installed TypeScript compiler
through Node. Native compilation, packaged-app execution and existing test
deadlines remain enforced without transforming the compiler's internals in Vite.
Compiler/process acceptance runs one isolated test file at a time to fit bounded
runners; concurrent-writer and provider race checks still run inside their owning
tests.

The tests execute the product paths, not only emitted string comparisons:

- `../codegen/test/typescript-project-codegen.test.ts`: imported/nested/generic types,
  classes, overloaded functions, native packaged aliases and assets, virtual
  seed repair, and real grounding artifact application.
- `typescript-cli-integration.test.ts`: a plain tsconfig project through
  codegen, check, stub and build freshness selection.
- `starter-end-to-end.test.ts`: all four starters through scaffold, codegen,
  build and actual handler execution in plain Node.
- `declared-trainable-codegen.test.ts`: its ambient-class cases run the TypeScript compiler over a fixture project, about 6 s for the first case alone, so that group allows 60 s per case instead of the 10 s default, which a loaded machine exceeded.
- `dev-verb.test.ts`: `hobo dev` boot and serve. HoBo CI's cold dev loop runs
  it offline through `pnpm --filter @hobo/commands` after building this
  package's dependencies. `--port` is read with `readInput` and the CUE
  `#PortNumber` check from `@hobo/core`: a missing port lets the dev server
  choose, and an invalid one (`abc`, `1.5`, `65536`) is refused with
  `HOBO_CLI_USAGE` instead of serving on the default port.
- `apps/cli/test/starter-deployment-end-to-end.test.ts`: all four starters
  through actual product deployment, HTTP requests and teardown after source
  removal.
- `../codegen/test/generated-runtime-execution.test.ts`: strict compilation of all generated
  code, nested CRUD, subscriptions, typed steps, durable workflow resume and
  tenant isolation against a real SQLite store.
- `../codegen/test/nested-schema-execution.test.ts` / `../codegen/test/codegen-schema-contract.test.ts`:
  executable recursive validation, positive/negative Protobuf/CUE fixtures,
  exclusive variants, literals and closed objects.
- `../codegen/test/codegen-tree-safety.test.ts`: path/ownership/symlink refusal, transactional
  rollback, concurrent-writer exclusion, SIGKILL recovery and exact binary-byte
  preservation. The persistent `.hobo-codegen.lock` SQLite file uses an OS-released
  transaction lock; interrupted filesystem swaps are restored from the staged
  recovery journal before a later codegen, build or freshness check proceeds.

`../codegen/data-models/project_codegen.proto` and CUE define schema, artifact and generated
resource event payloads. `../app-build/data-models/build_manifest.proto` / CUE include actual Node app
artifacts. The event-family registry names generated mutations. CLI boundary
contracts, compiler tests and real execution tests protect these paths together.

## Teardown handoff

When `hobo down --json` cannot verify completion, the result includes a
`data.handoff` for the deployment operator with the limitation, missing
evidence, and next action. Support can share that object without exporting
the raw deployment progress. A verified teardown has no handoff.

For budgeted hosting, an unfinished teardown gives the supervisor's reason and
points to `hobo cd hosting-status`. Rerun `hobo down` to continue it. A resource
that the supervisor kept is named in the message and in `data.keptResources`,
because it still runs and bills at its provider.

`hobo down` destroys nothing until every resource that can hold data has
recovery evidence. State it with a repeatable flag, for example
`--recovery orders=backup:snapshots/orders-0142`; `rollback:<reference>` and
`waiver:<reason>` are the other forms. `hobo ci down` and `hobo cd down` accept
the same flag. Without it the command exits 1 with
`HOBO_TEARDOWN_EVIDENCE_MISSING`, and `data.handoff` names each resource and
the command to run. The evidence is recorded before the first destroy. Once a
teardown has started, a rerun resumes it without the flag. A teardown that was
refused or never started needs the flag again.

The gate records what the operator states. These parts are still open:

- HoBo does not check that a backup exists or restores. Drain, backup, restore and destroy on hosted accounts are not proven yet (HOBO-852, HOBO-859).
- Preview expiry, and resources removed from a Bindle by a later `up`, are destroyed without this evidence.
- A component's `withVolume`, `withBindMount` and `withLifetime` settings are not part of the deployment plan. HoBo creates no storage for them, so `hobo down` does not ask about data a container keeps outside a declared data resource.
- Budgeted hosting keeps its own retention approval and does not read `--recovery`.

## Review a source before building

`runSourceInspection` from `@hobo/commands/inspect-source` renders the same CLI envelope
as other commands. It accepts `inspect source` for a local checkout without
requiring an existing project, login or Yard. Its help is generated with the
same example the shell test loads as `hobo.import.json`. Run
`hobo inspect source --help` to see the import precedence and how to correct
an invalid port. Use `--json` for setting origins, missing fields and plan
digests. An incomplete result has a nonzero exit code and no build request.

The command passes settings through the app-loader CUE parser and uses the
existing CLI result contract. It does not add a wire verb or a remote PACT.
Only allowlisted settings are supported. The source pin covers detected
build inputs. Folder reviews withhold the build request until a trusted builder verifies and pins the full source revision.

Its Vitest configs import the shared settings from the root `vitest.config.ts`
or `vitest.core.config.ts`, never from the repository's `scripts/` through `../`.

## Shared test fixtures

The build, delivery-boundary, desired-state and hosting-budget tests import `createFakeDelivery` from `@hobo/deployment-client/testing/cd-delivery-fakes` and `hostingFixture` from `@hobo/deployment-client/testing/hosting-fixture`, a declared dependency, so turbo builds it first and impact selection sees the edge.
