------------------ MODULE AwsTopicSubscriptionBinding ------------------
VARIABLES allowed, authorized, active, inputGroup, capturedGroup, state,
          invalidDispatch, invalidDisclosure, outcome
vars == <<allowed, authorized, active, inputGroup, capturedGroup, state,
          invalidDispatch, invalidDisclosure, outcome>>
Init == /\ allowed \in BOOLEAN /\ authorized \in BOOLEAN /\ active = TRUE
        /\ inputGroup \in {"granted", "other"} /\ capturedGroup = "none"
        /\ state = "idle" /\ invalidDispatch = FALSE
        /\ invalidDisclosure = FALSE /\ outcome = "none"
Capture == /\ state = "idle" /\ state' = "captured" /\ capturedGroup' = inputGroup
           /\ UNCHANGED <<allowed, authorized, active, inputGroup, invalidDispatch, invalidDisclosure, outcome>>
Edit == /\ inputGroup' = IF inputGroup = "granted" THEN "other" ELSE "granted"
        /\ UNCHANGED <<allowed, authorized, active, capturedGroup, state, invalidDispatch, invalidDisclosure, outcome>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<allowed, active, inputGroup, capturedGroup, state, invalidDispatch, invalidDisclosure, outcome>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<allowed, authorized, inputGroup, capturedGroup, state, invalidDispatch, invalidDisclosure, outcome>>
Dispatch == /\ state = "captured" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted"
            /\ state' = "pending" /\ invalidDispatch' = (~allowed \/ ~authorized \/ ~active \/ capturedGroup # "granted")
            /\ UNCHANGED <<allowed, authorized, active, inputGroup, capturedGroup, invalidDisclosure, outcome>>
Accept == /\ state = "pending" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted"
          /\ state' = "done" /\ outcome' = "committed"
          /\ invalidDisclosure' = (~allowed \/ ~authorized \/ ~active \/ capturedGroup # "granted")
          /\ UNCHANGED <<allowed, authorized, active, inputGroup, capturedGroup, invalidDispatch>>
Unknown == /\ state = "pending" /\ state' = "done" /\ outcome' = "unknown"
           /\ UNCHANGED <<allowed, authorized, active, inputGroup, capturedGroup, invalidDispatch, invalidDisclosure>>
Next == Capture \/ Edit \/ Withdraw \/ Close \/ Dispatch \/ Accept \/ Unknown
Spec == Init /\ [][Next]_vars
TypeOK == /\ allowed \in BOOLEAN /\ authorized \in BOOLEAN /\ active \in BOOLEAN
          /\ inputGroup \in {"granted", "other"} /\ capturedGroup \in {"none", "granted", "other"}
          /\ state \in {"idle", "captured", "pending", "done"}
          /\ invalidDispatch \in BOOLEAN /\ invalidDisclosure \in BOOLEAN
          /\ outcome \in {"none", "committed", "unknown"}
AuthorizedDispatch == ~invalidDispatch
NoDisclosureAfterRevocation == ~invalidDisclosure
WitnessCommitted == outcome # "committed"
WitnessUnknown == outcome # "unknown"
WitnessCapturedEdit == ~(state = "pending" /\ inputGroup # capturedGroup)
=============================================================================
