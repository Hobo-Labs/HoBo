(define-fun attemptedReservation () Bool (and sentInitial reserve))
@contract
(push)
(assert (not (and provedPrice boundScore
 (=> attemptedReservation
  (and wire_expected optimalIssue (= fundingCost offer_evidenceCash)
   (= wire_quoteTime observed) (= wire_resources offer_offerCount)
   (= (to_real wire_bill) referenceBill) (= wire_bill selected_eventBill)
   (=> wire_hasBudget (<= (* selected_eventBill @places) (* wire_amount 1000000)))))
 (=> handoff
  (and attemptedReservation (= wire_revision (rev savedRow)) (= wire_seenAt (stamp savedRow))
   (= (token savedRow) evidence) (= (phase savedRow) 2))))))
(check-sat)(pop)
(push)
(assert (and handoff (not accepted) (not called) wire_hasBudget resourceUsed (> fundingCost 0)
 (= wire_amount @places) (= wire_micros 1000000) (= coefficient 1) (= wire_revision 9007199254740991) (= selected_eventBill wire_micros)))
(check-sat)(pop)
(pop)
