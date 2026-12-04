-------------------------- MODULE BindleStorageStartup --------------------------
EXTENDS Naturals, FiniteSets
Scopes == {"kv", "bucket", "queue", "topic"}
VARIABLES selected, start, active, occupied, published, lateDispatch, lateDisclosure
vars == <<selected, start, active, occupied, published, lateDispatch, lateDisclosure>>
Init == /\ selected \in (SUBSET Scopes) \ {{}}
        /\ start = "idle" /\ active = selected /\ occupied = {}
        /\ published = FALSE /\ lateDispatch = FALSE /\ lateDisclosure = FALSE
Begin == /\ start = "idle" /\ active = selected /\ occupied = {}
         /\ start' = "pending" /\ UNCHANGED <<selected, active, occupied, published, lateDispatch, lateDisclosure>>
Dispatch(s) == /\ s \in active /\ s \notin occupied
               /\ occupied' = occupied \cup {s}
               /\ lateDispatch' = lateDispatch \/ start = "unknown"
               /\ UNCHANGED <<selected, start, active, published, lateDisclosure>>
Settle(s) == /\ s \in occupied /\ occupied' = occupied \ {s}
             /\ lateDisclosure' = lateDisclosure \/ (s \in active /\ start = "unknown")
             /\ UNCHANGED <<selected, start, active, published, lateDispatch>>
Complete == /\ start = "pending" /\ active = selected /\ occupied = {}
            /\ start' = "started" /\ published' = TRUE
            /\ UNCHANGED <<selected, active, occupied, lateDispatch, lateDisclosure>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = {}
        /\ UNCHANGED <<selected, occupied, published, lateDispatch, lateDisclosure>>
Revoke(s) == /\ s \in active /\ active' = active \ {s}
             /\ UNCHANGED <<selected, start, occupied, published, lateDispatch, lateDisclosure>>
Next == Begin \/ (\E s \in Scopes: Dispatch(s) \/ Settle(s) \/ Revoke(s)) \/ Complete \/ Fail
Spec == Init /\ [][Next]_vars
TypeOK == /\ selected \in (SUBSET Scopes) \ {{}}
          /\ start \in {"idle", "pending", "started", "unknown"}
          /\ active \subseteq selected /\ occupied \subseteq selected
          /\ published \in BOOLEAN /\ lateDispatch \in BOOLEAN /\ lateDisclosure \in BOOLEAN
FailureFencesAll == start = "unknown" => active = {}
NoLateDispatch == ~lateDispatch
NoLateDisclosure == ~lateDisclosure
PublishedOnlyCompleted == published => start = "started"
WitnessStarted == ~published
WitnessFailure == start # "unknown"
=============================================================================
