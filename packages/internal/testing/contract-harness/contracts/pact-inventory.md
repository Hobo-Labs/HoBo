# Pact inventory

This harness package owns no network boundary. Its one contract records the answer
of `checkPactInventory` for this folder, and `test/harness-inventory.pact.test.ts`
replays it.

| Boundary | Consumer | Provider | Protocol | Pact file/test | Provider verification | Mock used | Status |
|---|---|---|---|---|---|---|---|
| harness-inventory-boundary | HarnessInventoryGate | ContractHarnessPackage | in-process | pacts/harness-inventory-boundary.pact.json | test/harness-inventory.pact.test.ts | n/a | provider_verified |
