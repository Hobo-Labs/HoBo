---------------------------- MODULE MeteredPools ----------------------------
(***************************************************************************)
(* Blacksmith and Depot as metered on-demand pools beside another pool   *)
(* of the same prepaid price class, under the equal-capacity engine of     *)
(* PoolRouting.tla. Free self-hosted pools are a cheaper class and are     *)
(* used first (CompletionRouting.tla); this model is the prepaid class.    *)
(*                                                                         *)
(* A metered pool's capacity is MaxConcurrency less its running jobs while *)
(* the provider ledger shows included minutes remaining, and zero when the *)
(* ledger shows none. A ledger older than the evidence limit (3 h) or      *)
(* unreadable is "stale", and a stale pool counts as down. Peer stands     *)
(* for every other prepaid pool (Boat, Agent37). Within the admitted     *)
(* pools no pool has priority: each holds as many tickets as free slots,  *)
(* in any order.                                                           *)
(* spent records a job placed on a metered pool whose ledger did not show  *)
(* included minutes, which is spend past the included minutes.             *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences

CONSTANTS Blacksmith, Depot, Peer, MaxConcurrency, Mutation

Metered == {Blacksmith, Depot}
Pools == {Blacksmith, Peer, Depot}
Order == <<Blacksmith, Peer, Depot>>
Reversed == <<Depot, Peer, Blacksmith>>
Ledgers == {"minutes", "empty", "stale"}
Healths == {"healthy", "down"}
Mutations == {"none", "ignore-ledger", "stale-fresh", "metered-first", "no-concurrency-cap"}

ASSUME MaxConcurrency \in Nat \ {0} /\ Mutation \in Mutations

VARIABLES ledger, health, running, peerFree, spent
vars == <<ledger, health, running, peerFree, spent>>

SpecFree(p) ==
    IF p \in Metered
    THEN IF ledger[p] = "minutes" THEN MaxConcurrency - running[p] ELSE 0
    ELSE peerFree

SpecAdmitted(p) == health[p] = "healthy" /\ ~(p \in Metered /\ ledger[p] = "stale")

Free(p) ==
    IF p \in Metered
    THEN IF Mutation = "no-concurrency-cap" /\ ledger[p] = "minutes" THEN MaxConcurrency
         ELSE IF Mutation = "ignore-ledger" /\ ledger[p] # "stale" THEN MaxConcurrency - running[p]
         ELSE IF Mutation = "stale-fresh" /\ ledger[p] = "stale" THEN MaxConcurrency - running[p]
         ELSE SpecFree(p)
    ELSE peerFree

Admitted(p) ==
    IF Mutation = "stale-fresh" THEN health[p] = "healthy" ELSE SpecAdmitted(p)

Weight == [p \in Pools |-> IF Admitted(p) /\ Free(p) > 0 THEN Free(p) ELSE 0]

RECURSIVE SumOver(_, _, _)
SumOver(W, O, k) == IF k = 0 THEN 0 ELSE SumOver(W, O, k - 1) + W[O[k]]

Total == SumOver(Weight, Order, Len(Order))

OwnerIn(O, w, t) ==
    O[CHOOSE k \in 1..Len(O) : t < SumOver(w, O, k) /\ \A j \in 1..(k - 1) : ~(t < SumOver(w, O, j))]

FirstMetered(w) ==
    IF \E p \in Metered : w[p] > 0
    THEN CHOOSE p \in Metered : w[p] > 0
    ELSE OwnerIn(Order, w, 0)

ChooseIn(O, t) ==
    LET w == Weight IN
    IF SumOver(w, O, Len(O)) = 0 THEN "hosted"
    ELSE IF Mutation = "metered-first" THEN FirstMetered(w)
    ELSE OwnerIn(O, w, t)

Tickets == 0..(IF Total = 0 THEN 0 ELSE Total - 1)
Choices == {ChooseIn(Order, t) : t \in Tickets}
CountIn(O, p) == Cardinality({t \in Tickets : ChooseIn(O, t) = p})

Init ==
    /\ ledger \in [Metered -> Ledgers]
    /\ health \in [Pools -> Healths]
    /\ running = [p \in Metered |-> 0]
    /\ peerFree \in 0..1
    /\ spent = FALSE

Pick(t) ==
    LET out == ChooseIn(Order, t) IN
    /\ t \in Tickets
    /\ IF out \in Metered
          THEN /\ running' = [running EXCEPT ![out] = @ + 1]
               /\ spent' = (spent \/ ledger[out] # "minutes")
               /\ UNCHANGED peerFree
          ELSE IF out = Peer
          THEN /\ peerFree' = peerFree - 1
               /\ UNCHANGED <<running, spent>>
          ELSE UNCHANGED <<running, peerFree, spent>>
    /\ UNCHANGED <<ledger, health>>

Finish(p) ==
    /\ running[p] > 0
    /\ running' = [running EXCEPT ![p] = @ - 1]
    /\ UNCHANGED <<ledger, health, peerFree, spent>>

ReadLedger(p, l) ==
    /\ ledger' = [ledger EXCEPT ![p] = l]
    /\ UNCHANGED <<health, running, peerFree, spent>>

Observe(p, h) ==
    /\ health' = [health EXCEPT ![p] = h]
    /\ UNCHANGED <<ledger, running, peerFree, spent>>

BoxChange(n) ==
    /\ peerFree' = n
    /\ UNCHANGED <<ledger, health, running, spent>>

Next ==
    \/ \E t \in Tickets : Pick(t)
    \/ \E p \in Metered : Finish(p)
    \/ \E p \in Metered, l \in Ledgers : ReadLedger(p, l)
    \/ \E p \in Pools, h \in Healths : Observe(p, h)
    \/ \E n \in 0..1 : BoxChange(n)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ ledger \in [Metered -> Ledgers]
    /\ health \in [Pools -> Healths]
    /\ running \in [Metered -> Int]
    /\ peerFree \in 0..1
    /\ spent \in BOOLEAN

NoSpendPastIncluded == ~spent
EmptyLedgerGetsNothing == \A p \in Metered : ledger[p] = "empty" => p \notin Choices
StaleIsDown == \A p \in Metered : ledger[p] = "stale" => p \notin Choices
WithinConcurrency == \A p \in Metered : running[p] >= 0 /\ running[p] <= MaxConcurrency
ProportionalShare ==
    \A p \in Pools : CountIn(Order, p) = IF SpecAdmitted(p) THEN SpecFree(p) ELSE 0
OrderIndependent == \A p \in Pools : CountIn(Order, p) = CountIn(Reversed, p)
HostedOnlyWhenNoCapacity ==
    "hosted" \in Choices => \A p \in Pools : ~(SpecAdmitted(p) /\ SpecFree(p) > 0)
=============================================================================
