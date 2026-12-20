------------------------- MODULE MachineDiscovery -------------------------
EXTENDS Naturals, FiniteSets
VARIABLES allowed, outcome, seen, pending, selected, probes
vars == <<allowed, outcome, seen, pending, selected, probes>>
Hosts == {1,2,3}
Remaining == allowed \ seen
Fit == {h \in allowed : outcome[h] = "fit"}
Done == selected # 0 \/ (pending = 0 /\ Remaining = {})
Init == /\ allowed \in SUBSET Hosts
        /\ outcome \in [Hosts -> {"timeout","mismatch","fit"}]
        /\ seen = {} /\ pending = 0 /\ selected = 0 /\ probes = 0
Start == /\ ~Done /\ pending = 0
         /\ pending' \in Remaining /\ probes' = probes + 1
         /\ UNCHANGED <<allowed, outcome, seen, selected>>
Finish == /\ pending # 0
          /\ seen' = seen \cup {pending} /\ pending' = 0
          /\ selected' = IF outcome[pending] = "fit" THEN pending ELSE 0
          /\ UNCHANGED <<allowed, outcome, probes>>
Next == Start \/ Finish \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Scoped == seen \subseteq allowed /\ (pending = 0 \/ pending \in Remaining)
Bounded == probes <= Cardinality(allowed) /\ probes = Cardinality(seen) + (IF pending = 0 THEN 0 ELSE 1)
SafeSelection == selected # 0 => pending = 0 /\ selected \in (Fit \cap seen)
NoStarvation == <>(Done /\ (Fit = {} \/ selected \in Fit))
=============================================================================
