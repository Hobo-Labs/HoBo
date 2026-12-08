---------------------- MODULE IacFinancialExpectation ----------------------
EXTENDS Naturals

Kinds == {"priced", "unpriced", "missing", "invalid"}
Modes == {"priced", "unpriced", "incomplete"}
Ids == {"first", "second"}
None == "none"

VARIABLES phase, submittedKind, reviewedKind, submittedId, capturedKind, capturedId,
          currentMode, currentId, allowUnpriced, admittedMode, admittedId, reason

vars == <<phase, submittedKind, reviewedKind, submittedId, capturedKind, capturedId,
          currentMode, currentId, allowUnpriced, admittedMode, admittedId, reason>>

Init ==
  /\ phase = "initial"
  /\ submittedKind = None /\ reviewedKind = None /\ submittedId = None
  /\ capturedKind = None /\ capturedId = None
  /\ currentMode = None /\ currentId = None
  /\ allowUnpriced = FALSE
  /\ admittedMode = None /\ admittedId = None
  /\ reason = None

Choose(kind, reviewed, mode, actual, allow) ==
  /\ phase = "initial"
  /\ kind \in Kinds /\ reviewed \in Ids
  /\ mode \in Modes /\ actual \in Ids /\ allow \in BOOLEAN
  /\ phase' = "submitted"
  /\ submittedKind' = kind /\ reviewedKind' = kind /\ submittedId' = reviewed
  /\ currentMode' = mode /\ currentId' = actual
  /\ allowUnpriced' = allow
  /\ UNCHANGED <<capturedKind, capturedId, admittedMode, admittedId, reason>>

Capture ==
  /\ phase = "submitted"
  /\ IF submittedKind \in {"priced", "unpriced"}
        THEN /\ phase' = "captured"
             /\ capturedKind' = submittedKind /\ capturedId' = submittedId
             /\ reason' = None
        ELSE /\ phase' = "rejected"
             /\ UNCHANGED <<capturedKind, capturedId>>
             /\ reason' = "invalid-mode"
  /\ UNCHANGED <<submittedKind, reviewedKind, submittedId, currentMode, currentId,
                 allowUnpriced, admittedMode, admittedId>>

ChangeSubmitted(kind, id) ==
  /\ phase = "captured" /\ kind \in Kinds /\ id \in Ids
  /\ submittedKind' = kind /\ submittedId' = id
  /\ UNCHANGED <<phase, reviewedKind, capturedKind, capturedId, currentMode, currentId,
                 allowUnpriced, admittedMode, admittedId, reason>>

ChangeCurrent(mode, id) ==
  /\ phase = "captured" /\ mode \in Modes /\ id \in Ids
  /\ currentMode' = mode /\ currentId' = id
  /\ UNCHANGED <<phase, submittedKind, reviewedKind, submittedId, capturedKind, capturedId,
                 allowUnpriced, admittedMode, admittedId, reason>>

Admit ==
  /\ phase = "captured"
  /\ capturedKind = currentMode /\ capturedId = currentId
  /\ (currentMode = "priced" \/ (currentMode = "unpriced" /\ allowUnpriced))
  /\ phase' = "admitted"
  /\ admittedMode' = currentMode /\ admittedId' = currentId
  /\ UNCHANGED <<submittedKind, reviewedKind, submittedId, capturedKind, capturedId,
                 currentMode, currentId, allowUnpriced, reason>>

Refuse ==
  /\ phase = "captured"
  /\ (capturedKind # currentMode \/ capturedId # currentId \/
      (currentMode = "unpriced" /\ ~allowUnpriced))
  /\ phase' = "rejected"
  /\ reason' = (IF capturedKind # currentMode THEN "mode-changed"
                ELSE IF capturedId # currentId THEN "identity-changed"
                ELSE "authorization-denied")
  /\ UNCHANGED <<submittedKind, reviewedKind, submittedId, capturedKind, capturedId,
                 currentMode, currentId, allowUnpriced, admittedMode, admittedId>>

Next ==
  \/ \E k \in Kinds, r \in Ids, m \in Modes, a \in Ids, p \in BOOLEAN:
       Choose(k, r, m, a, p)
  \/ Capture
  \/ \E k \in Kinds, i \in Ids: ChangeSubmitted(k, i)
  \/ \E m \in Modes, i \in Ids: ChangeCurrent(m, i)
  \/ Admit
  \/ Refuse

Spec == Init /\ [][Next]_vars
TypeOK ==
  /\ phase \in {"initial", "submitted", "captured", "rejected", "admitted"}
  /\ submittedKind \in Kinds \cup {None} /\ reviewedKind \in Kinds \cup {None}
  /\ capturedKind \in Kinds \cup {None}
  /\ submittedId \in Ids \cup {None} /\ capturedId \in Ids \cup {None}
  /\ currentMode \in Modes \cup {None} /\ currentId \in Ids \cup {None}
  /\ allowUnpriced \in BOOLEAN /\ admittedMode \in Modes \cup {None}
  /\ admittedId \in Ids \cup {None}
  /\ reason \in {None, "invalid-mode", "mode-changed", "identity-changed", "authorization-denied"}
ExplicitMode == phase = "admitted" =>
  /\ capturedKind \in {"priced", "unpriced"} /\ capturedKind = reviewedKind
ReviewedQuote == phase = "admitted" =>
  /\ admittedMode = capturedKind /\ admittedId = capturedId
AuthorizedBypass == phase = "admitted" /\ admittedMode = "unpriced" => allowUnpriced
ReasonSound ==
  /\ (phase # "rejected" => reason = None)
  /\ (phase = "rejected" => reason \in {"invalid-mode", "mode-changed", "identity-changed", "authorization-denied"})
  /\ (reason = "invalid-mode" => reviewedKind \in {"missing", "invalid"})
  /\ (reason = "mode-changed" => capturedKind # currentMode)
  /\ (reason = "identity-changed" => capturedKind = currentMode /\ capturedId # currentId)
  /\ (reason = "authorization-denied" =>
        /\ capturedKind = currentMode /\ capturedId = currentId
        /\ currentMode = "unpriced" /\ ~allowUnpriced)
NeverPriced == ~(phase = "admitted" /\ admittedMode = "priced")
NeverUnpriced == ~(phase = "admitted" /\ admittedMode = "unpriced")
NeverInvalidMode == reason # "invalid-mode"
NeverModeChanged == reason # "mode-changed"
NeverIdentityChanged == reason # "identity-changed"
NeverAuthorizationDenied == reason # "authorization-denied"
=============================================================================
