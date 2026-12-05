---------------------- MODULE YardReservationEvidence ----------------------
EXTENDS Naturals
VARIABLES phase, held, sameQuote, sameIdentity, sameAmount, sameDigest,
          sameAccounts, sameClaims, samePlan, bounded
vars == <<phase, held, sameQuote, sameIdentity, sameAmount, sameDigest,
          sameAccounts, sameClaims, samePlan, bounded>>
Init == /\ phase = "ready" /\ held = FALSE
        /\ sameQuote \in BOOLEAN /\ sameIdentity \in BOOLEAN
        /\ sameAmount \in BOOLEAN /\ sameDigest \in BOOLEAN
        /\ sameAccounts \in BOOLEAN /\ sameClaims \in BOOLEAN
        /\ samePlan \in BOOLEAN /\ bounded \in BOOLEAN
Reserve == /\ phase = "ready" /\ held' = TRUE /\ phase' = "held"
           /\ UNCHANGED <<sameQuote, sameIdentity, sameAmount, sameDigest,
                          sameAccounts, sameClaims, samePlan, bounded>>
Issue == /\ phase = "held"
         /\ sameQuote /\ sameIdentity /\ sameAmount /\ sameDigest
         /\ sameAccounts /\ sameClaims /\ samePlan /\ bounded
         /\ phase' = "issued"
         /\ UNCHANGED <<held, sameQuote, sameIdentity, sameAmount, sameDigest,
                        sameAccounts, sameClaims, samePlan, bounded>>
Execute == /\ phase = "issued" /\ phase' = "executed"
           /\ UNCHANGED <<held, sameQuote, sameIdentity, sameAmount, sameDigest,
                          sameAccounts, sameClaims, samePlan, bounded>>
Reconcile == /\ phase = "held" /\ phase' = "reconcile"
             /\ UNCHANGED <<held, sameQuote, sameIdentity, sameAmount, sameDigest,
                            sameAccounts, sameClaims, samePlan, bounded>>
Spec == Init /\ [][Reserve \/ Issue \/ Execute \/ Reconcile]_vars
TypeOK == /\ phase \in {"ready", "held", "issued", "executed", "reconcile"}
          /\ held \in BOOLEAN
          /\ sameQuote \in BOOLEAN /\ sameIdentity \in BOOLEAN
          /\ sameAmount \in BOOLEAN /\ sameDigest \in BOOLEAN
          /\ sameAccounts \in BOOLEAN /\ sameClaims \in BOOLEAN
          /\ samePlan \in BOOLEAN /\ bounded \in BOOLEAN
HeldUntilReconciled == phase # "ready" => held
OnlyMatchingEvidenceExecutes == phase \in {"issued", "executed"} =>
    sameQuote /\ sameIdentity /\ sameAmount /\ sameDigest /\ sameAccounts /\
    sameClaims /\ samePlan /\ bounded
WitnessExecution == ~(phase = "executed")
WitnessReconcileBad == ~(phase = "reconcile" /\ ~sameAmount /\ held)
=============================================================================
