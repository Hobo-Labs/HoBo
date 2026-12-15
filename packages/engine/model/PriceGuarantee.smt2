(define-fun priceGuarantee (
 (called Bool) (revision Int) (observed Int)
 (wire_revision Int) (wire_quoteTime Int) (wire_seenAt Int)
 (wire_hasBudget Bool) (wire_amount Int) (unitFactor Int)
 (referenceBill Real) (selected_eventBill Int) (ceilingMicros Int)
 (offer_replayReceipt Bool) (fundingCost Real) (offer_evidenceCash Real)
 (objective Int) (winnerFeasible Bool) (rivalFeasible Bool)
 (selectedCost Int) (selectedPeak Int) (selectedRisk Int)
 (rivalCost Int) (rivalPeak Int) (rivalRisk Int)) Bool
 (=> called
  (and (= wire_revision revision) (= wire_quoteTime observed) (= wire_seenAt observed)
   (= referenceBill (to_real selected_eventBill)) (<= 0 selected_eventBill ceilingMicros)
   (> unitFactor 0)
   (=> wire_hasBudget (= (* wire_amount 1000000) (* ceilingMicros unitFactor)))
   offer_replayReceipt (= fundingCost offer_evidenceCash)
   winnerFeasible (<= 0 objective 2)
   (=> rivalFeasible
    (ite (= objective 0) (<= selectedCost rivalCost)
     (ite (= objective 1) (<= selectedPeak rivalPeak) (<= selectedRisk rivalRisk)))))))
