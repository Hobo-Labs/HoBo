-------------------------- MODULE CatalogPricing --------------------------
EXTENDS Naturals

Statuses == {"missing", "unknown", "estimate", "verified-zero", "invalid"}
Prices == {"zero", "positive", "invalid"}
Units == {"known", "unknown", "spaced-unknown", "case-unknown", "too-long", "missing-sku", "missing-price"}
UnitClass(u) == IF u = "too-long" THEN "invalid" ELSE IF u \in {"unknown", "spaced-unknown", "case-unknown"} THEN "unknown" ELSE "known"
TermsAvailable(u) == u \notin {"missing-sku", "missing-price"}
QuoteUnit(u) == IF UnitClass(u) = "unknown" THEN "unknown" ELSE u
VARIABLES phase, status, price, unit, seenStatus, seenPrice, seenUnit, quoteUnit
vars == <<phase, status, price, unit, seenStatus, seenPrice, seenUnit, quoteUnit>>

Usable(s, p, u) == /\ UnitClass(u) = "known"
                   /\ TermsAvailable(u)
                   /\ \/ /\ p = "positive" /\ s \in {"missing", "estimate"}
                      \/ /\ p = "zero" /\ s = "verified-zero"
SdkStatus(s, p, u) ==
    IF UnitClass(u) = "invalid" \/ s = "invalid" THEN "invalid"
    ELSE IF ~TermsAvailable(u) \/ UnitClass(u) = "unknown" \/ s = "unknown" THEN "unknown"
    ELSE IF p = "invalid" \/ (s = "verified-zero" /\ p # "zero") THEN "invalid"
    ELSE IF p = "zero" /\ s # "verified-zero" THEN "unknown"
    ELSE IF p = "zero" THEN "verified-zero" ELSE "estimate"
SdkPrice(s, p, u) == IF SdkStatus(s, p, u) = "unknown" THEN "absent" ELSE p
Init == /\ phase = "ready"
        /\ status \in Statuses /\ price \in Prices /\ unit \in Units
        /\ seenStatus = "missing" /\ seenPrice = "invalid" /\ seenUnit = "unknown"
        /\ quoteUnit = "unknown"
Observe == /\ phase = "ready" /\ phase' = "observed"
           /\ seenStatus' = status /\ seenPrice' = price /\ seenUnit' = unit
           /\ UNCHANGED <<status, price, unit, quoteUnit>>
Change(s, p, u) == /\ phase = "observed" /\ s \in Statuses /\ p \in Prices /\ u \in Units
                   /\ status' = s /\ price' = p /\ unit' = u
                   /\ UNCHANGED <<phase, seenStatus, seenPrice, seenUnit, quoteUnit>>
Select == /\ phase = "observed" /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit
          /\ Usable(seenStatus, seenPrice, seenUnit) /\ phase' = "selected"
          /\ UNCHANGED <<status, price, unit, seenStatus, seenPrice, seenUnit, quoteUnit>>
Quote == /\ phase = "observed" /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit
         /\ UnitClass(seenUnit) # "invalid" /\ phase' = "quoted"
         /\ quoteUnit' = QuoteUnit(seenUnit)
         /\ UNCHANGED <<status, price, unit, seenStatus, seenPrice, seenUnit>>
Reject == /\ phase = "observed" /\ phase' = "rejected"
          /\ UNCHANGED <<status, price, unit, seenStatus, seenPrice, seenUnit, quoteUnit>>
Next == Observe \/ (\E s \in Statuses, p \in Prices, u \in Units : Change(s, p, u)) \/ Select \/ Quote \/ Reject
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"ready", "observed", "selected", "quoted", "rejected"}
          /\ status \in Statuses /\ seenStatus \in Statuses
          /\ price \in Prices /\ seenPrice \in Prices
          /\ unit \in Units /\ seenUnit \in Units /\ quoteUnit \in Units
SdkUnknownPriceAbsent == SdkStatus(status, price, unit) = "unknown" => SdkPrice(status, price, unit) = "absent"
SdkIncompleteUnknown == ~TermsAvailable(unit) /\ status # "invalid" => SdkStatus(status, price, unit) = "unknown"
SelectedKnown == phase = "selected" => status # "unknown"
ZeroVerified == phase = "selected" /\ price = "zero" => status = "verified-zero"
UnitKnown == phase = "selected" => UnitClass(unit) = "known"
SelectedComplete == phase = "selected" => TermsAvailable(unit)
SelectedFresh == phase = "selected" => /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit
SelectedValid == phase = "selected" => Usable(status, price, unit)
QuoteUnitBounded == phase = "quoted" => UnitClass(unit) # "invalid"
QuoteUnitCanonical == phase = "quoted" /\ UnitClass(unit) = "unknown" => quoteUnit = "unknown"
WitnessZero == ~(phase = "selected" /\ price = "zero")
WitnessPositive == ~(phase = "selected" /\ price = "positive")
WitnessUnknown == ~(phase = "rejected" /\ status = "unknown")
WitnessUnknownUnitVariant == ~(phase = "rejected" /\ unit \in {"spaced-unknown", "case-unknown", "too-long"})
WitnessOversizedUnit == ~(phase = "rejected" /\ unit = "too-long")
WitnessUnknownQuote == ~(phase = "quoted" /\ unit = "spaced-unknown" /\ quoteUnit = "unknown")
WitnessMissingSkuQuote == ~(phase = "quoted" /\ unit = "missing-sku")
WitnessMissingPriceQuote == ~(phase = "quoted" /\ unit = "missing-price")
=============================================================================
