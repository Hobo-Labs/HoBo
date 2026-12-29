--------------------------- MODULE VercelSave ---------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES phase, writable, approved, sends, held, attempts, matched, method, result
VARIABLES retry, directed, recheck
saveVars == <<phase, writable, approved, sends, held, attempts, matched, method, result>>
retryVars == <<retry, directed, recheck>>
vars == <<saveVars, retryVars>>
Init == /\ phase = "check"
        /\ retry = "idle" /\ directed = FALSE /\ recheck = "none"
        /\ method = "none" /\ result = "none"
        /\ writable = FALSE /\ approved = FALSE /\ sends = 0 /\ held = FALSE /\ attempts = 0 /\ matched = FALSE
Check ==
    /\ phase = "check"
    /\ writable' \in BOOLEAN
    /\ phase' = IF writable' THEN "device" ELSE "repair"
    /\ UNCHANGED <<approved, sends, held, attempts, matched, method, result>>
Repair ==
    /\ phase = "repair"
    /\ phase' = "check"
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched, method, result>>
Authorize ==
    /\ phase = "device"
    /\ approved' \in BOOLEAN
    /\ phase' = IF approved' THEN "compare" ELSE "stop"
    /\ UNCHANGED <<writable, sends, held, attempts, matched, method, result>>
Compare ==
    /\ phase = "compare"
    /\ phase' \in {"refused", "save"}
    /\ held' = held
    /\ UNCHANGED <<writable, approved, sends, attempts, matched, method, result>>
ConfirmedRefusal(reply) == reply = "rejected"
Dispatch ==
    /\ phase = "save"
    /\ method' \in {"create","rotate"}
    /\ sends' = sends + 1
    /\ result' \in {"accepted","rejected","disconnected","cancelled","superseded"}
    /\ held' = ~ConfirmedRefusal(result')
    /\ phase' = IF ConfirmedRefusal(result') THEN "rejected"
                ELSE IF result' = "accepted" THEN "readback" ELSE "unknown"
    /\ UNCHANGED <<writable, approved, attempts, matched>>
ReadRefusal ==
    /\ phase = "readback"
    /\ attempts' = attempts + 1
    /\ result' = "readRefused"
    /\ phase' = "unknown"
    /\ UNCHANGED <<writable, approved, sends, held, matched, method>>
Existing ==
    /\ method = "create"
    /\ phase = "readback" /\ attempts = 0
    /\ phase' = "existing"
    /\ held' = FALSE
    /\ UNCHANGED <<writable, approved, sends, attempts, matched, method, result>>
CheckExisting ==
    /\ phase = "existing"
    /\ matched' \in BOOLEAN
    /\ phase' = IF matched' THEN "final" ELSE "verify"
    /\ UNCHANGED <<writable, approved, sends, attempts, held, method, result>>
Invisible ==
    /\ phase = "readback"
    /\ attempts' = attempts + 1
    /\ phase' = IF attempts' = Limit THEN "unknown" ELSE "readback"
    /\ UNCHANGED <<writable, approved, sends, held, matched, method, result>>
Readback ==
    /\ phase = "readback"
    /\ attempts' = attempts + 1
    /\ matched' \in BOOLEAN
    /\ held' = ~matched'
    /\ phase' = IF matched' THEN "final" ELSE "unknown"
    /\ UNCHANGED <<writable, approved, sends, method, result>>
FinalCheck ==
    /\ phase = "final"
    /\ phase' \in {"done","verify"}
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched, method, result>>
Verify ==
    /\ phase = "verify"
    /\ matched' \in BOOLEAN
    /\ phase' = IF matched' /\ ~held THEN "verified" ELSE "review"
    /\ UNCHANGED <<writable, approved, sends, attempts, held, method, result>>
Review ==
    /\ phase = "review"
    /\ phase' \in {"verify","abandon"}
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched, method, result>>
Cancel ==
    /\ phase \in {"check","repair","device","compare","save"}
    /\ phase' = "stop"
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched, method, result>>
RetryDecision ==
    /\ phase = "rejected" /\ retry = "idle"
    /\ directed' \in BOOLEAN
    /\ retry' = IF directed' THEN "checking" ELSE "dismissed"
    /\ UNCHANGED <<saveVars, recheck>>
Recheck ==
    /\ retry = "checking"
    /\ recheck' \in {"verified","expiredGrant","changedTarget","changedEntry","changedProject","lostAuthority","unavailable"}
    /\ retry' = IF recheck' = "verified" THEN "eligible" ELSE "denied"
    /\ UNCHANGED <<saveVars, directed>>
Terminal == \/ phase \in {"stop","refused","unknown","done","verified","abandon"}
            \/ (phase = "rejected" /\ retry \in {"dismissed","eligible","denied"})
Save == Check \/ Repair \/ Authorize \/ Compare \/ Dispatch \/ ReadRefusal \/ Readback \/ Existing \/ CheckExisting \/ Invisible \/ FinalCheck \/ Verify \/ Review \/ Cancel
Next == \/ (Save /\ UNCHANGED retryVars)
        \/ RetryDecision \/ Recheck
        \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
OwnershipFirst == phase = "device" => writable
VerifiedProject == sends > 0 => (approved /\ writable)
NoPhantomWrite == phase \in {"refused","repair","stop"} => (~held /\ sends = 0)
KeepUncertain == phase = "unknown" => held
BoundedReads == attempts <= Limit
ConfirmedOnly == phase = "final" => (matched /\ ~held)
NoPhantomHold == phase \in {"existing","verify","review","abandon"} => ~held
OneDispatch == sends <= 1
ReadBeforeSuccess == phase \in {"done","verified"} => (matched /\ ~held)
AwaitReceipt == phase = "readback" => (result = "accepted" /\ held)
RejectedWrite == /\ phase = "rejected" /\ method \in {"create","rotate"}
                 /\ ~held /\ sends = 1 /\ attempts = 0 /\ ~matched
RejectionSettled == result = "rejected" => RejectedWrite
UnresolvedDispatch == result \in {"disconnected","cancelled","superseded","readRefused"} => (phase = "unknown" /\ held)
ReadOnlyRecovery == sends > 0 =>
                    IF result = "rejected" THEN RejectedWrite
                    ELSE phase \in {"readback","existing","final","unknown","done","verify","review","verified","abandon"}
RejectionOnly == retry # "idle" => (RejectedWrite /\ result = "rejected")
OwnerDirected == retry \in {"checking","eligible","denied"} => directed
Revalidated == retry = "eligible" => recheck = "verified"
NoEligibleRetry == ~(retry = "eligible" /\ directed /\ sends = 1)
NoDismissedRetry == ~(retry = "dismissed" /\ ~directed /\ recheck = "none")
NoDeniedRetry == ~(retry = "denied" /\ directed /\ sends = 1)
NoDelayedRead == ~(phase = "done" /\ attempts = Limit)
NoConcurrentCreate == ~(phase = "done" /\ attempts = 0)
NoFailedFinalCheck == ~(phase = "verify" /\ attempts > 0)
NoLateReceipt == ~(phase = "verified" /\ sends = 1)
NoAbandonedSave == ~(phase = "abandon")

NoRejectedCreate == ~(RejectedWrite /\ method = "create")
NoRejectedRotation == ~(RejectedWrite /\ method = "rotate")
NoDisconnect == ~(result = "disconnected" /\ held)
NoCancelledRefusal == ~(result = "cancelled" /\ held)
NoSupersededRefusal == ~(result = "superseded" /\ held)
NoReadRefusal == ~(result = "readRefused" /\ held /\ attempts = Limit)
NoApprovedRefusal == ~(phase = "refused" /\ approved /\ sends = 0)
NoUnknownSave == ~(phase = "unknown" /\ sends = 1)
NoVerifiedSave == ~(phase = "done" /\ ~held)
=============================================================================
