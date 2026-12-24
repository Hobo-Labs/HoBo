------------------- MODULE RollbackExecutionFence -------------------
EXTENDS Naturals, FiniteSets
\* One request key, two distinct attempt tokens, one atomic journal. A
\* response may be lost or forged; the stored claim is assumed truthful. A retry
\* may take over an attempt that names its Set while the base is unchanged.
CONSTANTS Workers, CheckUnique, CheckStored, CheckAck, CheckLegacy, CheckNamed, CheckBase
None == "none"
Other(w) == CHOOSE v \in Workers : v # w
VARIABLES protocol, owner, phase, reply, effects, badOwner, badReply, badLegacy,
          named, landed, changes
base == <<named, landed, changes>>
vars == <<protocol, owner, phase, reply, effects, badOwner, badReply, badLegacy,
          named, landed, changes>>

Init == /\ protocol \in {"current", "legacy"}
        /\ owner = None /\ phase = [w \in Workers |-> "new"]
        /\ reply = [w \in Workers |-> None] /\ effects = {}
        /\ badOwner = FALSE /\ badReply = FALSE /\ badLegacy = FALSE
        /\ named \in BOOLEAN /\ landed = {} /\ changes = 0

Claim(w) == /\ phase[w] = "new"
            /\ (owner = None \/ ~CheckUnique)
            /\ owner' = w /\ reply' = [reply EXCEPT ![w] = w]
            /\ phase' = [phase EXCEPT ![w] = "observed"]
            /\ UNCHANGED <<protocol, effects, badOwner, badReply, badLegacy, base>>
Compete(w) == /\ phase[w] = "new" /\ owner # None
              /\ reply' = [reply EXCEPT ![w] = owner]
              /\ phase' = [phase EXCEPT ![w] = "observed"]
              /\ UNCHANGED <<protocol, owner, effects, badOwner, badReply, badLegacy, base>>
CommitLost(w) == /\ phase[w] = "new" /\ owner = None
                 /\ owner' = w /\ phase' = [phase EXCEPT ![w] = "lost"]
                 /\ UNCHANGED <<protocol, reply, effects, badOwner, badReply, badLegacy, base>>
FailBefore(w) == /\ phase[w] = "new"
                 /\ phase' = [phase EXCEPT ![w] = "lost"]
                 /\ UNCHANGED <<protocol, owner, reply, effects, badOwner, badReply, badLegacy, base>>
ForgedAck(w) == /\ phase[w] = "new"
                /\ reply' = [reply EXCEPT ![w] = w]
                /\ phase' = [phase EXCEPT ![w] = "observed"]
                /\ UNCHANGED <<protocol, owner, effects, badOwner, badReply, badLegacy, base>>
WrongAck(w) == /\ phase[w] = "new" /\ owner = None
               /\ owner' = w /\ reply' = [reply EXCEPT ![w] = Other(w)]
               /\ phase' = [phase EXCEPT ![w] = "observed"]
               /\ UNCHANGED <<protocol, effects, badOwner, badReply, badLegacy, base>>
Resume(w) == /\ phase[w] = "new" /\ owner # None /\ owner # w
             /\ (named \/ ~CheckNamed) /\ landed = {}
             /\ owner' = w /\ reply' = [reply EXCEPT ![w] = w]
             /\ phase' = [phase EXCEPT ![w] = "observed"]
             /\ UNCHANGED <<protocol, effects, badOwner, badReply, badLegacy, base>>
Effect(w) == /\ phase[w] = "observed"
             /\ (owner = w \/ ~CheckStored)
             /\ (reply[w] = w \/ ~CheckAck)
             /\ (protocol = "current" \/ ~CheckLegacy)
             /\ effects' = effects \cup {w}
             /\ badOwner' = (badOwner \/ owner # w)
             /\ badReply' = (badReply \/ reply[w] # w)
             /\ badLegacy' = (badLegacy \/ protocol = "legacy")
             /\ phase' = [phase EXCEPT ![w] = "done"]
             /\ UNCHANGED <<protocol, owner, reply, base>>
Land(w) == /\ w \in effects /\ w \notin landed
           /\ landed' = landed \cup {w}
           /\ changes' = IF landed = {} \/ ~CheckBase THEN changes + 1 ELSE changes
           /\ UNCHANGED <<protocol, owner, phase, reply, effects, badOwner, badReply,
                          badLegacy, named>>
Done == UNCHANGED vars
Next == (\E w \in Workers : Claim(w) \/ Compete(w) \/ CommitLost(w)
                      \/ FailBefore(w) \/ ForgedAck(w) \/ WrongAck(w) \/ Resume(w)
                      \/ Effect(w) \/ Land(w))
        \/ Done
Spec == Init /\ [][Next]_vars
TypeOK == /\ protocol \in {"current", "legacy"}
          /\ owner \in Workers \cup {None}
          /\ phase \in [Workers -> {"new", "lost", "observed", "done"}]
          /\ reply \in [Workers -> Workers \cup {None}]
          /\ effects \subseteq Workers
          /\ badOwner \in BOOLEAN /\ badReply \in BOOLEAN /\ badLegacy \in BOOLEAN
          /\ named \in BOOLEAN /\ landed \subseteq effects /\ changes \in 0..2
AtMostOneEffect == ~named => Cardinality(effects) <= 1
AtMostOneSetChange == changes <= 1
StoredClaimBeforeEffect == ~badOwner
MatchingAckBeforeEffect == ~badReply
NoUnfinishedLegacyEffect == ~badLegacy
=====================================================================
