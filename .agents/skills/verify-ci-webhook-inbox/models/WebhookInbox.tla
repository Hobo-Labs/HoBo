--------------------------- MODULE WebhookInbox ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Ids, MaxTime, Retention, Redelivery, PruneClock
ASSUME Redelivery <= Retention
ASSUME PruneClock \in {"stamp", "newest", "acknowledged", "capped", "kept"}

Times == 0..MaxTime
Never == MaxTime + 1
VARIABLES now, stamp, kept, completed, firstSeen, processed
vars == <<now, stamp, kept, completed, firstSeen, processed>>

Stored == {id \in Ids : stamp[id] # Never}
Max(S) == IF S = {} THEN Never ELSE CHOOSE m \in S : \A n \in S : n <= m
Min(a, b) == IF a <= b THEN a ELSE b
Newest == Max({stamp[id] : id \in Stored})
Acknowledged == Max({stamp[id] : id \in {i \in Stored : completed[i] /\ processed[i] > 0}})
Anchor(at) == Min(at, IF Acknowledged # Never THEN Acknowledged
                      ELSE IF Newest # Never THEN Newest ELSE at)
Pruned(at, id) ==
  /\ id \in Stored /\ completed[id]
  /\ CASE PruneClock = "stamp" -> stamp[id] + Retention < at
       [] PruneClock = "newest" -> stamp[id] + Retention < Min(at, IF Newest = Never THEN at ELSE Newest)
       [] PruneClock = "acknowledged" -> stamp[id] + Retention < Anchor(at)
       [] PruneClock = "capped" -> stamp[id] + Retention < Min(at, now)
       [] PruneClock = "kept" -> kept[id] + Retention < now

Init == /\ now = 0
        /\ stamp = [id \in Ids |-> Never] /\ kept = [id \in Ids |-> Never]
        /\ completed = [id \in Ids |-> FALSE]
        /\ firstSeen = [id \in Ids |-> Never]
        /\ processed = [id \in Ids |-> 0]

Tick == /\ now < MaxTime /\ now' = now + 1
        /\ UNCHANGED <<stamp, kept, completed, firstSeen, processed>>

Deliverable(id) == firstSeen[id] = Never \/ now <= firstSeen[id] + Redelivery

Duplicate(id) == /\ Deliverable(id) /\ id \in Stored
                 /\ UNCHANGED vars

Accept(id, at) ==
  /\ Deliverable(id) /\ id \notin Stored
  /\ LET gone == {i \in Ids : Pruned(at, i)} IN
     /\ stamp' = [i \in Ids |-> IF i = id THEN at ELSE IF i \in gone THEN Never ELSE stamp[i]]
     /\ kept' = [i \in Ids |-> IF i = id THEN now ELSE IF i \in gone THEN Never ELSE kept[i]]
     /\ completed' = [i \in Ids |-> IF i = id THEN FALSE ELSE IF i \in gone THEN FALSE ELSE completed[i]]
  /\ firstSeen' = [firstSeen EXCEPT ![id] = IF @ = Never THEN now ELSE @]
  /\ UNCHANGED <<now, processed>>

Process(id) == /\ id \in Stored /\ ~completed[id]
               /\ completed' = [completed EXCEPT ![id] = TRUE]
               /\ processed' = [processed EXCEPT ![id] = @ + 1]
               /\ UNCHANGED <<now, stamp, kept, firstSeen>>

Done == now = MaxTime /\ UNCHANGED vars

Next == \/ Tick \/ Done
        \/ \E id \in Ids : Duplicate(id) \/ Process(id) \/ \E at \in Times : Accept(id, at)
Spec == Init /\ [][Next]_vars

TypeOK == /\ now \in Times
          /\ \A id \in Ids : /\ stamp[id] \in Times \cup {Never}
                             /\ kept[id] \in Times \cup {Never}
                             /\ completed[id] \in BOOLEAN
                             /\ firstSeen[id] \in Times \cup {Never}
                             /\ processed[id] \in 0..2
AtMostOnce == \A id \in Ids : processed[id] <= 1
=============================================================================
