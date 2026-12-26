----------------------------- MODULE RunnerShare -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
    Runners,
    PullRequestSlots,
    Monitors,
    Groups,
    Parts,
    Releases

ASSUME
    /\ Runners \in Nat \ {0}
    /\ PullRequestSlots \in Nat \ {0}
    /\ Parts \in Nat \ {0}

VARIABLES pulls, monitor, stage, waitingParts, runningParts, release

vars == <<pulls, monitor, stage, waitingParts, runningParts, release>>

States == {"idle", "waiting", "running"}

RECURSIVE Sum(_, _)
Sum(f, S) ==
    IF S = {} THEN 0
    ELSE LET x == CHOOSE x \in S : TRUE IN f[x] + Sum(f, S \ {x})

Used ==
    pulls
    + Cardinality({m \in Monitors : monitor[m] = "running"})
    + Cardinality({g \in Groups : stage[g] \in {"planning", "gating"}})
    + Sum(runningParts, Groups)
    + Cardinality({r \in Releases : release[r] = "running"})

Free == Used < Runners

TypeOK ==
    /\ pulls \in 0..Runners
    /\ monitor \in [Monitors -> States]
    /\ stage \in [Groups -> {"plan", "planning", "parts", "gate", "gating", "landed"}]
    /\ waitingParts \in [Groups -> 0..Parts]
    /\ runningParts \in [Groups -> 0..Parts]
    /\ release \in [Releases -> {"waiting", "running", "done"}]

Init ==
    /\ pulls = 0
    /\ monitor = [m \in Monitors |-> "idle"]
    /\ stage = [g \in Groups |-> "plan"]
    /\ waitingParts = [g \in Groups |-> 0]
    /\ runningParts = [g \in Groups |-> 0]
    /\ release = [r \in Releases |-> "waiting"]

StartPull ==
    /\ Free
    /\ pulls < PullRequestSlots
    /\ pulls' = pulls + 1
    /\ UNCHANGED <<monitor, stage, waitingParts, runningParts, release>>

FinishPull ==
    /\ pulls > 0
    /\ pulls' = pulls - 1
    /\ UNCHANGED <<monitor, stage, waitingParts, runningParts, release>>

SetMonitor(m, from, to) ==
    /\ monitor[m] = from
    /\ monitor' = [monitor EXCEPT ![m] = to]
    /\ UNCHANGED <<pulls, stage, waitingParts, runningParts, release>>

WakeMonitor(m) == SetMonitor(m, "idle", "waiting")
StartMonitor(m) == Free /\ SetMonitor(m, "waiting", "running")
FinishMonitor(m) == SetMonitor(m, "running", "idle")

SetStage(g, from, to) ==
    /\ stage[g] = from
    /\ stage' = [stage EXCEPT ![g] = to]
    /\ UNCHANGED <<pulls, monitor, runningParts, release>>

StartPlan(g) == Free /\ SetStage(g, "plan", "planning") /\ UNCHANGED waitingParts
FinishPlan(g) ==
    /\ SetStage(g, "planning", "parts")
    /\ waitingParts' = [waitingParts EXCEPT ![g] = Parts]

StartPart(g) ==
    /\ Free
    /\ waitingParts[g] > 0
    /\ waitingParts' = [waitingParts EXCEPT ![g] = @ - 1]
    /\ runningParts' = [runningParts EXCEPT ![g] = @ + 1]
    /\ UNCHANGED <<pulls, monitor, stage, release>>

FinishPart(g) ==
    /\ runningParts[g] > 0
    /\ runningParts' = [runningParts EXCEPT ![g] = @ - 1]
    /\ stage' = [stage EXCEPT ![g] =
         IF waitingParts[g] = 0 /\ runningParts[g] = 1 THEN "gate" ELSE @]
    /\ UNCHANGED <<pulls, monitor, waitingParts, release>>

StartGate(g) == Free /\ SetStage(g, "gate", "gating") /\ UNCHANGED waitingParts
FinishGate(g) == SetStage(g, "gating", "landed") /\ UNCHANGED waitingParts

SetRelease(r, from, to) ==
    /\ release[r] = from
    /\ release' = [release EXCEPT ![r] = to]
    /\ UNCHANGED <<pulls, monitor, stage, waitingParts, runningParts>>

StartRelease(r) == Free /\ SetRelease(r, "waiting", "running")
FinishRelease(r) == SetRelease(r, "running", "done")

Next ==
    \/ StartPull
    \/ FinishPull
    \/ \E m \in Monitors : WakeMonitor(m) \/ StartMonitor(m) \/ FinishMonitor(m)
    \/ \E g \in Groups :
         \/ StartPlan(g) \/ FinishPlan(g)
         \/ StartPart(g) \/ FinishPart(g)
         \/ StartGate(g) \/ FinishGate(g)
    \/ \E r \in Releases : StartRelease(r) \/ FinishRelease(r)

Fairness ==
    /\ WF_vars(StartPull)
    /\ WF_vars(FinishPull)
    /\ \A m \in Monitors : WF_vars(StartMonitor(m)) /\ WF_vars(FinishMonitor(m))
    /\ \A g \in Groups :
         /\ WF_vars(StartPlan(g)) /\ WF_vars(FinishPlan(g))
         /\ WF_vars(StartPart(g)) /\ WF_vars(FinishPart(g))
         /\ WF_vars(StartGate(g)) /\ WF_vars(FinishGate(g))
    /\ \A r \in Releases : WF_vars(StartRelease(r)) /\ WF_vars(FinishRelease(r))

Spec == Init /\ [][Next]_vars /\ Fairness

WithinRunners == Used <= Runners

MergeGroupsLand == \A g \in Groups : <>(stage[g] = "landed")
ReleasesFinish == \A r \in Releases : <>(release[r] = "done")
MonitorsRun == \A m \in Monitors : monitor[m] = "waiting" ~> monitor[m] = "running"
PullRequestsRun == []<>(pulls > 0)
=============================================================================
