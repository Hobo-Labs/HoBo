(define-fun validPayloads () Bool
 (and (not badNetworkShape) (not badNetworkJson) validNetworkSchema
  (not badPricingShape) (not badPricingJson) validPricingSchema))
(define-fun allChecks () Bool
 (and validPayloads observationPassed comparisonReturned (= quote_batch 0)
  (= previousError 0) (= semanticError 0) (= laterError 0)))
(push)
(assert (not (and
 (= entered allChecks)
 (=> (not validPayloads)
  (and preempt rejected (not firstRead) (not secondRead) (not sentInitial)
   (not called) (not settleAttempt) (= endRow journal_prior)))
 (=> (or called sentInitial firstRead settleAttempt) allChecks))))
(check-sat)(pop)
(push)(assert (and badNetworkJson validNetworkSchema pricingParsed rejected))(check-sat)(pop)
(push)(assert (and (not badNetworkJson) (not validNetworkSchema) pricingParsed rejected))(check-sat)(pop)
(push)(assert (and networkParsed badPricingJson validPricingSchema rejected))(check-sat)(pop)
(push)(assert (and networkParsed (not badPricingJson) (not validPricingSchema) rejected))(check-sat)(pop)
(push)(assert (and badNetworkShape (not badNetworkJson) validNetworkSchema pricingParsed rejected))(check-sat)(pop)
(push)(assert (and networkParsed badPricingShape (not badPricingJson) validPricingSchema rejected))(check-sat)(pop)
(push)(assert (and validPayloads (not observationPassed) preempt))(check-sat)(pop)
(push)(assert (and validPayloads quoted (> routeError 0) preempt))(check-sat)(pop)
(push)(assert (and validPayloads called))(check-sat)(pop)
