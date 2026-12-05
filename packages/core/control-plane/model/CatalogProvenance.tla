----------------------- MODULE CatalogProvenance -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fields
VARIABLES phase, factPresent, factFields, estimateFields, selected,
          factProof, estimateProof, providerProof, zeroVerified
vars == <<phase, factPresent, factFields, estimateFields, selected,
          factProof, estimateProof, providerProof, zeroVerified>>
Init == /\ phase = "ready"
        /\ factPresent \in BOOLEAN
        /\ factFields \in SUBSET Fields /\ estimateFields \in SUBSET Fields
        /\ factProof \in BOOLEAN /\ estimateProof \in BOOLEAN /\ providerProof \in BOOLEAN
        /\ zeroVerified = FALSE
        /\ selected = [f \in Fields |-> "none"]
Select == /\ phase = "ready" /\ phase' = "selected"
          /\ selected' = [f \in Fields |->
               IF factPresent
               THEN IF f \in factFields THEN "fact" ELSE "none"
               ELSE IF f \in estimateFields THEN "estimate" ELSE "none"]
          /\ zeroVerified' = IF factPresent
                 THEN factProof /\ factFields = Fields
                 ELSE estimateProof /\ estimateFields = Fields
          /\ UNCHANGED <<factPresent, factFields, estimateFields,
                         factProof, estimateProof, providerProof>>
Spec == Init /\ [][Select]_vars
TypeOK == /\ phase \in {"ready", "selected"}
          /\ factPresent \in BOOLEAN
          /\ factFields \in SUBSET Fields /\ estimateFields \in SUBSET Fields
          /\ selected \in [Fields -> {"none", "fact", "estimate"}]
          /\ factProof \in BOOLEAN /\ estimateProof \in BOOLEAN
          /\ providerProof \in BOOLEAN /\ zeroVerified \in BOOLEAN
NoMixedEvidence == phase = "selected" /\ factPresent =>
                   \A f \in Fields : selected[f] \in {"fact", "none"}
IncompleteFactUnknown == phase = "selected" /\ factPresent /\ factFields # Fields =>
                         \E f \in Fields : selected[f] = "none"
EstimateOnlyWhenNoFact == phase = "selected" /\ ~factPresent =>
                          \A f \in Fields : selected[f] \in {"estimate", "none"}
ScopedZero == phase = "selected" /\ zeroVerified =>
              IF factPresent THEN factProof /\ factFields = Fields
              ELSE estimateProof /\ estimateFields = Fields
WitnessZero == ~(phase = "selected" /\ zeroVerified)
WitnessCompleteFact == ~(phase = "selected" /\ factPresent /\ factFields = Fields)
WitnessPartialFact == ~(phase = "selected" /\ factPresent /\ factFields # Fields)
WitnessEstimate == ~(phase = "selected" /\ ~factPresent /\ estimateFields = Fields)
=============================================================================
