-------------------------- MODULE WorkspaceCheckpoints --------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS BuildBarrier, CompleteEvidence, RetainGate, IndependentScratch, NoBlindCache
VARIABLES required, completedReceipt, receiptValid, build, started, passed, gatePassed,
          preferredScratch, unsafeStarts, staleCache, cachedPasses
vars == <<required, completedReceipt, receiptValid, build, started, passed, gatePassed,
          preferredScratch, unsafeStarts, staleCache, cachedPasses>>

Shards == {0, 1, 2}

Init ==
  /\ required \in SUBSET Shards
  /\ completedReceipt \in SUBSET Shards
  /\ receiptValid \in BOOLEAN
  /\ build = "pending"
  /\ started = {}
  /\ passed = {}
  /\ gatePassed = FALSE
  /\ preferredScratch \in {"outside", "checkout", "git-marker", "overlong"}
  /\ unsafeStarts = {}
  /\ staleCache \in BOOLEAN
  /\ cachedPasses = {}

Eligible == IF receiptValid /\ required \subseteq completedReceipt THEN required ELSE {}
Reused == IF receiptValid /\ (~CompleteEvidence \/ required \subseteq completedReceipt) THEN required ELSE {}
Needed == required \ Reused
Facts == <<required, completedReceipt, receiptValid, preferredScratch, staleCache>>

Build(s) ==
  /\ build = "pending"
  /\ build' = s
  /\ UNCHANGED <<Facts, started, passed, gatePassed, unsafeStarts, cachedPasses>>

Start(i) ==
  /\ i \in Needed \ started
  /\ build = "passed" \/ ~BuildBarrier
  /\ started' = started \cup {i}
  /\ unsafeStarts' = IF IndependentScratch \/ preferredScratch = "outside"
                     THEN unsafeStarts ELSE unsafeStarts \cup {i}
  /\ UNCHANGED <<Facts, build, passed, gatePassed, cachedPasses>>

Pass(i) ==
  /\ i \in started \ (passed \cup cachedPasses)
  /\ passed' = passed \cup {i}
  /\ UNCHANGED <<Facts, build, started, gatePassed, unsafeStarts, cachedPasses>>

Replay(i) ==
  /\ staleCache /\ ~NoBlindCache
  /\ i \in started \ (passed \cup cachedPasses)
  /\ cachedPasses' = cachedPasses \cup {i}
  /\ UNCHANGED <<Facts, build, started, passed, gatePassed, unsafeStarts>>

PassGate ==
  /\ ~gatePassed
  /\ gatePassed' = TRUE
  /\ UNCHANGED <<Facts, build, started, passed, unsafeStarts, cachedPasses>>

Next == Build("passed") \/ Build("failed") \/ PassGate \/
        (\E i \in Shards : Start(i) \/ Pass(i) \/ Replay(i)) \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

Success == Needed \subseteq (passed \cup cachedPasses) /\ (~RetainGate \/ gatePassed)
NoTestBeforeBuild == started # {} => build = "passed"
NoIncompleteCheckpoint == Reused \subseteq Eligible
NoUnsafeScratch == unsafeStarts = {}
NoStaleTestCache == cachedPasses = {}
PreserveChecks == Success => gatePassed /\ required \subseteq (passed \cup Eligible)
================================================================================
