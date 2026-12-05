------------------------ MODULE AwsSharedTopicBinding ------------------------
VARIABLES tableMatch, semanticsMatch, epochsMatch, membersMatch, topicsMatch, bound
vars == <<tableMatch, semanticsMatch, epochsMatch, membersMatch, topicsMatch, bound>>
Init == /\ tableMatch \in BOOLEAN /\ semanticsMatch \in BOOLEAN /\ epochsMatch \in BOOLEAN
        /\ membersMatch \in BOOLEAN /\ topicsMatch \in BOOLEAN /\ bound = FALSE
Bind == /\ ~bound /\ tableMatch /\ semanticsMatch /\ epochsMatch /\ membersMatch /\ topicsMatch
        /\ bound' = TRUE /\ UNCHANGED <<tableMatch, semanticsMatch, epochsMatch, membersMatch, topicsMatch>>
Next == Bind
Spec == Init /\ [][Next]_vars
TypeOK == /\ tableMatch \in BOOLEAN /\ semanticsMatch \in BOOLEAN /\ epochsMatch \in BOOLEAN
          /\ membersMatch \in BOOLEAN /\ topicsMatch \in BOOLEAN /\ bound \in BOOLEAN
ExactSharedBus == bound => tableMatch /\ semanticsMatch /\ epochsMatch /\ membersMatch /\ topicsMatch
WitnessBound == ~bound
=============================================================================
