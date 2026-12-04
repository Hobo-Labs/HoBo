------------------------- MODULE CloudflareD1TopicBuses -------------------------
EXTENDS Naturals

Topics == {"a", "b", "c", "d"}
Group(t) == IF t \in {"a", "b"} THEN 1 ELSE 2
Owner(t) == IF Group(t) = 1 THEN "a" ELSE "c"
VARIABLE routes
vars == <<routes>>

Init == routes = [t \in Topics |-> 0]
Assign(t) ==
  /\ routes[t] = 0
  /\ (t = Owner(t) \/ routes[Owner(t)] # 0)
  /\ routes' = [routes EXCEPT ![t] = Group(t)]
Next == \E t \in Topics: Assign(t)
Spec == Init /\ [][Next]_vars

TypeOK == routes \in [Topics -> 0..2]
NoCrossBus == \A t \in Topics: routes[t] = 0 \/ routes[t] = Group(t)
SharedBus == \A t, u \in Topics:
  (routes[t] # 0 /\ routes[u] # 0 /\ Group(t) = Group(u)) => routes[t] = routes[u]
OwnerFirst == \A t \in Topics: routes[t] # 0 => routes[Owner(t)] # 0
NeverComplete == \E t \in Topics: routes[t] = 0
=============================================================================
