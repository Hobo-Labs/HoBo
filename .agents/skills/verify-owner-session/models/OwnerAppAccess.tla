--------------------------- MODULE OwnerAppAccess ---------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES retries, phase, reason, checks, active, app, repo, approved, hint, runners
vars == <<retries, phase, reason, checks, active, app, repo, approved, hint, runners>>
ScopeGaps == {"install", "authorize", "suspended"}
\* Both device endpoints normalize incorrect_client_credentials,
\* redirect_uri_mismatch, invalid_grant_type and unsupported_grant_type
\* to configuration. Incorrect device codes expire. Throttling and
\* transport errors are transient. SSO challenges require authorization.
Rechecks == ScopeGaps \cup {"transient"}
Failures == {"denied", "expired", "transient", "configuration"}
Reasons == {"missing", "rejected", "renewed", "disabled", "granted",
            "visible", "stored", "pending"} \cup Failures \cup ScopeGaps
Repairs == ScopeGaps \cup {"configuration", "identity", "unknown", "transient"}
LookupRepairs == {"lookupRetry", "identityRetry", "registration", "visibility", "homepage", "unknownLookup"}
Phases == {"discover", "request", "poll",
           "inspect", "review", "decide", "signed", "verify", "runners",
           "confirm", "write", "saved", "stopped"} \cup Repairs \cup LookupRepairs
Init == /\ reason \in {"missing", "stored"}
        /\ phase = IF reason = "stored" THEN "verify" ELSE "discover"
        /\ retries = 0
        /\ checks = 0 /\ active = TRUE /\ app = FALSE /\ repo = FALSE
        /\ approved = FALSE /\ runners = FALSE
        /\ hint \in (IF reason = "stored" THEN BOOLEAN ELSE {FALSE})
Discover ==
    /\ phase = "discover"
    /\ phase' \in ({"request"} \cup LookupRepairs)
    /\ hint' = (phase' = "request")
    /\ UNCHANGED <<reason, checks, active, app, repo, approved, runners>>
RetryLookup ==
    /\ phase \in LookupRepairs /\ phase' = "discover"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved, hint, runners>>
\* Authorization pending and slow_down are stuttering within the same grant.
\* Throttles consume the same grant and never reset the original deadline.
\* Expiry and exhausted retries exit via Device/expired or Device/transient.
Throttle ==
    /\ phase = "poll" /\ retries < 2
    /\ retries' = retries + 1
    /\ UNCHANGED <<phase, reason, checks, active, app, repo, approved, hint, runners>>
SameGrant == retries \in 0..2 /\ (retries > 0 => phase = "poll" /\ hint /\ ~approved)
NoSecondPollRetry == retries # 2
Device ==
    /\ phase \in {"request", "poll"}
    /\ reason' \in Failures \cup {"disabled"} \cup
          (IF phase = "request" THEN {"pending"} ELSE {"granted"})
    /\ phase' = IF reason' = "disabled" THEN "signed"
                ELSE IF reason' = "pending" THEN "poll"
                ELSE IF reason' = "granted" THEN "inspect" ELSE "decide"
    /\ UNCHANGED <<checks, active, app, repo, approved, hint, runners>>
Inspect ==
    /\ phase = "inspect"
    /\ checks' = checks + 1
    /\ reason' \in {"visible", "expired", "transient"} \cup ScopeGaps
    /\ phase' = IF reason' = "visible" THEN "signed"
                ELSE IF reason' \in Rechecks /\ checks' < Limit THEN "review"
                ELSE "decide"
    /\ UNCHANGED <<active, app, repo, approved, hint, runners>>
Recheck ==
    /\ phase = "review" /\ phase' = "inspect"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved, hint, runners>>
RequestAgain ==
    /\ phase = "decide" \/ (phase = "signed" /\ reason = "disabled")
    /\ hint' = (reason # "configuration")
    /\ phase' = IF hint' THEN "request" ELSE "discover"
    /\ reason' = "renewed" /\ checks' = 0
    /\ UNCHANGED <<active, app, repo, approved, runners>>
ChooseSigned ==
    /\ phase = "decide" /\ reason # "denied"
    /\ phase' = "signed"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved, hint, runners>>
SubmitKey ==
    /\ phase = "signed" /\ phase' = "verify"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved, hint, runners>>
RejectKey ==
    /\ phase = "verify"
    /\ phase' = IF reason = "stored" /\ ~hint THEN "discover"
                ELSE IF reason = "stored" THEN "request" ELSE "signed"
    /\ reason' = IF reason = "stored" THEN "rejected" ELSE reason
    /\ app' = FALSE /\ repo' = FALSE /\ runners' = FALSE
    /\ UNCHANGED <<checks, active, approved, hint>>
\* Signed checks are independent of the device grant. An outage is not
\* evidence that a key needs replacing. Recheck without renewing the grant.
Verify ==
    /\ phase = "verify"
    /\ app' \in BOOLEAN /\ repo' \in BOOLEAN
    /\ phase' \in (IF app' /\ repo' THEN
                       (IF runners THEN {"confirm"} ELSE {"confirm", "runners"})
                   ELSE Repairs)
    /\ UNCHANGED <<reason, checks, active, approved, hint, runners>>
RetryCheck ==
    /\ phase \in Repairs \cup {"runners"} /\ phase' = "verify"
    /\ runners' = (runners \/ phase = "runners")
    /\ app' = FALSE /\ repo' = FALSE
    /\ UNCHANGED <<reason, checks, active, approved, hint>>
EditKey ==
    /\ phase \in {"identity", "unknown"} /\ reason # "stored"
    /\ phase' = "signed" /\ runners' = FALSE /\ app' = FALSE /\ repo' = FALSE
    /\ UNCHANGED <<reason, checks, active, approved, hint>>
Approve ==
    /\ phase = "confirm" /\ approved' = TRUE /\ phase' = "write"
    /\ UNCHANGED <<reason, checks, active, app, repo, hint, runners>>
Save ==
    /\ phase = "write" /\ active /\ phase' = "saved"
    /\ UNCHANGED <<reason, checks, active, app, repo, approved, hint, runners>>
Stop ==
    /\ phase \notin {"saved", "stopped"} /\ active' = FALSE /\ phase' = "stopped"
    /\ UNCHANGED <<reason, checks, app, repo, approved, hint, runners>>
Wait == /\ phase \in {"saved", "stopped"} /\ UNCHANGED vars
Advance == Discover \/ RetryLookup \/ Device \/ Inspect \/ Recheck \/ RequestAgain
        \/ ChooseSigned \/ SubmitKey \/ RejectKey \/ Verify \/ RetryCheck \/ EditKey
        \/ Approve \/ Save \/ Stop \/ Wait
Next == Throttle \/ (Advance /\ retries' = 0)
Spec == Init /\ [][Next]_vars
UnverifiedDiscovery == phase \in LookupRepairs => ~hint /\ ~approved /\ ~app /\ ~repo
NoHomepageRepair == phase # "homepage"
NoVisibilityRepair == phase # "visibility"
NoRegistrationRepair == phase # "registration"
TypeOK == /\ phase \in Phases /\ reason \in Reasons /\ checks \in 0..Limit
          /\ active \in BOOLEAN /\ app \in BOOLEAN /\ repo \in BOOLEAN /\ approved \in BOOLEAN
          /\ hint \in BOOLEAN /\ runners \in BOOLEAN
ExplicitRetry == phase = "request" => reason \in {"missing", "rejected", "renewed"}
DisabledFallback == reason = "disabled" => phase \notin {"decide", "review", "inspect"}
DenialRespected == reason = "denied" => phase \in {"decide", "stopped"}
BoundedGrant == phase \in {"review", "inspect"} => checks < Limit
SignedAuthority == phase \in {"confirm", "write", "saved"} => app /\ repo
SaveConsent == phase \in {"write", "saved"} => approved
SessionFence == ~active => phase = "stopped"
KnownIdentity == phase \in {"request", "poll", "signed"} => hint
NoStaleConsent == phase \in {"request", "signed", "discover"} => ~runners /\ ~approved
RecheckReason == phase = "review" => reason \in Rechecks /\ checks > 0
NoTransientRetry == ~(phase = "review" /\ reason = "transient")
PendingGrant == phase = "poll" => reason = "pending" /\ checks = 0
NoRejectedRecovery == ~(reason = "rejected" /\ phase = "request")
NoDisabledSuccess == ~(reason = "disabled" /\ phase = "saved")
NoExplicitRetry == ~(reason = "renewed" /\ phase = "request")
NoLastSuccess == ~(reason = "visible" /\ checks = Limit /\ phase = "saved")
NoExhaustedFallback == ~(reason \in ScopeGaps /\ checks = Limit /\ phase = "saved")
NoExpiredFallback == ~(reason = "expired" /\ phase = "saved")
NoTransientFallback == ~(reason = "transient" /\ phase = "saved")
NoConfigurationFallback == ~(reason = "configuration" /\ phase = "saved")
NoRefreshedLookup == ~(reason = "renewed" /\ phase = "discover")
=============================================================================
