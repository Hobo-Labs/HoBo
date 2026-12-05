----------------------- MODULE YardBudgetDisclosure -----------------------
EXTENDS Naturals
VARIABLES phase, localProof, quote, policy, reservation, evaluation, source
vars == <<phase, localProof, quote, policy, reservation, evaluation, source>>
Init == /\ phase = "ready"
        /\ localProof \in BOOLEAN /\ quote \in BOOLEAN
        /\ policy \in BOOLEAN /\ reservation \in BOOLEAN
        /\ evaluation = "none" /\ source = "none"
IssueBudget == /\ phase = "ready" /\ quote /\ policy /\ reservation /\ ~localProof
               /\ phase' = "issued" /\ evaluation' = "evaluated" /\ source' = "budget"
               /\ UNCHANGED <<localProof, quote, policy, reservation>>
IssueLocal == /\ phase = "ready" /\ localProof /\ ~quote /\ ~policy /\ ~reservation
              /\ phase' = "issued" /\ evaluation' = "not-evaluated" /\ source' = "local-proof"
              /\ UNCHANGED <<localProof, quote, policy, reservation>>
Reject == /\ phase = "ready" /\ phase' = "rejected"
          /\ UNCHANGED <<localProof, quote, policy, reservation, evaluation, source>>
Spec == Init /\ [][IssueBudget \/ IssueLocal \/ Reject]_vars
TypeOK == /\ phase \in {"ready", "issued", "rejected"}
          /\ localProof \in BOOLEAN /\ quote \in BOOLEAN
          /\ policy \in BOOLEAN /\ reservation \in BOOLEAN
          /\ evaluation \in {"none", "evaluated", "not-evaluated"}
          /\ source \in {"none", "budget", "local-proof"}
DisclosureMatchesEvidence == phase = "issued" =>
    (source = "budget" /\ evaluation = "evaluated" /\ quote /\ policy /\ reservation /\ ~localProof) \/
    (source = "local-proof" /\ evaluation = "not-evaluated" /\ localProof /\ ~quote /\ ~policy /\ ~reservation)
WitnessBudget == ~(phase = "issued" /\ source = "budget")
WitnessLocal == ~(phase = "issued" /\ source = "local-proof")
WitnessConflictRejected == ~(phase = "rejected" /\ localProof /\ quote)
=============================================================================
