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
