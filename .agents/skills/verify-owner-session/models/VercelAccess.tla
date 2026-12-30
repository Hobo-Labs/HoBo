--------------------------- MODULE VercelAccess ---------------------------
EXTENDS Naturals
VARIABLES phase, choice, grants, result, directed, guard
vars == <<phase, choice, grants, result, directed, guard>>
Unavailable == {"teamUnavailable", "projectUnavailable"}
Terminal == phase \in {"reuse", "save", "stop"}
Init == /\ phase = "choice" /\ choice = "none" /\ grants = 0
        /\ result = "refused" /\ directed = FALSE /\ guard = "unchecked"
Choose ==
    /\ phase = "choice"
    /\ choice' \in {"recheck", "replace"}
    /\ phase' = IF choice' = "replace" THEN "device" ELSE "read"
    /\ UNCHANGED <<grants, result, directed, guard>>
ReadStored ==
    /\ phase = "read"
    /\ result' \in {"refused", "valid"}
    /\ phase' = IF result' = "valid" THEN "reuse" ELSE "choice"
    /\ UNCHANGED <<choice, grants, directed, guard>>
Approve ==
    /\ phase = "device"
    /\ grants' = grants + 1 /\ phase' = "verify"
    /\ UNCHANGED <<choice, result, directed, guard>>
Verify ==
    /\ phase = "verify"
    /\ result' \in {"verified", "wrongTeam", "wrongProject"} \cup Unavailable
    /\ phase' = IF result' = "verified" THEN "save"
                ELSE IF result' \in Unavailable THEN "review" ELSE "stop"
    /\ UNCHANGED <<choice, grants, directed, guard>>
Review ==
    /\ phase = "review"
    /\ directed' \in BOOLEAN
    /\ guard' \in {"current", "changedEntry", "lostAuthority", "changedScope"}
    /\ phase' = IF directed' /\ guard' = "current" THEN "verify" ELSE "stop"
    /\ UNCHANGED <<choice, grants, result>>
Interrupt ==
    /\ ~Terminal
    /\ result' \in {"cancelled", "pendingReceipt"}
    /\ phase' = "stop"
    /\ UNCHANGED <<choice, grants, directed, guard>>
Next == Choose \/ ReadStored \/ Approve \/ Verify \/ Review \/ Interrupt
        \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
StoredReuse == phase = "reuse" => (choice = "recheck" /\ result = "valid" /\ grants = 0)
DeviceConsent == (phase = "device" \/ grants > 0) => choice = "replace"
SingleGrant == grants <= 1
VerifiedTarget == phase = "save" => (grants = 1 /\ result = "verified")
FreshRecheck == (phase = "verify" /\ result \in Unavailable) => (directed /\ guard = "current")
StopFirst == result \in {"cancelled", "pendingReceipt", "wrongTeam", "wrongProject"} => phase = "stop"
NoStoredRecovery == ~(phase = "reuse")
NoTeamRetry == ~(phase = "verify" /\ result = "teamUnavailable")
NoProjectRetry == ~(phase = "verify" /\ result = "projectUnavailable")
NoRecoveredGrant == ~(phase = "save" /\ directed /\ grants = 1)
NoHeldGrant == ~(result = "pendingReceipt" /\ grants = 1)
=============================================================================
