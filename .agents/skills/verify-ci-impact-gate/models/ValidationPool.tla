--------------------------- MODULE ValidationPool ---------------------------
CONSTANTS RequirePlan, RequireSuccess, RequireCoverage, RequireRevision, RequireRuntime
VARIABLES plan, worker, receipt, runtime, outcome
facts == <<plan, worker, receipt, runtime>>
vars == <<facts, outcome>>

Init ==
  /\ plan \in {"exact", "duplicate", "missing"}
  /\ worker \in {"passed", "failed", "skipped"}
  /\ receipt \in {"complete", "wrongSha", "partialSuite", "missingRivet"}
  /\ runtime \in BOOLEAN
  /\ outcome = "waiting"

Join ==
  /\ outcome = "waiting"
  /\ ~RequirePlan \/ plan = "exact"
  /\ ~RequireSuccess \/ worker = "passed"
  /\ ~RequireCoverage \/ receipt \notin {"partialSuite", "missingRivet"}
  /\ ~RequireRevision \/ receipt # "wrongSha"
  /\ outcome' = IF runtime \/ ~RequireRuntime THEN "checkpoint" ELSE "validated"
  /\ UNCHANGED facts

Spec == Init /\ [][Join \/ UNCHANGED vars]_vars
ExactAssignment == outcome # "waiting" => plan = "exact"
SuccessfulWorkers == outcome # "waiting" => worker = "passed"
CoveredSuites == outcome # "waiting" => receipt \notin {"partialSuite", "missingRivet"}
SameRevision == outcome # "waiting" => receipt # "wrongSha"
CompatibleCheckpoint == outcome = "checkpoint" => runtime
=============================================================================
