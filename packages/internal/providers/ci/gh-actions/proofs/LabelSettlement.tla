-------------------------- MODULE LabelSettlement --------------------------
EXTENDS Naturals

VARIABLES phase, running, finished, due, locked, chargedTo, charges, expired, reserved
vars == <<phase, running, finished, due, locked, chargedTo, charges, expired, reserved>>
Init == /\ phase = "unseen" /\ running = FALSE /\ finished = FALSE
        /\ expired = FALSE /\ reserved = FALSE
        /\ due = FALSE /\ locked \in BOOLEAN /\ chargedTo = "none" /\ charges = 0

Pickup(start) ==
    /\ phase \in {"unseen", "queued"}
    /\ phase' = IF start THEN "running" ELSE "queued"
    /\ running' = start
    /\ UNCHANGED <<finished, due, locked, chargedTo, charges, expired, reserved>>

Complete(valid, offer) ==
    /\ phase # "settled"
    /\ (phase = "closed" => valid)
    /\ LET hasHold == (phase \in {"queued", "running"}) \/ reserved
           payer == IF hasHold /\ locked THEN "original" ELSE offer
           bill == valid /\ (payer = "original")
       IN /\ phase' = IF bill THEN "settled" ELSE "closed"
          /\ running' = FALSE
          /\ finished' = TRUE
          /\ due' = (due \/ valid)
          /\ reserved' = (hasHold /\ valid /\ ~bill /\ ~expired)
          /\ charges' = IF bill THEN charges + 1 ELSE charges
          /\ chargedTo' = IF bill THEN payer ELSE chargedTo
    /\ UNCHANGED <<locked, expired>>

Deliver == /\ ~finished
           /\ \E valid \in BOOLEAN, offer \in {"original", "replacement", "missing"} :
                  Complete(valid, offer)
Replay == /\ finished
          /\ \E valid \in BOOLEAN, offer \in {"original", "replacement", "missing"} :
                 Complete(valid, offer)
Expire == /\ finished /\ ~expired /\ expired' = TRUE /\ reserved' = FALSE
          /\ UNCHANGED <<phase, running, finished, due, locked, chargedTo, charges>>
Reconcile == due /\ Complete(TRUE, "original")
Next == (\E start \in BOOLEAN : Pickup(start)) \/ Deliver \/ Replay \/ Expire \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars /\ WF_vars(Deliver) /\ WF_vars(Expire) /\ WF_vars(Reconcile)

NoZombie == finished => (~running /\ phase \in {"closed", "settled"})
BoundedHold == reserved => (~expired /\ due /\ phase = "closed")
Unique == charges <= 1
Receipt == (phase = "settled") <=> (charges = 1)
OriginalPayer == charges = 1 => (due /\ chargedTo = "original")
Cleanup == <>[](finished /\ ~reserved)
Settlement == due ~> (phase = "settled")
============================================================================
