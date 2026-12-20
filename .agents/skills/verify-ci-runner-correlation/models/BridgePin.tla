---------------------------- MODULE BridgePin ----------------------------
EXTENDS Naturals
VARIABLES pin, host, phase, claims, owner, registered, stopped, cleaned
vars == <<pin, host, phase, claims, owner, registered, stopped, cleaned>>
Providers == {"jog", "blacksmith", "custom"}
Candidates == Providers \cup {"none"}
Finished == {"denied", "uncertain", "settled"}
Init == /\ pin \in Providers /\ host \in Candidates /\ phase = "queued"
        /\ claims = 0 /\ owner = 0
        /\ registered = FALSE /\ stopped = FALSE /\ cleaned = FALSE
Route == /\ phase = "queued"
         /\ phase' = IF host = pin THEN "dispatched" ELSE "denied"
         /\ UNCHANGED <<pin, host, claims, owner, registered, stopped, cleaned>>
Claim(w) == /\ phase = "dispatched" /\ owner = 0
            /\ phase' = "claiming" /\ owner' = w /\ claims' = claims + 1
            /\ UNCHANGED <<pin, host, registered, stopped, cleaned>>
Register == /\ phase = "claiming" /\ registered' \in BOOLEAN
            /\ phase' = IF registered' THEN "running" ELSE "uncertain"
            /\ UNCHANGED <<pin, host, claims, owner, stopped, cleaned>>
ObserveHost == /\ phase = "running" /\ stopped' \in BOOLEAN
               /\ phase' = IF stopped' THEN "cleanup" ELSE "uncertain"
               /\ UNCHANGED <<pin, host, claims, owner, registered, cleaned>>
Remove == /\ phase = "cleanup" /\ cleaned' \in BOOLEAN
          /\ phase' = IF cleaned' THEN "settled" ELSE "uncertain"
          /\ UNCHANGED <<pin, host, claims, owner, registered, stopped>>
Replay == /\ phase \in Finished /\ UNCHANGED vars
Next == Route \/ (\E w \in {1,2}: Claim(w)) \/ Register \/ ObserveHost \/ Remove \/ Replay
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Pinned == phase \notin {"queued", "denied"} => pin = host
SingleClaim == claims <= 1 /\ (registered => claims = 1 /\ owner \in {1,2})
NoEarlySettlement == phase = "settled" => registered /\ stopped /\ cleaned
Decision == <>(phase \in Finished)
=============================================================================
