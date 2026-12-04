-------------------------- MODULE BindleStorageStartup --------------------------
EXTENDS Naturals, FiniteSets
Scopes == {"kv", "bucket", "queue", "topic"}
VARIABLES start, active, occupied, published, lateDispatch, lateDisclosure
vars == <<start, active, occupied, published, lateDispatch, lateDisclosure>>
Init == /\ start = "idle" /\ active = Scopes /\ occupied = {}
        /\ published = FALSE /\ lateDispatch = FALSE /\ lateDisclosure = FALSE
Begin == /\ start = "idle" /\ active = Scopes /\ occupied = {}
         /\ start' = "pending" /\ UNCHANGED <<active, occupied, published, lateDispatch, lateDisclosure>>
Dispatch(s) == /\ s \in active /\ s \notin occupied
               /\ occupied' = occupied \cup {s}
               /\ lateDispatch' = lateDispatch \/ start = "unknown"
               /\ UNCHANGED <<start, active, published, lateDisclosure>>
Settle(s) == /\ s \in occupied /\ occupied' = occupied \ {s}
             /\ lateDisclosure' = lateDisclosure \/ (s \in active /\ start = "unknown")
             /\ UNCHANGED <<start, active, published, lateDispatch>>
Complete == /\ start = "pending" /\ active = Scopes /\ occupied = {}
            /\ start' = "started" /\ published' = TRUE
            /\ UNCHANGED <<active, occupied, lateDispatch, lateDisclosure>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = {}
        /\ UNCHANGED <<occupied, published, lateDispatch, lateDisclosure>>
Revoke(s) == /\ s \in active /\ active' = active \ {s}
             /\ UNCHANGED <<start, occupied, published, lateDispatch, lateDisclosure>>
Next == Begin \/ (\E s \in Scopes: Dispatch(s) \/ Settle(s) \/ Revoke(s)) \/ Complete \/ Fail
Spec == Init /\ [][Next]_vars
TypeOK == /\ start \in {"idle", "pending", "started", "unknown"}
          /\ active \subseteq Scopes /\ occupied \subseteq Scopes
          /\ published \in BOOLEAN /\ lateDispatch \in BOOLEAN /\ lateDisclosure \in BOOLEAN
FailureFencesAll == start = "unknown" => active = {}
NoLateDispatch == ~lateDispatch
NoLateDisclosure == ~lateDisclosure
PublishedOnlyCompleted == published => start = "started"
WitnessStarted == ~published
WitnessFailure == start # "unknown"
=============================================================================
