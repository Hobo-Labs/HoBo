# Secret store claims

Deployments supply offers for the `secrets.config-service/v1` capability and evidence from their configured stores. Use `parseSecretStoreOffer` and `parseSecretStoreEvidence` to read these records, then pass them to `selectSecretStore`. The selection records each skipped offer and the selected kind. A workload must be able to read the chosen store with its own identity.

Store adapters can hand ownership to the deployer through `secretStoreClaimBundle`. The bundle carries references. One-time actions hold the claim material.

`sealOwnedClaimAction` stores that material in an `@hobo/claims` owned one-time action store, bound to the owner principal that sealed it, so only that owner's current principal redeems it.

A claim whose provider hands the owner a short-lived code seals what it takes to start a fresh attempt, not the code. At `hobo claim open`, `openOwnedClaimAction` redeems the action as its owner, asks the provider's `ClaimActionOpener` for a new attempt, and returns a `PresentedClaimAction`: the verification URI, the user code and the code's own expiry. `#ClaimAction` in `data-models/secret_store_claim.cue` constrains the provider's answer, and a code that has already expired is refused with `SECRET_STORE_CLAIM_EXPIRED` rather than shown. `test/claim-action.test.ts` drives seeded open sequences through the owned store and checks that every open the owner makes before the claim token expires presents an unexpired code, that other principals are refused, and that a provider replaying an old code is caught.

`sealOwnedClaimAction`, `secretStoreClaimItem` and `secretStoreBundleId` take their clock, expiry and deadline as `EpochMs` from `@hobo/core/measure`. Parse a clock or provider expiry with `epochMs`, `epochMsAfter` or `epochMsFromUtc` first; a `NaN`, infinite or fractional time does not compile.
