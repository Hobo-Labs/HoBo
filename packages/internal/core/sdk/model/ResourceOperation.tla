------------------------- MODULE ResourceOperation --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT CompareSequence
Clients == {"cli", "mcp", "viewer"}
VARIABLES grant, op, fresh, version, readAt, claims, authorizedAtClaim
vars == <<grant, op, fresh, version, readAt, claims, authorizedAtClaim>>

Init ==
  /\ grant = "invited"
  /\ op = "open"
  /\ fresh = TRUE
  /\ version = 1
  /\ readAt = [c \in Clients |-> 0]
  /\ claims = {}
  /\ authorizedAtClaim = TRUE

GrantChange ==
  /\ grant # "reissued"
  /\ grant' = CASE grant = "invited" -> "accepted"
                [] grant = "accepted" -> "revoked"
                [] grant = "revoked" -> "reissued"
  /\ version' = version + 1
  /\ UNCHANGED <<op, fresh, readAt, claims, authorizedAtClaim>>

OwnerDecision ==
  /\ op \in {"open", "approved"}
  /\ op' = IF op = "open" THEN "approved" ELSE "cancelled"
  /\ version' = version + 1
  /\ UNCHANGED <<grant, fresh, readAt, claims, authorizedAtClaim>>

Invalidate ==
  /\ fresh
  /\ fresh' = FALSE
  /\ UNCHANGED <<grant, op, version, readAt, claims, authorizedAtClaim>>

Read(c) ==
  /\ op = "approved"
  /\ grant = "accepted"
  /\ readAt[c] = 0
  /\ readAt' = [readAt EXCEPT ![c] = version]
  /\ UNCHANGED <<grant, op, fresh, version, claims, authorizedAtClaim>>

Claim(c) ==
  /\ c # "viewer"
  /\ c \notin claims
  /\ readAt[c] # 0
  /\ fresh
  /\ (~CompareSequence \/ version = readAt[c])
  /\ claims' = claims \cup {c}
  /\ authorizedAtClaim' = (authorizedAtClaim /\ grant = "accepted" /\ op = "approved" /\ fresh)
  /\ op' = "started"
  /\ version' = version + 1
  /\ UNCHANGED <<grant, fresh, readAt>>

Check ==
  /\ op = "started"
  /\ op' \in {"failed", "recovered"}
  /\ version' = version + 1
  /\ UNCHANGED <<grant, readAt, fresh, claims, authorizedAtClaim>>

Next == GrantChange \/ OwnerDecision \/ Invalidate \/ Check
        \/ (\E c \in Clients : Read(c) \/ Claim(c))
Spec == Init /\ [][Next]_vars
OneClaim == Cardinality(claims) <= 1
NoDelegation == "viewer" \notin claims
CurrentApproval == authorizedAtClaim
ConsistentOutcome == (claims # {}) <=> (op \in {"started", "failed", "recovered"})
NoRecovery == op # "recovered"
=============================================================================
