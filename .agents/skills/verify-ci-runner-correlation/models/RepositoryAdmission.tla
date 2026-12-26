------------------------ MODULE RepositoryAdmission ------------------------
EXTENDS Naturals
VARIABLES repo, source, auth, size, phase, probes, claims, fresh
vars == <<repo, source, auth, size, phase, probes, claims, fresh>>
Repos == {"A","B"}
Verdicts == {"yes","no","unknown"}
Eligible == repo = source /\ auth = "yes" /\ fresh
End == {"fallback","finished","uncertain"}
Init == /\ repo \in Repos /\ source \in Repos
        /\ auth \in Verdicts /\ size \in Verdicts /\ fresh \in BOOLEAN
        /\ phase = "choose" /\ probes = 0 /\ claims = 0
Choose == /\ phase = "choose"
          /\ phase' = IF ~Eligible \/ size = "no" THEN "fallback"
                       ELSE IF size = "yes" THEN "reserved" ELSE "probe"
          /\ UNCHANGED <<repo, source, auth, size, probes, claims, fresh>>
Measure == /\ phase = "probe"
           /\ probes' = probes + 1
           /\ size' \in Verdicts
           /\ fresh' \in BOOLEAN
           /\ phase' = IF size' = "yes" /\ fresh' THEN "reserved" ELSE "fallback"
           /\ UNCHANGED <<repo, source, auth, claims>>
Recheck == /\ phase \in {"reserved","sent"}
           /\ fresh' \in BOOLEAN
           /\ phase' = IF ~fresh' THEN "fallback"
                        ELSE IF phase = "reserved" THEN "sent" ELSE "running"
           /\ claims' = IF phase' = "running" THEN claims + 1 ELSE claims
           /\ UNCHANGED <<repo, source, auth, probes, size>>
Complete == /\ phase = "running" /\ phase' \in {"finished","uncertain"}
            /\ UNCHANGED <<repo,source,auth,size,probes,claims,fresh>>
Done == phase \in End /\ UNCHANGED vars
Next == Choose \/ Measure \/ Recheck \/ Complete \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
NoCrossRepo == (phase \in {"probe","reserved","sent"} \/ claims > 0) => repo = source /\ auth = "yes" /\ fresh
NoUnknownClaim == (claims > 0 \/ phase \in {"reserved","sent"}) => size = "yes"
Bounded == probes <= 1 /\ claims <= 1 /\ (phase = "probe" => claims = 0)
Decided == <>(phase \in End)
=============================================================================
