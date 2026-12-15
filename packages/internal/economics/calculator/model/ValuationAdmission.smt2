(set-logic QF_LIA)
(declare-const tariff Bool)
(declare-const found Bool)
(declare-const adjusted Bool)
(declare-const baseline Bool)
(declare-const quantity Int)
(declare-const divisor Int)
(declare-const hasLow Bool)
(declare-const hasHigh Bool)
(declare-const order Int)
(declare-const accepted Bool)
(declare-const start Int)
(declare-const expiry Int)
(declare-const badPrefix Bool)
(define-fun rejected () Int
 (ite (and @requested @unusable) 1
 (ite (and @requested @negative) 2
 (ite (and (not @requested) @orphan) 3
 (ite @nonpositive 4
 (ite @inverted 5 (ite @invalidPosting 6 0)))))))
(define-fun validRate () Bool
 (ite tariff (and found (not adjusted) (>= quantity 0)) (not baseline)))
(define-fun ordered () Bool (=> (and hasLow hasHigh) (<= order 0)))
(define-fun priced () Bool (and validRate (> divisor 0) ordered))
(define-fun grantError () Bool (or badPrefix @emptyGrant))
(assert (and (<= (- 1) order) (<= order 1) (<= 0 start) (<= 0 expiry)))
(check-sat)
(push)
(assert (not (and
 (= (= rejected 0) (and priced accepted))
 (= (= rejected 1) (and tariff (or (not found) adjusted)))
 (= (= rejected 2) (and tariff found (not adjusted) (< quantity 0)))
 (= (= rejected 3) (and (not tariff) baseline))
 (= (= rejected 4) (and validRate (<= divisor 0)))
 (= (= rejected 5) (and validRate (> divisor 0) (not ordered)))
 (= (= rejected 6) (and priced (not accepted)))
 (= (not grantError) (and (not badPrefix) (< start expiry))))))
(check-sat)
(pop)
