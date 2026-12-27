# Secret store claims

Deployments supply offers for the `secrets.config-service/v1` capability and evidence from their configured stores. Use `parseSecretStoreOffer` and `parseSecretStoreEvidence` to read these records, then pass them to `selectSecretStore`. The selection records each skipped offer and the selected kind. A workload must be able to read the chosen store with its own identity.

An offer's claim mechanism says how the owner takes the store: `provider-claim-url` is the provider's own claim page and needs a deadline, `hobo-sealed-claim` is a credential HoBo sealed that `hobo claim open` reveals, and `owner-sign-in` is an account the owner already has.

Store adapters can hand ownership to the deployer through `secretStoreClaimBundle`. The bundle carries references. One-time actions hold the claim material.

`sealOwnedClaimAction` stores that material in an `@hobo/claims` owned one-time action store, bound to the owner principal that sealed it, so only that owner's current principal redeems it.

`sealOwnedClaimAction`, `secretStoreClaimItem` and `secretStoreBundleId` take their clock, expiry and deadline as `EpochMs` from `@hobo/core/measure`. Parse a clock or provider expiry with `epochMs`, `epochMsAfter` or `epochMsFromUtc` first; a `NaN`, infinite or fractional time does not compile.

## Testing

The package `typecheck` covers every file under `test/`.
