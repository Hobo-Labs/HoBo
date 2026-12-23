--------------------- MODULE CampExecutionClaim ---------------------
EXTENDS Naturals, FiniteSets
CONSTANTS CheckClaim, CheckFence, CheckDoubt, CheckApplied
None == "none"
Drivers == {"driverA", "driverB"}
Relative == {"rollbackA", "rollbackB"}
Workers == Drivers \cup Relative \cup {"reviewed", "successor"}
Successors == {"newer", "teardown"}
VARIABLES holder, live, doubt, phase, lapsed, unrecorded, badStart, badRepeat,
          successor, applied, badReplace
vars == <<holder, live, doubt, phase, lapsed, unrecorded, badStart, badRepeat,
          successor, applied, badReplace>>
Op(w) == IF w \in Drivers THEN "promotion"
         ELSE IF w = "successor" THEN successor ELSE w
Operations == {"promotion", "reviewed"} \cup Relative \cup Successors

Init == /\ holder = None /\ live = FALSE /\ doubt = None
        /\ phase = [w \in Workers |-> "idle"] /\ lapsed = {}
        /\ unrecorded = None /\ badStart = FALSE /\ badRepeat = FALSE
        /\ successor \in Successors /\ applied = FALSE /\ badReplace = FALSE

Interrupted == IF holder = None THEN doubt
               ELSE IF live THEN None ELSE Op(holder)
Replaces(w) == /\ w = "successor"
               /\ \/ successor = "teardown"
                  \/ Interrupted = "promotion" /\ (~applied \/ ~CheckApplied)
Acquire(w) == /\ phase[w] = "idle"
              /\ (holder = None \/ ~live \/ ~CheckClaim)
              /\ (Interrupted \in {None, Op(w)} \/ w = "reviewed"
                  \/ Replaces(w) \/ (w \in Relative /\ ~CheckDoubt))
              /\ holder' = w /\ live' = TRUE /\ doubt' = Interrupted
              /\ phase' = [phase EXCEPT ![w] = "held"]
              /\ UNCHANGED <<lapsed, unrecorded, badStart, badRepeat, successor, applied, badReplace>>
Lapse == /\ holder # None /\ live
         /\ live' = FALSE /\ lapsed' = lapsed \cup {holder}
         /\ UNCHANGED <<holder, doubt, phase, unrecorded, badStart, badRepeat,
                        successor, applied, badReplace>>
Begin(w) == /\ phase[w] = "held"
            /\ (holder = w \/ ~CheckFence)
            /\ phase' = [phase EXCEPT ![w] = "running"]
            /\ live' = (live \/ holder = w)
            /\ lapsed' = IF holder = w THEN lapsed \ {w} ELSE lapsed
            /\ badStart' = (badStart \/ holder # w)
            /\ badRepeat' = (badRepeat \/ (w \in Relative /\ unrecorded \notin {None, w}))
            /\ unrecorded' = IF w \in Relative THEN w
                             ELSE IF w = "reviewed" \/ Op(w) = "teardown" THEN None
                             ELSE unrecorded
            /\ applied' \in (IF w \in Drivers THEN {applied, TRUE} ELSE {applied})
            /\ badReplace' = (badReplace \/ (/\ w = "successor" /\ successor = "newer"
                                             /\ doubt = "promotion" /\ applied))
            /\ UNCHANGED <<holder, doubt, successor>>
Finish(w) == /\ phase[w] = "running"
             /\ phase' = [phase EXCEPT ![w] = "finished"]
             /\ UNCHANGED <<holder, live, doubt, lapsed, unrecorded, badStart, badRepeat,
                            successor, applied, badReplace>>
Release(w, next) == /\ holder = w
                    /\ holder' = None /\ live' = FALSE /\ doubt' = next
                    /\ phase' = [phase EXCEPT ![w] = "done"]
Settle(w) == /\ phase[w] = "finished" /\ Release(w, None)
             /\ unrecorded' = IF unrecorded = w THEN None ELSE unrecorded
             /\ UNCHANGED <<lapsed, badStart, badRepeat,
                            successor, applied, badReplace>>
Interrupt(w) == /\ phase[w] = "finished" /\ Release(w, Op(w))
                /\ UNCHANGED <<lapsed, unrecorded, badStart, badRepeat,
                            successor, applied, badReplace>>
Refuse(w) == /\ phase[w] = "held" /\ Release(w, doubt)
             /\ UNCHANGED <<lapsed, unrecorded, badStart, badRepeat,
                            successor, applied, badReplace>>
Crash(w) == /\ phase[w] \in {"held", "running", "finished"}
            /\ phase' = [phase EXCEPT ![w] = "crashed"]
            /\ UNCHANGED <<holder, live, doubt, lapsed, unrecorded, badStart, badRepeat,
                            successor, applied, badReplace>>
Lose(w) == /\ phase[w] \in {"held", "finished"} /\ holder # w
           /\ phase' = [phase EXCEPT ![w] = "lost"]
           /\ UNCHANGED <<holder, live, doubt, lapsed, unrecorded, badStart, badRepeat,
                            successor, applied, badReplace>>
Wait == UNCHANGED vars
Next == (\E w \in Workers : Acquire(w) \/ Begin(w) \/ Finish(w) \/ Settle(w)
                      \/ Interrupt(w) \/ Refuse(w) \/ Crash(w) \/ Lose(w))
        \/ Lapse \/ Wait
Spec == Init /\ [][Next]_vars
TypeOK == /\ holder \in Workers \cup {None} /\ live \in BOOLEAN
          /\ doubt \in Operations \cup {None}
          /\ phase \in [Workers -> {"idle", "held", "running", "finished",
                                    "done", "crashed", "lost"}]
          /\ lapsed \subseteq Workers
          /\ unrecorded \in Relative \cup {None}
          /\ badStart \in BOOLEAN /\ badRepeat \in BOOLEAN
          /\ successor \in Successors /\ applied \in BOOLEAN /\ badReplace \in BOOLEAN
OneRunningOperation == Cardinality({w \in Workers \ lapsed : phase[w] = "running"}) <= 1
CurrentClaimBeforeEffect == ~badStart
NoRelativeRollbackInDoubt == ~badRepeat
NoReplacementOfApplied == ~badReplace
InterruptedPromotionResumes ==
    (Interrupted = "promotion" /\ phase["driverB"] = "idle") => ENABLED Acquire("driverB")
InterruptedPromotionCanBeReplaced ==
    (/\ Interrupted = "promotion" /\ phase["successor"] = "idle"
     /\ (successor = "teardown" \/ ~applied)) => ENABLED Acquire("successor")
TeardownReconcilesAnyInterruption ==
    (/\ Interrupted # None /\ phase["successor"] = "idle"
     /\ successor = "teardown") => ENABLED Acquire("successor")
=====================================================================
