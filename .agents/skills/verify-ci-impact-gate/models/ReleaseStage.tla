------------------------------- MODULE ReleaseStage -------------------------------
EXTENDS FiniteSets

CONSTANTS KeepDevelopmentCoverage, IsolateReleaseStage, BindReleaseRevision,
          RequireCandidatePass, RequireAllReports
VARIABLES stage, affected, matches, selected, passed, send, outcome
vars == <<stage, affected, matches, selected, passed, send, outcome>>

Development == {"ceremony"}
Candidate == {"release-candidate"}
Suites == Development \cup Candidate
Names == {"image", "fabric", "secrets", "signing", "cold-loop"}

Init ==
  /\ stage \in {"development", "release"}
  /\ affected \in BOOLEAN
  /\ matches \in BOOLEAN
  /\ selected = {}
  /\ passed = {}
  /\ send = [name \in Names |-> "pending"]
  /\ outcome = "planning"

Plan ==
  /\ outcome = "planning"
  /\ selected' = IF stage = "release"
                 THEN IF IsolateReleaseStage THEN Candidate ELSE Suites
                 ELSE IF ~affected THEN {}
                      ELSE IF KeepDevelopmentCoverage THEN Suites ELSE Candidate
  /\ outcome' = "running"
  /\ UNCHANGED <<stage, affected, matches, passed, send>>

Pass(suite) ==
  /\ outcome = "running"
  /\ suite \in selected \ passed
  /\ stage = "development" \/ matches \/ ~BindReleaseRevision
  /\ passed' = passed \cup {suite}
  /\ UNCHANGED <<stage, affected, matches, selected, send, outcome>>

Send(name, result) ==
  /\ outcome = "running" /\ stage = "development"
  /\ send[name] = "pending"
  /\ send' = [send EXCEPT ![name] = result]
  /\ UNCHANGED <<stage, affected, matches, selected, passed, outcome>>

Succeed ==
  /\ outcome = "running"
  /\ IF stage = "release" THEN (Candidate \subseteq passed \/ ~RequireCandidatePass)
     ELSE selected \subseteq passed /\ (~RequireAllReports \/ \A name \in Names : send[name] = "ok")
  /\ outcome' = "success"
  /\ UNCHANGED <<stage, affected, matches, selected, passed, send>>

Next == Plan \/ (\E suite \in Suites : Pass(suite)) \/ Succeed \/
        (\E name \in Names, result \in {"ok", "error"} : Send(name, result))
Spec == Init /\ [][Next]_vars

DevelopmentCoverage == stage = "development" /\ affected /\ outcome # "planning" => selected = Suites
ReleaseIsolation == stage = "release" => selected \subseteq Candidate
CandidateRevision == stage = "release" /\ passed # {} => matches
CandidateRequired == stage = "release" /\ outcome = "success" => Candidate \subseteq passed
ReportCompletion == stage = "development" /\ outcome = "success" => \A name \in Names : send[name] = "ok"
====================================================================================
