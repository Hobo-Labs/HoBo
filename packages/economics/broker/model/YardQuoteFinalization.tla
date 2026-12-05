----------------------- MODULE YardQuoteFinalization -----------------------
EXTENDS Naturals
VARIABLES phase, held, complete, fresh, unchanged
vars == <<phase, held, complete, fresh, unchanged>>
Init == /\ phase = "ready" /\ held = FALSE
        /\ complete \in BOOLEAN /\ fresh \in BOOLEAN /\ unchanged \in BOOLEAN
Select == /\ phase = "ready" /\ complete /\ fresh /\ unchanged
          /\ phase' = "selected"
          /\ UNCHANGED <<held, complete, fresh, unchanged>>
Reserve == /\ phase = "selected" /\ complete /\ fresh /\ unchanged
           /\ held' = TRUE /\ phase' = "held"
           \* Evidence can change while the authoritative reservation runs.
           /\ complete' \in {complete, FALSE}
           /\ fresh' \in {fresh, FALSE}
           /\ unchanged' \in {unchanged, FALSE}
Finalize == /\ phase = "held" /\ complete /\ fresh /\ unchanged
            /\ phase' = "issued"
            /\ UNCHANGED <<held, complete, fresh, unchanged>>
Reject == /\ phase \in {"ready", "selected", "held"} /\ phase' = "rejected"
          /\ UNCHANGED <<held, complete, fresh, unchanged>>
Spec == Init /\ [][Select \/ Reserve \/ Finalize \/ Reject]_vars
TypeOK == /\ phase \in {"ready", "selected", "held", "issued", "rejected"}
          /\ held \in BOOLEAN /\ complete \in BOOLEAN /\ fresh \in BOOLEAN
          /\ unchanged \in BOOLEAN
IssuedWithCurrentEvidence == phase = "issued" => held /\ complete /\ fresh /\ unchanged
WitnessIssued == ~(phase = "issued")
WitnessExpiredHold == ~(phase = "rejected" /\ held /\ ~fresh)
=============================================================================
