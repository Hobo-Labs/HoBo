----------------------------- MODULE BindleKvTimer -----------------------------
VARIABLES phase, operation, fault, dispatched, occupied, timedOut, outcome
vars == <<phase, operation, fault, dispatched, occupied, timedOut, outcome>>

Init == /\ phase = "preflight" /\ operation \in {"get", "set"}
        /\ fault = "none" /\ dispatched = FALSE /\ occupied = TRUE
        /\ timedOut = FALSE /\ outcome = "pending"
SetupFailure == /\ phase = "preflight"
                /\ phase' = "done" /\ fault' = "setup"
                /\ occupied' = FALSE /\ outcome' = "unavailable"
                /\ UNCHANGED <<operation, dispatched, timedOut>>
EarlyFire == /\ phase = "preflight"
             /\ phase' = "done" /\ fault' = "early"
             /\ occupied' = FALSE /\ outcome' = "unavailable"
             /\ UNCHANGED <<operation, dispatched, timedOut>>
Arm == /\ phase = "preflight" /\ phase' = "armed"
       /\ UNCHANGED <<operation, fault, dispatched, occupied, timedOut, outcome>>
ArmExpired == /\ phase = "armed" /\ phase' = "done"
              /\ fault' = "elapsed" /\ occupied' = FALSE /\ outcome' = "unavailable"
              /\ UNCHANGED <<operation, dispatched, timedOut>>
Dispatch == /\ phase = "armed" /\ phase' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<operation, fault, occupied, timedOut, outcome>>
Timeout == /\ phase = "inflight" /\ phase' = "timedout"
           /\ timedOut' = TRUE
           /\ outcome' = IF operation = "get" THEN "unavailable" ELSE "unknown"
           /\ UNCHANGED <<operation, fault, dispatched, occupied>>
Settle == /\ phase \in {"inflight", "timedout"} /\ phase' = "done"
          /\ occupied' = FALSE
          /\ outcome' = IF timedOut THEN outcome ELSE "ok"
          /\ UNCHANGED <<operation, fault, dispatched, timedOut>>
CancelFailure == /\ phase = "inflight" /\ phase' = "done"
                 /\ fault' = "cancel" /\ occupied' = FALSE /\ outcome' = "ok"
                 /\ UNCHANGED <<operation, dispatched, timedOut>>
Next == SetupFailure \/ EarlyFire \/ Arm \/ ArmExpired \/ Dispatch \/ Timeout \/ Settle \/ CancelFailure
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"preflight", "armed", "inflight", "timedout", "done"}
          /\ operation \in {"get", "set"} /\ fault \in {"none", "setup", "early", "elapsed", "cancel"}
          /\ dispatched \in BOOLEAN /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN
          /\ outcome \in {"pending", "unavailable", "unknown", "ok"}
PreflightSafe == fault \in {"setup", "early", "elapsed"} => ~dispatched /\ ~occupied /\ outcome = "unavailable"
CancelSafe == fault = "cancel" => dispatched /\ ~occupied /\ outcome = "ok"
TimeoutRetainsCapacity == phase = "timedout" => occupied
TimeoutMutationUnknown == timedOut /\ operation = "set" => outcome = "unknown"
WitnessSetupFailure == fault # "setup"
WitnessEarlyFire == fault # "early"
WitnessArmExpired == fault # "elapsed"
WitnessCancelFailure == fault # "cancel"
WitnessTimeout == ~timedOut
=============================================================================
