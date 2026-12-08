------------------------- MODULE SchedulerOutcome -------------------------
EXTENDS Naturals
VARIABLES phase, effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch
vars == <<phase, effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
Init == /\ phase = "ready" /\ effect = "none" /\ disclosure = "none"
        /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression", "job"}
        /\ clockFailedBeforeDispatch = FALSE /\ clockFailedAfterDispatch = FALSE
CheckGrant == /\ phase = "ready" /\ authorized /\ phase' = "checked"
              /\ UNCHANGED <<effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
Admit == /\ phase = "checked" /\ authorized /\ phase' = "dispatched"
         /\ UNCHANGED <<effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
DenyBeforeDispatch == /\ phase \in {"ready", "checked"} /\ ~authorized
                      /\ phase' = "closed" /\ disclosure' = "denied"
                      /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
ClockFailureBeforeDispatch == /\ phase \in {"ready", "checked"} /\ authorized
                              /\ phase' = "closed" /\ disclosure' = "unknown"
                              /\ clockFailedBeforeDispatch' = TRUE
                              /\ UNCHANGED <<effect, authorized, kind, clockFailedAfterDispatch>>
Commit == /\ phase \in {"dispatched", "uncertain"} /\ effect = "none"
          /\ effect' = "committed" /\ UNCHANGED <<phase, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
Reject == /\ phase = "dispatched" /\ effect = "none" /\ authorized
          /\ phase' = "closed" /\ effect' = effect /\ disclosure' = "denied"
          /\ UNCHANGED <<authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
Reply == /\ phase = "dispatched" /\ effect = "committed" /\ authorized
         /\ phase' = "closed" /\ disclosure' = "ok"
         /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
Timeout == /\ phase = "dispatched" /\ phase' = "uncertain"
           /\ disclosure' = "unknown" /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
ClockFailureAfterDispatch == /\ phase = "dispatched" /\ phase' = "uncertain"
                             /\ disclosure' = "unknown" /\ clockFailedAfterDispatch' = TRUE
                             /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch>>
Revoke == /\ phase \in {"checked", "dispatched"} /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, effect, disclosure, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch>>
Spec == Init /\ [][CheckGrant \/ Admit \/ DenyBeforeDispatch \/ ClockFailureBeforeDispatch \/ Commit \/ Reject \/ Reply \/ Timeout \/ ClockFailureAfterDispatch \/ Revoke]_vars
TypeOK == /\ phase \in {"ready", "checked", "dispatched", "uncertain", "closed"}
          /\ effect \in {"none", "committed", "rejected"}
          /\ disclosure \in {"none", "ok", "denied", "unknown"}
          /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression", "job"}
          /\ clockFailedBeforeDispatch \in BOOLEAN /\ clockFailedAfterDispatch \in BOOLEAN
PreDispatchDenial == (phase = "closed" /\ ~authorized /\ effect = "none") => disclosure = "denied"
NoFalseSuccess == disclosure = "ok" => effect = "committed"
NoFalseDenial == disclosure = "denied" => effect # "committed"
NoUnauthorizedSuccess == disclosure = "ok" => authorized
TimeoutIsUnknown == phase = "uncertain" => disclosure = "unknown"
NoEffectAfterClockFailure == clockFailedBeforeDispatch => effect = "none"
ClockFailureAfterIsUnknown == clockFailedAfterDispatch => disclosure = "unknown"
WitnessClockFailureAfter == ~clockFailedAfterDispatch
WitnessClockFailure == ~clockFailedBeforeDispatch
WitnessWithdrawnBeforeDispatch == ~(phase = "checked" /\ ~authorized)
WitnessCommittedUnknown == ~(phase = "uncertain" /\ effect = "committed")
WitnessDenied == ~(disclosure = "denied")
WitnessSuccess == ~(disclosure = "ok")
=============================================================================
