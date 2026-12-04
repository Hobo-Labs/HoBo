-------------------------- MODULE BindleNativeBucket --------------------------
EXTENDS FiniteSets
Buckets == {"images", "archive"}
Names == {"one", "two"}
Verbs == {"read", "write", "delete"}
Slots == Buckets \X Names
DispatchKey(n) == n
VARIABLES placement, grant, data, claimedBucket, claimedPhysical, claimedName, claimedKey, disclosed
vars == <<placement, grant, data, claimedBucket, claimedPhysical, claimedName, claimedKey, disclosed>>
Init == /\ placement \in [Buckets -> Buckets]
        /\ \A a, b \in Buckets: a # b => placement[a] # placement[b]
        /\ grant \in [Buckets -> SUBSET Verbs]
        /\ data = [slot \in Slots |-> "empty"]
        /\ claimedBucket = "none" /\ claimedPhysical = "none"
        /\ claimedName = "none" /\ claimedKey = "none" /\ disclosed = "none"
Write(b,n) == /\ "write" \in grant[b]
              /\ data' = [data EXCEPT ![<<placement[b], n>>] = b]
              /\ claimedBucket' = b /\ claimedPhysical' = placement[b]
              /\ claimedName' = n /\ claimedKey' = DispatchKey(n)
              /\ UNCHANGED <<placement, grant, disclosed>>
Read(b,n) == /\ "read" \in grant[b] /\ data[<<placement[b], n>>] # "empty"
             /\ claimedBucket' = b /\ claimedPhysical' = placement[b]
             /\ claimedName' = n /\ claimedKey' = n
             /\ disclosed' = data[<<placement[b], n>>]
             /\ UNCHANGED <<placement, grant, data>>
Delete(b,n) == /\ "delete" \in grant[b]
               /\ data' = [data EXCEPT ![<<placement[b], n>>] = "empty"]
               /\ claimedBucket' = b /\ claimedPhysical' = placement[b]
               /\ claimedName' = n /\ claimedKey' = n
               /\ UNCHANGED <<placement, grant, disclosed>>
Next == \E b \in Buckets, n \in Names: Write(b,n) \/ Read(b,n) \/ Delete(b,n)
Spec == Init /\ [][Next]_vars
TypeOK == /\ placement \in [Buckets -> Buckets] /\ grant \in [Buckets -> SUBSET Verbs]
          /\ data \in [Slots -> Buckets \cup {"empty"}]
          /\ claimedBucket \in Buckets \cup {"none"} /\ claimedPhysical \in Buckets \cup {"none"}
          /\ claimedName \in Names \cup {"none"} /\ claimedKey \in Names \cup {"none"}
          /\ disclosed \in Buckets \cup {"none"}
Isolation == \A b \in Buckets, n \in Names: data[<<placement[b], n>>] \in {"empty", b}
ClaimMatchesDispatch == claimedBucket = "none" \/
  (claimedPhysical = placement[claimedBucket] /\ claimedKey = claimedName)
WitnessRead == disclosed = "none"
=============================================================================
