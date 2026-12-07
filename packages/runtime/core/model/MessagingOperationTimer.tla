----------------------------- MODULE MessagingOperationTimer -----------------------------
VARIABLES phase, operation, fault, dispatched, occupied, timedOut, outcome, expired
vars == <<phase, operation, fault, dispatched, occupied, timedOut, outcome, expired>>

Init == /\ phase = "preflight" /\ operation \in {"queue", "topic", "job", "schedule", "sqlite"}
        /\ fault = "none" /\ dispatched = FALSE /\ occupied = TRUE
        /\ timedOut = FALSE /\ outcome = "pending" /\ expired = FALSE
SetupFailure == /\ phase = "preflight"
                /\ phase' = "done" /\ fault' = "setup"
                /\ occupied' = FALSE /\ outcome' = "unknown"
                /\ UNCHANGED <<operation, dispatched, timedOut, expired>>
EarlyFire == /\ phase = "preflight"
             /\ phase' = "done" /\ fault' = "early"
             /\ occupied' = FALSE /\ outcome' = "unknown"
             /\ UNCHANGED <<operation, dispatched, timedOut, expired>>
EarlyFireThenFailure == /\ phase = "preflight"
                        /\ phase' = "done" /\ fault' = "early-throw"
                        /\ occupied' = FALSE /\ outcome' = "unknown"
                        /\ UNCHANGED <<operation, dispatched, timedOut, expired>>
Arm == /\ phase = "preflight" /\ phase' = "armed"
       /\ UNCHANGED <<operation, fault, dispatched, occupied, timedOut, outcome, expired>>
ExpireBeforeDispatch == /\ phase = "armed" /\ ~expired /\ expired' = TRUE
                        /\ UNCHANGED <<phase, operation, fault, dispatched, occupied, timedOut, outcome>>
ArmExpired == /\ phase = "armed" /\ expired /\ phase' = "done"
              /\ fault' = "elapsed" /\ occupied' = FALSE /\ outcome' = "unknown"
              /\ UNCHANGED <<operation, dispatched, timedOut, expired>>
Dispatch == /\ phase = "armed" /\ ~expired /\ phase' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<operation, fault, occupied, timedOut, outcome, expired>>
Timeout == /\ phase = "inflight" /\ phase' = "timedout"
           /\ timedOut' = TRUE
           /\ outcome' = "unknown"
           /\ UNCHANGED <<operation, fault, dispatched, occupied, expired>>
Settle == /\ phase \in {"inflight", "timedout"} /\ phase' = "done"
          /\ occupied' = FALSE
          /\ outcome' = IF timedOut THEN outcome ELSE "ok"
          /\ UNCHANGED <<operation, fault, dispatched, timedOut, expired>>
CancelFailure == /\ phase = "inflight" /\ phase' = "done"
                 /\ fault' = "cancel" /\ occupied' = FALSE /\ outcome' = "ok"
                 /\ UNCHANGED <<operation, dispatched, timedOut, expired>>
Next == SetupFailure \/ EarlyFire \/ EarlyFireThenFailure \/ Arm \/ ExpireBeforeDispatch \/ ArmExpired \/ Dispatch \/ Timeout \/ Settle \/ CancelFailure
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"preflight", "armed", "inflight", "timedout", "done"}
          /\ operation \in {"queue", "topic", "job", "schedule", "sqlite"} /\ fault \in {"none", "setup", "early", "early-throw", "elapsed", "cancel"}
          /\ dispatched \in BOOLEAN /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN /\ expired \in BOOLEAN
          /\ outcome \in {"pending", "unavailable", "unknown", "ok"}
PreflightSafe == /\ (fault \in {"setup", "early", "early-throw", "elapsed"} => ~dispatched /\ ~occupied /\ outcome = "unknown")
                 /\ (expired => ~dispatched)
CancelSafe == fault = "cancel" => dispatched /\ ~occupied /\ outcome = "ok"
TimeoutRetainsCapacity == phase = "timedout" => occupied
TimeoutMutationUnknown == timedOut => outcome = "unknown"
WitnessSetupFailure == fault # "setup"
WitnessEarlyFire == fault # "early"
WitnessEarlyFireThenFailure == fault # "early-throw"
WitnessArmExpired == fault # "elapsed"
WitnessCancelFailure == fault # "cancel"
WitnessTimeout == ~timedOut
WitnessQueue == operation # "queue"
WitnessTopic == operation # "topic"
WitnessJob == operation # "job"
WitnessSchedule == operation # "schedule"
WitnessSqlite == operation # "sqlite"
=============================================================================
