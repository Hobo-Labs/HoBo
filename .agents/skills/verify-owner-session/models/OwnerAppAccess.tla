--------------------------- MODULE OwnerAppAccess ---------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES phase, reason, checks, active, app, repo, approved
vars == <<phase, reason, checks, active, app, repo, approved>>
ScopeGaps == {"install", "authorize", "suspended"}
Failures == {"denied", "expired", "transient"}
Reasons == {"missing", "rejected", "renewed", "disabled", "granted",
            "visible", "stored"} \cup Failures \cup ScopeGaps
Phases == {"request", "inspect", "review", "decide", "signed", "verify",
           "correct", "confirm", "write", "saved", "stopped"}
Init == /\ reason \in {"missing", "stored"}
        /\ phase = IF reason = "stored" THEN "verify" ELSE "request"
        /\ checks = 0 /\ active = TRUE /\ app = FALSE /\ repo = FALSE /\ approved = FALSE
Device ==
    /\ phase = "request"
    /\ reason' \in {"disabled", "granted"} \cup Failures
    /\ phase' = IF reason' = "disabled" THEN "signed"
                ELSE IF reason' = "granted" THEN "inspect" ELSE "decide"
    /\ UNCHANGED <<checks, active, app, repo, approved>>
Inspect ==
    /\ phase = "inspect"
    /\ checks' = checks + 1
    /\ reason' \in {"visible", "expired", "transient"} \cup ScopeGaps
    /\ phase' = IF reason' = "visible" THEN "signed"
                ELSE IF reason' \in ScopeGaps /\ checks' < Limit THEN "review"
                ELSE "decide"
    /\ UNCHANGED <<active, app, repo, approved>>
Recheck ==
    /\ phase = "review" /\ phase' = "inspect"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved>>
RequestAgain ==
    /\ phase = "decide" \/ (phase = "signed" /\ reason = "disabled")
    /\ phase' = "request" /\ reason' = "renewed" /\ checks' = 0
    /\ UNCHANGED <<active, app, repo, approved>>
ChooseSigned ==
    /\ phase = "decide" /\ reason # "denied"
    /\ phase' = "signed"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved>>
SubmitKey ==
    /\ phase \in {"signed", "correct"} /\ phase' = "verify"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved>>
RejectKey ==
    /\ phase = "verify"
    /\ phase' = IF reason = "stored" THEN "request" ELSE "signed"
    /\ reason' = IF reason = "stored" THEN "rejected" ELSE reason
    /\ app' = FALSE /\ repo' = FALSE
    /\ UNCHANGED <<checks, active, approved>>
Verify ==
    /\ phase = "verify"
    /\ app' \in BOOLEAN /\ repo' \in BOOLEAN
    /\ phase' = IF app' /\ repo' THEN "confirm" ELSE "correct"
    /\ UNCHANGED <<reason, checks, active, approved>>
Approve ==
    /\ phase = "confirm" /\ approved' = TRUE /\ phase' = "write"
    /\ UNCHANGED <<reason, checks, active, app, repo>>
Save ==
    /\ phase = "write" /\ active /\ phase' = "saved"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved>>
Stop ==
    /\ phase \notin {"saved", "stopped"} /\ active' = FALSE /\ phase' = "stopped"
    /\ UNCHANGED <<reason, checks, app, repo, approved>>
Wait == /\ phase \in {"saved", "stopped"} /\ UNCHANGED vars
Next == Device \/ Inspect \/ Recheck \/ RequestAgain \/ ChooseSigned \/ SubmitKey
        \/ RejectKey \/ Verify \/ Approve \/ Save \/ Stop \/ Wait
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in Phases /\ reason \in Reasons /\ checks \in 0..Limit
          /\ active \in BOOLEAN /\ app \in BOOLEAN /\ repo \in BOOLEAN /\ approved \in BOOLEAN
ExplicitRetry == phase = "request" => reason \in {"missing", "rejected", "renewed"}
DisabledFallback == reason = "disabled" => phase \notin {"decide", "review", "inspect"}
DenialRespected == reason = "denied" => phase \in {"decide", "stopped"}
BoundedGrant == phase \in {"review", "inspect"} => checks < Limit
SignedAuthority == phase \in {"confirm", "write", "saved"} => app /\ repo
SaveConsent == phase \in {"write", "saved"} => approved
SessionFence == ~active => phase = "stopped"
NoRejectedRecovery == ~(reason = "rejected" /\ phase = "request")
NoDisabledSuccess == ~(reason = "disabled" /\ phase = "saved")
NoExplicitRetry == ~(reason = "renewed" /\ phase = "request")
NoLastSuccess == ~(reason = "visible" /\ checks = Limit /\ phase = "saved")
NoExhaustedFallback == ~(reason \in ScopeGaps /\ checks = Limit /\ phase = "saved")
NoExpiredFallback == ~(reason = "expired" /\ phase = "saved")
NoTransientFallback == ~(reason = "transient" /\ phase = "saved")
=============================================================================
