--------------------- MODULE AwsTopicComponentRouting ---------------------
Topics == {"orders", "dead"}
Inputs == Topics \cup {"other"}
VARIABLES input, captured, routed, orderGrant, deadGrant, membersCurrent, active, phase,
          effect, disclosed, unknown, dispatchProof, disclosureProof
vars == <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, phase,
          effect, disclosed, unknown, dispatchProof, disclosureProof>>
Init == /\ input \in Inputs /\ captured = "none" /\ routed = "none"
        /\ orderGrant \in BOOLEAN /\ deadGrant \in BOOLEAN /\ membersCurrent = TRUE /\ active = TRUE
        /\ phase = "idle" /\ effect = "none" /\ disclosed = FALSE
        /\ unknown = FALSE /\ dispatchProof = FALSE /\ disclosureProof = FALSE
Allowed == (captured = "orders" /\ orderGrant) \/ (captured = "dead" /\ deadGrant)
Capture == /\ phase = "idle" /\ captured' = input /\ phase' = "captured"
           /\ UNCHANGED <<input, routed, orderGrant, deadGrant, membersCurrent, active, effect, disclosed, unknown, dispatchProof, disclosureProof>>
Edit == /\ input' \in Inputs
        /\ UNCHANGED <<captured, routed, orderGrant, deadGrant, membersCurrent, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof>>
Route == /\ phase = "captured" /\ routed' = IF captured \in Topics THEN captured ELSE "none"
         /\ phase' = "routed"
         /\ UNCHANGED <<input, captured, orderGrant, deadGrant, membersCurrent, active, effect, disclosed, unknown, dispatchProof, disclosureProof>>
WithdrawOrders == /\ orderGrant /\ orderGrant' = FALSE
                  /\ UNCHANGED <<input, captured, routed, deadGrant, membersCurrent, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof>>
WithdrawDead == /\ deadGrant /\ deadGrant' = FALSE
                /\ UNCHANGED <<input, captured, routed, orderGrant, membersCurrent, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof>>
Invalidate == /\ membersCurrent /\ membersCurrent' = FALSE
              /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, phase, effect, disclosed, unknown, dispatchProof, disclosureProof>>
Dispatch == /\ phase = "routed" /\ active /\ membersCurrent /\ Allowed /\ routed = captured
            /\ effect' = routed /\ phase' = "pending"
            /\ dispatchProof' = (active /\ membersCurrent /\ Allowed /\ routed = captured /\ captured \in Topics)
            /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, disclosed, unknown, disclosureProof>>
Disclose == /\ phase = "pending" /\ active /\ membersCurrent /\ Allowed
            /\ disclosed' = TRUE /\ phase' = "done"
            /\ disclosureProof' = (active /\ membersCurrent /\ Allowed /\ effect = captured)
            /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, effect, unknown, dispatchProof>>
Unknown == /\ phase \in {"routed", "pending"} /\ phase' = "done" /\ unknown' = TRUE
           /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, effect, disclosed, dispatchProof, disclosureProof>>
Next == Capture \/ Edit \/ Route \/ WithdrawOrders \/ WithdrawDead \/ Invalidate \/ Close \/ Dispatch \/ Disclose \/ Unknown
Spec == Init /\ [][Next]_vars
TypeOK == /\ input \in Inputs /\ captured \in Inputs \cup {"none"} /\ routed \in Topics \cup {"none"}
          /\ orderGrant \in BOOLEAN /\ deadGrant \in BOOLEAN /\ membersCurrent \in BOOLEAN /\ active \in BOOLEAN
          /\ phase \in {"idle", "captured", "routed", "pending", "done"}
          /\ effect \in Topics \cup {"none"}
          /\ disclosed \in BOOLEAN /\ unknown \in BOOLEAN
          /\ dispatchProof \in BOOLEAN /\ disclosureProof \in BOOLEAN
AuthorizedRoute == effect # "none" => dispatchProof /\ effect = captured
AuthorizedDisclosure == disclosed => disclosureProof /\ effect = captured
NoAmbiguousResult == ~(disclosed /\ unknown)
WitnessOrders == ~(effect = "orders")
WitnessDead == ~(effect = "dead")
WitnessUnknown == ~unknown
WitnessOtherUnknown == ~(captured = "other" /\ phase = "done" /\ unknown /\ effect = "none")
WitnessEdit == ~(phase = "pending" /\ input # captured)
WitnessWithdraw == ~(phase = "pending" /\ ~Allowed)
WitnessInvalidation == ~(phase = "pending" /\ ~membersCurrent)
=============================================================================
