(declare-const previous Int)
(declare-const target Int)
(declare-const proposed Int)
(declare-const lastTime Int)
(declare-const requested Int)
(assert (and (<= 5 target) (< target previous) (<= 0 proposed lastTime) (<= 1 requested 100)))
(declare-datatype Action ((pending) (advance) (promote) (revert) (flag)))
(define-fun status ((r Result)) Int (ite ((_ is success) r) 1 0))
(define-fun decide ((low Result)(weight Result)(health Result)(restore Result)(resetTtl Result)) Action
 (let ((lowerStatus (status low)) (waited (stamp low)) (lowered (value low))
       (weightStatus (status weight)) (actual (value weight))
       (healthStatus (status health)) (healthy (verified health)) (healthTime (stamp health))
       (restoreStatus (status restore)) (restored (verified restore))
       (ttlStatus (status resetTtl)) (ttl (value resetTtl)) (restorationTime (stamp resetTtl)))
 (ite (= low absent) pending
 (ite (not @lowered) flag
 (ite (= weight absent) pending
 (ite (not @applied) flag
 (ite (= health absent) pending
 (ite (not @probe) flag
 (ite @unhealthy
   (ite (= restore absent) pending
    (ite (not @restored) flag
     (ite (= resetTtl absent) pending (ite @ttlRestored revert flag))))
   (ite @complete promote advance))))))))))
(declare-const stage Int)
(assert (<= 0 stage 4))
(declare-fun activityName (Int) Int)
(declare-fun retry (Int) Int)
(assert (distinct (activityName 0) (activityName 1) (activityName 2) (activityName 3) (activityName 4)))
(assert (and (= (activityName stage) (name key)) (= (retry stage) (attempt key))))
(define-fun location ((i Int)) Address (slot (workflow key) (execution key) (activityName i) (retry i)))
(define-fun live ((i Int)) Result (ite (= i stage) reply (select stored (location i))))
(define-fun replay ((i Int)) Result (select next (location i)))
(define-fun beforeRestart () Action (decide (live 0) (live 1) (live 2) (live 3) (live 4)))
(define-fun afterRestart () Action (decide (replay 0) (replay 1) (replay 2) (replay 3) (replay 4)))
(declare-const i Int)
(assert (<= 0 i 4))
(push)
(assert (not (and
 (= (= (location i) key) (= i stage))
 (=> (distinct reply absent)
  (and (= (live i) (replay i)) (= beforeRestart afterRestart)))
 (=> (and returned lost) (= (replay stage) rival))
 (=> (and (distinct reply absent) ((_ is failure) reply) (< stage 3))
  (or (= beforeRestart flag) (= beforeRestart pending)))
 (=> (and (< stage 3) (= reply absent)) (or (= beforeRestart pending) (= beforeRestart flag)))
 (=> (and (= reply absent) (>= stage 3)) (not (= beforeRestart revert)))
 (=> (= afterRestart promote) (and (= requested 100) (verified (replay 2))))
 (=> (= afterRestart advance) (< requested 100))
 (=> (= afterRestart revert) (and (not (verified (replay 2))) (verified (replay 3)) (= (value (replay 4)) previous)))
 (=> (and (= stage 0) (= reply absent)) (= beforeRestart pending)))))
(check-sat)(pop)
(push)(assert (and (= stage 0) inserted (= afterRestart advance)))(check-sat)(pop)
(push)(assert (and (= stage 1) returned lost ((_ is failure) rival) (= afterRestart flag)))(check-sat)(pop)
(push)(assert (and (= stage 2) returned lost ((_ is failure) computed) (= afterRestart promote)))(check-sat)(pop)
(push)(assert (and (= stage 3) (not miss) (= afterRestart revert)))(check-sat)(pop)
(push)(assert (and (= stage 4) inserted (= afterRestart revert)))(check-sat)(pop)
(push)(assert (and (= stage 0) lost interrupted (= beforeRestart pending) (= afterRestart flag)))(check-sat)(pop)
