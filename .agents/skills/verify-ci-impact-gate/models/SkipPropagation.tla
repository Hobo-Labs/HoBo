--------------------------- MODULE SkipPropagation ---------------------------
CONSTANTS PartsStatusFunction, GateStatusFunction, GateAlways, GateReadsPlan, GateReadsParts, GateReadsDocker
VARIABLES event, below, groups, docker, report, runCancelled, out
vars == <<event, below, groups, docker, report, runCancelled, out>>

Jobs == {"top", "relayPlan", "plan", "relayParts", "parts", "relayDocker", "dockerLanes", "gate"}
Lanes == Jobs \ {"top", "gate"}
Results == {"success", "failure", "cancelled", "skipped"}

Ancestors == [
  top |-> {},
  relayPlan |-> {"top"},
  plan |-> {"relayPlan", "top"},
  relayParts |-> {"plan", "relayPlan", "top"},
  parts |-> {"relayParts", "plan", "relayPlan", "top"},
  relayDocker |-> {"plan", "relayPlan", "top"},
  dockerLanes |-> {"relayDocker", "plan", "relayPlan", "top"},
  gate |-> {"plan", "parts", "relayParts", "relayDocker", "dockerLanes", "relayPlan", "top"}
]

Mode == [
  top |-> "implicit",
  relayPlan |-> "notCancelled",
  plan |-> "notCancelled",
  relayParts |-> IF PartsStatusFunction THEN "notCancelled" ELSE "implicit",
  parts |-> "notCancelled",
  relayDocker |-> "notCancelled",
  dockerLanes |-> "notCancelled",
  gate |-> IF ~GateStatusFunction THEN "implicit" ELSE IF GateAlways THEN "always" ELSE "notCancelled"
]

Init ==
  /\ event \in {"stackPr", "mainPr", "mergeGroup", "push"}
  /\ below \in BOOLEAN
  /\ groups \in BOOLEAN
  /\ docker \in BOOLEAN
  /\ report \in BOOLEAN
  /\ runCancelled \in BOOLEAN
  /\ out \in [Jobs -> {"success", "failure", "cancelled"}]

StatusAllows(job, r) ==
  CASE Mode[job] = "implicit" -> \A a \in Ancestors[job] : r[a] = "success"
    [] Mode[job] = "notCancelled" -> ~runCancelled
    [] Mode[job] = "always" -> TRUE

Settle(job, r, guard) ==
  IF ~(StatusAllows(job, r) /\ guard) THEN "skipped"
  ELSE IF runCancelled THEN "cancelled"
  ELSE out[job]

R0 == [j \in Jobs |-> "skipped"]
R1 == [R0 EXCEPT !["top"] = Settle("top", R0, event = "stackPr")]
StackBelow == R1["top"] = "success" /\ below
R2 == [R1 EXCEPT !["relayPlan"] = Settle("relayPlan", R1, event # "push" /\ ~StackBelow)]
R3 == [R2 EXCEPT !["plan"] = Settle("plan", R2, R2["relayPlan"] = "success")]
SplitPlan == R3["plan"] = "success" /\ groups
R4 == [R3 EXCEPT !["relayParts"] = Settle("relayParts", R3, SplitPlan)]
R5 == [R4 EXCEPT !["parts"] = Settle("parts", R4, R4["relayParts"] = "success")]
DockerPlan == R3["plan"] = "success" /\ docker
R6 == [R5 EXCEPT !["relayDocker"] = Settle("relayDocker", R5, DockerPlan)]
R7 == [R6 EXCEPT !["dockerLanes"] = Settle("dockerLanes", R6, R6["relayDocker"] = "success")]
PlanReported == R3["plan"] = "success" /\ ~groups /\ ~docker /\ report
GatePasses ==
  /\ ~GateReadsPlan \/ R7["plan"] = "success"
  /\ IF SplitPlan THEN ~GateReadsParts \/ R7["parts"] = "success" ELSE TRUE
  /\ IF DockerPlan THEN ~GateReadsDocker \/ R7["dockerLanes"] = "success" ELSE TRUE
GateRuns == StatusAllows("gate", R7) /\ ~PlanReported /\ (event = "mergeGroup" \/ (event \in {"stackPr", "mainPr"} /\ ~runCancelled /\ ~StackBelow))
Result ==
  [R7 EXCEPT !["gate"] =
    IF ~GateRuns THEN "skipped"
    ELSE IF GatePasses THEN "success" ELSE "failure"]

GateRequired == event = "mergeGroup" \/ (event \in {"stackPr", "mainPr"} /\ ~runCancelled /\ ~StackBelow)
Deselected ==
  (IF groups THEN {} ELSE {"relayParts", "parts"}) \cup (IF docker THEN {} ELSE {"relayDocker", "dockerLanes"})
Selected == Lanes \ Deselected
SelectedWorkPassed == ~runCancelled /\ \A lane \in Selected : out[lane] = "success"

Spec == Init /\ [][UNCHANGED vars]_vars

TypeOK == Result \in [Jobs -> Results]
GateSound ==
  GateRequired =>
    IF PlanReported THEN SelectedWorkPassed
    ELSE Result["gate"] \in {"success", "failure"} /\ (Result["gate"] = "success" <=> SelectedWorkPassed)
MergeGroupSound == event = "mergeGroup" => GateSound
SupersededPullRequestQuiet == event \in {"stackPr", "mainPr"} /\ (StackBelow \/ runCancelled) => Result["gate"] = "skipped"
=============================================================================
