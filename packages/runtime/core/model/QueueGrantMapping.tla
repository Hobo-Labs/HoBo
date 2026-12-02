-------------------------- MODULE QueueGrantMapping --------------------------
EXTENDS Naturals, Sequences, FiniteSets
Verbs == {"enqueue", "dequeue"}
Ops == {"enqueue", "dequeue", "complete", "release", "extend"}
Declarations == {<<>>, <<"enqueue">>, <<"dequeue">>, <<"enqueue", "dequeue">>, <<"dequeue", "enqueue">>, <<"enqueue", "enqueue">>, <<"dequeue", "dequeue">>}
AsSet(s) == {s[i] : i \in 1..Len(s)}
Unique(s) == Cardinality(AsSet(s)) = Len(s)
Verb(op) == IF op = "enqueue" THEN "enqueue" ELSE "dequeue"
VARIABLES declared, allowed, mapped, dispatched
vars == <<declared, allowed, mapped, dispatched>>
Init == /\ declared \in Declarations /\ allowed \in SUBSET Verbs
        /\ mapped = FALSE /\ dispatched = "none"
Map == /\ ~mapped /\ Unique(declared) /\ AsSet(declared) = allowed
       /\ mapped' = TRUE /\ UNCHANGED <<declared, allowed, dispatched>>
Dispatch(op) == /\ mapped /\ dispatched = "none" /\ op \in Ops /\ Verb(op) \in allowed
                /\ dispatched' = op /\ UNCHANGED <<declared, allowed, mapped>>
Next == Map \/ (\E op \in Ops: Dispatch(op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \in Declarations /\ allowed \in SUBSET Verbs
          /\ mapped \in BOOLEAN /\ dispatched \in Ops \cup {"none"}
MappingAgrees == mapped => (Unique(declared) /\ AsSet(declared) = allowed)
DispatchAllowed == dispatched = "none" \/ (mapped /\ Verb(dispatched) \in allowed /\ Verb(dispatched) \in AsSet(declared))
SettlementRequiresDequeue == dispatched \in {"complete", "release", "extend"} => "dequeue" \in allowed
WitnessEnqueue == dispatched # "enqueue"
WitnessSettlement == dispatched \notin {"complete", "release", "extend"}
=============================================================================
