---------------------------- MODULE BridgeAssignment ----------------------------
EXTENDS Naturals
VARIABLES owner, live, verified, phase, attempts, starts, accepted
vars == <<owner, live, verified, phase, attempts, starts, accepted>>
Init == /\ owner \in {"original", "other"}
        /\ live \in BOOLEAN /\ verified \in BOOLEAN
        /\ phase = "hook" /\ attempts = 0 /\ starts = 0 /\ accepted = FALSE
Poll == /\ phase = "hook" /\ attempts < 10
        /\ attempts' = attempts + 1
        /\ \E reply \in {"pending", "rejected", "observed"}:
            /\ accepted' = (reply = "observed" /\ owner = "original" /\ live /\ verified)
            /\ phase' = IF accepted' THEN "start"
                        ELSE IF reply = "pending" /\ attempts' < 10 THEN "hook" ELSE "refused"
        /\ UNCHANGED <<owner, live, verified, starts>>
Timeout == /\ phase \in {"hook", "start"} /\ phase' = "refused"
           /\ UNCHANGED <<owner, live, verified, attempts, starts, accepted>>
Start == /\ phase = "start" /\ phase' = "running" /\ starts' = starts + 1
         /\ UNCHANGED <<owner, live, verified, attempts, accepted>>
Replay == /\ phase \in {"running", "refused"} /\ UNCHANGED vars
Next == Poll \/ Timeout \/ Start \/ Replay
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
OnlyAssigned == starts > 0 => owner = "original" /\ live /\ verified /\ accepted
SingleUse == starts <= 1 /\ attempts <= 10
BoundedDecision == <>(phase \in {"running", "refused"})
=============================================================================
