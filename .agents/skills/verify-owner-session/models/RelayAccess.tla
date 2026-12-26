---------------------------- MODULE RelayAccess ----------------------------
VARIABLES phase, snapshot, pending, approved
vars == <<phase, snapshot, pending, approved>>
Init == /\ phase = "repair" /\ snapshot = "mismatch"
        /\ pending \in BOOLEAN /\ approved = FALSE
Recheck ==
    /\ phase \in {"repair", "retryRead"}
    /\ snapshot' \in {"busy", "mismatch", "changedScope", "removed", "valid"}
    /\ phase' = CASE snapshot' = "busy" -> "retryRead"
                   [] snapshot' = "mismatch" -> "repair"
                   [] snapshot' = "valid" -> IF pending THEN "review" ELSE "done"
                   [] OTHER -> "stopped"
    /\ UNCHANGED <<pending, approved>>
Approve ==
    /\ phase = "review" /\ phase' = "write" /\ approved' = TRUE
    /\ UNCHANGED <<snapshot, pending>>
Save ==
    /\ phase = "write" /\ phase' = "done"
    /\ UNCHANGED <<snapshot, pending, approved>>
Cancel ==
    /\ phase \in {"repair", "retryRead", "review", "write"}
    /\ phase' = "stopped" /\ UNCHANGED <<snapshot, pending, approved>>
Terminal == phase \in {"done", "stopped"}
Next == Recheck \/ Approve \/ Save \/ Cancel \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
VerifiedAccess == phase \in {"review", "write", "done"} => snapshot = "valid"
ExplicitConsent == phase = "write" \/ (phase = "done" /\ pending) => approved
NoUnnecessaryWrite == approved => pending
NoRecovery == ~(phase = "done" /\ pending)
NoPromptFreeRecovery == ~(phase = "done" /\ ~pending)
=============================================================================
