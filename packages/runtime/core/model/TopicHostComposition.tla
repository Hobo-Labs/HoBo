---------------------- MODULE TopicHostComposition ----------------------
EXTENDS Naturals
Topics == {"a", "b"}
VARIABLES sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active,
          decision, constructionProof, topic, grant, phase, effect, disclosed,
          unknown, dispatchProof, disclosureProof, checked, limitsAvailable,
          limitsProof
vars == <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active,
          decision, constructionProof, topic, grant, phase, effect, disclosed,
          unknown, dispatchProof, disclosureProof, checked, limitsAvailable,
          limitsProof>>
Current == active /\ sourceA /\ sourceB
Init == /\ sameLifecycle \in BOOLEAN /\ uniqueRoutes \in BOOLEAN /\ flatSources \in BOOLEAN
        /\ sameLimits \in BOOLEAN /\ sourceA = TRUE /\ sourceB = TRUE /\ active = TRUE
        /\ decision = "unchecked" /\ constructionProof = FALSE
        /\ topic \in Topics /\ grant \in BOOLEAN /\ phase = "idle" /\ effect = "none"
        /\ disclosed = FALSE /\ unknown = FALSE /\ dispatchProof = FALSE /\ disclosureProof = FALSE
        /\ checked = 0 /\ limitsAvailable = FALSE /\ limitsProof = FALSE
Accept == /\ decision = "unchecked" /\ sameLifecycle /\ uniqueRoutes /\ flatSources /\ Current
          /\ decision' = "accepted" /\ constructionProof' = (sameLifecycle /\ uniqueRoutes /\ flatSources /\ Current)
          /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
Reject == /\ decision = "unchecked" /\ (~sameLifecycle \/ ~uniqueRoutes \/ ~flatSources \/ ~Current)
          /\ decision' = "rejected"
          /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
RevokeA == /\ sourceA /\ sourceA' = FALSE
           /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
RevokeB == /\ sourceB /\ sourceB' = FALSE
           /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
Withdraw == /\ grant /\ grant' = FALSE
            /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
Dispatch == /\ decision = "accepted" /\ phase = "idle" /\ Current /\ grant
            /\ effect' = topic /\ phase' = "pending" /\ dispatchProof' = (Current /\ grant /\ effect' = topic)
            /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, disclosed, unknown, disclosureProof, checked, limitsAvailable, limitsProof>>
Disclose == /\ phase = "pending" /\ Current /\ grant
            /\ disclosed' = TRUE /\ phase' = "done" /\ disclosureProof' = (Current /\ grant /\ effect = topic)
            /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, effect, unknown, dispatchProof, checked, limitsAvailable, limitsProof>>
Unknown == /\ decision = "accepted" /\ phase \in {"idle", "pending"}
           /\ unknown' = TRUE /\ phase' = "done"
           /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, effect, disclosed, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
CheckLimit == /\ decision = "accepted" /\ Current /\ checked < 2 /\ checked' = checked + 1
              /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, limitsAvailable, limitsProof>>
DiscloseLimits == /\ decision = "accepted" /\ Current /\ checked = 2 /\ sameLimits /\ ~limitsAvailable
                  /\ limitsAvailable' = TRUE /\ limitsProof' = (Current /\ checked = 2 /\ sameLimits)
                  /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked>>
Next == Accept \/ Reject \/ RevokeA \/ RevokeB \/ Close \/ Withdraw \/ Dispatch \/ Disclose \/ Unknown \/ CheckLimit \/ DiscloseLimits
Spec == Init /\ [][Next]_vars
TypeOK == /\ decision \in {"unchecked", "accepted", "rejected"} /\ phase \in {"idle", "pending", "done"}
          /\ topic \in Topics /\ effect \in Topics \cup {"none"} /\ checked \in 0..2
          /\ sameLifecycle \in BOOLEAN /\ uniqueRoutes \in BOOLEAN /\ flatSources \in BOOLEAN /\ sameLimits \in BOOLEAN
          /\ sourceA \in BOOLEAN /\ sourceB \in BOOLEAN /\ active \in BOOLEAN /\ grant \in BOOLEAN
          /\ constructionProof \in BOOLEAN /\ disclosed \in BOOLEAN /\ unknown \in BOOLEAN
          /\ dispatchProof \in BOOLEAN /\ disclosureProof \in BOOLEAN /\ limitsAvailable \in BOOLEAN /\ limitsProof \in BOOLEAN
ValidConstruction == decision = "accepted" => constructionProof
ValidDispatch == effect # "none" => dispatchProof /\ effect = topic
ValidDisclosure == disclosed => disclosureProof /\ effect = topic
ValidLimits == limitsAvailable => limitsProof
ExclusiveResult == ~(disclosed /\ unknown)
WitnessA == ~(effect = "a")
WitnessB == ~(effect = "b")
WitnessRevokedPending == ~(phase = "pending" /\ ~sourceB)
WitnessUnknown == ~unknown
WitnessLimits == ~limitsAvailable
WitnessRejectedLifecycle == ~(decision = "rejected" /\ ~sameLifecycle)
WitnessRejectedNesting == ~(decision = "rejected" /\ ~flatSources)
WitnessRejectedRoutes == ~(decision = "rejected" /\ ~uniqueRoutes)
=============================================================================
