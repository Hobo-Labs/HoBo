---
name: verify-owner-session
description: Check HoBo owner-device session recovery, protected read retries, pairing and relay delivery against formal models and synthetic failure traces.
---

# Verify owner session recovery

Run manually from the repository root with Node 24, installed workspace dependencies and Z3 4.15.4. The repository pins the solver in `mise.toml`. For an offline run, set `HOBO_Z3` to its executable.

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-owner-session
```

Use only a trusted checkout. The runner executes generated page code, TypeScript checks, TLA+ models and solver queries. It needs no credentials, live account or running preview. Keep these checks out of deployment workflows. A missing check, timeout, unexpected solver result or missing counterexample fails verification.

## What the checks establish

| Model | Property | Bound |
| --- | --- | --- |
| VercelAccess | The owner can recheck refused access without requesting a grant. After device approval, an unavailable team or project check permits an explicit recheck with the same grant. A changed entry, scope or authority prevents saving. | One refused credential, one grant, one target and one decision to save |
| VercelSave | A replacement needs store ownership and project approval. A refusal before dispatch sends nothing. A confirmed Bitwarden rejection of a create or rotation ends the attempt with one dispatch and no pending write. A missing or conflicting provider receipt keeps the write on hold. A missing entry after an acknowledged write permits up to three reads. A concurrent no-op or a failed final check after exact value and revision confirmation allows recovery without replay. After a completed write loses its outer reply, only matching readback and verified project access can finish the operation. Rechecks cannot restart device approval. | One device grant, one entry, one dispatch and one retry decision |
| RelayAccess | An owner-directed retry checks the saved relay token and policy. Changed scope or removed entries prevent writes. Pending values require approval after successful verification. A corrected account with no pending values requires no write. | One connected store, one installation and a Boolean for missing settings |
| OwnerRecovery | Reuse-only cannot request credentials. Each host requires fresh approval. A missing, invalid, deleted, expired or revoked selection stops recovery. Only transient reads repeat. | Two hosts, three attempts per read, 230 states |
| OwnerSettlement | A restart can finish local cleanup only after a prepared write records a terminal outcome. Saved sign-in access requires durable cleanup. Recovery sends no new write or grant request. | One dispatch, one restart, one binding difference and one side marker |
| OwnerFallback | A trusted independent reader can deliver after local receipt recovery fails or through explicit pairing on an unenrolled host. The original hold stays intact. Optional MCP verification cannot repeat delivery. | Two entry modes, three roles, two targets, one release, one MCP recheck, 1,178 states |
| OwnerExchange | Each sequence-zero exchange makes at most three HTTP attempts. A second submission of the same ciphertext requires an initial transport failure followed by a refused lookup. Two refusals end that exchange. Later actions are sent once. | One packet, 24 states |
| OwnerRecovery with write verification | After one approved write, a transient readback can retry without returning to the write step. | Included in the 230 states above |
| OwnerHandoff | A reply can be recovered only by its current peer with the same body before expiry or a later packet. Resume rotates the ticket. One pending answer can be accepted once across resumes. | Three key epochs, one prompt, 27 states |
| OwnerAppAccess | Discovery and identity errors support rechecking. Disabled device flow offers signed recovery immediately at issue or poll. Other configuration refusals allow identity rediscovery or signed recovery. A new request after the first requires an owner action. A device grant alone cannot authorize a write. Both signed identity and repository verification, an active session and explicit consent are required. | One approved project, five installation checks per grant, 1,322 distinct states |
| PairedDelivery | A session check precedes dispatch. Uncertain dispatch ends the run. Production requires a qualified preview and successful completion requires matching build. A confirmed pre-dispatch refusal permits an explicit owner correction. | Two targets, 26 states including correction loops |

The recovery model treats an outstanding store receipt as a bounded read-only check, including after restart. A held guard never proves a saved sign-in is absent. VercelSave separates an unresolved provider operation from a lost reply after guard completion. Only the latter permits owner-directed readback. Neither time nor a new sign-in releases the guard.

VercelAccess starts after a refused project check and a successful store ownership check. Compare the choices and rechecks with `apps/cli/src/owner-vercel-recovery.ts`. A verified saved credential ends the run without writing. A replacement requires an explicit device request. Cancellation or a pending receipt stops either path. A target mismatch or failed recheck ends the modeled attempt. The model ends before dispatch and excludes later owner decisions.

VercelSave counts a request even when Bitwarden rejects it. If a write fails, HoBo can release the guard without readback only when Bitwarden returns a typed refusal while the same session is current and the request is active. A disconnect, cancellation, selection change or refusal during readback keeps the guard held. None of these outcomes starts another write. The rejection rule cannot resolve an older operation whose response was lost.

After a confirmed rejection, the owner can dismiss the retry or explicitly request a recheck. HoBo must revalidate the approval, target, store entry, project and write authority. A mismatch, expiry or unavailable check denies the retry. The model stops at eligibility for a fresh guarded attempt. The original attempt can never dispatch a second write.

The settlement model starts with a guarded operation. A verified write and a confirmed refusal are terminal. A missing reply, ordinary callback or legacy writer supplies no completion proof. A crash before the proof commits leaves the guard held even after a terminal response. At restart the proof must still match the project and family scope, selection generation, store choice requirement, settings revision, operation revision and exact nonce. A corrupt proof or either uncertainty or cleanup marker prevents recovery. A failed cleanup keeps the guard held. Successful cleanup allows a saved selection check, with authorization and expiry still enforced by OwnerRecovery.

OwnerFallback models two entry modes. Ordinary reuse can offer independent delivery only after startup exhausts recovery of a missing receipt. An unrelated failure or missing receipt later in the run cannot start this path. The separate `pairIndependent` operation requires an explicit request on a fresh managed host. Its owner state must be readable and empty, with no selected store, session, grant, pending choice, settings change or earlier write. A supplied key or refused scope prevents entry. A hold on another machine needs no local marker. Neither mode can switch to the other.

The owner approves the specific mode and release revision. Each target needs a verified Bitwarden projection, GitHub check and deployment connection approved for the exact role and target. HoBo cannot fill a missing role with a native credential. Before each dispatch the model rechecks identity, the same independent Bitwarden session and binding, team, project, repository, revision, environment and current provider access. Loss of isolation, an owner state or generation change, a failed read, cancellation, expiry or a conflict stops dispatch. Only a qualified preview permits a production attempt. Production must confirm the same build.

Without a registered monitor, both receipts establish delivery only. MCP remains unverified. If the owner approves a read-only monitor in the original review, HoBo checks the production relay after both receipts. The same isolated reader session, binding, destination and checkout must hold before the read and before accepting authenticated, scoped, stateless MCP. A failed qualification or changed checkout lets the owner request another read. Cancellation, loss of isolation or a changed session stops verification. No recheck dispatches another deployment.

The recovery, settlement, fallback and exchange models require eventual decisions under weak fairness. Each read, transport attempt and owner review must resolve. A user can leave review pending indefinitely. No progress guarantee applies during a permanent outage or an indefinitely paused delivery.

The table and test totals describe the original grant checks. Run the checker for current counts. Registration
discovery distinguishes hidden Apps, access refusals, mismatched homepages,
conflicting identities, temporary outages and unclassified responses. Each
returns to discovery after correction. The UnverifiedDiscovery invariant
excludes an accepted hint, signed authority and save consent throughout
these steps. Three reachability checks exercise registration, visibility
and homepage repair. A mutation that trusts a mismatched homepage must fail.
A stored App ID and key can instead enter signed verification directly.

The Z3 checks cover the retry budget for arbitrary positive limits, monotone revision fences, atomic replacement after complete writes, fixed expiry on resume, nonce separation by sequence and direction, and the 32-bit nonce suffix bound. Six satisfiable controls exercise a possible retry and unsafe alternatives.

## Connection to the implementation

- `tests/reads.mts` exercises `apps/cli/src/owner-device-failure.ts` with fake time. It exhausts all prefixes of the eight transient read failures up to the configured limit, with eight terminal outcomes or retry exhaustion. It checks 1,096 traces and cancellation before attempting a read and during backoff.
- `tests/exchange.mts` executes the script generated by `apps/cli/src/owner-device-view.ts` in a local JavaScript context with synthetic encryption and transport. Its 54 traces check exact request bodies, request counts and terminal outcomes. A lost response can occur before or after processing. A refused lookup alone cannot prove which occurred.
- The settlement checks in `tests/models.mts` require both terminal outcomes to reach a saved selection check. They also require traces that retain the guard after a lost proof, a legacy interruption or a cleanup failure. Mutants weaken each binding, accept an unsupported proof, ignore a marker, release or read early, repeat a write or request another grant. Compare these transitions with `apps/ci/cli/src/owner-write-guard.ts`.
- The fallback checks in `tests/models.mts` require successful delivery through each entry mode, refusal of a partial native selection, an unknown preview outcome and stops after preview on cancellation, changed owner state or lost isolation. Mutants challenge the original hold, host registration, entry conditions, mode and revision consent, provider set, target recheck and delivery receipts. Compare admission in `apps/cli/src/owner-service.ts` and `apps/cli/src/owner-device-operations.ts`, isolation and pinning in `apps/cli/src/owner-receipt-fallback.ts`, provider selection in `apps/cli/src/mcp-provider-host.ts` and qualification in `apps/cli/src/owner-device-delivery.ts`.
- The MCP checks require witnesses for delivery without a monitor, a successful recheck, checkout drift and lost isolation after a read. Mutants skip consent, registration or session checks, accept unsuitable responses, retry without approval or repeat production. Compare `apps/cli/src/owner-relay-mcp.ts`. The model bounds owner-requested rechecks to one and treats each authenticated read as a single outcome.
- The Vercel checks in `tests/models.mts` require witnesses for rejected creates and rotations, interrupted writes, and a refused read after two missing reads. Mutations must expose a hold left on confirmed rejection, a guard dropped before readback and premature release on each uncertain outcome. Retry checks cover explicit consent, unresolved writes and each failed prerequisite. Compare the write and readback stages in `apps/cli/src/owner-relay-store.ts` with the refusal classification in `apps/ci/cli/src/store-failure.ts`.
- `tests/models.mts` checks the GitHub access model against ten weakened guards and ten reachability witnesses. Compare it with `apps/cli/src/owner-app-access.ts`, `owner-app-guidance.ts` and `owner-app-recovery.ts`. It starts after scope and store selection. A disabled device flow reaches the signing form directly. Retrying after changing settings requires a new owner action. Installation, permission, suspension and temporary read failures allow an owner-directed recheck with the same grant up to the limit. Exhaustion, device endpoint failures and expired device codes offer a fresh request or signed recovery. Denial requires an explicit new request or cancellation. Owner session expiry and cancellation stop the operation. The model ends at the authorized write and does not model provider polling, grant lifetime in seconds or remote readback.
- `tests/delivery.mts` drives `apps/cli/src/owner-device-delivery.ts` through 51 traces with zero to two corrections, lost replies, contradictory receipts, mismatched build, expiry and valid promotions. It compares the full target sequence and completion reports.

Review the state transitions alongside `apps/cli/src/owner-device.ts`, `owner-device-operations.ts`, `owner-device-store.ts`, `apps/ci/cli/src/owner-sign-in-cache.ts` and `apps/ci/cli/src/owner-write-guard.ts`. Rerun the offline checks when changing retry classifications, authorization, persistence, message order or receipt semantics. Replay any counterexample against the implementation before changing a bound.

## Limits

In OwnerFallback, `held` represents the original unresolved write wherever it resides. The model assumes a trusted host can attest independence from the held profile and rule out interference from its pending write. It models each role review as one decision and the final recheck and dispatch as one transition. Each decision distinguishes one failure at a time. A verified projection includes a complete read-only runtime configuration and deployment pinning. The model cannot establish provider availability, implementation conformance or remote atomicity. No transition reads the held sign-in, starts a login, changes a secret or repeats the unresolved write.

OwnerSettlement abstracts durable storage and proof validation. The interrupted writer has stopped. Concurrent cleanup is outside this model. It cannot reconstruct a historical Bitwarden response from an opaque nonce. Its terminal outcome refers to the guarded callback only. Deployment and provider authorization still require separate checks.

The proofs apply to the stated models. The executable traces sample the implementation separately. They assume trusted local code, monotone revisions, atomic filesystem replacement, independently authenticated peers and accurate provider classifications. The checks cannot establish browser isolation, cryptographic security, filesystem durability, remote availability or end-to-end deployment. Forgetting a saved sign-in prevents a subsequent restore and does not revoke a live session. An expired or revoked credential must be refused. A vanished memory-only session has no recoverable copy.
