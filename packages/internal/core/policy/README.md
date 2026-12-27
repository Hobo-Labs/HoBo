# @hobo/policy

Production policy decision model and built-in TypeScript engine. S3-07 (HOBO-633)
promotes agent guardrails (FR-022, BR-011): per-action-class approval gates,
`spendCapUsd` enforcement, and destroy protection with event-sourced
`policy.Decided` facts.

`canAgentProceed` releases a `require-approval` decision only when every
approval obligation on it has a matching `policy.ObligationSatisfied`. It and
the posture evaluator combine their obligations with `conjunction` from
`@hobo/core/decision`: a failing clause or finding denies, an unknown one keeps
the result unknown, and an empty set is decided explicitly.

Canonical JSON keeps every own key of a parsed object as data, so a context key
named `__proto__` stays in the request and changes its `inputHash`.

Decision evidence can name the policy pack that decided, as
`evidence.pack: { id, version }`. The parser keeps it in the decision, in the
`policy.Decided` event and across the WIT record, and refuses a pack that names
only one of the two.

## Exports

- `@hobo/policy` — policy IR parsers plus agent guardrail evaluation.
- `@hobo/policy/guardrails` — agent guardrail surface only.
- `@hobo/policy/deployment-release` — the release record of a public application
  and the one evaluator every surface asks. It has no Node dependency, so a
  browser can run it.

## Decision requests and evidence

`inputHash` binds a decision to the request it answers. It is `sha256:` plus the
lowercase hex SHA-256 of the canonical JSON of `schemaVersion`, `subject`,
`action`, `resource`, `phase` and `context`, with an absent `context` hashed as
`{}`. Canonical JSON sorts object keys at every depth and keeps array order,
because order can carry meaning. It refuses values that `JSON.stringify` would
change or drop, such as `NaN`, `undefined` and class instances.

- **Untrusted decisions:** pass the request to `parseDecision` or
  `fromWitDecisionRecord` when the decision comes from a guest component. Without
  it, only the format of `inputHash` is checked, not which request it answers.
- **Vocabularies:** `SUBJECT_KINDS`, `PHASES` and `EFFECTS` are part of the wire
  contract. Removing a member makes stored decisions that use it unparseable.
- **`context.dataClassifications`:** the one context key with fixed semantics.
  When present it must be an array of `DATA_CLASSIFICATIONS`, so packs read it
  without parsing it again. `data-models/compliance.cue` repeats that list, and
  both must change together.
- **Other contexts:** `context` may be an array or a scalar. Neither can hold the
  `dataClassifications` key, so neither is checked for it.
- **Event ids:** the default `policy.Decided` id ends in the first 11 hex
  characters of `inputHash`. Using more would change every derived id.
- **`evidence.engine`:** required, because two engines can decide one request
  differently and a replay must know which one decided.
- **Malformed text:** `parsePolicyIrDocument` throws the `SyntaxError` from
  `JSON.parse`, not a `PolicyIrValidationError`.

## Agent guardrail rules

- **Classification** checks the most dangerous class first, so an action that
  names both `destroy` and `deployment:apply` is a destroy. An unrecognised
  action is `write`, never `read`, which policies often allow automatically.
- **Destroy protection** is separate from the class policy, and a destroy must
  pass both. The grant can come from `policy.destroyGrant`,
  `context.destroyGrant` or `context.destroyGranted`. Any one is enough, and only
  the boolean `true` counts, because the context is caller-supplied.
- **`spendCapUsd`:** absent or `null` means no cap, and `0` means every action
  with a cost needs approval. Spend exactly at the cap is allowed. An action with
  no cost passes even when the agent is already over its cap.
- **`allowedApprovers`:** an empty list means any approver. The class gate and the
  spend gate each check it, and a change to one check must be made to both.
- **Spend inputs:** a metering view entry is a number or an object with `cost`.
  Callers name the estimate `costEstimateUsd` or `estimatedCostUsd`.
- **Rounding:** `roundUsd` rounds to cents in binary floating point, so half-cents
  go either way: `1.005` becomes `1.00` and `10.005` becomes `10.01`. Changing it
  moves every spend gate boundary and the amounts in new audit records.
- **Release:** an approval must match the obligation's `id`, `effectRef` and
  `agentId`, and its `action` when it has one. Spend cap obligations have none. An
  allowed decision also needs its `agent.GuardrailCleared` event, which executors
  wait for.
- **Event order:** streams do not guarantee order, so
  `rebuildAgentGuardrailState` sorts by `seq` before it reads the events.

## Residency and community Flux packs

`evaluateResidencyPolicy` does not work out geography. The caller passes the
verdict of `evaluateResidency` from `@hobo/core`, whose fields
`ResidencyVerdictInput` repeats. The default pack denies a conflict for `pii`,
`phi`, `pci` and `secret` data and warns for the rest. It denies an unmapped
region for all data. Every allow carries an obligation that names the
jurisdictions it relied on.

`evaluateCommunityFluxPolicy` denies the listed workload classes on the community
tier. An Orbit or Git preview does not waive that denial.

## Deployment releases

`data-models/deployment_release.cue` holds the release record. It names the
verified bundle, provider and model sign-in path, the owner's decision, the legal
review, support cover, the rollout stage and the evidence for first use, offline
use, costs, backup, recovery and cleanup. Every part that nobody has supplied yet
says what it `needs`. An approval without a reviewer, a stage without an
accountable person, or a pilot without invited accounts does not parse.

`evaluateDeploymentRelease` admits a new deployment only when every part holds.
Otherwise it returns every refusal, each with its own code. The caller says whether
every image is pinned to a digest. Evidence ends on its
own expiry date or 30 days after its check, whichever comes first. A stop applies
until a record with a later version replaces the stopped one. A failed offline
proof is recorded as `withdrawn`, which removes the claim from the release. The
`internal` stage with a `restricted-pilot` decision admits its one invited install
while evidence is `missing`, because that install is what produces it.

## Control evidence packs

`data-models/compliance.cue` holds the registry of evidence refs, closed for
each kind. `ControlEvidenceRef` is typed from it, and `parseControlEvidencePack`
rejects a ref that is not registered or is cited under another kind. Each fact
has one ref: a gatekeeper decision is `event-stream:gatekeeper.Decided`, not a
gate. To cite new evidence, register its ref after the stream, gate, artifact or
retention rule ships, then run `pnpm run codegen`.

Every malformed pack is refused with a `ControlEvidenceParseError`, including a
control or evidence entry that is not an object.

A control is `implemented` when its cited evidence covers it, `partial` when the
evidence ships but covers only part of it, and `planned` when none ships.
`evaluateControlCoverage` counts only `implemented` controls as satisfied. With
all its evidence available, a `partial` or `planned` control is still reported
as `status:partial` or `status:planned`, and the OSCAL export marks it
`not-satisfied`.

The NIST SP 800-53, SOC 2 and GDPR seed packs are starting vocabularies, not
compliance claims: HoBo exports evidence for an external program and does not
attest. These seed controls are `partial`:

| Control | What ships | What the evidence does not cover |
|---|---|---|
| SA-11, CC4.1 | Conformance reports; SA-11 also cites the CycloneDX SBOM of released images | Evaluation of the tenant's own application |
| SI-12, Art.17 | `hobo erase` records `subject.ErasureRequested` and projections redact the subject | Proof that keys were destroyed |
| AU-6, CC7.2, Art.33 | OCSF export (`hobo attest` exports the credential audit) | Review, anomaly detection and breach notification |
| CC6.3 | `connection.Revoked`, kept in the never-compacted credential audit | Removal triggered by a role change or termination |
| C1.1, Art.25 | The residency policy, applied to declared classifications | Discovery and recording of classifications |
| Art.44 | Residency verdicts in gatekeeper decisions | Decisions that `hobo verify` prints without storing, and the jurisdictions an allowed transfer relied on |

## OSCAL export

The exports follow the vocabulary of OSCAL 1.1.2 without depending on its
schemas. The same input always gives the same document: UUIDs come from a digest,
never from randomness or a clock. The full document is not a wire record. Only
`OscalExportSummaryRecord` is.

`emitOscalAssessmentEvidence` accepts a coverage report that lists one control
twice with the same missing evidence and throws a `TypeError` when the two
entries differ, rather than reporting the last.

## Verification

```sh
pnpm --filter @hobo/policy test
pnpm --filter @hobo/policy test:contract:consumer
```

## Ordering

`semver-gte` posture clauses parse versions into the core SemVer type and compare them with `@hobo/core/order`, so large numeric prerelease identifiers compare exactly.
