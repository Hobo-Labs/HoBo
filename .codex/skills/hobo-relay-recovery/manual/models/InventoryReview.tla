---------------------------- MODULE InventoryReview ----------------------------
VARIABLES last, reviewed, dispatched, renewed
vars == <<last, reviewed, dispatched, renewed>>
Observations == {"clear", "incomplete", "unavailable", "existing", "expired"}
Init == /\ last = "incomplete" /\ reviewed = FALSE /\ renewed = FALSE /\ dispatched = FALSE
Observe(observation, step) ==
    /\ ~dispatched
    /\ last' = observation
    /\ dispatched' = (step = "create" /\ reviewed /\ observation = "clear")
    /\ reviewed' = (observation = "clear" /\
                     (step = "review" \/ (step = "check" /\ reviewed)))
    /\ renewed' = IF observation # "clear" \/ step = "cancel" THEN FALSE
                  ELSE renewed \/ step = "review"
Next == (\E observation \in Observations, step \in {"check","review","create","cancel"}:
           Observe(observation, step)) \/ (dispatched /\ UNCHANGED vars)
FreshReview == dispatched => (last = "clear" /\ renewed)
Invalidate == last # "clear" => (~reviewed /\ ~dispatched)
Recoverable == ~dispatched => ENABLED Observe("clear", "review")
NoReplay == dispatched => ~reviewed
=============================================================================
