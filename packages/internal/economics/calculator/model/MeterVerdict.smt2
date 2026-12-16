@meter
@quantize
(declare-const prior Int)
(assert (and (>= prior 0) (fits raw places) (fits rounded decimals)))
(define-fun failure ((populated Bool)) Int
 (ite (and populated multiple (= step 0)) 2
 (ite (and populated (not multiple) mode) 1 0)))
(define-fun replay ((populated Bool)(gap Bool)) Int @replay)
(define-fun keep ((code Int)) Int (ite (= prior 0) code prior))
(push)
(assert (not (and
 (<= 0 actual 2)
 (=> (= size 0) (= (replay false false) (keep now)))
 (=> (and (= sampleError actual) (= error (failure (> size 0))))
  (and (= (replay (> size 0) missing) (keep now))
       (= next (failure true))
       (= (replay true (or missing (not key)))
          (keep after)))))))
(check-sat)
(pop)
(assert (and (= sampleError actual) (= error (failure (> size 0)))))
(push)(assert (and (= prior 0) (= after 4) (= actual 2)))(check-sat)(pop)
(push)(assert (and (= prior 0) (= after 1) (= kind 3) lost))(check-sat)(pop)
(push)(assert (and (= prior 0) (= after 5) (not key)))(check-sat)(pop)
(push)(assert (and (= now 6) (= after 2)))(check-sat)(pop)
(push)(assert (and (> prior 7) (= now 7) (= after 0)))(check-sat)(pop)
