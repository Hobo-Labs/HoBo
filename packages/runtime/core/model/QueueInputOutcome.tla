---------------------------- MODULE QueueInputOutcome ----------------------------
EXTENDS Naturals
Ops == {"enqueue", "dequeue", "complete", "release", "extend"}
VARIABLES op, valid, state, dispatched, committed, result, origin
vars == <<op, valid, state, dispatched, committed, result, origin>>
Init == /\ op \in Ops /\ valid \in BOOLEAN /\ state = "idle"
        /\ dispatched = FALSE /\ committed = FALSE
        /\ result = "pending" /\ origin = "none"
RejectInput == /\ state = "idle" /\ ~valid /\ state' = "done"
               /\ result' = "invalid-argument" /\ origin' = "input"
               /\ UNCHANGED <<op, valid, dispatched, committed>>
Dispatch == /\ state = "idle" /\ valid /\ state' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<op, valid, committed, result, origin>>
Commit == /\ state = "inflight" /\ state' = "done" /\ committed' = TRUE
          /\ result' = "committed" /\ origin' = "provider"
          /\ UNCHANGED <<op, valid, dispatched>>
Lost == /\ state = "inflight" /\ state' = "done" /\ result' = "unknown"
        /\ committed' \in BOOLEAN /\ origin' = "provider"
        /\ UNCHANGED <<op, valid, dispatched>>
Next == RejectInput \/ Dispatch \/ Commit \/ Lost
Spec == Init /\ [][Next]_vars
TypeOK == /\ op \in Ops /\ valid \in BOOLEAN /\ state \in {"idle", "inflight", "done"}
          /\ dispatched \in BOOLEAN /\ committed \in BOOLEAN
          /\ result \in {"pending", "invalid-argument", "committed", "unknown"}
          /\ origin \in {"none", "input", "provider"}
InputRejectionBeforeDispatch == origin = "input" => ~dispatched /\ ~valid
NoDispatchForInvalid == ~valid => ~dispatched
NoFalseInvalid == committed => result # "invalid-argument"
WitnessInvalid == result # "invalid-argument"
WitnessUnknownCommitted == ~(result = "unknown" /\ committed)
=============================================================================
