------------------------- MODULE NamedComponentBindings -------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Names, Hosts, FirstHost, Job, Queue, Unbound
Kinds == {Job, Queue}
HostKind == [h \in Hosts |-> IF h = FirstHost THEN Job ELSE Queue]
VARIABLES binding, kind, declared, state
vars == <<binding, kind, declared, state>>
Init == /\ binding \in [Names -> Hosts]
        /\ kind \in [Names -> Kinds]
        /\ declared \in SUBSET (Names \cup {Unbound})
        /\ state = "idle"
Begin == /\ state = "idle"
         /\ declared = Names
         /\ \A a, b \in Names: a # b => binding[a] # binding[b]
         /\ \A n \in Names: kind[n] = HostKind[binding[n]]
         /\ state' = "started"
         /\ UNCHANGED <<binding, kind, declared>>
Next == Begin
Spec == Init /\ [][Next]_vars
TypeOK == /\ binding \in [Names -> Hosts]
          /\ kind \in [Names -> Kinds]
          /\ declared \subseteq (Names \cup {Unbound})
          /\ state \in {"idle", "started"}
EveryImportBound == state = "started" => declared = Names
DistinctScopes == state = "started" => \A a, b \in Names: a # b => binding[a] # binding[b]
MatchingKinds == state = "started" => \A n \in Names: kind[n] = HostKind[binding[n]]
WitnessStarted == state # "started"
=============================================================================
