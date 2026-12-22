---------------------------- MODULE ReleaseRetry ----------------------------
EXTENDS Naturals
CONSTANT MaxPasses
VARIABLES phase, observed, blocked, reason
vars == <<phase, observed, blocked, reason>>
Codes == {"retryable", "permanent"}
Init == /\ phase = "reconcile" /\ observed = "none" /\ blocked = 0 /\ reason = "none"
Accept == /\ phase = "reconcile" /\ phase' = "settle" /\ observed' = "converged"
          /\ blocked' = 0 /\ UNCHANGED reason
Refuse(code) == /\ phase = "reconcile" /\ phase' = "settle" /\ observed' = code
                /\ blocked' = IF code = "retryable" THEN blocked + 1 ELSE 0
                /\ UNCHANGED reason
MayRetry == observed = "retryable" /\ blocked < MaxPasses
Retry == /\ phase = "settle" /\ MayRetry /\ phase' = "reconcile"
         /\ UNCHANGED <<observed, blocked, reason>>
Promote == /\ phase = "settle" /\ observed = "converged" /\ phase' = "promoted"
           /\ UNCHANGED <<observed, blocked, reason>>
RollBack == /\ phase = "settle" /\ observed \in Codes /\ ~MayRetry
            /\ phase' = "rolled-back" /\ reason' = observed
            /\ UNCHANGED <<observed, blocked>>
Done == /\ phase \in {"promoted", "rolled-back"} /\ UNCHANGED vars
Next == Accept \/ (\E code \in Codes : Refuse(code)) \/ Retry \/ Promote \/ RollBack \/ Done
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"reconcile", "settle", "promoted", "rolled-back"}
          /\ observed \in Codes \cup {"none", "converged"}
          /\ blocked \in 0..MaxPasses /\ reason \in Codes \cup {"none"}
RetryableKeepsRollout == phase = "rolled-back" /\ reason = "retryable" => blocked = MaxPasses
PermanentStops == phase = "reconcile" => observed # "permanent"
RollbackKeepsReason == phase = "rolled-back" => reason \in Codes /\ reason = observed
=============================================================================
