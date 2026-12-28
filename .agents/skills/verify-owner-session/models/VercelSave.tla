--------------------------- MODULE VercelSave ---------------------------
EXTENDS Naturals
VARIABLES phase, writable, approved, sends, held, matched
vars == <<phase, writable, approved, sends, held, matched>>
Init == /\ phase = "check"
        /\ writable = FALSE /\ approved = FALSE /\ sends = 0 /\ held = FALSE /\ matched = FALSE
Check ==
    /\ phase = "check"
    /\ writable' \in BOOLEAN
    /\ phase' = IF writable' THEN "device" ELSE "repair"
    /\ UNCHANGED <<approved, sends, held, matched>>
Repair ==
    /\ phase = "repair"
    /\ phase' = "check"
    /\ UNCHANGED <<writable, approved, sends, held, matched>>
Authorize ==
    /\ phase = "device"
    /\ approved' \in BOOLEAN
    /\ phase' = IF approved' THEN "compare" ELSE "stop"
    /\ UNCHANGED <<writable, sends, held, matched>>
Compare ==
    /\ phase = "compare"
    /\ phase' \in {"refused", "save"}
    /\ held' = held
    /\ UNCHANGED <<writable, approved, sends, matched>>
Dispatch ==
    /\ phase = "save"
    /\ sends' = sends + 1
    /\ held' = TRUE
    /\ phase' \in {"readback", "unknown"}
    /\ UNCHANGED <<writable, approved, matched>>
Readback ==
    /\ phase = "readback"
    /\ matched' \in BOOLEAN
    /\ held' = ~matched'
    /\ phase' = IF matched' THEN "done" ELSE "unknown"
    /\ UNCHANGED <<writable, approved, sends>>
LostAcknowledgement ==
    /\ phase = "readback"
    /\ held' = FALSE
    /\ phase' = "verify"
    /\ UNCHANGED <<writable, approved, sends, matched>>
Verify ==
    /\ phase = "verify"
    /\ matched' \in BOOLEAN
    /\ phase' = IF matched' /\ ~held THEN "verified" ELSE "review"
    /\ UNCHANGED <<writable, approved, sends, held>>
Review ==
    /\ phase = "review"
    /\ phase' \in {"verify","abandon"}
    /\ UNCHANGED <<writable, approved, sends, held, matched>>
Cancel ==
    /\ phase \in {"check","repair","device","compare","save"}
    /\ phase' = "stop"
    /\ UNCHANGED <<writable, approved, sends, held, matched>>
Terminal == phase \in {"stop","refused","unknown","done","verified","abandon"}
Next == Check \/ Repair \/ Authorize \/ Compare \/ Dispatch \/ Readback \/ LostAcknowledgement \/ Verify \/ Review \/ Cancel
        \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
OwnershipFirst == phase = "device" => writable
VerifiedProject == sends > 0 => (approved /\ writable)
NoPhantomWrite == phase \in {"refused","repair","stop"} => (~held /\ sends = 0)
KeepUncertain == phase = "unknown" => held
OneDispatch == sends <= 1
ReadBeforeSuccess == phase \in {"done","verified"} => (matched /\ ~held)
ReadOnlyRecovery == sends > 0 => phase \in {"readback","unknown","done","verify","review","verified","abandon"}
NoLateReceipt == ~(phase = "verified" /\ sends = 1)
NoAbandonedSave == ~(phase = "abandon")

NoApprovedRefusal == ~(phase = "refused" /\ approved /\ sends = 0)
NoUnknownSave == ~(phase = "unknown" /\ sends = 1)
NoVerifiedSave == ~(phase = "done" /\ ~held)
=============================================================================
