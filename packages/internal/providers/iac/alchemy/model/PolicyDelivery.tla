---- MODULE PolicyDelivery ----
EXTENDS Naturals, Sequences
CONSTANTS Last, MaxFailures, MaxCrashes
VARIABLES committed, staged, lane, running, answered, enforced, up, failures, crashes
vars == <<committed, staged, lane, running, answered, enforced, up, failures, crashes>>

Versions == 1..Last
Pending(version) == \E row \in staged : row <= version
Reported(version) == IF Pending(version) THEN "DeliveryPending" ELSE "Delivered"
RECURSIVE Rows(_)
Rows(rows) ==
  IF rows = {} THEN <<>>
  ELSE LET first == CHOOSE row \in rows : \A other \in rows : row <= other
       IN <<first>> \o Rows(rows \ {first})

Init ==
  /\ committed = 0 /\ staged = {} /\ lane = <<>> /\ running = 0 /\ answered = FALSE
  /\ enforced = <<>> /\ up = TRUE /\ failures = 0 /\ crashes = 0

Commit ==
  /\ up /\ committed < Last
  /\ committed' = committed + 1
  /\ staged' = staged \cup {committed + 1}
  /\ lane' = Append(lane, committed + 1)
  /\ UNCHANGED <<running, answered, enforced, up, failures, crashes>>

Start ==
  /\ up /\ running = 0 /\ lane # <<>>
  /\ running' = Head(lane)
  /\ UNCHANGED <<committed, staged, lane, answered, enforced, up, failures, crashes>>

Fail ==
  /\ up /\ running # 0 /\ ~answered /\ failures < MaxFailures
  /\ failures' = failures + 1
  /\ running' = 0
  /\ lane' = lane
  /\ staged' = staged
  /\ UNCHANGED <<committed, answered, enforced, up, crashes>>

Enforce ==
  /\ up /\ running # 0 /\ ~answered
  /\ enforced' = Append(enforced, running)
  /\ answered' = TRUE
  /\ UNCHANGED <<committed, staged, lane, running, up, failures, crashes>>

Drop ==
  /\ up /\ running # 0 /\ answered
  /\ staged' = staged \ {running}
  /\ lane' = Tail(lane)
  /\ running' = 0 /\ answered' = FALSE
  /\ UNCHANGED <<committed, enforced, up, failures, crashes>>

Crash ==
  /\ up /\ crashes < MaxCrashes
  /\ up' = FALSE /\ crashes' = crashes + 1
  /\ lane' = <<>> /\ running' = 0 /\ answered' = FALSE
  /\ UNCHANGED <<committed, staged, enforced, failures>>

Boot ==
  /\ ~up /\ up' = TRUE
  /\ lane' = Rows(staged)
  /\ UNCHANGED <<committed, staged, running, answered, enforced, failures, crashes>>

Next == Commit \/ Start \/ Fail \/ Enforce \/ Drop \/ Crash \/ Boot
Work == Start \/ Enforce \/ Drop \/ Boot
Spec == Init /\ [][Next]_vars /\ WF_vars(Work)

Reached(version) == \E i \in DOMAIN enforced : enforced[i] = version

DeliveredIsEnforced ==
  \A version \in 1..committed :
    Reported(version) = "Delivered" => \A earlier \in 1..version : Reached(earlier)
LaterCommitWins ==
  \A i, j \in DOMAIN enforced : i < j => enforced[i] <= enforced[j]
StagedRowsHaveALane ==
  up => \A row \in staged : \E i \in DOMAIN lane : lane[i] = row
EveryCommitArrives ==
  \A version \in Versions : (committed >= version) ~> Reached(version)

CommitWaitsForDelivery == committed > 1 => ~Pending(1)
NoRepeat == \A i, j \in DOMAIN enforced : i # j => enforced[i] # enforced[j]
====
