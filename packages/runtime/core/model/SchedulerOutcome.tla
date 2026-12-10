------------------------- MODULE SchedulerOutcome -------------------------
EXTENDS Naturals
VARIABLES phase, effect, disclosure, authorized
vars == <<phase, effect, disclosure, authorized>>
Init == /\ phase = "ready" /\ effect = "none" /\ disclosure = "none"
        /\ authorized \in BOOLEAN
Admit == /\ phase = "ready" /\ authorized /\ phase' = "dispatched"
         /\ UNCHANGED <<effect, disclosure, authorized>>
DenyBeforeDispatch == /\ phase = "ready" /\ ~authorized
                      /\ phase' = "closed" /\ disclosure' = "denied"
                      /\ UNCHANGED <<effect, authorized>>
Commit == /\ phase \in {"dispatched", "uncertain"} /\ effect = "none"
          /\ effect' = "committed" /\ UNCHANGED <<phase, disclosure, authorized>>
Reject == /\ phase = "dispatched" /\ effect = "none" /\ authorized
          /\ phase' = "closed" /\ effect' = effect /\ disclosure' = "denied"
          /\ UNCHANGED authorized
Reply == /\ phase = "dispatched" /\ effect = "committed" /\ authorized
         /\ phase' = "closed" /\ disclosure' = "ok"
         /\ UNCHANGED <<effect, authorized>>
Timeout == /\ phase = "dispatched" /\ phase' = "uncertain"
           /\ disclosure' = "unknown" /\ UNCHANGED <<effect, authorized>>
Revoke == /\ phase = "dispatched" /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, effect, disclosure>>
Spec == Init /\ [][Admit \/ DenyBeforeDispatch \/ Commit \/ Reject \/ Reply \/ Timeout \/ Revoke]_vars
TypeOK == /\ phase \in {"ready", "dispatched", "uncertain", "closed"}
          /\ effect \in {"none", "committed", "rejected"}
          /\ disclosure \in {"none", "ok", "denied", "unknown"}
          /\ authorized \in BOOLEAN
NoFalseSuccess == disclosure = "ok" => effect = "committed"
NoFalseDenial == disclosure = "denied" => effect # "committed"
NoUnauthorizedSuccess == disclosure = "ok" => authorized
TimeoutIsUnknown == phase = "uncertain" => disclosure = "unknown"
WitnessCommittedUnknown == ~(phase = "uncertain" /\ effect = "committed")
WitnessDenied == ~(disclosure = "denied")
WitnessSuccess == ~(disclosure = "ok")
=============================================================================
