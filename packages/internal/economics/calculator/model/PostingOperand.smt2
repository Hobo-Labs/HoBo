@operand
@posting
; Probe any one operand, leaving other calls and earlier exceptions arbitrary.
(declare-const slot Int)
(assert (or (= slot 1) (= slot 4) (= slot 7) (= slot 9)
            (= slot 11) (= slot 12) (= slot 13) (= slot 16)))
(define-fun supplied () Bool
 (or (= slot 1) (and (= slot 4) tariff baseline) (and (= slot 7) price)
     (and (= slot 9) per) (and (= slot 11) deduction) (and (= slot 12) hasLow)
     (and (= slot 13) hasHigh) (and (= slot 16) exchange)))
(define-fun earlier () Bool @earlier)
(define-fun guard () Bool (and supplied (not earlier)))
@replay
(define-fun failed () Bool (not ((_ is ok) result)))
(assert @bind)
(check-sat)
(push)
(assert (not (and
 (= earlier (and (> outcome 0) (< outcome slot)))
 (= (= outcome slot) (not permitted))
 (=> (and guard permitted) (= result (ok symbolic)))
 (=> (and guard failed) (= outcome slot))
 (=> (not supplied) (distinct outcome slot)))))
(check-sat)(pop)
@cases
(push)(assert (and earlier supplied failed permitted))(check-sat)(pop)
(push)(assert (and (not supplied) failed (= outcome 0)))(check-sat)(pop)
(push)(assert (and guard (= outcome 0) (distinct symbolic 0.0)))(check-sat)(pop)
