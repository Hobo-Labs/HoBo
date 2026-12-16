---- MODULE RoutingSignals ----
EXTENDS Naturals, FiniteSets
CONSTANTS MaxRevision, MaxObserved, Capacity
VARIABLES phase, revision, observed, issued, settled, position
vars == <<phase,revision,observed,issued,settled,position>>
Revisions == 1..MaxRevision
Init == /\ position = 0 /\ phase = "Idle" /\ revision = 0 /\ observed = 0
        /\ issued = {} /\ settled = {}
Observe(r,t,optimal) ==
 /\ position + (IF optimal THEN 2 ELSE 1) <= Capacity
 /\ position' = position + 1
 /\ phase # "Pending"
 /\ r > revision /\ t >= observed
 /\ revision' = r /\ observed' = t
 /\ phase' = IF optimal THEN "Pending" ELSE "Held"
 /\ issued' = IF optimal THEN issued \cup {r} ELSE issued
 /\ UNCHANGED settled
Resolve(r,success) ==
 /\ position + 1 <= Capacity
 /\ position' = position + 1
 /\ phase = "Pending" /\ r = revision
 /\ phase' = IF success THEN "Applied" ELSE "Held"
 /\ settled' = settled \cup {r}
 /\ UNCHANGED <<revision,observed,issued>>
Next == \/ \E r \in Revisions,t \in 0..MaxObserved,b \in BOOLEAN : Observe(r,t,b)
        \/ \E r \in Revisions,b \in BOOLEAN : Resolve(r,b)
Spec == Init /\ [][Next]_vars
SingleFlight == issued \ settled = (IF phase = "Pending" THEN {revision} ELSE {})
Authorized == settled \subseteq issued /\ (phase = "Applied" => revision \in settled)
HasRoom == position <= Capacity /\ (phase = "Pending" => position < Capacity)
NoReplay == \A k \in issued : k <= revision
Monotone == [][revision' >= revision /\ observed' >= observed]_vars
NoDuplicate == [][issued' # issued => Cardinality(issued') = Cardinality(issued)+1 /\ revision' > revision]_vars
Respond == \E b \in BOOLEAN : Resolve(revision,b)
FairSettlement == WF_vars(Respond) => (\A r \in Revisions : (r \in issued) ~> (r \in settled))
====
