------------------------- MODULE MessagingScopeStartup -------------------------
EXTENDS Naturals
CONSTANTS A, B
Hosts == {A, B}
VARIABLES revoked, stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin
vars == <<revoked, stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin>>
Init == /\ revoked = {} /\ stage = [h \in Hosts |-> "idle"]
        /\ badBegin = FALSE /\ badInvoke = FALSE /\ badComplete = FALSE
        /\ metadataRead = {} /\ badMetadata = FALSE /\ independentMetadata = FALSE /\ independentBegin = FALSE
Begin(h) == /\ stage[h] = "idle" /\ h \notin revoked
            /\ stage' = [stage EXCEPT ![h] = "pending"]
            /\ badBegin' = (badBegin \/ h \in revoked)
            /\ independentBegin' = (independentBegin \/ (h = B /\ A \in revoked))
            /\ UNCHANGED <<revoked, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata>>
Invoke(h) == /\ stage[h] = "pending" /\ h \notin revoked
             /\ stage' = [stage EXCEPT ![h] = "running"]
             /\ badInvoke' = (badInvoke \/ h \in revoked)
             /\ UNCHANGED <<revoked, badBegin, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin>>
Complete(h) == /\ stage[h] = "running" /\ h \notin revoked
               /\ stage' = [stage EXCEPT ![h] = "started"]
               /\ badComplete' = (badComplete \/ h \in revoked)
               /\ UNCHANGED <<revoked, badBegin, badInvoke, metadataRead, badMetadata, independentMetadata, independentBegin>>
Revoke(h) == /\ h \notin revoked /\ revoked' = revoked \cup {h}
             /\ UNCHANGED <<stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin>>
ReadMetadata(h) == /\ h \notin revoked
                   /\ metadataRead' = metadataRead \cup {h}
                   /\ badMetadata' = (badMetadata \/ h \in revoked)
                   /\ independentMetadata' = (independentMetadata \/ (h = B /\ A \in revoked))
                   /\ UNCHANGED <<revoked, stage, badBegin, badInvoke, badComplete, independentBegin>>
Next == \E h \in Hosts: Begin(h) \/ Invoke(h) \/ Complete(h) \/ Revoke(h) \/ ReadMetadata(h)
Spec == Init /\ [][Next]_vars
TypeOK == /\ revoked \subseteq Hosts /\ stage \in [Hosts -> {"idle", "pending", "running", "started"}]
          /\ badBegin \in BOOLEAN /\ badInvoke \in BOOLEAN /\ badComplete \in BOOLEAN
          /\ metadataRead \subseteq Hosts /\ badMetadata \in BOOLEAN /\ independentMetadata \in BOOLEAN /\ independentBegin \in BOOLEAN
NoRevokedBegin == ~badBegin
NoRevokedInvoke == ~badInvoke
NoRevokedComplete == ~badComplete
NoRevokedMetadata == ~badMetadata
WitnessIndependentStart == ~(independentBegin /\ stage[B] = "started")
WitnessIndependentMetadata == ~independentMetadata
=============================================================================
