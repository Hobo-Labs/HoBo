-------------------- MODULE CiProviderSnapshots --------------------
EXTENDS Naturals
\* One uniquely identified provider account reports its current spending.
CONSTANTS Cap, Cost, Reports
VARIABLES phase, reported
vars == <<phase, reported>>
Init == /\ phase = "unrouted" /\ reported \in Reports
Route == /\ phase = "unrouted"
         /\ phase' = IF reported + Cost <= Cap THEN "admitted" ELSE "refused"
         /\ UNCHANGED reported
Done == /\ phase \in {"admitted", "refused"} /\ UNCHANGED vars
Next == Route \/ Done
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"unrouted", "admitted", "refused"}
          /\ reported \in Reports
NoUnderfundedAdmission == phase = "admitted" => reported + Cost <= Cap
=============================================================================
