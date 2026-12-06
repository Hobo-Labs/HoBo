---------------------------- MODULE BindleKvStartup ----------------------------
EXTENDS Naturals
VARIABLES start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked
vars == <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked>>
Init == /\ start = "idle" /\ active = TRUE /\ occupied = FALSE
        /\ dispatchedAfterFailure = FALSE /\ disclosedAfterFailure = FALSE /\ value = FALSE
        /\ armed = FALSE /\ invoked = FALSE
Begin == /\ start = "idle" /\ active /\ ~occupied /\ start' = "arming"
         /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked>>
Arm == /\ start = "arming" /\ active /\ start' = "pending" /\ armed' = TRUE
       /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, invoked>>
ArmFail == /\ start = "arming" /\ start' = "unknown" /\ active' = FALSE
           /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked>>
Invoke == /\ start = "pending" /\ active /\ ~invoked /\ invoked' = TRUE
          /\ UNCHANGED <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed>>
Dispatch == /\ active /\ ~occupied /\ occupied' = TRUE
            /\ dispatchedAfterFailure' = dispatchedAfterFailure \/ start = "unknown"
            /\ UNCHANGED <<start, active, disclosedAfterFailure, value, armed, invoked>>
Settle == /\ occupied /\ occupied' = FALSE
          /\ disclosedAfterFailure' = disclosedAfterFailure \/ (active /\ start = "unknown")
          /\ UNCHANGED <<start, active, dispatchedAfterFailure, value, armed, invoked>>
Complete == /\ start = "pending" /\ active /\ invoked /\ ~occupied
            /\ start' = "started" /\ value' = TRUE
            /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, armed, invoked>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE
        /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked>>
Next == Begin \/ Arm \/ ArmFail \/ Invoke \/ Dispatch \/ Settle \/ Complete \/ Fail \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ start \in {"idle", "arming", "pending", "started", "unknown"}
          /\ active \in BOOLEAN /\ occupied \in BOOLEAN /\ value \in BOOLEAN
          /\ armed \in BOOLEAN /\ invoked \in BOOLEAN
          /\ dispatchedAfterFailure \in BOOLEAN /\ disclosedAfterFailure \in BOOLEAN
FailureFences == start = "unknown" => ~active
NoUnarmedStart == invoked => armed
NoLateDispatch == ~dispatchedAfterFailure
NoLateDisclosure == ~disclosedAfterFailure
StartedOnlyCompleted == value => start = "started"
WitnessStarted == ~value
WitnessFailure == start # "unknown"
WitnessArmFailure == ~(start = "unknown" /\ ~armed)
=============================================================================
