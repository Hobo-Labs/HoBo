---------------------------- MODULE PoolRouting ----------------------------
(***************************************************************************)
(* The HoBo CI pool-routing engine (scripts/ci/pool-routing.mts).          *)
(*                                                                         *)
(* Each pool's observation is one of:                                      *)
(*   healthy        timely pickups on record                               *)
(*   unproven-idle  no pickup on record, an idle registered runner listed  *)
(*   sampled-in     degraded (slow pickups), its traffic sample admitted it*)
(*   sampled-out    degraded and not admitted, or no record and no runner  *)
(*                  listed (no evidence at all)                            *)
(*   down           stuck, abandoned, refused at start, or unreadable      *)
(* healthy and unproven-idle pools are proven; sampled-in pools are        *)
(* probational, used only when no proven pool has a free slot; the rest    *)
(* are excluded. Before standing, pools are restricted to the cheapest     *)
(* price class with an admitted free slot: the box and hobo-trunk are free *)
(* self-hosted, Agent37 and Boat prepaid; a job never goes to a dearer     *)
(* class while a cheaper one has room. Within the class and the standing   *)
(* in use every pool is an equal: a pick                                   *)
(* draws a ticket out of the tier's free slots, every ticket being a       *)
(* possible draw. With no admissible free slot the job goes to             *)
(* GitHub-hosted. A dispatch or pin of `boat` routes exactly as `auto`.    *)
(*                                                                         *)
(* Between picks any observation can change, free slots can change, and    *)
(* jobs finish. Mutation names a deliberately broken engine; the shipped   *)
(* model uses "none", and tests/mutations.mts requires a counterexample    *)
(* for every other value. The invariants judge the engine's choices        *)
(* against Spec* operators, which no mutation touches.                     *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences

CONSTANTS Agent37, Boat, Box, Trunk,  \* the registered pools, by runner label
          Size,                       \* 4: all of them; 3: Agent37 left out
          Cap,                        \* most runners a pool can hold
          Mutation

\* The pools in label order, as the engine sorts them.
Order == IF Size = 4 THEN <<Agent37, Boat, Box, Trunk>> ELSE <<Boat, Box, Trunk>>
Pools == {Order[i] : i \in 1..Len(Order)}
Observations == {"healthy", "unproven-idle", "sampled-in", "sampled-out", "down"}
\* auto, a dispatch or pin of boat, and a saturated PR batch's diversion.
Modes == {"auto", "boat", "batch"}
Mutations == {"none", "admit-down", "admit-sampled-out", "unproven-zero",
              "probational-equal", "priority", "boat-pin", "double-count",
              "off-by-one", "drop-box", "no-decrement", "batch-ladder", "matcher-always-empty",
              "cross-class"}

ASSUME Size \in {3, 4} /\ Cardinality(Pools) = Size /\ Cap \in Nat \ {0} /\ Mutation \in Mutations

VARIABLES obs, free, running, qd, idle
vars == <<obs, free, running, qd, idle>>

\* A pool controller that finds nothing to launch for this many cycles while a
\* healthy pool has a free slot and an eligible job waits has starved.
StarveTicks == 2

(* The specification's standing of a pool. *)
SpecStanding(p) ==
    CASE obs[p] \in {"healthy", "unproven-idle"}  -> "proven"
      [] obs[p] = "sampled-in"                     -> "probational"
      [] OTHER                                     -> "excluded"

(* The engine's standing, which a mutation may break. *)
Standing(p) ==
    CASE Mutation = "admit-down" /\ obs[p] = "down" -> "proven"
      [] Mutation = "admit-sampled-out" /\ obs[p] = "sampled-out" -> "probational"
      [] Mutation = "unproven-zero" /\ obs[p] = "unproven-idle" -> "excluded"
      [] Mutation = "probational-equal" /\ SpecStanding(p) = "probational" -> "proven"
      [] Mutation = "drop-box" /\ p = Box -> "excluded"
      [] OTHER -> SpecStanding(p)

\* Price class: 0 for free self-hosted pools, 1 for prepaid ones.
Class(p) == IF p \in {Box, Trunk} THEN 0 ELSE 1

Usable(standingOf(_), p) == standingOf(p) # "excluded" /\ free[p] > 0
CheapestOf(standingOf(_)) ==
    IF \E p \in Pools : Usable(standingOf, p) /\ Class(p) = 0 THEN 0 ELSE 1

RECURSIVE SumOver(_, _)
SumOver(W, k) == IF k = 0 THEN 0 ELSE SumOver(W, k - 1) + W[Order[k]]

SlotsIn(standingOf(_), inClass(_), tier) ==
    SumOver([p \in Pools |-> IF standingOf(p) = tier /\ inClass(p) THEN free[p] ELSE 0], Len(Order))

\* Tickets a pool holds, with the engine's cheapest class and tier computed
\* once per state. "double-count" is Boat observed twice under one label.
Weight ==
    LET cheapest == CheapestOf(Standing)
        inClass(p) == Mutation = "cross-class" \/ Class(p) = cheapest
        tier == IF SlotsIn(Standing, inClass, "proven") > 0 THEN "proven" ELSE "probational"
    IN [p \in Pools |->
            IF Standing(p) # tier \/ ~inClass(p) \/ free[p] <= 0 THEN 0
            ELSE IF Mutation = "double-count" /\ p = Boat THEN 2 * free[p]
            ELSE free[p]]

\* Prefix sums of the weights, PrefixOf(w)[k] for the first k pools.
PrefixOf(w) == [k \in 0..Len(Order) |-> SumOver(w, k)]

HoldsIn(pre, t, k) == IF Mutation = "off-by-one" THEN t <= pre[k] ELSE t < pre[k]

OwnerIn(pre, t) == Order[CHOOSE k \in 1..Len(Order) :
                            HoldsIn(pre, t, k) /\ \A j \in 1..(k - 1) : ~HoldsIn(pre, t, j)]

FirstIn(w) == Order[CHOOSE k \in 1..Len(Order) :
                       w[Order[k]] > 0 /\ \A j \in 1..(k - 1) : w[Order[j]] = 0]

\* The engine's decision for a request mode and a ticket, given the weights
\* and their prefix sums (computed once per state by the callers below).
ChooseIn(w, pre, m, t) ==
    IF Mutation = "boat-pin" /\ m = "boat"
        THEN IF free[Boat] > 0 THEN Boat ELSE "hosted"
    ELSE IF pre[Len(Order)] = 0 THEN "hosted"
    ELSE IF Mutation = "priority" THEN FirstIn(w)
    ELSE IF Mutation = "batch-ladder" /\ m = "batch" THEN FirstIn(w)
    ELSE OwnerIn(pre, t)

TicketsIn(pre) == 0..(IF pre[Len(Order)] = 0 THEN 0 ELSE pre[Len(Order)] - 1)

Total == PrefixOf(Weight)[Len(Order)]
Tickets == TicketsIn(PrefixOf(Weight))
Choose(m, t) == LET w == Weight IN ChooseIn(w, PrefixOf(w), m, t)
Choices == LET w == Weight
               pre == PrefixOf(w)
           IN {ChooseIn(w, pre, m, t) : m \in Modes, t \in TicketsIn(pre)}
\* The pools a request mode can lead to, with how many tickets each.
ChoicesFor(m) == LET w == Weight
                     pre == PrefixOf(w)
                 IN [t \in TicketsIn(pre) |-> ChooseIn(w, pre, m, t)]

SpecClass == CheapestOf(SpecStanding)
SpecInClass(p) == Class(p) = SpecClass
SpecSlots(tier) == SlotsIn(SpecStanding, SpecInClass, tier)
SpecTier == IF SpecSlots("proven") > 0 THEN "proven" ELSE "probational"
SpecCapacity == SpecSlots("proven") + SpecSlots("probational") > 0

TypeOK ==
    /\ obs \in [Pools -> Observations]
    /\ free \in [Pools -> Int]
    /\ running \in [Pools -> Int]
    /\ qd \in 0..1
    /\ idle \in [Pools -> 0..(StarveTicks + 1)]

Init ==
    /\ obs \in [Pools -> Observations]
    /\ free = [p \in Pools |-> 0]
    /\ running = [p \in Pools |-> 0]
    /\ qd = 0
    /\ idle = [p \in Pools |-> 0]

Observe(p, o) ==
    /\ obs' = [obs EXCEPT ![p] = o]
    /\ UNCHANGED <<free, running, qd, idle>>

(* A job arrives and is placed in one atomic Pick: there is no waiting   *)
(* state. Placement is checked as the invariant Placeable: in every state *)
(* each request mode has a ticket and every ticket leads to a pool or to  *)
(* GitHub-hosted, so a Pick is always enabled and always places the job.  *)

\* An observation changes what a pool has free; it never counts a running job as free.
Change(p, n) ==
    /\ n \in 0..(Cap - running[p])
    /\ free' = [free EXCEPT ![p] = n]
    /\ UNCHANGED <<obs, running, qd, idle>>

Finish(p) ==
    /\ running[p] > 0
    /\ running' = [running EXCEPT ![p] = @ - 1]
    /\ free' = [free EXCEPT ![p] = @ + 1]
    /\ UNCHANGED <<obs, qd, idle>>

Pick(m, t) ==
    LET w == Weight
        pre == PrefixOf(w)
        out == ChooseIn(w, pre, m, t) IN
    /\ t \in TicketsIn(pre)
    /\ IF out \in Pools
          THEN /\ running' = [running EXCEPT ![out] = @ + 1]
               /\ free' = IF Mutation = "no-decrement" THEN free
                          ELSE [free EXCEPT ![out] = @ - 1]
          ELSE UNCHANGED <<running, free>>
    /\ UNCHANGED <<obs, qd, idle>>

(* The job matcher of pool p's controller (scripts/ci/pool-routing.mts     *)
(* pickJob). The specification matches every queued job that is eligible   *)
(* for the pool; the engine's matcher may be broken by a mutation, as the  *)
(* jq filter in local-runner.sh was when its quoting made it match nothing.*)
SpecMatches(p) == qd > 0
Matches(p) == IF Mutation = "matcher-always-empty" THEN FALSE ELSE SpecMatches(p)

\* A healthy pool with a free slot beside a queued job it is eligible for.
Waiting(p) == obs[p] = "healthy" /\ free[p] > 0 /\ SpecMatches(p)

Enqueue ==
    /\ qd = 0
    /\ qd' = 1
    /\ UNCHANGED <<obs, free, running, idle>>

(* One controller cycle of pool p: launch for the matched job when there is *)
(* one and a slot is free, otherwise count the cycle as idle if work waited.*)
Cycle(p) ==
    IF Waiting(p) /\ Matches(p)
    THEN /\ running' = [running EXCEPT ![p] = @ + 1]
         /\ free' = [free EXCEPT ![p] = @ - 1]
         /\ qd' = 0
         /\ idle' = [idle EXCEPT ![p] = 0]
         /\ UNCHANGED obs
    ELSE /\ idle' = [idle EXCEPT ![p] =
                        IF Waiting(p) THEN IF @ > StarveTicks THEN @ ELSE @ + 1 ELSE 0]
         /\ UNCHANGED <<obs, free, running, qd>>

Next ==
    \/ \E p \in Pools, o \in Observations : Observe(p, o)
    \/ \E p \in Pools, n \in 0..Cap : Change(p, n)
    \/ \E p \in Pools : Finish(p)
    \/ \E m \in Modes, t \in Tickets : Pick(m, t)
    \/ Enqueue
    \/ \E p \in Pools : Cycle(p)

Spec == Init /\ [][Next]_vars

(* Safety: checked in every reachable state for every request mode and    *)
(* every ticket a draw can buy, so it covers every pick, not one.         *)
NeverExcluded == LET c == Choices IN \A out \in c \cap Pools : SpecStanding(out) # "excluded"
PickedFreeSlot == LET c == Choices IN \A out \in c \cap Pools : free[out] > 0
ProvenFirst == SpecSlots("proven") > 0 => LET c == Choices IN \A out \in c : out \in Pools /\ SpecStanding(out) = "proven"
WithinCapacity == \A p \in Pools : free[p] >= 0 /\ free[p] + running[p] <= Cap
HostedOnlyWhenNoCapacity == "hosted" \in Choices => ~SpecCapacity
SelfHostedWhenCapacity == SpecCapacity => Choices \subseteq Pools
BoatIsAuto == ChoicesFor("boat") = ChoicesFor("auto")
PriceClassKept == LET c == Choices IN \A out \in c \cap Pools : Class(out) = SpecClass
BatchIsAuto == ChoicesFor("batch") = ChoicesFor("auto")

(* #3466: a quiet pool listing an idle registered runner takes work, and a *)
(* down pool takes none, however many idle runners it lists.               *)
IdleRegisteredEligible ==
    LET auto == ChoicesFor("auto") IN
    \A p \in Pools : (obs[p] = "unproven-idle" /\ free[p] > 0 /\ SpecInClass(p)) =>
        \E t \in DOMAIN auto : auto[t] = p
DownGetsNothing == LET c == Choices IN \A p \in Pools : obs[p] = "down" => p \notin c

(* Fairness: within the tier in use, under a uniform draw a pool's share is *)
(* exactly its free slots over the tier's total: no priority, and a nonzero *)
(* chance for every pool of that tier with a free slot.                     *)
ProportionalShare ==
    SpecCapacity =>
        LET auto == ChoicesFor("auto") IN
        \A p \in Pools :
            Cardinality({t \in DOMAIN auto : auto[t] = p})
                = IF SpecStanding(p) = SpecTier /\ SpecInClass(p) THEN free[p] ELSE 0
NonzeroChance ==
    LET auto == ChoicesFor("auto") IN
    \A p \in Pools : (SpecStanding(p) = SpecTier /\ SpecInClass(p) /\ free[p] > 0) =>
        \E t \in DOMAIN auto : auto[t] = p

(* Work conservation: a healthy pool with a free slot never sits idle for *)
(* more than StarveTicks controller cycles beside a job it is eligible for.*)
WorkConservation == \A p \in Pools : idle[p] <= StarveTicks

(* Placement: a Pick is always enabled and always places the job. *)
Placeable == Tickets # {} /\ Choices \subseteq Pools \cup {"hosted"}
=============================================================================
