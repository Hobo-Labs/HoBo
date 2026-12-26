---------------------------- MODULE RelayClaim ----------------------------
EXTENDS Naturals
VARIABLES phase, remaining, owner, completedBy, submissions, result, valid, ack
vars == <<phase, remaining, owner, completedBy, submissions, result, valid, ack>>
Workers == {1, 2}
Waiting == {"check", "report", "observe", "close", "delete"}
Init == /\ phase = "offered" /\ remaining = 0
        /\ owner = 0 /\ completedBy = 0 /\ submissions = 0
        /\ result = "none" /\ valid = FALSE /\ ack = FALSE
Take(w) == /\ phase = "offered" /\ owner = 0
           /\ owner' = w /\ phase' = "check" /\ remaining' = 2
           /\ UNCHANGED <<completedBy, submissions, result, valid, ack>>
Tick == /\ phase \in Waiting /\ remaining > 0
        /\ remaining' = remaining - 1
        /\ UNCHANGED <<phase, owner, completedBy, submissions, result, valid, ack>>
Submit(w, response) ==
    /\ phase = "check" /\ owner = w
    /\ (remaining = 0) = (response = "timeout")
    /\ valid' = (response = "valid")
    /\ result' = IF response = "valid" THEN "success" ELSE "failure"
    /\ completedBy' = w /\ submissions' = submissions + 1
    /\ phase' = "report" /\ remaining' = 2
    /\ UNCHANGED <<owner, ack>>
Report(accepted) ==
    /\ phase = "report" /\ (accepted => remaining > 0)
    /\ ack' = accepted /\ phase' = IF accepted THEN "observe" ELSE "close"
    /\ remaining' = 2
    /\ UNCHANGED <<owner, completedBy, submissions, result, valid>>
Cleanup == /\ phase \in {"observe", "close", "delete"}
           /\ phase' = CASE phase = "observe" -> "close"
                         [] phase = "close" -> "delete"
                         [] OTHER -> "released"
           /\ remaining' = IF phase = "delete" THEN 0 ELSE 2
           /\ UNCHANGED <<owner, completedBy, submissions, result, valid, ack>>
Next == \/ \E w \in Workers : Take(w)
        \/ Tick
        \/ \E w \in Workers, r \in {"valid", "invalid", "exception", "timeout"} : Submit(w, r)
        \/ \E a \in BOOLEAN : Report(a)
        \/ Cleanup
        \/ /\ phase = "released" /\ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
SingleOwner == submissions <= 1 /\ (submissions = 1 => completedBy = owner /\ owner \in Workers)
OnlyValidSuccess == result = "success" => valid
NoEarlyRelease == (phase = "released" \/ ack) => submissions = 1
EventuallyReleased == <>(phase = "released")
=============================================================================
