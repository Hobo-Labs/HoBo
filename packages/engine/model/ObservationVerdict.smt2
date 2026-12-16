(declare-const networkError Bool)
(declare-const pricingError Bool)
(declare-const quoteError Bool)
(define-fun runtime () Int
 (ite @invalid 1
 (ite networkError 2
 (ite pricingError 3
 (ite (or @time mismatch) 4
 (ite (and hasBudget (distinct (compare aligned cap) 0)) 5
 (ite @missing 6 (ite quoteError 7 0))))))))
(define-fun replay () Int
 (ite (and safeRevision (> revision 0) safeExpiry)
  (ite networkError 2
  (ite pricingError 3
  (ite (or (distinct quoteTime seenAt) (not sameCurrency)) 4
  (ite (and hasBudget (distinct (* amount 1000000) (* micros @decimal))) 5
  (ite (distinct offers resources) 6 (ite quoteError 7 0))))))
  1))
(push)
(assert (or (distinct runtime replay)
 (distinct (= runtime 0) (and accepted (not networkError) (not pricingError) (not quoteError)))))
(check-sat)
(pop)
