----------------------- MODULE CatalogProvenance -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fields
VARIABLES phase, factPresent, factFields, estimateFields, selected
vars == <<phase, factPresent, factFields, estimateFields, selected>>
Init == /\ phase = "ready"
        /\ factPresent \in BOOLEAN
        /\ factFields \in SUBSET Fields /\ estimateFields \in SUBSET Fields
        /\ selected = [f \in Fields |-> "none"]
Select == /\ phase = "ready" /\ phase' = "selected"
          /\ selected' = [f \in Fields |->
               IF factPresent
               THEN IF f \in factFields THEN "fact" ELSE "none"
               ELSE IF f \in estimateFields THEN "estimate" ELSE "none"]
          /\ UNCHANGED <<factPresent, factFields, estimateFields>>
Spec == Init /\ [][Select]_vars
TypeOK == /\ phase \in {"ready", "selected"}
          /\ factPresent \in BOOLEAN
          /\ factFields \in SUBSET Fields /\ estimateFields \in SUBSET Fields
          /\ selected \in [Fields -> {"none", "fact", "estimate"}]
NoMixedEvidence == phase = "selected" /\ factPresent =>
                   \A f \in Fields : selected[f] \in {"fact", "none"}
IncompleteFactUnknown == phase = "selected" /\ factPresent /\ factFields # Fields =>
                         \E f \in Fields : selected[f] = "none"
EstimateOnlyWhenNoFact == phase = "selected" /\ ~factPresent =>
                          \A f \in Fields : selected[f] \in {"estimate", "none"}
WitnessCompleteFact == ~(phase = "selected" /\ factPresent /\ factFields = Fields)
WitnessPartialFact == ~(phase = "selected" /\ factPresent /\ factFields # Fields)
WitnessEstimate == ~(phase = "selected" /\ ~factPresent /\ estimateFields = Fields)
=============================================================================
