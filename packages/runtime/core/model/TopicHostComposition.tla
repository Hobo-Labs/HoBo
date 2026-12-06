---------------------- MODULE TopicHostComposition ----------------------
EXTENDS Naturals
Topics == {"a", "b"}
VARIABLES sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active,
          decision, constructionProof, topic, grant, phase, effect, disclosed,
          unknown, dispatchProof, disclosureProof, checked, limitsAvailable,
          limitsProof, limitsExpired
vars == <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active,
          decision, constructionProof, topic, grant, phase, effect, disclosed,
          unknown, dispatchProof, disclosureProof, checked, limitsAvailable,
          limitsProof, limitsExpired>>
Current == active /\ sourceA /\ sourceB
Init == /\ sameLifecycle \in BOOLEAN /\ uniqueRoutes \in BOOLEAN /\ flatSources \in BOOLEAN
        /\ sameLimits \in BOOLEAN /\ sourceA = TRUE /\ sourceB = TRUE /\ active = TRUE
        /\ decision = "unchecked" /\ constructionProof = FALSE
        /\ topic \in Topics /\ grant \in BOOLEAN /\ phase = "idle" /\ effect = "none"
        /\ disclosed = FALSE /\ unknown = FALSE /\ dispatchProof = FALSE /\ disclosureProof = FALSE
        /\ checked = 0 /\ limitsAvailable = FALSE /\ limitsProof = FALSE /\ limitsExpired = FALSE
Accept == /\ decision = "unchecked" /\ sameLifecycle /\ uniqueRoutes /\ flatSources /\ Current
          /\ decision' = "accepted" /\ constructionProof' = (sameLifecycle /\ uniqueRoutes /\ flatSources /\ Current)
          /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
Reject == /\ decision = "unchecked" /\ (~sameLifecycle \/ ~uniqueRoutes \/ ~flatSources \/ ~Current)
          /\ decision' = "rejected"
          /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
RevokeA == /\ sourceA /\ sourceA' = FALSE
           /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
RevokeB == /\ sourceB /\ sourceB' = FALSE
           /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
Withdraw == /\ grant /\ grant' = FALSE
            /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
Dispatch == /\ decision = "accepted" /\ phase = "idle" /\ Current /\ grant
            /\ effect' = topic /\ phase' = "pending" /\ dispatchProof' = (Current /\ grant /\ effect' = topic)
            /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, disclosed, unknown, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
Disclose == /\ phase = "pending" /\ Current /\ grant
            /\ disclosed' = TRUE /\ phase' = "done" /\ disclosureProof' = (Current /\ grant /\ effect = topic)
            /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, effect, unknown, dispatchProof, checked, limitsAvailable, limitsProof, limitsExpired>>
Unknown == /\ decision = "accepted" /\ phase \in {"idle", "pending"}
           /\ unknown' = TRUE /\ phase' = "done"
           /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, effect, disclosed, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof, limitsExpired>>
CheckLimit == /\ decision = "accepted" /\ Current /\ ~limitsExpired /\ checked < 2 /\ checked' = checked + 1
              /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, limitsAvailable, limitsProof, limitsExpired>>
DiscloseLimits == /\ decision = "accepted" /\ Current /\ checked = 2 /\ sameLimits /\ ~limitsExpired /\ ~limitsAvailable
                  /\ limitsAvailable' = TRUE /\ limitsProof' = (Current /\ checked = 2 /\ sameLimits /\ ~limitsExpired)
                  /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsExpired>>
LimitTimeout == /\ decision = "accepted" /\ ~limitsExpired /\ ~limitsAvailable /\ limitsExpired' = TRUE
                /\ UNCHANGED <<sameLifecycle, uniqueRoutes, flatSources, sameLimits, sourceA, sourceB, active, decision, constructionProof, topic, grant, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, checked, limitsAvailable, limitsProof>>
Next == LimitTimeout \/ Accept \/ Reject \/ RevokeA \/ RevokeB \/ Close \/ Withdraw \/ Dispatch \/ Disclose \/ Unknown \/ CheckLimit \/ DiscloseLimits
Spec == Init /\ [][Next]_vars
TypeOK == /\ decision \in {"unchecked", "accepted", "rejected"} /\ phase \in {"idle", "pending", "done"}
          /\ topic \in Topics /\ effect \in Topics \cup {"none"} /\ checked \in 0..2
          /\ sameLifecycle \in BOOLEAN /\ uniqueRoutes \in BOOLEAN /\ flatSources \in BOOLEAN /\ sameLimits \in BOOLEAN
          /\ sourceA \in BOOLEAN /\ sourceB \in BOOLEAN /\ active \in BOOLEAN /\ grant \in BOOLEAN
          /\ constructionProof \in BOOLEAN /\ disclosed \in BOOLEAN /\ unknown \in BOOLEAN
          /\ dispatchProof \in BOOLEAN /\ disclosureProof \in BOOLEAN /\ limitsAvailable \in BOOLEAN /\ limitsProof \in BOOLEAN /\ limitsExpired \in BOOLEAN
ValidConstruction == decision = "accepted" => constructionProof
ValidDispatch == effect # "none" => dispatchProof /\ effect = topic
ValidDisclosure == disclosed => disclosureProof /\ effect = topic
ValidLimits == limitsAvailable => limitsProof
ExclusiveResult == ~(disclosed /\ unknown)
WitnessA == ~(effect = "a")
WitnessB == ~(effect = "b")
WitnessRevokedPending == ~(phase = "pending" /\ ~sourceB)
WitnessUnknown == ~unknown
WitnessTimeout == ~limitsExpired
WitnessLimits == ~limitsAvailable
WitnessRejectedLifecycle == ~(decision = "rejected" /\ ~sameLifecycle)
WitnessRejectedNesting == ~(decision = "rejected" /\ ~flatSources)
WitnessRejectedRoutes == ~(decision = "rejected" /\ ~uniqueRoutes)
=============================================================================
