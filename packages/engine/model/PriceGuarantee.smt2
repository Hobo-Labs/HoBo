(define-fun priceGuarantee (
 (called Bool) (revision Int) (observed Int)
 (wire_revision Int) (wire_quoteTime Int) (wire_seenAt Int)
 (wire_hasBudget Bool) (wire_amount Int) (unitFactor Int)
 (referenceBill Real) (selected_eventBill Int) (ceilingMicros Int)
 (offer_replayReceipt Bool) (fundingCost Real) (offer_evidenceCash Real)
 (selected_mass Int) (selected_weight Int) (selected_fixed Int) (selected_variablePaid Int)
 (objective Int) (winnerFeasible Bool) (rivalFeasible Bool)
 (selectedCost Int) (selectedPeak Int) (selectedRisk Int)
 (rivalCost Int) (rivalPeak Int) (rivalRisk Int)) Bool
 (=> called
  (and (= wire_revision revision) (= wire_quoteTime observed) (= wire_seenAt observed)
   (= referenceBill (to_real selected_eventBill)) (<= 0 selected_eventBill ceilingMicros)
   (> unitFactor 0)
   (=> wire_hasBudget (= (* wire_amount 1000000) (* ceilingMicros unitFactor)))
   offer_replayReceipt (= fundingCost offer_evidenceCash)
   (<= 0 selected_mass 10000) (<= 0 selected_weight 10000)
   (>= selected_fixed 0) (>= selected_variablePaid 0)
   (= (+ selected_mass selected_weight) 10000)
   (= selectedCost (+ selected_variablePaid (* selected_mass selected_fixed) (* selected_weight selected_eventBill)))
   winnerFeasible (<= 0 objective 2)
   (=> rivalFeasible
    (ite (= objective 0) (<= selectedCost rivalCost)
     (ite (= objective 1) (<= selectedPeak rivalPeak) (<= selectedRisk rivalRisk)))))))
