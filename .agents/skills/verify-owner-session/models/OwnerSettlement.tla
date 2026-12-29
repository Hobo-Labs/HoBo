-------------------------- MODULE OwnerSettlement --------------------------
EXTENDS Naturals
VARIABLES phase, writer, outcome, committed, difference, marker, cleanup,
          held, sends, grants, read
vars == <<phase, writer, outcome, committed, difference, marker, cleanup,
          held, sends, grants, read>>
\* Begin inside one authorized operation with a durable write guard.
Init == /\ phase = "write" /\ writer \in {"prepared", "ordinary", "legacy"}
        /\ outcome = "none" /\ committed = FALSE /\ difference = "none"
        /\ marker = "none" /\ cleanup = "none"
        /\ held = TRUE /\ sends = 0 /\ grants = 0 /\ read = FALSE
Dispatch ==
    /\ phase = "write" /\ phase' = "return"
    /\ sends' = sends + 1
    /\ outcome' \in {"verified", "refused", "unknown"}
    /\ UNCHANGED <<writer, committed, difference, marker, cleanup, held, grants, read>>

\* A crash can lose the local proof even after a terminal provider reply.
Checkpoint ==
    /\ phase = "return" /\ phase' = "restart"
    /\ committed' \in BOOLEAN
    /\ committed' => (writer = "prepared" /\ outcome # "unknown")
    /\ UNCHANGED <<writer, outcome, difference, marker, cleanup, held, sends, grants, read>>

\* One mismatch represents a proof from a different operation or a damaged record.
Restart ==
    /\ phase = "restart" /\ phase' = "check"
    /\ difference' \in {"none", "scope", "generation", "choice", "settings", "operation", "nonce", "corrupt"}
    /\ marker' \in {"none", "uncertain", "cleanup"}
    /\ UNCHANGED <<writer, outcome, committed, cleanup, held, sends, grants, read>>

Eligible ==
    /\ committed
    /\ difference # "scope" /\ difference # "generation" /\ difference # "choice"
    /\ difference # "settings" /\ difference # "operation"
    /\ difference # "nonce" /\ difference # "corrupt"
    /\ marker # "uncertain" /\ marker # "cleanup"

\* Only finish local cleanup. No new store mutation or device approval.
Reconcile ==
    /\ phase = "check"
    /\ cleanup' \in {"refused", "failed", "durable"}
    /\ (cleanup' # "refused") = Eligible
    /\ held' = (cleanup' # "durable")
    /\ phase' = IF held' THEN "stopped" ELSE "probe"
    /\ sends' = sends /\ grants' = grants
    /\ UNCHANGED <<writer, outcome, committed, difference, marker, read>>

ReadSelection ==
    /\ phase = "probe" /\ phase' = "done" /\ read' = TRUE
    /\ UNCHANGED <<writer, outcome, committed, difference, marker, cleanup, held, sends, grants>>
Terminal == phase \in {"stopped", "done"}
Progress == Dispatch \/ Checkpoint \/ Restart \/ Reconcile \/ ReadSelection
Next == Progress \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

TerminalProof == committed => (writer = "prepared" /\ outcome \in {"verified", "refused"})
ExactOnly == cleanup \in {"failed","durable"} =>
            (committed /\ difference = "none" /\ marker = "none")
KeepGuard == ~held => cleanup = "durable"
ReadAfterCleanup == read => (~held /\ cleanup = "durable")
NoReplay == sends <= 1
NoNewGrant == grants = 0
Settles == <> Terminal

NoVerifiedRecovery == ~(phase = "done" /\ outcome = "verified")
NoRefusalRecovery == ~(phase = "done" /\ outcome = "refused")
NoMissingProof == ~(phase = "stopped" /\ writer = "prepared" /\ outcome = "verified"
                     /\ ~committed /\ marker = "none" /\ difference = "none")
NoLegacyHold == ~(phase = "stopped" /\ writer = "legacy" /\ outcome = "unknown")
NoCleanupFailure == ~(phase = "stopped" /\ cleanup = "failed")
=============================================================================
