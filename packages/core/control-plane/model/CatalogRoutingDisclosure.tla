------------------------ MODULE CatalogRoutingDisclosure ------------------------
EXTENDS Naturals, FiniteSets
VARIABLES hosted, specificity, priority, prices, known, phase, winner, budget, ordering, globalClaim
vars == <<hosted, specificity, priority, prices, known, phase, winner, budget, ordering, globalClaim>>
Candidates == {"a", "b"}
Init == /\ hosted \in BOOLEAN
        /\ specificity \in [Candidates -> 0..1]
        /\ priority \in [Candidates -> 0..1]
        /\ prices \in [Candidates -> 0..1]
        /\ known \in SUBSET Candidates
        /\ (hosted => known = Candidates)
        /\ phase = "pending" /\ winner = "none" /\ budget = "pending"
        /\ ordering = "pending" /\ globalClaim = FALSE
Before(a, b) == \/ specificity[a] > specificity[b]
                \/ /\ specificity[a] = specificity[b] /\ priority[a] > priority[b]
                \/ /\ specificity[a] = specificity[b] /\ priority[a] = priority[b]
                   /\ \/ /\ a \in known /\ b \notin known
                      \/ /\ a \in known /\ b \in known /\ prices[a] < prices[b]
                      \/ /\ (a \in known) = (b \in known)
                         /\ (a \notin known \/ prices[a] = prices[b]) /\ a = "a"
Select == /\ phase = "pending"
          /\ phase' = "done" /\ winner' = IF Before("a", "b") THEN "a" ELSE "b"
          /\ budget' = IF hosted THEN "evaluated" ELSE "not-evaluated"
          /\ ordering' = "specificity-priority-price" /\ globalClaim' = FALSE
          /\ UNCHANGED <<hosted, specificity, priority, prices, known>>
Next == Select
Spec == Init /\ [][Next]_vars
TypeOK == /\ hosted \in BOOLEAN /\ specificity \in [Candidates -> 0..1]
          /\ priority \in [Candidates -> 0..1] /\ prices \in [Candidates -> 0..1]
          /\ known \subseteq Candidates /\ phase \in {"pending", "done"}
          /\ winner \in Candidates \cup {"none"}
          /\ budget \in {"pending", "evaluated", "not-evaluated"}
          /\ ordering \in {"pending", "specificity-priority-price", "price-first"}
          /\ globalClaim \in BOOLEAN
BudgetDisclosure == phase = "done" => (budget = "evaluated") = hosted
OrderingDisclosure == phase = "done" => ordering = "specificity-priority-price"
SelectionCorrect == phase = "done" => winner = IF Before("a", "b") THEN "a" ELSE "b"
GlobalClaimSound == phase = "done" /\ globalClaim =>
                    /\ known = Candidates
                    /\ prices[winner] <= prices[IF winner = "a" THEN "b" ELSE "a"]
WitnessSpecificityBeatsPrice == ~(phase = "done" /\ winner = "a" /\ known = Candidates /\ specificity["a"] > specificity["b"] /\ prices["a"] > prices["b"])
WitnessPriorityBeatsPrice == ~(phase = "done" /\ winner = "a" /\ known = Candidates /\ specificity["a"] = specificity["b"] /\ priority["a"] > priority["b"] /\ prices["a"] > prices["b"])
WitnessUnpriced == ~(phase = "done" /\ ~hosted /\ known # Candidates)
WitnessUnpricedWinner == ~(phase = "done" /\ ~hosted /\ winner = "a" /\ "a" \notin known /\ "b" \in known)
WitnessBudgeted == ~(phase = "done" /\ hosted)
=============================================================================
