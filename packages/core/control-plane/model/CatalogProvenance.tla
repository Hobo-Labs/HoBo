----------------------- MODULE CatalogProvenance -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fields
VARIABLES phase, factPresent, factFields, estimateFields, selected,
          factProof, estimateProof, providerProof, zeroVerified, duplicate
vars == <<phase, factPresent, factFields, estimateFields, selected,
          factProof, estimateProof, providerProof, zeroVerified, duplicate>>
Init == /\ phase = "ready"
        /\ factPresent \in BOOLEAN
        /\ factFields \in SUBSET Fields /\ estimateFields \in SUBSET Fields
        /\ factProof \in BOOLEAN /\ estimateProof \in BOOLEAN /\ providerProof \in BOOLEAN
        /\ duplicate \in BOOLEAN /\ (duplicate => factPresent)
        /\ zeroVerified = FALSE
        /\ selected = [f \in Fields |-> "none"]
Select == /\ phase = "ready" /\ ~duplicate /\ phase' = "selected"
          /\ selected' = [f \in Fields |->
               IF factPresent
               THEN IF f \in factFields THEN "fact" ELSE "none"
               ELSE IF f \in estimateFields THEN "estimate" ELSE "none"]
          /\ zeroVerified' = IF factPresent
                 THEN factProof /\ factFields = Fields
                 ELSE estimateProof /\ estimateFields = Fields
          /\ UNCHANGED <<factPresent, factFields, estimateFields,
                         factProof, estimateProof, providerProof, duplicate>>
RejectAmbiguous == /\ phase = "ready" /\ duplicate /\ phase' = "rejected"
                   /\ UNCHANGED <<factPresent, factFields, estimateFields, selected,
                                  factProof, estimateProof, providerProof, zeroVerified, duplicate>>
Spec == Init /\ [][Select \/ RejectAmbiguous]_vars
TypeOK == /\ phase \in {"ready", "selected", "rejected"}
          /\ factPresent \in BOOLEAN
          /\ factFields \in SUBSET Fields /\ estimateFields \in SUBSET Fields
          /\ selected \in [Fields -> {"none", "fact", "estimate"}]
          /\ factProof \in BOOLEAN /\ estimateProof \in BOOLEAN
          /\ providerProof \in BOOLEAN /\ zeroVerified \in BOOLEAN
          /\ duplicate \in BOOLEAN
NoMixedEvidence == phase = "selected" /\ factPresent =>
                   \A f \in Fields : selected[f] \in {"fact", "none"}
IncompleteFactUnknown == phase = "selected" /\ factPresent /\ factFields # Fields =>
                         \E f \in Fields : selected[f] = "none"
EstimateOnlyWhenNoFact == phase = "selected" /\ ~factPresent =>
                          \A f \in Fields : selected[f] \in {"estimate", "none"}
NoAmbiguousSelection == phase = "selected" => ~duplicate
WitnessAmbiguous == ~(phase = "rejected" /\ duplicate)
ScopedZero == phase = "selected" /\ zeroVerified =>
              IF factPresent THEN factProof /\ factFields = Fields
              ELSE estimateProof /\ estimateFields = Fields
WitnessZero == ~(phase = "selected" /\ zeroVerified)
WitnessCompleteFact == ~(phase = "selected" /\ factPresent /\ factFields = Fields)
WitnessPartialFact == ~(phase = "selected" /\ factPresent /\ factFields # Fields)
WitnessEstimate == ~(phase = "selected" /\ ~factPresent /\ estimateFields = Fields)
=============================================================================
