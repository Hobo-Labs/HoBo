----------------------------- MODULE BindleKvScope -----------------------------
EXTENDS FiniteSets
Ops == {"get", "set", "delete"}
VARIABLES grant, active, dispatched, occupied, timedOut, settled, disclosed, outcome
vars == <<grant, active, dispatched, occupied, timedOut, settled, disclosed, outcome>>
Init == /\ grant \in SUBSET Ops /\ active = TRUE
        /\ dispatched = "none" /\ occupied = FALSE /\ timedOut = FALSE
        /\ settled = FALSE /\ disclosed = FALSE /\ outcome = "pending"
Dispatch(op) == /\ dispatched = "none" /\ ~occupied /\ active /\ op \in grant
                /\ dispatched' = op /\ occupied' = TRUE
                /\ UNCHANGED <<grant, active, timedOut, settled, disclosed, outcome>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<grant, dispatched, occupied, timedOut, settled, disclosed, outcome>>
Timeout == /\ occupied /\ ~timedOut
           /\ timedOut' = TRUE
           /\ outcome' = IF dispatched = "get" THEN "unavailable" ELSE "unknown"
           /\ UNCHANGED <<grant, active, dispatched, occupied, settled, disclosed>>
Settle == /\ occupied /\ ~settled
          /\ settled' = TRUE /\ occupied' = FALSE
          /\ disclosed' = active /\ ~timedOut
          /\ outcome' = IF timedOut THEN outcome
                        ELSE IF active THEN "ok"
                        ELSE IF dispatched = "get" THEN "unavailable" ELSE "unknown"
          /\ UNCHANGED <<grant, active, dispatched, timedOut>>
Next == Revoke \/ Timeout \/ Settle \/ (\E op \in Ops: Dispatch(op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ grant \in SUBSET Ops /\ active \in BOOLEAN
          /\ dispatched \in Ops \cup {"none"}
          /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN /\ settled \in BOOLEAN
          /\ disclosed \in BOOLEAN /\ outcome \in {"pending", "ok", "unknown", "unavailable"}
OnlyGranted == dispatched = "none" \/ dispatched \in grant
RetainsCapacity == timedOut /\ ~settled => occupied
UncertainMutation == timedOut /\ dispatched \in {"set", "delete"} => outcome = "unknown"
DisclosureAfterDispatch == disclosed => settled /\ dispatched # "none" /\ ~timedOut
WitnessTimeout == ~timedOut
WitnessDisclosure == ~disclosed
=============================================================================
