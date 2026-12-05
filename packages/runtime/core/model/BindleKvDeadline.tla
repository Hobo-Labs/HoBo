--------------------------- MODULE BindleKvDeadline ---------------------------
EXTENDS Naturals
Ops == {"get", "set", "delete"}
VARIABLES op, phase, timerFailed, dispatched, occupied, result, committed
vars == <<op, phase, timerFailed, dispatched, occupied, result, committed>>
Init == /\ op \in Ops /\ phase = "idle" /\ timerFailed = FALSE
        /\ dispatched = FALSE /\ occupied = FALSE
        /\ result = "pending" /\ committed = FALSE
Reserve == /\ phase = "idle" /\ phase' = "reserved" /\ occupied' = TRUE
           /\ UNCHANGED <<op, timerFailed, dispatched, result, committed>>
TimerReady == /\ phase = "reserved" /\ phase' = "armed"
              /\ UNCHANGED <<op, timerFailed, dispatched, occupied, result, committed>>
TimerFailure == /\ phase = "reserved" /\ phase' = "done" /\ timerFailed' = TRUE
                /\ result' = "unavailable" /\ occupied' = FALSE
                /\ UNCHANGED <<op, dispatched, committed>>
DeadlineBeforeDispatch == /\ phase = "armed" /\ phase' = "done"
                          /\ result' = "unavailable" /\ occupied' = FALSE
                          /\ UNCHANGED <<op, timerFailed, dispatched, committed>>
Dispatch == /\ phase = "armed" /\ phase' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<op, timerFailed, occupied, result, committed>>
DeadlineAfterDispatch == /\ phase = "inflight" /\ phase' = "timedout"
                         /\ result' = IF op = "get" THEN "unavailable" ELSE "unknown"
                         /\ UNCHANGED <<op, timerFailed, dispatched, occupied, committed>>
Settle == /\ phase \in {"inflight", "timedout"} /\ phase' = "done"
          /\ committed' \in IF op = "get" THEN {FALSE} ELSE BOOLEAN
          /\ result' = IF phase = "timedout" THEN result ELSE "ok"
          /\ occupied' = FALSE
          /\ UNCHANGED <<op, timerFailed, dispatched>>
Next == Reserve \/ TimerReady \/ TimerFailure \/ DeadlineBeforeDispatch \/ Dispatch
        \/ DeadlineAfterDispatch \/ Settle
Spec == Init /\ [][Next]_vars
TypeOK == /\ op \in Ops /\ phase \in {"idle", "reserved", "armed", "inflight", "timedout", "done"}
          /\ timerFailed \in BOOLEAN /\ dispatched \in BOOLEAN /\ occupied \in BOOLEAN
          /\ result \in {"pending", "unavailable", "unknown", "ok"} /\ committed \in BOOLEAN
NoDispatchAfterTimerFailure == timerFailed => ~dispatched /\ ~occupied /\ result = "unavailable"
UnknownRequiresDispatch == result = "unknown" => dispatched /\ op # "get"
NoFalseUnavailableMutation == committed => result \in {"ok", "unknown"}
TimeoutRetainsCapacity == phase = "timedout" => occupied
WitnessTimerFailure == ~timerFailed
WitnessUnknownCommit == ~(result = "unknown" /\ committed)
=============================================================================
