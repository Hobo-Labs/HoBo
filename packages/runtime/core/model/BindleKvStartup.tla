---------------------------- MODULE BindleKvStartup ----------------------------
EXTENDS Naturals
VARIABLES start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value
vars == <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
Init == /\ start = "idle" /\ active = TRUE /\ occupied = FALSE
        /\ dispatchedAfterFailure = FALSE /\ disclosedAfterFailure = FALSE /\ value = FALSE
Begin == /\ start = "idle" /\ active /\ ~occupied /\ start' = "pending"
         /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
Dispatch == /\ active /\ ~occupied /\ occupied' = TRUE
            /\ dispatchedAfterFailure' = dispatchedAfterFailure \/ start = "unknown"
            /\ UNCHANGED <<start, active, disclosedAfterFailure, value>>
Settle == /\ occupied /\ occupied' = FALSE
          /\ disclosedAfterFailure' = disclosedAfterFailure \/ (active /\ start = "unknown")
          /\ UNCHANGED <<start, active, dispatchedAfterFailure, value>>
Complete == /\ start = "pending" /\ active /\ ~occupied
            /\ start' = "started" /\ value' = TRUE
            /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE
        /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
Next == Begin \/ Dispatch \/ Settle \/ Complete \/ Fail \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ start \in {"idle", "pending", "started", "unknown"}
          /\ active \in BOOLEAN /\ occupied \in BOOLEAN /\ value \in BOOLEAN
          /\ dispatchedAfterFailure \in BOOLEAN /\ disclosedAfterFailure \in BOOLEAN
FailureFences == start = "unknown" => ~active
NoLateDispatch == ~dispatchedAfterFailure
NoLateDisclosure == ~disclosedAfterFailure
StartedOnlyCompleted == value => start = "started"WitnessStarted == ~value
WitnessFailure == start # "unknown"
=============================================================================
