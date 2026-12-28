--------------------------- MODULE VercelSave ---------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES phase, writable, approved, sends, held, attempts, matched
vars == <<phase, writable, approved, sends, held, attempts, matched>>
Init == /\ phase = "check"
        /\ writable = FALSE /\ approved = FALSE /\ sends = 0 /\ held = FALSE /\ attempts = 0 /\ matched = FALSE
Check ==
    /\ phase = "check"
    /\ writable' \in BOOLEAN
    /\ phase' = IF writable' THEN "device" ELSE "repair"
    /\ UNCHANGED <<approved, sends, held, attempts, matched>>
Repair ==
    /\ phase = "repair"
    /\ phase' = "check"
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched>>
Authorize ==
    /\ phase = "device"
    /\ approved' \in BOOLEAN
    /\ phase' = IF approved' THEN "compare" ELSE "stop"
    /\ UNCHANGED <<writable, sends, held, attempts, matched>>
Compare ==
    /\ phase = "compare"
    /\ phase' \in {"refused", "save"}
    /\ held' = held
    /\ UNCHANGED <<writable, approved, sends, attempts, matched>>
Dispatch ==
    /\ phase = "save"
    /\ sends' = sends + 1
    /\ held' = TRUE
    /\ phase' \in {"readback", "unknown"}
    /\ UNCHANGED <<writable, approved, attempts, matched>>
Existing ==
    /\ phase = "readback" /\ attempts = 0
    /\ phase' = "existing"
    /\ held' = FALSE
    /\ UNCHANGED <<writable, approved, sends, attempts, matched>>
CheckExisting ==
    /\ phase = "existing"
    /\ matched' \in BOOLEAN
    /\ phase' = IF matched' THEN "final" ELSE "verify"
    /\ UNCHANGED <<writable, approved, sends, attempts, held>>
Invisible ==
    /\ phase = "readback"
    /\ attempts' = attempts + 1
    /\ phase' = IF attempts' = Limit THEN "unknown" ELSE "readback"
    /\ UNCHANGED <<writable, approved, sends, held, matched>>
Readback ==
    /\ phase = "readback"
    /\ attempts' = attempts + 1
    /\ matched' \in BOOLEAN
    /\ held' = ~matched'
    /\ phase' = IF matched' THEN "final" ELSE "unknown"
    /\ UNCHANGED <<writable, approved, sends>>
FinalCheck ==
    /\ phase = "final"
    /\ phase' \in {"done","verify"}
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched>>
Verify ==
    /\ phase = "verify"
    /\ matched' \in BOOLEAN
    /\ phase' = IF matched' /\ ~held THEN "verified" ELSE "review"
    /\ UNCHANGED <<writable, approved, sends, attempts, held>>
Review ==
    /\ phase = "review"
    /\ phase' \in {"verify","abandon"}
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched>>
Cancel ==
    /\ phase \in {"check","repair","device","compare","save"}
    /\ phase' = "stop"
    /\ UNCHANGED <<writable, approved, sends, held, attempts, matched>>
Terminal == phase \in {"stop","refused","unknown","done","verified","abandon"}
Next == Check \/ Repair \/ Authorize \/ Compare \/ Dispatch \/ Readback \/ Existing \/ CheckExisting \/ Invisible \/ FinalCheck \/ Verify \/ Review \/ Cancel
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
ReadOnlyRecovery == sends > 0 => phase \in {"readback","existing","final","unknown","done","verify","review","verified","abandon"}
NoDelayedRead == ~(phase = "done" /\ attempts = Limit)
NoConcurrentCreate == ~(phase = "done" /\ attempts = 0)
NoFailedFinalCheck == ~(phase = "verify" /\ attempts > 0)
NoLateReceipt == ~(phase = "verified" /\ sends = 1)
NoAbandonedSave == ~(phase = "abandon")

NoApprovedRefusal == ~(phase = "refused" /\ approved /\ sends = 0)
NoUnknownSave == ~(phase = "unknown" /\ sends = 1)
NoVerifiedSave == ~(phase = "done" /\ ~held)
=============================================================================
