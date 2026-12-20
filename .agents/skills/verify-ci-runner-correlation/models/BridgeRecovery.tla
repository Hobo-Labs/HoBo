------------------------- MODULE BridgeRecovery -------------------------
EXTENDS Naturals
VARIABLES phase, host, runner, requests, created, stopped, removed, observable
vars == <<phase, host, runner, requests, created, stopped, removed, observable>>
Done == {"expired", "settled", "held"}
Init == /\ phase = "intent" /\ host = 0 /\ runner = "none" /\ requests = 0
        /\ created = FALSE /\ stopped = FALSE /\ removed = FALSE /\ observable = TRUE
Dispatch == /\ phase = "intent" /\ phase' \in {"expired","dispatched"}
            /\ UNCHANGED <<host,runner,requests,created,stopped,removed,observable>>
Claim(h) == /\ phase = "dispatched" /\ host = 0
            /\ phase' = "claiming" /\ host' = h
            /\ UNCHANGED <<runner,requests,created,stopped,removed,observable>>
Expired == /\ phase = "claiming" /\ phase' = "dispatched"
           /\ UNCHANGED <<host,runner,requests,created,stopped,removed,observable>>
Send == /\ phase = "claiming" /\ requests' = requests + 1
        /\ phase' = "request"
        /\ UNCHANGED <<host,runner,created,stopped,removed,observable>>
Stale == /\ phase = "request" /\ phase' = "recovering"
         /\ UNCHANGED <<host,runner,requests,created,stopped,removed,observable>>
Reply(r) == /\ phase \in {"request","recovering"}
            /\ created' = (r \in {"registered","late","lost-created"})
            /\ observable' = (r \notin {"lost-created","lost-absent"})
            /\ runner' = IF ~observable' THEN "unknown" ELSE IF created' THEN "known" ELSE "none"
            /\ phase' = CASE ~observable' -> "held"
                          [] r = "denied" -> "dispatched"
                          [] r = "registered" /\ phase = "request" -> "running"
                          [] OTHER -> "reconcile"
            /\ UNCHANGED <<host,requests,stopped,removed>>
Observe(ok) == /\ phase \in {"dispatched","running","reconcile"} /\ host # 0
               /\ stopped' = ok /\ observable' = ok
               /\ phase' = IF ~ok THEN "held" ELSE IF runner = "known" THEN "cleanup" ELSE "settled"
               /\ UNCHANGED <<host,runner,requests,created,removed>>
Delete(ok) == /\ phase = "cleanup" /\ stopped
              /\ removed' = ok /\ observable' = ok
              /\ phase' = IF ok THEN "settled" ELSE "held"
              /\ UNCHANGED <<host,runner,requests,created,stopped>>
Next == Dispatch \/ (\E h \in {1,2}: Claim(h)) \/ Expired \/ Send \/ Stale
        \/ (\E r \in {"registered","late","lost-created","lost-absent","denied"}: Reply(r))
        \/ (\E ok \in BOOLEAN: Observe(ok) \/ Delete(ok))
        \/ (phase \in Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
AtMostOnce == requests <= 1
NoOrphan == (phase = "settled" => stopped /\ (created => removed)) /\ (removed => created /\ stopped /\ runner = "known")
NoPhantomHost == phase = "expired" => host = 0 /\ requests = 0
NoFalseRelease == ~observable => phase = "held"
Recoverable == <>(phase = "expired" \/ phase = "settled" \/ (phase = "held" /\ ~observable))
=========================================================================
