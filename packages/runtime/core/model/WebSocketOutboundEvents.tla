--------------------- MODULE WebSocketOutboundEvents ---------------------
EXTENDS Naturals, Sequences
VARIABLES pending, received, delivered, busy, retired, overlap, overflow
vars == <<pending, received, delivered, busy, retired, overlap, overflow>>
events == <<"message1", "message2", "close">>
capacity == 2
Init == /\ pending = <<>> /\ received = 0 /\ delivered = <<>>
        /\ busy = FALSE /\ retired = FALSE /\ overlap = FALSE /\ overflow = FALSE
Receive == /\ ~retired /\ received < Len(events)
           /\ received' = received + 1
           /\ IF Len(pending) < capacity
                 THEN /\ pending' = Append(pending, events[received + 1])
                      /\ UNCHANGED <<retired, overflow>>
                 ELSE /\ retired' = TRUE /\ overflow' = TRUE /\ UNCHANGED pending
           /\ UNCHANGED <<delivered, busy, overlap>>
Deliver == /\ ~retired /\ ~busy /\ Len(pending) > 0
           /\ delivered' = Append(delivered, Head(pending)) /\ pending' = Tail(pending)
           /\ overlap' = (overlap \/ busy) /\ busy' = TRUE
           /\ UNCHANGED <<received, retired, overflow>>
Complete == /\ busy /\ busy' = FALSE
            /\ UNCHANGED <<pending, received, delivered, retired, overlap, overflow>>
StartInbound == /\ ~busy /\ busy' = TRUE
                /\ UNCHANGED <<pending, received, delivered, retired, overlap, overflow>>
Spec == Init /\ [][Receive \/ Deliver \/ Complete \/ StartInbound]_vars
TypeOK == /\ pending \in Seq({"message1", "message2", "close"})
          /\ received \in 0..Len(events) /\ delivered \in Seq({"message1", "message2", "close"})
          /\ busy \in BOOLEAN /\ retired \in BOOLEAN /\ overlap \in BOOLEAN /\ overflow \in BOOLEAN
CapacityBound == Len(pending) <= capacity
Ordered == delivered = SubSeq(events, 1, Len(delivered))
NoOverlap == ~overlap
OverflowRetires == overflow => retired
WitnessOverflow == ~overflow
WitnessClose == ~(Len(delivered) = Len(events))
=============================================================================
