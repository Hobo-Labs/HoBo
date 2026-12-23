--------------------- MODULE WorkflowExecutionClaim ---------------------
EXTENDS Naturals
CONSTANTS Hosts, RequireClaim, RequireFence, RequireDoubt, MaxCrashes
VARIABLES head, step, phase, seen, applied, crashes
vars == <<head, step, phase, seen, applied, crashes>>
Init == /\ head = 1 /\ step \in {"unscheduled", "repeatable"}
        /\ phase = [h \in Hosts |-> "idle"] /\ seen = [h \in Hosts |-> 0]
        /\ applied = 0 /\ crashes = 0
Move(h, to) == phase' = [phase EXCEPT ![h] = to]
Unfenced(h) == seen[h] = head \/ ~RequireFence
Write(h) == /\ Unfenced(h) /\ head' = head + 1
            /\ seen' = [seen EXCEPT ![h] = head + 1]
Read(h) == /\ phase[h] = "idle"
           /\ Move(h, IF step = "completed" THEN "returned"
                      ELSE IF step = "scheduled" /\ RequireDoubt THEN "refused"
                      ELSE "read")
           /\ seen' = [seen EXCEPT ![h] = head]
           /\ UNCHANGED <<head, step, applied, crashes>>
Claim(h) == /\ phase[h] = "read" /\ RequireClaim /\ Write(h)
            /\ Move(h, IF step = "unscheduled" THEN "claimed" ELSE "running")
            /\ step' = IF step = "repeatable" THEN "scheduled" ELSE step
            /\ UNCHANGED <<applied, crashes>>
SkipClaim(h) == /\ phase[h] = "read" /\ ~RequireClaim
                /\ Move(h, IF step = "unscheduled" THEN "claimed" ELSE "running")
                /\ UNCHANGED <<head, step, seen, applied, crashes>>
Schedule(h) == /\ phase[h] = "claimed" /\ Write(h) /\ step' = "scheduled"
               /\ Move(h, "running") /\ UNCHANGED <<applied, crashes>>
Apply(h) == /\ phase[h] = "running" /\ applied' = applied + 1
            /\ Move(h, "applied") /\ UNCHANGED <<head, step, seen, crashes>>
Record(h) == /\ phase[h] = "applied" /\ Write(h) /\ step' = "completed"
             /\ Move(h, "returned") /\ UNCHANGED <<applied, crashes>>
LoseFence(h) == /\ phase[h] \in {"read", "claimed", "applied"} /\ ~Unfenced(h)
                /\ Move(h, "refused")
                /\ UNCHANGED <<head, step, seen, applied, crashes>>
Crash(h) == /\ phase[h] \in {"read", "claimed", "running", "applied"}
            /\ crashes < MaxCrashes /\ crashes' = crashes + 1 /\ Move(h, "idle")
            /\ UNCHANGED <<head, step, seen, applied>>
Done == UNCHANGED vars
Next == (\E h \in Hosts : Read(h) \/ Claim(h) \/ SkipClaim(h) \/ Schedule(h)
          \/ Apply(h) \/ Record(h) \/ LoseFence(h) \/ Crash(h)) \/ Done
Spec == Init /\ [][Next]_vars
TypeOK == /\ step \in {"unscheduled", "repeatable", "scheduled", "completed"}
          /\ phase \in [Hosts -> {"idle", "read", "claimed", "running", "applied", "returned", "refused"}]
          /\ applied \in 0..(MaxCrashes + 2) /\ crashes \in 0..MaxCrashes
EffectAtMostOnce == applied <= 1
CompletionFollowsEffect == step = "completed" => applied >= 1
NoRecovery == ~(step = "completed" /\ crashes > 0)
=========================================================================
