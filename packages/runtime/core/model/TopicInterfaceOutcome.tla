-------------------------- MODULE TopicInterfaceOutcome --------------------------
EXTENDS Naturals
VARIABLES kind, valid, state, authorized, dispatched, committed, result, origin
vars == <<kind, valid, state, authorized, dispatched, committed, result, origin>>
Init == /\ kind \in {"limits", "mutation"} /\ valid \in BOOLEAN /\ state = "idle"
        /\ authorized = TRUE /\ dispatched = FALSE /\ committed = FALSE
        /\ result = "pending" /\ origin = "none"
Revoke == /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<kind, valid, state, dispatched, committed, result, origin>>
Limits == /\ kind = "limits" /\ state = "idle" /\ state' = "done"
          /\ result' = IF authorized THEN "available" ELSE "unavailable"
          /\ origin' = "host" /\ UNCHANGED <<kind, valid, authorized, dispatched, committed>>
Invalid == /\ kind = "mutation" /\ ~valid /\ state = "idle" /\ state' = "done"
           /\ result' = "invalid-argument" /\ origin' = "input"
           /\ UNCHANGED <<kind, valid, authorized, dispatched, committed>>
Dispatch == /\ kind = "mutation" /\ valid /\ authorized /\ state = "idle"
            /\ state' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<kind, valid, authorized, committed, result, origin>>
Commit == /\ state = "inflight" /\ authorized /\ state' = "done" /\ committed' = TRUE
          /\ result' = "committed" /\ origin' = "provider"
          /\ UNCHANGED <<kind, valid, authorized, dispatched>>
Lost == /\ state = "inflight" /\ state' = "done" /\ result' = "unknown"
        /\ committed' \in BOOLEAN /\ origin' = "provider"
        /\ UNCHANGED <<kind, valid, authorized, dispatched>>
Next == Revoke \/ Limits \/ Invalid \/ Dispatch \/ Commit \/ Lost
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"limits", "mutation"} /\ valid \in BOOLEAN
          /\ state \in {"idle", "inflight", "done"} /\ authorized \in BOOLEAN
          /\ dispatched \in BOOLEAN /\ committed \in BOOLEAN
          /\ result \in {"pending", "available", "unavailable", "invalid-argument", "committed", "unknown"}
          /\ origin \in {"none", "host", "input", "provider"}
InputRejectionBeforeDispatch == origin = "input" => ~dispatched /\ ~valid
NoFalseInvalid == committed => result # "invalid-argument"
LimitsNoDispatch == kind = "limits" => ~dispatched
UnavailableHasNoLimits == kind = "limits" /\ ~authorized /\ state = "idle" => result # "available"
WitnessUnavailable == result # "unavailable"
WitnessUnknownCommitted == ~(result = "unknown" /\ committed)
=============================================================================
