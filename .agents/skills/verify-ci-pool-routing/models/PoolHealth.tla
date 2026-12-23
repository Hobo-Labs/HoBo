----------------------------- MODULE PoolHealth -----------------------------
(***************************************************************************)
(* Pool health classification (scripts/ci/pool-routing.mts               *)
(* classifyPoolHealth and poolSlots), for one pool, self-hosted or         *)
(* metered (Blacksmith, Depot).                                            *)
(*                                                                         *)
(* Evidence inside the slow-pickup window: timely pickups, failed pickups  *)
(* (slow: picked up late, or lost to a runner disconnect), a job          *)
(* abandoned since the last timely pickup, a job stuck waiting past the    *)
(* limit (a probe timeout), jobs refused at start since the last          *)
(* sustained start (a job that failed at runner setup is not a pickup),   *)
(* whether the job queue and the runner page could be    *)
(* read, idle registered runners on the page, and for a metered pool the  *)
(* provider ledger (minutes remaining, none, or stale/unreadable).         *)
(*                                                                         *)
(* Classification follows the code: an unreadable queue or a stale ledger *)
(* is down; two refusals since the last sustained start are down; a stuck *)
(* or abandoned job is down; no outcome is unproven; at least 90% timely  *)
(* is healthy; no timely pickup is down; otherwise degraded. A pool is    *)
(* assignable when healthy, degraded and admitted by its traffic sample,  *)
(* or unproven with an idle registered runner listed (#3466). An unproven *)
(* pool with no runner listed has no evidence at all and is not.          *)
(* Capacity: idle runners on the page (one slot when the page is          *)
(* unreadable but the queue is readable); a metered pool's capacity is    *)
(* MaxConcurrency less its running jobs while the ledger shows minutes.   *)
(***************************************************************************)
EXTENDS Integers

CONSTANTS MaxConcurrency, Mutation

Mutations == {"none", "stale-as-fresh", "down-with-capacity", "timeout-ignored",
              "unreadable-as-healthy", "refusals-ignored", "no-evidence-admitted"}
ASSUME MaxConcurrency \in Nat \ {0} /\ Mutation \in Mutations

StarveTicks == 2

VARIABLES kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle,
          ledger, sampleIn, running, resumed, act, qd, idleTicks
vars == <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle,
          ledger, sampleIn, running, resumed, act, qd, idleTicks>>

SpecHealth ==
    IF ~queueOk THEN "down"
    ELSE IF kind = "metered" /\ ledger = "stale" THEN "down"
    ELSE IF refused >= 2 THEN "down"
    ELSE IF stuck \/ abandoned THEN "down"
    ELSE IF timely + slow = 0 THEN "unproven"
    ELSE IF 10 * timely >= 9 * (timely + slow) THEN "healthy"
    ELSE IF timely = 0 THEN "down"
    ELSE "degraded"

Health ==
    IF Mutation = "stale-as-fresh" /\ queueOk /\ kind = "metered" /\ ledger = "stale"
        THEN IF timely > 0 THEN "healthy" ELSE "unproven"
    ELSE IF Mutation = "unreadable-as-healthy" /\ ~queueOk THEN "unproven"
    ELSE IF Mutation = "timeout-ignored" /\ queueOk /\ stuck /\ ~abandoned /\ refused < 2
            /\ ~(kind = "metered" /\ ledger = "stale")
        THEN IF timely + slow = 0 THEN "unproven" ELSE IF 10 * timely >= 9 * (timely + slow) THEN "healthy" ELSE "degraded"
    ELSE IF Mutation = "refusals-ignored" /\ queueOk /\ refused >= 2 /\ ~stuck /\ ~abandoned
            /\ ~(kind = "metered" /\ ledger = "stale")
        THEN IF timely + slow = 0 THEN "unproven" ELSE IF 10 * timely >= 9 * (timely + slow) THEN "healthy" ELSE "degraded"
    ELSE SpecHealth

ListedIdle == IF pageOk THEN idle ELSE 1

Assignable(h) ==
    \/ h = "healthy"
    \/ h = "degraded" /\ sampleIn
    \/ h = "unproven" /\ ListedIdle > 0
    \/ Mutation = "no-evidence-admitted" /\ h = "unproven" /\ sampleIn

RawSlots ==
    IF kind = "metered"
    THEN IF ledger = "minutes" \/ (Mutation = "stale-as-fresh" /\ ledger = "stale")
         THEN MaxConcurrency - running ELSE 0
    ELSE ListedIdle

Slots ==
    IF Mutation = "down-with-capacity" THEN RawSlots
    ELSE IF Assignable(Health) THEN RawSlots ELSE 0

SpecSlots == IF Assignable(SpecHealth) /\ ~(Mutation = "no-evidence-admitted" /\ SpecHealth = "unproven" /\ ListedIdle = 0)
             THEN RawSlots ELSE 0

Bad == {"slow", "disconnect", "abandon", "timeout", "refuse", "unread", "stale"}

Init ==
    /\ kind \in {"self", "metered"}
    /\ timely = 0 /\ slow = 0 /\ abandoned = FALSE /\ stuck = FALSE /\ refused = 0
    /\ queueOk \in BOOLEAN /\ pageOk \in BOOLEAN /\ idle \in 0..1
    /\ ledger \in IF kind = "metered" THEN {"minutes", "empty", "stale"} ELSE {"minutes"}
    /\ sampleIn \in BOOLEAN
    /\ running = 0 /\ resumed = FALSE /\ act = "init"
    /\ qd = 0 /\ idleTicks = 0

Keep(changed) == TRUE

Pickup ==
    /\ timely' = IF timely < 2 THEN timely + 1 ELSE 2
    /\ abandoned' = FALSE
    /\ act' = "pickup"
    /\ UNCHANGED <<kind, slow, stuck, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

SlowPickup ==
    /\ ~resumed \/ stuck
    /\ slow' = 1 /\ stuck' = FALSE
    /\ act' = "slow"
    /\ UNCHANGED <<kind, timely, abandoned, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

Disconnect ==
    /\ ~resumed /\ timely > 0
    /\ timely' = timely - 1 /\ slow' = 1
    /\ act' = "disconnect"
    /\ UNCHANGED <<kind, abandoned, stuck, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

Timeout ==
    /\ ~resumed /\ ~stuck
    /\ stuck' = TRUE /\ act' = "timeout"
    /\ UNCHANGED <<kind, timely, slow, abandoned, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

Abandon ==
    /\ ~resumed /\ stuck
    /\ abandoned' = TRUE /\ stuck' = FALSE /\ act' = "abandon"
    /\ UNCHANGED <<kind, timely, slow, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

Refuse ==
    /\ ~resumed
    /\ refused' = IF refused < 2 THEN refused + 1 ELSE 2
    /\ act' = "refuse"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

Sustain ==
    /\ refused > 0
    /\ refused' = 0 /\ act' = "sustain"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

ExpireSlow ==
    /\ slow > 0
    /\ slow' = 0 /\ act' = "expire"
    /\ UNCHANGED <<kind, timely, abandoned, stuck, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

ExpireWindow ==
    /\ ~resumed
    /\ timely' = 0 /\ slow' = 0 /\ abandoned' = FALSE /\ refused' = 0 /\ act' = "expire"
    /\ UNCHANGED <<kind, stuck, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

ReadQueue(ok) ==
    /\ ok \/ ~resumed
    /\ queueOk' = ok /\ act' = IF ok THEN "read" ELSE "unread"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, pageOk, idle, ledger, sampleIn, running, resumed, qd, idleTicks>>

ReadPage(ok, n) ==
    /\ pageOk' = ok /\ idle' = n /\ act' = "page"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, ledger, sampleIn, running, resumed, qd, idleTicks>>

ReadLedger(l) ==
    /\ kind = "metered"
    /\ l # "stale" \/ ~resumed
    /\ ledger' = l /\ act' = IF l = "stale" THEN "stale" ELSE "ledger"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle, sampleIn, running, resumed, qd, idleTicks>>

Sample(b) ==
    /\ sampleIn' = b /\ act' = "sample"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle, ledger, running, resumed, qd, idleTicks>>

Resume ==
    /\ ~resumed
    /\ resumed' = TRUE /\ act' = "resume"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle, ledger, sampleIn, running, qd, idleTicks>>

Enqueue ==
    /\ qd = 0
    /\ qd' = 1 /\ act' = "enqueue"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle, ledger, sampleIn, running, resumed, idleTicks>>

Waiting == SpecHealth = "healthy" /\ SpecSlots > 0 /\ qd > 0

Cycle ==
    /\ act' = "cycle"
    /\ IF Waiting /\ Slots > 0
       THEN /\ qd' = 0 /\ idleTicks' = 0
            /\ running' = IF kind = "metered" THEN running + 1 ELSE running
            /\ idle' = IF kind = "self" /\ pageOk THEN idle - 1 ELSE idle
       ELSE /\ idleTicks' = IF Waiting THEN IF idleTicks > StarveTicks THEN idleTicks ELSE idleTicks + 1 ELSE 0
            /\ UNCHANGED <<qd, running, idle>>
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, ledger, sampleIn, resumed>>

Finish ==
    /\ running > 0
    /\ running' = running - 1 /\ act' = "finish"
    /\ UNCHANGED <<kind, timely, slow, abandoned, stuck, refused, queueOk, pageOk, idle, ledger, sampleIn, resumed, qd, idleTicks>>

Next ==
    \/ Pickup \/ SlowPickup \/ Disconnect \/ Timeout \/ Abandon \/ Refuse \/ Sustain
    \/ ExpireSlow \/ ExpireWindow
    \/ \E ok \in BOOLEAN : ReadQueue(ok)
    \/ \E ok \in BOOLEAN, n \in 0..1 : ReadPage(ok, n)
    \/ \E l \in {"minutes", "empty", "stale"} : ReadLedger(l)
    \/ \E b \in BOOLEAN : Sample(b)
    \/ Resume \/ Enqueue \/ Cycle \/ Finish

Spec == Init /\ [][Next]_vars

LiveSpec ==
    /\ Spec
    /\ WF_vars(Pickup) /\ WF_vars(Sustain) /\ WF_vars(ExpireSlow)
    /\ WF_vars(SlowPickup) /\ WF_vars(ReadQueue(TRUE))
    /\ WF_vars(Resume)
    /\ WF_vars(ReadLedger("minutes"))

(* Safety *)
TypeOK == timely \in 0..2 /\ slow \in 0..1 /\ refused \in 0..2 /\ running \in 0..MaxConcurrency

\* Assignment needs readable, fresh data and evidence: a pickup in the window
\* or an idle registered runner listed now.
NoAssignmentWithoutEvidence ==
    Slots > 0 =>
        /\ queueOk
        /\ (kind = "metered" => ledger = "minutes")
        /\ (timely > 0 \/ ListedIdle > 0)
UnhealthyZeroCapacity == SpecHealth = "down" => Slots = 0
StaleOrUnreadableZero == (~queueOk \/ (kind = "metered" /\ ledger # "minutes")) => Slots = 0
HealthyHasFreshPickup == Health = "healthy" => timely > 0
SlotsMatchSpec == Slots = SpecSlots
WorkConservation == idleTicks <= StarveTicks

\* Monotone in evidence: a step from down to healthy is new evidence (a pickup,
\* a sustained start, a fresh queue read or a fresh ledger), never a bad event.
NoFlapToHealthy ==
    [][(SpecHealth = "down" /\ SpecHealth' = "healthy") => act' \in {"pickup", "sustain", "read", "ledger"}]_vars
BadEvidenceNeverImproves ==
    [][act' \in Bad => ~(SpecHealth # "healthy" /\ SpecHealth' = "healthy")]_vars

(* Liveness: a pool that resumes picking up eventually becomes healthy. *)
Recovers == resumed ~> (SpecHealth = "healthy")
=============================================================================
