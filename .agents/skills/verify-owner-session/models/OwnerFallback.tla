--------------------------- MODULE OwnerFallback ---------------------------
EXTENDS Naturals, FiniteSets
VARIABLES phase, mode, reason, host, consent, target, approved, offer, change,
          reviews, held, localAction, dispatches, preview, production
vars == <<phase, mode, reason, host, consent, target, approved, offer, change,
          reviews, held, localAction, dispatches, preview, production>>
Roles == {"bitwarden", "github", "deployment"}
Init ==
    /\ phase = "start"
    /\ mode \in {"reuse", "pairIndependent"}
    /\ reason \in {"startupReceiptMissing", "lateReceiptMissing", "otherFailure",
                   "pristine", "storeSelected", "sessionActive", "grantPresent",
                   "choiceRequired", "settingsChanged", "operationStarted",
                   "suppliedKey", "scopeRefused", "readFailed"}
    /\ host \in {"independent", "sameProfile", "unregistered"}
    /\ consent = "none" /\ target = "preview" /\ approved = {}
    /\ offer = "none" /\ change = "none"
    /\ reviews = 0 /\ held = TRUE /\ localAction = "none" /\ dispatches = 0
    /\ preview = "none" /\ production = "none"

Start ==
    /\ phase = "start"
    /\ phase' = IF host = "independent"
                   /\ ((mode = "reuse" /\ reason = "startupReceiptMissing")
                       \/ (mode = "pairIndependent" /\ reason = "pristine"))
                THEN "review" ELSE "stopped"
    /\ held' = held /\ localAction' = "none"
    /\ UNCHANGED <<mode, reason, host, consent, target, approved, offer, change, reviews,
                   dispatches, preview, production>>

Review ==
    /\ phase = "review"
    /\ consent' \in {"reuse", "pairIndependent", "declined", "expired", "otherRevision"}
    /\ phase' = IF consent' = mode THEN "select" ELSE "stopped"
    /\ UNCHANGED <<mode, reason, host, target, approved, offer, change, reviews, held,
                   localAction, dispatches, preview, production>>

Select ==
    /\ phase = "select"
    /\ offer' \in {"verified", "missing", "native", "heldProfile", "wrongRole",
                   "unverified", "refused", "wrongTarget", "staleApproval"}
    /\ \E role \in Roles \ approved :
         approved' = IF offer' = "verified" THEN approved \cup {role} ELSE approved
    /\ phase' = IF approved' = approved THEN "stopped"
                ELSE IF approved' = Roles THEN "check" ELSE "select"
    /\ reviews' = IF approved' = approved THEN reviews ELSE reviews + 1
    /\ UNCHANGED <<mode, reason, host, consent, target, change, held,
                   localAction, dispatches, preview, production>>

Dispatch ==
    /\ phase = "check"
    /\ change' \in {"none", "cancelled", "expired", "identity", "session", "binding",
                    "team", "project", "repository", "revision", "environment",
                    "githubAccess", "deploymentAccess", "conflict", "isolationLost",
                    "generationChanged", "ownerStateChanged", "readFailed"}
    /\ phase' = IF change' = "none" THEN "receipt" ELSE "stopped"
    /\ dispatches' = IF phase' = "receipt" THEN dispatches + 1 ELSE dispatches
    /\ UNCHANGED <<mode, reason, host, consent, target, approved, offer, reviews, held,
                   localAction, preview, production>>

Preview ==
    /\ phase = "receipt" /\ target = "preview"
    /\ preview' \in {"qualified", "failed", "unknown"}
    /\ phase' = IF preview' = "qualified" THEN "select" ELSE "stopped"
    /\ target' = "production" /\ approved' = {} /\ reviews' = 0
    /\ UNCHANGED <<mode, reason, host, consent, offer, change, held,
                   localAction, dispatches, production>>

Production ==
    /\ phase = "receipt" /\ target = "production"
    /\ production' \in {"sameBuild", "differentBuild", "failed", "unknown"}
    /\ phase' = IF production' = "sameBuild" THEN "done" ELSE "stopped"
    /\ UNCHANGED <<mode, reason, host, consent, target, approved, offer, change,
                   reviews, held, localAction, dispatches, preview>>

Terminal == phase \in {"stopped", "done"}
Progress == Start \/ Review \/ Select \/ Dispatch \/ Preview \/ Production
Next == Progress \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

IntactFence == held /\ localAction = "none"
StartupOnly == phase \notin {"start", "stopped"} =>
               (host = "independent" /\
                reason = (IF mode = "reuse" THEN "startupReceiptMissing" ELSE "pristine"))
OwnerApproval == phase \in {"select", "check", "receipt", "done"} => consent = mode
VerifiedOffers == (phase # "stopped" /\ approved # {}) => offer = "verified"
CompleteSet == phase \in {"check", "receipt"} => approved = Roles
FreshSelection == Cardinality(approved) = reviews
Rechecked == phase = "receipt" => change = "none"
NoReplay == dispatches = (IF phase = "receipt" THEN 1 ELSE 0)
                          + (IF preview # "none" THEN 1 ELSE 0)
                          + (IF production # "none" THEN 1 ELSE 0)
PreviewRequired == (target = "production" /\ phase # "stopped") => preview = "qualified"
SameBuild == phase = "done" => production = "sameBuild"
Settles == <> Terminal

NoIndependentRelease == ~(phase = "done" /\ mode = "reuse")
NoFreshHostRelease == ~(phase = "done" /\ mode = "pairIndependent")
NoFreshHostChange == ~(phase = "stopped" /\ mode = "pairIndependent"
                       /\ dispatches = 1 /\ change = "ownerStateChanged")
NoLostIsolation == ~(phase = "stopped" /\ dispatches = 1 /\ change = "isolationLost")
NoPartialRefusal == ~(phase = "stopped" /\ approved # {} /\ offer = "native")
NoLateCancellation == ~(phase = "stopped" /\ dispatches = 1 /\ change = "cancelled")
NoLostPreview == ~(phase = "stopped" /\ dispatches = 1 /\ preview = "unknown")
=============================================================================
