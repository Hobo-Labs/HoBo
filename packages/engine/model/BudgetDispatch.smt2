(define-fun ready () Bool
 (and (not staleInput) (= visits exact) live encodable
  (=> writer (and fleet fencing)) (=> fleet (and single pathsNamed admitted))))
(define-fun noWorse () Bool (<= (value chosen) (value rival)))
(assert admittedBefore)
(push)
(assert (not (and
 found noWorse
 (= reserve ready)
 (= dispatch (and ready accepted fresh))
 (= applied (and ready accepted fresh committed returned matchesRevision matchesEvidence (= result 1)))
 (=> (and reserved (not fresh) committed) (and settled (not dispatch)))
 (=> (or staleInput (< visits exact)) (not reserve)))))
(check-sat)(pop)
(push)(assert (and (< previousBudget currentBudget) writer applied (< (value chosen) (value rival))))(check-sat)(pop)
(push)(assert (and (< previousBudget currentBudget) (< visits exact) live fresh accepted (not reserve)))(check-sat)(pop)
(push)(assert (and live fresh writer fleet (not fencing) optimal (not reserve)))(check-sat)(pop)
(push)(assert (and ready accepted (not fresh) committed settled (not dispatch)))(check-sat)(pop)
(push)(assert (and ready accepted fresh returned (= result 1) (not matchesEvidence) (not applied)))(check-sat)(pop)
(push)(assert (and ready (not accepted) fresh (not dispatch)))(check-sat)(pop)
(push)(assert (and ready accepted fresh returned matchesRevision matchesEvidence committed submitted (not settled)))(check-sat)(pop)
