------------------------- MODULE CloudflareMessagingRequests -------------------------
EXTENDS Naturals, FiniteSets
Requests == {1, 2}
VARIABLES phase, alive, occupied, leaked
vars == <<phase, alive, occupied, leaked>>
Init == /\ phase = [r \in Requests |-> "idle"]
        /\ alive = Requests /\ occupied = {} /\ leaked = FALSE
Dispatch(r) == /\ r \in alive /\ phase[r] = "idle"
               /\ Cardinality(occupied) < 1
               /\ occupied' = occupied \cup {r}
               /\ phase' = [phase EXCEPT ![r] = "running"]
               /\ UNCHANGED <<alive, leaked>>
Timeout(r) == /\ phase[r] = "running"
              /\ phase' = [phase EXCEPT ![r] = "timedout"]
              /\ UNCHANGED <<alive, occupied, leaked>>
Complete(r) == /\ phase[r] \in {"running", "timedout"}
               /\ occupied' = occupied \ {r}
               /\ phase' = [phase EXCEPT ![r] = "complete"]
               /\ UNCHANGED <<alive, leaked>>
Close(r) == /\ r \in alive /\ alive' = alive \ {r}
            /\ UNCHANGED <<phase, occupied, leaked>>
Disclose(r) == /\ phase[r] = "complete" /\ r \in alive
               /\ leaked' = (leaked \/ (r \notin alive))
               /\ phase' = [phase EXCEPT ![r] = "disclosed"]
               /\ UNCHANGED <<alive, occupied>>
Next == \E r \in Requests: Dispatch(r) \/ Timeout(r) \/ Complete(r) \/ Close(r) \/ Disclose(r)
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in [Requests -> {"idle", "running", "timedout", "complete", "disclosed"}]
          /\ alive \subseteq Requests /\ occupied \subseteq Requests /\ leaked \in BOOLEAN
SharedCapacity == Cardinality(occupied) <= 1
InFlightReserved == \A r \in Requests: phase[r] \in {"running", "timedout"} => r \in occupied
NoRetiredDisclosure == ~leaked
NeverDisclosed == \A r \in Requests: phase[r] # "disclosed"
=============================================================================
