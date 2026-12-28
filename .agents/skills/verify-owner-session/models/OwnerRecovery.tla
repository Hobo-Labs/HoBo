------------------------------ MODULE OwnerRecovery ------------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES phase, host, approved, attempts, result, written
vars == <<phase, host, approved, attempts, result, written>>
Outcomes == {"ready", "busy", "pendingReceipt", "absent", "wrongScope", "rotated", "corrupt",
             "deleted", "expired", "revoked", "denied", "cancelled"}
Phases == {"probe", "review", "restore", "connected", "readback", "stopped", "prompt", "done"}
Init == /\ written = FALSE
        /\ phase = "probe" /\ host = 1 /\ approved = 0
        /\ attempts = 0 /\ result = "absent"
Read ==
    /\ phase \in {"probe", "restore", "readback"}
    /\ result' \in Outcomes
    /\ attempts' = attempts + 1
    /\ phase' = IF result' = "ready"
                THEN IF phase = "probe" THEN "review" ELSE IF phase = "restore" THEN "connected" ELSE "done"
                ELSE IF result' \in {"busy","pendingReceipt"} /\ attempts < Limit - 1
                     THEN phase ELSE "stopped"
    /\ UNCHANGED <<host, approved, written>>
Review == /\ phase = "review"
          /\ phase' \in {"restore", "stopped"}
          /\ approved' = IF phase' = "restore" THEN host ELSE 0
          /\ attempts' = 0
          /\ UNCHANGED <<host, result, written>>
Restart == /\ phase = "connected" /\ host = 1
           /\ host' = host + 1 /\ phase' = "probe" /\ approved' = 0
           /\ attempts' = 0 /\ result' = "absent"
           /\ UNCHANGED written
\* One explicitly approved mutation, followed by read-only verification.
ApprovedWrite == /\ phase = "connected" /\ phase' = "readback"
                 /\ written' = TRUE /\ attempts' = 0
                 /\ UNCHANGED <<host, approved, result>>
Finish == /\ phase = "connected" /\ phase' = "done"
          /\ UNCHANGED <<host, approved, attempts, result, written>>
Terminal == phase \in {"stopped", "done", "prompt"}
Progress == Read \/ Review \/ Restart \/ ApprovedWrite \/ Finish
Next == Progress \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)
TypeOK == /\ phase \in Phases /\ host \in 1..2 /\ approved \in 0..2
          /\ attempts \in 0..Limit /\ result \in Outcomes
ReuseOnly == phase # "prompt"
FreshConsent == /\ (phase \in {"probe", "review"} => approved = 0)
                /\ (phase \in {"restore", "connected", "readback", "done"} => approved = host)
OnlyVerified == phase \in {"review", "connected", "done"} => result = "ready"
OnlyTransient == phase \in {"probe", "restore", "readback"} /\ attempts > 0 => result \in {"busy","pendingReceipt"}
BoundedReads == phase \in {"probe", "restore", "readback"} => attempts < Limit
NoReplay == written => phase \in {"readback", "stopped", "done"}
NoRecoveredWrite == ~(written /\ phase = "done" /\ attempts = Limit)
Settles == <> Terminal
NoRestartSuccess == ~(~written /\ host = 2 /\ phase = "done" /\ attempts = Limit)
NoExhaustion == ~(phase = "stopped" /\ result = "busy" /\ attempts = Limit)
NoPendingRestart == ~(phase = "stopped" /\ host = 2 /\ result = "pendingReceipt" /\ attempts = Limit)
NoLateRevocation == ~(phase = "stopped" /\ approved = host /\ result = "revoked")
=============================================================================
