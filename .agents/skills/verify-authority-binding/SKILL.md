---
name: verify-authority-binding
description: Check that HoBo SVIDs, token-broker grants, dispatch reservations and one-time actions stay bound to their subject, tenant, namespace and current role across issue, rotate, revoke and use.
---

# Verify authority binding

**Property:** A grant is used only by a current principal of the same subject,
tenant and namespace whose current scope still covers it. Rotation never widens
scope, a role change retires the wider predecessor, and revoking a grant or
either SVID stops every later use. A held capability (a dispatch reservation
or a one-time action) is settled only by a current principal of its owner's
subject, and at most once.

**Why:** Grants, tokens and reservations were plain values. Any holder could use
them, copy them, or keep using them after a rotation narrowed the role
(HOBO-1217, #4955, #5050, #5012). Claim actions and dispatch reservations
were bound to strings the caller supplied (HOBO-1225).

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-authority-binding
```

The runner checks the bounded model with tla-next through
`scripts/lib/model-check.mts` with `-workers 1`, then runs the three executable
checks. It needs Node 24 and installed workspace dependencies. It needs no
credentials, network or JVM.

## What the checks establish

| Check | Establishes | Bound |
| --- | --- | --- |
| `models/AuthorityBinding.tla` | `NoCrossTenantUse`, `ScopeNeverWidens`, `RevocationEffective`, `RoleChangeRetires`, `SingleSuccessor`, `HeldBoundToOwner`, `SettlesOnce` hold for every interleaving of issue, rotate (renewal or role change), revoke SVID, grant, revoke grant, use, and mint, start and settle of a held reservation or one-time action | Two tenants with one subject each, two verbs, three SVIDs, two grants, one held capability; 3,738,145 distinct states |
| `tests/models.mts` | Nine weakened guards each violate the named invariant: no subject binding, widening rotation, a grant beyond its SVID, ignoring the current role, using a revoked grant, a retired source or a retired principal, keeping the predecessor after a role change, rotating a renewed predecessor, settling a held capability as another subject or as a retired principal, and settling it twice. Five witnesses show cross-tenant attempts, role changes after a grant, uses after a renewal, foreign settle attempts and settlement by a rotated owner are reachable | Same bound |
| `tests/binding.mts` | `@hobo/identity-core` refuses exactly the uses the model refuses, over 56 traces: seven principals (owner, another tenant, another subject, another namespace, narrowed successor, renewed predecessor, revoked SVID) × two verbs × revoked grant × retired source | In-process, fixture attestation and KMS |
| `tests/reservations.mts` | `@hobo/economics-dispatcher` lets exactly the principals the model allows release a reservation, over 14 traces: owner, another subject, another tenant, another namespace, rotated successor, renewed predecessor and revoked SVID, each before and after settlement; a refusal leaves the ledger unchanged | In-process, fixture attestation |

The package property test
`packages/internal/identity/core/test/authority.property.test.ts` drives the
same commands through `fc.commands` against `IdentityService` and
`TokenBroker` (200 runs, seed 1217) and compares every outcome with this model.
It found two defects that are now fixed: two SVIDs issued in the same second
shared a bearer token, and a second rotation threw on a reused successor key id.
`packages/internal/economics/dispatcher/test/reservation-authority.property.test.ts`
does the same for reservations (200 runs, seed 1225). The held-capability
model found that the ledger accepted a revoked SVID; the ledger now asks the
issuing `SvidAuthority` whether the principal is current.

## Model scope

The model treats a subject as one (subject, namespace) pair and abstracts
expiry as revocation; the real-code checks cover namespace and expiry. It
does not model JWT signatures, the attestation document, the provider STS or
key rotation. A held capability models both dispatch reservations (open,
running, settled) and one-time actions (open, settled); only the reservation
side has an implementation trace. Both tenants' subjects come from attested workloads; the model
assumes the identity service's state is the only source of current standing.

## Keep in sync

When `packages/internal/identity/core/src/{capability,identity-service,token-broker}.ts`
or `packages/internal/economics/dispatcher/src/dispatcher.ts` change, update the model guards, the mutation list and the property test
together, and rerun the command above.
