------------------------------- MODULE ReleaseStage -------------------------------
EXTENDS FiniteSets

CONSTANTS KeepAffectedCandidate, KeepHarnessManual, RequireScheduledQualification,
          BindReleaseRevision, RequireCandidatePass, RequireAllReports, PreserveLegacyConclusion
VARIABLES stage, trigger, qualified, affected, matches, selected, passed, send, outcome
vars == <<stage, trigger, qualified, affected, matches, selected, passed, send, outcome>>

Harness == {"ceremony", "workflow-fixtures", "models", "mutation"}
Candidate == {"release-candidate"}
Suites == Harness \cup Candidate
Names == {"image", "fabric", "secrets", "signing", "cold-loop"}
ReleaseTriggers == {"schedule", "push", "authorized"}
ProductionEligible == trigger = "authorized" \/ (trigger = "schedule" /\ qualified)

Init ==
  /\ stage \in {"manual", "integration", "production"}
  /\ trigger \in IF stage = "production" THEN ReleaseTriggers ELSE {"direct"}
  /\ qualified \in IF stage = "production" THEN BOOLEAN ELSE {FALSE}
  /\ affected \in IF stage = "integration" THEN BOOLEAN ELSE {TRUE}
  /\ matches \in IF stage = "production" THEN BOOLEAN ELSE {TRUE}
  /\ selected = {}
  /\ passed = {}
  /\ send = [name \in Names |-> "pending"]
  /\ outcome = "planning"

Plan ==
  /\ outcome = "planning"
  /\ stage # "production" \/ ProductionEligible \/ ~RequireScheduledQualification
  /\ selected' = CASE stage = "manual" -> Harness
                   [] stage = "production" -> IF KeepHarnessManual THEN Candidate ELSE Suites
                   [] OTHER -> IF ~affected THEN {}
                               ELSE IF ~KeepAffectedCandidate THEN {}
                               ELSE IF KeepHarnessManual THEN Candidate ELSE Suites
  /\ outcome' = "running"
  /\ UNCHANGED <<stage, trigger, qualified, affected, matches, passed, send>>

Pass(suite) ==
  /\ outcome = "running"
  /\ suite \in selected \ passed
  /\ stage # "production" \/ matches \/ ~BindReleaseRevision
  /\ passed' = passed \cup {suite}
  /\ UNCHANGED <<stage, trigger, qualified, affected, matches, selected, send, outcome>>

Send(name, result) ==
  /\ outcome = "running" /\ stage = "integration"
  /\ send[name] = "pending"
  /\ send' = [send EXCEPT ![name] = result]
  /\ UNCHANGED <<stage, trigger, qualified, affected, matches, selected, passed, outcome>>

Report(name) ==
  IF send[name] # "ok" THEN "unavailable"
  ELSE IF name = "cold-loop" /\ ~PreserveLegacyConclusion THEN "skipped"
  ELSE "success"

Succeed ==
  /\ outcome = "running"
  /\ CASE stage = "production" -> Candidate \subseteq passed \/ ~RequireCandidatePass
       [] stage = "integration" -> selected \subseteq passed /\
              (~RequireAllReports \/ \A name \in Names : send[name] = "ok")
       [] OTHER -> selected \subseteq passed
  /\ outcome' = "success"
  /\ UNCHANGED <<stage, trigger, qualified, affected, matches, selected, passed, send>>

Next == Plan \/ (\E suite \in Suites : Pass(suite)) \/ Succeed \/
        (\E name \in Names, result \in {"ok", "error"} : Send(name, result))
Spec == Init /\ [][Next]_vars

AffectedCandidate == stage = "integration" /\ affected /\ outcome # "planning" => Candidate \subseteq selected
ManualIsolation == stage # "manual" => selected \cap Harness = {}
ProductionAdmission == stage = "production" /\ outcome # "planning" => ProductionEligible
CandidateRevision == stage = "production" /\ passed # {} => matches
CandidateRequired == stage = "production" /\ outcome = "success" => Candidate \subseteq passed
ReportCompletion == stage = "integration" /\ outcome = "success" => \A name \in Names : send[name] = "ok"
QueueAdmission == stage = "integration" /\ outcome = "success" => \A name \in Names : Report(name) = "success"
====================================================================================
