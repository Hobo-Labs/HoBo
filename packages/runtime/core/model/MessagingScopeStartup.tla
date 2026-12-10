------------------------- MODULE MessagingScopeStartup -------------------------
EXTENDS Naturals
CONSTANTS A, B
Hosts == {A, B}
VARIABLES revoked, stage, badBegin, badInvoke, badComplete
vars == <<revoked, stage, badBegin, badInvoke, badComplete>>
Init == /\ revoked = {} /\ stage = [h \in Hosts |-> "idle"]
        /\ badBegin = FALSE /\ badInvoke = FALSE /\ badComplete = FALSE
Begin(h) == /\ stage[h] = "idle" /\ h \notin revoked
            /\ stage' = [stage EXCEPT ![h] = "pending"]
            /\ badBegin' = (badBegin \/ h \in revoked)
            /\ UNCHANGED <<revoked, badInvoke, badComplete>>
Invoke(h) == /\ stage[h] = "pending" /\ h \notin revoked
             /\ stage' = [stage EXCEPT ![h] = "running"]
             /\ badInvoke' = (badInvoke \/ h \in revoked)
             /\ UNCHANGED <<revoked, badBegin, badComplete>>
Complete(h) == /\ stage[h] = "running" /\ h \notin revoked
               /\ stage' = [stage EXCEPT ![h] = "started"]
               /\ badComplete' = (badComplete \/ h \in revoked)
               /\ UNCHANGED <<revoked, badBegin, badInvoke>>
Revoke(h) == /\ h \notin revoked /\ revoked' = revoked \cup {h}
             /\ UNCHANGED <<stage, badBegin, badInvoke, badComplete>>
Next == \E h \in Hosts: Begin(h) \/ Invoke(h) \/ Complete(h) \/ Revoke(h)
Spec == Init /\ [][Next]_vars
TypeOK == /\ revoked \subseteq Hosts /\ stage \in [Hosts -> {"idle", "pending", "running", "started"}]
          /\ badBegin \in BOOLEAN /\ badInvoke \in BOOLEAN /\ badComplete \in BOOLEAN
NoRevokedBegin == ~badBegin
NoRevokedInvoke == ~badInvoke
NoRevokedComplete == ~badComplete
WitnessIndependentStart == ~(A \in revoked /\ stage[B] = "started")
=============================================================================
