------------------------- MODULE RuntimeEffectFence -------------------------
EXTENDS Naturals
\* The host verifier is trusted to authenticate the effect and its captures.
\* These booleans model its answer and the independently checked bindings.
VARIABLES source, identity, path, fingerprint, proof, checked, dispatched, unsafe
vars == <<source, identity, path, fingerprint, proof, checked, dispatched, unsafe>>
Valid == source /\ identity /\ path /\ fingerprint /\ proof
Init == /\ source = TRUE /\ identity = TRUE /\ path = TRUE
        /\ fingerprint = TRUE /\ proof = TRUE
        /\ checked = FALSE /\ dispatched = FALSE /\ unsafe = FALSE
Inspect == /\ ~checked /\ Valid /\ checked' = TRUE
           /\ UNCHANGED <<source, identity, path, fingerprint, proof, dispatched, unsafe>>
Revoke == /\ ~dispatched
          /\ \/ /\ source /\ source' = FALSE /\ UNCHANGED <<identity, path, fingerprint, proof>>
             \/ /\ identity /\ identity' = FALSE /\ UNCHANGED <<source, path, fingerprint, proof>>
             \/ /\ path /\ path' = FALSE /\ UNCHANGED <<source, identity, fingerprint, proof>>
             \/ /\ fingerprint /\ fingerprint' = FALSE /\ UNCHANGED <<source, identity, path, proof>>
             \/ /\ proof /\ proof' = FALSE /\ UNCHANGED <<source, identity, path, fingerprint>>
          /\ UNCHANGED <<checked, dispatched, unsafe>>
Dispatch == /\ checked /\ ~dispatched /\ Valid
            /\ dispatched' = TRUE /\ unsafe' = ~Valid
            /\ UNCHANGED <<source, identity, path, fingerprint, proof, checked>>
Next == Inspect \/ Revoke \/ Dispatch
Spec == Init /\ [][Next]_vars
TypeOK == /\ source \in BOOLEAN /\ identity \in BOOLEAN /\ path \in BOOLEAN
          /\ fingerprint \in BOOLEAN /\ proof \in BOOLEAN
          /\ checked \in BOOLEAN /\ dispatched \in BOOLEAN /\ unsafe \in BOOLEAN
NoUnsafeDispatch == ~unsafe
WitnessDispatch == ~dispatched
WitnessRevokedAfterInspection == ~(checked /\ ~proof /\ ~dispatched)
=============================================================================
