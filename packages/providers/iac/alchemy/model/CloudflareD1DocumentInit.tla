----------------------- MODULE CloudflareD1DocumentInit -----------------------
EXTENDS Naturals

VARIABLES pending, ready, applied, authority, response, phase, started, slot,
          expired, dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall
vars == <<pending, ready, applied, authority, response, phase, started, slot,
          expired, dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Init == /\ pending = FALSE /\ ready = FALSE /\ applied = FALSE
        /\ authority = TRUE /\ response = "none" /\ phase = "idle" /\ started = 0
        /\ slot = FALSE /\ expired = FALSE /\ dispatchInTime = FALSE
        /\ disclosureInTime = FALSE /\ blocked = FALSE
        /\ wallExpired = FALSE /\ clockReliable \in BOOLEAN /\ dispatchBeforeWall = FALSE

Reserve ==
  /\ phase = "idle" /\ ~slot
  /\ phase' = "authorizing" /\ slot' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, started,
                 expired, dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Dispatch ==
  /\ phase = "authorizing" /\ slot /\ authority /\ ~expired
  /\ phase' = "waiting" /\ pending' = TRUE /\ started' = started + 1
  /\ dispatchInTime' = ~expired /\ dispatchBeforeWall' = ~wallExpired
  /\ UNCHANGED <<ready, applied, authority, response, slot, expired, disclosureInTime, blocked, wallExpired, clockReliable>>

Deny ==
  /\ phase = "authorizing" /\ ~authority /\ ~expired
  /\ phase' = "done" /\ response' = "denied" /\ slot' = FALSE
  /\ UNCHANGED <<pending, ready, applied, authority, started, expired,
                 dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Unavailable ==
  /\ phase = "authorizing" /\ expired
  /\ phase' = "done" /\ response' = "unavailable" /\ slot' = FALSE
  /\ UNCHANGED <<pending, ready, applied, authority, started, expired,
                 dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Commit ==
  /\ pending /\ phase \in {"waiting", "timedout"}
  /\ pending' = FALSE /\ applied' = TRUE
  /\ phase' = IF phase = "waiting" THEN "disclose" ELSE "done"
  /\ slot' = IF phase = "waiting" THEN slot ELSE FALSE
  /\ UNCHANGED <<ready, authority, response, started, expired, dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Timeout ==
  /\ phase = "waiting" /\ pending /\ expired
  /\ phase' = "timedout" /\ response' = "unknown"
  /\ UNCHANGED <<pending, ready, applied, authority, started, slot, expired,
                 dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Disclose ==
  /\ phase = "disclose"
  /\ ready' = (authority /\ ~expired)
  /\ response' = IF authority /\ ~expired THEN "ready" ELSE "unknown"
  /\ disclosureInTime' = ~expired
  /\ phase' = "done" /\ slot' = FALSE
  /\ UNCHANGED <<pending, applied, authority, started, expired, dispatchInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Revoke ==
  /\ authority /\ authority' = FALSE
  /\ UNCHANGED <<pending, ready, applied, response, phase, started, slot,
                 expired, dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Expire ==
  /\ ~expired /\ expired' = TRUE /\ wallExpired' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, phase, started, slot,
                 dispatchInTime, disclosureInTime, blocked, clockReliable, dispatchBeforeWall>>

TimerFailure ==
  /\ phase = "authorizing" /\ ~expired /\ expired' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, phase, started, slot,
                 dispatchInTime, disclosureInTime, blocked, wallExpired, clockReliable, dispatchBeforeWall>>

Reenter ==
  /\ slot /\ ~blocked /\ blocked' = TRUE
  /\ UNCHANGED <<pending, ready, applied, authority, response, phase, started, slot,
                 expired, dispatchInTime, disclosureInTime, wallExpired, clockReliable, dispatchBeforeWall>>

SlowVerifier ==
  /\ phase = "authorizing" /\ ~wallExpired
  /\ wallExpired' = TRUE /\ expired' = IF clockReliable THEN TRUE ELSE expired
  /\ UNCHANGED <<pending, ready, applied, authority, response, phase, started, slot,
                 dispatchInTime, disclosureInTime, blocked, clockReliable, dispatchBeforeWall>>

Next == Reserve \/ Dispatch \/ Deny \/ Unavailable \/ Commit \/ Timeout \/ Disclose \/ Revoke \/ Expire \/ TimerFailure \/ Reenter \/ SlowVerifier
Spec == Init /\ [][Next]_vars
TypeOK == /\ pending \in BOOLEAN /\ ready \in BOOLEAN /\ applied \in BOOLEAN
          /\ authority \in BOOLEAN /\ started \in 0..1 /\ slot \in BOOLEAN
          /\ expired \in BOOLEAN /\ dispatchInTime \in BOOLEAN /\ disclosureInTime \in BOOLEAN
          /\ blocked \in BOOLEAN /\ wallExpired \in BOOLEAN /\ clockReliable \in BOOLEAN
          /\ dispatchBeforeWall \in BOOLEAN
          /\ phase \in {"idle", "authorizing", "waiting", "timedout", "disclose", "done"}
          /\ response \in {"none", "denied", "unavailable", "unknown", "ready"}
ReadyAfterDisclosure == ready => applied /\ response = "ready"
DeniedHasNoEffect == response = "denied" => ~applied
UnavailableHasNoEffect == response = "unavailable" => ~applied
TimedOutStillPending == phase = "timedout" => pending
SlotWhileActive == phase \in {"authorizing", "waiting", "timedout", "disclose"} => slot
DispatchBeforeDeadline == started = 1 => dispatchInTime
DisclosureBeforeDeadline == response = "ready" => disclosureInTime
ReliableClockBoundsDispatch == (clockReliable /\ started = 1) => dispatchBeforeWall
NoLateCommit == ~(response = "unknown" /\ applied)
NoBlockedReentry == ~blocked
NoPreDispatchExpiry == response # "unavailable"
NoTimerFailureBeforeWall == ~(expired /\ ~wallExpired)
NoFrozenClockLateDispatch == ~(~clockReliable /\ wallExpired /\ started = 1 /\ ~dispatchBeforeWall)
=============================================================================
