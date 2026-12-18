---- MODULE RelaySessionFamilies ----
EXTENDS Naturals, FiniteSets

CONSTANTS Codes, Writers, MaxTokens, MaxTime

Max(a, b) == IF a >= b THEN a ELSE b

VARIABLES now, epoch, previousEpoch, lock, phase, snapshot, started, cut,
          minted, codeIssuedAt, usedCodes, usedTokens, revoked, nextToken,
          refreshTokens, accessTokens, redemptions, codesSpent, tokensSpent,
          replayed

vars == <<now, epoch, previousEpoch, lock, phase, snapshot, started, cut,
          minted, codeIssuedAt, usedCodes, usedTokens, revoked, nextToken,
          refreshTokens, accessTokens, redemptions, codesSpent, tokensSpent,
          replayed>>

Times == 0..MaxTime
Epochs == 0..(MaxTime + 1)
TokenIds == 1..MaxTokens
Grant == [family: Codes, issuedAt: Times, origin: Times, epochAtIssue: Epochs]
Refresh == [id: TokenIds, family: Codes, issuedAt: Times, origin: Times,
            epochAtIssue: Epochs]

TypeOK ==
  /\ now \in Times
  /\ epoch \in Epochs /\ previousEpoch \in Epochs /\ cut \in Epochs
  /\ lock \in Writers \cup {"none"}
  /\ phase \in [Writers -> {"idle", "read", "done"}]
  /\ snapshot \in [Writers -> Epochs] /\ started \in [Writers -> Times]
  /\ minted \subseteq Codes /\ codeIssuedAt \in [Codes -> Times]
  /\ usedCodes \subseteq Codes /\ usedTokens \subseteq TokenIds
  /\ revoked \subseteq Codes /\ nextToken \in 1..(MaxTokens + 1)
  /\ refreshTokens \subseteq Refresh /\ accessTokens \subseteq Grant
  /\ redemptions \in [Codes -> 0..2]
  /\ codesSpent \subseteq Codes /\ tokensSpent \subseteq TokenIds
  /\ replayed \subseteq Codes

Init ==
  /\ now = 0 /\ epoch = 0 /\ previousEpoch = 0 /\ cut = 0
  /\ lock = "none"
  /\ phase = [w \in Writers |-> "idle"]
  /\ snapshot = [w \in Writers |-> 0] /\ started = [w \in Writers |-> 0]
  /\ minted = {} /\ codeIssuedAt = [c \in Codes |-> 0]
  /\ usedCodes = {} /\ usedTokens = {} /\ revoked = {} /\ nextToken = 1
  /\ refreshTokens = {} /\ accessTokens = {}
  /\ redemptions = [c \in Codes |-> 0]
  /\ codesSpent = {} /\ tokensSpent = {} /\ replayed = {}

Usable(a) == a.family \notin revoked /\ a.origin >= epoch
Refreshable(t) ==
  /\ t.id \notin usedTokens /\ t.family \notin revoked /\ t.origin >= epoch

Issue(family, origin) ==
  /\ nextToken <= MaxTokens
  /\ refreshTokens' = refreshTokens \cup
       {[id |-> nextToken, family |-> family, issuedAt |-> now,
         origin |-> origin, epochAtIssue |-> epoch]}
  /\ accessTokens' = accessTokens \cup
       {[family |-> family, issuedAt |-> now, origin |-> origin,
         epochAtIssue |-> epoch]}
  /\ nextToken' = nextToken + 1

Clock == <<now, epoch, lock, phase, snapshot, started, cut>>

Tick ==
  /\ now < MaxTime /\ now' = now + 1
  /\ UNCHANGED <<epoch, lock, phase, snapshot, started, cut, minted,
       codeIssuedAt, usedCodes, usedTokens, revoked, nextToken, refreshTokens,
       accessTokens, redemptions, codesSpent, tokensSpent, replayed>>

Mint(c) ==
  /\ c \notin minted
  /\ minted' = minted \cup {c}
  /\ codeIssuedAt' = [codeIssuedAt EXCEPT ![c] = now]
  /\ UNCHANGED <<Clock, usedCodes, usedTokens, revoked, nextToken,
       refreshTokens, accessTokens, redemptions, codesSpent, tokensSpent,
       replayed>>

Redeem(c) ==
  /\ c \in minted
  /\ codeIssuedAt[c] >= epoch
  /\ replayed' = IF c \in codesSpent THEN replayed \cup {c} ELSE replayed
  /\ codesSpent' = codesSpent \cup {c}
  /\ IF c \in usedCodes
       THEN /\ revoked' = revoked \cup {c}
            /\ UNCHANGED <<usedCodes, nextToken, refreshTokens, accessTokens,
                 redemptions>>
       ELSE /\ usedCodes' = usedCodes \cup {c}
            /\ redemptions' = [redemptions EXCEPT ![c] = @ + 1]
            /\ Issue(c, codeIssuedAt[c])
            /\ UNCHANGED revoked
  /\ UNCHANGED <<Clock, minted, codeIssuedAt, usedTokens, tokensSpent>>

UseRefresh(t) ==
  /\ t \in refreshTokens
  /\ t.origin >= epoch
  /\ t.family \notin revoked
  /\ replayed' = IF t.id \in tokensSpent THEN replayed \cup {t.family}
                 ELSE replayed
  /\ tokensSpent' = tokensSpent \cup {t.id}
  /\ IF t.id \in usedTokens
       THEN /\ revoked' = revoked \cup {t.family}
            /\ UNCHANGED <<usedTokens, nextToken, refreshTokens, accessTokens>>
       ELSE /\ usedTokens' = usedTokens \cup {t.id}
            /\ Issue(t.family, t.origin)
            /\ UNCHANGED revoked
  /\ UNCHANGED <<Clock, minted, codeIssuedAt, usedCodes, redemptions,
       codesSpent>>

BeginSignOut(w) ==
  /\ phase[w] = "idle" /\ lock = "none"
  /\ lock' = w
  /\ phase' = [phase EXCEPT ![w] = "read"]
  /\ snapshot' = [snapshot EXCEPT ![w] = epoch]
  /\ started' = [started EXCEPT ![w] = now]
  /\ UNCHANGED <<now, epoch, cut, minted, codeIssuedAt, usedCodes, usedTokens,
       revoked, nextToken, refreshTokens, accessTokens, redemptions,
       codesSpent, tokensSpent, replayed>>

CommitSignOut(w) ==
  /\ phase[w] = "read"
  /\ epoch' = Max(snapshot[w], started[w] + 1)
  /\ cut' = Max(cut, started[w] + 1)
  /\ lock' = "none"
  /\ phase' = [phase EXCEPT ![w] = "done"]
  /\ UNCHANGED <<now, snapshot, started, minted, codeIssuedAt, usedCodes,
       usedTokens, revoked, nextToken, refreshTokens, accessTokens,
       redemptions, codesSpent, tokensSpent, replayed>>

Step ==
  \/ Tick
  \/ \E c \in Codes : Mint(c) \/ Redeem(c)
  \/ \E t \in refreshTokens : UseRefresh(t)
  \/ \E w \in Writers : BeginSignOut(w) \/ CommitSignOut(w)
  \/ UNCHANGED <<Clock, minted, codeIssuedAt, usedCodes, usedTokens, revoked,
       nextToken, refreshTokens, accessTokens, redemptions, codesSpent,
       tokensSpent, replayed>>

Next == previousEpoch' = epoch /\ Step

Spec == Init /\ [][Next]_vars

CodeRedeemedOnce == \A c \in Codes : redemptions[c] <= 1

ReplayedFamilyUnusable ==
  /\ \A a \in accessTokens : a.family \in replayed => ~Usable(a)
  /\ \A t \in refreshTokens : t.family \in replayed => ~Refreshable(t)

SignedOutUnusable ==
  /\ \A a \in accessTokens : codeIssuedAt[a.family] < cut => ~Usable(a)
  /\ \A t \in refreshTokens : codeIssuedAt[t.family] < cut => ~Refreshable(t)

NoTokenAfterSignOut ==
  /\ \A a \in accessTokens : a.origin >= a.epochAtIssue
  /\ \A t \in refreshTokens : t.origin >= t.epochAtIssue

EpochMonotonic == epoch >= previousEpoch

SignOutHolds == epoch >= cut

NoReplay == replayed = {}
NoRotation == \A t \in refreshTokens : t.issuedAt = t.origin
NoSignOut == cut = 0
NoUsableAfterSignOut == ~(cut > 0 /\ \E a \in accessTokens : Usable(a))
====
