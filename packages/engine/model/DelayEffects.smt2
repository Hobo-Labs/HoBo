; A missing acknowledgement can follow either expiry or provider completion.
; The local send history distinguishes them even after the row is replaced.
@counts
(define-fun invokedVerdict ((v Int)(sent Int)) Bool
 (or (<= 4 v 6) (and (= v 7) (= sent 1)) (>= v 9)))
(define-fun effectsBound ((v Int)(sent Int)(flight Bool)(due Bool)(n Int)) Bool
 (and (= n (+ (count flight) (count due) (count (invokedVerdict v sent))))
  (=> (> v 0)
   (counts 1 n (count (= v 9)) (count (= v 10)) (count (= v 6))
    (count (or (= v 4) (= v 5) (and (= v 7) (= sent 1))))
    (count (or (<= 1 v 3) (and (= v 7) (= sent 0))))
    (count (= v 8))))))
(push)
(assert (not (and
 (effectsBound 0 0 false false 0)
 (effectsBound verdict finishes inFlight settling calls)
 (effectsBound newVerdict finishesAfter flyingAfter dueAfter callCount)
 (=> (and (> verdict 0) (= verdict 7))
     (and (= finishesAfter finishes) (= calls callCount)))
 (=> (and (= verdict 0) (= newVerdict 7))
     (and (= (= callCount 1) attemptClose) (= (= callCount 0) send)))
 (=> (and (> newVerdict 0) (= callCount 1))
     (not (or liveCall flyingAfter remains dueAfter)))) ))
(check-sat)(pop)
(push)(assert (and (> (rev completed) tracked) (= newVerdict 7) attemptClose))(check-sat)(pop)
(push)(assert (and (> (rev completed) tracked) (= newVerdict 7) send))(check-sat)(pop)
(push)(assert (and (= verdict 7) (= finishes 1) (> (rev completed) tracked)))(check-sat)(pop)
(push)(assert (and (= verdict 7) (= attempts 1) (> (rev completed) tracked)))(check-sat)(pop)
