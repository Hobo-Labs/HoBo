---
type: Runbook
title: "HoBo.CD runbook: Build ledger"
description: "Recording, yanking, qualifying, approving and retiring builds. Assembled from the Runbook section of packages/internal/cd/core/src/builds/README.md."
tags: [hobo, cd, runbook, build]
---

# HoBo.CD runbook: Build ledger

Recording, yanking, qualifying, approving and retiring builds. This page is assembled from the **Runbook** section of `packages/internal/cd/core/src/builds/README.md`,
which stays the source of truth; update that section and re-assemble. The
symptom index is [index.md](./index.md).

## Procedures

| Symptom | Meaning | Action |
|---|---|---|
| `build-artifacts-unverified` with `artifact-digest-mismatch` | The bytes at a coordinate are not the declared digest. | Treat as possible tampering. Republish the artifact from the build, or fix the manifest, and resubmit. Never edit the digest to match. |
| `build-manifest-invalid` | The document is not `hobo.cd.build-manifest/v1`. | Emit it with `writeBuildManifest`. The reason's `subject` names the field. |
| `build-secret-in-record` | A coordinate, label or source field carries a credential. | Rotate the credential. Move it to a `credentialRef`. |
| `build-action-ungoverned` on approve | The ledger was composed without an authorizer. | Pass the `CdAuthorizer` to `createBuildLedger` (WP18 compose). |
| `build-proposal-only` | An agent or other proposal-only principal tried to approve or yank. | A granted principal applies the proposal. |
| `build-journal-unreadable` | A build event body cannot be decoded. | Restore the stream from backup. Until then the build is unusable, by design. |
| `hobo.cd.build.retention.aborted` rises | The sweep found an unreadable `set.Created` or `env.PromoteRequested`. | Find the event by position in the reason, repair it, and rerun the sweep. Nothing was retired. |
| Builds unexpectedly retired | The rules above all said retire. | Retirement is final. Recording the same build again returns the retired record (same id). Promote newer builds. To keep builds longer, add a legal-hold label at build time or raise `keep_per_camp`. |
| Alias lookup returns nothing | No build, or two builds share the alias. | Use the `sha256:` id. Aliases are for humans. |
