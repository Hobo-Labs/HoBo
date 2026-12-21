---------------------- MODULE PairApproval ----------------------
EXTENDS Naturals
CONSTANT Mutation
VARIABLES clock, phase, pending, approvals, grantedAt, access
vars == <<clock, phase, pending, approvals, grantedAt, access>>
Init == /\ clock = 0 /\ phase = "pending" /\ pending = {}
        /\ approvals = 0 /\ grantedAt = 0 /\ access = FALSE
Tick == /\ clock < 4 /\ clock' = clock + 1 /\ access' = FALSE
        /\ UNCHANGED <<phase,pending,approvals,grantedAt>>
Begin(i) == /\ phase = "pending" /\ clock < 2 /\ i \notin pending
            /\ pending' = pending \cup {i}
            /\ UNCHANGED <<clock,phase,approvals,grantedAt,access>>
Finish(i) == /\ i \in pending
             /\ (phase = "pending" \/ Mutation = "replay")
             /\ (clock < 2 \/ Mutation = "startOnly")
             /\ phase' = "paired" /\ approvals' = approvals+1
             /\ grantedAt' = clock /\ pending' = pending \ {i}
             /\ UNCHANGED <<clock,access>>
Logout == /\ phase # "closed" /\ phase' = "closed" /\ access' = FALSE
          /\ UNCHANGED <<clock,pending,approvals,grantedAt>>
Read == /\ access' = (phase = "paired" /\ (clock < grantedAt+2 \/ Mutation = "forever"))
        /\ UNCHANGED <<clock,phase,pending,approvals,grantedAt>>
Next == Tick \/ Logout \/ Read \/ (\E i \in {1,2} : Begin(i) \/ Finish(i))
Spec == Init /\ [][Next]_vars
OneApproval == approvals <= 1
BeforeDeadline == approvals > 0 => grantedAt < 2
LiveAccess == access => phase = "paired" /\ approvals = 1 /\ clock < grantedAt+2
ClosedStaysClosed == phase = "closed" => ~access
=================================================================
