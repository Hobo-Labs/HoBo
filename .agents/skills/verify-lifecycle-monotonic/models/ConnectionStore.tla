--------------------------- MODULE ConnectionStore ---------------------------
EXTENDS Naturals, Sequences
CONSTANTS AppendOnly, CheckHead, IgnoreStale, MaxLines
Writers == {"w1", "w2"}
Kinds == {"rotate", "revoke"}
VARIABLES log, snapshot, phase, revokeCommitted, bestVersion
vars == <<log, snapshot, phase, revokeCommitted, bestVersion>>

Start == [status |-> "active", version |-> 0, seq |-> 0]

Apply(s, line) ==
  IF s.status = "revoked" THEN s
  ELSE IF line.kind = "revoke"
    THEN [s EXCEPT !.status = "revoked", !.seq = IF line.seq > s.seq THEN line.seq ELSE s.seq]
  ELSE IF IgnoreStale /\ line.seq <= s.seq THEN s
  ELSE [s EXCEPT !.version = line.version, !.seq = line.seq]

RECURSIVE FoldFrom(_, _)
FoldFrom(lines, s) == IF lines = <<>> THEN s ELSE FoldFrom(Tail(lines), Apply(s, Head(lines)))
Fold(lines) == FoldFrom(lines, Start)

RECURSIVE LastSeq(_)
LastSeq(lines) ==
  IF lines = <<>> THEN 0
  ELSE LET rest == LastSeq(Tail(lines)) IN IF Head(lines).seq > rest THEN Head(lines).seq ELSE rest

Init == /\ log = <<>>
        /\ snapshot = [w \in Writers |-> <<>>]
        /\ phase = [w \in Writers |-> "idle"]
        /\ revokeCommitted = FALSE
        /\ bestVersion = 0

Observe == bestVersion' = IF Fold(log).version > bestVersion THEN Fold(log).version ELSE bestVersion

Load(w) == /\ phase[w] = "idle"
           /\ snapshot' = [snapshot EXCEPT ![w] = log]
           /\ phase' = [phase EXCEPT ![w] = "loaded"]
           /\ Observe
           /\ UNCHANGED <<log, revokeCommitted>>

Commit(w, kind) ==
  LET seen == Fold(snapshot[w])
      line == [kind |-> kind, seq |-> LastSeq(snapshot[w]) + 1,
               version |-> IF kind = "rotate" THEN seen.version + 1 ELSE seen.version]
  IN /\ phase[w] = "loaded"
     /\ seen.status # "revoked" \/ kind = "revoke"
     /\ Len(snapshot[w]) < MaxLines
     /\ phase' = [phase EXCEPT ![w] = "idle"]
     /\ Observe
     /\ IF AppendOnly
          THEN IF Len(log) = Len(snapshot[w]) \/ ~CheckHead
                 THEN /\ log' = Append(log, line)
                      /\ revokeCommitted' = (revokeCommitted \/ kind = "revoke")
                 ELSE UNCHANGED <<log, revokeCommitted>>
          ELSE /\ log' = Append(snapshot[w], line)
               /\ revokeCommitted' = (revokeCommitted \/ kind = "revoke")
     /\ UNCHANGED snapshot

Redeliver == /\ Len(log) > 0 /\ Len(log) < MaxLines
             /\ \E i \in 1..Len(log) : log' = Append(log, log[i])
             /\ Observe
             /\ UNCHANGED <<snapshot, phase, revokeCommitted>>

Next == \/ Redeliver
        \/ \E w \in Writers : Load(w) \/ \E kind \in Kinds : Commit(w, kind)
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in [Writers -> {"idle", "loaded"}]
          /\ revokeCommitted \in BOOLEAN
          /\ bestVersion \in Nat
TerminalAbsorbing == revokeCommitted => Fold(log).status = "revoked"
VersionMonotonic == Fold(log).version >= bestVersion
SeqUnique == \A i, j \in 1..Len(log) : log[i].seq = log[j].seq => log[i] = log[j]
=============================================================================
