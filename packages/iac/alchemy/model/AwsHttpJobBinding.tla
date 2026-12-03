---------------------- MODULE AwsHttpJobBinding ----------------------
EXTENDS Naturals
VARIABLES queue, definition, authorized, active, state, invalidDispatch, invalidDisclosure, outcome
vars == <<queue, definition, authorized, active, state, invalidDispatch, invalidDisclosure, outcome>>
Init == /\ queue \in {"mapped", "other"} /\ definition \in {"mapped", "other"}
        /\ authorized \in BOOLEAN /\ active = TRUE /\ state = "idle"
        /\ invalidDispatch = FALSE /\ invalidDisclosure = FALSE /\ outcome = "none"
Dispatch == /\ state = "idle" /\ queue = "mapped" /\ definition = "mapped" /\ authorized /\ active
            /\ state' = "pending" /\ invalidDispatch' = (queue # "mapped" \/ definition # "mapped" \/ ~authorized \/ ~active)
            /\ UNCHANGED <<queue, definition, authorized, active, invalidDisclosure, outcome>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<queue, definition, active, state, invalidDispatch, invalidDisclosure, outcome>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<queue, definition, authorized, state, invalidDispatch, invalidDisclosure, outcome>>
Accept == /\ state = "pending" /\ authorized /\ active
          /\ state' = "done" /\ outcome' = "accepted" /\ invalidDisclosure' = (~authorized \/ ~active)
          /\ UNCHANGED <<queue, definition, authorized, active, invalidDispatch>>
Uncertain == /\ state = "pending" /\ state' = "done" /\ outcome' = "unknown"
             /\ UNCHANGED <<queue, definition, authorized, active, invalidDispatch, invalidDisclosure>>
Next == Dispatch \/ Withdraw \/ Close \/ Accept \/ Uncertain
Spec == Init /\ [][Next]_vars
TypeOK == /\ queue \in {"mapped", "other"} /\ definition \in {"mapped", "other"}
          /\ authorized \in BOOLEAN /\ active \in BOOLEAN /\ state \in {"idle", "pending", "done"}
          /\ invalidDispatch \in BOOLEAN /\ invalidDisclosure \in BOOLEAN /\ outcome \in {"none", "accepted", "unknown"}
ExactBoundDispatch == ~invalidDispatch
NoDisclosureAfterRevocation == ~invalidDisclosure
WitnessAccepted == outcome # "accepted"
WitnessUnknown == outcome # "unknown"
=============================================================================
