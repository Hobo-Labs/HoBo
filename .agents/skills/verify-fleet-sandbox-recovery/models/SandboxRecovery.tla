------------------------- MODULE SandboxRecovery -------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Agents, Launchers
VARIABLES life, dir, bound, things, stage, at, deadAtStart, harmed
vars == <<life, dir, bound, things, stage, at, deadAtStart, harmed>>

Processes == {"runtime", "workload"}
Made == {"cgroup", "state"}
Kinds == {"bundle"} \cup Processes \cup Made
Foreign == {<<"foreign", "cgroup">>, <<"foreign", "state">>, <<"foreign", "workload">>}
Owned(a) == {thing \in things : thing[1] = a}
Has(a, kind) == <<a, kind>> \in things
Alive(a) == life[a] \in {"claiming", "listening", "running"}

Init == /\ life = [a \in Agents |-> "unborn"]
        /\ dir = [a \in Agents |-> "none"]
        /\ bound = [a \in Agents |-> FALSE]
        /\ things = Foreign
        /\ stage = [a \in Agents |-> "none"]
        /\ at = [r \in Agents |-> [d \in Agents |-> "done"]]
        /\ deadAtStart = [a \in Agents |-> {}]
        /\ harmed = FALSE

MakeDirectory(a) == /\ life[a] = "unborn"
                    /\ life' = [life EXCEPT ![a] = "claiming"]
                    /\ dir' = [dir EXCEPT ![a] = "starting"]
                    /\ UNCHANGED <<bound, things, stage, at, deadAtStart, harmed>>

Listen(a) == /\ life[a] = "claiming" /\ dir[a] = "starting"
             /\ life' = [life EXCEPT ![a] = "listening"]
             /\ bound' = [bound EXCEPT ![a] = TRUE]
             /\ UNCHANGED <<dir, things, stage, at, deadAtStart, harmed>>

Publish(a) == /\ life[a] = "listening" /\ dir[a] = "starting"
              /\ life' = [life EXCEPT ![a] = "running"]
              /\ dir' = [dir EXCEPT ![a] = "agent"]
              /\ UNCHANGED <<bound, things, stage, at, deadAtStart, harmed>>

LoseClaim(a) == /\ life[a] \in {"claiming", "listening"} /\ dir[a] # "starting"
                /\ life' = [life EXCEPT ![a] = "crashed"]
                /\ UNCHANGED <<dir, bound, things, stage, at, deadAtStart, harmed>>

Crash(a) == /\ Alive(a)
            /\ life' = [life EXCEPT ![a] = "crashed"]
            /\ at' = [at EXCEPT ![a] = [d \in Agents |-> "done"]]
            /\ stage' = [stage EXCEPT ![a] = "none"]
            /\ deadAtStart' = [deadAtStart EXCEPT ![a] = {}]
            /\ UNCHANGED <<dir, bound, things, harmed>>

List(r) == /\ life[r] = "running" /\ stage[r] = "none"
           /\ stage' = [stage EXCEPT ![r] = "recovering"]
           /\ at' = [at EXCEPT ![r] = [d \in Agents |->
                IF d = r \/ dir[d] = "none" THEN "done"
                ELSE IF dir[d] = "dead" THEN "stop"
                ELSE dir[d]]]
           /\ deadAtStart' = [deadAtStart EXCEPT ![r] = {d \in Agents : life[d] = "crashed"}]
           /\ UNCHANGED <<life, dir, bound, things, harmed>>

Answer(d, name) == IF dir[d] # name THEN "moved"
                   ELSE IF ~bound[d] THEN "nosocket"
                   ELSE IF Alive(d) THEN "answered"
                   ELSE "refused"

Probe(r, d) == /\ at[r][d] \in {"starting", "agent"}
               /\ LET answer == Answer(d, at[r][d])
                      next == IF answer = "answered" THEN "done"
                              ELSE IF answer = "nosocket" /\ at[r][d] = "agent" THEN "done"
                              ELSE IF at[r][d] = "starting" THEN "take-starting"
                              ELSE "take-agent"
                  IN at' = [at EXCEPT ![r][d] = next]
               /\ UNCHANGED <<life, dir, bound, things, stage, deadAtStart, harmed>>

Name(step) == IF step = "take-starting" THEN "starting" ELSE "agent"

Take(r, d) == /\ at[r][d] \in {"take-starting", "take-agent"}
              /\ IF dir[d] = Name(at[r][d])
                   THEN /\ dir' = [dir EXCEPT ![d] = "dead"]
                        /\ harmed' = (harmed \/ life[d] = "running")
                   ELSE UNCHANGED <<dir, harmed>>
              /\ at' = [at EXCEPT ![r][d] = IF dir'[d] = "dead" THEN "stop" ELSE "done"]
              /\ UNCHANGED <<life, bound, things, stage, deadAtStart>>

Remove(r, d, kinds) == /\ things' = things \ ({d} \X kinds)
                       /\ harmed' = (harmed \/ life[d] = "running")

Stop(r, d) == /\ at[r][d] = "stop"
              /\ IF \E kind \in Processes : Has(d, kind)
                   THEN /\ \E kind \in Processes : Has(d, kind) /\ Remove(r, d, {kind})
                        /\ UNCHANGED at
                   ELSE /\ at' = [at EXCEPT ![r][d] = "clear"]
                        /\ UNCHANGED <<things, harmed>>
              /\ UNCHANGED <<life, dir, bound, stage, deadAtStart>>

Clear(r, d) == /\ at[r][d] = "clear"
               /\ IF \E kind \in Made : Has(d, kind)
                    THEN /\ \E kind \in Made : Has(d, kind) /\ Remove(r, d, {kind})
                         /\ UNCHANGED at
                    ELSE /\ at' = [at EXCEPT ![r][d] = "files"]
                         /\ UNCHANGED <<things, harmed>>
               /\ UNCHANGED <<life, dir, bound, stage, deadAtStart>>

DeleteFiles(r, d) == /\ at[r][d] = "files"
                     /\ IF Has(d, "bundle")
                          THEN Remove(r, d, {"bundle"}) /\ UNCHANGED <<at, dir>>
                          ELSE /\ at' = [at EXCEPT ![r][d] = "done"]
                               /\ dir' = [dir EXCEPT ![d] = "none"]
                               /\ UNCHANGED <<things, harmed>>
                     /\ UNCHANGED <<life, bound, stage, deadAtStart>>

Finish(r) == /\ stage[r] = "recovering" /\ \A d \in Agents : at[r][d] = "done"
             /\ stage' = [stage EXCEPT ![r] = "ready"]
             /\ UNCHANGED <<life, dir, bound, things, at, deadAtStart, harmed>>

MakeBundle(a) == /\ a \in Launchers /\ stage[a] = "ready" /\ Owned(a) = {}
                 /\ things' = things \cup {<<a, "bundle">>}
                 /\ UNCHANGED <<life, dir, bound, stage, at, deadAtStart, harmed>>

StartRuntime(a) == /\ stage[a] = "ready" /\ Owned(a) = {<<a, "bundle">>}
                   /\ things' = things \cup {<<a, "runtime">>}
                   /\ UNCHANGED <<life, dir, bound, stage, at, deadAtStart, harmed>>

RuntimeMakes(a) == /\ Has(a, "runtime")
                   /\ \E kind \in Made \cup {"workload"} :
                        /\ ~Has(a, kind)
                        /\ things' = things \cup {<<a, kind>>}
                   /\ UNCHANGED <<life, dir, bound, stage, at, deadAtStart, harmed>>

RuntimeExits(a) == /\ Has(a, "runtime")
                   /\ things' = things \ {<<a, "runtime">>}
                   /\ UNCHANGED <<life, dir, bound, stage, at, deadAtStart, harmed>>

Destroy(a) == /\ stage[a] = "ready" /\ Has(a, "bundle")
              /\ IF \E kind \in Processes : Has(a, kind)
                   THEN stage' = [stage EXCEPT ![a] = "destroying"]
                        /\ things' = things \ ({a} \X Processes)
                   ELSE stage' = [stage EXCEPT ![a] = "destroying"] /\ UNCHANGED things
              /\ UNCHANGED <<life, dir, bound, at, deadAtStart, harmed>>

DestroyStep(a) == /\ stage[a] = "destroying"
                  /\ IF \E kind \in Made : Has(a, kind)
                       THEN /\ \E kind \in Made : Has(a, kind) /\ things' = things \ {<<a, kind>>}
                            /\ UNCHANGED stage
                       ELSE /\ things' = things \ {<<a, "bundle">>}
                            /\ stage' = [stage EXCEPT ![a] = "ready"]
                  /\ UNCHANGED <<life, dir, bound, at, deadAtStart, harmed>>

AllCrashed == /\ \A a \in Agents : life[a] = "crashed"
              /\ \A a \in Agents : ~Has(a, "runtime")
              /\ UNCHANGED vars

Next == \/ \E a \in Agents : \/ MakeDirectory(a) \/ Listen(a) \/ Publish(a) \/ LoseClaim(a)
                             \/ Crash(a) \/ List(a) \/ Finish(a) \/ MakeBundle(a)
                             \/ StartRuntime(a) \/ RuntimeMakes(a) \/ RuntimeExits(a)
                             \/ Destroy(a) \/ DestroyStep(a)
        \/ \E r, d \in Agents : \/ Probe(r, d) \/ Take(r, d) \/ Stop(r, d)
                                \/ Clear(r, d) \/ DeleteFiles(r, d)
        \/ AllCrashed
Spec == Init /\ [][Next]_vars

TypeOK == /\ life \in [Agents -> {"unborn", "claiming", "listening", "running", "crashed"}]
          /\ dir \in [Agents -> {"none", "starting", "agent", "dead"}]
          /\ bound \in [Agents -> BOOLEAN]
          /\ stage \in [Agents -> {"none", "recovering", "ready", "destroying"}]
          /\ harmed \in BOOLEAN
LiveAgentsUntouched == ~harmed /\ \A a \in Agents : life[a] = "running" => dir[a] = "agent"
ForeignUntouched == Foreign \subseteq things
EveryLeftoverHasItsRecord ==
    \A a \in Agents : Owned(a) # {} => Has(a, "bundle") /\ dir[a] \in {"agent", "dead"}
RecoveryLeavesNothing ==
    \A r \in Agents : stage[r] \in {"ready", "destroying"} =>
        \A d \in deadAtStart[r] : Owned(d) = {} /\ dir[d] = "none"
=============================================================================
