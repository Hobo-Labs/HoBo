---------------------------- MODULE QueueRecovery ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
    Pulls,
    MaxRuns,
    Slots,
    RequestedChain,
    CompletedChain,
    OtherChain,
    ReapingWakeups,
    WaitsForAge,
    WorkEnds,
    Mutation

Wakeups == {"requested", "completed", "other"}
Chains == {RequestedChain, CompletedChain, OtherChain}
ChainOf(w) ==
    CASE w = "requested" -> RequestedChain
      [] w = "completed" -> CompletedChain
      [] w = "other" -> OtherChain

Runs == 1..MaxRuns

ASSUME
    /\ MaxRuns \in Nat \ {0}
    /\ Slots \in Nat \ {0}
    /\ ReapingWakeups \subseteq Wakeups
    /\ WaitsForAge \in BOOLEAN
    /\ WorkEnds \in BOOLEAN
    /\ Mutation \in {"none", "trust-ref-listing", "ignore-age"}

VARIABLES pull, run, gone, old, quiet, busy, active, waiting, holder, stage, seen

vars == <<pull, run, gone, old, quiet, busy, active, waiting, holder, stage, seen>>

Created(r) == run[r] # "none"
Pending(r) == run[r] \in {"queued", "running"}
Dead(r) == Pending(r) /\ gone[r]
Used == busy + Cardinality({r \in Runs : run[r] = "running"})
             + (IF stage = "running" THEN 1 ELSE 0)

TypeOK ==
    /\ pull \in [Runs -> Pulls]
    /\ run \in [Runs -> {"none", "queued", "running", "done", "cancelled"}]
    /\ gone \in [Runs -> BOOLEAN]
    /\ old \in [Runs -> BOOLEAN]
    /\ quiet \in [Runs -> BOOLEAN]
    /\ busy \in 0..Slots
    /\ active \in [Chains -> Wakeups \cup {"none"}]
    /\ waiting \in [Chains -> Wakeups \cup {"none"}]
    /\ holder \in Chains \cup {"free"}
    /\ stage \in {"idle", "queued", "running"}
    /\ seen \subseteq Runs

Init ==
    /\ pull = [r \in Runs |-> CHOOSE p \in Pulls : TRUE]
    /\ run = [r \in Runs |-> "none"]
    /\ gone = [r \in Runs |-> FALSE]
    /\ old = [r \in Runs |-> FALSE]
    /\ quiet = [r \in Runs |-> FALSE]
    /\ busy = Slots
    /\ active = [c \in Chains |-> "none"]
    /\ waiting = [c \in Chains |-> "none"]
    /\ holder = "free"
    /\ stage = "idle"
    /\ seen = {}

Wake(w) ==
    LET c == ChainOf(w) IN
    /\ quiet' = [r \in Runs |-> FALSE]
    /\ IF active[c] = "none"
         THEN active' = [active EXCEPT ![c] = w] /\ UNCHANGED waiting
         ELSE waiting' = [waiting EXCEPT ![c] = w] /\ UNCHANGED active

Request(r, p) ==
    /\ run[r] = "none"
    /\ \A q \in Runs : q < r => Created(q)
    /\ run' = [run EXCEPT ![r] = "queued"]
    /\ pull' = [pull EXCEPT ![r] = p]
    /\ gone' = [q \in Runs |-> gone[q] \/ (Created(q) /\ pull[q] = p)]
    /\ Wake("requested")
    /\ UNCHANGED <<old, busy, holder, stage, seen>>

Leave(r) ==
    /\ Pending(r)
    /\ ~gone[r]
    /\ gone' = [gone EXCEPT ![r] = TRUE]
    /\ quiet' = [quiet EXCEPT ![r] = TRUE]
    /\ UNCHANGED <<pull, run, old, busy, active, waiting, holder, stage, seen>>

Age(r) ==
    /\ Created(r)
    /\ ~old[r]
    /\ old' = [old EXCEPT ![r] = TRUE]
    /\ UNCHANGED <<pull, run, gone, quiet, busy, active, waiting, holder, stage, seen>>

StartRun(r) ==
    /\ run[r] = "queued"
    /\ Used < Slots
    /\ run' = [run EXCEPT ![r] = "running"]
    /\ UNCHANGED <<pull, gone, old, quiet, busy, active, waiting, holder, stage, seen>>

FinishRun(r) ==
    /\ run[r] = "running"
    /\ run' = [run EXCEPT ![r] = "done"]
    /\ Wake("completed")
    /\ UNCHANGED <<pull, gone, old, busy, holder, stage, seen>>

StartOther ==
    /\ Used < Slots
    /\ busy' = busy + 1
    /\ UNCHANGED <<pull, run, gone, old, quiet, active, waiting, holder, stage, seen>>

FinishOther ==
    /\ busy > 0
    /\ busy' = busy - 1
    /\ UNCHANGED <<pull, run, gone, old, quiet, active, waiting, holder, stage, seen>>

OtherWakeup ==
    /\ Wake("other")
    /\ UNCHANGED <<pull, run, gone, old, busy, holder, stage, seen>>

EnterPass(c) ==
    /\ holder = "free"
    /\ active[c] # "none"
    /\ holder' = c
    /\ stage' = "queued"
    /\ UNCHANGED <<pull, run, gone, old, quiet, busy, active, waiting, seen>>

StartPass ==
    /\ stage = "queued"
    /\ Used < Slots
    /\ stage' = "running"
    /\ seen' = IF active[holder] \in ReapingWakeups
                 THEN {r \in Runs : Pending(r) /\ (gone[r] \/ Mutation = "trust-ref-listing")}
                 ELSE {}
    /\ UNCHANGED <<pull, run, gone, old, quiet, busy, active, waiting, holder>>

Cancels == {r \in seen : Pending(r) /\ (old[r] \/ Mutation = "ignore-age")}

EndPass ==
    /\ stage = "running"
    /\ WaitsForAge => \A r \in seen : Pending(r) => old[r]
    /\ run' = [r \in Runs |-> IF r \in Cancels THEN "cancelled" ELSE run[r]]
    /\ active' = [active EXCEPT ![holder] = waiting[holder]]
    /\ waiting' = [waiting EXCEPT ![holder] = "none"]
    /\ holder' = "free"
    /\ stage' = "idle"
    /\ seen' = {}
    /\ UNCHANGED <<pull, gone, old, quiet, busy>>

Next ==
    \/ \E r \in Runs, p \in Pulls : Request(r, p)
    \/ \E r \in Runs : Leave(r) \/ Age(r) \/ StartRun(r) \/ FinishRun(r)
    \/ StartOther
    \/ FinishOther
    \/ OtherWakeup
    \/ \E c \in Chains : EnterPass(c)
    \/ StartPass
    \/ EndPass

Fairness ==
    /\ WorkEnds => WF_vars(FinishOther)
    /\ WorkEnds => \A r \in Runs : WF_vars(FinishRun(r))
    /\ \A r \in Runs : WF_vars(Age(r))
    /\ \A c \in Chains : SF_vars(EnterPass(c))
    /\ SF_vars(StartPass)
    /\ WF_vars(EndPass)

Spec == Init /\ [][Next]_vars /\ Fairness

LiveRunNeverCancelled == \A r \in Runs : run[r] = "cancelled" => gone[r]
YoungRunNeverCancelled == \A r \in Runs : run[r] = "cancelled" => old[r]
WithinSlots == Used <= Slots

DeadRunsEnd == \A r \in Runs : (Dead(r) /\ ~quiet[r]) ~> ~Dead(r)
=============================================================================
