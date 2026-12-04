------------------------- MODULE PoolRoutingLiveness -------------------------
(***************************************************************************)
(* Liveness of the pool-routing engine. PoolRouting.tla places a job in   *)
(* one atomic step and checks safety; here a job arrives, waits, and is   *)
(* placed later, while health flips, capacity changes and jobs finish in  *)
(* between, so the waiting can be checked as temporal properties:         *)
(*                                                                         *)
(*   Placed          every arriving job is eventually placed;             *)
(*   EligibleServed  a pool that is eligible (in the tier in use, with a  *)
(*                   free slot) whenever a job waits, infinitely often,   *)
(*                   receives work infinitely often.                       *)
(*                                                                         *)
(* Fairness: jobs keep arriving (WF), a waiting job is placed (WF),       *)
(* running jobs finish (WF), and the draw is fair: an outcome that is     *)
(* possible infinitely often is drawn infinitely often (SF per pool).     *)
(* The last is the model of a uniform random draw; that the FNV-1a hash   *)
(* of real run ids behaves so is tested statistically, not proven.        *)
(* The engine is PoolRouting's, unchanged, Mutation included.             *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences

CONSTANTS Agent37, Boat, Box, Trunk, Size, Cap, Mutation

VARIABLES obs, free, running, qd, idle, pending
vars == <<obs, free, running, qd, idle, pending>>

R == INSTANCE PoolRouting

Pools == R!Pools

Init == R!Init /\ pending = FALSE

Arrive ==
    /\ ~pending
    /\ pending' = TRUE
    /\ UNCHANGED <<obs, free, running, qd, idle>>

Place(m, t) == pending /\ R!Pick(m, t) /\ pending' = FALSE

PlaceOn(p) ==
    LET w == R!Weight
        pre == R!PrefixOf(w)
    IN \E m \in R!Modes, t \in R!TicketsIn(pre) :
           R!ChooseIn(w, pre, m, t) = p /\ Place(m, t)

Next ==
    \/ \E p \in Pools, o \in R!Observations : R!Observe(p, o) /\ UNCHANGED pending
    \/ \E p \in Pools, n \in 0..Cap : R!Change(p, n) /\ UNCHANGED pending
    \/ \E p \in Pools : R!Finish(p) /\ UNCHANGED pending
    \/ Arrive
    \/ \E m \in R!Modes, t \in R!Tickets : Place(m, t)

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(Arrive)
    /\ WF_vars(\E m \in R!Modes, t \in R!Tickets : Place(m, t))
    /\ \A p \in Pools : WF_vars(R!Finish(p) /\ UNCHANGED pending)
    /\ \A p \in Pools : SF_vars(PlaceOn(p))

Eligible(p) == R!SpecStanding(p) = R!SpecTier /\ R!SpecInClass(p) /\ free[p] > 0

Placed == pending ~> ~pending
EligibleServed ==
    \A p \in Pools : []<>(pending /\ Eligible(p)) => []<><<PlaceOn(p)>>_vars
=============================================================================
