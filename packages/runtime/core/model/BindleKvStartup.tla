---------------------------- MODULE BindleKvStartup ----------------------------
EXTENDS Naturals
VARIABLES start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer
vars == <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer>>
Init == /\ start = "idle" /\ active = TRUE /\ occupied = FALSE
        /\ dispatchedAfterFailure = FALSE /\ disclosedAfterFailure = FALSE /\ value = FALSE
        /\ timer = "unarmed"
Begin == /\ start = "idle" /\ active /\ ~occupied /\ start' = "pending"
         /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer>>
Arm == /\ start = "pending" /\ active /\ timer = "unarmed" /\ timer' = "armed"
       /\ UNCHANGED <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
TimerFailure == /\ start = "pending" /\ timer = "unarmed"
                /\ start' = "unknown" /\ active' = FALSE /\ timer' = "failed"
                /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
Dispatch == /\ active /\ ~occupied /\ (start # "pending" \/ timer = "armed") /\ occupied' = TRUE
            /\ dispatchedAfterFailure' = dispatchedAfterFailure \/ start = "unknown"
            /\ UNCHANGED <<start, active, disclosedAfterFailure, value, timer>>
Settle == /\ occupied /\ occupied' = FALSE
          /\ disclosedAfterFailure' = disclosedAfterFailure \/ (active /\ start = "unknown")
          /\ UNCHANGED <<start, active, dispatchedAfterFailure, value, timer>>
Complete == /\ start = "pending" /\ active /\ ~occupied /\ timer = "armed"
            /\ start' = "started" /\ value' = TRUE
            /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, timer>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE
        /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer>>
Next == Begin \/ Arm \/ TimerFailure \/ Dispatch \/ Settle \/ Complete \/ Fail \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ start \in {"idle", "pending", "started", "unknown"}
          /\ active \in BOOLEAN /\ occupied \in BOOLEAN /\ value \in BOOLEAN
          /\ dispatchedAfterFailure \in BOOLEAN /\ disclosedAfterFailure \in BOOLEAN
          /\ timer \in {"unarmed", "armed", "failed"}
FailureFences == start = "unknown" => ~active
NoLateDispatch == ~dispatchedAfterFailure
NoLateDisclosure == ~disclosedAfterFailure
NoDispatchBeforeTimerReady == start = "pending" /\ timer = "unarmed" => ~occupied
StartedOnlyCompleted == value => start = "started"
WitnessStarted == ~value
WitnessFailure == start # "unknown"
WitnessTimerFailure == timer # "failed"
=============================================================================
