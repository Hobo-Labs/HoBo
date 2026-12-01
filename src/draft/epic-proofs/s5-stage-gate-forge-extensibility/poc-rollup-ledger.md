# POC rollup ledger — S5 Stage Gate Forge Extensibility

| Capability | Composed POC | Issue | Status |
|---|---|---|---|
| Cold-start forge certification | `generation-reference-run-contract` | HOBO-348 | composed |
| Registry signing/install | `signed-artifact-publish-install-contract` | HOBO-312 | composed |
| Eval promotion gate | `eval-promotion-gate-contract` | HOBO-344 | composed |
| Live-fix auto-rollback | `live-fix-gated-candidate-contract` | HOBO-360 | composed; latest technical-proof change reconciled without changing the simulation |
| Stage gate drill rollup | `s5-stage-gate-forge-extensibility` | HOBO-655 | implemented |

## Cascade absorptions (explanatory comment removal)

| Referenced proof | Change | Effect on this rollup |
|---|---|---|
| `src/draft/technical-proofs/eval-promotion-gate-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/generation-reference-run-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/live-fix-gated-candidate-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
| `src/draft/technical-proofs/signed-artifact-publish-install-contract` | explanatory comments removed | none; behavior, contracts and simulation unchanged |
