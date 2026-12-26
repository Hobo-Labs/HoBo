--------------------- MODULE StrictGithubAssignment ---------------------
VARIABLES scope, identity, groupLabels, unique, current, complete,
          parent, listed, hintMatches, confirmed, phase, accepted
evidence == <<scope, identity, groupLabels, unique, current, complete,
              parent, listed, hintMatches, confirmed>>
vars == <<evidence, phase, accepted>>
EvidenceOK == /\ scope \in BOOLEAN /\ identity \in BOOLEAN /\ groupLabels \in BOOLEAN
              /\ unique \in BOOLEAN /\ current \in BOOLEAN /\ complete \in BOOLEAN
              /\ parent \in {"running", "queued", "terminal"}
              /\ listed \in BOOLEAN /\ hintMatches \in BOOLEAN /\ confirmed \in BOOLEAN
Init == /\ EvidenceOK /\ phase = "observed" /\ accepted = FALSE
(* current requires a live job on both reads. confirmed also requires
   both commit IDs to match the run and explicit null conclusions. *)
Fallback == parent = "queued" \/ ~listed
Eligible == /\ scope /\ identity /\ groupLabels /\ unique /\ current /\ complete
            /\ parent # "terminal"
            /\ (~Fallback \/ (hintMatches /\ confirmed))
Verify == /\ phase = "observed" /\ phase' = "decided"
          /\ accepted' = Eligible /\ UNCHANGED evidence
Done == /\ phase = "decided" /\ UNCHANGED vars
Next == Verify \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Verify)
TypeOK == /\ EvidenceOK /\ phase \in {"observed", "decided"} /\ accepted \in BOOLEAN
TrustedScope == accepted => scope
MatchingIdentity == accepted => identity
MatchingGroupLabels == accepted => groupLabels
UniqueAssignment == accepted => unique
CurrentEvidence == accepted => current
CompleteScan == accepted => complete
LiveWorkflow == accepted => parent \in {"running", "queued"}
ConfirmedFallback == (accepted /\ (parent = "queued" \/ listed = FALSE)) =>
                     (hintMatches /\ confirmed)
DecisionProgress == <>(phase = "decided")
QueuedSiblingProgress == (scope /\ identity /\ groupLabels /\ unique /\ current /\ complete
                           /\ parent = "queued" /\ hintMatches /\ confirmed) => <>accepted
=============================================================================
