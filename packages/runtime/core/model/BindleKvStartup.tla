---------------------------- MODULE BindleKvStartup ----------------------------
EXTENDS Naturals
VARIABLES start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer, hadTimerFailure
vars == <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer, hadTimerFailure>>
Init == /\ start = "idle" /\ active = TRUE /\ occupied = FALSE
        /\ dispatchedAfterFailure = FALSE /\ disclosedAfterFailure = FALSE /\ value = FALSE
        /\ timer = "unarmed" /\ hadTimerFailure = FALSE
Begin == /\ start \in {"idle", "not-started"} /\ active /\ ~occupied /\ start' = "pending"
         /\ timer' = "unarmed"
         /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, hadTimerFailure>>
Arm == /\ start = "pending" /\ active /\ timer = "unarmed" /\ timer' = "armed"
       /\ UNCHANGED <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, hadTimerFailure>>
TimerFailure == /\ start = "pending" /\ active /\ timer = "unarmed"
                /\ start' = "not-started" /\ timer' = "failed" /\ hadTimerFailure' = TRUE
                /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value>>
Dispatch == /\ active /\ ~occupied /\ (start # "pending" \/ timer = "armed") /\ occupied' = TRUE
            /\ dispatchedAfterFailure' = dispatchedAfterFailure \/ start = "unknown"
            /\ UNCHANGED <<start, active, disclosedAfterFailure, value, timer, hadTimerFailure>>
Settle == /\ occupied /\ occupied' = FALSE
          /\ disclosedAfterFailure' = disclosedAfterFailure \/ (active /\ start = "unknown")
          /\ UNCHANGED <<start, active, dispatchedAfterFailure, value, timer, hadTimerFailure>>
Complete == /\ start = "pending" /\ active /\ ~occupied /\ timer = "armed"
            /\ start' = "started" /\ value' = TRUE
            /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, timer, hadTimerFailure>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE
        /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer, hadTimerFailure>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, timer, hadTimerFailure>>
Next == Begin \/ Arm \/ TimerFailure \/ Dispatch \/ Settle \/ Complete \/ Fail \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ start \in {"idle", "pending", "started", "not-started", "unknown"}
          /\ active \in BOOLEAN /\ occupied \in BOOLEAN /\ value \in BOOLEAN
          /\ dispatchedAfterFailure \in BOOLEAN /\ disclosedAfterFailure \in BOOLEAN
          /\ timer \in {"unarmed", "armed", "failed"} /\ hadTimerFailure \in BOOLEAN
FailureFences == start = "unknown" => ~active
NoLateDispatch == ~dispatchedAfterFailure
NoLateDisclosure == ~disclosedAfterFailure
NoDispatchBeforeTimerReady == start = "pending" /\ timer = "unarmed" => ~occupied
TimerFailureHasKnownOutcome == timer = "failed" => start = "not-started"
StartedOnlyCompleted == value => start = "started"
WitnessStarted == ~value
WitnessFailure == start # "unknown"
WitnessTimerFailure == timer # "failed"
WitnessRetryAfterFailure == ~(hadTimerFailure /\ value)
=============================================================================
