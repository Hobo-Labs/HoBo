-------------------------- MODULE RivetExternalPool --------------------------
EXTENDS Naturals
VARIABLES verified, bound, inventoried, matched, active, bad
vars == <<verified, bound, inventoried, matched, active, bad>>
Init == /\ verified = FALSE /\ bound = FALSE /\ inventoried = FALSE
        /\ matched = TRUE /\ active = FALSE /\ bad = FALSE
Verify == /\ ~active /\ ~verified /\ verified' = TRUE
          /\ UNCHANGED <<bound, inventoried, matched, active, bad>>
Bind == /\ ~active /\ ~bound /\ bound' = TRUE
        /\ UNCHANGED <<verified, inventoried, matched, active, bad>>
Inventory == /\ ~active /\ ~inventoried /\ inventoried' = TRUE
             /\ UNCHANGED <<verified, bound, matched, active, bad>>
Change == /\ ~active /\ matched /\ matched' = FALSE
          /\ UNCHANGED <<verified, bound, inventoried, active, bad>>
Activate == /\ ~active /\ verified /\ bound /\ inventoried /\ matched
            /\ active' = TRUE
            /\ bad' = (~verified \/ ~bound \/ ~inventoried \/ ~matched)
            /\ UNCHANGED <<verified, bound, inventoried, matched>>
Next == Verify \/ Bind \/ Inventory \/ Change \/ Activate
Spec == Init /\ [][Next]_vars
TypeOK == /\ verified \in BOOLEAN /\ bound \in BOOLEAN /\ inventoried \in BOOLEAN
          /\ matched \in BOOLEAN /\ active \in BOOLEAN /\ bad \in BOOLEAN
SafeActivation == ~bad
WitnessActivation == ~active
=============================================================================
