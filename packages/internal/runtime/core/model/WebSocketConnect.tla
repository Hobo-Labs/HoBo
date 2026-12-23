------------------------ MODULE WebSocketConnect ------------------------
EXTENDS Naturals
VARIABLES phase, authorized, reserved, slot, dispatched, settled, opened, handle, closed, result
vars == <<phase, authorized, reserved, slot, dispatched, settled, opened, handle, closed, result>>
Init == /\ phase = "idle" /\ authorized \in BOOLEAN /\ reserved = FALSE /\ slot = FALSE
        /\ dispatched = FALSE /\ settled = FALSE /\ opened = FALSE /\ handle = FALSE
        /\ closed = FALSE /\ result = "pending"
Deny == /\ phase = "idle" /\ ~authorized /\ phase' = "done" /\ result' = "forbidden"
        /\ UNCHANGED <<authorized, reserved, slot, dispatched, settled, opened, handle, closed>>
Reserve == /\ phase = "idle" /\ authorized /\ phase' = "reserved"
           /\ reserved' = TRUE /\ slot' = TRUE
           /\ UNCHANGED <<authorized, dispatched, settled, opened, handle, closed, result>>
ExpireBeforeDispatch == /\ phase = "reserved" /\ phase' = "done" /\ result' = "unknown"
                        /\ reserved' = FALSE /\ slot' = FALSE
                        /\ UNCHANGED <<authorized, dispatched, settled, opened, handle, closed>>
RefuseRevoked == /\ phase = "reserved" /\ ~authorized /\ phase' = "done" /\ result' = "forbidden"
                 /\ reserved' = FALSE /\ slot' = FALSE
                 /\ UNCHANGED <<authorized, dispatched, settled, opened, handle, closed>>
Dispatch == /\ phase = "reserved" /\ authorized /\ phase' = "connecting" /\ dispatched' = TRUE
            /\ UNCHANGED <<authorized, reserved, slot, settled, opened, handle, closed, result>>
Open == /\ phase = "connecting" /\ authorized /\ phase' = "connected" /\ opened' = TRUE
        /\ handle' = TRUE /\ result' = "connected" /\ settled' = TRUE /\ slot' = FALSE
        /\ UNCHANGED <<authorized, reserved, dispatched, closed>>
Timeout == /\ phase = "connecting" /\ phase' = "unknown" /\ result' = "unknown"
           /\ UNCHANGED <<authorized, reserved, slot, dispatched, settled, opened, handle, closed>>
Revoke == /\ phase \in {"reserved", "connecting"} /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, reserved, slot, dispatched, settled, opened, handle, closed, result>>
FailRevoked == /\ phase = "connecting" /\ ~authorized
               /\ phase' = "unknown" /\ result' = "unknown"
               /\ opened' = TRUE /\ settled' = TRUE /\ slot' = FALSE
               /\ UNCHANGED <<authorized, reserved, dispatched, handle, closed>>
SettleUnopened == /\ dispatched /\ ~settled /\ settled' = TRUE /\ slot' = FALSE
                  /\ phase' = IF phase = "connecting" THEN "unknown" ELSE phase
                  /\ result' = IF result = "pending" THEN "unknown" ELSE result
                  /\ UNCHANGED <<authorized, reserved, dispatched, opened, handle, closed>>
LateOpen == /\ phase \in {"unknown", "done"} /\ dispatched /\ ~settled
            /\ opened' = TRUE /\ settled' = TRUE /\ slot' = FALSE
            /\ UNCHANGED <<phase, authorized, reserved, dispatched, handle, closed, result>>
ObserveClosed == /\ phase \in {"connecting", "connected", "unknown"}
                 /\ phase' = "done" /\ closed' = TRUE /\ reserved' = FALSE
                 /\ result' = IF result = "pending" THEN "unknown" ELSE result
                 /\ UNCHANGED <<authorized, slot, dispatched, settled, opened, handle>>
Next == Deny \/ Reserve \/ ExpireBeforeDispatch \/ RefuseRevoked \/ Dispatch \/ Open \/ Timeout
        \/ Revoke \/ FailRevoked \/ SettleUnopened \/ LateOpen \/ ObserveClosed
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"idle", "reserved", "connecting", "connected", "unknown", "done"}
          /\ authorized \in BOOLEAN /\ reserved \in BOOLEAN /\ slot \in BOOLEAN
          /\ dispatched \in BOOLEAN /\ settled \in BOOLEAN /\ opened \in BOOLEAN
          /\ handle \in BOOLEAN /\ closed \in BOOLEAN
          /\ result \in {"pending", "forbidden", "connected", "unknown"}
DeniedBeforeDispatch == result = "forbidden" => ~dispatched
HandleRequiresOpen == handle => opened /\ authorized /\ dispatched
UnknownHoldsCapacity == phase = "unknown" => reserved /\ ~handle
NoReleaseBeforeClose == dispatched /\ ~closed => reserved
UndispatchedResultFreesCapacity == result # "pending" /\ ~dispatched => ~reserved /\ ~slot
SlotHeldUntilOpenSettles == dispatched => slot = ~settled
WitnessLateOpen == ~(phase = "unknown" /\ opened /\ ~handle)
WitnessConnection == ~(result = "connected")
WitnessRevoked == ~(phase = "unknown" /\ ~authorized /\ reserved)
WitnessExpiredBeforeDispatch == ~(result = "unknown" /\ ~dispatched)
=============================================================================
