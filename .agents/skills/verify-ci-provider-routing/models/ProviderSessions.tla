---------------------- MODULE ProviderSessions ----------------------
EXTENDS Naturals
CONSTANT Mutation
VARIABLES revision, active, tab, seen, target, phase, wrongAccount, stale, routed
vars == <<revision, active, tab, seen, target, phase, wrongAccount, stale, routed>>
Accounts == {1, 2}
Init == /\ revision = <<0,0>> /\ active = <<FALSE,FALSE>>
        /\ tab \in Accounts /\ seen = 0 /\ target = tab /\ phase = "read"
        /\ wrongAccount = FALSE /\ stale = FALSE /\ routed = FALSE
Prepare(a) == /\ phase = "read"
              /\ (a = tab \/ Mutation = "unbound")
              /\ seen = revision[a]
              /\ phase' = "ready" /\ target' = a
              /\ UNCHANGED <<revision, active, tab, seen, wrongAccount, stale, routed>>
Save(a,on) == /\ revision[a] < 2
              /\ revision' = [revision EXCEPT ![a] = @ + 1]
              /\ active' = [active EXCEPT ![a] = on]
Commit(on) == /\ phase = "ready" /\ (revision[target] = seen \/ Mutation = "blind")
              /\ Save(target,on)
              /\ wrongAccount' = (tab # target)
              /\ stale' = (revision[target] # seen)
              /\ phase' = "saved"
              /\ UNCHANGED <<tab,seen,target,routed>>
Other(a,on) == /\ phase # "checked" /\ Save(a,on)
               /\ UNCHANGED <<tab,seen,target,phase,wrongAccount,stale,routed>>
Reload(a) == /\ phase # "checked" /\ tab' = a /\ seen' = revision[a] /\ phase' = "read"
             /\ UNCHANGED <<revision,active,target,wrongAccount,stale,routed>>
Route == /\ phase # "checked" /\ phase' = "checked"
         /\ routed' = active[IF Mutation = "neighbor" THEN 3-tab ELSE tab]
         /\ UNCHANGED <<revision,active,tab,seen,target,wrongAccount,stale>>
Next == (\E a \in Accounts : Prepare(a) \/ Reload(a) \/ (\E on \in BOOLEAN : Other(a,on)))
        \/ (\E on \in BOOLEAN : Commit(on)) \/ Route \/ (phase = "checked" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
BoundAccount == ~wrongAccount
NoLostUpdate == ~stale
FreshDecision == phase = "checked" => routed = active[tab]
=====================================================================
