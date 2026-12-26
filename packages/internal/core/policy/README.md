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
