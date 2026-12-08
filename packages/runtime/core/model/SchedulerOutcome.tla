------------------------- MODULE SchedulerOutcome -------------------------
EXTENDS Naturals
VARIABLES phase, effect, disclosure, authorized, kind, clockFailedBeforeDispatch
vars == <<phase, effect, disclosure, authorized, kind, clockFailedBeforeDispatch>>
Init == /\ phase = "ready" /\ effect = "none" /\ disclosure = "none"
        /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression", "job"}
        /\ clockFailedBeforeDispatch = FALSE
Admit == /\ phase = "ready" /\ authorized /\ phase' = "dispatched"
         /\ UNCHANGED <<effect, disclosure, authorized, kind, clockFailedBeforeDispatch>>
DenyBeforeDispatch == /\ phase = "ready" /\ ~authorized
                      /\ phase' = "closed" /\ disclosure' = "denied"
                      /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch>>
ClockFailureBeforeDispatch == /\ phase = "ready" /\ authorized
                              /\ phase' = "closed" /\ disclosure' = "unknown"
                              /\ clockFailedBeforeDispatch' = TRUE
                              /\ UNCHANGED <<effect, authorized, kind>>
Commit == /\ phase \in {"dispatched", "uncertain"} /\ effect = "none"
          /\ effect' = "committed" /\ UNCHANGED <<phase, disclosure, authorized, kind, clockFailedBeforeDispatch>>
Reject == /\ phase = "dispatched" /\ effect = "none" /\ authorized
          /\ phase' = "closed" /\ effect' = effect /\ disclosure' = "denied"
          /\ UNCHANGED <<authorized, kind, clockFailedBeforeDispatch>>
Reply == /\ phase = "dispatched" /\ effect = "committed" /\ authorized
         /\ phase' = "closed" /\ disclosure' = "ok"
         /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch>>
Timeout == /\ phase = "dispatched" /\ phase' = "uncertain"
           /\ disclosure' = "unknown" /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch>>
ClockFailureAfterDispatch == Timeout
Revoke == /\ phase = "dispatched" /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, effect, disclosure, kind, clockFailedBeforeDispatch>>
Spec == Init /\ [][Admit \/ DenyBeforeDispatch \/ ClockFailureBeforeDispatch \/ Commit \/ Reject \/ Reply \/ Timeout \/ ClockFailureAfterDispatch \/ Revoke]_vars
TypeOK == /\ phase \in {"ready", "dispatched", "uncertain", "closed"}
          /\ effect \in {"none", "committed", "rejected"}
          /\ disclosure \in {"none", "ok", "denied", "unknown"}
          /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression", "job"}
          /\ clockFailedBeforeDispatch \in BOOLEAN
NoFalseSuccess == disclosure = "ok" => effect = "committed"
NoFalseDenial == disclosure = "denied" => effect # "committed"
NoUnauthorizedSuccess == disclosure = "ok" => authorized
TimeoutIsUnknown == phase = "uncertain" => disclosure = "unknown"
NoEffectAfterClockFailure == clockFailedBeforeDispatch => effect = "none"
WitnessCommittedUnknown == ~(phase = "uncertain" /\ effect = "committed")
WitnessDenied == ~(disclosure = "denied")
WitnessSuccess == ~(disclosure = "ok")
WitnessClockFailure == ~clockFailedBeforeDispatch
=============================================================================
