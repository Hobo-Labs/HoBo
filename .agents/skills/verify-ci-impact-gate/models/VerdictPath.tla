---------------------------- MODULE VerdictPath ----------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS StopSiblings, SkipKnownVerdict, IgnoreStoppedSiblings
VARIABLES shard, probe, retry, gate, others
vars == <<shard, probe, retry, gate, others>>

Shards == 1..3
Slots == 2

Waiting == {"queued"}
Settled == {"passed", "failed", "lost", "stopped"}
JobStates == {"idle", "queued", "running", "skipped"}

Broken == \E s \in Shards : shard[s] \in {"failed", "lost"}
Doomed == \E s \in Shards : shard[s] = "failed"
ShardsSettled == \A s \in Shards : shard[s] \in Settled
AllPassed == \A s \in Shards : shard[s] = "passed"

Held ==
  others + Cardinality({s \in Shards : shard[s] = "running"})
  + (IF probe = "running" THEN 1 ELSE 0)
  + (IF retry = "running" THEN 1 ELSE 0)
  + (IF gate = "running" THEN 1 ELSE 0)
SlotFree == Held < Slots

ProbeAllowsRetry ==
  /\ \E s \in Shards : shard[s] = "lost"
  /\ \A s \in Shards :
       \/ shard[s] \in {"passed", "lost"}
       \/ shard[s] = "stopped" /\ IgnoreStoppedSiblings

Init ==
  /\ shard = [s \in Shards |-> "queued"]
  /\ probe = "idle"
  /\ retry = "idle"
  /\ gate = "idle"
  /\ others = Slots

OtherStarts == SlotFree /\ others' = others + 1 /\ UNCHANGED <<shard, probe, retry, gate>>
OtherEnds == others > 0 /\ others' = others - 1 /\ UNCHANGED <<shard, probe, retry, gate>>

StartShard(s) ==
  /\ shard[s] = "queued" /\ SlotFree
  /\ shard' = [shard EXCEPT ![s] = "running"]
  /\ UNCHANGED <<probe, retry, gate, others>>
EndShard(s) ==
  /\ shard[s] = "running"
  /\ \E result \in {"passed", "failed", "lost"} :
       shard' = [t \in Shards |->
         IF t = s THEN result
         ELSE IF StopSiblings /\ result # "passed" /\ shard[t] \in {"queued", "running"} THEN "stopped"
         ELSE shard[t]]
  /\ UNCHANGED <<probe, retry, gate, others>>

PlanProbe ==
  /\ ShardsSettled /\ probe = "idle"
  /\ probe' = IF Broken /\ ~(SkipKnownVerdict /\ Doomed) THEN "queued" ELSE "skipped"
  /\ UNCHANGED <<shard, retry, gate, others>>
StartProbe == probe = "queued" /\ SlotFree /\ probe' = "running" /\ UNCHANGED <<shard, retry, gate, others>>
EndProbe ==
  /\ probe = "running"
  /\ probe' = IF ProbeAllowsRetry THEN "retry" ELSE "stop"
  /\ UNCHANGED <<shard, retry, gate, others>>

PlanRetry ==
  /\ probe \in {"skipped", "retry", "stop"} /\ retry = "idle"
  /\ retry' = IF probe = "retry" THEN "queued" ELSE "skipped"
  /\ UNCHANGED <<shard, probe, gate, others>>
StartRetry == retry = "queued" /\ SlotFree /\ retry' = "running" /\ UNCHANGED <<shard, probe, gate, others>>
EndRetry == retry = "running" /\ retry' \in {"passed", "failed"} /\ UNCHANGED <<shard, probe, gate, others>>

PlanGate ==
  /\ retry \in {"skipped", "passed", "failed"} /\ gate = "idle"
  /\ gate' = "queued"
  /\ UNCHANGED <<shard, probe, retry, others>>
StartGate == gate = "queued" /\ SlotFree /\ gate' = "running" /\ UNCHANGED <<shard, probe, retry, others>>
EndGate ==
  /\ gate = "running"
  /\ gate' = IF AllPassed \/ retry = "passed" THEN "passed" ELSE "failed"
  /\ UNCHANGED <<shard, probe, retry, others>>

Next ==
  \/ OtherStarts \/ OtherEnds
  \/ \E s \in Shards : StartShard(s) \/ EndShard(s)
  \/ PlanProbe \/ StartProbe \/ EndProbe
  \/ PlanRetry \/ StartRetry \/ EndRetry
  \/ PlanGate \/ StartGate \/ EndGate

Fairness ==
  /\ WF_vars(OtherEnds)
  /\ \A s \in Shards : WF_vars(EndShard(s))
  /\ WF_vars(PlanProbe) /\ WF_vars(EndProbe)
  /\ WF_vars(PlanRetry) /\ WF_vars(EndRetry)
  /\ WF_vars(PlanGate) /\ SF_vars(StartGate) /\ WF_vars(EndGate)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ shard \in [Shards -> Waiting \cup {"running"} \cup Settled]
  /\ probe \in JobStates \cup {"retry", "stop"}
  /\ retry \in JobStates \cup {"passed", "failed"}
  /\ gate \in {"idle", "queued", "running", "passed", "failed"}
  /\ others \in 0..Slots
WithinSlots == Held <= Slots
FailedGroupNeverPasses == Doomed => gate # "passed"
LostRunnerIsRetried == probe = "stop" => Doomed
KnownFailureNeedsOnlyTheGate ==
  Doomed => /\ \A s \in Shards : shard[s] # "queued"
            /\ probe \notin {"queued", "running"}
            /\ retry \notin {"queued", "running"}
KnownFailureIsReported == Doomed ~> gate = "failed"
=============================================================================
