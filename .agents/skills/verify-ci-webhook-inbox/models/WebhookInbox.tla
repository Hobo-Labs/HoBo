--------------------------- MODULE WebhookInbox ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Ids, MaxTime, HostMax, MaxJumps, Retention, Step, Redelivery, PruneClock
ASSUME Redelivery <= Retention /\ Step < Retention /\ MaxTime <= HostMax
ASSUME PruneClock \in {"stamp", "newest", "acknowledged", "capped", "kept", "anchored", "prune-clock"}

Times == 0..MaxTime
Hosts == 0..HostMax
Never == HostMax + 1
VARIABLES now, host, jumps, stamp, kept, completed, firstSeen, processed, anchor, cfrom, cto
vars == <<now, host, jumps, stamp, kept, completed, firstSeen, processed, anchor, cfrom, cto>>

Stored == {id \in Ids : stamp[id] # Never}
Max(S) == IF S = {} THEN Never ELSE CHOOSE m \in S : \A n \in S : n <= m
Min(a, b) == IF a <= b THEN a ELSE b
Max2(a, b) == IF a >= b THEN a ELSE b
Newest == Max({stamp[id] : id \in Stored})
Acknowledged == Max({stamp[id] : id \in {i \in Stored : completed[i] /\ processed[i] > 0}})
Anchor(at) == Min(at, IF Acknowledged # Never THEN Acknowledged
                      ELSE IF Newest # Never THEN Newest ELSE at)

Anchored == PruneClock \in {"anchored", "prune-clock"}
Stamps == IF PruneClock \in {"kept", "anchored", "prune-clock"} THEN {host} ELSE Hosts
Candidate(at) == IF cfrom # Never /\ at >= cfrom /\ at <= cto + Step
                 THEN <<cfrom, Max2(cto, at)>> ELSE <<at, at>>
Advanced(at) ==
  IF anchor = Never THEN <<at, Never, Never>>
  ELSE IF at <= anchor + Step THEN <<Max2(anchor, at), Never, Never>>
  ELSE LET c == Candidate(at) IN
       IF c[2] - c[1] >= Retention THEN <<c[2], Never, Never>>
       ELSE <<anchor, c[1], c[2]>>
Clock == IF Anchored THEN Advanced(host) ELSE <<anchor, cfrom, cto>>

Pruned(at, id) ==
  /\ id \in Stored /\ completed[id]
  /\ CASE PruneClock = "stamp" -> stamp[id] + Retention < at
       [] PruneClock = "newest" -> stamp[id] + Retention < Min(at, IF Newest = Never THEN at ELSE Newest)
       [] PruneClock = "acknowledged" -> stamp[id] + Retention < Anchor(at)
       [] PruneClock = "capped" -> stamp[id] + Retention < Min(at, host)
       [] PruneClock = "kept" -> kept[id] + Retention < host
       [] Anchored -> kept[id] + Retention < Clock[1]

KeptAt == CASE PruneClock = "prune-clock" -> Max2(host, Clock[1])
            [] OTHER -> host

Init == /\ now = 0 /\ host \in Hosts /\ jumps = 0
        /\ stamp = [id \in Ids |-> Never] /\ kept = [id \in Ids |-> Never]
        /\ completed = [id \in Ids |-> FALSE]
        /\ firstSeen = [id \in Ids |-> Never]
        /\ processed = [id \in Ids |-> 0]
        /\ anchor = Never /\ cfrom = Never /\ cto = Never

Unchanged == <<stamp, kept, completed, firstSeen, processed, anchor, cfrom, cto>>
Tick == /\ now < MaxTime /\ host < HostMax
        /\ now' = now + 1 /\ host' = host + 1
        /\ UNCHANGED <<jumps>> /\ UNCHANGED Unchanged
Jump(to) == /\ jumps < MaxJumps /\ to # host
            /\ host' = to /\ jumps' = jumps + 1
            /\ UNCHANGED now /\ UNCHANGED Unchanged

Deliverable(id) == firstSeen[id] = Never \/ now <= firstSeen[id] + Redelivery

Duplicate(id) == /\ Deliverable(id) /\ id \in Stored
                 /\ UNCHANGED vars

Accept(id, at) ==
  /\ Deliverable(id) /\ id \notin Stored
  /\ LET gone == {i \in Ids : Pruned(at, i)} IN
     /\ stamp' = [i \in Ids |-> IF i = id THEN at ELSE IF i \in gone THEN Never ELSE stamp[i]]
     /\ kept' = [i \in Ids |-> IF i = id THEN KeptAt ELSE IF i \in gone THEN Never ELSE kept[i]]
     /\ completed' = [i \in Ids |-> IF i = id THEN FALSE ELSE IF i \in gone THEN FALSE ELSE completed[i]]
  /\ firstSeen' = [firstSeen EXCEPT ![id] = IF @ = Never THEN now ELSE @]
  /\ anchor' = Clock[1] /\ cfrom' = Clock[2] /\ cto' = Clock[3]
  /\ UNCHANGED <<now, host, jumps, processed>>

Process(id) == /\ id \in Stored /\ ~completed[id]
               /\ completed' = [completed EXCEPT ![id] = TRUE]
               /\ processed' = [processed EXCEPT ![id] = @ + 1]
               /\ UNCHANGED <<now, host, jumps, stamp, kept, firstSeen, anchor, cfrom, cto>>

Done == now = MaxTime /\ UNCHANGED vars
Stuck == host = HostMax /\ UNCHANGED vars

Next == \/ Tick \/ Done \/ Stuck \/ \E to \in Hosts : Jump(to)
        \/ \E id \in Ids : Duplicate(id) \/ Process(id) \/ \E at \in Stamps : Accept(id, at)
Spec == Init /\ [][Next]_vars

TypeOK == /\ now \in Times /\ host \in Hosts /\ jumps \in 0..MaxJumps
          /\ anchor \in Hosts \cup {Never} /\ cfrom \in Hosts \cup {Never} /\ cto \in Hosts \cup {Never}
          /\ \A id \in Ids : /\ stamp[id] \in Hosts \cup {Never}
                             /\ kept[id] \in Hosts \cup {Never}
                             /\ completed[id] \in BOOLEAN
                             /\ firstSeen[id] \in Times \cup {Never}
                             /\ processed[id] \in 0..2
AtMostOnce == \A id \in Ids : processed[id] <= 1
=============================================================================
