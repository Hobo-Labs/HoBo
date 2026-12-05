----------------------- MODULE CloudflareD1DocumentInit -----------------------
EXTENDS Naturals

VARIABLES pending, ready, applied, authority, response, phase, started, slot,
          expired, dispatchInTime, disclosureInTime, blocked
vars == <<pending, ready, applied, authority, response, phase, started, slot,
          expired, dispatchInTime, disclosureInTime, blocked>>

Init == /\ pending = FALSE /\ ready = FALSE /\ applied = FALSE
        /\ authority = TRUE /\ response = "none" /\ phase = "idle" /\ started = 0
        /\ slot = FALSE /\ expired = FALSE /\ dispatchInTime = FALSE
        /\ disclosureInTime = FALSE /\ blocked = FALSE

Reserve ==
  /\ phase = "idle" /\ ~slot
  /\ phase' = "authorizing" /\ slot' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, started,
                 expired, dispatchInTime, disclosureInTime, blocked>>

Dispatch ==
  /\ phase = "authorizing" /\ slot /\ authority /\ ~expired
  /\ phase' = "waiting" /\ pending' = TRUE /\ started' = started + 1
  /\ dispatchInTime' = ~expired
  /\ UNCHANGED <<ready, applied, authority, response, slot, expired, disclosureInTime, blocked>>

Deny ==
  /\ phase = "authorizing" /\ ~authority /\ ~expired
  /\ phase' = "done" /\ response' = "denied" /\ slot' = FALSE
  /\ UNCHANGED <<pending, ready, applied, authority, started, expired,
                 dispatchInTime, disclosureInTime, blocked>>

Unavailable ==
  /\ phase = "authorizing" /\ expired
  /\ phase' = "done" /\ response' = "unavailable" /\ slot' = FALSE
  /\ UNCHANGED <<pending, ready, applied, authority, started, expired,
                 dispatchInTime, disclosureInTime, blocked>>

Commit ==
  /\ pending /\ phase \in {"waiting", "timedout"}
  /\ pending' = FALSE /\ applied' = TRUE
  /\ phase' = IF phase = "waiting" THEN "disclose" ELSE "done"
  /\ slot' = IF phase = "waiting" THEN slot ELSE FALSE
  /\ UNCHANGED <<ready, authority, response, started, expired, dispatchInTime, disclosureInTime, blocked>>

Timeout ==
  /\ phase = "waiting" /\ pending /\ expired
  /\ phase' = "timedout" /\ response' = "unknown"
  /\ UNCHANGED <<pending, ready, applied, authority, started, slot, expired,
                 dispatchInTime, disclosureInTime, blocked>>

Disclose ==
  /\ phase = "disclose"
  /\ ready' = (authority /\ ~expired)
  /\ response' = IF authority /\ ~expired THEN "ready" ELSE "unknown"
  /\ disclosureInTime' = ~expired
  /\ phase' = "done" /\ slot' = FALSE
  /\ UNCHANGED <<pending, applied, authority, started, expired, dispatchInTime, blocked>>

Revoke ==
  /\ authority /\ authority' = FALSE
  /\ UNCHANGED <<pending, ready, applied, response, phase, started, slot,
                 expired, dispatchInTime, disclosureInTime, blocked>>

Expire ==
  /\ ~expired /\ expired' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, phase, started, slot,
                 dispatchInTime, disclosureInTime, blocked>>

Reenter ==
  /\ slot /\ ~blocked /\ blocked' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, phase, started, slot,
                 expired, dispatchInTime, disclosureInTime>>

Next == Reserve \/ Dispatch \/ Deny \/ Unavailable \/ Commit \/ Timeout \/ Disclose \/ Revoke \/ Expire \/ Reenter
Spec == Init /\ [][Next]_vars
TypeOK == /\ pending \in BOOLEAN /\ ready \in BOOLEAN /\ applied \in BOOLEAN
          /\ authority \in BOOLEAN /\ started \in 0..1 /\ slot \in BOOLEAN
          /\ expired \in BOOLEAN /\ dispatchInTime \in BOOLEAN /\ disclosureInTime \in BOOLEAN
          /\ blocked \in BOOLEAN
          /\ phase \in {"idle", "authorizing", "waiting", "timedout", "disclose", "done"}
          /\ response \in {"none", "denied", "unavailable", "unknown", "ready"}
ReadyAfterDisclosure == ready => applied /\ response = "ready"
DeniedHasNoEffect == response = "denied" => ~applied
UnavailableHasNoEffect == response = "unavailable" => ~applied
TimedOutStillPending == phase = "timedout" => pending
SlotWhileActive == phase \in {"authorizing", "waiting", "timedout", "disclose"} => slot
DispatchBeforeDeadline == started = 1 => dispatchInTime
DisclosureBeforeDeadline == response = "ready" => disclosureInTime
NoLateCommit == ~(response = "unknown" /\ applied)
NoBlockedReentry == ~blocked
NoPreDispatchExpiry == response # "unavailable"
=============================================================================
