------------------------- MODULE SchedulerOutcome -------------------------
EXTENDS Naturals
VARIABLES phase, effect, disclosure, authorized, kind
vars == <<phase, effect, disclosure, authorized, kind>>
Init == /\ phase = "ready" /\ effect = "none" /\ disclosure = "none"
        /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression"}
CheckGrant == /\ phase = "ready" /\ authorized /\ phase' = "checked"
              /\ UNCHANGED <<effect, disclosure, authorized, kind>>
Admit == /\ phase = "checked" /\ authorized /\ phase' = "dispatched"
         /\ UNCHANGED <<effect, disclosure, authorized, kind>>
DenyBeforeDispatch == /\ phase \in {"ready", "checked"} /\ ~authorized
                      /\ phase' = "closed" /\ disclosure' = "denied"
                      /\ UNCHANGED <<effect, authorized, kind>>
Commit == /\ phase \in {"dispatched", "uncertain"} /\ effect = "none"
          /\ effect' = "committed" /\ UNCHANGED <<phase, disclosure, authorized, kind>>
Reject == /\ phase = "dispatched" /\ effect = "none" /\ authorized
          /\ phase' = "closed" /\ effect' = effect /\ disclosure' = "denied"
          /\ UNCHANGED <<authorized, kind>>
Reply == /\ phase = "dispatched" /\ effect = "committed" /\ authorized
         /\ phase' = "closed" /\ disclosure' = "ok"
         /\ UNCHANGED <<effect, authorized, kind>>
Timeout == /\ phase = "dispatched" /\ phase' = "uncertain"
           /\ disclosure' = "unknown" /\ UNCHANGED <<effect, authorized, kind>>
Revoke == /\ phase \in {"checked", "dispatched"} /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, effect, disclosure, kind>>
Spec == Init /\ [][CheckGrant \/ Admit \/ DenyBeforeDispatch \/ Commit \/ Reject \/ Reply \/ Timeout \/ Revoke]_vars
TypeOK == /\ phase \in {"ready", "checked", "dispatched", "uncertain", "closed"}
          /\ effect \in {"none", "committed", "rejected"}
          /\ disclosure \in {"none", "ok", "denied", "unknown"}
          /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression"}
PreDispatchDenial == (phase = "closed" /\ ~authorized /\ effect = "none") => disclosure = "denied"
NoFalseSuccess == disclosure = "ok" => effect = "committed"
NoFalseDenial == disclosure = "denied" => effect # "committed"
NoUnauthorizedSuccess == disclosure = "ok" => authorized
TimeoutIsUnknown == phase = "uncertain" => disclosure = "unknown"
WitnessWithdrawnBeforeDispatch == ~(phase = "checked" /\ ~authorized)
WitnessCommittedUnknown == ~(phase = "uncertain" /\ effect = "committed")
WitnessDenied == ~(disclosure = "denied")
WitnessSuccess == ~(disclosure = "ok")
=============================================================================
